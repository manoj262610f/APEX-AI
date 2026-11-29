import crypto from 'crypto';
import type {
  FeatureVector,
  IndicatorSnapshot,
  NormalizedCandle,
  SignalDirection,
  StrategyConfig,
  TradingSignal,
} from '../../shared/types/trading.ts';
import type { DurableTradingStore } from '../database/store.ts';
import { extractFeatureVectorAt } from '../features/pipeline.ts';
import { computeIndicatorSeries, filterConfirmedCandles } from '../indicators/calculations.ts';

export interface StrategyEvaluationOutput {
  direction: SignalDirection;
  signalStrength: number;
  entryPrice: number;
  stopLoss: number;
  takeProfit: number;
  riskRewardRatio: number;
  evidence: string[];
  requiredConfirmations: string[];
}

/**
 * Pure deterministic strategy evaluator at candle index `i` (no future-data leakage).
 * Supports all 9 quantitative strategy implementations reused identically across live and backtest runs.
 */
export function evaluateStrategyAt(params: {
  strategy: StrategyConfig;
  candles: NormalizedCandle[];
  indicators: IndicatorSnapshot[];
  features: FeatureVector | null;
  index: number;
  higherTimeframeTrend?: 'bullish' | 'bearish' | 'neutral' | null;
}): StrategyEvaluationOutput {
  const { strategy, candles, indicators, features, index, higherTimeframeTrend } = params;
  const c = candles[index];
  const ind = indicators[index];
  const prevInd = index > 0 ? indicators[index - 1] : null;
  const price = c.close;
  const atr = ind.atr14 ?? price * 0.015;
  const relVol = ind.relativeVolume20 ?? features?.volumeRatio ?? 1;

  let direction: SignalDirection = 'HOLD';
  let signalStrength = 0;
  const evidence: string[] = [];
  const requiredConfirmations: string[] = [];

  if (strategy.id === 'ema_crossover_trend') {
    requiredConfirmations.push('EMA9/EMA21 crossover', 'Price vs EMA50 alignment', 'ADX >= 20');
    if (
      ind.ema9 !== null &&
      ind.ema21 !== null &&
      ind.ema50 !== null &&
      prevInd !== null &&
      prevInd.ema9 !== null &&
      prevInd.ema21 !== null
    ) {
      const adx = ind.adx14 ?? 0;
      const minAdx = strategy.params.minAdx ?? 20;
      const crossedUp = prevInd.ema9 <= prevInd.ema21 && ind.ema9 > ind.ema21;
      const crossedDown = prevInd.ema9 >= prevInd.ema21 && ind.ema9 < ind.ema21;

      if (crossedUp && price > ind.ema50 && adx >= minAdx) {
        direction = 'BUY';
        signalStrength = Math.min(95, Math.round(62 + (adx - minAdx) * 1.1 + (relVol > 1 ? 8 : 0)));
        evidence.push(`EMA9 (${ind.ema9.toFixed(2)}) crossed above EMA21 (${ind.ema21.toFixed(2)})`);
        evidence.push(`Price above EMA50 (${ind.ema50.toFixed(2)}) with ADX ${adx.toFixed(1)}`);
      } else if (crossedDown && price < ind.ema50 && adx >= minAdx) {
        direction = 'SELL';
        signalStrength = Math.min(95, Math.round(62 + (adx - minAdx) * 1.1 + (relVol > 1 ? 8 : 0)));
        evidence.push(`EMA9 (${ind.ema9.toFixed(2)}) crossed below EMA21 (${ind.ema21.toFixed(2)})`);
        evidence.push(`Price below EMA50 (${ind.ema50.toFixed(2)}) with ADX ${adx.toFixed(1)}`);
      } else {
        signalStrength = 25;
        evidence.push(`EMA9=${ind.ema9.toFixed(2)}, EMA21=${ind.ema21.toFixed(2)}, ADX=${adx.toFixed(1)}`);
      }
    }
  } else if (strategy.id === 'trend_following') {
    requiredConfirmations.push('EMA50 vs EMA200 macro regime', 'ADX >= 25', 'Close reclaim vs EMA21');
    if (
      ind.ema21 !== null &&
      ind.ema50 !== null &&
      ind.ema200 !== null &&
      prevInd !== null &&
      prevInd.ema21 !== null
    ) {
      const adx = ind.adx14 ?? 0;
      const minAdx = strategy.params.minAdx ?? 25;
      const prevClose = candles[index - 1].close;
      const bullishRegime = ind.ema50 > ind.ema200 && price > ind.ema50;
      const bearishRegime = ind.ema50 < ind.ema200 && price < ind.ema50;
      const reclaimUp = prevClose <= prevInd.ema21 && price > ind.ema21;
      const reclaimDown = prevClose >= prevInd.ema21 && price < ind.ema21;

      if (bullishRegime && adx >= minAdx && reclaimUp) {
        direction = 'BUY';
        signalStrength = Math.min(96, Math.round(68 + (adx - minAdx) * 1.2));
        evidence.push(`Macro uptrend EMA50 (${ind.ema50.toFixed(2)}) > EMA200 (${ind.ema200.toFixed(2)})`);
        evidence.push(`Price reclaimed EMA21 (${ind.ema21.toFixed(2)}) with ADX ${adx.toFixed(1)}`);
      } else if (bearishRegime && adx >= minAdx && reclaimDown) {
        direction = 'SELL';
        signalStrength = Math.min(96, Math.round(68 + (adx - minAdx) * 1.2));
        evidence.push(`Macro downtrend EMA50 (${ind.ema50.toFixed(2)}) < EMA200 (${ind.ema200.toFixed(2)})`);
        evidence.push(`Price broke below EMA21 (${ind.ema21.toFixed(2)}) with ADX ${adx.toFixed(1)}`);
      } else {
        signalStrength = 30;
        evidence.push(`EMA50=${ind.ema50.toFixed(2)}, EMA200=${ind.ema200.toFixed(2)}, ADX=${adx.toFixed(1)}`);
      }
    }
  } else if (strategy.id === 'rsi_momentum') {
    requiredConfirmations.push('RSI(14) momentum breakout', 'StochRSI %K/%D alignment', 'Price vs VWAP');
    if (
      ind.rsi14 !== null &&
      prevInd !== null &&
      prevInd.rsi14 !== null &&
      ind.stochRsiK !== null &&
      ind.stochRsiD !== null
    ) {
      const bullLvl = strategy.params.bullRsiLevel ?? 55;
      const bearLvl = strategy.params.bearRsiLevel ?? 45;
      const vwapAlignedBull = ind.vwap === null || price >= ind.vwap;
      const vwapAlignedBear = ind.vwap === null || price <= ind.vwap;

      if (prevInd.rsi14 < bullLvl && ind.rsi14 >= bullLvl && ind.stochRsiK > ind.stochRsiD && vwapAlignedBull) {
        direction = 'BUY';
        signalStrength = Math.min(92, Math.round(60 + (ind.rsi14 - bullLvl) * 1.5));
        evidence.push(`RSI(14) broke upward through ${bullLvl} to ${ind.rsi14.toFixed(1)}`);
        evidence.push(`StochRSI %K (${ind.stochRsiK.toFixed(1)}) > %D (${ind.stochRsiD.toFixed(1)})`);
      } else if (prevInd.rsi14 > bearLvl && ind.rsi14 <= bearLvl && ind.stochRsiK < ind.stochRsiD && vwapAlignedBear) {
        direction = 'SELL';
        signalStrength = Math.min(92, Math.round(60 + (bearLvl - ind.rsi14) * 1.5));
        evidence.push(`RSI(14) broke downward through ${bearLvl} to ${ind.rsi14.toFixed(1)}`);
        evidence.push(`StochRSI %K (${ind.stochRsiK.toFixed(1)}) < %D (${ind.stochRsiD.toFixed(1)})`);
      } else {
        signalStrength = 25;
        evidence.push(`RSI=${ind.rsi14.toFixed(1)}, StochK=${ind.stochRsiK.toFixed(1)}`);
      }
    }
  } else if (strategy.id === 'rsi_mean_reversion') {
    requiredConfirmations.push('RSI oversold/overbought extreme', 'Bollinger outer band touch');
    if (ind.rsi14 !== null && ind.bbLower !== null && ind.bbUpper !== null) {
      const oversold = strategy.params.rsiOversold ?? 32;
      const overbought = strategy.params.rsiOverbought ?? 68;
      if (ind.rsi14 <= oversold && price <= ind.bbLower * 1.004) {
        direction = 'BUY';
        signalStrength = Math.min(90, Math.round(60 + (oversold - ind.rsi14) * 2));
        evidence.push(`RSI(14)=${ind.rsi14.toFixed(1)} oversold <= ${oversold}`);
        evidence.push(`Price (${price.toFixed(2)}) at/below lower Bollinger Band (${ind.bbLower.toFixed(2)})`);
      } else if (ind.rsi14 >= overbought && price >= ind.bbUpper * 0.996) {
        direction = 'SELL';
        signalStrength = Math.min(90, Math.round(60 + (ind.rsi14 - overbought) * 2));
        evidence.push(`RSI(14)=${ind.rsi14.toFixed(1)} overbought >= ${overbought}`);
        evidence.push(`Price (${price.toFixed(2)}) at/above upper Bollinger Band (${ind.bbUpper.toFixed(2)})`);
      } else {
        signalStrength = 20;
        evidence.push(`RSI(14)=${ind.rsi14.toFixed(1)} within neutral range`);
      }
    }
  } else if (strategy.id === 'macd_momentum') {
    requiredConfirmations.push('MACD histogram zero-line flip', 'Relative volume >= 1.1x SMA20');
    if (
      ind.macd !== null &&
      ind.macdSignal !== null &&
      ind.macdHistogram !== null &&
      prevInd !== null &&
      prevInd.macdHistogram !== null
    ) {
      const volThreshold = strategy.params.volumeMultiplier ?? 1.1;
      if (
        ind.macd > ind.macdSignal &&
        ind.macdHistogram > 0 &&
        prevInd.macdHistogram <= 0 &&
        relVol >= volThreshold
      ) {
        direction = 'BUY';
        signalStrength = Math.min(93, Math.round(62 + Math.min(25, (relVol - 1) * 20)));
        evidence.push(`MACD histogram turned positive (${ind.macdHistogram.toFixed(3)})`);
        evidence.push(`Volume confirmation ${relVol.toFixed(2)}x SMA20`);
      } else if (
        ind.macd < ind.macdSignal &&
        ind.macdHistogram < 0 &&
        prevInd.macdHistogram >= 0 &&
        relVol >= volThreshold
      ) {
        direction = 'SELL';
        signalStrength = Math.min(93, Math.round(62 + Math.min(25, (relVol - 1) * 20)));
        evidence.push(`MACD histogram turned negative (${ind.macdHistogram.toFixed(3)})`);
        evidence.push(`Volume confirmation ${relVol.toFixed(2)}x SMA20`);
      } else {
        signalStrength = 25;
        evidence.push(`MACD Hist=${ind.macdHistogram.toFixed(3)}, VolRatio=${relVol.toFixed(2)}x`);
      }
    }
  } else if (strategy.id === 'volatility_breakout') {
    requiredConfirmations.push('30-bar swing high/low close breakout', 'Volume >= 1.3x SMA20');
    if (index >= 21 && ind.resistanceLevel !== null && ind.supportLevel !== null) {
      const prevRes = indicators[index - 1].resistanceLevel;
      const prevSup = indicators[index - 1].supportLevel;
      const volMult = strategy.params.volumeMultiplier ?? 1.3;
      if (prevRes !== null && price > prevRes && relVol >= volMult) {
        direction = 'BUY';
        signalStrength = Math.min(95, Math.round(66 + Math.min(25, (relVol - 1) * 18)));
        evidence.push(`Close (${price.toFixed(2)}) broke 30-bar resistance (${prevRes.toFixed(2)})`);
        evidence.push(`Breakout volume ${relVol.toFixed(2)}x SMA20`);
      } else if (prevSup !== null && price < prevSup && relVol >= volMult) {
        direction = 'SELL';
        signalStrength = Math.min(95, Math.round(66 + Math.min(25, (relVol - 1) * 18)));
        evidence.push(`Close (${price.toFixed(2)}) broke 30-bar support (${prevSup.toFixed(2)})`);
        evidence.push(`Breakout volume ${relVol.toFixed(2)}x SMA20`);
      } else {
        signalStrength = 20;
        evidence.push(`Range bound between ${ind.supportLevel.toFixed(2)} and ${ind.resistanceLevel.toFixed(2)}`);
      }
    }
  } else if (strategy.id === 'volume_confirmation') {
    requiredConfirmations.push('Relative Volume >= 1.8x SMA20', 'Directional close vs VWAP');
    const minRelVol = strategy.params.minRelVol ?? 1.8;
    const isBullCandle = c.close > c.open && c.close - c.low > (c.high - c.low) * 0.55;
    const isBearCandle = c.close < c.open && c.high - c.close > (c.high - c.low) * 0.55;
    if (ind.vwap !== null) {
      if (relVol >= minRelVol && isBullCandle && price > ind.vwap) {
        direction = 'BUY';
        signalStrength = Math.min(94, Math.round(64 + Math.min(25, (relVol - minRelVol) * 15)));
        evidence.push(`Relative volume surge ${relVol.toFixed(2)}x SMA20 on strong bullish close`);
        evidence.push(`Price (${price.toFixed(2)}) expanding above session VWAP (${ind.vwap.toFixed(2)})`);
      } else if (relVol >= minRelVol && isBearCandle && price < ind.vwap) {
        direction = 'SELL';
        signalStrength = Math.min(94, Math.round(64 + Math.min(25, (relVol - minRelVol) * 15)));
        evidence.push(`Relative volume surge ${relVol.toFixed(2)}x SMA20 on strong bearish close`);
        evidence.push(`Price (${price.toFixed(2)}) expanding below session VWAP (${ind.vwap.toFixed(2)})`);
      } else {
        signalStrength = Math.round(Math.min(45, relVol * 15));
        evidence.push(`RelVol=${relVol.toFixed(2)}x (threshold ${minRelVol}x), VWAP=${ind.vwap.toFixed(2)}`);
      }
    }
  } else if (strategy.id === 'volatility_atr_regime') {
    requiredConfirmations.push('ATR% within controlled regime', 'Bollinger squeeze expansion close');
    if (
      ind.atr14 !== null &&
      ind.bbUpper !== null &&
      ind.bbLower !== null &&
      ind.bbMiddle !== null &&
      prevInd !== null &&
      prevInd.bbUpper !== null &&
      prevInd.bbLower !== null &&
      prevInd.bbMiddle !== null
    ) {
      const atrPct = price > 0 ? (ind.atr14 / price) * 100 : 0;
      const maxAtrPct = strategy.params.maxAtrPct ?? 5.5;
      const prevWidth = (prevInd.bbUpper - prevInd.bbLower) / prevInd.bbMiddle;
      const currWidth = (ind.bbUpper - ind.bbLower) / ind.bbMiddle;
      const expanding = currWidth > prevWidth * 1.05 && atrPct <= maxAtrPct;

      if (expanding && price > ind.bbUpper && candles[index - 1].close <= prevInd.bbUpper) {
        direction = 'BUY';
        signalStrength = 76;
        evidence.push(`Volatility expansion above upper Bollinger Band (ATR%=${atrPct.toFixed(2)}%)`);
      } else if (expanding && price < ind.bbLower && candles[index - 1].close >= prevInd.bbLower) {
        direction = 'SELL';
        signalStrength = 76;
        evidence.push(`Volatility expansion below lower Bollinger Band (ATR%=${atrPct.toFixed(2)}%)`);
      } else {
        signalStrength = 25;
        evidence.push(`ATR%=${atrPct.toFixed(2)}% (limit ${maxAtrPct}%), BB width=${(currWidth * 100).toFixed(2)}%`);
      }
    }
  } else if (strategy.id === 'multi_indicator_confluence') {
    requiredConfirmations.push(
      'EMA200 macro filter',
      'VWAP alignment',
      'RSI momentum band',
      'MACD histogram flip',
      'Higher-timeframe trend alignment'
    );
    if (
      ind.ema200 !== null &&
      ind.vwap !== null &&
      ind.rsi14 !== null &&
      ind.macdHistogram !== null
    ) {
      let bullScore = 0;
      let bearScore = 0;
      if (price > ind.ema200) bullScore += 1;
      else bearScore += 1;
      if (price > ind.vwap) bullScore += 1;
      else bearScore += 1;
      if (ind.rsi14 >= 50 && ind.rsi14 <= 68) bullScore += 1;
      else if (ind.rsi14 <= 50 && ind.rsi14 >= 32) bearScore += 1;
      if (ind.macdHistogram > 0) bullScore += 1;
      else if (ind.macdHistogram < 0) bearScore += 1;

      const htfBullOk = !higherTimeframeTrend || higherTimeframeTrend !== 'bearish';
      const htfBearOk = !higherTimeframeTrend || higherTimeframeTrend !== 'bullish';

      const minScore = strategy.params.minConfluenceScore ?? 4;
      if (bullScore >= minScore && htfBullOk && prevInd && (prevInd.macdHistogram ?? 0) <= 0) {
        direction = 'BUY';
        signalStrength = Math.min(97, 70 + bullScore * 6 + (higherTimeframeTrend === 'bullish' ? 5 : 0));
        evidence.push(
          `Bullish confluence (${bullScore}/4): above EMA200 & VWAP, RSI=${ind.rsi14.toFixed(1)}, MACD+, HTF=${higherTimeframeTrend ?? 'N/A'}`
        );
      } else if (bearScore >= minScore && htfBearOk && prevInd && (prevInd.macdHistogram ?? 0) >= 0) {
        direction = 'SELL';
        signalStrength = Math.min(97, 70 + bearScore * 6 + (higherTimeframeTrend === 'bearish' ? 5 : 0));
        evidence.push(
          `Bearish confluence (${bearScore}/4): below EMA200 & VWAP, RSI=${ind.rsi14.toFixed(1)}, MACD-, HTF=${higherTimeframeTrend ?? 'N/A'}`
        );
      } else {
        signalStrength = Math.max(bullScore, bearScore) * 15;
        evidence.push(`Confluence bull=${bullScore}/4, bear=${bearScore}/4 (HTF=${higherTimeframeTrend ?? 'N/A'})`);
      }
    }
  }

  const slDist = Math.max(atr * strategy.stopLossAtrMult, price * 0.004);
  const tpDist = Math.max(atr * strategy.takeProfitAtrMult, price * 0.008);

  const stopLoss = direction === 'SELL' ? price + slDist : price - slDist;
  const takeProfit = direction === 'SELL' ? price - tpDist : price + tpDist;
  const riskRewardRatio = slDist > 0 ? Number((tpDist / slDist).toFixed(2)) : 0;

  return {
    direction,
    signalStrength,
    entryPrice: price,
    stopLoss: Number(stopLoss.toFixed(4)),
    takeProfit: Number(takeProfit.toFixed(4)),
    riskRewardRatio,
    evidence: evidence.length > 0 ? evidence : ['Insufficient warm-up candles for strategy evaluation'],
    requiredConfirmations,
  };
}

