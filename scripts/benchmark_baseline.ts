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
import { MarketDataEngine } from '../src/backend/market-data/engine.ts';
import { SystemMonitor } from '../src/backend/monitoring/logger.ts';
import { PortfolioManager } from '../src/backend/portfolio/manager.ts';
import { CalibratedPredictionEngine } from '../src/backend/prediction/calibratedModel.ts';
import { RiskEngine } from '../src/backend/risk/engine.ts';
import type { NormalizedCandle, ProductSpec } from '../src/shared/types/trading.ts';

function generateMultiRegimeCandles(count = 720, seed = 42): NormalizedCandle[] {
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

function computeECE(bins: Array<{ predictedMean: number; empiricalWinRate: number; count: number }>): number {
  const total = bins.reduce((acc, b) => acc + b.count, 0);
  if (total === 0) return 0;
  return Number(
    bins.reduce((acc, b) => acc + (b.count / total) * Math.abs(b.predictedMean - b.empiricalWinRate), 0).toFixed(4)
  );
}

async function runBaselineAudit() {
  const store = new DurableTradingStore(undefined, false);
  const monitor = new SystemMonitor(store);
  const marketData = new MarketDataEngine(store, monitor);
  const riskEngine = new RiskEngine(store);
  const exchange = new DeltaExchangeClient({ apiKey: 'test_k', apiSecret: 'test_s' });
  const portfolio = new PortfolioManager({ store, exchange, marketData, monitor });
  const execution = new DemoExecutionEngine({
    store,
    exchange,
    marketData,
    riskEngine,
    portfolio,
    monitor,
  });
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

  // 1. Latency benchmarks (30 iterations on 400-bar window)
  const sample400 = candles.slice(-400);
  const indTimes: number[] = [];
  const featTimes: number[] = [];
  const analysisTimes: number[] = [];
  const inferTimes: number[] = [];
  const riskTimes: number[] = [];

  // Warmup training once
  const trainStart = performance.now();
  const model = predictionEngine.trainAndRegister('BTCUSD', '15m', candles);
  const trainMs = Number((performance.now() - trainStart).toFixed(3));

  for (let iter = 0; iter < 30; iter++) {
    const t0 = performance.now();
    const series = computeIndicatorSeries(sample400);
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
      clientOrderId: `bench_${iter}`,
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

    indTimes.push(t1 - t0);
    featTimes.push(t2 - t1);
    analysisTimes.push(t3 - t2);
    inferTimes.push(t4 - t3);
    riskTimes.push(t5 - t4);
  }

  // 2. Backtest all strategies across the 720-bar multi-regime dataset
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
      oosProfitFactor: bt.outOfSampleMetrics.profitFactor,
      oosExpectancy: bt.outOfSampleMetrics.expectancy,
      oosMaxDrawdownPct: bt.outOfSampleMetrics.maxDrawdownPct,
      oosSharpe: bt.outOfSampleMetrics.sharpeRatio,
    };
  });

  // 3. Check current capability gaps
  const dq = marketData.getDataQualityReport('BTCUSD', '15m');

  const baseline = {
    capturedAt: new Date().toISOString(),
    version: 'V1_BASELINE',
    dataset: {
      symbol: 'BTCUSD',
      timeframe: '15m',
      bars: candles.length,
      regimes: ['bull', 'sideways', 'bear', 'volatile_breakout'],
    },
    predictionAndCalibration: {
      algorithm: model.algorithm,
      sampleCount: model.sampleCount,
      walkForwardFolds: model.walkForwardFolds,
      leakageCheckPassed: model.leakageCheckPassed,
      longOosAccuracy: model.outOfSampleAccuracy,
      longBrierScore: model.brierScore,
      longLogLoss: model.logLoss,
      longECE: computeECE(model.calibrationBins),
      shortOosAccuracy: model.shortOutOfSampleAccuracy ?? null,
      shortBrierScore: model.shortBrierScore ?? null,
      shortECE: model.shortCalibrationBins ? computeECE(model.shortCalibrationBins) : null,
      driftWarning: model.driftWarning,
      trainTimeMs: trainMs,
      limitationsIdentified: [
        'Predicts full indicator series recomputed on every predictSetup/analyzeSymbol call (O(N) non-incremental)',
        'Uses single logistic regression without tree/boosting or isotonic calibration comparison',
        'No dedicated NO_TRADE probability head, MAE/MFE estimator, or ROC-AUC/precision/recall/balancedAccuracy tracking',
        'No nested hyperparameter optimization or champion/challenger shadow model lifecycle',
        'No post-trade research attribution or execution quality slippage/shortfall tracker',
      ],
    },
    latenciesMs: {
      indicatorSeries400BarsAvg: Number(mean(indTimes).toFixed(3)),
      indicatorSeries400BarsP95: Number(p95(indTimes).toFixed(3)),
      featureVectorAvg: Number(mean(featTimes).toFixed(3)),
      marketAnalysisCycleAvg: Number(mean(analysisTimes).toFixed(3)),
      marketAnalysisCycleP95: Number(p95(analysisTimes).toFixed(3)),
      modelInferenceAvg: Number(mean(inferTimes).toFixed(3)),
      riskValidationAvg: Number(mean(riskTimes).toFixed(3)),
    },
    strategyBacktestOOS: strategyReports,
    aggregateOosSummary: {
      totalOosTrades: strategyReports.reduce((a, r) => a + r.oosTrades, 0),
      meanOosNetProfit: Number(mean(strategyReports.map((r) => r.oosNetProfit)).toFixed(2)),
      meanOosProfitFactor: Number(mean(strategyReports.map((r) => r.oosProfitFactor)).toFixed(2)),
      maxOosDrawdownPct: Math.max(...strategyReports.map((r) => r.oosMaxDrawdownPct)),
    },
    dataQuality: {
      missingIntervals: dq.missingIntervals.length,
      duplicateRejections: dq.duplicateRejections,
      revisionCount: dq.revisionCount,
    },
    executionQualityBaseline: {
      tracksImplementationShortfall: false,
      tracksSignalStalenessTtl: false,
      tracksLimitVsMarketRouting: false,
      tracksLatencyHistograms: false,
      tracksTrailingOrMomentumExit: false,
    },
  };

  const outDir = path.resolve(process.cwd(), 'reports');
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, 'baseline_v1.json');
  fs.writeFileSync(outPath, JSON.stringify(baseline, null, 2), 'utf8');
  console.log('SAVED_BASELINE:', outPath);
  console.log(JSON.stringify(baseline, null, 2));
}

void runBaselineAudit();
