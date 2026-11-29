import { describe, expect, it } from 'vitest';
import { DurableTradingStore } from '../../src/backend/database/store.ts';
import { MarketAnalysisEngine } from '../../src/backend/analysis/marketAnalysisEngine.ts';
import { MarketDataEngine } from '../../src/backend/market-data/engine.ts';
import { SystemMonitor } from '../../src/backend/monitoring/logger.ts';
import { CalibratedPredictionEngine } from '../../src/backend/prediction/calibratedModel.ts';
import type { NormalizedCandle } from '../../src/shared/types/trading.ts';

function generateSyntheticCandles(count: number, trendPerBar = 25, startTs = 1_700_000_000): NormalizedCandle[] {
  const list: NormalizedCandle[] = [];
  let price = 60000;
  for (let i = 0; i < count; i++) {
    const wave = Math.sin(i / 4) * 80;
    const open = price;
    const close = Math.max(1000, price + trendPerBar + wave * 0.2);
    const high = Math.max(open, close) + 95;
    const low = Math.min(open, close) - 95;
    list.push({
      id: `BTCUSD_15m_${startTs + i * 900}`,
      symbol: 'BTCUSD',
      timeframe: '15m',
      timestamp: startTs + i * 900,
      open,
      high,
      low,
      close,
      volume: 150 + (i % 7) * 20,
      source: 'rest_backfill',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    price = close;
  }
  return list;
}

describe('Market Analysis Engine & Calibrated Prediction Model', () => {
  it('blocks trading on abnormal spread or stale data with clear waiting explanation', () => {
    const store = new DurableTradingStore(undefined, false);
    const monitor = new SystemMonitor(store);
    const md = new MarketDataEngine(store, monitor);
    const analyzer = new MarketAnalysisEngine(store, md);

    // No data -> NO_TRADE with waiting reason
    const staleReport = analyzer.analyzeSymbol('BTCUSD');
    expect(staleReport.decision).toBe('NO_TRADE');
    expect(staleReport.dataFresh).toBe(false);
    expect(staleReport.waitingReason.toLowerCase()).toContain('waiting');

    // Fresh candles + wide abnormal spread -> NO_TRADE abnormal_spread
    const candles = generateSyntheticCandles(120, 15);
    md.ingestHistoricalCandles('BTCUSD', '15m', candles);
    md.ingestTicker({
      symbol: 'BTCUSD',
      lastPrice: 61500,
      markPrice: 61500,
      volume24h: 10000,
      timestamp: Date.now(),
      receivedAt: Date.now(),
    });
    md.ingestOrderBook({
      symbol: 'BTCUSD',
      bestBid: 61000,
      bestBidSize: 5,
      bestAsk: 62000,
      bestAskSize: 5,
      spread: 1000,
      spreadPct: 1.62,
      timestamp: Date.now(),
      receivedAt: Date.now(),
    });

    const spreadReport = analyzer.analyzeSymbol('BTCUSD');
    expect(spreadReport.decision).toBe('NO_TRADE');
    expect(spreadReport.regime).toBe('abnormal_spread');
    expect(spreadReport.waitingReason.toLowerCase()).toContain('spread');
  });

  it('trains walk-forward logistic calibration model with leakage guard and outputs calibrated probabilities', () => {
    const store = new DurableTradingStore(undefined, false);
    const model = new CalibratedPredictionEngine(store);
    const candles = generateSyntheticCandles(240, 20);

    const reg = model.trainAndRegister('BTCUSD', '15m', candles);
    expect(reg.leakageCheckPassed).toBe(true);
    expect(reg.walkForwardFolds).toBeGreaterThanOrEqual(2);
    expect(reg.sampleCount).toBeGreaterThan(100);
    expect(reg.brierScore).toBeGreaterThanOrEqual(0);
    expect(reg.brierScore).toBeLessThanOrEqual(1);
    expect(reg.calibrationBins).toHaveLength(5);

    const pred = model.predictSetup({
      symbol: 'BTCUSD',
      timeframe: '15m',
      side: 'buy',
      candles,
      entryPrice: candles[candles.length - 1].close,
      stopLossPrice: candles[candles.length - 1].close - 400,
      takeProfitPrice: candles[candles.length - 1].close + 800,
    });

    expect(pred.insufficientData).toBe(false);
    expect(pred.calibratedProbability).toBeGreaterThan(0);
    expect(pred.calibratedProbability).toBeLessThan(1);
    expect(pred.tpBeforeSlProbability).toBeGreaterThan(0);
    expect(pred.estimatedNetRiskReward).toBe(2);
  });
});
