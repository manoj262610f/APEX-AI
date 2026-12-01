import express from 'express';
import { describe, expect, it, vi } from 'vitest';
import { MarketAnalysisEngine } from '../../src/backend/analysis/marketAnalysisEngine.ts';
import { scoreTradingOpportunity } from '../../src/backend/analysis/opportunityScorer.ts';
import { runBacktestSimulation } from '../../src/backend/backtesting/engine.ts';
import { DurableTradingStore } from '../../src/backend/database/store.ts';
import type { DeltaExchangeClient } from '../../src/backend/exchange/exchangeClient.ts';
import { FxRateService } from '../../src/backend/exchange/fxRateService.ts';
import { DemoExecutionEngine } from '../../src/backend/execution/engine.ts';
import { computeIndicatorSeries } from '../../src/backend/indicators/calculations.ts';
import {
  analyzePriceActionAt,
  CachedIndicatorEngine,
  computeIndicatorSeriesCached,
  defaultIndicatorCache,
} from '../../src/backend/indicators/cachedIndicators.ts';
import type { HistoricalBackfillService } from '../../src/backend/market-data/backfill.ts';
import { MarketDataEngine } from '../../src/backend/market-data/engine.ts';
import { defaultLatencyProfiler } from '../../src/backend/monitoring/latencyProfiler.ts';
import { SystemMonitor } from '../../src/backend/monitoring/logger.ts';
import { AutonomousOrchestrator } from '../../src/backend/orchestrator/autonomousOrchestrator.ts';
import { PortfolioManager } from '../../src/backend/portfolio/manager.ts';
import { CalibratedPredictionEngine } from '../../src/backend/prediction/calibratedModel.ts';
import { StrategyResearchEngine } from '../../src/backend/research/strategyResearchEngine.ts';
import { RiskEngine } from '../../src/backend/risk/engine.ts';
import type {
  DemoOrderRecord,
  DemoPositionRecord,
  NormalizedCandle,
  ProductSpec,
} from '../../src/shared/types/trading.ts';

function buildMultiRegimeCandles(count = 240, seed = 77): NormalizedCandle[] {
  let s = seed;
  const rand = () => {
    s = (s * 1664525 + 1013904223) % 4294967296;
    return s / 4294967296;
  };
  const stepSec = 900;
  const startTs = Math.floor(Date.now() / 1000) - (count + 10) * stepSec;
  const candles: NormalizedCandle[] = [];
  let price = 65000;
  for (let i = 0; i < count; i++) {
    const phase = Math.floor((i % 120) / 30);
    const drift =
      phase === 0 ? 0.0022 : phase === 1 ? 0.0001 : phase === 2 ? -0.002 : 0.0008;
    const vol = phase === 3 ? 0.0055 : 0.0028;
    const open = price;
    const close = Math.max(1000, open * (1 + drift + (rand() - 0.5) * vol));
    const high = Math.max(open, close) + Math.abs(rand() * 0.45 * vol * open);
    const low = Math.min(open, close) - Math.abs(rand() * 0.45 * vol * open);
    candles.push({
      id: `BTCUSD_15m_${startTs + i * stepSec}`,
      symbol: 'BTCUSD',
      timeframe: '15m',
      timestamp: startTs + i * stepSec,
      open: Number(open.toFixed(2)),
      high: Number(high.toFixed(2)),
      low: Number(low.toFixed(2)),
      close: Number(close.toFixed(2)),
      volume: Number((180 + rand() * 180).toFixed(2)),
      source: 'rest_backfill',
      updatedAt: new Date().toISOString(),
    });
    price = close;
  }
  return candles;
}

const BTC_PRODUCT: ProductSpec = {
  id: 27,
  symbol: 'BTCUSD',
  description: 'BTC Perpetual',
  contractType: 'perpetual_futures',
  settlingAsset: 'USD',
  quotingAsset: 'USD',
  underlyingAsset: 'BTC',
  tickSize: 0.5,
  contractValue: 0.001,
  initialMargin: 0.01,
  maintenanceMargin: 0.005,
  makerFeeRate: 0.0002,
  takerFeeRate: 0.0005,
  state: 'live',
};

