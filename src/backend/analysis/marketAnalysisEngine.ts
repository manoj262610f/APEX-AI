import type { Timeframe } from '../../shared/constants/trading.ts';
import type {
  CalibratedPredictionResult,
  DetailedMarketRegime,
  FeatureVector,
  IndicatorSnapshot,
  MarketAnalysisReport,
  MicrostructureAnalysis,
  NormalizedCandle,
  NormalizedTicker,
  PriceActionAnalysis,
  RiskConfig,
  StrategyConfig,
} from '../../shared/types/trading.ts';
import type { DurableTradingStore } from '../database/store.ts';
import { extractFeatureVectorAt } from '../features/pipeline.ts';
import { filterConfirmedCandles } from '../indicators/calculations.ts';
import {
  analyzePriceActionAt,
  computeIndicatorSeriesCached,
} from '../indicators/cachedIndicators.ts';
import type { MarketDataEngine } from '../market-data/engine.ts';
import { defaultLatencyProfiler } from '../monitoring/latencyProfiler.ts';
import { evaluateStrategyAt } from '../strategies/engine.ts';
import { scoreTradingOpportunity } from './opportunityScorer.ts';

function getTimeframeRole(tf: Timeframe): 'execution_timing' | 'setup_detection' | 'macro_context' {
  if (tf === '1m' || tf === '3m') return 'execution_timing';
  if (tf === '1h' || tf === '4h' || tf === '1d') return 'macro_context';
  return 'setup_detection';
}

function detectTimeframeSummary(
  symbol: string,
  candles: NormalizedCandle[],
  tf: Timeframe
): MarketAnalysisReport['timeframeAlignment'][number] | null {
  if (candles.length < 30) return null;
  const ind = computeIndicatorSeriesCached(symbol, tf, candles);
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

  const atrPct =
    last.atr14 !== null && last.close > 0 ? Number(((last.atr14 / last.close) * 100).toFixed(3)) : null;

  return {
    timeframe: tf,
    role: getTimeframeRole(tf),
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
  priceAction: PriceActionAnalysis;
  microstructure: MicrostructureAnalysis;
  riskConfig: RiskConfig;
}): { regime: DetailedMarketRegime; confidence: number; blockReason: string | null } {
  const { features, indicators, candles, priceAction, microstructure, riskConfig } = params;
  const ind = indicators[candles.length - 1];

  if (microstructure.abnormalSpread && microstructure.spreadPct !== null) {
    return {
      regime: 'abnormal_spread',
      confidence: 0.95,
      blockReason: `Waiting: live orderbook spread (${microstructure.spreadPct.toFixed(3)}%) exceeds safe limit (${riskConfig.maxSpreadPct}%).`,
    };
  }

  if (microstructure.suddenLiquidityWithdrawal) {
    return {
      regime: 'low_liquidity',
      confidence: 0.92,
      blockReason: `Waiting: sudden orderbook liquidity withdrawal detected (${microstructure.liquidityChangePct ?? 0}%).`,
    };
  }

  if (
    (microstructure.liquidityUsd !== null && microstructure.liquidityUsd < riskConfig.minLiquidityUsd) ||
    features.marketRegime === 'low_liquidity'
  ) {
    return {
      regime: 'low_liquidity',
      confidence: 0.9,
      blockReason: `Waiting: visible orderbook liquidity ($${microstructure.liquidityUsd?.toFixed(0) ?? '0'}) is below minimum safe threshold ($${riskConfig.minLiquidityUsd}).`,
    };
  }

  if (
    features.volatilityAtrPct > riskConfig.maxVolatilityAtrPct ||
    priceAction.volatilityState === 'spike'
  ) {
    return {
      regime: 'high_volatility',
      confidence: 0.9,
      blockReason: `Waiting: ATR volatility (${features.volatilityAtrPct.toFixed(2)}%, state=${priceAction.volatilityState}) exceeds safe ceiling (${riskConfig.maxVolatilityAtrPct}%).`,
    };
  }

  if (
    priceAction.breakoutState === 'failed_upside' ||
    priceAction.breakoutState === 'failed_downside'
  ) {
    return {
      regime: 'failed_breakout',
      confidence: 0.8,
      blockReason: 'Waiting: failed breakout rejection wick detected; avoiding liquidity trap entry.',
    };
  }

  if (
    priceAction.swingPattern === 'REVERSAL_TOP' ||
    priceAction.swingPattern === 'REVERSAL_BOTTOM'
  ) {
    return { regime: 'reversal', confidence: 0.74, blockReason: null };
  }

  if (
    ((priceAction.breakoutState === 'upside_breakout' ||
      priceAction.breakoutState === 'downside_breakout') &&
      features.volumeRatio >= 1.2) ||
    features.marketRegime === 'volatile_breakout'
  ) {
    return { regime: 'breakout', confidence: 0.78, blockReason: null };
  }

  const adx = ind.adx14 ?? 15;
  if (adx >= 28 && features.trendStrength > 0.35 && priceAction.structureBias !== 'bearish') {
    return {
      regime: 'strong_bullish_trend',
      confidence: Math.min(0.95, 0.62 + adx / 100),
      blockReason: null,
    };
  }
  if (adx >= 20 && features.trendStrength > 0.15) {
    return {
      regime: 'weak_bullish_trend',
      confidence: Math.min(0.84, 0.52 + adx / 120),
      blockReason: null,
    };
  }
  if (adx >= 28 && features.trendStrength < -0.35 && priceAction.structureBias !== 'bullish') {
    return {
      regime: 'strong_bearish_trend',
      confidence: Math.min(0.95, 0.62 + adx / 100),
      blockReason: null,
    };
  }
  if (adx >= 20 && features.trendStrength < -0.15) {
    return {
      regime: 'weak_bearish_trend',
      confidence: Math.min(0.84, 0.52 + adx / 120),
      blockReason: null,
    };
  }

  if (priceAction.compressionRatio < 0.75 || adx >= 15) {
    return { regime: 'sideways', confidence: 0.72, blockReason: null };
  }

  return { regime: 'uncertain', confidence: 0.55, blockReason: null };
}

