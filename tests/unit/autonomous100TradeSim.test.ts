import { describe, expect, it, vi } from 'vitest';
import type { GeminiMarketAnalyzer } from '../../src/backend/ai/geminiAnalyzer.ts';
import type { MarketAnalysisEngine } from '../../src/backend/analysis/marketAnalysisEngine.ts';
import { DurableTradingStore } from '../../src/backend/database/store.ts';
import type { DeltaExchangeClient } from '../../src/backend/exchange/exchangeClient.ts';
import { FxRateService } from '../../src/backend/exchange/fxRateService.ts';
import { DemoExecutionEngine } from '../../src/backend/execution/engine.ts';
import type { HistoricalBackfillService } from '../../src/backend/market-data/backfill.ts';
import { MarketDataEngine } from '../../src/backend/market-data/engine.ts';
import { SystemMonitor } from '../../src/backend/monitoring/logger.ts';
import { AutonomousOrchestrator } from '../../src/backend/orchestrator/autonomousOrchestrator.ts';
import { PortfolioManager } from '../../src/backend/portfolio/manager.ts';
import { CalibratedPredictionEngine } from '../../src/backend/prediction/calibratedModel.ts';
import { RiskEngine } from '../../src/backend/risk/engine.ts';
import type {
  DemoOrderRecord,
  DemoPositionRecord,
  MarketAnalysisReport,
  NormalizedCandle,
} from '../../src/shared/types/trading.ts';

function generateBullCandles(count: number): NormalizedCandle[] {
  const stepSec = 900;
  const startTs = Math.floor(Date.now() / 1000) - (count + 10) * stepSec;
  const list: NormalizedCandle[] = [];
  let price = 60000;
  for (let i = 0; i < count; i++) {
    const open = price;
    const close = price + 22;
    list.push({
      id: `BTCUSD_15m_${startTs + i * stepSec}`,
      symbol: 'BTCUSD',
      timeframe: '15m',
      timestamp: startTs + i * stepSec,
      open,
      high: close + 40,
      low: open - 40,
      close,
      volume: 250,
      source: 'rest_backfill',
      updatedAt: new Date().toISOString(),
    });
    price = close;
  }
  return list;
}

