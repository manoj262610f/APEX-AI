import { TIMEFRAME_SECONDS, type Timeframe } from '../../shared/constants/trading.ts';
import type { IndicatorSnapshot, NormalizedCandle } from '../../shared/types/trading.ts';

/**
 * Excludes incomplete / still-forming candles so deterministic signals and backtests
 * never act on unclosed live candle bars.
 */
export function filterConfirmedCandles(
  candles: NormalizedCandle[],
  timeframe: Timeframe,
  nowSec: number = Math.floor(Date.now() / 1000)
): NormalizedCandle[] {
  const stepSec = TIMEFRAME_SECONDS[timeframe];
  return candles
    .filter((c) => {
      if (c.source === 'ws_live' && c.timestamp + stepSec > nowSec) {
        return false;
      }
      return c.timestamp + stepSec <= nowSec || c.source === 'rest_backfill';
    })
    .sort((a, b) => a.timestamp - b.timestamp);
}

/**
 * Simple Moving Average over the last `period` values up to index `endIndex`.
 * Formula: SMA_t = (1 / N) * sum_{k=0..N-1}(x_{t-k})
 */
export function calculateSMASeries(values: number[], period: number): Array<number | null> {
  const out: Array<number | null> = new Array(values.length).fill(null);
  if (period <= 0 || values.length < period) return out;

  let rollingSum = 0;
  for (let i = 0; i < values.length; i++) {
    rollingSum += values[i];
    if (i >= period) {
      rollingSum -= values[i - period];
    }
    if (i >= period - 1) {
      out[i] = rollingSum / period;
    }
  }
  return out;
}

/**
 * Exponential Moving Average seeded with SMA of first `period` values.
 * Formula: alpha = 2 / (N + 1); EMA_t = alpha * x_t + (1 - alpha) * EMA_{t-1}
 */
export function calculateEMASeries(values: number[], period: number): Array<number | null> {
  const out: Array<number | null> = new Array(values.length).fill(null);
  if (period <= 0 || values.length < period) return out;

  const alpha = 2 / (period + 1);
  let sum = 0;
  for (let i = 0; i < period; i++) {
    sum += values[i];
  }
  let prevEma = sum / period;
  out[period - 1] = prevEma;

  for (let i = period; i < values.length; i++) {
    prevEma = alpha * values[i] + (1 - alpha) * prevEma;
    out[i] = prevEma;
  }
  return out;
}

/**
 * Wilder's Relative Strength Index (RSI).
 * Uses Wilder smoothing after an initial `period`-bar simple average of gains/losses.
 * Warm-up: returns null for indices < period.
 */
export function calculateRSISeries(closes: number[], period = 14): Array<number | null> {
  const out: Array<number | null> = new Array(closes.length).fill(null);
  if (period <= 0 || closes.length <= period) return out;

  let gainSum = 0;
  let lossSum = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gainSum += diff;
    else lossSum += Math.abs(diff);
  }

  let avgGain = gainSum / period;
  let avgLoss = lossSum / period;

  const computeRsi = (g: number, l: number) => {
    if (l === 0 && g === 0) return 50;
    if (l === 0) return 100;
    const rs = g / l;
    return 100 - 100 / (1 + rs);
  };

  out[period] = computeRsi(avgGain, avgLoss);

  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? Math.abs(diff) : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    out[i] = computeRsi(avgGain, avgLoss);
  }

  return out;
}

/**
 * MACD (12, 26, 9):
 * MACD Line = EMA(12) - EMA(26)
 * Signal Line = EMA(9) of MACD Line (starting once MACD Line has 9 valid samples)
 * Histogram = MACD Line - Signal Line
 */
