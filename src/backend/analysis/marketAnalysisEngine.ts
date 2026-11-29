import type { Timeframe } from '../../shared/constants/trading.ts';
import type {
  DetailedMarketRegime,
  FeatureVector,
  IndicatorSnapshot,
  MarketAnalysisReport,
  NormalizedCandle,
  NormalizedOrderBookDepth,
  NormalizedOrderBookL1,
  NormalizedTicker,
  RiskConfig,
  StrategyConfig,
} from '../../shared/types/trading.ts';
import type { DurableTradingStore } from '../database/store.ts';
import { extractFeatureVectorAt } from '../features/pipeline.ts';
import { computeIndicatorSeries, filterConfirmedCandles } from '../indicators/calculations.ts';
import type { MarketDataEngine } from '../market-data/engine.ts';
import { evaluateStrategyAt } from '../strategies/engine.ts';

function detectTimeframeSummary(
  candles: NormalizedCandle[],
  tf: Timeframe
): MarketAnalysisReport['timeframeAlignment'][number] | null {
  if (candles.length < 30) return null;
  const ind = computeIndicatorSeries(candles);
  const last = ind[ind.length - 1];
  if (!last) return null;

  let trend: 'bullish' | 'bearish' | 'neutral' = 'neutral';
  if (last.ema21 !== null && last.ema50 !== null) {
    if (last.close > last.ema21 && last.ema21 > last.ema50) trend = 'bullish';
    else if (last.close < last.ema21 && last.ema21 < last.ema50) trend = 'bearish';
  }

  let vwapRelation: 'above' | 'below' | 'near' | 'unknown' = 'unknown';
  if (last.vwap !== null && last.vwap > 0) {
    const pct = ((last.close - last.vwap) / last.vwap) * 100;
    if (pct > 0.08) vwapRelation = 'above';
    else if (pct < -0.08) vwapRelation = 'below';
    else vwapRelation = 'near';
  }

  const atrPct = last.atr14 !== null && last.close > 0 ? Number(((last.atr14 / last.close) * 100).toFixed(3)) : null;

  return {
    timeframe: tf,
    trend,
    rsi14: last.rsi14 !== null ? Number(last.rsi14.toFixed(1)) : null,
    adx14: last.adx14 !== null ? Number(last.adx14.toFixed(1)) : null,
    atrPct,
    vwapRelation,
  };
}

function classifyDetailedRegime(params: {
  candles: NormalizedCandle[];
  indicators: IndicatorSnapshot[];
  features: FeatureVector;
  orderBook: NormalizedOrderBookL1 | null;
  orderBookDepth: NormalizedOrderBookDepth | null;
  riskConfig: RiskConfig;
}): { regime: DetailedMarketRegime; confidence: number; blockReason: string | null } {
  const { candles, indicators, features, orderBook, orderBookDepth, riskConfig } = params;
  const idx = candles.length - 1;
  const c = candles[idx];
  const ind = indicators[idx];
  const prevInd = idx > 0 ? indicators[idx - 1] : null;

  if (orderBook && orderBook.spreadPct > riskConfig.maxSpreadPct) {
    return {
      regime: 'abnormal_spread',
      confidence: 0.95,
      blockReason: `Waiting: live orderbook spread (${orderBook.spreadPct.toFixed(3)}%) exceeds safe limit (${riskConfig.maxSpreadPct}%).`,
    };
  }

  const depthLiquidity = orderBookDepth
    ? orderBookDepth.bidLiquidityUsd + orderBookDepth.askLiquidityUsd
    : null;
  if (
    (depthLiquidity !== null && depthLiquidity < riskConfig.minLiquidityUsd) ||
    features.marketRegime === 'low_liquidity'
  ) {
    return {
      regime: 'low_liquidity',
      confidence: 0.9,
      blockReason: `Waiting: visible orderbook liquidity ($${depthLiquidity?.toFixed(0) ?? '0'}) is below minimum safe threshold ($${riskConfig.minLiquidityUsd}).`,
    };
  }

  if (features.volatilityAtrPct > riskConfig.maxVolatilityAtrPct) {
    return {
      regime: 'high_volatility',
      confidence: 0.9,
      blockReason: `Waiting: ATR volatility (${features.volatilityAtrPct.toFixed(2)}%) exceeds safe ceiling (${riskConfig.maxVolatilityAtrPct}%).`,
    };
  }

  // Failed breakout check: candle pierced 30-bar support/resistance significantly via wick then snapped back inside
  const prevRes = prevInd?.resistanceLevel;
  const prevSup = prevInd?.supportLevel;
  if (
    (prevRes && c.high > prevRes * 1.0015 && c.close < prevRes) ||
    (prevSup && c.low < prevSup * 0.9985 && c.close > prevSup)
  ) {
    return {
      regime: 'failed_breakout',
      confidence: 0.78,
      blockReason: 'Waiting: failed breakout rejection wick detected; avoiding liquidity trap entry.',
    };
  }

  if (
    (prevRes && c.close > prevRes && features.volumeRatio >= 1.25) ||
    (prevSup && c.close < prevSup && features.volumeRatio >= 1.25) ||
    features.marketRegime === 'volatile_breakout'
  ) {
    return { regime: 'breakout', confidence: 0.76, blockReason: null };
  }

  const adx = ind.adx14 ?? 15;
  if (adx >= 22 && features.trendStrength > 0.2) {
    return { regime: 'trending_up', confidence: Math.min(0.92, 0.55 + adx / 100), blockReason: null };
  }
  if (adx >= 22 && features.trendStrength < -0.2) {
    return { regime: 'trending_down', confidence: Math.min(0.92, 0.55 + adx / 100), blockReason: null };
  }

  return { regime: 'sideways', confidence: 0.72, blockReason: null };
}

