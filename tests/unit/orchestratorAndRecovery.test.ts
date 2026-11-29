import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
import type { GeminiMarketAnalyzer } from '../../src/backend/ai/geminiAnalyzer.ts';
import { MarketAnalysisEngine } from '../../src/backend/analysis/marketAnalysisEngine.ts';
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

function generateCandles(count: number, symbol = 'BTCUSD', tf: '15m' | '1h' | '4h' = '15m'): NormalizedCandle[] {
  const stepSec = tf === '4h' ? 14400 : tf === '1h' ? 3600 : 900;
  const startTs = Math.floor(Date.now() / 1000) - (count + 5) * stepSec;
  const list: NormalizedCandle[] = [];
  let price = 60000;
  for (let i = 0; i < count; i++) {
    const open = price;
    const close = price + 22;
    list.push({
      id: `${symbol}_${tf}_${startTs + i * stepSec}`,
      symbol,
      timeframe: tf,
      timestamp: startTs + i * stepSec,
      open,
      high: close + 40,
      low: open - 40,
      close,
      volume: 200,
      source: 'rest_backfill',
      updatedAt: new Date().toISOString(),
    });
    price = close;
  }
  return list;
}

function buildTestHarness(options: {
  persistPath?: string;
  initialPositions?: DemoPositionRecord[];
  geminiShouldFail?: boolean;
  entryShouldFail?: boolean;
  entryZeroFill?: boolean;
} = {}) {
  const store = new DurableTradingStore(options.persistPath, Boolean(options.persistPath));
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

  const now = Date.now();
  md.ingestTicker({
    symbol: 'BTCUSD',
    productId: 27,
    lastPrice: 60000,
    markPrice: 60000,
    volume24h: 50000,
    turnover24h: 1000000,
    fundingRate: 0.0001,
    timestamp: now,
    receivedAt: now,
  });
  md.ingestOrderBook({
    symbol: 'BTCUSD',
    bestBid: 59999,
    bestBidSize: 10,
    bestAsk: 60001,
    bestAskSize: 10,
    spread: 2,
    spreadPct: 0.0033,
    timestamp: now,
    receivedAt: now,
  });
  md.ingestOrderBookDepth({
    symbol: 'BTCUSD',
    bids: [{ price: 59999, size: 500 }],
    asks: [{ price: 60001, size: 500 }],
    bestBid: 59999,
    bestAsk: 60001,
    spreadPct: 0.0033,
    bidLiquidityUsd: 30000,
    askLiquidityUsd: 30000,
    timestamp: now,
    receivedAt: now,
  });

  md.ingestHistoricalCandles('BTCUSD', '15m', generateCandles(160, 'BTCUSD', '15m'));
  md.ingestHistoricalCandles('BTCUSD', '1h', generateCandles(100, 'BTCUSD', '1h'));
  md.ingestHistoricalCandles('BTCUSD', '4h', generateCandles(80, 'BTCUSD', '4h'));

  let writeEnabled = false;
  let openPositions: DemoPositionRecord[] = [...(options.initialPositions ?? [])];
  const orderHistory: DemoOrderRecord[] = [];
  const fills: Array<Record<string, unknown>> = [];
  let orderCounter = 1;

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
          balance: 5000,
          availableBalance: 4800,
          orderMargin: 0,
          positionMargin: 0,
        },
      ]),
    },
    positions: {
      fetchMarginedPositions: vi.fn(async () => [...openPositions]),
      changeLeverage: vi.fn(async () => undefined),
    },
    orders: {
      fetchOpenOrders: vi.fn(async () => []),
      fetchOrderHistory: vi.fn(async () => [...orderHistory]),
      fetchOrderById: vi.fn(async (id: string) => orderHistory.find((o) => o.exchangeOrderId === id) ?? null),
      fetchFills: vi.fn(async () => [...fills]),
      cancelOrder: vi.fn(async (id: string) => ({
        id: String(id),
        exchangeOrderId: String(id),
        clientOrderId: String(id),
        symbol: 'BTCUSD',
        side: 'buy' as const,
        orderType: 'market_order' as const,
        size: 1,
        filledSize: 0,
        status: 'cancelled' as const,
        tradingMode: 'DEMO' as const,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      })),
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
        if (options.entryShouldFail && !input.reduceOnly) {
          throw new Error('Transient exchange rejection');
        }

        const tickerPrice = md.getTicker(input.symbol)?.markPrice ?? 60000;
        const exId = `ex_${orderCounter++}`;
        const zeroFill = Boolean(options.entryZeroFill && !input.reduceOnly);
        const filled = zeroFill ? 0 : input.size;
        const status: DemoOrderRecord['status'] = zeroFill ? 'cancelled' : 'filled';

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
          avgFillPrice: tickerPrice,
          status,
          tradingMode: 'DEMO',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        orderHistory.unshift(ord);

        if (filled > 0) {
          if (input.reduceOnly) {
            const existing = openPositions.find((p) => p.symbol === input.symbol);
            const gross = existing
              ? (existing.side === 'long'
                  ? tickerPrice - existing.entryPrice
                  : existing.entryPrice - tickerPrice) *
                filled *
                0.001
              : 0;
            const fee = filled * 0.001 * tickerPrice * 0.0005;
            fills.unshift({
              order_id: exId,
              client_order_id: input.clientOrderId,
              product_symbol: input.symbol,
              price: tickerPrice,
              commission: fee,
              realized_pnl: gross,
            });
            openPositions = openPositions.filter((p) => p.symbol !== input.symbol);
          } else {
            openPositions = [
              {
                id: `pos_${input.symbol}`,
                productId: input.productId,
                symbol: input.symbol,
                side: input.side === 'buy' ? 'long' : 'short',
                size: filled,
                entryPrice: tickerPrice,
                markPrice: tickerPrice,
                unrealizedPnl: 0,
                realizedPnl: 0,
                leverage: 1,
                marginUsed: filled * 0.001 * tickerPrice,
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
        userId: 'demo-1',
        accountName: 'Demo User',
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
      new Response(JSON.stringify({ result: 'success', rates: { INR: 84 } }), { status: 200 }),
  });

  const riskEngine = new RiskEngine(store);
  const portfolio = new PortfolioManager({ store, exchange: mockExchange, marketData: md, monitor });
  const execution = new DemoExecutionEngine({
    store,
    exchange: mockExchange,
    marketData: md,
    riskEngine,
    portfolio,
    monitor,
  });

  let forcedDecision: 'BUY' | 'SELL' | 'WAIT' = 'BUY';
  const analysisEngine = {
    analyzeSymbol: vi.fn((symbol: string): MarketAnalysisReport => {
      const price = md.getTicker(symbol)?.markPrice ?? 60000;
      if (forcedDecision === 'WAIT') {
        return {
          symbol,
          timestamp: new Date().toISOString(),
          decision: 'WAIT',
          regime: 'sideways',
          regimeConfidence: 0.7,
          waitingReason: 'Waiting for breakout confirmation',
          selectedStrategyId: 'ema_crossover_trend',
          selectedStrategyName: 'EMA 9/21/50 Crossover',
          entryPrice: price,
          stopLoss: null,
          takeProfit: null,
          signalStrength: 0,
          timeframeAlignment: [],
          spreadPct: 0.003,
          liquidityUsd: 60000,
          dataFresh: true,
          evidence: ['Consolidating'],
        };
      }
      return {
        symbol,
        timestamp: new Date().toISOString(),
        decision: forcedDecision,
        regime: 'trending_up',
        regimeConfidence: 0.85,
        waitingReason: `${forcedDecision} signal verified`,
        selectedStrategyId: 'ema_crossover_trend',
        selectedStrategyName: 'EMA 9/21/50 Crossover',
        entryPrice: price,
        stopLoss: forcedDecision === 'BUY' ? price - 350 : price + 350,
        takeProfit: forcedDecision === 'BUY' ? price + 700 : price - 700,
        signalStrength: 82,
        timeframeAlignment: [],
        spreadPct: 0.003,
        liquidityUsd: 60000,
        dataFresh: true,
        evidence: ['Bullish trend alignment'],
      };
    }),
  } as unknown as MarketAnalysisEngine;

  const predictionEngine = new CalibratedPredictionEngine(store);
  const analyzer = {
    analyzeMarket: vi.fn(async () => {
      if (options.geminiShouldFail) throw new Error('Gemini API timeout');
      return { id: 'ai_1', recommendation: 'long_bias' };
    }),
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
    md,
    mockExchange,
    orchestrator,
    riskEngine,
    setDecision: (d: 'BUY' | 'SELL' | 'WAIT') => {
      forcedDecision = d;
    },
    setPrice: (p: number) => {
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
    },
    getOpenPositions: () => openPositions,
  };
}

describe('AutonomousOrchestrator Full Lifecycle, Error Counters & Crash Recovery', () => {
  it('completes 2 autonomous trade cycles, records net INR/USD PnL, ignores WAITs, and stops cleanly at maxTrades', async () => {
    const h = buildTestHarness({ geminiShouldFail: true }); // Verifies Gemini outage fallback too

    const started = await h.orchestrator.startSession({
      symbol: 'BTCUSD',
      targetNetProfitInr: 50,
      maxTrades: 2,
      leverage: 1,
      allowAiAdvisory: true,
    });
    expect(started.state).toBe('READY');
    expect(h.mockExchange.isOrderExecutionEnabled()).toBe(true);

    // Cycle 0: WAIT signal should keep READY without incrementing attempts
    h.setDecision('WAIT');
    const waitState = await h.orchestrator.runCycle();
    expect(waitState.state).toBe('READY');
    expect(waitState.completedTradesCount).toBe(0);
    expect(waitState.rejectedAttemptsCount).toBe(0);

    // Cycle 1: BUY -> enters position despite Gemini failure fallback
    h.setDecision('BUY');
    const entered1 = await h.orchestrator.runCycle();
    expect(entered1.state).toBe('POSITION_OPEN');
    expect(entered1.activeTrade).not.toBeNull();
    expect(h.getOpenPositions()).toHaveLength(1);

    // Move price to hit Take-Profit
    h.setPrice(entered1.activeTrade!.takeProfitPrice + 10);
    const closed1 = await h.orchestrator.runCycle();
    expect(closed1.state).toBe('READY');
    expect(closed1.completedTradesCount).toBe(1);
    expect(closed1.winningTradesCount).toBe(1);
    expect(closed1.realizedNetPnlUsd).toBeGreaterThan(0);
    expect(closed1.realizedNetPnlInr).toBeGreaterThan(0);

    // Cycle 2: Enter second trade & hit SL -> reaches maxTrades=2 -> STOPPED automatically
    h.setPrice(60000);
    const entered2 = await h.orchestrator.runCycle();
    expect(entered2.state).toBe('POSITION_OPEN');

    h.setPrice(entered2.activeTrade!.stopLossPrice - 10);
    const stoppedFinal = await h.orchestrator.runCycle();
    expect(stoppedFinal.state).toBe('STOPPED');
    expect(stoppedFinal.completedTradesCount).toBe(2);
    expect(stoppedFinal.winningTradesCount).toBe(1);
    expect(stoppedFinal.losingTradesCount).toBe(1);
    expect(h.store.getState().closedTrades).toHaveLength(2);
    expect(h.mockExchange.isOrderExecutionEnabled()).toBe(false);
  });

  it('never counts unfilled or exchange-rejected orders toward maxTrades limit', async () => {
    const h = buildTestHarness({ entryZeroFill: true });

    await h.orchestrator.startSession({
      symbol: 'BTCUSD',
      targetNetProfitInr: 50,
      maxTrades: 2,
      leverage: 1,
      allowAiAdvisory: false,
    });

    const res1 = await h.orchestrator.runCycle();
    const res2 = await h.orchestrator.runCycle();
    const res3 = await h.orchestrator.runCycle();

    expect(res3.state).toBe('READY');
    expect(res3.completedTradesCount).toBe(0);
    expect(res3.rejectedAttemptsCount).toBe(3);
    expect(res1.lastRejectedAttempt?.reason).toContain('0 filled');
    expect(res2.rejectedAttemptsCount).toBe(2);

    await h.orchestrator.stopSession();
  });

  it('recovers safely after simulated restart with an open exchange position without duplicating entries', async () => {
    const tmpFile = path.join(os.tmpdir(), `apex_rec_${Date.now()}.json`);
    const existingPos: DemoPositionRecord = {
      id: 'pos_BTCUSD',
      productId: 27,
      symbol: 'BTCUSD',
      side: 'long',
      size: 2,
      entryPrice: 59800,
      markPrice: 60000,
      unrealizedPnl: 0.4,
      realizedPnl: 0,
      leverage: 1,
      marginUsed: 120,
      source: 'exchange_testnet',
      updatedAt: new Date().toISOString(),
    };

    const h1 = buildTestHarness({ persistPath: tmpFile, initialPositions: [existingPos] });
    h1.store.setAutonomousSession(
      {
        ...h1.store.getAutonomousSession(),
        sessionId: 'ses_crash_1',
        state: 'POSITION_OPEN',
        config: {
          symbol: 'BTCUSD',
          targetNetProfitInr: 50,
          maxTrades: 5,
          leverage: 1,
          allowAiAdvisory: false,
        },
        activeTrade: {
          tradeId: 'trd_crash_1',
          symbol: 'BTCUSD',
          side: 'long',
          quantity: 2,
          entryOrderId: 'ex_prev_1',
          entryClientOrderId: 'cl_prev_1',
          entryPrice: 59800,
          stopLossPrice: 59400,
          takeProfitPrice: 60500,
          expectedNetProfitUsd: 0.7,
          expectedNetProfitInr: 58.8,
          predictedProfitInr: 40,
          fxRateUsdToInr: 84,
          entryFeesUsd: 0.06,
          openedAt: new Date().toISOString(),
          verifiedOpen: true,
        },
      },
      true
    );

    // Boot fresh orchestrator instance reading the same persisted file
    const h2 = buildTestHarness({ persistPath: tmpFile, initialPositions: [existingPos] });
    const recovered = await h2.orchestrator.recoverOnStartup();

    expect(recovered.state).toBe('POSITION_OPEN');
    expect(recovered.activeTrade?.tradeId).toBe('trd_crash_1');
    expect(h2.mockExchange.orders.placeDemoOrder).not.toHaveBeenCalled();

    // Emergency Stop activates kill switch, closes open position, and disarms execution
    const emg = await h2.orchestrator.emergencyStop('Test emergency halt');
    expect(emg.state).toBe('EMERGENCY_STOP');
    expect(h2.riskEngine.getConfig().killSwitchActive).toBe(true);
    expect(h2.getOpenPositions()).toHaveLength(0);
    expect(h2.mockExchange.isOrderExecutionEnabled()).toBe(false);

    h2.orchestrator.handleProcessShutdown();
    if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
  });
});
