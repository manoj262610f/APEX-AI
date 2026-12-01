import { DEFAULT_WATCHLIST_SYMBOLS, type Timeframe } from '../../shared/constants/trading.ts';
import type {
  QuantitativeAssetMetrics,
  QuantitativeOverview,
  QuantitativePairCorrelation,
} from '../../shared/types/trading.ts';
import { computeIndicatorSeriesCached } from '../indicators/cachedIndicators.ts';
import type { MarketDataEngine } from '../market-data/engine.ts';

function mean(arr: number[]): number {
  if (arr.length === 0) return 0;
  return arr.reduce((a, b) => a + b, 0) / arr.length;
}

function stdDev(arr: number[], avg?: number): number {
  if (arr.length < 2) return 0;
  const m = avg ?? mean(arr);
  const variance = arr.reduce((acc, x) => acc + Math.pow(x - m, 2), 0) / (arr.length - 1);
  return Math.sqrt(Math.max(0, variance));
}

export class QuantitativeResearchEngine {
  private readonly marketData: MarketDataEngine;

  constructor(marketData: MarketDataEngine) {
    this.marketData = marketData;
  }

  public computeOverview(
    timeframe: Timeframe = '15m',
    symbols: string[] = [...DEFAULT_WATCHLIST_SYMBOLS]
  ): QuantitativeOverview {
    const cleanSymbols = Array.from(
      new Set(symbols.map((s) => s.trim().toUpperCase()).filter(Boolean))
    );
    const assets: QuantitativeAssetMetrics[] = [];
    const returnsBySymbol = new Map<string, Map<number, number>>();
    const closesBySymbol = new Map<string, Map<number, number>>();

    for (const sym of cleanSymbols) {
      const candles = this.marketData.getConfirmedCandles(sym, timeframe, 300);
      if (candles.length < 25) continue;

      const retMap = new Map<number, number>();
      const closeMap = new Map<number, number>();
      const logReturns: number[] = [];

      for (let i = 0; i < candles.length; i++) {
        closeMap.set(candles[i].timestamp, candles[i].close);
        if (i > 0 && candles[i - 1].close > 0 && candles[i].close > 0) {
          const r = Math.log(candles[i].close / candles[i - 1].close);
          logReturns.push(r);
          retMap.set(candles[i].timestamp, r);
        }
      }

      returnsBySymbol.set(sym, retMap);
      closesBySymbol.set(sym, closeMap);

      const recentRet20 = logReturns.slice(-20);
      const lastRet = recentRet20[recentRet20.length - 1] ?? 0;
      const mRet20 = mean(recentRet20);
      const sdRet20 = stdDev(recentRet20, mRet20);
      const returnZScore20 = sdRet20 > 1e-9 ? Number(((lastRet - mRet20) / sdRet20).toFixed(3)) : 0;

      const recentCloses20 = candles.slice(-20).map((c) => c.close);
      const lastClose = candles[candles.length - 1].close;
      const mClose20 = mean(recentCloses20);
      const sdClose20 = stdDev(recentCloses20, mClose20);
      const priceZScore20 = sdClose20 > 1e-9 ? Number(((lastClose - mClose20) / sdClose20).toFixed(3)) : 0;

      const realizedVol20Pct = Number((sdRet20 * 100).toFixed(4));
      const recentRet60 = logReturns.slice(-60);
      const realizedVol60Pct =
        recentRet60.length >= 40 ? Number((stdDev(recentRet60) * 100).toFixed(4)) : null;

      const volClusterRatio =
        realizedVol60Pct !== null && realizedVol60Pct > 1e-6
          ? Number((realizedVol20Pct / realizedVol60Pct).toFixed(3))
          : null;

      const volRegime: QuantitativeAssetMetrics['volRegime'] =
        volClusterRatio !== null && volClusterRatio > 1.35
          ? 'high_vol_expansion'
          : volClusterRatio !== null && volClusterRatio < 0.72
            ? 'low_vol_compression'
            : 'normal_vol';

      const meanReversionSignal: QuantitativeAssetMetrics['meanReversionSignal'] =
        priceZScore20 <= -1.75
          ? 'oversold_reversion_candidate'
          : priceZScore20 >= 1.75
            ? 'overbought_reversion_candidate'
            : 'neutral';

      const indicators = computeIndicatorSeriesCached(sym, timeframe, candles);
      const lastInd = indicators[indicators.length - 1];
      const momentumSignal: QuantitativeAssetMetrics['momentumSignal'] =
        returnZScore20 >= 1.25 && (lastInd?.macdHistogram ?? 0) > 0
          ? 'strong_positive'
          : returnZScore20 <= -1.25 && (lastInd?.macdHistogram ?? 0) < 0
            ? 'strong_negative'
            : 'neutral';

      let ichimokuCloudBias: QuantitativeAssetMetrics['ichimokuCloudBias'] = 'insufficient_history';
      if (
        lastInd?.ichimokuSenkouA !== null &&
        lastInd?.ichimokuSenkouA !== undefined &&
        lastInd?.ichimokuSenkouB !== null &&
        lastInd?.ichimokuSenkouB !== undefined
      ) {
        const cloudTop = Math.max(lastInd.ichimokuSenkouA, lastInd.ichimokuSenkouB);
        const cloudBottom = Math.min(lastInd.ichimokuSenkouA, lastInd.ichimokuSenkouB);
        ichimokuCloudBias =
          lastClose > cloudTop
            ? 'above_cloud'
            : lastClose < cloudBottom
              ? 'below_cloud'
              : 'inside_cloud';
      }

      assets.push({
        symbol: sym,
        timeframe,
        candleCount: candles.length,
        lastClose,
        returnZScore20,
        priceZScore20,
        realizedVol20Pct,
        realizedVol60Pct,
        volClusterRatio,
        volRegime,
        meanReversionSignal,
        momentumSignal,
        ichimokuCloudBias,
      });
    }

    const correlationMatrix: QuantitativePairCorrelation[] = [];
    const activeSyms = assets.map((a) => a.symbol);

    for (let i = 0; i < activeSyms.length; i++) {
      for (let j = i + 1; j < activeSyms.length; j++) {
        const symA = activeSyms[i];
        const symB = activeSyms[j];
        const mapA = returnsBySymbol.get(symA);
        const mapB = returnsBySymbol.get(symB);
        const closeA = closesBySymbol.get(symA);
        const closeB = closesBySymbol.get(symB);
        if (!mapA || !mapB || !closeA || !closeB) continue;

        const alignedTs: number[] = [];
        for (const ts of mapA.keys()) {
          if (mapB.has(ts) && closeA.has(ts) && closeB.has(ts)) {
            alignedTs.push(ts);
          }
        }
        alignedTs.sort((a, b) => a - b);
        if (alignedTs.length < 20) continue;

        const rA = alignedTs.map((t) => mapA.get(t)!);
        const rB = alignedTs.map((t) => mapB.get(t)!);
        const mA = mean(rA);
        const mB = mean(rB);

        let covSum = 0;
        let varASum = 0;
        let varBSum = 0;
        for (let k = 0; k < alignedTs.length; k++) {
          const dA = rA[k] - mA;
          const dB = rB[k] - mB;
          covSum += dA * dB;
          varASum += dA * dA;
          varBSum += dB * dB;
        }
        const denom = alignedTs.length - 1;
        const covariance = covSum / denom;
        const varB = varBSum / denom;
        const corrDenom = Math.sqrt(varASum * varBSum);
        const pearsonCorrelation = corrDenom > 1e-12 ? Number((covSum / corrDenom).toFixed(4)) : 0;
        const hedgeBeta = varB > 1e-12 ? Number((covariance / varB).toFixed(4)) : 1;

        // Log price spread z-score for statistical arbitrage monitoring
        const spreads = alignedTs.slice(-60).map((t) => {
          const pA = Math.log(Math.max(1e-9, closeA.get(t)!));
          const pB = Math.log(Math.max(1e-9, closeB.get(t)!));
          return pA - hedgeBeta * pB;
        });
        const mSpread = mean(spreads);
        const sdSpread = stdDev(spreads, mSpread);
        const lastSpread = spreads[spreads.length - 1] ?? mSpread;
        const spreadZScore =
          sdSpread > 1e-9 ? Number(((lastSpread - mSpread) / sdSpread).toFixed(3)) : 0;

        const statArbSignal: QuantitativePairCorrelation['statArbSignal'] =
          Math.abs(pearsonCorrelation) >= 0.55 && spreadZScore <= -1.75
            ? 'long_a_short_b'
            : Math.abs(pearsonCorrelation) >= 0.55 && spreadZScore >= 1.75
              ? 'short_a_long_b'
              : 'neutral';

        correlationMatrix.push({
          symbolA: symA,
          symbolB: symB,
          alignedSamples: alignedTs.length,
          pearsonCorrelation,
          covariance: Number(covariance.toExponential(3)),
          hedgeBeta,
          spreadZScore,
          statArbSignal,
        });
      }
    }

    return {
      timeframe,
      assets,
      correlationMatrix,
      generatedAt: new Date().toISOString(),
    };
  }
}