function selectStrategiesForRegime(
  regime: DetailedMarketRegime,
  strategies: StrategyConfig[],
  strategyPerformanceBoost: Map<string, number>
): StrategyConfig[] {
  const enabled = strategies.filter((s) => s.enabled);
  const preferredIds: Record<DetailedMarketRegime, string[]> = {
    strong_bullish_trend: ['trend_following', 'ema_crossover_trend', 'multi_indicator_confluence', 'macd_momentum'],
    weak_bullish_trend: ['ema_crossover_trend', 'rsi_momentum', 'multi_indicator_confluence', 'trend_following'],
    strong_bearish_trend: ['trend_following', 'ema_crossover_trend', 'multi_indicator_confluence', 'macd_momentum'],
    weak_bearish_trend: ['ema_crossover_trend', 'rsi_momentum', 'multi_indicator_confluence', 'trend_following'],
    trending_up: ['trend_following', 'ema_crossover_trend', 'multi_indicator_confluence', 'rsi_momentum', 'macd_momentum'],
    trending_down: ['trend_following', 'ema_crossover_trend', 'multi_indicator_confluence', 'rsi_momentum', 'macd_momentum'],
    breakout: ['volatility_breakout', 'volume_confirmation', 'macd_momentum', 'ema_crossover_trend'],
    reversal: ['rsi_mean_reversion', 'volume_confirmation', 'rsi_momentum'],
    sideways: ['rsi_mean_reversion', 'volume_confirmation', 'rsi_momentum'],
    uncertain: ['multi_indicator_confluence', 'volume_confirmation'],
    failed_breakout: [],
    high_volatility: [],
    low_liquidity: [],
    abnormal_spread: [],
  };

  const order = preferredIds[regime] || [];
  return [...enabled].sort((a, b) => {
    const idxA = order.indexOf(a.id);
    const idxB = order.indexOf(b.id);
    const baseA = idxA >= 0 ? 100 - idxA * 10 : 10;
    const baseB = idxB >= 0 ? 100 - idxB * 10 : 10;
    const perfA = strategyPerformanceBoost.get(a.id) ?? 0;
    const perfB = strategyPerformanceBoost.get(b.id) ?? 0;
    return baseB + perfB - (baseA + perfA);
  });
}

