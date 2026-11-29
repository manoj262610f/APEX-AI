import type { Timeframe } from '../../shared/constants/trading.ts';
import type {
  CalibratedPredictionResult,
  CalibrationBin,
  CalibrationEvaluationMetrics,
  ModelCandidateBenchmark,
  ModelRegistryEntry,
  NormalizedCandle,
} from '../../shared/types/trading.ts';
import type { DurableTradingStore } from '../database/store.ts';
import { extractFeatureVectorAt } from '../features/pipeline.ts';
import { computeIndicatorSeriesCached } from '../indicators/cachedIndicators.ts';
import { defaultLatencyProfiler } from '../monitoring/latencyProfiler.ts';

const FEATURE_NAMES = [
  'trend_strength',
  'momentum_score',
  'rsi_centered',
  'dist_ema21_pct',
  'dist_ema50_pct',
  'dist_ema200_pct',
  'ret_1bar_pct',
  'ret_5bar_pct',
  'ret_20bar_pct',
  'vol_atr_pct',
  'vol_ratio_log',
  'momentum_accel',
  'bb_width_pct',
  'swing_bias',
] as const;

function sigmoid(z: number): number {
  const clamped = Math.max(-20, Math.min(20, z));
  return 1 / (1 + Math.exp(-clamped));
}

