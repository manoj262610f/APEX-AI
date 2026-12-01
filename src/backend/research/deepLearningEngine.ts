import type { Timeframe } from '../../shared/constants/trading.ts';
import type {
  DeepLearningArchitectureSpec,
  DeepLearningEngineStatus,
} from '../../shared/types/trading.ts';
import { computeIndicatorSeriesCached } from '../indicators/cachedIndicators.ts';
import type { MarketDataEngine } from '../market-data/engine.ts';

/**
 * Extensible Temporal Deep Learning Architecture & Sequence Anomaly Telemetry.
 * Reports genuine deterministic rolling feature drift & volatility anomaly metrics
 * while remaining completely transparent that neural network weights/GPU checkpoints
 * are not active in this runtime (never fabricates neural training).
 */
export class DeepLearningResearchEngine {
  private readonly marketData: MarketDataEngine;

  constructor(marketData: MarketDataEngine) {
    this.marketData = marketData;
  }

  public getStatus(symbol = 'BTCUSD', timeframe: Timeframe = '15m'): DeepLearningEngineStatus {
    const candles = this.marketData.getConfirmedCandles(symbol.toUpperCase(), timeframe, 180);
    let sequenceDriftScore: number | null = null;
    let volatilityAnomalyScore: number | null = null;
    let temporalConsistencyNote =
      'Insufficient closed candle bars (< 45) for temporal sequence drift estimation.';

    if (candles.length >= 45) {
      const indicators = computeIndicatorSeriesCached(symbol.toUpperCase(), timeframe, candles);
      const validRsi = indicators
        .map((i) => i.rsi14)
        .filter((v): v is number => v !== null && Number.isFinite(v));
      const validVol = indicators
        .map((i) => i.volatilityPct)
        .filter((v): v is number => v !== null && Number.isFinite(v));

      if (validRsi.length >= 25) {
        const baselineRsi = validRsi.slice(0, -10);
        const recentRsi = validRsi.slice(-10);
        const baseMean = baselineRsi.reduce((a, b) => a + b, 0) / baselineRsi.length;
        const baseStd = Math.max(
          1,
          Math.sqrt(
            baselineRsi.reduce((acc, x) => acc + Math.pow(x - baseMean, 2), 0) /
              Math.max(1, baselineRsi.length - 1)
          )
        );
        const recentMean = recentRsi.reduce((a, b) => a + b, 0) / recentRsi.length;
        sequenceDriftScore = Number((Math.abs(recentMean - baseMean) / baseStd).toFixed(3));
      }

      if (validVol.length >= 20) {
        const baseVol = validVol.slice(0, -5);
        const baseAvgVol = baseVol.reduce((a, b) => a + b, 0) / baseVol.length;
        const latestVol = validVol[validVol.length - 1];
        volatilityAnomalyScore =
          baseAvgVol > 1e-6 ? Number((latestVol / baseAvgVol).toFixed(3)) : null;
      }

      temporalConsistencyNote =
        sequenceDriftScore !== null && sequenceDriftScore > 2.0
          ? `Elevated sequence regime shift detected on ${symbol} (${timeframe}): feature drift ${sequenceDriftScore}σ.`
          : `Temporal feature distribution for ${symbol} (${timeframe}) within normal operating envelope.`;
    }

    const architectures: DeepLearningArchitectureSpec[] = [
      {
        id: 'lstm_sequence',
        name: 'LSTM Multi-Horizon Price Sequence',
        targetTask: 'Next-3-bar directional regime & volatility envelope',
        sequenceLengthBars: 64,
        featureCount: 15,
        status: 'inactive',
        trainedWeightsAvailable: false,
        reason:
          'Deep neural tensor runtime is inactive in Node.js server environment; active execution uses calibrated walk-forward Logistic & Boosted Stump champions.',
      },
      {
        id: 'gru_orderflow',
        name: 'GRU Microstructure & Order Flow Net',
        targetTask: 'Short-horizon spread/liquidity sweep probability',
        sequenceLengthBars: 32,
        featureCount: 9,
        status: 'inactive',
        trainedWeightsAvailable: false,
        reason:
          'Historical L2 tick archive & trained neural weights are not provisioned; real-time deterministic microstructure guards remain active.',
      },
      {
        id: 'temporal_transformer',
        name: 'Temporal Attention Multi-Pair Transformer',
        targetTask: 'Cross-asset attention embeddings (BTC/ETH/SOL/XRP)',
        sequenceLengthBars: 96,
        featureCount: 24,
        status: 'inactive',
        trainedWeightsAvailable: false,
        reason:
          'Requires external offline GPU checkpoint export before serving predictions; zero synthetic weights loaded.',
      },
    ];

    return {
      overallStatus: 'deterministic_telemetry_only',
      neuralTrainingEnabled: false,
      sequenceDriftScore,
      volatilityAnomalyScore,
      temporalConsistencyNote,
      architectures,
      evaluatedAt: new Date().toISOString(),
    };
  }
}