export function calculateMACDSeries(
  closes: number[],
  fastPeriod = 12,
  slowPeriod = 26,
  signalPeriod = 9
): {
  macd: Array<number | null>;
  signal: Array<number | null>;
  histogram: Array<number | null>;
} {
  const fastEma = calculateEMASeries(closes, fastPeriod);
  const slowEma = calculateEMASeries(closes, slowPeriod);

  const macd: Array<number | null> = new Array(closes.length).fill(null);
  const validMacdValues: number[] = [];
  const validIndices: number[] = [];

  for (let i = 0; i < closes.length; i++) {
    const f = fastEma[i];
    const s = slowEma[i];
    if (f !== null && s !== null) {
      const val = f - s;
      macd[i] = val;
      validMacdValues.push(val);
      validIndices.push(i);
    }
  }

  const signalOnValid = calculateEMASeries(validMacdValues, signalPeriod);
  const signal: Array<number | null> = new Array(closes.length).fill(null);
  const histogram: Array<number | null> = new Array(closes.length).fill(null);

  for (let k = 0; k < validIndices.length; k++) {
    const idx = validIndices[k];
    const sig = signalOnValid[k];
    signal[idx] = sig;
    if (sig !== null && macd[idx] !== null) {
      histogram[idx] = macd[idx]! - sig;
    }
  }

  return { macd, signal, histogram };
}

/**
 * Bollinger Bands (period=20, stdDevMult=2).
 * Population standard deviation over the `period` rolling window.
 */
export function calculateBollingerBandsSeries(
  closes: number[],
  period = 20,
  stdDevMult = 2
): {
  upper: Array<number | null>;
  middle: Array<number | null>;
  lower: Array<number | null>;
} {
  const middle = calculateSMASeries(closes, period);
  const upper: Array<number | null> = new Array(closes.length).fill(null);
  const lower: Array<number | null> = new Array(closes.length).fill(null);

  for (let i = period - 1; i < closes.length; i++) {
    const sma = middle[i];
    if (sma === null) continue;
    let sqSum = 0;
    for (let j = i - period + 1; j <= i; j++) {
      const diff = closes[j] - sma;
      sqSum += diff * diff;
    }
    const stdDev = Math.sqrt(sqSum / period);
    upper[i] = sma + stdDevMult * stdDev;
    lower[i] = sma - stdDevMult * stdDev;
  }

  return { upper, middle, lower };
}

/**
 * True Range and Wilder's Average True Range (ATR).
 * TR_t = max(high - low, |high - prevClose|, |low - prevClose|)
 */
export function calculateATRSeries(candles: NormalizedCandle[], period = 14): Array<number | null> {
  const out: Array<number | null> = new Array(candles.length).fill(null);
  if (period <= 0 || candles.length <= period) return out;

  const tr: number[] = new Array(candles.length).fill(0);
  tr[0] = candles[0].high - candles[0].low;
  for (let i = 1; i < candles.length; i++) {
    const high = candles[i].high;
    const low = candles[i].low;
    const prevClose = candles[i - 1].close;
    tr[i] = Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose));
  }

  let trSum = 0;
  for (let i = 1; i <= period; i++) {
    trSum += tr[i];
  }
  let atr = trSum / period;
  out[period] = atr;

  for (let i = period + 1; i < candles.length; i++) {
    atr = (atr * (period - 1) + tr[i]) / period;
    out[i] = atr;
  }

  return out;
}

/**
 * Average Directional Index (ADX 14) using Wilder's directional movement smoothing.
 * Warm-up: 2 * period bars before first ADX output.
 */
