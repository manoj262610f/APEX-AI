import type {
  CalibratedPredictionResult,
  DetailedMarketRegime,
  MicrostructureAnalysis,
  OpportunityScoreReport,
  PriceActionAnalysis,
  ProductSpec,
} from '../../shared/types/trading.ts';

export interface OpportunityScoringInput {
  symbol: string;
  rawDirection: 'BUY' | 'SELL' | 'HOLD';
  signalStrength: number;
  regime: DetailedMarketRegime;
  regimeConfidence: number;
  price: number | null;
  stopLoss: number | null;
  takeProfit: number | null;
  priceAction: PriceActionAnalysis;
  microstructure: MicrostructureAnalysis;
  prediction: CalibratedPredictionResult | null;
  product: ProductSpec | null;
  fxRateUsdToInr: number;
  targetNetProfitInr: number;
  htfBias: 'bullish' | 'bearish' | 'neutral';
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

const REGIME_SUITABILITY: Record<DetailedMarketRegime, number> = {
  strong_bullish_trend: 0.92,
  strong_bearish_trend: 0.92,
  trending_up: 0.85,
  trending_down: 0.85,
  breakout: 0.82,
  weak_bullish_trend: 0.68,
  weak_bearish_trend: 0.68,
  reversal: 0.65,
  sideways: 0.56,
  uncertain: 0.35,
  failed_breakout: 0.2,
  high_volatility: 0.1,
  low_liquidity: 0.05,
  abnormal_spread: 0.05,
};

export function scoreTradingOpportunity(input: OpportunityScoringInput): OpportunityScoreReport {
  const nowMs = Date.now();
  const signalGeneratedAt = new Date(nowMs).toISOString();
  const signalTtlMs = input.regime === 'breakout' ? 45_000 : 90_000;
  const signalExpiresAt = new Date(nowMs + signalTtlMs).toISOString();

  const regimeSuitability = REGIME_SUITABILITY[input.regime] ?? 0.5;
  const calLong = input.prediction?.longProbability ?? 0.5;
  const calShort = input.prediction?.shortProbability ?? 0.5;
  const noTradeProb = input.prediction?.noTradeProbability ?? 0.35;

  const spreadPct = input.microstructure.spreadPct ?? 0.04;
  const liqUsd = input.microstructure.liquidityUsd;
  const liquidityScore = clamp(
    (liqUsd === null ? 0.65 : Math.min(1, liqUsd / 10_000)) *
      (input.microstructure.suddenLiquidityWithdrawal ? 0.25 : 1) *
      (input.microstructure.abnormalSpread ? 0.2 : 1),
    0,
    1
  );

  // Order-type recommendation: prefer limit_order when spread > taker-maker delta in calm/pullback conditions,
  // prefer market_order on breakouts or ultra-tight spreads (< 2.5 bps)
  const takerRate = input.product?.takerFeeRate ?? 0.0005;
  const makerRate = input.product?.makerFeeRate ?? 0.0002;
  const feeAdvantagePct = Math.max(0, (takerRate - makerRate) * 100);
  const preferLimit =
    input.regime !== 'breakout' &&
    spreadPct > Math.max(0.025, feeAdvantagePct * 0.8) &&
    liquidityScore >= 0.5;
  const recommendedOrderType: 'market_order' | 'limit_order' = preferLimit
    ? 'limit_order'
    : 'market_order';

  const price = input.price ?? 0;
  const recommendedEntryPrice =
    price > 0
      ? recommendedOrderType === 'limit_order'
        ? input.rawDirection === 'BUY'
          ? Number((price * (1 - Math.min(0.0006, (spreadPct / 100) * 0.35))).toFixed(6))
          : input.rawDirection === 'SELL'
            ? Number((price * (1 + Math.min(0.0006, (spreadPct / 100) * 0.35))).toFixed(6))
            : price
        : price
      : null;

  const expectedMfePct = input.prediction?.expectedMfePct ?? 0.9;
  const expectedMaePct = input.prediction?.expectedMaePct ?? 0.7;

  if (
    input.microstructure.abnormalSpread ||
    input.microstructure.suddenLiquidityWithdrawal ||
    input.regime === 'low_liquidity' ||
    input.regime === 'high_volatility' ||
    input.regime === 'abnormal_spread'
  ) {
    return {
      symbol: input.symbol,
      decision: 'NO_TRADE',
      rawDirection: input.rawDirection,
      opportunityScore: 0,
      expectedNetRewardUsd: 0,
      expectedNetRewardInr: 0,
      expectedGrossMoveUsd: 0,
      estimatedCostDragUsd: 0,
      expectedMfePct,
      expectedMaePct,
      calibratedLongProb: calLong,
      calibratedShortProb: calShort,
      noTradeProb: Math.max(noTradeProb, 0.85),
      regimeSuitability,
      liquidityScore,
      recommendedOrderType,
      recommendedEntryPrice,
      signalGeneratedAt,
      signalTtlMs,
      signalExpiresAt,
      reason: input.microstructure.suddenLiquidityWithdrawal
        ? `NO_TRADE: sudden orderbook liquidity withdrawal (${input.microstructure.liquidityChangePct ?? 0}%).`
        : `NO_TRADE: unsafe regime (${input.regime.replace(/_/g, ' ')}) for execution.`,
    };
  }

  if (input.rawDirection === 'HOLD' || !input.price || !input.stopLoss || !input.takeProfit) {
    return {
      symbol: input.symbol,
      decision: input.regime === 'failed_breakout' || input.regime === 'uncertain' ? 'WAIT' : 'WAIT',
      rawDirection: 'HOLD',
      opportunityScore: Math.round(regimeSuitability * liquidityScore * 35),
      expectedNetRewardUsd: 0,
      expectedNetRewardInr: 0,
      expectedGrossMoveUsd: 0,
      estimatedCostDragUsd: 0,
      expectedMfePct,
      expectedMaePct,
      calibratedLongProb: calLong,
      calibratedShortProb: calShort,
      noTradeProb,
      regimeSuitability,
      liquidityScore,
      recommendedOrderType,
      recommendedEntryPrice,
      signalGeneratedAt,
      signalTtlMs,
      signalExpiresAt,
      reason: `WAIT: no confirmed directional edge (${input.regime.replace(/_/g, ' ')}, NO_TRADE prob ${(noTradeProb * 100).toFixed(0)}%).`,
    };
  }

  const slDist = Math.abs(input.price - input.stopLoss);
  const tpDist = Math.abs(input.takeProfit - input.price);
  const rr = slDist > 0 ? tpDist / slDist : 0;

  // Estimate expected net reward on $1000 baseline notional or 1 contract normalized
  const refNotional = Math.max(100, (input.targetNetProfitInr / Math.max(1, input.fxRateUsdToInr)) * 45);
  const winProb = input.prediction
    ? input.prediction.tpBeforeSlProbability
    : clamp(0.45 + (input.signalStrength - 50) / 250, 0.35, 0.72);
  const tpPct = input.price > 0 ? tpDist / input.price : 0.008;
  const slPct = input.price > 0 ? slDist / input.price : 0.005;

  const grossMovePct = winProb * tpPct - (1 - winProb) * slPct;
  const slipBps = input.microstructure.estimatedSlippage1kBps ?? 3;
  const entryRate = recommendedOrderType === 'limit_order' ? makerRate : takerRate;
  const roundTripCostPct = entryRate + takerRate + (recommendedOrderType === 'market_order' ? spreadPct / 100 : 0) + (slipBps * 2) / 10000;

  const expectedGrossMoveUsd = Number((refNotional * grossMovePct).toFixed(4));
  const estimatedCostDragUsd = Number((refNotional * roundTripCostPct).toFixed(4));
  const expectedNetRewardUsd = Number((expectedGrossMoveUsd - estimatedCostDragUsd).toFixed(4));
  const expectedNetRewardInr = Number((expectedNetRewardUsd * input.fxRateUsdToInr).toFixed(2));

  // Structure & microstructure alignment score
  let paAlign = 0.5;
  if (
    (input.rawDirection === 'BUY' && input.priceAction.structureBias === 'bullish') ||
    (input.rawDirection === 'SELL' && input.priceAction.structureBias === 'bearish')
  ) {
    paAlign += 0.25;
  }
  if (
    (input.rawDirection === 'BUY' && input.priceAction.pullbackState === 'bullish_pullback') ||
    (input.rawDirection === 'SELL' && input.priceAction.pullbackState === 'bearish_pullback')
  ) {
    paAlign += 0.15;
  }
  if (input.priceAction.exhaustionWarning) {
    paAlign -= 0.25;
  }

  let aggressionBonus = 0;
  const aggr = input.microstructure.tradeAggressionImbalance;
  if (aggr !== null) {
    if ((input.rawDirection === 'BUY' && aggr > 0.15) || (input.rawDirection === 'SELL' && aggr < -0.15)) {
      aggressionBonus = 8;
    } else if ((input.rawDirection === 'BUY' && aggr < -0.35) || (input.rawDirection === 'SELL' && aggr > 0.35)) {
      aggressionBonus = -10;
    }
  }

  const rawScore =
    input.signalStrength * 0.38 +
    winProb * 100 * 0.32 +
    regimeSuitability * 100 * 0.15 +
    clamp(paAlign, 0, 1) * 100 * 0.15 +
    aggressionBonus;

  const opportunityScore = Math.round(clamp(rawScore, 0, 100));

  // Conservative gate: do not convert weak/negative-EV setups into trades
  if (input.regime === 'uncertain' && opportunityScore < 68) {
    return {
      symbol: input.symbol,
      decision: 'WAIT',
      rawDirection: input.rawDirection,
      opportunityScore,
      expectedNetRewardUsd,
      expectedNetRewardInr,
      expectedGrossMoveUsd,
      estimatedCostDragUsd,
      expectedMfePct,
      expectedMaePct,
      calibratedLongProb: calLong,
      calibratedShortProb: calShort,
      noTradeProb,
      regimeSuitability,
      liquidityScore,
      recommendedOrderType,
      recommendedEntryPrice,
      signalGeneratedAt,
      signalTtlMs,
      signalExpiresAt,
      reason: `WAIT: uncertain market regime requires higher confluence score (${opportunityScore}/68).`,
    };
  }

  if (noTradeProb >= 0.75 && winProb < 0.5) {
    return {
      symbol: input.symbol,
      decision: 'NO_TRADE',
      rawDirection: input.rawDirection,
      opportunityScore,
      expectedNetRewardUsd,
      expectedNetRewardInr,
      expectedGrossMoveUsd,
      estimatedCostDragUsd,
      expectedMfePct,
      expectedMaePct,
      calibratedLongProb: calLong,
      calibratedShortProb: calShort,
      noTradeProb,
      regimeSuitability,
      liquidityScore,
      recommendedOrderType,
      recommendedEntryPrice,
      signalGeneratedAt,
      signalTtlMs,
      signalExpiresAt,
      reason: `NO_TRADE: elevated non-directional/chop probability (${(noTradeProb * 100).toFixed(0)}%).`,
    };
  }

  if (expectedNetRewardUsd <= 0 || rr < 1.0) {
    return {
      symbol: input.symbol,
      decision: 'WAIT',
      rawDirection: input.rawDirection,
      opportunityScore,
      expectedNetRewardUsd,
      expectedNetRewardInr,
      expectedGrossMoveUsd,
      estimatedCostDragUsd,
      expectedMfePct,
      expectedMaePct,
      calibratedLongProb: calLong,
      calibratedShortProb: calShort,
      noTradeProb,
      regimeSuitability,
      liquidityScore,
      recommendedOrderType,
      recommendedEntryPrice,
      signalGeneratedAt,
      signalTtlMs,
      signalExpiresAt,
      reason: `WAIT: cost-adjusted expected net value ($${expectedNetRewardUsd.toFixed(3)}) <= 0 after fees & slippage drag ($${estimatedCostDragUsd.toFixed(3)}).`,
    };
  }

  const finalDir = input.rawDirection === 'BUY' ? 'LONG' : 'SHORT';
  return {
    symbol: input.symbol,
    decision: finalDir,
    rawDirection: input.rawDirection,
    opportunityScore,
    expectedNetRewardUsd,
    expectedNetRewardInr,
    expectedGrossMoveUsd,
    estimatedCostDragUsd,
    expectedMfePct,
    expectedMaePct,
    calibratedLongProb: calLong,
    calibratedShortProb: calShort,
    noTradeProb,
    regimeSuitability,
    liquidityScore,
    recommendedOrderType,
    recommendedEntryPrice,
    signalGeneratedAt,
    signalTtlMs,
    signalExpiresAt,
    reason: `${finalDir} edge confirmed (Score=${opportunityScore}/100, Net EV=$${expectedNetRewardUsd.toFixed(3)}, Order=${recommendedOrderType}).`,
  };
}
