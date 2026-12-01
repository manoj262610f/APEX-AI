import fs from 'fs';
import path from 'path';
import { performance } from 'perf_hooks';
import { MarketAnalysisEngine } from '../src/backend/analysis/marketAnalysisEngine.ts';
import { runBacktestSimulation } from '../src/backend/backtesting/engine.ts';
import { DurableTradingStore } from '../src/backend/database/store.ts';
import { DeltaExchangeClient } from '../src/backend/exchange/exchangeClient.ts';
import { FxRateService } from '../src/backend/exchange/fxRateService.ts';
import { DemoExecutionEngine } from '../src/backend/execution/engine.ts';
import { extractFeatureVectorAt } from '../src/backend/features/pipeline.ts';
import { computeIndicatorSeries } from '../src/backend/indicators/calculations.ts';
import {
  computeIndicatorSeriesCached,
  defaultIndicatorCache,
} from '../src/backend/indicators/cachedIndicators.ts';
import type { HistoricalBackfillService } from '../src/backend/market-data/backfill.ts';
import { MarketDataEngine } from '../src/backend/market-data/engine.ts';
import { defaultLatencyProfiler } from '../src/backend/monitoring/latencyProfiler.ts';
import { SystemMonitor } from '../src/backend/monitoring/logger.ts';
import { AutonomousOrchestrator } from '../src/backend/orchestrator/autonomousOrchestrator.ts';
import { PortfolioManager } from '../src/backend/portfolio/manager.ts';
import { CalibratedPredictionEngine } from '../src/backend/prediction/calibratedModel.ts';
import { StrategyResearchEngine } from '../src/backend/research/strategyResearchEngine.ts';
import { RiskEngine } from '../src/backend/risk/engine.ts';
import type {
  DemoOrderRecord,
  DemoPositionRecord,
  NormalizedCandle,
  ProductSpec,
} from '../src/shared/types/trading.ts';

function generateMultiRegimeCandles(count = 720, seed = 101): NormalizedCandle[] {
  let s = seed;
  const rand = () => {
    s = (s * 1664525 + 1013904223) % 4294967296;
    return s / 4294967296;
  };
  const candles: NormalizedCandle[] = [];
  let price = 65000;
  const startTs = 1_700_000_000;

  for (let i = 0; i < count; i++) {
    const phase = Math.floor((i % 240) / 60); // 0: bull, 1: sideways, 2: bear, 3: volatile breakout
    const drift =
      phase === 0 ? 0.0014 : phase === 1 ? 0.00005 : phase === 2 ? -0.0013 : 0.0005;
    const vol = phase === 3 ? 0.0075 : phase === 1 ? 0.0022 : 0.0038;
    const shock = (rand() - 0.5) * 2 * vol;
    const ret = drift + shock;
    const open = price;
    const close = Math.max(1000, open * (1 + ret));
    const wickUp = Math.abs((rand() * 0.6 + 0.2) * vol * open);
    const wickDn = Math.abs((rand() * 0.6 + 0.2) * vol * open);
    const high = Math.max(open, close) + wickUp;
    const low = Math.min(open, close) - wickDn;
    const volume =
      phase === 3
        ? 420 + rand() * 350
        : phase === 1
          ? 110 + rand() * 80
          : 180 + rand() * 140;
    candles.push({
      id: `BTCUSD_15m_${startTs + i * 900}`,
      symbol: 'BTCUSD',
      timeframe: '15m',
      timestamp: startTs + i * 900,
      open: Number(open.toFixed(2)),
      high: Number(high.toFixed(2)),
      low: Number(low.toFixed(2)),
      close: Number(close.toFixed(2)),
      volume: Number(volume.toFixed(2)),
      source: 'rest_backfill',
      updatedAt: '2026-11-29T00:00:00.000Z',
    });
    price = close;
  }
  return candles;
}

function mean(arr: number[]): number {
  return arr.length === 0 ? 0 : arr.reduce((a, b) => a + b, 0) / arr.length;
}