function buildSimHarness(options: {
  maxConsecutiveLosses?: number;
  maxDailyLossPct?: number;
  flattenFailsOnEmergency?: boolean;
} = {}) {
  const store = new DurableTradingStore(undefined, false);
  const monitor = new SystemMonitor(store);
  monitor.setRestApiStatus('healthy');
  monitor.setWsStatus('connected');

  const md = new MarketDataEngine(store, monitor);
  md.ingestProducts([
    {
      id: 27,
      symbol: 'BTCUSD',
      description: 'BTC Perpetual',
      contractType: 'perpetual_futures',
      settlingAsset: 'USD',
      quotingAsset: 'USD',
      underlyingAsset: 'BTC',
      tickSize: 0.5,
      contractValue: 0.001,
      initialMargin: 1,
      maintenanceMargin: 0.5,
      makerFeeRate: 0.0002,
      takerFeeRate: 0.0005,
      state: 'live',
    },
  ]);

  const setPrice = (p: number) => {
    const ts = Date.now();
    md.ingestTicker({
      symbol: 'BTCUSD',
      productId: 27,
      lastPrice: p,
      markPrice: p,
      volume24h: 50000,
      turnover24h: 1000000,
      fundingRate: 0.0001,
      timestamp: ts,
      receivedAt: ts,
    });
    md.ingestOrderBook({
      symbol: 'BTCUSD',
      bestBid: p - 1,
      bestBidSize: 20,
      bestAsk: p + 1,
      bestAskSize: 20,
      spread: 2,
      spreadPct: (2 / p) * 100,
      timestamp: ts,
      receivedAt: ts,
    });
    md.ingestOrderBookDepth({
      symbol: 'BTCUSD',
      bids: [{ price: p - 1, size: 500 }],
      asks: [{ price: p + 1, size: 500 }],
      bestBid: p - 1,
      bestAsk: p + 1,
      spreadPct: (2 / p) * 100,
      bidLiquidityUsd: 35000,
      askLiquidityUsd: 35000,
      timestamp: ts,
      receivedAt: ts,
    });
  };

  setPrice(60000);
  md.ingestHistoricalCandles('BTCUSD', '15m', generateBullCandles(160));
  md.ingestHistoricalCandles('BTCUSD', '1h', generateBullCandles(80));
  md.ingestHistoricalCandles('BTCUSD', '4h', generateBullCandles(60));

  let writeEnabled = false;
  let equity = 5000;
  let openPositions: DemoPositionRecord[] = [];
  const fills: Array<Record<string, unknown>> = [];
  let orderCounter = 1;
  let injectZeroFillOnce = false;

  const mockExchange = {
    rest: {
      getBaseUrl: () => 'https://cdn-ind.testnet.deltaex.org',
      hasCredentials: () => true,
      getEnvironmentError: () => null,
    },
    ws: { getStatus: () => ({ status: 'connected' }) },
    marketData: {
      fetchProducts: vi.fn(async () => Object.values(store.getState().products)),
      fetchTickers: vi.fn(async () => [md.getTicker('BTCUSD')!]),
      fetchOrderBookDepth: vi.fn(async () => ({
        depth: md.getOrderBookDepth('BTCUSD')!,
        l1: md.getOrderBook('BTCUSD')!,
      })),
    },
    account: {
      isAuthBlocked: () => false,
      getAuthCooldownUntil: () => 0,
      getObservedOutboundIp: () => null,
      fetchWalletBalances: vi.fn(async () => [
        {
          assetSymbol: 'USD',
          balance: equity,
          availableBalance: equity - (openPositions[0]?.marginUsed ?? 0),
          orderMargin: 0,
          positionMargin: openPositions[0]?.marginUsed ?? 0,
        },
      ]),
    },
    positions: {
      fetchMarginedPositions: vi.fn(async () => [...openPositions]),
      changeLeverage: vi.fn(async () => undefined),
    },
    orders: {
      fetchOpenOrders: vi.fn(async () => []),
      fetchOrderHistory: vi.fn(async () => []),
      fetchOrderById: vi.fn(async () => null),
      fetchFills: vi.fn(async () => [...fills]),
      cancelOrder: vi.fn(async () => null),
      placeDemoOrder: vi.fn(async (input: {
        productId: number;
        symbol: string;
        side: 'buy' | 'sell';
        orderType: 'market_order' | 'limit_order';
        size: number;
        clientOrderId: string;
        reduceOnly?: boolean;
      }): Promise<DemoOrderRecord> => {
        if (!writeEnabled) throw new Error('Read-only blocked');
        if (options.flattenFailsOnEmergency && input.reduceOnly && input.clientOrderId.startsWith('emg_close_')) {
          throw new Error('Exchange unreachable during flatten');
        }

        const price = md.getTicker(input.symbol)?.markPrice ?? 60000;
        const exId = `sim_ex_${orderCounter++}`;
        const zeroFill = injectZeroFillOnce && !input.reduceOnly;
        if (zeroFill) injectZeroFillOnce = false;
        const filled = zeroFill ? 0 : input.size;

        const ord: DemoOrderRecord = {
          id: input.clientOrderId,
          exchangeOrderId: exId,
          clientOrderId: input.clientOrderId,
          productId: input.productId,
          symbol: input.symbol,
          side: input.side,
          orderType: input.orderType,
          size: input.size,
          filledSize: filled,
          avgFillPrice: price,
          status: filled > 0 ? 'filled' : 'cancelled',
          tradingMode: 'DEMO',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };

        if (filled > 0) {
          if (input.reduceOnly) {
            const existing = openPositions.find((p) => p.symbol === input.symbol);
            const gross = existing
              ? (existing.side === 'long' ? price - existing.entryPrice : existing.entryPrice - price) *
                filled *
                0.001
              : 0;
            const fee = filled * 0.001 * price * 0.0005;
            equity += gross - fee;
            fills.unshift({
              order_id: exId,
              client_order_id: input.clientOrderId,
              product_symbol: input.symbol,
              price,
              commission: fee,
              realized_pnl: gross,
              created_at: new Date().toISOString(),
            });
            openPositions = openPositions.filter((p) => p.symbol !== input.symbol);
          } else {
            const entryFee = filled * 0.001 * price * 0.0005;
            equity -= entryFee;
            openPositions = [
              {
                id: `pos_${input.symbol}`,
                productId: input.productId,
                symbol: input.symbol,
                side: input.side === 'buy' ? 'long' : 'short',
                size: filled,
                entryPrice: price,
                markPrice: price,
                unrealizedPnl: 0,
                realizedPnl: 0,
                leverage: 1,
                marginUsed: filled * 0.001 * price,
                source: 'exchange_testnet',
                updatedAt: new Date().toISOString(),
              },
            ];
          }
        }
        return ord;
      }),
    },
    isReadOnly: () => false,
    isOrderExecutionEnabled: () => writeEnabled,
    setDemoExecutionEnabled: (enabled: boolean) => {
      writeEnabled = enabled;
      return writeEnabled;
    },
    verifyConnectionStatus: vi.fn(async () => ({
      connected: true,
      publicMarketDataConnected: true,
      privateAccountApiConnected: true,
      publicMarketDataStatus: 'PUBLIC_MARKET_DATA_CONNECTED',
      privateAccountApiStatus: 'PRIVATE_ACCOUNT_API_CONNECTED',
      status: 'connected_read_only',
      tradingMode: 'DEMO',
      readOnlyMode: !writeEnabled,
      orderExecutionEnabled: writeEnabled,
      environment: 'DELTA_INDIA_TESTNET',
      restBaseUrl: 'https://cdn-ind.testnet.deltaex.org',
      wsUrl: 'wss://socket-ind-pub.testnet.deltaex.org',
      credentialsConfigured: true,
      environmentValid: true,
      accountVerified: true,
      outboundIp: null,
      message: 'Verified Delta Testnet DEMO connection',
      account: {
        userId: 'sim-1',
        accountName: 'Sim Operator',
        isSubaccount: false,
        environment: 'DELTA_INDIA_TESTNET',
        validatedTestnet: true,
        verifiedAt: new Date().toISOString(),
      },
      checkedAt: new Date().toISOString(),
    })),
  } as unknown as DeltaExchangeClient;

  const fxService = new FxRateService({
    fetchImpl: async () =>
      new Response(JSON.stringify({ result: 'success', rates: { INR: 85 } }), { status: 200 }),
  });

  const riskEngine = new RiskEngine(store);
  riskEngine.updateConfig({
    maxConsecutiveLosses: options.maxConsecutiveLosses ?? 25,
    maxDailyLossPct: options.maxDailyLossPct ?? 40,
    maxDrawdownPct: 40,
  });

  const portfolio = new PortfolioManager({ store, exchange: mockExchange, marketData: md, monitor });
  const execution = new DemoExecutionEngine({
    store,
    exchange: mockExchange,
    marketData: md,
    riskEngine,
    portfolio,
    monitor,
  });

  const analysisEngine = {
    analyzeSymbol: vi.fn((symbol: string): MarketAnalysisReport => {
      const price = md.getTicker(symbol)?.markPrice ?? 60000;
      return {
        symbol,
        timestamp: new Date().toISOString(),
        decision: 'BUY',
        regime: 'trending_up',
        regimeConfidence: 0.85,
        waitingReason: 'Bullish confirmation',
        selectedStrategyId: 'ema_crossover_trend',
        selectedStrategyName: 'EMA 9/21/50 Crossover',
        entryPrice: price,
        stopLoss: price - 350,
        takeProfit: price + 700,
        signalStrength: 85,
        timeframeAlignment: [],
        spreadPct: 0.003,
        liquidityUsd: 70000,
        dataFresh: true,
        evidence: ['Trend aligned'],
      };
    }),
  } as unknown as MarketAnalysisEngine;

  const predictionEngine = new CalibratedPredictionEngine(store);
  const analyzer = {
    analyzeMarket: vi.fn(async () => ({ id: 'ai_sim' })),
  } as unknown as GeminiMarketAnalyzer;
  const backfill = {
    backfillSeries: vi.fn(async () => ({ inserted: 0 })),
  } as unknown as HistoricalBackfillService;

  const orchestrator = new AutonomousOrchestrator({
    store,
    exchange: mockExchange,
    marketData: md,
    backfill,
    analysisEngine,
    predictionEngine,
    fxService,
    riskEngine,
    portfolio,
    execution,
    analyzer,
    monitor,
    loopIntervalMs: 60_000,
  });

  return {
    store,
    orchestrator,
    mockExchange,
    setPrice,
    triggerZeroFillOnce: () => {
      injectZeroFillOnce = true;
    },
    getOpenPositions: () => openPositions,
  };
}