export class StrategyEngine {
  private readonly store: DurableTradingStore;

  constructor(store: DurableTradingStore) {
    this.store = store;
  }

  public getStrategies(): StrategyConfig[] {
    return this.store.getState().strategies;
  }

  public toggleStrategy(strategyId: string, enabled: boolean): StrategyConfig | null {
    const strategies = this.store.getState().strategies;
    const target = strategies.find((s) => s.id === strategyId);
    if (!target) return null;
    target.enabled = enabled;
    target.updatedAt = new Date().toISOString();
    this.store.scheduleSave();
    return target;
  }

  private getHigherTimeframeTrend(symbol: string): 'bullish' | 'bearish' | 'neutral' | null {
    const htfCandles = filterConfirmedCandles(this.store.getCandles(symbol, '4h', 250), '4h');
    if (htfCandles.length < 30) return null;
    const htfInd = computeIndicatorSeries(htfCandles);
    const last = htfInd[htfInd.length - 1];
    if (!last || last.ema50 === null || last.ema21 === null) return 'neutral';
    if (last.close > last.ema50 && last.ema21 > last.ema50) return 'bullish';
    if (last.close < last.ema50 && last.ema21 < last.ema50) return 'bearish';
    return 'neutral';
  }

  public evaluateAllEnabledForSymbol(symbol: string, aiAnalysisId?: string): TradingSignal[] {
    const upper = symbol.toUpperCase();
    const enabled = this.store.getState().strategies.filter(
      (s) => s.enabled && s.supportedSymbols.includes(upper)
    );
    const generated: TradingSignal[] = [];

    const ticker = this.store.getState().tickers[upper];
    const maxStalenessMs = this.store.getState().riskConfig.maxDataStalenessMs;
    const dataIsStale = !ticker || Date.now() - ticker.receivedAt > maxStalenessMs;
    const higherTimeframeTrend = this.getHigherTimeframeTrend(upper);

    for (const strategy of enabled) {
      const rawCandles = this.store.getCandles(upper, strategy.timeframe, 405);
      const candles = filterConfirmedCandles(rawCandles, strategy.timeframe);
      if (candles.length < 35) continue;

      const lastIdx = candles.length - 1;
      const lastCandle = candles[lastIdx];

      if (dataIsStale) {
        const holdId = `sig_${strategy.id}_${upper}_${strategy.timeframe}_${lastCandle.timestamp}_stale`;
        const holdSignal: TradingSignal = {
          id: holdId,
          symbol: upper,
          timeframe: strategy.timeframe,
          timestamp: lastCandle.timestamp,
          direction: 'HOLD',
          signalStrength: 0,
          entryPrice: lastCandle.close,
          stopLoss: lastCandle.close,
          takeProfit: lastCandle.close,
          riskRewardRatio: 0,
          strategyId: strategy.id,
          strategyName: strategy.name,
          evidence: ['Market data stale or ticker missing; forced HOLD by capital preservation guard.'],
          requiredConfirmations: ['Fresh live market ticker'],
          isConfirmedClose: true,
          aiAnalysisId,
          createdAt: new Date().toISOString(),
        };
        this.store.addSignal(holdSignal);
        generated.push(holdSignal);
        continue;
      }

      const indicators = computeIndicatorSeries(candles);
      const orderBook = this.store.getState().orderBooks[upper] || null;
      const features = extractFeatureVectorAt({
        symbol: upper,
        timeframe: strategy.timeframe,
        candles,
        indicators,
        index: lastIdx,
        orderBook,
      });

      const evalOut = evaluateStrategyAt({
        strategy,
        candles,
        indicators,
        features,
        index: lastIdx,
        higherTimeframeTrend,
      });

      const signalId = `sig_${strategy.id}_${upper}_${strategy.timeframe}_${lastCandle.timestamp}`;
      const signal: TradingSignal = {
        id: signalId,
        symbol: upper,
        timeframe: strategy.timeframe,
        timestamp: lastCandle.timestamp,
        direction: evalOut.direction,
        signalStrength: evalOut.signalStrength,
        entryPrice: evalOut.entryPrice,
        stopLoss: evalOut.stopLoss,
        takeProfit: evalOut.takeProfit,
        riskRewardRatio: evalOut.riskRewardRatio,
        strategyId: strategy.id,
        strategyName: strategy.name,
        evidence: evalOut.evidence,
        requiredConfirmations: evalOut.requiredConfirmations,
        isConfirmedClose: true,
        aiAnalysisId,
        createdAt: new Date().toISOString(),
      };

      this.store.addSignal(signal);
      generated.push(signal);
    }

    return generated;
  }
}