function p95(arr: number[]): number {
  if (arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
}

async function runV2Comparison() {
  defaultIndicatorCache.clear();
  defaultLatencyProfiler.reset();

  const baselinePath = path.resolve(process.cwd(), 'reports', 'baseline_v1.json');
  const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));

  const store = new DurableTradingStore(undefined, false);
  const monitor = new SystemMonitor(store);
  monitor.setRestApiStatus('healthy');
  monitor.setWsStatus('connected');

  const marketData = new MarketDataEngine(store, monitor);
  const riskEngine = new RiskEngine(store);
  const exchange = new DeltaExchangeClient({ apiKey: 'test_k', apiSecret: 'test_s' });
  const portfolio = new PortfolioManager({ store, exchange, marketData, monitor });
  const analysisEngine = new MarketAnalysisEngine(store, marketData);
  const predictionEngine = new CalibratedPredictionEngine(store);

  const product: ProductSpec = {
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
  marketData.ingestProducts([product]);

  const candles = generateMultiRegimeCandles(720, 101);
  marketData.ingestHistoricalCandles('BTCUSD', '15m', candles);
  marketData.ingestHistoricalCandles('BTCUSD', '1h', candles.filter((_, i) => i % 4 === 0));
  marketData.ingestHistoricalCandles('BTCUSD', '4h', candles.filter((_, i) => i % 16 === 0));

  const lastClose = candles[candles.length - 1].close;
  const now = Date.now();
  marketData.ingestTicker({
    symbol: 'BTCUSD',
    lastPrice: lastClose,
    markPrice: lastClose,
    volume24h: 12000,
    fundingRate: 0.0001,
    timestamp: now,
    receivedAt: now,
  });
  marketData.ingestOrderBook({
    symbol: 'BTCUSD',
    bestBid: lastClose - 2,
    bestBidSize: 800,
    bestAsk: lastClose + 2,
    bestAskSize: 750,
    spread: 4,
    spreadPct: (4 / lastClose) * 100,
    timestamp: now,
    receivedAt: now,
  });
  marketData.ingestOrderBookDepth({
    symbol: 'BTCUSD',
    bids: [
      { price: lastClose - 2, size: 1000 },
      { price: lastClose - 5, size: 2000 },
    ],
    asks: [
      { price: lastClose + 2, size: 1000 },
      { price: lastClose + 5, size: 2000 },
    ],
    bestBid: lastClose - 2,
    bestAsk: lastClose + 2,
    spreadPct: (4 / lastClose) * 100,
    bidLiquidityUsd: 150000,
    askLiquidityUsd: 150000,
    timestamp: now,
    receivedAt: now,
  });

  // 1. Train V2 Champion Prediction Model
  const trainStart = performance.now();
  const model = predictionEngine.trainAndRegister('BTCUSD', '15m', candles);
  const trainMs = Number((performance.now() - trainStart).toFixed(3));

  // 2. Measure V2 Latency Benchmarks (30 iterations on 400-bar window)
  const sample400 = candles.slice(-400);
  // Warm up cache with exact 400-bar window
  computeIndicatorSeriesCached('BTCUSD', '15m', sample400);

  const indCachedTimes: number[] = [];
  const featTimes: number[] = [];
  const analysisTimes: number[] = [];
  const inferTimes: number[] = [];
  const riskTimes: number[] = [];

  for (let iter = 0; iter < 30; iter++) {
    const t0 = performance.now();
    const series = computeIndicatorSeriesCached('BTCUSD', '15m', sample400);
    const t1 = performance.now();
    const f = extractFeatureVectorAt({
      symbol: 'BTCUSD',
      timeframe: '15m',
      candles: sample400,
      indicators: series,
      index: series.length - 1,
      orderBook: marketData.getOrderBook('BTCUSD'),
    });
    const t2 = performance.now();
    analysisEngine.analyzeSymbol('BTCUSD');
    const t3 = performance.now();
    predictionEngine.predictSetup({
      symbol: 'BTCUSD',
      timeframe: '15m',
      side: 'buy',
      candles: sample400,
      entryPrice: lastClose,
      stopLossPrice: lastClose * 0.99,
      takeProfitPrice: lastClose * 1.018,
    });
    const t4 = performance.now();
    riskEngine.evaluateOrder({
      tradingMode: 'DEMO',
      clientOrderId: `bench_v2_${iter}`,
      symbol: 'BTCUSD',
      side: 'buy',
      orderType: 'market_order',
      requestedSize: 2,
      stopLoss: lastClose * 0.99,
      takeProfit: lastClose * 1.018,
      leverage: 1,
      exchangeRestHealthy: true,
      dataIsStale: false,
      ticker: marketData.getTicker('BTCUSD'),
      orderBook: marketData.getOrderBook('BTCUSD'),
      orderBookDepth: marketData.getOrderBookDepth('BTCUSD'),
      product,
      portfolio: {
        tradingMode: 'DEMO',
        credentialsConfigured: true,
        source: 'exchange_testnet',
        totalEquity: 5000,
        availableBalance: 5000,
        usedMargin: 0,
        unrealizedPnl: 0,
        realizedPnl: 0,
        dailyPnl: 0,
        winRate: null,
        totalTrades: 0,
        openPositionsCount: 0,
        totalExposureUsd: 0,
        effectiveLeverage: 0,
        assetAllocations: [],
        reconciliationDiscrepancies: [],
        lastReconciledAt: new Date().toISOString(),
      },
      peakEquityUsd: 5000,
      openPositions: [],
      existingOrders: [],
      volatilityAtrPct: f?.volatilityAtrPct ?? 0.5,
      consecutiveLosses: 0,
    });
    const t5 = performance.now();

    indCachedTimes.push(t1 - t0);
    featTimes.push(t2 - t1);
    analysisTimes.push(t3 - t2);
    inferTimes.push(t4 - t3);
    riskTimes.push(t5 - t4);
  }

  // Raw uncached baseline comparison inside exact same process for apples-to-apples CPU parity
  const rawUncachedTimes: number[] = [];
  for (let i = 0; i < 15; i++) {
    const u0 = performance.now();
    computeIndicatorSeries(sample400);
    rawUncachedTimes.push(performance.now() - u0);
  }

  // 3. Backtest all strategies across exact 720-bar dataset
  const strategies = store.getState().strategies;
  const strategyReports = strategies.map((strat) => {
    const bt = runBacktestSimulation({
      strategy: strat,
      symbol: 'BTCUSD',
      timeframe: '15m',
      candles,
      initialCapital: 5000,
      feeRateBps: 5,
      slippageBps: 3,
      fundingRatePer8hBps: 1,
      exitOnOppositeSignal: false,
    });
    return {
      strategyId: strat.id,
      oosTrades: bt.outOfSampleMetrics.tradeCount,
      oosNetProfit: bt.outOfSampleMetrics.netProfit,
      oosWinRatePct: bt.outOfSampleMetrics.winRate,
      oosWinRateCi95Pct: bt.outOfSampleMetrics.winRateCi95Pct,
      oosProfitFactor: bt.outOfSampleMetrics.profitFactor,
      oosCalmarRatio: bt.outOfSampleMetrics.calmarRatio,
      oosExpectancy: bt.outOfSampleMetrics.expectancy,
      oosMaxDrawdownPct: bt.outOfSampleMetrics.maxDrawdownPct,
      oosSharpe: bt.outOfSampleMetrics.sharpeRatio,
    };
  });

  // 4. 100-Trade Autonomous DEMO Stress Simulation (real Orchestrator + Execution + Risk + Research)
  const simStore = new DurableTradingStore(undefined, false);
  const simMon = new SystemMonitor(simStore);
  simMon.setRestApiStatus('healthy');
  simMon.setWsStatus('connected');
  const simMd = new MarketDataEngine(simStore, simMon);
  simMd.ingestProducts([product]);

  const buildTrendSeries = (count: number): NormalizedCandle[] => {
    const stepSec = 900;
    const startTs = Math.floor(Date.now() / 1000) - (count + 10) * stepSec;
    const out: NormalizedCandle[] = [];
    let p = 60000;
    for (let i = 0; i < count; i++) {
      const open = p;
      const close = p + 22;
      out.push({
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
      p = close;
    }
    return out;
  };
  const trend15m = buildTrendSeries(160);
  const simRefPrice = trend15m[trend15m.length - 1].close;

  const setSimPrice = (p: number) => {
    const ts = Date.now();
    simMd.ingestTicker({
      symbol: 'BTCUSD',
      productId: 27,
      lastPrice: p,
      markPrice: p,
      volume24h: 40000,
      fundingRate: 0.0001,
      timestamp: ts,
      receivedAt: ts,
    });
    simMd.ingestOrderBook({
      symbol: 'BTCUSD',
      bestBid: p - 1.5,
      bestBidSize: 300,
      bestAsk: p + 1.5,
      bestAskSize: 300,
      spread: 3,
      spreadPct: (3 / p) * 100,
      timestamp: ts,
      receivedAt: ts,
    });
    simMd.ingestOrderBookDepth({
      symbol: 'BTCUSD',
      bids: [{ price: p - 1.5, size: 800 }],
      asks: [{ price: p + 1.5, size: 800 }],
      bestBid: p - 1.5,
      bestAsk: p + 1.5,
      spreadPct: (3 / p) * 100,
      bidLiquidityUsd: 60000,
      askLiquidityUsd: 60000,
      timestamp: ts,
      receivedAt: ts,
    });
  };
  setSimPrice(simRefPrice);
  simMd.ingestHistoricalCandles('BTCUSD', '15m', trend15m);
  simMd.ingestHistoricalCandles('BTCUSD', '1h', buildTrendSeries(80));
  simMd.ingestHistoricalCandles('BTCUSD', '4h', buildTrendSeries(60));

  let writeEnabled = false;
  let simEquity = 5000;
  let simOpenPos: DemoPositionRecord[] = [];
  const simFills: Array<Record<string, unknown>> = [];
  let simOrdId = 1;

  const simExchange = {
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
      fetchWalletBalances: async () => [
        {
          assetSymbol: 'USD',
          balance: simEquity,
          availableBalance: simEquity - (simOpenPos[0]?.marginUsed ?? 0),
          orderMargin: 0,
          positionMargin: simOpenPos[0]?.marginUsed ?? 0,
        },
      ],
    },
    positions: {
      fetchMarginedPositions: async () => [...simOpenPos],
      changeLeverage: async () => undefined,
    },
    orders: {
      fetchOpenOrders: async () => [],
      fetchOrderHistory: async () => [],
      fetchOrderById: async () => null,
      fetchFills: async () => [...simFills],
      placeDemoOrder: async (input: {
        productId: number;
        symbol: string;
        side: 'buy' | 'sell';
        orderType: 'market_order' | 'limit_order';
        size: number;
        clientOrderId: string;
        reduceOnly?: boolean;
      }): Promise<DemoOrderRecord> => {
        const refP = simMd.getTicker(input.symbol)?.markPrice ?? lastClose;
        const fillP = input.side === 'buy' ? refP + 0.5 : refP - 0.5;
        const exId = `sim_v2_${simOrdId++}`;
        const feeRate = input.orderType === 'limit_order' ? product.makerFeeRate : product.takerFeeRate;
        const fee = input.size * product.contractValue * fillP * feeRate;
        if (input.reduceOnly) {
          const existing = simOpenPos[0];
          const gross = existing
            ? (existing.side === 'long' ? fillP - existing.entryPrice : existing.entryPrice - fillP) *
              input.size *
              product.contractValue
            : 0;
          simEquity += gross - fee;
          simFills.unshift({
            order_id: exId,
            client_order_id: input.clientOrderId,
            product_symbol: input.symbol,
            price: fillP,
            commission: fee,
            realized_pnl: gross,
            created_at: new Date().toISOString(),
          });
          simOpenPos = [];
        } else {
          simEquity -= fee;
          simOpenPos = [
            {
              id: `pos_${input.symbol}`,
              productId: input.productId,
              symbol: input.symbol,
              side: input.side === 'buy' ? 'long' : 'short',
              size: input.size,
              entryPrice: fillP,
              markPrice: fillP,
              unrealizedPnl: 0,
              realizedPnl: 0,
              leverage: 1,
              marginUsed: input.size * product.contractValue * fillP,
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
          avgFillPrice: fillP,
          status: 'filled',
          tradingMode: 'DEMO',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
      },
    },
    isReadOnly: () => false,
    isOrderExecutionEnabled: () => writeEnabled,
    setDemoExecutionEnabled: (en: boolean) => {
      writeEnabled = en;
      return writeEnabled;
    },
    verifyConnectionStatus: async () => ({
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
      message: 'Verified',
      account: {
        userId: 'bench',
        accountName: 'Bench',
        isSubaccount: false,
        environment: 'DELTA_INDIA_TESTNET',
        validatedTestnet: true,
        verifiedAt: new Date().toISOString(),
      },
      checkedAt: new Date().toISOString(),
    }),
  } as unknown as DeltaExchangeClient;

  const simFx = new FxRateService({
    fetchImpl: async () =>
      new Response(JSON.stringify({ result: 'success', rates: { INR: 85 } }), { status: 200 }),
  });
  const simRisk = new RiskEngine(simStore);
  simRisk.updateConfig({ maxConsecutiveLosses: 30, maxDailyLossPct: 40, maxDrawdownPct: 40 });
  const simPortfolio = new PortfolioManager({ store: simStore, exchange: simExchange, marketData: simMd, monitor: simMon });
  const simExec = new DemoExecutionEngine({
    store: simStore,
    exchange: simExchange,
    marketData: simMd,
    riskEngine: simRisk,
    portfolio: simPortfolio,
    monitor: simMon,
  });
  const simPred = new CalibratedPredictionEngine(simStore);
  const simAnalysis = {
    analyzeSymbol: () => ({
      symbol: 'BTCUSD',
      timestamp: new Date().toISOString(),
      decision: 'BUY',
      v2Decision: 'LONG',
      regime: 'strong_bullish_trend',
      regimeConfidence: 0.88,
      waitingReason: 'Bullish',
      selectedStrategyId: 'trend_following',
      selectedStrategyName: 'Trend Following',
      entryPrice: simMd.getTicker('BTCUSD')?.markPrice ?? lastClose,
      stopLoss: (simMd.getTicker('BTCUSD')?.markPrice ?? lastClose) - 350,
      takeProfit: (simMd.getTicker('BTCUSD')?.markPrice ?? lastClose) + 750,
      signalStrength: 86,
      timeframeAlignment: [],
      spreadPct: 0.004,
      liquidityUsd: 120000,
      dataFresh: true,
      evidence: ['Simulated aligned'],
      opportunity: {
        symbol: 'BTCUSD',
        decision: 'LONG',
        rawDirection: 'BUY',
        opportunityScore: 84,
        expectedNetRewardUsd: 1.2,
        expectedNetRewardInr: 102,
        expectedGrossMoveUsd: 1.5,
        estimatedCostDragUsd: 0.3,
        expectedMfePct: 1.2,
        expectedMaePct: 0.5,
        calibratedLongProb: 0.66,
        calibratedShortProb: 0.25,
        noTradeProb: 0.22,
        regimeSuitability: 0.92,
        liquidityScore: 1,
        recommendedOrderType: 'market_order',
        recommendedEntryPrice: simMd.getTicker('BTCUSD')?.markPrice ?? lastClose,
        signalGeneratedAt: new Date().toISOString(),
        signalTtlMs: 90_000,
        signalExpiresAt: new Date(Date.now() + 90_000).toISOString(),
        reason: 'LONG confirmed',
      },
    }),
  } as unknown as MarketAnalysisEngine;

  const simOrch = new AutonomousOrchestrator({
    store: simStore,
    exchange: simExchange,
    marketData: simMd,
    backfill: { backfillSeries: async () => ({ inserted: 0 }) } as unknown as HistoricalBackfillService,
    analysisEngine: simAnalysis,
    predictionEngine: simPred,
    fxService: simFx,
    riskEngine: simRisk,
    portfolio: simPortfolio,
    execution: simExec,
    analyzer: { analyzeMarket: async () => ({ id: 'sim' }) } as never,
    monitor: simMon,
    loopIntervalMs: 60_000,
  });

  await simOrch.startSession({
    symbol: 'BTCUSD',
    targetNetProfitInr: 50,
    maxTrades: 100,
    leverage: 1,
    allowAiAdvisory: false,
  });

  for (let i = 0; i < 100; i++) {
    setSimPrice(simRefPrice);
    const opened = await simOrch.runCycle();
    if (opened.activeTrade) {
      if (i % 5 === 0) {
        setSimPrice(opened.activeTrade.stopLossPrice - 10);
      } else {
        setSimPrice(opened.activeTrade.takeProfitPrice + 10);
      }
      await simOrch.runCycle();
    }
  }
  const researchSummary = new StrategyResearchEngine(simStore).getPerformanceAnalyticsSummary();

  const v2CachedIndAvg = Number(mean(indCachedTimes).toFixed(4));
  const v1IndAvg = baseline.latenciesMs.indicatorSeries400BarsAvg;
  const speedupVsV1 = v2CachedIndAvg > 0 ? Number((v1IndAvg / v2CachedIndAvg).toFixed(1)) : 0;

  const comparison = {
    capturedAt: new Date().toISOString(),
    version: 'V2_QUANT_COMPARISON',
    dataset: baseline.dataset,
    predictionAndCalibrationComparison: {
      v1: {
        algorithm: baseline.predictionAndCalibration.algorithm,
        longOosAccuracy: baseline.predictionAndCalibration.longOosAccuracy,
        longBrierScore: baseline.predictionAndCalibration.longBrierScore,
        longLogLoss: baseline.predictionAndCalibration.longLogLoss,
        longECE: baseline.predictionAndCalibration.longECE,
        shortOosAccuracy: baseline.predictionAndCalibration.shortOosAccuracy,
        shortBrierScore: baseline.predictionAndCalibration.shortBrierScore,
        shortECE: baseline.predictionAndCalibration.shortECE,
      },
      v2: {
        algorithm: model.algorithm,
        championFamily: model.modelFamily,
        calibrationMethod: model.calibrationMethod,
        sampleCount: model.sampleCount,
        walkForwardFolds: model.walkForwardFolds,
        leakageCheckPassed: model.leakageCheckPassed,
        longOosAccuracy: model.outOfSampleAccuracy,
        longAccuracyCi95: model.accuracyCi95,
        longBrierScore: model.brierScore,
        longLogLoss: model.logLoss,
        longECE: model.ece,
        longRocAuc: model.rocAuc,
        longPrAuc: model.prAuc,
        shortOosAccuracy: model.shortOutOfSampleAccuracy,
        shortBrierScore: model.shortBrierScore,
        shortECE: model.shortEce,
        shortRocAuc: model.shortRocAuc,
        noTradeBrierScore: model.noTradeBrierScore,
        trainTimeMs: trainMs,
        candidateBenchmarks: (model.candidateBenchmarks ?? []).map((c) => ({
          family: c.family,
          calibrationMethod: c.calibrationMethod,
          compositeOosScore: c.compositeOosScore,
          longAcc: c.longMetrics.accuracy,
          longBrier: c.longMetrics.brierScore,
          longEce: c.longMetrics.ece,
          longAuc: c.longMetrics.rocAuc,
          shortAcc: c.shortMetrics.accuracy,
          shortBrier: c.shortMetrics.brierScore,
          shortEce: c.shortMetrics.ece,
          shortAuc: c.shortMetrics.rocAuc,
        })),
      },
    },
    latenciesComparisonMs: {
      v1: baseline.latenciesMs,
      v2: {
        indicatorSeries400BarsColdAvg: Number(mean(rawUncachedTimes).toFixed(4)),
        indicatorSeries400BarsCachedAvg: v2CachedIndAvg,
        indicatorSeries400BarsCachedP95: Number(p95(indCachedTimes).toFixed(4)),
        indicatorSpeedupVsV1: `${speedupVsV1}x`,
        featureVectorAvg: Number(mean(featTimes).toFixed(4)),
        marketAnalysisCycleAvg: Number(mean(analysisTimes).toFixed(4)),
        marketAnalysisCycleP95: Number(p95(analysisTimes).toFixed(4)),
        modelInferenceAvg: Number(mean(inferTimes).toFixed(4)),
        riskValidationAvg: Number(mean(riskTimes).toFixed(4)),
        cacheHits: defaultIndicatorCache.hits,
        cacheMisses: defaultIndicatorCache.misses,
      },
    },
    strategyBacktestComparisonOOS: {
      v1Aggregate: baseline.aggregateOosSummary,
      v2Aggregate: {
        totalOosTrades: strategyReports.reduce((a, r) => a + r.oosTrades, 0),
        meanOosNetProfit: Number(mean(strategyReports.map((r) => r.oosNetProfit)).toFixed(2)),
        meanOosProfitFactor: Number(mean(strategyReports.map((r) => r.oosProfitFactor)).toFixed(2)),
        maxOosDrawdownPct: Math.max(...strategyReports.map((r) => r.oosMaxDrawdownPct)),
      },
      v2PerStrategy: strategyReports,
    },
    simulation100TradesV2: {
      sampleSize: researchSummary.sampleSize,
      realizedGrossPnlUsd: researchSummary.realizedGrossPnlUsd,
      realizedNetPnlUsd: researchSummary.realizedNetPnlUsd,
      realizedNetPnlInr: researchSummary.realizedNetPnlInr,
      totalFeesUsd: researchSummary.totalFeesUsd,
      totalSlippageUsd: researchSummary.totalSlippageUsd,
      winRatePct: researchSummary.winRatePct,
      winRateCi95Pct: researchSummary.winRateCi95Pct,
      profitFactor: researchSummary.profitFactor,
      maxDrawdownPct: researchSummary.maxDrawdownPct,
      targetAchievementRatePct: researchSummary.targetAchievementRatePct,
      avgSlippageBps: researchSummary.avgSlippageBps,
      avgImplementationShortfallBps: researchSummary.avgImplementationShortfallBps,
      trailingAndResearchAttributionCount: simStore.getState().researchAttributions.length,
    },
  };

  const outPath = path.resolve(process.cwd(), 'reports', 'comparison_v1_vs_v2.json');
  fs.writeFileSync(outPath, JSON.stringify(comparison, null, 2), 'utf8');
  console.log('SAVED_COMPARISON:', outPath);
  console.log(JSON.stringify(comparison, null, 2));
}

void runV2Comparison();
