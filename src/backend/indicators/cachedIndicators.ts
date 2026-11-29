import type { Timeframe } from '../../shared/constants/trading.ts';
import type {
  IndicatorSnapshot,
  NormalizedCandle,
  PriceActionAnalysis,
  SwingStructurePattern,
} from '../../shared/types/trading.ts';
import { computeIndicatorSeries } from './calculations.ts';
import { defaultLatencyProfiler } from '../monitoring/latencyProfiler.ts';

interface CachedSeriesEntry {
  length: number;
  firstTs: number;
  lastTs: number;
  lastClose: number;
  lastHigh: number;
  lastLow: number;
  lastVolume: number;
  prevLastTs: number;
  snapshots: IndicatorSnapshot[];
  lastAccessedAt: number;
}

/**
 * High-speed memoized indicator engine keyed by `symbol:timeframe`.
 * - Exact signature match on confirmed series -> O(1) instant hit (sub-microsecond).
 * - Avoids redundant O(N) indicator recalculation across multi-timeframe scans,
 *   strategy loops, prediction gates, and risk validation within the same cycle.
 */
export class CachedIndicatorEngine {
  private readonly cache = new Map<string, CachedSeriesEntry>();
  private readonly maxEntries: number;
  public hits = 0;
  public misses = 0;

  constructor(maxEntries = 120) {
    this.maxEntries = maxEntries;
  }

  private evictIfNeeded(): void {
    if (this.cache.size < this.maxEntries) return;
    let oldestKey: string | null = null;
    let oldestTs = Infinity;
    for (const [k, v] of this.cache.entries()) {
      if (v.lastAccessedAt < oldestTs) {
        oldestTs = v.lastAccessedAt;
        oldestKey = k;
      }
    }
    if (oldestKey) {
      this.cache.delete(oldestKey);
    }
  }

  public getOrCompute(
    symbol: string,
    timeframe: Timeframe | string,
    candles: NormalizedCandle[]
  ): IndicatorSnapshot[] {
    if (candles.length === 0) return [];
    const key = `${symbol.toUpperCase()}:${timeframe}`;
    const len = candles.length;
    const first = candles[0];
    const last = candles[len - 1];
    const prev = len > 1 ? candles[len - 2] : null;
    const existing = this.cache.get(key);

    if (
      existing &&
      existing.length === len &&
      existing.firstTs === first.timestamp &&
      existing.lastTs === last.timestamp &&
      existing.lastClose === last.close &&
      existing.lastHigh === last.high &&
      existing.lastLow === last.low &&
      existing.lastVolume === last.volume &&
      existing.prevLastTs === (prev?.timestamp ?? 0)
    ) {
      this.hits += 1;
      existing.lastAccessedAt = Date.now();
      return existing.snapshots;
    }

    this.misses += 1;
    const snapshots = defaultLatencyProfiler.timeSync('indicator_calc_ms', () =>
      computeIndicatorSeries(candles)
    );

    this.evictIfNeeded();
    this.cache.set(key, {
      length: len,
      firstTs: first.timestamp,
      lastTs: last.timestamp,
      lastClose: last.close,
      lastHigh: last.high,
      lastLow: last.low,
      lastVolume: last.volume,
      prevLastTs: prev?.timestamp ?? 0,
      snapshots,
      lastAccessedAt: Date.now(),
    });

    return snapshots;
  }

  public invalidate(symbol: string, timeframe?: string): void {
    const upper = symbol.toUpperCase();
    if (timeframe) {
      this.cache.delete(`${upper}:${timeframe}`);
      return;
    }
    for (const key of this.cache.keys()) {
      if (key.startsWith(`${upper}:`)) {
        this.cache.delete(key);
      }
    }
  }

  public clear(): void {
    this.cache.clear();
    this.hits = 0;
    this.misses = 0;
  }
}

export const defaultIndicatorCache = new CachedIndicatorEngine();