export class MarketAnalysisEngine {
  private readonly store: DurableTradingStore;
  private readonly marketData: MarketDataEngine;

  constructor(store: DurableTradingStore, marketData: MarketDataEngine) {
    this.store = store;
    this.marketData = marketData;
  }

  private getAdaptiveStrategyBoosts(): Map<string, number> {
    const map = new Map<string, number>();
    const closed = this.store.getState().closedTrades;
    if (closed.length < 3) return map;

    const stats = new Map<string, { wins: number; count: number }>();
    for (const t of closed.slice(0, 60)) {
      if (!t.strategyId) continue;
      const cur = stats.get(t.strategyId) ?? { wins: 0, count: 0 };
      cur.count += 1;
      if (t.realizedNetPnlUsd > 0) cur.wins += 1;
      stats.set(t.strategyId, cur);
    }

    for (const [id, st] of stats.entries()) {
      if (st.count >= 3) {
        const wr = st.wins / st.count;
        // Bounded +/- 12 score weighting shift based on empirical win rate
        map.set(id, (wr - 0.5) * 24);
      }
    }
    return map;
  }

  public analyzeSymbol(
    symbolInput: string,
    riskConfigOverride?: RiskConfig,
    options?: { prediction?: CalibratedPredictionResult | null; fxRateUsdToInr?: number; targetNetProfitInr?: number }
  ): MarketAnalysisReport {
    const evalStart = performance.now();
    const symbol = symbolInput.toUpperCase();
    const riskConfig = riskConfigOverride ?? this.store.getState().riskConfig;
    const nowIso = new Date().toISOString();

    const ticker: NormalizedTicker | null = this.marketData.getTicker(symbol);
    const orderBook = this.marketData.getOrderBook(symbol);
    const orderBookDepth = this.marketData.getOrderBookDepth(symbol);
    const recentTrades = this.marketData.getRecentTrades(symbol, 40);
    const product = this.marketData.getProduct(symbol);
    const microstructure = this.marketData.getMicrostructureAnalysis(symbol, riskConfig.maxSpreadPct);
    const dataFresh =
      !this.marketData.isSymbolDataStale(symbol, riskConfig.maxDataStalenessMs) && ticker !== null;

    const timeframeOrder: Timeframe[] = ['1m', '3m', '5m', '15m', '30m', '1h', '4h'];
    const timeframeAlignment: MarketAnalysisReport['timeframeAlignment'] = [];
    for (const tf of timeframeOrder) {
      const candles = this.marketData.getConfirmedCandles(symbol, tf, 300);
      const summary = detectTimeframeSummary(symbol, candles, tf);
      if (summary) timeframeAlignment.push(summary);
    }

    const depthLiquidityUsd =
      microstructure.liquidityUsd ?? ticker?.turnover24h ?? null;

    if (!dataFresh) {
      defaultLatencyProfiler.record('strategy_eval_ms', performance.now() - evalStart);
      return {
        symbol,
        timestamp: nowIso,
        decision: 'NO_TRADE',
        v2Decision: 'NO_TRADE',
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
        microstructure,
        spreadPct: microstructure.spreadPct,
        liquidityUsd: depthLiquidityUsd,
        dataFresh: false,
        evidence: ['Live ticker/orderbook is stale or not yet received.'],
      };
    }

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
      defaultLatencyProfiler.record('strategy_eval_ms', performance.now() - evalStart);
      return {
        symbol,
        timestamp: nowIso,
        decision: 'WAIT',
        v2Decision: 'WAIT',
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
        microstructure,
        spreadPct: microstructure.spreadPct,
        liquidityUsd: depthLiquidityUsd,
        dataFresh: true,
        evidence: [`Only ${candles.length} confirmed bars available on ${primaryTf}.`],
      };
    }

