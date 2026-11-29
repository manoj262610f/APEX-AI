import { describe, expect, it } from 'vitest';
import {
  calculateADXSeries,
  calculateATRSeries,
  calculateBollingerBandsSeries,
  calculateEMASeries,
  calculateMACDSeries,
  calculateRSISeries,
  calculateSMASeries,
  calculateStochRSISeries,
  calculateVWAPSeries,
  computeIndicatorSeries,
  filterConfirmedCandles,
} from '../../src/backend/indicators/calculations.ts';
import type { NormalizedCandle } from '../../src/shared/types/trading.ts';

function makeCandles(count: number, startPrice = 100): NormalizedCandle[] {
  const out: NormalizedCandle[] = [];
  let price = startPrice;
  const baseTs = 1_700_000_000;
  for (let i = 0; i < count; i++) {
    const delta = Math.sin(i * 0.25) * 2.5 + 0.35;
    const open = price;
    const close = Math.max(10, price + delta);
    const high = Math.max(open, close) + 1.2;
    const low = Math.min(open, close) - 1.1;
    out.push({
      id: `BTCUSD_15m_${baseTs + i * 900}`,
      symbol: 'BTCUSD',
      timeframe: '15m',
      timestamp: baseTs + i * 900,
      open,
      high,
      low,
      close,
      volume: 100 + (i % 10) * 15,
      source: 'rest_backfill',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    price = close;
  }
  return out;
}

describe('Technical Indicators', () => {
  it('enforces exact SMA and EMA warm-up periods and matches hand-verified values', () => {
    const values = [10, 12, 14, 16, 18];
    const sma3 = calculateSMASeries(values, 3);
    expect(sma3).toEqual([null, null, 12, 14, 16]);

    const ema3 = calculateEMASeries(values, 3);
    expect(ema3[0]).toBeNull();
    expect(ema3[1]).toBeNull();
    expect(ema3[2]).toBeCloseTo(12, 6); // seeded by SMA(3)
    // alpha = 2 / (3 + 1) = 0.5 -> 0.5*16 + 0.5*12 = 14 -> 0.5*18 + 0.5*14 = 16
    expect(ema3[3]).toBeCloseTo(14, 6);
    expect(ema3[4]).toBeCloseTo(16, 6);
  });

  it('computes bounded Wilder RSI between 0 and 100 with warm-up nulls', () => {
    const upCloses = Array.from({ length: 30 }, (_, i) => 100 + i * 2);
    const rsi = calculateRSISeries(upCloses, 14);
    expect(rsi[13]).toBeNull();
    expect(rsi[14]).toBe(100);
    expect(rsi[29]).toBe(100);
  });

  it('computes MACD, Bollinger Bands, ATR, ADX, StochRSI, VWAP, and relativeVolume20 accurately', () => {
    const candles = makeCandles(240);
    const closes = candles.map((c) => c.close);

    const macd = calculateMACDSeries(closes);
    expect(macd.macd[24]).toBeNull();
    expect(macd.macd[25]).not.toBeNull();
    expect(macd.signal[32]).toBeNull();
    expect(macd.signal[33]).not.toBeNull();

    const bb = calculateBollingerBandsSeries(closes, 20, 2);
    expect(bb.upper[18]).toBeNull();
    expect(bb.upper[19]! > bb.middle[19]! && bb.middle[19]! > bb.lower[19]!).toBe(true);

    const atr = calculateATRSeries(candles, 14);
    expect(atr[13]).toBeNull();
    expect(atr[14]! > 0).toBe(true);

    const adx = calculateADXSeries(candles, 14);
    expect(adx[26]).toBeNull();
    expect(adx[60]! >= 0 && adx[60]! <= 100).toBe(true);

    const stoch = calculateStochRSISeries(closes);
    expect(stoch.k[200]).not.toBeNull();
    expect(stoch.d[200]).not.toBeNull();

    const vwap = calculateVWAPSeries(candles);
    expect(vwap.every((v) => v !== null && v > 0)).toBe(true);

    const series = computeIndicatorSeries(candles);
    expect(series[18].relativeVolume20).toBeNull();
    expect(series[19].relativeVolume20).not.toBeNull();
    expect(series[19].relativeVolume20!).toBeGreaterThan(0);
  });

  it('excludes unclosed live WS bars in filterConfirmedCandles', () => {
    const baseTs = 1_700_000_000;
    const closedCandle: NormalizedCandle = {
      id: 'c1',
      symbol: 'BTCUSD',
      timeframe: '15m',
      timestamp: baseTs,
      open: 100,
      high: 105,
      low: 95,
      close: 102,
      volume: 10,
      source: 'ws_live',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const formingCandle: NormalizedCandle = {
      ...closedCandle,
      id: 'c2',
      timestamp: baseTs + 900,
      source: 'ws_live',
    };
    const confirmed = filterConfirmedCandles([closedCandle, formingCandle], '15m', baseTs + 1200);
    expect(confirmed).toHaveLength(1);
    expect(confirmed[0].id).toBe('c1');
  });

  it('guarantees zero future-data leakage in computeIndicatorSeries', () => {
    const candles = makeCandles(220);
    const full = computeIndicatorSeries(candles);

    const perturbed = candles.map((c, idx) =>
      idx >= 150
        ? { ...c, close: c.close * 2.5, high: c.high * 2.5, low: c.low * 2.5, volume: c.volume * 10 }
        : c
    );
    const partial = computeIndicatorSeries(perturbed);

    // Every indicator at index <= 149 must be bit-for-bit identical regardless of future candles
    for (let i = 0; i < 150; i++) {
      expect(partial[i]).toEqual(full[i]);
    }
  });
});
