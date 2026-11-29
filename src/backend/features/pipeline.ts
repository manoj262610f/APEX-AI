import type { Timeframe } from '../../shared/constants/trading.ts';
import type {
  FeatureVector,
  IndicatorSnapshot,
  MarketRegime,
  NormalizedCandle,
  NormalizedOrderBookDepth,
  NormalizedOrderBookL1,
  NormalizedTrade,
} from '../../shared/types/trading.ts';
import { analyzePriceActionAt } from '../indicators/cachedIndicators.ts';
import { defaultLatencyProfiler } from '../monitoring/latencyProfiler.ts';

function pctDiff(a: number, b: number | null): number {
  if (b === null || b === 0) return 0;
  return ((a - b) / b) * 100;
}

function detectCandlePattern(
  candles: NormalizedCandle[],
  idx: number
): FeatureVector['candlePattern'] {
  const curr = candles[idx];
  const body = Math.abs(curr.close - curr.open);
  const range = curr.high - curr.low;
  if (range <= 0) return 'neutral';

  const upperWick = curr.high - Math.max(curr.open, curr.close);
  const lowerWick = Math.min(curr.open, curr.close) - curr.low;

  if (body / range < 0.12) return 'doji';
  if (lowerWick > body * 2.2 && upperWick < body * 0.6) return 'hammer';
  if (upperWick > body * 2.2 && lowerWick < body * 0.6) return 'shooting_star';

  if (idx >= 1) {
    const prev = candles[idx - 1];
    const prevBearish = prev.close < prev.open;
    const prevBullish = prev.close > prev.open;
    const currBullish = curr.close > curr.open;
    const currBearish = curr.close < curr.open;

    if (prevBearish && currBullish && curr.close >= prev.open && curr.open <= prev.close) {
      return 'bullish_engulfing';
    }
    if (prevBullish && currBearish && curr.open >= prev.close && curr.close <= prev.open) {
      return 'bearish_engulfing';
    }
  }
  return 'neutral';
}

/**
 * Extracts quantitative features strictly using candles/indicators up to `index` (no look-ahead bias).
 */