    const indicators = computeIndicatorSeriesCached(symbol, primaryTf, candles);
    const lastIdx = candles.length - 1;
    const priceAction = analyzePriceActionAt(candles, indicators, lastIdx);
    const features = extractFeatureVectorAt({
      symbol,
      timeframe: primaryTf,
      candles,
      indicators,
      index: lastIdx,
      orderBook,
      orderBookDepth,
      recentTrades,
    });

    if (!features) {
      defaultLatencyProfiler.record('strategy_eval_ms', performance.now() - evalStart);
      return {
        symbol,
        timestamp: nowIso,
        decision: 'WAIT',
        v2Decision: 'WAIT',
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
        priceAction,
        microstructure,
        spreadPct: microstructure.spreadPct,
        liquidityUsd: depthLiquidityUsd,
        dataFresh: true,
        evidence: ['Feature extraction returned null.'],
      };
    }

    const regimeCheck = classifyDetailedRegime({
      candles,
      indicators,
      features,
      priceAction,
      microstructure,
      riskConfig,
    });

    const htf4 = timeframeAlignment.find((t) => t.timeframe === '4h');
    const htf1 = timeframeAlignment.find((t) => t.timeframe === '1h');
    const htfBias: 'bullish' | 'bearish' | 'neutral' =
      htf4?.trend && htf4.trend !== 'neutral' ? htf4.trend : htf1?.trend ?? 'neutral';

    if (regimeCheck.blockReason) {
      const opp = scoreTradingOpportunity({
        symbol,
        rawDirection: 'HOLD',
        signalStrength: 0,
        regime: regimeCheck.regime,
        regimeConfidence: regimeCheck.confidence,
        price: ticker.markPrice,
        stopLoss: null,
        takeProfit: null,
        priceAction,
        microstructure,
        prediction: options?.prediction ?? null,
        product,
        fxRateUsdToInr: options?.fxRateUsdToInr ?? 85,
        targetNetProfitInr: options?.targetNetProfitInr ?? 50,
        htfBias,
      });
      defaultLatencyProfiler.record('strategy_eval_ms', performance.now() - evalStart);
      return {
        symbol,
        timestamp: nowIso,
        decision: 'NO_TRADE',
        v2Decision: opp.decision,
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
        priceAction,
        microstructure,
        opportunity: opp,
        spreadPct: microstructure.spreadPct,
        liquidityUsd: depthLiquidityUsd,
        dataFresh: true,
        evidence: [regimeCheck.blockReason],
      };
    }

    // Execution timing check from short timeframe (1m / 3m) for pullback / spike awareness
    const execTf1m = timeframeAlignment.find((t) => t.timeframe === '1m');
    const execTf3m = timeframeAlignment.find((t) => t.timeframe === '3m');