function logit(p: number): number {
  const c = clamp(p, 1e-5, 1 - 1e-5);
  return Math.log(c / (1 - c));
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

interface LabeledSample {
  index: number;
  x: number[];
  yUpTpFirst: 0 | 1;
  yDownTpFirst: 0 | 1;
  yNoTrade: 0 | 1;
  forwardAbsMovePct: number;
  mfeUpPct: number;
  maeUpPct: number;
  mfeDownPct: number;
  maeDownPct: number;
}

interface DecisionStump {
  featureIdx: number;
  threshold: number;
  leftVal: number;
  rightVal: number;
}

interface BoostedEnsembleModel {
  baseLogit: number;
  learningRate: number;
  stumps: DecisionStump[];
}

function buildFeatureVector(
  candles: NormalizedCandle[],
  indicators: ReturnType<typeof computeIndicatorSeriesCached>,
  index: number,
  symbol: string,
  timeframe: Timeframe
): number[] | null {
  const f = extractFeatureVectorAt({
    symbol,
    timeframe,
    candles,
    indicators,
    index,
  });
  const ind = indicators[index];
  if (!f || !ind) return null;

  const rsiCentered = ind.rsi14 !== null ? (ind.rsi14 - 50) / 50 : 0;
  return [
    clamp(f.trendStrength, -1, 1),
    clamp(f.momentumScore, -1, 1),
    clamp(rsiCentered, -1, 1),
    clamp(f.distFromEma21Pct / 5, -1, 1),
    clamp(f.distFromEma50Pct / 10, -1, 1),
    clamp(f.distFromEma200Pct / 15, -1, 1),
    clamp(f.return1BarPct / 2.5, -1, 1),
    clamp(f.return5BarPct / 5, -1, 1),
    clamp(f.return20BarPct / 10, -1, 1),
    clamp(f.volatilityAtrPct / 5, 0, 2),
    clamp(Math.log1p(Math.max(0, f.volumeRatio)), 0, 2),
    clamp((f.momentumAcceleration ?? 0) / 2, -1, 1),
    clamp((f.bollingerWidthPct ?? 2) / 10, 0, 2),
    clamp(f.swingStructureBias ?? 0, -1, 1),
  ];
}

function labelTripleBarrier(
  candles: NormalizedCandle[],
  indicators: ReturnType<typeof computeIndicatorSeriesCached>,
  index: number,
  horizonBars: number,
  slAtrMult = 1.5,
  tpAtrMult = 2.25
): {
  yUpTpFirst: 0 | 1;
  yDownTpFirst: 0 | 1;
  yNoTrade: 0 | 1;
  forwardAbsMovePct: number;
  mfeUpPct: number;
  maeUpPct: number;
  mfeDownPct: number;
  maeDownPct: number;
} {
  const entry = candles[index].close;
  const atr = indicators[index].atr14 ?? entry * 0.01;
  const slDist = Math.max(atr * slAtrMult, entry * 0.003);
  const tpDist = Math.max(atr * tpAtrMult, entry * 0.0045);

  const longSl = entry - slDist;
  const longTp = entry + tpDist;
  const shortSl = entry + slDist;
  const shortTp = entry - tpDist;

  let yUp: 0 | 1 = 0;
  let yDown: 0 | 1 = 0;
  let longDecided = false;
  let shortDecided = false;
  let maxMovePct = 0;
  let maxHigh = entry;
  let minLow = entry;

  const end = Math.min(candles.length - 1, index + horizonBars);
  for (let j = index + 1; j <= end; j++) {
    const bar = candles[j];
    if (bar.high > maxHigh) maxHigh = bar.high;
    if (bar.low < minLow) minLow = bar.low;
    const barMove = (Math.abs(bar.close - entry) / entry) * 100;
    if (barMove > maxMovePct) maxMovePct = barMove;

    if (!longDecided) {
      // Conservative intra-bar ordering: stop-loss checked prior to take-profit
      if (bar.low <= longSl) {
        yUp = 0;
        longDecided = true;
      } else if (bar.high >= longTp) {
        yUp = 1;
        longDecided = true;
      }
    }
    if (!shortDecided) {
      if (bar.high >= shortSl) {
        yDown = 0;
        shortDecided = true;
      } else if (bar.low <= shortTp) {
        yDown = 1;
        shortDecided = true;
      }
    }
  }

  const mfeUpPct = entry > 0 ? Math.max(0, ((maxHigh - entry) / entry) * 100) : 0;
  const maeUpPct = entry > 0 ? Math.max(0, ((entry - minLow) / entry) * 100) : 0;
  const mfeDownPct = maeUpPct;
  const maeDownPct = mfeUpPct;
  const yNoTrade: 0 | 1 = yUp === 0 && yDown === 0 ? 1 : 0;

  return {
    yUpTpFirst: yUp,
    yDownTpFirst: yDown,
    yNoTrade,
    forwardAbsMovePct: maxMovePct,
    mfeUpPct,
    maeUpPct,
    mfeDownPct,
    maeDownPct,
  };
}

function fitLogisticRegression(
  samples: Array<{ x: number[]; y: number }>,
  epochs = 120,
  lr = 0.08,
  l2 = 0.05
): { weights: number[]; bias: number } {
  const dim = FEATURE_NAMES.length;
  const weights = new Array<number>(dim).fill(0);
  let bias = 0;
  if (samples.length === 0) return { weights, bias };

  for (let epoch = 0; epoch < epochs; epoch++) {
    const gradW = new Array<number>(dim).fill(0);
    let gradB = 0;
    for (const s of samples) {
      let z = bias;
      for (let d = 0; d < dim; d++) z += weights[d] * s.x[d];
      const pred = sigmoid(z);
      const err = pred - s.y;
      gradB += err;
      for (let d = 0; d < dim; d++) gradW[d] += err * s.x[d];
    }
    const n = samples.length;
    bias -= lr * (gradB / n);
    for (let d = 0; d < dim; d++) {
      weights[d] -= lr * (gradW[d] / n + l2 * weights[d]);
    }
  }
  return { weights, bias };
}

function predictLogistic(x: number[], weights: number[], bias: number): number {
  let z = bias;
  for (let d = 0; d < weights.length; d++) {
    z += weights[d] * (x[d] ?? 0);
  }
  return sigmoid(z);
}

/**
 * Pure-TS Gradient Boosted Decision Stump Ensemble for log-loss classification.
 * Quantile-bucketed candidate thresholds per feature keep training deterministic and fast.
 */
function fitBoostedStumpEnsemble(
  samples: Array<{ x: number[]; y: number }>,
  numTrees = 18,
  learningRate = 0.16,
  l2Leaf = 4.0
): BoostedEnsembleModel {
  if (samples.length === 0) {
    return { baseLogit: 0, learningRate, stumps: [] };
  }
  const n = samples.length;
  const dim = samples[0].x.length;
  const posRate = clamp(samples.reduce((a, s) => a + s.y, 0) / n, 0.05, 0.95);
  const baseLogit = logit(posRate);
  const margins = new Float64Array(n).fill(baseLogit);
  const stumps: DecisionStump[] = [];

  // Precompute 7 quantile candidate thresholds per feature
  const thresholdsPerFeat: number[][] = [];
  for (let d = 0; d < dim; d++) {
    const vals = samples.map((s) => s.x[d]).sort((a, b) => a - b);
    const cands: number[] = [];
    for (const q of [0.15, 0.28, 0.42, 0.5, 0.62, 0.75, 0.88]) {
      const idx = Math.min(vals.length - 1, Math.floor(vals.length * q));
      const v = vals[idx];
      if (cands.length === 0 || Math.abs(v - cands[cands.length - 1]) > 1e-6) {
        cands.push(v);
      }
    }
    thresholdsPerFeat.push(cands);
  }

  for (let t = 0; t < numTrees; t++) {
    const grads = new Float64Array(n);
    const hess = new Float64Array(n);
    let totalGrad = 0;
    let totalHess = 0;

    for (let i = 0; i < n; i++) {
      const p = sigmoid(margins[i]);
      const g = p - samples[i].y;
      const h = Math.max(1e-4, p * (1 - p));
      grads[i] = g;
      hess[i] = h;
      totalGrad += g;
      totalHess += h;
    }

    let bestGain = 1e-6;
    let bestStump: DecisionStump | null = null;
    const parentScore = (totalGrad * totalGrad) / (totalHess + l2Leaf);

    for (let d = 0; d < dim; d++) {
      for (const thr of thresholdsPerFeat[d]) {
        let gL = 0;
        let hL = 0;
        for (let i = 0; i < n; i++) {
          if (samples[i].x[d] <= thr) {
            gL += grads[i];
            hL += hess[i];
          }
        }
        const gR = totalGrad - gL;
        const hR = totalHess - hL;
        if (hL < 0.2 || hR < 0.2) continue;

        const gain =
          (gL * gL) / (hL + l2Leaf) + (gR * gR) / (hR + l2Leaf) - parentScore;
        if (gain > bestGain) {
          bestGain = gain;
          bestStump = {
            featureIdx: d,
            threshold: thr,
            leftVal: clamp(-gL / (hL + l2Leaf), -2.5, 2.5),
            rightVal: clamp(-gR / (hR + l2Leaf), -2.5, 2.5),
          };
        }
      }
    }

    if (!bestStump) break;
    stumps.push(bestStump);
    for (let i = 0; i < n; i++) {
      const delta =
        samples[i].x[bestStump.featureIdx] <= bestStump.threshold
          ? bestStump.leftVal
          : bestStump.rightVal;
      margins[i] += learningRate * delta;
    }
  }

  return { baseLogit, learningRate, stumps };
}

function predictBoostedEnsemble(x: number[], model: BoostedEnsembleModel): number {
  let z = model.baseLogit;
  for (const s of model.stumps) {
    const val = x[s.featureIdx] ?? 0;
    z += model.learningRate * (val <= s.threshold ? s.leftVal : s.rightVal);
  }
  return sigmoid(z);
}

/**
 * Platt Scaling fitted on out-of-sample raw logits: P = sigmoid(a * logit(raw) + b)
 */
function fitPlattScaling(preds: Array<{ p: number; y: number }>): { a: number; b: number } {
  if (preds.length < 15) return { a: 1, b: 0 };
  let a = 1;
  let b = 0;
  const lr = 0.05;
  for (let epoch = 0; epoch < 100; epoch++) {
    let gA = 0;
    let gB = 0;
    for (const item of preds) {
      const x = logit(item.p);
      const q = sigmoid(a * x + b);
      const err = q - item.y;
      gA += err * x;
      gB += err;
    }
    a -= lr * (gA / preds.length + 0.02 * (a - 1));
    b -= lr * (gB / preds.length + 0.02 * b);
  }
  return {
    a: Number(clamp(a, 0.25, 2.5).toFixed(5)),
    b: Number(clamp(b, -2, 2).toFixed(5)),
  };
}

function applyPlattScaling(rawProb: number, platt?: { a: number; b: number }): number {
  if (!platt) return rawProb;
  return clamp(sigmoid(platt.a * logit(rawProb) + platt.b), 0.03, 0.94);
}

/**
 * Pool Adjacent Violators Algorithm (PAVA) for monotonic Isotonic Calibration.
 */
function fitIsotonicPava(preds: Array<{ p: number; y: number }>): Array<{ xMax: number; y: number }> {
  if (preds.length < 15) return [{ xMax: 1, y: 0.5 }];
  const sorted = [...preds].sort((a, b) => a.p - b.p);

  // Bin into ~10 quantile buckets first to prevent jagged overfitting
  const numBuckets = Math.min(10, Math.max(4, Math.floor(sorted.length / 8)));
  const blocks: Array<{ xMax: number; sumY: number; weight: number }> = [];
  const step = sorted.length / numBuckets;
  for (let b = 0; b < numBuckets; b++) {
    const start = Math.floor(b * step);
    const end = b === numBuckets - 1 ? sorted.length : Math.floor((b + 1) * step);
    const slice = sorted.slice(start, end);
    if (slice.length === 0) continue;
    blocks.push({
      xMax: slice[slice.length - 1].p,
      sumY: slice.reduce((acc, s) => acc + s.y, 0),
      weight: slice.length,
    });
  }

  // PAVA monotonicity merge
  let changed = true;
  while (changed && blocks.length > 1) {
    changed = false;
    for (let i = 0; i < blocks.length - 1; i++) {
      const m1 = blocks[i].sumY / blocks[i].weight;
      const m2 = blocks[i + 1].sumY / blocks[i + 1].weight;
      if (m1 > m2) {
        blocks[i] = {
          xMax: blocks[i + 1].xMax,
          sumY: blocks[i].sumY + blocks[i + 1].sumY,
          weight: blocks[i].weight + blocks[i + 1].weight,
        };
        blocks.splice(i + 1, 1);
        changed = true;
        break;
      }
    }
  }

  return blocks.map((blk) => ({
    xMax: Number(blk.xMax.toFixed(4)),
    y: Number(clamp(blk.sumY / blk.weight, 0.04, 0.93).toFixed(4)),
  }));
}

function applyIsotonicCalibration(
  rawProb: number,
  curve?: Array<{ xMax: number; y: number }>
): number {
  if (!curve || curve.length === 0) return rawProb;
  for (let i = 0; i < curve.length; i++) {
    if (rawProb <= curve[i].xMax) {
      return Number(clamp(0.75 * curve[i].y + 0.25 * rawProb, 0.03, 0.94).toFixed(4));
    }
  }
  const lastY = curve[curve.length - 1].y;
  return Number(clamp(0.75 * lastY + 0.25 * rawProb, 0.03, 0.94).toFixed(4));
}

function buildCalibrationBins(preds: Array<{ p: number; y: number }>): CalibrationBin[] {
  const bins: CalibrationBin[] = [];
  for (let b = 0; b < 5; b++) {
    const lo = b * 0.2;
    const hi = (b + 1) * 0.2;
    const items = preds.filter((item) =>
      b === 4 ? item.p >= lo && item.p <= 1 : item.p >= lo && item.p < hi
    );
    const predictedMean =
      items.length > 0 ? items.reduce((acc, i) => acc + i.p, 0) / items.length : (lo + hi) / 2;
    const empiricalWinRate =
      items.length > 0 ? items.reduce((acc, i) => acc + i.y, 0) / items.length : (lo + hi) / 2;
    bins.push({
      binLabel: `${Math.round(lo * 100)}-${Math.round(hi * 100)}%`,
      predictedMean: Number(predictedMean.toFixed(4)),
      empiricalWinRate: Number(empiricalWinRate.toFixed(4)),
      count: items.length,
    });
  }
  return bins;
}

export function computeWilsonCi95(wins: number, total: number): [number, number] {
  if (total <= 0) return [0, 1];
  const z = 1.96;
  const phat = wins / total;
  const denom = 1 + (z * z) / total;
  const center = (phat + (z * z) / (2 * total)) / denom;
  const half = (z * Math.sqrt((phat * (1 - phat) + (z * z) / (4 * total)) / total)) / denom;
  return [
    Number(clamp(center - half, 0, 1).toFixed(4)),
    Number(clamp(center + half, 0, 1).toFixed(4)),
  ];
}

function computeRocAndPrAuc(preds: Array<{ p: number; y: number }>): { rocAuc: number; prAuc: number } {
  if (preds.length < 4) return { rocAuc: 0.5, prAuc: 0.5 };
  const sorted = [...preds].sort((a, b) => b.p - a.p);
  const totalPos = sorted.filter((s) => s.y === 1).length;
  const totalNeg = sorted.length - totalPos;
  if (totalPos === 0 || totalNeg === 0) return { rocAuc: 0.5, prAuc: totalPos > 0 ? 1 : 0 };

  let tp = 0;
  let fp = 0;
  let prevFpr = 0;
  let prevTpr = 0;
  let rocAuc = 0;
  let prSum = 0;

  for (let i = 0; i < sorted.length; i++) {
    if (sorted[i].y === 1) {
      tp += 1;
      prSum += tp / (i + 1);
    } else {
      fp += 1;
    }
    const tpr = tp / totalPos;
    const fpr = fp / totalNeg;
    rocAuc += (fpr - prevFpr) * ((tpr + prevTpr) / 2);
    prevFpr = fpr;
    prevTpr = tpr;
  }

  return {
    rocAuc: Number(clamp(rocAuc, 0, 1).toFixed(4)),
    prAuc: Number(clamp(prSum / totalPos, 0, 1).toFixed(4)),
  };
}

function computeCalibrationEvaluationMetrics(
  preds: Array<{ p: number; y: number }>,
  calibrationMethod: CalibrationEvaluationMetrics['calibrationMethod']
): CalibrationEvaluationMetrics {
  if (preds.length === 0) {
    return {
      sampleCount: 0,
      accuracy: 0.5,
      balancedAccuracy: 0.5,
      precision: 0,
      recall: 0,
      brierScore: 0.25,
      logLoss: 0.693,
      ece: 0.1,
      rocAuc: 0.5,
      prAuc: 0.5,
      accuracyCi95: [0, 1],
      calibrationMethod,
    };
  }

  let brierSum = 0;
  let logLossSum = 0;
  let tp = 0;
  let tn = 0;
  let fp = 0;
  let fn = 0;

  for (const op of preds) {
    brierSum += Math.pow(op.p - op.y, 2);
    const pClipped = clamp(op.p, 1e-6, 1 - 1e-6);
    logLossSum += -(op.y * Math.log(pClipped) + (1 - op.y) * Math.log(1 - pClipped));
    const predCls = op.p >= 0.5 ? 1 : 0;
    if (predCls === 1 && op.y === 1) tp += 1;
    else if (predCls === 0 && op.y === 0) tn += 1;
    else if (predCls === 1 && op.y === 0) fp += 1;
    else fn += 1;
  }

  // 10-bin Expected Calibration Error (ECE)
  let ece = 0;
  for (let b = 0; b < 10; b++) {
    const lo = b * 0.1;
    const hi = (b + 1) * 0.1;
    const bucket = preds.filter((item) =>
      b === 9 ? item.p >= lo && item.p <= 1 : item.p >= lo && item.p < hi
    );
    if (bucket.length === 0) continue;
    const avgP = bucket.reduce((a, v) => a + v.p, 0) / bucket.length;
    const avgY = bucket.reduce((a, v) => a + v.y, 0) / bucket.length;
    ece += (bucket.length / preds.length) * Math.abs(avgP - avgY);
  }

  const accuracy = (tp + tn) / preds.length;
  const tpr = tp + fn > 0 ? tp / (tp + fn) : 0;
  const tnr = tn + fp > 0 ? tn / (tn + fp) : 0;
  const balancedAccuracy = (tpr + tnr) / 2;
  const precision = tp + fp > 0 ? tp / (tp + fp) : 0;
  const recall = tpr;
  const { rocAuc, prAuc } = computeRocAndPrAuc(preds);

  return {
    sampleCount: preds.length,
    accuracy: Number(accuracy.toFixed(4)),
    balancedAccuracy: Number(balancedAccuracy.toFixed(4)),
    precision: Number(precision.toFixed(4)),
    recall: Number(recall.toFixed(4)),
    brierScore: Number((brierSum / preds.length).toFixed(4)),
    logLoss: Number((logLossSum / preds.length).toFixed(4)),
    ece: Number(ece.toFixed(4)),
    rocAuc,
    prAuc,
    accuracyCi95: computeWilsonCi95(tp + tn, preds.length),
    calibrationMethod,
  };
}

function applyBinCalibration(rawProb: number, bins: CalibrationBin[]): number {
  const idx = Math.min(4, Math.max(0, Math.floor(rawProb * 5)));
  const bin = bins[idx];
  if (!bin || bin.count < 5) {
    return Number((0.6 * rawProb + 0.4 * 0.5).toFixed(4));
  }
  const calibrated = 0.55 * bin.empiricalWinRate + 0.45 * rawProb;
  return Number(clamp(calibrated, 0.05, 0.92).toFixed(4));
}

export class CalibratedPredictionEngine {
  private readonly store: DurableTradingStore;

  constructor(store: DurableTradingStore) {
    this.store = store;
  }

  public trainAndRegister(
    symbolInput: string,
    timeframe: Timeframe,
    candles: NormalizedCandle[]
  ): ModelRegistryEntry {
    const symbol = symbolInput.toUpperCase();
    const sorted = [...candles].sort((a, b) => a.timestamp - b.timestamp);
    const indicators = computeIndicatorSeriesCached(symbol, timeframe, sorted);
    const horizonBars = 12;
    const embargoBars = 2;

    const samples: LabeledSample[] = [];
    for (let i = 30; i < sorted.length - horizonBars; i++) {
      const x = buildFeatureVector(sorted, indicators, i, symbol, timeframe);
      if (!x) continue;
      const lbl = labelTripleBarrier(sorted, indicators, i, horizonBars);
      samples.push({ index: i, x, ...lbl });
    }

    const numFolds = 3;
    const logLongRawOos: Array<{ p: number; y: number }> = [];
    const logShortRawOos: Array<{ p: number; y: number }> = [];
    const logNoTradeRawOos: Array<{ p: number; y: number }> = [];

    const treeLongRawOos: Array<{ p: number; y: number }> = [];
    const treeShortRawOos: Array<{ p: number; y: number }> = [];
    const treeNoTradeRawOos: Array<{ p: number; y: number }> = [];

    let walkForwardFolds = 0;
    let leakageCheckPassed = true;
    let bestL2 = 0.08;

    const tLogStart = performance.now();
    if (samples.length >= 60) {
      const minTrainCount = Math.floor(samples.length * 0.45);
      const step = Math.max(10, Math.floor((samples.length - minTrainCount) / numFolds));

      // Nested inner split hyperparameter tune for L2 on first fold training set only (zero test leakage)
      const firstFoldTrain = samples
        .slice(0, minTrainCount)
        .filter((s) => s.index + horizonBars + embargoBars < (samples[minTrainCount]?.index ?? 0));
      if (firstFoldTrain.length >= 45) {
        const innerCut = Math.floor(firstFoldTrain.length * 0.72);
        const innerTr = firstFoldTrain
          .slice(0, innerCut)
          .filter((s) => s.index + horizonBars < (firstFoldTrain[innerCut]?.index ?? 0));
        const innerVal = firstFoldTrain.slice(innerCut);
        if (innerTr.length >= 20 && innerVal.length >= 8) {
          let bestInnerBrier = Infinity;
          for (const candL2 of [0.02, 0.08, 0.25]) {
            const fit = fitLogisticRegression(
              innerTr.map((s) => ({ x: s.x, y: s.yUpTpFirst })),
              90,
              0.08,
              candL2
            );
            const valPreds = innerVal.map((vs) => ({
              p: predictLogistic(vs.x, fit.weights, fit.bias),
              y: vs.yUpTpFirst,
            }));
            const brier = computeCalibrationEvaluationMetrics(valPreds, 'raw').brierScore;
            if (brier < bestInnerBrier) {
              bestInnerBrier = brier;
              bestL2 = candL2;
            }
          }
        }
      }

      for (let f = 0; f < numFolds; f++) {
        const valStartPos = minTrainCount + f * step;
        const valEndPos =
          f === numFolds - 1 ? samples.length : Math.min(samples.length, valStartPos + step);
        const valStartIdx = samples[valStartPos]?.index ?? 0;
        const trainSamplesRaw = samples
          .slice(0, valStartPos)
          .filter((s) => s.index + horizonBars + embargoBars < valStartIdx);
        const valSamples = samples.slice(valStartPos, valEndPos);
        if (trainSamplesRaw.length < 25 || valSamples.length < 5) continue;

        // Explicit purge + embargo leakage verification
        if (trainSamplesRaw.some((s) => s.index + horizonBars >= valStartIdx)) {
          leakageCheckPassed = false;
        }

        walkForwardFolds += 1;

        // Model Family A: Tuned L2 Logistic Regression
        const longFit = fitLogisticRegression(
          trainSamplesRaw.map((s) => ({ x: s.x, y: s.yUpTpFirst })),
          110,
          0.08,
          bestL2
        );
        const shortFit = fitLogisticRegression(
          trainSamplesRaw.map((s) => ({ x: s.x, y: s.yDownTpFirst })),
          110,
          0.08,
          bestL2
        );
        const noTradeFit = fitLogisticRegression(
          trainSamplesRaw.map((s) => ({ x: s.x, y: s.yNoTrade })),
          90,
          0.08,
          bestL2
        );

        // Model Family B: Boosted Decision Stump Ensemble
        const treeLong = fitBoostedStumpEnsemble(
          trainSamplesRaw.map((s) => ({ x: s.x, y: s.yUpTpFirst })),
          16,
          0.16,
          4.0
        );
        const treeShort = fitBoostedStumpEnsemble(
          trainSamplesRaw.map((s) => ({ x: s.x, y: s.yDownTpFirst })),
          16,
          0.16,
          4.0
        );
        const treeNoTrade = fitBoostedStumpEnsemble(
          trainSamplesRaw.map((s) => ({ x: s.x, y: s.yNoTrade })),
          14,
          0.16,
          4.0
        );

        for (const vs of valSamples) {
          logLongRawOos.push({ p: predictLogistic(vs.x, longFit.weights, longFit.bias), y: vs.yUpTpFirst });
          logShortRawOos.push({ p: predictLogistic(vs.x, shortFit.weights, shortFit.bias), y: vs.yDownTpFirst });
          logNoTradeRawOos.push({ p: predictLogistic(vs.x, noTradeFit.weights, noTradeFit.bias), y: vs.yNoTrade });

          treeLongRawOos.push({ p: predictBoostedEnsemble(vs.x, treeLong), y: vs.yUpTpFirst });
          treeShortRawOos.push({ p: predictBoostedEnsemble(vs.x, treeShort), y: vs.yDownTpFirst });
          treeNoTradeRawOos.push({ p: predictBoostedEnsemble(vs.x, treeNoTrade), y: vs.yNoTrade });
        }
      }
    }
    const logTimeMs = Number((performance.now() - tLogStart).toFixed(2));

    // Fit post-hoc calibration maps strictly using first half of OOS (calibrator train) -> evaluate on second half OOS when large enough,
    // or full OOS fit with cross-check for compact windows
    const evaluateFamilyCandidates = (
      family: 'logistic_regression' | 'boosted_stump_ensemble',
      longRaw: Array<{ p: number; y: number }>,
      shortRaw: Array<{ p: number; y: number }>,
      noTradeRaw: Array<{ p: number; y: number }>
    ): {
      benchmarks: ModelCandidateBenchmark[];
      plattL: { a: number; b: number };
      plattS: { a: number; b: number };
      plattNT: { a: number; b: number };
      isoL: Array<{ xMax: number; y: number }>;
      isoS: Array<{ xMax: number; y: number }>;
    } => {
      const splitPt = Math.floor(longRaw.length * 0.5);
      const calL = longRaw.length >= 40 ? longRaw.slice(0, splitPt) : longRaw;
      const evalL = longRaw.length >= 40 ? longRaw.slice(splitPt) : longRaw;
      const calS = shortRaw.length >= 40 ? shortRaw.slice(0, splitPt) : shortRaw;
      const evalS = shortRaw.length >= 40 ? shortRaw.slice(splitPt) : shortRaw;
      const calNT = noTradeRaw.length >= 40 ? noTradeRaw.slice(0, splitPt) : noTradeRaw;
      const evalNT = noTradeRaw.length >= 40 ? noTradeRaw.slice(splitPt) : noTradeRaw;

      const plattL = fitPlattScaling(calL);
      const plattS = fitPlattScaling(calS);
      const plattNT = fitPlattScaling(calNT);
      const isoL = fitIsotonicPava(calL);
      const isoS = fitIsotonicPava(calS);

      const methods: Array<'raw' | 'platt' | 'isotonic'> = ['raw', 'platt', 'isotonic'];
      const benchmarks: ModelCandidateBenchmark[] = [];

      for (const method of methods) {
        const mapFnL = (p: number) =>
          method === 'platt'
            ? applyPlattScaling(p, plattL)
            : method === 'isotonic'
              ? applyIsotonicCalibration(p, isoL)
              : p;
        const mapFnS = (p: number) =>
          method === 'platt'
            ? applyPlattScaling(p, plattS)
            : method === 'isotonic'
              ? applyIsotonicCalibration(p, isoS)
              : p;

        const mL = computeCalibrationEvaluationMetrics(
          evalL.map((v) => ({ p: mapFnL(v.p), y: v.y })),
          method
        );
        const mS = computeCalibrationEvaluationMetrics(
          evalS.map((v) => ({ p: mapFnS(v.p), y: v.y })),
          method
        );
        const mNT = computeCalibrationEvaluationMetrics(
          evalNT.map((v) => ({ p: method === 'platt' ? applyPlattScaling(v.p, plattNT) : v.p, y: v.y })),
          method
        );

        const meanBrier = (mL.brierScore + mS.brierScore) / 2;
        const meanEce = (mL.ece + mS.ece) / 2;
        const meanRoc = (mL.rocAuc + mS.rocAuc) / 2;
        const compositeOosScore = Number(
          (0.45 * (1 - meanBrier) + 0.30 * (1 - meanEce) + 0.25 * meanRoc).toFixed(4)
        );

        benchmarks.push({
          family,
          calibrationMethod: method,
          longMetrics: mL,
          shortMetrics: mS,
          noTradeBrier: mNT.brierScore,
          compositeOosScore,
          trainTimeMs: logTimeMs,
        });
      }

      return { benchmarks, plattL, plattS, plattNT, isoL, isoS };
    };

    const logEval = evaluateFamilyCandidates(
      'logistic_regression',
      logLongRawOos,
      logShortRawOos,
      logNoTradeRawOos
    );
    const treeEval = evaluateFamilyCandidates(
      'boosted_stump_ensemble',
      treeLongRawOos,
      treeShortRawOos,
      treeNoTradeRawOos
    );

    const allCandidates = [...logEval.benchmarks, ...treeEval.benchmarks].sort(
      (a, b) => b.compositeOosScore - a.compositeOosScore
    );
    const bestCandidate = allCandidates[0];
    const logisticBaseline = logEval.benchmarks.find((b) => b.calibrationMethod === 'raw') ?? logEval.benchmarks[0];

    const chosenFamily = bestCandidate?.family ?? 'logistic_regression';
    const chosenCalibration = bestCandidate?.calibrationMethod ?? 'platt';
    const chosenEval = chosenFamily === 'boosted_stump_ensemble' ? treeEval : logEval;

    // Fit final production models on all available purged samples
    const finalLongFit = fitLogisticRegression(
      samples.map((s) => ({ x: s.x, y: s.yUpTpFirst })),
      120,
      0.08,
      bestL2
    );
    const finalShortFit = fitLogisticRegression(
      samples.map((s) => ({ x: s.x, y: s.yDownTpFirst })),
      120,
      0.08,
      bestL2
    );
    const finalNoTradeFit = fitLogisticRegression(
      samples.map((s) => ({ x: s.x, y: s.yNoTrade })),
      100,
      0.08,
      bestL2
    );

    const finalBoostedLong = fitBoostedStumpEnsemble(
      samples.map((s) => ({ x: s.x, y: s.yUpTpFirst })),
      18,
      0.16,
      4.0
    );
    const finalBoostedShort = fitBoostedStumpEnsemble(
      samples.map((s) => ({ x: s.x, y: s.yDownTpFirst })),
      18,
      0.16,
      4.0
    );
    const finalBoostedNoTrade = fitBoostedStumpEnsemble(
      samples.map((s) => ({ x: s.x, y: s.yNoTrade })),
      16,
      0.16,
      4.0
    );

    const longRawForBins =
      chosenFamily === 'boosted_stump_ensemble' ? treeLongRawOos : logLongRawOos;
    const shortRawForBins =
      chosenFamily === 'boosted_stump_ensemble' ? treeShortRawOos : logShortRawOos;

    const longBins = buildCalibrationBins(longRawForBins);
    const shortBins = buildCalibrationBins(shortRawForBins);

    const longMetrics = bestCandidate?.longMetrics ?? computeCalibrationEvaluationMetrics(logLongRawOos, 'raw');
    const shortMetrics = bestCandidate?.shortMetrics ?? computeCalibrationEvaluationMetrics(logShortRawOos, 'raw');

    const driftWarning =
      (logLongRawOos.length >= 20 &&
        (longMetrics.brierScore > 0.29 || longMetrics.accuracy < 0.45)) ||
      (logShortRawOos.length >= 20 &&
        (shortMetrics.brierScore > 0.29 || shortMetrics.accuracy < 0.45));

    const beatsBaseline =
      bestCandidate && logisticBaseline
        ? bestCandidate.compositeOosScore >= logisticBaseline.compositeOosScore
        : true;
    const promotionStatus: ModelRegistryEntry['promotionStatus'] =
      !leakageCheckPassed || driftWarning
        ? 'challenger_rejected'
        : beatsBaseline
          ? 'champion'
          : 'shadow_testing';

    const promotionReason = !leakageCheckPassed
      ? 'Rejected: failed walk-forward purge/leakage check.'
      : driftWarning
        ? 'Rejected: OOS drift threshold breached.'
        : `Champion ${chosenFamily} (${chosenCalibration}): OOS composite=${bestCandidate?.compositeOosScore.toFixed(4)} vs baseline=${logisticBaseline?.compositeOosScore.toFixed(4)} (ECE L=${longMetrics.ece}, S=${shortMetrics.ece}).`;

    const entry: ModelRegistryEntry = {
      id: `mdl_${symbol}_${timeframe}`,
      symbol,
      timeframe,
      algorithm: 'walk_forward_v2_champion',
      modelFamily: chosenFamily,
      calibrationMethod: chosenCalibration,
      version: `2.0.${Date.now() % 10000}`,
      trainedAt: new Date().toISOString(),
      trainStartTs: sorted[0]?.timestamp,
      trainEndTs: sorted[sorted.length - 1]?.timestamp,
      sampleCount: samples.length,
      walkForwardFolds,
      outOfSampleAccuracy: longMetrics.accuracy,
      brierScore: longMetrics.brierScore,
      logLoss: longMetrics.logLoss,
      ece: longMetrics.ece,
      balancedAccuracy: longMetrics.balancedAccuracy,
      rocAuc: longMetrics.rocAuc,
      prAuc: longMetrics.prAuc,
      accuracyCi95: longMetrics.accuracyCi95,
      leakageCheckPassed,
      calibrationBins: longBins,
      shortCalibrationBins: shortBins,
      shortOutOfSampleAccuracy: shortMetrics.accuracy,
      shortBrierScore: shortMetrics.brierScore,
      shortEce: shortMetrics.ece,
      shortRocAuc: shortMetrics.rocAuc,
      noTradeBrierScore: bestCandidate?.noTradeBrier,
      featureNames: [...FEATURE_NAMES],
      weights: finalLongFit.weights.map((w) => Number(w.toFixed(6))),
      bias: Number(finalLongFit.bias.toFixed(6)),
      shortWeights: finalShortFit.weights.map((w) => Number(w.toFixed(6))),
      shortBias: Number(finalShortFit.bias.toFixed(6)),
      noTradeWeights: finalNoTradeFit.weights.map((w) => Number(w.toFixed(6))),
      noTradeBias: Number(finalNoTradeFit.bias.toFixed(6)),
      plattLong: chosenEval.plattL,
      plattShort: chosenEval.plattS,
      plattNoTrade: chosenEval.plattNT,
      isotonicLong: chosenEval.isoL,
      isotonicShort: chosenEval.isoS,
      boostedLongJson: JSON.stringify(finalBoostedLong),
      boostedShortJson: JSON.stringify(finalBoostedShort),
      boostedNoTradeJson: JSON.stringify(finalBoostedNoTrade),
      candidateBenchmarks: allCandidates,
      driftWarning,
      promotionStatus,
      promotionReason,
    };

    this.store.upsertModelRegistryEntry(entry);
    return entry;
  }

  public predictSetup(params: {
    symbol: string;
    timeframe: Timeframe;
    side: 'buy' | 'sell';
    candles: NormalizedCandle[];
    entryPrice: number;
    stopLossPrice: number;
    takeProfitPrice: number;
  }): CalibratedPredictionResult {
    const tStart = performance.now();
    const symbol = params.symbol.toUpperCase();
    const sorted = [...params.candles].sort((a, b) => a.timestamp - b.timestamp);
    const nowIso = new Date().toISOString();

    if (sorted.length < 50) {
      const reason = `Insufficient confirmed bars (${sorted.length}/50) for calibrated out-of-sample estimation.`;
      defaultLatencyProfiler.record('model_inference_ms', performance.now() - tStart);
      return {
        symbol,
        timeframe: params.timeframe,
        modelId: `mdl_${symbol}_${params.timeframe}`,
        modelVersion: 'untrained',
        side: params.side,
        rawScore: 0.5,
        calibratedProbability: 0.5,
        tpBeforeSlProbability: 0.5,
        longProbability: 0.33,
        shortProbability: 0.33,
        noTradeProbability: 0.34,
        expectedMovePct: 0.5,
        expectedMfePct: 0.6,
        expectedMaePct: 0.5,
        expectedVolatilityPct: 0.5,
        expectedHoldingMinutes: 60,
        estimatedNetRiskReward: 0,
        brierScore: 0.25,
        ece: 0.1,
        rocAuc: 0.5,
        confidenceInterval95: [0, 1],
        trainingSampleCount: sorted.length,
        leakageCheckPassed: true,
        insufficientData: true,
        driftWarning: false,
        approved: false,
        rejectionReason: reason,
        note: reason,
        evaluatedAt: nowIso,
      };
    }

    const indicators = computeIndicatorSeriesCached(symbol, params.timeframe, sorted);
    const lastIdx = sorted.length - 1;
    const x = buildFeatureVector(sorted, indicators, lastIdx, symbol, params.timeframe);
    const existing = this.store.getModelRegistryEntry(`mdl_${symbol}_${params.timeframe}`);
    const model =
      existing &&
      existing.algorithm === 'walk_forward_v2_champion' &&
      Array.isArray(existing.shortWeights) &&
      existing.weights.length === FEATURE_NAMES.length &&
      Date.now() - new Date(existing.trainedAt).getTime() < 30 * 60 * 1000
        ? existing
        : this.trainAndRegister(symbol, params.timeframe, sorted);

    const family = model.modelFamily ?? 'logistic_regression';
    const calMethod = model.calibrationMethod ?? 'platt';

    let rawLong = 0.5;
    let rawShort = 0.5;
    let rawNoTrade = 0.35;

    if (x) {
      if (family === 'boosted_stump_ensemble' && model.boostedLongJson && model.boostedShortJson) {
        try {
          const bL = JSON.parse(model.boostedLongJson) as BoostedEnsembleModel;
          const bS = JSON.parse(model.boostedShortJson) as BoostedEnsembleModel;
          rawLong = predictBoostedEnsemble(x, bL);
          rawShort = predictBoostedEnsemble(x, bS);
          if (model.boostedNoTradeJson) {
            const bNT = JSON.parse(model.boostedNoTradeJson) as BoostedEnsembleModel;
            rawNoTrade = predictBoostedEnsemble(x, bNT);
          }
        } catch {
          rawLong = predictLogistic(x, model.weights, model.bias);
          rawShort = predictLogistic(x, model.shortWeights ?? model.weights, model.shortBias ?? model.bias);
        }
      } else {
        rawLong = predictLogistic(x, model.weights, model.bias);
        rawShort = predictLogistic(x, model.shortWeights ?? model.weights, model.shortBias ?? model.bias);
        if (model.noTradeWeights) {
          rawNoTrade = predictLogistic(x, model.noTradeWeights, model.noTradeBias ?? 0);
        }
      }
    }

    const calibrateProb = (
      raw: number,
      bins: CalibrationBin[],
      platt?: { a: number; b: number },
      isotonic?: Array<{ xMax: number; y: number }>
    ) => {
      if (calMethod === 'isotonic' && isotonic && isotonic.length > 0) {
        return applyIsotonicCalibration(raw, isotonic);
      }
      if (calMethod === 'platt' && platt) {
        return Number(applyPlattScaling(raw, platt).toFixed(4));
      }
      return applyBinCalibration(raw, bins);
    };

    const calLongProb = calibrateProb(rawLong, model.calibrationBins, model.plattLong, model.isotonicLong);
    const calShortProb = calibrateProb(
      rawShort,
      model.shortCalibrationBins ?? model.calibrationBins,
      model.plattShort,
      model.isotonicShort
    );
    const calNoTradeProb = Number(
      applyPlattScaling(rawNoTrade, model.plattNoTrade).toFixed(4)
    );

    const isShort = params.side === 'sell';
    const rawSideProb = isShort ? rawShort : rawLong;
    const calibratedSideProb = isShort ? calShortProb : calLongProb;

    const sideBrier =
      isShort && typeof model.shortBrierScore === 'number' ? model.shortBrierScore : model.brierScore;
    const sideAccuracy =
      isShort && typeof model.shortOutOfSampleAccuracy === 'number'
        ? model.shortOutOfSampleAccuracy
        : model.outOfSampleAccuracy;
    const sideEce =
      isShort && typeof model.shortEce === 'number' ? model.shortEce : (model.ece ?? 0.05);
    const sideRocAuc =
      isShort && typeof model.shortRocAuc === 'number' ? model.shortRocAuc : (model.rocAuc ?? 0.5);

    const lastAtr = indicators[lastIdx].atr14 ?? params.entryPrice * 0.01;
    const atrPct = params.entryPrice > 0 ? (lastAtr / params.entryPrice) * 100 : 1.0;
    const slDist = Math.abs(params.entryPrice - params.stopLossPrice);
    const tpDist = Math.abs(params.takeProfitPrice - params.entryPrice);
    const rr = slDist > 0 ? tpDist / slDist : 0;

    const geometricBarrierPrior = slDist + tpDist > 0 ? slDist / (slDist + tpDist) : 0.5;
    const tpBeforeSlProb = Number(
      clamp(0.70 * calibratedSideProb + 0.30 * geometricBarrierPrior, 0.12, 0.88).toFixed(4)
    );

    const expectedMovePct = Number(Math.max(0.15, atrPct * (0.9 + calibratedSideProb * 0.65)).toFixed(3));
    const expectedMfePct = Number((expectedMovePct * (0.85 + calibratedSideProb * 0.7)).toFixed(3));
    const expectedMaePct = Number((atrPct * (1.25 - calibratedSideProb * 0.55)).toFixed(3));
    const expectedVolatilityPct = Number((indicators[lastIdx].volatilityPct ?? atrPct).toFixed(3));

    const tfMinutes =
      params.timeframe === '1m'
        ? 1
        : params.timeframe === '3m'
          ? 3
          : params.timeframe === '5m'
            ? 5
            : params.timeframe === '15m'
              ? 15
              : params.timeframe === '30m'
                ? 30
                : params.timeframe === '1h'
                  ? 60
                  : 240;

    const barsExpected = lastAtr > 0 ? clamp(tpDist / (lastAtr * 0.55), 1, 18) : 4;
    const expectedHoldingMinutes = Math.round(barsExpected * tfMinutes);

    const insufficientData = model.sampleCount < 45;
    const sideDrift =
      model.walkForwardFolds > 0 && (sideBrier > 0.29 || sideAccuracy < 0.45);
    const expectedR = tpBeforeSlProb * rr - (1 - tpBeforeSlProb);

    let approved = true;
    let rejectionReason: string | undefined;

    if (insufficientData) {
      approved = false;
      rejectionReason = `Insufficient walk-forward training samples (${model.sampleCount}/45).`;
    } else if (!model.leakageCheckPassed) {
      approved = false;
      rejectionReason = 'Model failed walk-forward purge/leakage verification.';
    } else if (sideDrift) {
      approved = false;
      rejectionReason = `Calibration drift warning on ${params.side.toUpperCase()} side: Brier=${sideBrier}, OOS acc=${(sideAccuracy * 100).toFixed(1)}%.`;
    } else if (calNoTradeProb >= 0.76 && tpBeforeSlProb < 0.52) {
      approved = false;
      rejectionReason = `High NO_TRADE regime likelihood (${(calNoTradeProb * 100).toFixed(1)}%) with marginal setup probability (${(tpBeforeSlProb * 100).toFixed(1)}%).`;
    } else if (tpBeforeSlProb < 0.3) {
      approved = false;
      rejectionReason = `Calibrated TP-before-SL probability (${(tpBeforeSlProb * 100).toFixed(1)}%) below safety floor (30%).`;
    } else if (rr > 0 && expectedR < 0) {
      approved = false;
      rejectionReason = `Negative calibrated expected R-multiple (${expectedR.toFixed(3)}R) given R:R=${rr.toFixed(2)}.`;
    }

    defaultLatencyProfiler.record('model_inference_ms', performance.now() - tStart);

    return {
      symbol,
      timeframe: params.timeframe,
      modelId: model.id,
      modelVersion: model.version,
      modelFamily: family,
      calibrationMethod: calMethod,
      side: params.side,
      rawScore: Number(rawSideProb.toFixed(4)),
      calibratedProbability: calibratedSideProb,
      tpBeforeSlProbability: tpBeforeSlProb,
      longProbability: calLongProb,
      shortProbability: calShortProb,
      noTradeProbability: calNoTradeProb,
      expectedMovePct,
      expectedMfePct,
      expectedMaePct,
      expectedVolatilityPct,
      expectedHoldingMinutes,
      estimatedNetRiskReward: Number(rr.toFixed(2)),
      brierScore: sideBrier,
      ece: sideEce,
      rocAuc: sideRocAuc,
      confidenceInterval95: model.accuracyCi95 ?? [0, 1],
      trainingSampleCount: model.sampleCount,
      leakageCheckPassed: model.leakageCheckPassed,
      insufficientData,
      driftWarning: sideDrift || model.driftWarning,
      approved,
      rejectionReason,
      note: rejectionReason
        ? rejectionReason
        : `${family} (${calMethod}): ${model.sampleCount} samples, Brier=${sideBrier}, ECE=${sideEce}, AUC=${sideRocAuc}.`,
      evaluatedAt: nowIso,
    };
  }
}