export function calculateADXSeries(candles: NormalizedCandle[], period = 14): Array<number | null> {
  const out: Array<number | null> = new Array(candles.length).fill(null);
  if (period <= 0 || candles.length < period * 2 + 1) return out;

  const tr: number[] = new Array(candles.length).fill(0);
  const plusDm: number[] = new Array(candles.length).fill(0);
  const minusDm: number[] = new Array(candles.length).fill(0);

  for (let i = 1; i < candles.length; i++) {
    const upMove = candles[i].high - candles[i - 1].high;
    const downMove = candles[i - 1].low - candles[i].low;
    plusDm[i] = upMove > downMove && upMove > 0 ? upMove : 0;
    minusDm[i] = downMove > upMove && downMove > 0 ? downMove : 0;
    tr[i] = Math.max(
      candles[i].high - candles[i].low,
      Math.abs(candles[i].high - candles[i - 1].close),
      Math.abs(candles[i].low - candles[i - 1].close)
    );
  }

  let smoothedTr = 0;
  let smoothedPlus = 0;
  let smoothedMinus = 0;
  for (let i = 1; i <= period; i++) {
    smoothedTr += tr[i];
    smoothedPlus += plusDm[i];
    smoothedMinus += minusDm[i];
  }

  const dxValues: number[] = [];
  const dxIndices: number[] = [];

  for (let i = period; i < candles.length; i++) {
    if (i > period) {
      smoothedTr = smoothedTr - smoothedTr / period + tr[i];
      smoothedPlus = smoothedPlus - smoothedPlus / period + plusDm[i];
      smoothedMinus = smoothedMinus - smoothedMinus / period + minusDm[i];
    }
    const plusDi = smoothedTr > 0 ? (100 * smoothedPlus) / smoothedTr : 0;
    const minusDi = smoothedTr > 0 ? (100 * smoothedMinus) / smoothedTr : 0;
    const denom = plusDi + minusDi;
    const dx = denom > 0 ? (100 * Math.abs(plusDi - minusDi)) / denom : 0;
    dxValues.push(dx);
    dxIndices.push(i);
  }

  if (dxValues.length >= period) {
    let adxSum = 0;
    for (let k = 0; k < period; k++) adxSum += dxValues[k];
    let adx = adxSum / period;
    out[dxIndices[period - 1]] = adx;

    for (let k = period; k < dxValues.length; k++) {
      adx = (adx * (period - 1) + dxValues[k]) / period;
      out[dxIndices[k]] = adx;
    }
  }

  return out;
}

/**
 * Stochastic RSI (14, 14, 3, 3):
 * Raw StochRSI = (RSI - min(RSI, 14)) / (max(RSI, 14) - min(RSI, 14)) * 100
 * %K = SMA(3) of Raw StochRSI, %D = SMA(3) of %K
 */
export function calculateStochRSISeries(
  closes: number[],
  rsiPeriod = 14,
  stochPeriod = 14,
  kSmooth = 3,
  dSmooth = 3
): { k: Array<number | null>; d: Array<number | null> } {
  const rsi = calculateRSISeries(closes, rsiPeriod);
  const rawStoch: Array<number | null> = new Array(closes.length).fill(null);

  for (let i = 0; i < rsi.length; i++) {
    if (rsi[i] === null) continue;
    const windowStart = i - stochPeriod + 1;
    if (windowStart < 0) continue;
    const slice = rsi.slice(windowStart, i + 1);
    if (slice.some((v) => v === null)) continue;
    const nums = slice as number[];
    const minR = Math.min(...nums);
    const maxR = Math.max(...nums);
    rawStoch[i] = maxR === minR ? 50 : ((rsi[i]! - minR) / (maxR - minR)) * 100;
  }

  const validRaw: number[] = [];
  const validRawIdx: number[] = [];
  for (let i = 0; i < rawStoch.length; i++) {
    if (rawStoch[i] !== null) {
      validRaw.push(rawStoch[i]!);
      validRawIdx.push(i);
    }
  }

  const kValid = calculateSMASeries(validRaw, kSmooth);
  const kOut: Array<number | null> = new Array(closes.length).fill(null);
  const validK: number[] = [];
  const validKIdx: number[] = [];

  for (let j = 0; j < validRawIdx.length; j++) {
    const kv = kValid[j];
    if (kv !== null) {
      kOut[validRawIdx[j]] = kv;
      validK.push(kv);
      validKIdx.push(validRawIdx[j]);
    }
  }

  const dValid = calculateSMASeries(validK, dSmooth);
  const dOut: Array<number | null> = new Array(closes.length).fill(null);
  for (let j = 0; j < validKIdx.length; j++) {
    if (dValid[j] !== null) {
      dOut[validKIdx[j]] = dValid[j];
    }
  }

  return { k: kOut, d: dOut };
}