    const adaptiveBoosts = this.getAdaptiveStrategyBoosts();
    const rankedStrategies = selectStrategiesForRegime(
      regimeCheck.regime,
      this.store.getState().strategies,
      adaptiveBoosts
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

      const stratInd = computeIndicatorSeriesCached(symbol, strat.timeframe, stratCandles);
      const sIdx = stratCandles.length - 1;
      const stratFeatures = extractFeatureVectorAt({
        symbol,
        timeframe: strat.timeframe,
        candles: stratCandles,
        indicators: stratInd,
        index: sIdx,
        orderBook,
        orderBookDepth,
        recentTrades,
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

        // Execution timing adjustment (1m/3m RSI extreme check prevents chasing extreme spikes)
        let timingAdj = adaptiveBoosts.get(strat.id) ?? 0;
        if (out.direction === 'BUY' && ((execTf1m?.rsi14 ?? 50) > 78 || (execTf3m?.rsi14 ?? 50) > 78)) {
          timingAdj -= 10;
        } else if (out.direction === 'SELL' && ((execTf1m?.rsi14 ?? 50) < 22 || (execTf3m?.rsi14 ?? 50) < 22)) {
          timingAdj -= 10;
        }
        const effectiveStrength = Math.max(10, Math.min(100, Math.round(out.signalStrength + timingAdj)));

        if (!bestCandidate || effectiveStrength > bestCandidate.signalStrength) {
          bestCandidate = {
            strategy: strat,
            direction: out.direction,
            signalStrength: effectiveStrength,
            entryPrice: ticker.markPrice,
            stopLoss: out.stopLoss,
            takeProfit: out.takeProfit,
            evidence: [
              ...out.evidence,
              `PriceAction=${priceAction.swingPattern} (bias=${priceAction.structureBias}, vol=${priceAction.volatilityState})`,
            ],
          };
        }
      } else {
        scanEvidence.push(`${strat.name}: HOLD (${out.evidence[0] ?? 'awaiting confirmation'})`);
      }
    }

    const opp = scoreTradingOpportunity({
      symbol,
      rawDirection: bestCandidate?.direction ?? 'HOLD',
      signalStrength: bestCandidate?.signalStrength ?? 0,
      regime: regimeCheck.regime,
      regimeConfidence: regimeCheck.confidence,
      price: ticker.markPrice,
      stopLoss: bestCandidate?.stopLoss ?? null,
      takeProfit: bestCandidate?.takeProfit ?? null,
      priceAction,
      microstructure,
      prediction: options?.prediction ?? null,
      product,
      fxRateUsdToInr: options?.fxRateUsdToInr ?? 85,
      targetNetProfitInr: options?.targetNetProfitInr ?? 50,
      htfBias,
    });

    defaultLatencyProfiler.record('strategy_eval_ms', performance.now() - evalStart);

    if (!bestCandidate || opp.decision === 'WAIT' || opp.decision === 'NO_TRADE') {
      const waitMsg = bestCandidate
        ? opp.reason
        : `Market is in ${regimeCheck.regime.replace(/_/g, ' ')} regime on ${symbol} (HTF=${htfBias}, PA=${priceAction.swingPattern}); waiting for high-probability confirmed setup.`;
      return {
        symbol,
        timestamp: nowIso,
        decision: opp.decision === 'NO_TRADE' ? 'NO_TRADE' : 'WAIT',
        v2Decision: opp.decision,
        regime: regimeCheck.regime,
        regimeConfidence: regimeCheck.confidence,
        waitingReason: waitMsg,
        selectedStrategyId: bestCandidate?.strategy.id ?? rankedStrategies[0]?.id ?? null,
        selectedStrategyName: bestCandidate?.strategy.name ?? rankedStrategies[0]?.name ?? null,
        entryPrice: ticker.markPrice,
        stopLoss: null,
        takeProfit: null,
        signalStrength: bestCandidate?.signalStrength ?? 0,
        timeframeAlignment,
        priceAction,
        microstructure,
        opportunity: opp,
        spreadPct: microstructure.spreadPct,
        liquidityUsd: depthLiquidityUsd,
        dataFresh: true,
        evidence: (bestCandidate ? bestCandidate.evidence : scanEvidence).slice(0, 6),
      };
    }

    return {
      symbol,
      timestamp: nowIso,
      decision: bestCandidate.direction,
      v2Decision: opp.decision,
      regime: regimeCheck.regime,
      regimeConfidence: regimeCheck.confidence,
      waitingReason: `${opp.decision} edge via ${bestCandidate.strategy.name} (Score=${opp.opportunityScore}/100, Regime=${regimeCheck.regime.replace(/_/g, ' ')}, HTF=${htfBias}).`,
      selectedStrategyId: bestCandidate.strategy.id,
      selectedStrategyName: bestCandidate.strategy.name,
      entryPrice: bestCandidate.entryPrice,
      stopLoss: bestCandidate.stopLoss,
      takeProfit: bestCandidate.takeProfit,
      signalStrength: bestCandidate.signalStrength,
      timeframeAlignment,
      priceAction,
      microstructure,
      opportunity: opp,
      spreadPct: microstructure.spreadPct,
      liquidityUsd: depthLiquidityUsd,
      dataFresh: true,
      evidence: bestCandidate.evidence,
    };
  }
}