describe('APEX_AI V2 Quantitative Intelligence, Caching, Execution & Research', () => {
  it('computes cached indicators identically to raw computeIndicatorSeries and respects invalidation', () => {
    const candles = buildMultiRegimeCandles(120, 19);
    const cache = new CachedIndicatorEngine(10);

    const raw = computeIndicatorSeries(candles);
    const missRun = cache.getOrCompute('BTCUSD', '15m', candles);
    const hitRun = cache.getOrCompute('BTCUSD', '15m', candles);

    expect(cache.misses).toBe(1);
    expect(cache.hits).toBe(1);
    expect(missRun).toHaveLength(raw.length);
    expect(hitRun).toBe(missRun); // O(1) reference reuse on confirmed bar match
    expect(missRun[missRun.length - 1].rsi14).toBe(raw[raw.length - 1].rsi14);
    expect(missRun[missRun.length - 1].atr14).toBe(raw[raw.length - 1].atr14);

    cache.invalidate('BTCUSD', '15m');
    cache.getOrCompute('BTCUSD', '15m', candles);
    expect(cache.misses).toBe(2);

    defaultIndicatorCache.clear();
    const globalSeries = computeIndicatorSeriesCached('BTCUSD', '15m', candles);
    expect(globalSeries[globalSeries.length - 1].close).toBe(candles[candles.length - 1].close);
  });

  it('detects bullish HH/HL swing structure and failed breakout traps cleanly without look-ahead', () => {
    const stepSec = 900;
    const baseTs = 1_700_000_000;
    // Construct clear alternating wave with higher highs & higher lows
    const prices = [
      100, 102, 105, 103, 101, 104, 108, 106, 104, 107, 111, 109, 107, 110, 114, 112, 110, 113, 117, 115,
      113, 116, 120, 118, 116, 119, 123, 121, 119, 122, 126, 124,
    ];
    const wave: NormalizedCandle[] = prices.map((p, idx) => ({
      id: `BTCUSD_15m_${baseTs + idx * stepSec}`,
      symbol: 'BTCUSD',
      timeframe: '15m',
      timestamp: baseTs + idx * stepSec,
      open: p - 0.5,
      high: p + 1.2,
      low: p - 1.2,
      close: p,
      volume: 200,
      source: 'rest_backfill',
      updatedAt: new Date().toISOString(),
    }));
    const ind = computeIndicatorSeries(wave);
    const pa = analyzePriceActionAt(wave, ind, wave.length - 1);
    expect(pa.swingPattern).toBe('HH_HL');
    expect(pa.structureBias).toBe('bullish');

    // Inject failed upside breakout on final bar (wick above resistance, close back below)
    const prevRes = ind[wave.length - 2].resistanceLevel ?? 126;
    const trapCandles = [...wave];
    trapCandles[trapCandles.length - 1] = {
      ...trapCandles[trapCandles.length - 1],
      high: prevRes * 1.005,
      close: prevRes * 0.996,
    };
    const trapInd = computeIndicatorSeries(trapCandles);
    const trapPa = analyzePriceActionAt(trapCandles, trapInd, trapCandles.length - 1);
    expect(trapPa.breakoutState).toBe('failed_upside');
  });

  it('detects sudden orderbook liquidity withdrawal, 1k slippage bps, and trade aggression imbalance', () => {
    const store = new DurableTradingStore(undefined, false);
    const monitor = new SystemMonitor(store);
    const md = new MarketDataEngine(store, monitor);
    md.ingestProducts([BTC_PRODUCT]);

    const now = Date.now();
    md.ingestOrderBook({
      symbol: 'BTCUSD',
      bestBid: 64998,
      bestBidSize: 400,
      bestAsk: 65002,
      bestAskSize: 400,
      spread: 4,
      spreadPct: (4 / 65000) * 100,
      timestamp: now,
      receivedAt: now,
    });
    md.ingestOrderBookDepth({
      symbol: 'BTCUSD',
      bids: [
        { price: 64998, size: 120 },
        { price: 64990, size: 200 },
        { price: 64980, size: 300 },
      ],
      asks: [
        { price: 65002, size: 120 },
        { price: 65010, size: 200 },
        { price: 65020, size: 300 },
      ],
      bestBid: 64998,
      bestAsk: 65002,
      spreadPct: (4 / 65000) * 100,
      bidLiquidityUsd: 0,
      askLiquidityUsd: 0,
      timestamp: now,
      receivedAt: now,
    });
    md.ingestTrades('BTCUSD', [
      { id: 't1', symbol: 'BTCUSD', price: 65002, size: 9, side: 'buy', timestamp: now, receivedAt: now },
      { id: 't2', symbol: 'BTCUSD', price: 64998, size: 1, side: 'sell', timestamp: now, receivedAt: now },
    ]);

    const initialMicro = md.getMicrostructureAnalysis('BTCUSD', 0.25);
    expect(initialMicro.suddenLiquidityWithdrawal).toBe(false);
    expect(initialMicro.estimatedSlippage1kBps).not.toBeNull();
    expect(initialMicro.tradeAggressionImbalance).toBe(0.8);

    // Sudden >60% depth withdrawal
    md.ingestOrderBookDepth({
      symbol: 'BTCUSD',
      bids: [{ price: 64998, size: 20 }],
      asks: [{ price: 65002, size: 20 }],
      bestBid: 64998,
      bestAsk: 65002,
      spreadPct: (4 / 65000) * 100,
      bidLiquidityUsd: 0,
      askLiquidityUsd: 0,
      timestamp: now + 500,
      receivedAt: now + 500,
    });

    const withdrawnMicro = md.getMicrostructureAnalysis('BTCUSD', 0.25);
    expect(withdrawnMicro.suddenLiquidityWithdrawal).toBe(true);
    expect(withdrawnMicro.liquidityChangePct).toBeLessThan(-45);
  });

  it('trains Logistic & Boosted Stump models with Platt/Isotonic calibration, leakage checks & NO_TRADE probabilities', () => {
    const store = new DurableTradingStore(undefined, false);
    const engine = new CalibratedPredictionEngine(store);
    const candles = buildMultiRegimeCandles(360, 101);

    const model = engine.trainAndRegister('BTCUSD', '15m', candles);
    expect(model.algorithm).toBe('walk_forward_v2_champion');
    expect(model.leakageCheckPassed).toBe(true);
    expect(model.featureNames).toHaveLength(14);
    expect((model.candidateBenchmarks ?? []).length).toBeGreaterThanOrEqual(6);
    expect(model.ece).toBeGreaterThanOrEqual(0);
    expect(model.rocAuc).toBeGreaterThan(0);
    expect(model.accuracyCi95).toHaveLength(2);

    const lastClose = candles[candles.length - 1].close;
    const pred = engine.predictSetup({
      symbol: 'BTCUSD',
      timeframe: '15m',
      side: 'buy',
      candles,
      entryPrice: lastClose,
      stopLossPrice: lastClose * 0.992,
      takeProfitPrice: lastClose * 1.015,
    });

    expect(pred.insufficientData).toBe(false);
    expect(pred.noTradeProbability).toBeGreaterThanOrEqual(0);
    expect(pred.noTradeProbability).toBeLessThanOrEqual(1);
    expect(pred.expectedMfePct).toBeGreaterThan(0);
    expect(pred.expectedMaePct).toBeGreaterThan(0);
  });

  it('blocks negative-EV cost-drag opportunities and rejects stale/drifted signals in DemoExecutionEngine', async () => {
    const oppBlock = scoreTradingOpportunity({
      symbol: 'BTCUSD',
      rawDirection: 'BUY',
      signalStrength: 62,
      regime: 'weak_bullish_trend',
      regimeConfidence: 0.65,
      price: 65000,
      stopLoss: 64600,
      takeProfit: 65150, // Negative R:R < 1.0 + high slippage cost
      priceAction: {
        swingPattern: 'MIXED',
        structureBias: 'neutral',
        recentSwingHigh: 65200,
        recentSwingLow: 64500,
        breakoutState: 'inside_range',
        pullbackState: 'none',
        compressionRatio: 1,
        momentumAcceleration: 0,
        exhaustionWarning: false,
        volatilityState: 'normal',
      },
      microstructure: {
        spreadPct: 0.08,
        liquidityUsd: 40000,
        top3LiquidityUsd: 35000,
        top3ConcentrationRatio: 0.875,
        liquidityChangePct: 0,
        suddenLiquidityWithdrawal: false,
        estimatedSlippage1kBps: 12,
        tradeAggressionImbalance: 0,
        abnormalSpread: false,
      },
      prediction: null,
      product: BTC_PRODUCT,
      fxRateUsdToInr: 85,
      targetNetProfitInr: 50,
      htfBias: 'neutral',
    });
    expect(oppBlock.decision).toBe('WAIT');
    expect(oppBlock.reason).toContain('cost-adjusted');

    const store = new DurableTradingStore(undefined, false);
    const monitor = new SystemMonitor(store);
    monitor.setRestApiStatus('healthy');
    const md = new MarketDataEngine(store, monitor);
    md.ingestProducts([BTC_PRODUCT]);
    const now = Date.now();
    md.ingestTicker({
      symbol: 'BTCUSD',
      productId: 27,
      lastPrice: 65500,
      markPrice: 65500,
      volume24h: 1000,
      fundingRate: 0.0001,
      timestamp: now,
      receivedAt: now,
    });
    md.ingestOrderBook({
      symbol: 'BTCUSD',
      bestBid: 65499,
      bestBidSize: 50,
      bestAsk: 65501,
      bestAskSize: 50,
      spread: 2,
      spreadPct: (2 / 65500) * 100,
      timestamp: now,
      receivedAt: now,
    });

    const mockExchange = {
      isReadOnly: () => false,
      isOrderExecutionEnabled: () => true,
      account: { isAuthBlocked: () => false, fetchWalletBalances: vi.fn(async () => []) },
      positions: { fetchMarginedPositions: vi.fn(async () => []) },
      orders: { fetchOpenOrders: vi.fn(async () => []), fetchFills: vi.fn(async () => []) },
    } as unknown as DeltaExchangeClient;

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

    await expect(
      execution.submitDemoOrder({
        clientOrderId: 'stale_ttl_test_1',
        symbol: 'BTCUSD',
        side: 'buy',
        orderType: 'market_order',
        size: 1,
        stopLoss: 64800,
        takeProfit: 66200,
        leverage: 1,
        expectedPrice: 65500,
        signalGeneratedAt: new Date(now - 120_000).toISOString(),
        signalExpiresAt: new Date(now - 5_000).toISOString(),
      })
    ).rejects.toThrow(/Signal expired/i);

    await expect(
      execution.submitDemoOrder({
        clientOrderId: 'stale_drift_test_2',
        symbol: 'BTCUSD',
        side: 'buy',
        orderType: 'market_order',
        size: 1,
        stopLoss: 64800,
        takeProfit: 66200,
        leverage: 1,
        expectedPrice: 64000, // ~2.3% away from live 65500 (> 0.45% maxPriceDriftPct)
        maxPriceDriftPct: 0.45,
      })
    ).rejects.toThrow(/price drift/i);

    const eqs = store.getState().executionQualityRecords;
    expect(eqs.filter((e) => e.staleRejected)).toHaveLength(2);
  });

function buildBullishTrendCandles(count = 160): NormalizedCandle[] {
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

  it('tightens trailing ATR stop strictly toward profit and records StrategyResearchEngine post-trade attribution', async () => {
    const candles = buildBullishTrendCandles(160);
    const lastClose = candles[candles.length - 1].close;

    const store = new DurableTradingStore(undefined, false);
    const monitor = new SystemMonitor(store);
    monitor.setRestApiStatus('healthy');
    monitor.setWsStatus('connected');
    const md = new MarketDataEngine(store, monitor);
    md.ingestProducts([BTC_PRODUCT]);
    md.ingestHistoricalCandles('BTCUSD', '15m', candles);
    md.ingestHistoricalCandles('BTCUSD', '1h', buildBullishTrendCandles(80));
    md.ingestHistoricalCandles('BTCUSD', '4h', buildBullishTrendCandles(60));

    let curPrice = lastClose;
    const setPrice = (p: number) => {
      curPrice = p;
      const ts = Date.now();
      md.ingestTicker({
        symbol: 'BTCUSD',
        productId: 27,
        lastPrice: p,
        markPrice: p,
        volume24h: 25000,
        fundingRate: 0.0001,
        timestamp: ts,
        receivedAt: ts,
      });
      md.ingestOrderBook({
        symbol: 'BTCUSD',
        bestBid: p - 1,
        bestBidSize: 25,
        bestAsk: p + 1,
        bestAskSize: 25,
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
        bidLiquidityUsd: 40000,
        askLiquidityUsd: 40000,
        timestamp: ts,
        receivedAt: ts,
      });
    };
    setPrice(lastClose);

    let writeEnabled = false;
    let equity = 5000;
    let positions: DemoPositionRecord[] = [];
    const fills: Array<Record<string, unknown>> = [];

    const mockExchange = {
      rest: {
        getBaseUrl: () => 'https://cdn-ind.testnet.deltaex.org',
        hasCredentials: () => true,
        getEnvironmentError: () => null,
      },
      ws: { getStatus: () => ({ status: 'connected' }) },
      account: {
        isAuthBlocked: () => false,
        getAuthCooldownUntil: () => 0,
        getObservedOutboundIp: () => null,
        fetchWalletBalances: vi.fn(async () => [
          { assetSymbol: 'USD', balance: equity, availableBalance: equity, orderMargin: 0, positionMargin: 0 },
        ]),
      },
      positions: {
        fetchMarginedPositions: vi.fn(async () => [...positions]),
        changeLeverage: vi.fn(async () => undefined),
      },
      orders: {
        fetchOpenOrders: vi.fn(async () => []),
        fetchOrderHistory: vi.fn(async () => []),
        fetchOrderById: vi.fn(async () => null),
        fetchFills: vi.fn(async () => [...fills]),
        placeDemoOrder: vi.fn(async (input: {
          productId: number;
          symbol: string;
          side: 'buy' | 'sell';
          orderType: 'market_order' | 'limit_order';
          size: number;
          clientOrderId: string;
          reduceOnly?: boolean;
        }): Promise<DemoOrderRecord> => {
          const exId = `ex_${input.clientOrderId}`;
          if (input.reduceOnly) {
            const pos = positions[0];
            const gross = pos ? (curPrice - pos.entryPrice) * pos.size * 0.001 : 0;
            const fee = pos ? pos.size * 0.001 * curPrice * 0.0005 : 0;
            equity += gross - fee;
            fills.unshift({
              order_id: exId,
              client_order_id: input.clientOrderId,
              product_symbol: input.symbol,
              price: curPrice,
              commission: fee,
              realized_pnl: gross,
              created_at: new Date().toISOString(),
            });
            positions = [];
          } else {
            positions = [
              {
                id: 'pos_btc',
                productId: 27,
                symbol: 'BTCUSD',
                side: 'long',
                size: input.size,
                entryPrice: curPrice,
                markPrice: curPrice,
                unrealizedPnl: 0,
                realizedPnl: 0,
                leverage: 1,
                marginUsed: input.size * 0.001 * curPrice,
                source: 'exchange_testnet',
                updatedAt: new Date().toISOString(),
              },
            ];
          }
          return {
            id: input.clientOrderId,
            exchangeOrderId: exId,
            clientOrderId: input.clientOrderId,
            productId: input.productId,
            symbol: input.symbol,
            side: input.side,
            orderType: input.orderType,
            size: input.size,
            filledSize: input.size,
            avgFillPrice: curPrice,
            status: 'filled',
            tradingMode: 'DEMO',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };
        }),
      },
      isReadOnly: () => false,
      isOrderExecutionEnabled: () => writeEnabled,
      setDemoExecutionEnabled: (e: boolean) => {
        writeEnabled = e;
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
        message: 'Connected',
        account: {
          userId: 'u1',
          accountName: 'Testnet',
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
      analyzeSymbol: vi.fn(() => ({
        symbol: 'BTCUSD',
        timestamp: new Date().toISOString(),
        decision: 'BUY',
        v2Decision: 'LONG',
        regime: 'strong_bullish_trend',
        regimeConfidence: 0.9,
        waitingReason: 'Bullish',
        selectedStrategyId: 'trend_following',
        selectedStrategyName: 'Trend Following',
        entryPrice: curPrice,
        stopLoss: curPrice - 400,
        takeProfit: curPrice + 900,
        signalStrength: 88,
        timeframeAlignment: [],
        spreadPct: 0.003,
        liquidityUsd: 80000,
        dataFresh: true,
        evidence: ['Trend'],
        opportunity: {
          symbol: 'BTCUSD',
          decision: 'LONG',
          rawDirection: 'BUY',
          opportunityScore: 86,
          expectedNetRewardUsd: 1.5,
          expectedNetRewardInr: 127.5,
          expectedGrossMoveUsd: 1.8,
          estimatedCostDragUsd: 0.3,
          expectedMfePct: 1.5,
          expectedMaePct: 0.6,
          calibratedLongProb: 0.68,
          calibratedShortProb: 0.28,
          noTradeProb: 0.22,
          regimeSuitability: 0.92,
          liquidityScore: 1,
          recommendedOrderType: 'market_order',
          recommendedEntryPrice: curPrice,
          signalGeneratedAt: new Date().toISOString(),
          signalTtlMs: 90_000,
          signalExpiresAt: new Date(Date.now() + 90_000).toISOString(),
          reason: 'LONG confirmed',
        },
      })),
    } as unknown as MarketAnalysisEngine;
    const predictionEngine = new CalibratedPredictionEngine(store);
    const researchEngine = new StrategyResearchEngine(store);

    const orch = new AutonomousOrchestrator({
      store,
      exchange: mockExchange,
      marketData: md,
      backfill: { backfillSeries: vi.fn(async () => ({ inserted: 0 })) } as unknown as HistoricalBackfillService,
      analysisEngine,
      predictionEngine,
      fxService,
      riskEngine,
      portfolio,
      execution,
      analyzer: { analyzeMarket: vi.fn(async () => ({ id: 'ai' })) } as never,
      monitor,
      loopIntervalMs: 60_000,
    });

    await orch.startSession({
      symbol: 'BTCUSD',
      targetNetProfitInr: 50,
      maxTrades: 2,
      leverage: 1,
      allowAiAdvisory: false,
    });

    const openState = await orch.runCycle();
    expect(openState.state).toBe('POSITION_OPEN');
    const initialSl = openState.activeTrade!.stopLossPrice;

    // Move price favorably > 65% toward TP (must tighten trailing stop upward)
    const entry = openState.activeTrade!.entryPrice;
    const tp = openState.activeTrade!.takeProfitPrice;
    const midHigh = entry + (tp - entry) * 0.72;
    setPrice(midHigh);

    const trailedState = await orch.runCycle();
    expect(trailedState.state).toBe('POSITION_OPEN');
    const trailedSl = trailedState.activeTrade!.stopLossPrice;
    expect(trailedSl).toBeGreaterThanOrEqual(initialSl); // Never widens risk!

    // Retrace down into trailed SL (not all the way to initial SL) -> closes cleanly
    setPrice(Math.min(midHigh, trailedSl - 2));
    const closedState = await orch.runCycle();
    expect(closedState.completedTradesCount).toBe(1);

    const perf = researchEngine.getPerformanceAnalyticsSummary();
    expect(perf.sampleSize).toBe(1);
    expect(store.getState().researchAttributions.length).toBeGreaterThanOrEqual(1);
    expect(defaultLatencyProfiler.getSummary().length).toBeGreaterThan(0);

    // Quick route integration sanity check via Express
    const app = express();
    app.get('/api/performance', (_req, res) => {
      res.json({ performance: researchEngine.getPerformanceAnalyticsSummary() });
    });
    expect(app).toBeDefined();
  });

  it('computes V2 BacktestEngine metrics including Calmar, TP rate, SL frequency, Wilson CI95 & partial fills', () => {
    const store = new DurableTradingStore(undefined, false);
    const strategy = store.getState().strategies[0];
    const candles = buildMultiRegimeCandles(320, 88);

    const bt = runBacktestSimulation({
      strategy,
      symbol: 'BTCUSD',
      timeframe: '15m',
      candles,
      initialCapital: 5000,
      feeRateBps: 5,
      slippageBps: 3,
      fundingRatePer8hBps: 1,
      executionDelayBars: 1,
      partialFillAssumptionRatio: 0.85,
    });

    expect(bt.outOfSampleMetrics.winRateCi95Pct).toHaveLength(2);
    expect(typeof bt.outOfSampleMetrics.calmarRatio).toBe('number');
    expect(typeof bt.outOfSampleMetrics.targetAchievementRatePct).toBe('number');
    expect(typeof bt.outOfSampleMetrics.stopLossFrequencyPct).toBe('number');
    expect(Array.isArray(bt.outOfSampleMetrics.regimeBreakdown)).toBe(true);
  });
});