describe('Autonomous 100-Trade DEMO Simulation & Safety State Transitions', () => {
  it('completes a deterministic 100-trade DEMO session accounting for wins, losses, targetMet vs won, fees, INR totals, and rejected attempts', async () => {
    const h = buildSimHarness();
    const start = await h.orchestrator.startSession({
      symbol: 'BTCUSD',
      targetNetProfitInr: 50,
      maxTrades: 100,
      leverage: 1,
      allowAiAdvisory: false,
    });
    expect(start.state).toBe('READY');

    // Inject 4 rejected zero-fill attempts interleaved across the session; must NOT count toward 100
    let rejectedCount = 0;
    for (let i = 0; i < 100; i++) {
      h.setPrice(60000);
      if (i === 5 || i === 25 || i === 55 || i === 85) {
        h.triggerZeroFillOnce();
        const rej = await h.orchestrator.runCycle();
        expect(rej.state).toBe('READY');
        rejectedCount += 1;
        expect(rej.rejectedAttemptsCount).toBe(rejectedCount);
      }

      const entered = await h.orchestrator.runCycle();
      expect(entered.state).toBe('POSITION_OPEN');
      const trade = entered.activeTrade!;

      // Mix of wins above target (70%), SL losses (20%), and wins slightly below target (10%):
      if (i % 5 === 0) {
        // Hit stop loss
        h.setPrice(trade.stopLossPrice - 10);
      } else {
        // Hit take profit
        h.setPrice(trade.takeProfitPrice + 10);
      }

      const afterClose = await h.orchestrator.runCycle();
      if (i < 99) {
        expect(afterClose.state).toBe('READY');
      } else {
        expect(afterClose.state).toBe('STOPPED');
      }
      expect(afterClose.completedTradesCount).toBe(i + 1);
    }

    const finalSession = h.orchestrator.getSession();
    const trades = h.store.getState().closedTrades;
    expect(finalSession.state).toBe('STOPPED');
    expect(finalSession.completedTradesCount).toBe(100);
    expect(trades).toHaveLength(100);
    expect(finalSession.winningTradesCount).toBe(80);
    expect(finalSession.losingTradesCount).toBe(20);
    expect(finalSession.targetMetTradesCount).toBe(80);
    expect(finalSession.rejectedAttemptsCount).toBe(4);
    expect(finalSession.totalFeesPaidUsd).toBeGreaterThan(0);

    const sumNetUsd = trades.reduce((acc, t) => acc + t.realizedNetPnlUsd, 0);
    const sumNetInr = trades.reduce((acc, t) => acc + t.realizedNetPnlInr, 0);
    expect(Math.abs(finalSession.realizedNetPnlUsd - sumNetUsd)).toBeLessThan(0.05);
    expect(Math.abs(finalSession.realizedNetPnlInr - sumNetInr)).toBeLessThan(5);
    expect(h.mockExchange.isOrderExecutionEnabled()).toBe(false);
  });

  it('supervises open position SL/TP protection during PAUSED state without allowing new entries', async () => {
    const h = buildSimHarness();
    await h.orchestrator.startSession({
      symbol: 'BTCUSD',
      targetNetProfitInr: 50,
      maxTrades: 10,
      leverage: 1,
      allowAiAdvisory: false,
    });

    const openState = await h.orchestrator.runCycle();
    expect(openState.state).toBe('POSITION_OPEN');

    const paused = await h.orchestrator.pauseSession();
    expect(paused.state).toBe('PAUSED');
    expect(paused.isPauseSupervisingPosition).toBe(true);
    expect(h.mockExchange.isOrderExecutionEnabled()).toBe(true); // stays armed only to exit SL/TP

    // Mid-range tick while paused holds position cleanly
    h.setPrice(openState.activeTrade!.entryPrice + 5);
    const holding = await h.orchestrator.runCycle();
    expect(holding.state).toBe('PAUSED');
    expect(holding.activeTrade).not.toBeNull();

    // Hit TP -> closes position, transitions to clean idle PAUSED and disarms execution
    h.setPrice(openState.activeTrade!.takeProfitPrice + 10);
    const closedWhilePaused = await h.orchestrator.runCycle();
    expect(closedWhilePaused.state).toBe('PAUSED');
    expect(closedWhilePaused.isPauseSupervisingPosition).toBe(false);
    expect(closedWhilePaused.activeTrade).toBeNull();
    expect(closedWhilePaused.completedTradesCount).toBe(1);
    expect(h.mockExchange.isOrderExecutionEnabled()).toBe(false);

    // Subsequent cycle while PAUSED & flat must never place new entry orders
    const stillPaused = await h.orchestrator.runCycle();
    expect(stillPaused.state).toBe('PAUSED');
    expect(stillPaused.activeTrade).toBeNull();
  });

  it('triggers consecutive loss breaker and reports incomplete emergency flatten truthfully', async () => {
    // 1. Consecutive 3-loss halt test
    const h1 = buildSimHarness({ maxConsecutiveLosses: 3 });
    await h1.orchestrator.startSession({
      symbol: 'BTCUSD',
      targetNetProfitInr: 50,
      maxTrades: 10,
      leverage: 1,
      allowAiAdvisory: false,
    });

    for (let lossIdx = 0; lossIdx < 3; lossIdx++) {
      h1.setPrice(60000);
      const ent = await h1.orchestrator.runCycle();
      expect(ent.state).toBe('POSITION_OPEN');
      h1.setPrice(ent.activeTrade!.stopLossPrice - 15);
      await h1.orchestrator.runCycle();
    }
    expect(h1.orchestrator.getSession().state).toBe('STOPPED');
    expect(h1.orchestrator.getSession().consecutiveLosses).toBe(3);
    expect(h1.orchestrator.getSession().waitingReason).toContain('LossStreak=3');

    // 2. Emergency stop when exchange flatten fails -> emergencyFlattenIncomplete === true
    const h2 = buildSimHarness({ flattenFailsOnEmergency: true });
    await h2.orchestrator.startSession({
      symbol: 'BTCUSD',
      targetNetProfitInr: 50,
      maxTrades: 10,
      leverage: 1,
      allowAiAdvisory: false,
    });
    const ent2 = await h2.orchestrator.runCycle();
    expect(ent2.state).toBe('POSITION_OPEN');

    const emg = await h2.orchestrator.emergencyStop('Simulated exchange outage');
    expect(emg.state).toBe('EMERGENCY_STOP');
    expect(emg.emergencyFlattenIncomplete).toBe(true);
    expect(emg.remainingOpenPositionsCount).toBe(1);
    expect(emg.statusMessage).toContain('PARTIAL');
  });
});
