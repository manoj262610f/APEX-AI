import { describe, expect, it } from 'vitest';
import { DurableTradingStore } from '../../src/backend/database/store.ts';
import { CalibratedPredictionEngine } from '../../src/backend/prediction/calibratedModel.ts';
import { RiskEngine } from '../../src/backend/risk/engine.ts';
import { DEFAULT_RISK_LIMITS } from '../../src/shared/constants/trading.ts';
import type { NormalizedCandle, ProductSpec } from '../../src/shared/types/trading.ts';

function buildDowntrendCandles(count: number, startTs = 1_700_000_000): NormalizedCandle[] {
  const list: NormalizedCandle[] = [];
  let price = 68000;
  for (let i = 0; i < count; i++) {
    const open = price;
    const close = Math.max(5000, price - 25);
    list.push({
      id: `BTCUSD_15m_${startTs + i * 900}`,
      symbol: 'BTCUSD',
      timeframe: '15m',
      timestamp: startTs + i * 900,
      open,
      high: open + 35,
      low: close - 35,
      close,
      volume: 180 + (i % 5) * 15,
      source: 'rest_backfill',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    price = close;
  }
  return list;
}

describe('Calibrated Short/Long Gating & Inverse Contract Risk Checks', () => {
  it('trains independent short weights and fails closed when data is insufficient or model drifts', () => {
    const store = new DurableTradingStore(undefined, false);
    const engine = new CalibratedPredictionEngine(store);

    // Insufficient data -> approved must be false (cannot be bypassed)
    const tinyPred = engine.predictSetup({
      symbol: 'BTCUSD',
      timeframe: '15m',
      side: 'sell',
      candles: buildDowntrendCandles(25),
      entryPrice: 60000,
      stopLossPrice: 60500,
      takeProfitPrice: 59200,
    });
    expect(tinyPred.insufficientData).toBe(true);
    expect(tinyPred.approved).toBe(false);
    expect(tinyPred.rejectionReason).toContain('Insufficient');

    // Train on downtrend candles -> verify separate short model weights exist and predict downtrend sell cleanly
    const candles = buildDowntrendCandles(200);
    const model = engine.trainAndRegister('BTCUSD', '15m', candles);
    expect(Array.isArray(model.shortWeights)).toBe(true);
    expect(typeof model.shortBias).toBe('number');
    expect(model.leakageCheckPassed).toBe(true);

    const shortPred = engine.predictSetup({
      symbol: 'BTCUSD',
      timeframe: '15m',
      side: 'sell',
      candles,
      entryPrice: candles[candles.length - 1].close,
      stopLossPrice: candles[candles.length - 1].close + 300,
      takeProfitPrice: candles[candles.length - 1].close - 600,
    });
    expect(shortPred.approved).toBe(true);
    expect(shortPred.tpBeforeSlProbability).toBeGreaterThan(0.5);

    // Force drift on short Brier score -> predictSetup must reject with approved=false
    store.upsertModelRegistryEntry({
      ...model,
      shortBrierScore: 0.42,
      shortOutOfSampleAccuracy: 0.35,
    });
    const driftedPred = engine.predictSetup({
      symbol: 'BTCUSD',
      timeframe: '15m',
      side: 'sell',
      candles,
      entryPrice: candles[candles.length - 1].close,
      stopLossPrice: candles[candles.length - 1].close + 300,
      takeProfitPrice: candles[candles.length - 1].close - 600,
    });
    expect(driftedPred.approved).toBe(false);
    expect(driftedPred.rejectionReason).toContain('drift warning');
  });

  it('rejects missing contractValue in RiskEngine and evaluates inverse contract notional correctly', () => {
    const store = new DurableTradingStore(undefined, false);
    const riskEngine = new RiskEngine(store);
    riskEngine.updateConfig({
      ...DEFAULT_RISK_LIMITS,
      maxOpenPositions: 1,
      perTradeRiskPct: 2,
      maxPositionSizeUsd: 5000,
    });

    const inverseProduct: ProductSpec = {
      id: 99,
      symbol: 'BTCUSD_INV',
      description: 'BTC Inverse Perpetual',
      contractType: 'inverse_futures',
      settlingAsset: 'BTC',
      quotingAsset: 'USD',
      underlyingAsset: 'BTC',
      tickSize: 0.5,
      contractValue: 1,
      initialMargin: 0.01,
      maintenanceMargin: 0.005,
      makerFeeRate: 0.0002,
      takerFeeRate: 0.0005,
      state: 'live',
    };

    const invalidEval = riskEngine.evaluateOrder({
      tradingMode: 'DEMO',
      clientOrderId: 'c_inv_bad',
      symbol: 'BTCUSD_INV',
      side: 'buy',
      orderType: 'market_order',
      requestedSize: 100,
      stopLoss: 59000,
      takeProfit: 62000,
      leverage: 1,
      exchangeRestHealthy: true,
      dataIsStale: false,
      ticker: {
        symbol: 'BTCUSD_INV',
        lastPrice: 60000,
        markPrice: 60000,
        volume24h: 1000,
        timestamp: Date.now(),
        receivedAt: Date.now(),
      },
      orderBook: {
        symbol: 'BTCUSD_INV',
        bestBid: 59999,
        bestBidSize: 50,
        bestAsk: 60001,
        bestAskSize: 50,
        spread: 2,
        spreadPct: 0.0033,
        timestamp: Date.now(),
        receivedAt: Date.now(),
      },
      orderBookDepth: {
        symbol: 'BTCUSD_INV',
        bids: [{ price: 59999, size: 1000 }],
        asks: [{ price: 60001, size: 1000 }],
        bestBid: 59999,
        bestAsk: 60001,
        spreadPct: 0.0033,
        bidLiquidityUsd: 10000,
        askLiquidityUsd: 10000,
        timestamp: Date.now(),
        receivedAt: Date.now(),
      },
      product: { ...inverseProduct, contractValue: 0 },
      portfolio: {
        tradingMode: 'DEMO',
        credentialsConfigured: true,
        source: 'exchange_testnet',
        totalEquity: 2000,
        availableBalance: 2000,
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
      peakEquityUsd: 2000,
      openPositions: [],
      existingOrders: [],
      volatilityAtrPct: 0.45,
      consecutiveLosses: 0,
    });
    expect(invalidEval.approved).toBe(false);
    expect(invalidEval.reason).toContain('contractValue');

    const validEval = riskEngine.evaluateOrder({
      tradingMode: 'DEMO',
      clientOrderId: 'c_inv_ok',
      symbol: 'BTCUSD_INV',
      side: 'buy',
      orderType: 'market_order',
      requestedSize: 200, // 200 * $1 = $200 notional on inverse contract
      stopLoss: 58500,
      takeProfit: 63000,
      leverage: 1,
      exchangeRestHealthy: true,
      dataIsStale: false,
      ticker: {
        symbol: 'BTCUSD_INV',
        lastPrice: 60000,
        markPrice: 60000,
        volume24h: 1000,
        timestamp: Date.now(),
        receivedAt: Date.now(),
      },
      orderBook: {
        symbol: 'BTCUSD_INV',
        bestBid: 59999,
        bestBidSize: 50,
        bestAsk: 60001,
        bestAskSize: 50,
        spread: 2,
        spreadPct: 0.0033,
        timestamp: Date.now(),
        receivedAt: Date.now(),
      },
      orderBookDepth: {
        symbol: 'BTCUSD_INV',
        bids: [{ price: 59999, size: 1000 }],
        asks: [{ price: 60001, size: 1000 }],
        bestBid: 59999,
        bestAsk: 60001,
        spreadPct: 0.0033,
        bidLiquidityUsd: 20000,
        askLiquidityUsd: 20000,
        timestamp: Date.now(),
        receivedAt: Date.now(),
      },
      product: inverseProduct,
      portfolio: {
        tradingMode: 'DEMO',
        credentialsConfigured: true,
        source: 'exchange_testnet',
        totalEquity: 2000,
        availableBalance: 2000,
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
      peakEquityUsd: 2000,
      openPositions: [],
      existingOrders: [],
      volatilityAtrPct: 0.45,
      consecutiveLosses: 0,
    });
    expect(validEval.approved).toBe(true);
    expect(validEval.computedNotionalUsd).toBe(200);
  });
});