function selectStrategiesForRegime(
  regime: DetailedMarketRegime,
  strategies: StrategyConfig[]
): StrategyConfig[] {
  const enabled = strategies.filter((s) => s.enabled);
  const preferredIds: Record<DetailedMarketRegime, string[]> = {
    trending_up: ['trend_following', 'ema_crossover_trend', 'multi_indicator_confluence', 'rsi_momentum', 'macd_momentum'],
    trending_down: ['trend_following', 'ema_crossover_trend', 'multi_indicator_confluence', 'rsi_momentum', 'macd_momentum'],
    breakout: ['volatility_breakout', 'volume_confirmation', 'macd_momentum', 'ema_crossover_trend'],
    sideways: ['rsi_mean_reversion', 'volume_confirmation', 'rsi_momentum'],
    failed_breakout: [],
    high_volatility: [],
    low_liquidity: [],
    abnormal_spread: [],
  };

  const order = preferredIds[regime] || [];
  const ranked: StrategyConfig[] = [];
  for (const id of order) {
    const match = enabled.find((s) => s.id === id);
    if (match) ranked.push(match);
  }
  for (const s of enabled) {
    if (!ranked.some((r) => r.id === s.id)) ranked.push(s);
  }
  return ranked;
}

export class MarketAnalysisEngine {
  private readonly store: DurableTradingStore;
  private readonly marketData: MarketDataEngine;

  constructor(store: DurableTradingStore, marketData: MarketDataEngine) {
    this.store = store;
    this.marketData = marketData;
  }