export function computeIndicatorSeriesCached(
  symbol: string,
  timeframe: Timeframe | string,
  candles: NormalizedCandle[]
): IndicatorSnapshot[] {
  return defaultIndicatorCache.getOrCompute(symbol, timeframe, candles);
}

/**
 * Pure backward-looking Price Action Structure analyzer (zero look-ahead).
 * Extracts swing highs/lows (HH/HL vs LH/LL), breakout / failed breakout,
 * pullback state, range compression, momentum acceleration, and volatility expansion.
 */
export function analyzePriceActionAt(
  candles: NormalizedCandle[],
  indicators: IndicatorSnapshot[],
  index: number
): PriceActionAnalysis {
  if (index < 12 || index >= candles.length || index >= indicators.length) {
    return {
      swingPattern: 'MIXED',
      structureBias: 'neutral',
      recentSwingHigh: null,
      recentSwingLow: null,
      breakoutState: 'inside_range',
      pullbackState: 'none',
      compressionRatio: 1,
      momentumAcceleration: 0,
      exhaustionWarning: false,
      volatilityState: 'normal',
    };
  }

  const start = Math.max(2, index - 40);
  const swingHighs: Array<{ idx: number; price: number }> = [];
  const swingLows: Array<{ idx: number; price: number }> = [];

  // 2-bar left/right pivot check strictly using bars <= index
  for (let i = start; i <= index - 2; i++) {
    const h = candles[i].high;
    const l = candles[i].low;
    if (
      h > candles[i - 1].high &&
      h >= candles[i - 2].high &&
      h > candles[i + 1].high &&
      h >= candles[i + 2].high
    ) {
      swingHighs.push({ idx: i, price: h });
    }
    if (
      l < candles[i - 1].low &&
      l <= candles[i - 2].low &&
      l < candles[i + 1].low &&
      l <= candles[i + 2].low
    ) {
      swingLows.push({ idx: i, price: l });
    }
  }

  const lastSwingHigh = swingHighs.length > 0 ? swingHighs[swingHighs.length - 1].price : indicators[index].resistanceLevel;
  const prevSwingHigh = swingHighs.length > 1 ? swingHighs[swingHighs.length - 2].price : null;
  const lastSwingLow = swingLows.length > 0 ? swingLows[swingLows.length - 1].price : indicators[index].supportLevel;
  const prevSwingLow = swingLows.length > 1 ? swingLows[swingLows.length - 2].price : null;

  let swingPattern: SwingStructurePattern = 'MIXED';
  let structureBias: PriceActionAnalysis['structureBias'] = 'neutral';

  if (lastSwingHigh && prevSwingHigh && lastSwingLow && prevSwingLow) {
    const hh = lastSwingHigh > prevSwingHigh * 1.0005;
    const hl = lastSwingLow > prevSwingLow * 1.0005;
    const lh = lastSwingHigh < prevSwingHigh * 0.9995;
    const ll = lastSwingLow < prevSwingLow * 0.9995;

    if (hh && hl) {
      swingPattern = 'HH_HL';
      structureBias = 'bullish';
    } else if (lh && ll) {
      swingPattern = 'LH_LL';
      structureBias = 'bearish';
    } else if (hh && ll) {
      swingPattern = 'CONSOLIDATION';
    } else if (lh && hl) {
      swingPattern = 'CONSOLIDATION';
    } else if (candles[index].close < lastSwingLow && hh) {
      swingPattern = 'REVERSAL_TOP';
      structureBias = 'bearish';
    } else if (candles[index].close > lastSwingHigh && ll) {
      swingPattern = 'REVERSAL_BOTTOM';
      structureBias = 'bullish';
    }
  }

  const c = candles[index];
  const prevInd = indicators[index - 1];
  const curInd = indicators[index];
  const prevRes = prevInd?.resistanceLevel ?? lastSwingHigh;
  const prevSup = prevInd?.supportLevel ?? lastSwingLow;

  let breakoutState: PriceActionAnalysis['breakoutState'] = 'inside_range';
  if (prevRes && c.high > prevRes * 1.0012 && c.close < prevRes) {
    breakoutState = 'failed_upside';
  } else if (prevSup && c.low < prevSup * 0.9988 && c.close > prevSup) {
    breakoutState = 'failed_downside';
  } else if (prevRes && c.close > prevRes) {
    breakoutState = 'upside_breakout';
  } else if (prevSup && c.close < prevSup) {
    breakoutState = 'downside_breakout';
  }

  let pullbackState: PriceActionAnalysis['pullbackState'] = 'none';
  if (curInd.ema21 && curInd.ema50 && curInd.atr14 && curInd.atr14 > 0) {
    const distEma21 = (c.close - curInd.ema21) / curInd.atr14;
    if (curInd.ema21 > curInd.ema50) {
      if (distEma21 >= -0.6 && distEma21 <= 0.45 && c.close > curInd.ema50) {
        pullbackState = 'bullish_pullback';
      } else if (distEma21 > 2.4) {
        pullbackState = 'extended';
      }
    } else if (curInd.ema21 < curInd.ema50) {
      if (distEma21 <= 0.6 && distEma21 >= -0.45 && c.close < curInd.ema50) {
        pullbackState = 'bearish_pullback';
      } else if (distEma21 < -2.4) {
        pullbackState = 'extended';
      }
    }
  }

  // Range compression: recent 6-bar range vs prior 20-bar range
  const recent6 = candles.slice(Math.max(0, index - 5), index + 1);
  const prior20 = candles.slice(Math.max(0, index - 25), Math.max(1, index - 5));
  const avgRange6 =
    recent6.reduce((acc, bar) => acc + (bar.high - bar.low), 0) / Math.max(1, recent6.length);
  const avgRange20 =
    prior20.reduce((acc, bar) => acc + (bar.high - bar.low), 0) / Math.max(1, prior20.length);
  const compressionRatio = avgRange20 > 0 ? Number((avgRange6 / avgRange20).toFixed(3)) : 1;

  // Momentum acceleration: second derivative / change of MACD histogram & RSI
  const histNow = curInd.macdHistogram ?? 0;
  const histPrev = prevInd?.macdHistogram ?? 0;
  const histPrev2 = index >= 2 ? indicators[index - 2].macdHistogram ?? histPrev : histPrev;
  const vel1 = histNow - histPrev;
  const vel0 = histPrev - histPrev2;
  const normBase = Math.max(1e-6, (curInd.atr14 ?? c.close * 0.005) * 0.2);
  const momentumAcceleration = Number(Math.max(-2, Math.min(2, (vel1 - vel0) / normBase)).toFixed(3));

  const rsi = curInd.rsi14 ?? 50;
  const exhaustionWarning =
    (rsi > 74 && vel1 < 0) ||
    (rsi < 26 && vel1 > 0) ||
    pullbackState === 'extended';

  // Volatility expansion/contraction vs 20-bar ATR median
  const pastAtrs = indicators
    .slice(Math.max(0, index - 20), index)
    .map((x) => x.atr14)
    .filter((v): v is number => v !== null && v > 0);
  const meanAtr =
    pastAtrs.length > 0 ? pastAtrs.reduce((a, b) => a + b, 0) / pastAtrs.length : curInd.atr14 ?? 0;
  const atrRatio = meanAtr > 0 && curInd.atr14 ? curInd.atr14 / meanAtr : 1;
  const volatilityState: PriceActionAnalysis['volatilityState'] =
    atrRatio >= 1.85
      ? 'spike'
      : atrRatio >= 1.25
        ? 'expanding'
        : atrRatio <= 0.72 || compressionRatio < 0.68
          ? 'contracting'
          : 'normal';

  if (swingPattern === 'CONSOLIDATION' && compressionRatio < 0.72) {
    structureBias = 'neutral';
  }

  return {
    swingPattern,
    structureBias,
    recentSwingHigh: lastSwingHigh,
    recentSwingLow: lastSwingLow,
    breakoutState,
    pullbackState,
    compressionRatio,
    momentumAcceleration,
    exhaustionWarning,
    volatilityState,
  };
}