export function extractFeatureVectorAt(params: {
  symbol: string;
  timeframe: Timeframe;
  candles: NormalizedCandle[];
  indicators: IndicatorSnapshot[];
  index: number;
  orderBook?: NormalizedOrderBookL1 | null;
  orderBookDepth?: NormalizedOrderBookDepth | null;
  recentTrades?: NormalizedTrade[];
}): FeatureVector | null {
  const start = performance.now();
  const { symbol, timeframe, candles, indicators, index, orderBook, orderBookDepth, recentTrades } = params;
  if (index < 0 || index >= candles.length || index >= indicators.length) return null;

  const c = candles[index];
  const ind = indicators[index];
  const prevInd = index > 0 ? indicators[index - 1] : null;

  const return1BarPct = index >= 1 ? pctDiff(c.close, candles[index - 1].close) : 0;
  const return5BarPct = index >= 5 ? pctDiff(c.close, candles[index - 5].close) : 0;
  const return20BarPct = index >= 20 ? pctDiff(c.close, candles[index - 20].close) : 0;

  const distFromEma21Pct = pctDiff(c.close, ind.ema21);
  const distFromEma50Pct = pctDiff(c.close, ind.ema50);
  const distFromEma200Pct = pctDiff(c.close, ind.ema200);

  const volatilityAtrPct = ind.atr14 !== null && c.close > 0 ? (ind.atr14 / c.close) * 100 : 0;
  const realizedVolatilityPct = ind.volatilityPct ?? 0;

  const volumeRatio =
    ind.volumeSma20 !== null && ind.volumeSma20 > 0 ? c.volume / ind.volumeSma20 : 1;

  let rsiState: FeatureVector['rsiState'] = 'neutral';
  if (ind.rsi14 !== null) {
    if (ind.rsi14 <= 32) rsiState = 'oversold';
    else if (ind.rsi14 >= 68) rsiState = 'overbought';
  }

  let macdState: FeatureVector['macdState'] = 'neutral';
  if (ind.macd !== null && ind.macdSignal !== null) {
    const prevBull =
      prevInd !== null &&
      prevInd.macd !== null &&
      prevInd.macdSignal !== null &&
      prevInd.macd <= prevInd.macdSignal;
    const prevBear =
      prevInd !== null &&
      prevInd.macd !== null &&
      prevInd.macdSignal !== null &&
      prevInd.macd >= prevInd.macdSignal;
    if (ind.macd > ind.macdSignal && prevBull) macdState = 'bullish_cross';
    else if (ind.macd < ind.macdSignal && prevBear) macdState = 'bearish_cross';
    else if ((ind.macdHistogram ?? 0) > 0) macdState = 'bullish_momentum';
    else if ((ind.macdHistogram ?? 0) < 0) macdState = 'bearish_momentum';
  }

  const adx = ind.adx14 ?? 15;
  const trendBias =
    ind.ema9 !== null && ind.ema21 !== null && ind.ema50 !== null
      ? (ind.ema9 > ind.ema21 ? 1 : -1) + (ind.ema21 > ind.ema50 ? 1 : -1)
      : 0;
  const trendStrength = Math.min(1, Math.max(0, adx / 50)) * (trendBias >= 0 ? 1 : -1);

  const rsiComponent = ind.rsi14 !== null ? (ind.rsi14 - 50) / 50 : 0;
  const momentumScore = Math.max(-1, Math.min(1, rsiComponent * 0.6 + Math.tanh(return5BarPct / 4) * 0.4));

  let marketRegime: MarketRegime = 'ranging';
  if (volatilityAtrPct > 4.5 && volumeRatio > 1.5) {
    marketRegime = 'volatile_breakout';
  } else if (volumeRatio < 0.35 && c.volume === 0) {
    marketRegime = 'low_liquidity';
  } else if (adx >= 22 && trendBias > 0) {
    marketRegime = 'trending_up';
  } else if (adx >= 22 && trendBias < 0) {
    marketRegime = 'trending_down';
  }

  let orderBookImbalance: number | null = null;
  if (orderBook && Date.now() - orderBook.receivedAt < 120_000) {
    const totalSize = orderBook.bestBidSize + orderBook.bestAskSize;
    if (totalSize > 0) {
      orderBookImbalance = (orderBook.bestBidSize - orderBook.bestAskSize) / totalSize;
    }
  }

  // Additional V2 quantitative structure & volatility expansion features
  const bollingerWidthPct =
    ind.bbUpper !== null && ind.bbLower !== null && ind.bbMiddle && ind.bbMiddle > 0
      ? Number((((ind.bbUpper - ind.bbLower) / ind.bbMiddle) * 100).toFixed(4))
      : 0;

  let atrSum = 0;
  let atrCnt = 0;
  for (let k = Math.max(0, index - 20); k < index; k++) {
    const val = indicators[k]?.atr14;
    if (val !== null && val !== undefined && val > 0) {
      atrSum += val;
      atrCnt += 1;
    }
  }
  const meanPastAtr = atrCnt > 0 ? atrSum / atrCnt : ind.atr14 ?? 0;
  const volatilityExpansionRatio =
    meanPastAtr > 0 && ind.atr14 ? Number((ind.atr14 / meanPastAtr).toFixed(4)) : 1;

  const pa = index >= 12 ? analyzePriceActionAt(candles, indicators, index) : null;
  const swingStructureBias =
    pa?.structureBias === 'bullish' ? 1 : pa?.structureBias === 'bearish' ? -1 : 0;

  let orderBookTop3Concentration: number | null = null;
  if (orderBookDepth && (orderBookDepth.bids.length > 0 || orderBookDepth.asks.length > 0)) {
    const totalLevelsSize =
      orderBookDepth.bids.reduce((a, b) => a + b.size, 0) +
      orderBookDepth.asks.reduce((a, b) => a + b.size, 0);
    const top3Size =
      orderBookDepth.bids.slice(0, 3).reduce((a, b) => a + b.size, 0) +
      orderBookDepth.asks.slice(0, 3).reduce((a, b) => a + b.size, 0);
    if (totalLevelsSize > 0) {
      orderBookTop3Concentration = Number((top3Size / totalLevelsSize).toFixed(4));
    }
  }

  let tradeAggressionImbalance: number | null = null;
  if (recentTrades && recentTrades.length > 0) {
    let buyVol = 0;
    let sellVol = 0;
    for (const t of recentTrades.slice(0, 40)) {
      if (t.side === 'buy') buyVol += t.size;
      else if (t.side === 'sell') sellVol += t.size;
    }
    const tot = buyVol + sellVol;
    if (tot > 0) {
      tradeAggressionImbalance = Number(((buyVol - sellVol) / tot).toFixed(4));
    }
  }

  defaultLatencyProfiler.record('feature_calc_ms', performance.now() - start);

  return {
    symbol: symbol.toUpperCase(),
    timeframe,
    timestamp: c.timestamp,
    price: c.close,
    trendStrength,
    momentumScore,
    volatilityAtrPct,
    realizedVolatilityPct,
    volumeRatio,
    return1BarPct,
    return5BarPct,
    return20BarPct,
    candlePattern: detectCandlePattern(candles, index),
    distFromEma21Pct,
    distFromEma50Pct,
    distFromEma200Pct,
    rsiState,
    macdState,
    marketRegime,
    orderBookImbalance,
    momentumAcceleration: pa?.momentumAcceleration ?? 0,
    volatilityExpansionRatio,
    rangeCompressionRatio: pa?.compressionRatio ?? 1,
    bollingerWidthPct,
    swingStructureBias,
    orderBookTop3Concentration,
    tradeAggressionImbalance,
  };
}