/**
 * Rolling / Session VWAP:
 * Resets each UTC day to prevent stale multi-week cumulative drift.
 */
export function calculateVWAPSeries(candles: NormalizedCandle[]): Array<number | null> {
  const out: Array<number | null> = new Array(candles.length).fill(null);
  if (candles.length === 0) return out;

  let currentDay = -1;
  let cumPv = 0;
  let cumVol = 0;

  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    const day = Math.floor(c.timestamp / 86400);
    if (day !== currentDay) {
      currentDay = day;
      cumPv = 0;
      cumVol = 0;
    }
    const typicalPrice = (c.high + c.low + c.close) / 3;
    cumPv += typicalPrice * c.volume;
    cumVol += c.volume;
    out[i] = cumVol > 0 ? cumPv / cumVol : typicalPrice;
  }

  return out;
}

/**
 * Support and Resistance strictly from past swing highs/lows up to index `i` (no look-ahead).
 */
export function calculateSupportResistanceAt(
  candles: NormalizedCandle[],
  endIndex: number,
  lookback = 30
): { support: number | null; resistance: number | null } {
  if (endIndex < 4) return { support: null, resistance: null };
  const start = Math.max(0, endIndex - lookback + 1);
  const slice = candles.slice(start, endIndex + 1);
  let support = Infinity;
  let resistance = -Infinity;
  for (const c of slice) {
    if (c.low < support) support = c.low;
    if (c.high > resistance) resistance = c.high;
  }
  return {
    support: Number.isFinite(support) ? support : null,
    resistance: Number.isFinite(resistance) ? resistance : null,
  };
}

/**
 * Rolling log-return volatility (%) over `period` bars.
 */
export function calculateVolatilityPctSeries(closes: number[], period = 20): Array<number | null> {
  const out: Array<number | null> = new Array(closes.length).fill(null);
  if (closes.length <= period) return out;

  const logReturns: number[] = new Array(closes.length).fill(0);
  for (let i = 1; i < closes.length; i++) {
    logReturns[i] = closes[i - 1] > 0 ? Math.log(closes[i] / closes[i - 1]) : 0;
  }

  for (let i = period; i < closes.length; i++) {
    const window = logReturns.slice(i - period + 1, i + 1);
    const mean = window.reduce((a, b) => a + b, 0) / window.length;
    const variance =
      window.reduce((acc, r) => acc + Math.pow(r - mean, 2), 0) / Math.max(1, window.length - 1);
    out[i] = Math.sqrt(variance) * 100;
  }

  return out;
}

/**
 * Ichimoku Cloud (9, 26, 52):
 * Tenkan-sen = (Highest High(9) + Lowest Low(9)) / 2
 * Kijun-sen = (Highest High(26) + Lowest Low(26)) / 2
 * Senkou Span A (projected/current) = (Tenkan + Kijun) / 2
 * Senkou Span B = (Highest High(52) + Lowest Low(52)) / 2
 */