  public analyzeSymbol(symbolInput: string, riskConfigOverride?: RiskConfig): MarketAnalysisReport {
    const symbol = symbolInput.toUpperCase();
    const riskConfig = riskConfigOverride ?? this.store.getState().riskConfig;
    const nowIso = new Date().toISOString();

    const ticker: NormalizedTicker | null = this.marketData.getTicker(symbol);
    const orderBook = this.marketData.getOrderBook(symbol);
    const orderBookDepth = this.marketData.getOrderBookDepth(symbol);
    const dataFresh = !this.marketData.isSymbolDataStale(symbol, riskConfig.maxDataStalenessMs) && ticker !== null;

    const timeframeOrder: Timeframe[] = ['1m', '3m', '5m', '15m', '30m', '1h', '4h'];
    const timeframeAlignment: MarketAnalysisReport['timeframeAlignment'] = [];
    for (const tf of timeframeOrder) {
      const candles = this.marketData.getConfirmedCandles(symbol, tf, 300);
      const summary = detectTimeframeSummary(candles, tf);
      if (summary) timeframeAlignment.push(summary);
    }

    const depthLiquidityUsd = orderBookDepth
      ? Number((orderBookDepth.bidLiquidityUsd + orderBookDepth.askLiquidityUsd).toFixed(2))
      : ticker?.turnover24h ?? null;

    if (!dataFresh) {
      return {
        symbol,
        timestamp: nowIso,
        decision: 'NO_TRADE',
        regime: 'low_liquidity',
        regimeConfidence: 0.9,
        waitingReason: `Waiting for fresh live market data for ${symbol} from Delta Exchange India testnet.`,
        selectedStrategyId: null,
        selectedStrategyName: null,
        entryPrice: ticker?.markPrice ?? null,
        stopLoss: null,
        takeProfit: null,
        signalStrength: 0,
        timeframeAlignment,
        spreadPct: orderBook?.spreadPct ?? null,
        liquidityUsd: depthLiquidityUsd,
        dataFresh: false,
        evidence: ['Live ticker/orderbook is stale or not yet received.'],
      };
    }

    // Use primary 15m confirmed candles, falling back to 5m or 1h if 15m hasn't accumulated 35 bars yet
    let primaryTf: Timeframe = '15m';
    let candles = this.marketData.getConfirmedCandles(symbol, '15m', 400);
    if (candles.length < 35) {
      const tf5m = this.marketData.getConfirmedCandles(symbol, '5m', 400);
      const tf1h = this.marketData.getConfirmedCandles(symbol, '1h', 400);
      if (tf1h.length >= 35) {
        primaryTf = '1h';
        candles = tf1h;
      } else if (tf5m.length >= 35) {
        primaryTf = '5m';
        candles = tf5m;
      }
    }

    if (candles.length < 35) {
      return {
        symbol,
        timestamp: nowIso,
        decision: 'WAIT',
        regime: 'sideways',
        regimeConfidence: 0.5,
        waitingReason: `Waiting for confirmed historical candle backfill on ${symbol} (${candles.length}/35 minimum bars loaded).`,
        selectedStrategyId: null,
        selectedStrategyName: null,
        entryPrice: ticker.markPrice,
        stopLoss: null,
        takeProfit: null,
        signalStrength: 0,
        timeframeAlignment,
        spreadPct: orderBook?.spreadPct ?? null,
        liquidityUsd: depthLiquidityUsd,
        dataFresh: true,
        evidence: [`Only ${candles.length} confirmed bars available on ${primaryTf}.`],
      };
    }

    const indicators = computeIndicatorSeries(candles);
    const lastIdx = candles.length - 1;
    const features = extractFeatureVectorAt({
      symbol,
      timeframe: primaryTf,
      candles,
      indicators,
      index: lastIdx,
      orderBook,
    });

    if (!features) {
      return {
        symbol,
        timestamp: nowIso,
        decision: 'WAIT',
        regime: 'sideways',
        regimeConfidence: 0.5,
        waitingReason: `Waiting for feature vector warm-up on ${symbol}.`,
        selectedStrategyId: null,
        selectedStrategyName: null,
        entryPrice: ticker.markPrice,
        stopLoss: null,
        takeProfit: null,
        signalStrength: 0,
        timeframeAlignment,
        spreadPct: orderBook?.spreadPct ?? null,
        liquidityUsd: depthLiquidityUsd,
        dataFresh: true,
        evidence: ['Feature extraction returned null.'],
      };
    }

    const regimeCheck = classifyDetailedRegime({
      candles,
      indicators,
      features,
      orderBook,
      orderBookDepth,
      riskConfig,
    });

    if (regimeCheck.blockReason) {
      return {
        symbol,
        timestamp: nowIso,
        decision: 'NO_TRADE',
        regime: regimeCheck.regime,
        regimeConfidence: regimeCheck.confidence,
        waitingReason: regimeCheck.blockReason,
        selectedStrategyId: null,
        selectedStrategyName: null,
        entryPrice: ticker.markPrice,
        stopLoss: null,
        takeProfit: null,
        signalStrength: 0,
        timeframeAlignment,
        spreadPct: orderBook?.spreadPct ?? null,
        liquidityUsd: depthLiquidityUsd,
        dataFresh: true,
        evidence: [regimeCheck.blockReason],
      };
    }

    // Higher-timeframe macro trend bias (4h or 1h)
    const htf4 = timeframeAlignment.find((t) => t.timeframe === '4h');
    const htf1 = timeframeAlignment.find((t) => t.timeframe === '1h');
    const htfBias: 'bullish' | 'bearish' | 'neutral' =
      htf4?.trend && htf4.trend !== 'neutral'
        ? htf4.trend
        : htf1?.trend ?? 'neutral';

    const rankedStrategies = selectStrategiesForRegime(
      regimeCheck.regime,
      this.store.getState().strategies
    );

    let bestCandidate: {
      strategy: StrategyConfig;
      direction: 'BUY' | 'SELL';
      signalStrength: number;
      entryPrice: number;
      stopLoss: number;
      takeProfit: number;
      evidence: string[];
    } | null = null;

    const scanEvidence: string[] = [];

    for (const strat of rankedStrategies) {
      const stratCandles = filterConfirmedCandles(
        this.marketData.getCandles(symbol, strat.timeframe, 405),
        strat.timeframe
      );
      if (stratCandles.length < 35) continue;

      const stratInd = computeIndicatorSeries(stratCandles);
      const sIdx = stratCandles.length - 1;
      const stratFeatures = extractFeatureVectorAt({
        symbol,
        timeframe: strat.timeframe,
        candles: stratCandles,
        indicators: stratInd,
        index: sIdx,
        orderBook,
      });

      const out = evaluateStrategyAt({
        strategy: strat,
        candles: stratCandles,
        indicators: stratInd,
        features: stratFeatures,
        index: sIdx,
        higherTimeframeTrend: htfBias,
      });

      if (out.direction === 'BUY' || out.direction === 'SELL') {
        // Strict multi-timeframe safety filter: do not trade counter to strong 4h trend
        const htfStrongOpposing =
          htf4 &&
          (htf4.adx14 ?? 0) >= 26 &&
          ((out.direction === 'BUY' && htf4.trend === 'bearish') ||
            (out.direction === 'SELL' && htf4.trend === 'bullish'));

        if (htfStrongOpposing) {
          scanEvidence.push(
            `${strat.name} signaled ${out.direction}, vetoed by strong opposing 4h trend (ADX ${htf4?.adx14}).`
          );
          continue;
        }

        if (!bestCandidate || out.signalStrength > bestCandidate.signalStrength) {
          bestCandidate = {
            strategy: strat,
            direction: out.direction,
            signalStrength: out.signalStrength,
            entryPrice: ticker.markPrice,
            stopLoss: out.stopLoss,
            takeProfit: out.takeProfit,
            evidence: out.evidence,
          };
        }
      } else {
        scanEvidence.push(`${strat.name}: HOLD (${out.evidence[0] ?? 'awaiting confirmation'})`);
      }
    }

    if (!bestCandidate) {
      return {
        symbol,
        timestamp: nowIso,
        decision: 'WAIT',
        regime: regimeCheck.regime,
        regimeConfidence: regimeCheck.confidence,
        waitingReason: `Market is in ${regimeCheck.regime.replace(/_/g, ' ')} regime on ${symbol} (HTF=${htfBias}); waiting for high-probability confirmed setup with clean R:R.`,
        selectedStrategyId: rankedStrategies[0]?.id ?? null,
        selectedStrategyName: rankedStrategies[0]?.name ?? null,
        entryPrice: ticker.markPrice,
        stopLoss: null,
        takeProfit: null,
        signalStrength: 0,
        timeframeAlignment,
        spreadPct: orderBook?.spreadPct ?? null,
        liquidityUsd: depthLiquidityUsd,
        dataFresh: true,
        evidence: scanEvidence.slice(0, 5),
      };
    }

    return {
      symbol,
      timestamp: nowIso,
      decision: bestCandidate.direction,
      regime: regimeCheck.regime,
      regimeConfidence: regimeCheck.confidence,
      waitingReason: `${bestCandidate.direction} setup detected via ${bestCandidate.strategy.name} (${bestCandidate.signalStrength}/100 strength, HTF=${htfBias}).`,
      selectedStrategyId: bestCandidate.strategy.id,
      selectedStrategyName: bestCandidate.strategy.name,
      entryPrice: bestCandidate.entryPrice,
      stopLoss: bestCandidate.stopLoss,
      takeProfit: bestCandidate.takeProfit,
      signalStrength: bestCandidate.signalStrength,
      timeframeAlignment,
      spreadPct: orderBook?.spreadPct ?? null,
      liquidityUsd: depthLiquidityUsd,
      dataFresh: true,
      evidence: bestCandidate.evidence,
    };
  }
}