export function calculateIchimokuSeries(
  candles: NormalizedCandle[],
  tenkanPeriod = 9,
  kijunPeriod = 26,
  senkouBPeriod = 52
): {
  tenkan: Array<number | null>;
  kijun: Array<number | null>;
  senkouA: Array<number | null>;
  senkouB: Array<number | null>;
} {
  const n = candles.length;
  const tenkan: Array<number | null> = new Array(n).fill(null);
  const kijun: Array<number | null> = new Array(n).fill(null);
  const senkouA: Array<number | null> = new Array(n).fill(null);
  const senkouB: Array<number | null> = new Array(n).fill(null);

  const midpoint = (endIdx: number, period: number): number | null => {
    if (endIdx + 1 < period) return null;
    let hi = -Infinity;
    let lo = Infinity;
    for (let j = endIdx - period + 1; j <= endIdx; j++) {
      if (candles[j].high > hi) hi = candles[j].high;
      if (candles[j].low < lo) lo = candles[j].low;
    }
    return Number.isFinite(hi) && Number.isFinite(lo) ? (hi + lo) / 2 : null;
  };

  for (let i = 0; i < n; i++) {
    tenkan[i] = midpoint(i, tenkanPeriod);
    kijun[i] = midpoint(i, kijunPeriod);
    if (tenkan[i] !== null && kijun[i] !== null) {
      senkouA[i] = (tenkan[i]! + kijun[i]!) / 2;
    }
    senkouB[i] = midpoint(i, senkouBPeriod);
  }

  return { tenkan, kijun, senkouA, senkouB };
}

export function computeIndicatorSeries(candles: NormalizedCandle[]): IndicatorSnapshot[] {
  if (candles.length === 0) return [];
  const sorted = [...candles].sort((a, b) => a.timestamp - b.timestamp);
  const closes = sorted.map((c) => c.close);
  const volumes = sorted.map((c) => c.volume);

  const ema9 = calculateEMASeries(closes, 9);
  const ema21 = calculateEMASeries(closes, 21);
  const ema50 = calculateEMASeries(closes, 50);
  const ema100 = calculateEMASeries(closes, 100);
  const ema200 = calculateEMASeries(closes, 200);
  const sma20 = calculateSMASeries(closes, 20);
  const rsi14 = calculateRSISeries(closes, 14);
  const macdObj = calculateMACDSeries(closes, 12, 26, 9);
  const bb = calculateBollingerBandsSeries(closes, 20, 2);
  const atr14 = calculateATRSeries(sorted, 14);
  const adx14 = calculateADXSeries(sorted, 14);
  const stochRsi = calculateStochRSISeries(closes, 14, 14, 3, 3);
  const vwap = calculateVWAPSeries(sorted);
  const volSma20 = calculateSMASeries(volumes, 20);
  const avgVol50 = calculateSMASeries(volumes, Math.min(50, Math.max(1, sorted.length)));
  const volPct = calculateVolatilityPctSeries(closes, 20);
  const ichimoku = calculateIchimokuSeries(sorted, 9, 26, 52);

  return sorted.map((c, idx) => {
    const sr = calculateSupportResistanceAt(sorted, idx, 30);
    const vSma = volSma20[idx];
    const relVol = vSma !== null && vSma > 0 ? Number((c.volume / vSma).toFixed(4)) : null;
    return {
      timestamp: c.timestamp,
      close: c.close,
      ema9: ema9[idx],
      ema21: ema21[idx],
      ema50: ema50[idx],
      ema100: ema100[idx],
      ema200: ema200[idx],
      sma20: sma20[idx],
      rsi14: rsi14[idx],
      macd: macdObj.macd[idx],
      macdSignal: macdObj.signal[idx],
      macdHistogram: macdObj.histogram[idx],
      bbUpper: bb.upper[idx],
      bbMiddle: bb.middle[idx],
      bbLower: bb.lower[idx],
      atr14: atr14[idx],
      adx14: adx14[idx],
      stochRsiK: stochRsi.k[idx],
      stochRsiD: stochRsi.d[idx],
      vwap: vwap[idx],
      volumeSma20: vSma,
      relativeVolume20: relVol,
      avgVolume: avgVol50[idx],
      supportLevel: sr.support,
      resistanceLevel: sr.resistance,
      volatilityPct: volPct[idx],
      ichimokuTenkan: ichimoku.tenkan[idx],
      ichimokuKijun: ichimoku.kijun[idx],
      ichimokuSenkouA: ichimoku.senkouA[idx],
      ichimokuSenkouB: ichimoku.senkouB[idx],
    };
  });
}
