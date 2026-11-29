import type {
  FxRateQuote,
  NormalizedOrderBookDepth,
  NormalizedOrderBookL1,
  ProductSpec,
  ProfitTargetPlan,
  RiskConfig,
} from '../../shared/types/trading.ts';

export function roundFixed(value: number, decimals = 6): number {
  if (!Number.isFinite(value)) return 0;
  const factor = Math.pow(10, decimals);
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

export function roundToTick(price: number, tickSize: number, mode: 'nearest' | 'up' | 'down' = 'nearest'): number {
  if (!Number.isFinite(price) || price <= 0) return 0;
  const tick = tickSize > 0 ? tickSize : 0.01;
  const units = price / tick;
  const roundedUnits =
    mode === 'up' ? Math.ceil(units - 1e-9) : mode === 'down' ? Math.floor(units + 1e-9) : Math.round(units);
  const precision = Math.min(8, Math.max(2, Math.ceil(-Math.log10(tick)) + 1));
  return roundFixed(Math.max(tick, roundedUnits * tick), precision);
}

export interface CalculateProfitTargetParams {
  symbol: string;
  side: 'buy' | 'sell';
  targetNetProfitInr: number;
  fxQuote: FxRateQuote;
  product: ProductSpec;
  entryPrice: number;
  stopLossPrice: number;
  accountEquityUsd: number;
  availableBalanceUsd: number;
  currentExposureUsd: number;
  leverage: number;
  riskConfig: RiskConfig;
  orderType?: 'market_order' | 'limit_order';
  orderBook?: NormalizedOrderBookL1 | null;
  orderBookDepth?: NormalizedOrderBookDepth | null;
  atr14?: number | null;
  expectedHoldingHours?: number;
  slippageBps?: number;
  fundingRatePer8h?: number;
  exchangeMaxSize?: number;
}

export function computeContractGrossPnlUsd(params: {
  contractType: string;
  settlingAsset: string;
  underlyingAsset: string;
  contractValue: number;
  side: 'buy' | 'sell';
  quantity: number;
  entryPrice: number;
  exitPrice: number;
}): number {
  const { contractType, settlingAsset, underlyingAsset, contractValue, side, quantity, entryPrice, exitPrice } =
    params;
  if (quantity <= 0 || entryPrice <= 0 || exitPrice <= 0 || contractValue <= 0) return 0;

  const isInverse =
    contractType.toLowerCase().includes('inverse') ||
    (settlingAsset.toUpperCase() === underlyingAsset.toUpperCase() && settlingAsset.toUpperCase() !== 'USD');

  if (isInverse) {
    // Inverse USD-quoted contract settled in underlying coin, converted to USD at exit
    const coinPnl =
      side === 'buy'
        ? quantity * contractValue * (1 / entryPrice - 1 / exitPrice)
        : quantity * contractValue * (1 / exitPrice - 1 / entryPrice);
    return coinPnl * exitPrice;
  }

  // Linear perpetual/futures (Delta India standard USD-settled contracts)
  const priceDelta = side === 'buy' ? exitPrice - entryPrice : entryPrice - exitPrice;
  return quantity * contractValue * priceDelta;
}

export function computeRoundTripCostBreakdownUsd(params: {
  quantity: number;
  entryPrice: number;
  exitPrice: number;
  contractValue: number;
  makerFeeRate: number;
  takerFeeRate: number;
  orderType: 'market_order' | 'limit_order';
  spread: number;
  slippageBps: number;
  fundingRatePer8h: number;
  expectedHoldingHours: number;
}): {
  entryFeeUsd: number;
  exitFeeUsd: number;
  totalFeesUsd: number;
  slippageUsd: number;
  spreadCostUsd: number;
  fundingUsd: number;
  totalCostsUsd: number;
} {
  const {
    quantity,
    entryPrice,
    exitPrice,
    contractValue,
    makerFeeRate,
    takerFeeRate,
    orderType,
    spread,
    slippageBps,
    fundingRatePer8h,
    expectedHoldingHours,
  } = params;

  const entryNotional = quantity * contractValue * entryPrice;
  const exitNotional = quantity * contractValue * exitPrice;
  const entryRate = orderType === 'limit_order' ? makerFeeRate : takerFeeRate;
  // Conservative assumption: protective exit or TP fill may pay taker fee if market triggered
  const exitRate = takerFeeRate;

  const entryFeeUsd = entryNotional * entryRate;
  const exitFeeUsd = exitNotional * exitRate;
  const totalFeesUsd = entryFeeUsd + exitFeeUsd;

  const slipRate = Math.max(0, slippageBps) / 10000;
  const slippageUsd = entryNotional * slipRate + exitNotional * slipRate;
  const spreadCostUsd = orderType === 'market_order' ? Math.max(0, spread) * quantity * contractValue : 0;
  const fundingIntervals = Math.max(0, expectedHoldingHours) / 8;
  const fundingUsd = entryNotional * Math.abs(fundingRatePer8h) * fundingIntervals;

  return {
    entryFeeUsd: roundFixed(entryFeeUsd, 6),
    exitFeeUsd: roundFixed(exitFeeUsd, 6),
    totalFeesUsd: roundFixed(totalFeesUsd, 6),
    slippageUsd: roundFixed(slippageUsd, 6),
    spreadCostUsd: roundFixed(spreadCostUsd, 6),
    fundingUsd: roundFixed(fundingUsd, 6),
    totalCostsUsd: roundFixed(totalFeesUsd + slippageUsd + spreadCostUsd + fundingUsd, 6),
  };
}

export function calculateProfitTargetPlan(params: CalculateProfitTargetParams): ProfitTargetPlan {
  const nowIso = new Date().toISOString();
  const warnings: string[] = [];
  const symbol = params.symbol.toUpperCase();
  const orderType = params.orderType ?? 'market_order';
  const slippageBps = params.slippageBps ?? 3;
  const expectedHoldingHours = params.expectedHoldingHours ?? 2;
  const fundingRatePer8h = params.fundingRatePer8h ?? 0.0001;
  const contractValue = params.product.contractValue > 0 ? params.product.contractValue : 0.001;
  const tickSize = params.product.tickSize > 0 ? params.product.tickSize : 0.5;
  const spread = params.orderBook?.spread ?? Math.max(tickSize, params.entryPrice * 0.0002);

  const buildInfeasible = (reason: string, extraWarnings: string[] = []): ProfitTargetPlan => ({
    symbol,
    side: params.side,
    feasible: false,
    reason,
    targetNetProfitInr: roundFixed(params.targetNetProfitInr, 2),
    targetNetProfitUsd:
      params.fxQuote.rate > 0 ? roundFixed(params.targetNetProfitInr / params.fxQuote.rate, 4) : 0,
    fxRateUsdToInr: params.fxQuote.rate,
    fxSource: params.fxQuote.source,
    fxVerified: params.fxQuote.verified,
    contractType: params.product.contractType,
    contractValue,
    tickSize,
    entryPrice: params.entryPrice,
    takeProfitPrice: params.entryPrice,
    stopLossPrice: params.stopLossPrice,
    requiredPriceMoveUsd: 0,
    requiredPriceMovePct: 0,
    quantity: 0,
    quantityUnitLabel: 'contracts',
    cappedBy: 'infeasible',
    notionalUsd: 0,
    requiredMarginUsd: 0,
    leverage: params.leverage,
    estimatedGrossProfitUsd: 0,
    estimatedFeesUsd: 0,
    estimatedSlippageUsd: 0,
    estimatedFundingUsd: 0,
    estimatedSpreadCostUsd: 0,
    estimatedNetProfitUsd: 0,
    estimatedNetProfitInr: 0,
    maxLossAtStopUsd: 0,
    maxLossAtStopInr: 0,
    riskRewardRatio: 0,
    warnings: Array.from(new Set([...warnings, ...extraWarnings])),
    calculatedAt: nowIso,
  });

  if (!params.fxQuote.verified || params.fxQuote.rate <= 0 || params.fxQuote.isStale) {
    return buildInfeasible(
      'Target currently unavailable under safe trading conditions: verified USD/INR FX rate is missing or stale.',
      params.fxQuote.warning ? [params.fxQuote.warning] : []
    );
  }

  if (params.fxQuote.warning) warnings.push(params.fxQuote.warning);

  if (!Number.isFinite(params.targetNetProfitInr) || params.targetNetProfitInr <= 0) {
    return buildInfeasible('Target net profit in INR must be greater than zero.');
  }

  if (params.entryPrice <= 0 || params.stopLossPrice <= 0) {
    return buildInfeasible('Entry price and stop-loss price must be strictly positive.');
  }

  const slDist = Math.abs(params.entryPrice - params.stopLossPrice);
  const validSlSide =
    params.side === 'buy'
      ? params.stopLossPrice < params.entryPrice
      : params.stopLossPrice > params.entryPrice;
  if (!validSlSide || slDist <= 0) {
    return buildInfeasible('Stop-loss placement is invalid for the selected trade direction.');
  }

  if (params.accountEquityUsd <= 0 || params.availableBalanceUsd <= 0) {
    return buildInfeasible('Account balance is unavailable or zero.');
  }

  if (params.product.contractType.toLowerCase().includes('quanto')) {
    warnings.push('Quanto contract settlement sensitivity applies.');
  }

  const targetNetProfitUsd = params.targetNetProfitInr / params.fxQuote.rate;

  // Compute the 4 independent quantity caps (whole contracts on Delta Exchange India)
  const riskBudgetUsd = params.accountEquityUsd * (params.riskConfig.perTradeRiskPct / 100);
  const perContractRiskUsd = slDist * contractValue;
  const riskBudgetQty = Math.floor(perContractRiskUsd > 0 ? riskBudgetUsd / perContractRiskUsd : 0);

  const remainingExposureUsd = Math.max(
    0,
    params.accountEquityUsd * (params.riskConfig.maxAccountExposurePct / 100) - params.currentExposureUsd
  );
  const maxByNotionalUsd = Math.min(
    params.riskConfig.maxPositionSizeUsd,
    remainingExposureUsd,
    params.availableBalanceUsd * params.leverage * 0.95
  );
  const exposureLimitQty = Math.floor(maxByNotionalUsd / (params.entryPrice * contractValue));

  const depthLiquidityUsd = params.orderBookDepth
    ? params.orderBookDepth.bidLiquidityUsd + params.orderBookDepth.askLiquidityUsd
    : Number.POSITIVE_INFINITY;
  // Cap single order to 20% of visible orderbook depth so slippage stays bounded
  const liquidityMaxQty = Number.isFinite(depthLiquidityUsd)
    ? Math.max(1, Math.floor((depthLiquidityUsd * 0.2) / (params.entryPrice * contractValue)))
    : Number.MAX_SAFE_INTEGER;
  const exchangeMaxQty = Math.min(params.exchangeMaxSize ?? 10000, liquidityMaxQty);

  const maxSafeContracts = Math.min(riskBudgetQty, exposureLimitQty, exchangeMaxQty);

  if (maxSafeContracts < 1) {
    return buildInfeasible(
      'Target currently unavailable under safe trading conditions: minimum 1 contract exceeds per-trade risk budget, exposure cap, or available margin.',
      [
        `Risk budget cap=${riskBudgetQty} contracts, Exposure/margin cap=${exposureLimitQty} contracts, Exchange/liquidity cap=${exchangeMaxQty} contracts`,
      ]
    );
  }

  // Optimal stop/target distance bounds:
  // Avoid targets so tight that spread/fees overwhelm move (< 0.5x single-contract round-trip cost),
  // and avoid unrealistic targets requiring > 4.5 * ATR or > 8% price move.
  const singleContractCost = computeRoundTripCostBreakdownUsd({
    quantity: 1,
    entryPrice: params.entryPrice,
    exitPrice: params.entryPrice,
    contractValue,
    makerFeeRate: params.product.makerFeeRate,
    takerFeeRate: params.product.takerFeeRate,
    orderType,
    spread,
    slippageBps,
    fundingRatePer8h,
    expectedHoldingHours,
  });

  if (targetNetProfitUsd < singleContractCost.totalCostsUsd * 0.5) {
    return buildInfeasible(
      `Target currently unavailable under safe trading conditions: ₹${params.targetNetProfitInr.toFixed(2)} ($${targetNetProfitUsd.toFixed(3)}) is below minimum fee & spread efficiency threshold relative to 1-contract round-trip cost ($${singleContractCost.totalCostsUsd.toFixed(3)}).`
    );
  }

  const atr = params.atr14 && params.atr14 > 0 ? params.atr14 : params.entryPrice * 0.01;
  const minMoveUsd = Math.max(tickSize * 2, spread * 2.5, params.entryPrice * 0.0012);
  const maxMoveUsd = Math.min(params.entryPrice * 0.08, Math.max(atr * 4.5, slDist * 5));

  let selectedPlan: {
    qty: number;
    cappedBy: ProfitTargetPlan['cappedBy'];
    tpPrice: number;
    moveUsd: number;
    costs: ReturnType<typeof computeRoundTripCostBreakdownUsd>;
    grossUsd: number;
    netUsd: number;
    rr: number;
  } | null = null;

  const preferredIdealMove = Math.max(minMoveUsd, slDist * Math.max(params.riskConfig.minRiskRewardRatio, 1.5));

  for (let q = 1; q <= maxSafeContracts; q++) {
    const baseCosts = computeRoundTripCostBreakdownUsd({
      quantity: q,
      entryPrice: params.entryPrice,
      exitPrice: params.entryPrice,
      contractValue,
      makerFeeRate: params.product.makerFeeRate,
      takerFeeRate: params.product.takerFeeRate,
      orderType,
      spread,
      slippageBps,
      fundingRatePer8h,
      expectedHoldingHours,
    });

    const requiredGrossUsd = targetNetProfitUsd + baseCosts.totalCostsUsd;
    const rawDeltaPrice = requiredGrossUsd / (q * contractValue);
    const compliantDeltaPrice = Math.max(
      rawDeltaPrice,
      minMoveUsd,
      slDist * params.riskConfig.minRiskRewardRatio
    );
    const rawTp =
      params.side === 'buy'
        ? params.entryPrice + compliantDeltaPrice
        : params.entryPrice - compliantDeltaPrice;
    const tpPrice = roundToTick(rawTp, tickSize, params.side === 'buy' ? 'up' : 'down');
    const actualDeltaPrice = Math.abs(tpPrice - params.entryPrice);

    // Re-evaluate costs using exact TP exitPrice
    const exactCosts = computeRoundTripCostBreakdownUsd({
      quantity: q,
      entryPrice: params.entryPrice,
      exitPrice: tpPrice,
      contractValue,
      makerFeeRate: params.product.makerFeeRate,
      takerFeeRate: params.product.takerFeeRate,
      orderType,
      spread,
      slippageBps,
      fundingRatePer8h,
      expectedHoldingHours,
    });

    const grossUsd = computeContractGrossPnlUsd({
      contractType: params.product.contractType,
      settlingAsset: params.product.settlingAsset,
      underlyingAsset: params.product.underlyingAsset,
      contractValue,
      side: params.side,
      quantity: q,
      entryPrice: params.entryPrice,
      exitPrice: tpPrice,
    });

    const netUsd = grossUsd - exactCosts.totalCostsUsd;
    const rr = slDist > 0 ? actualDeltaPrice / slDist : 0;

    if (
      netUsd >= targetNetProfitUsd * 0.995 &&
      actualDeltaPrice >= minMoveUsd &&
      actualDeltaPrice <= maxMoveUsd &&
      rr >= params.riskConfig.minRiskRewardRatio
    ) {
      let cappedBy: ProfitTargetPlan['cappedBy'] = 'target_requirement';
      if (q === riskBudgetQty && riskBudgetQty <= exposureLimitQty && riskBudgetQty <= exchangeMaxQty) {
        cappedBy = 'risk_budget';
      } else if (q === exposureLimitQty && exposureLimitQty <= exchangeMaxQty) {
        cappedBy = 'exposure_limit';
      } else if (q === exchangeMaxQty) {
        cappedBy = 'exchange_liquidity';
      }

      const candidate = {
        qty: q,
        cappedBy,
        tpPrice,
        moveUsd: actualDeltaPrice,
        costs: exactCosts,
        grossUsd,
        netUsd,
        rr,
      };

      selectedPlan = candidate;
      if (actualDeltaPrice <= preferredIdealMove * 1.4 || q === maxSafeContracts) {
        break;
      }
    }
  }

  if (!selectedPlan) {
    // Diagnose why no safe contract quantity satisfied minMoveUsd, maxMoveUsd, and minRiskRewardRatio
    const sampleCosts = computeRoundTripCostBreakdownUsd({
      quantity: maxSafeContracts,
      entryPrice: params.entryPrice,
      exitPrice: params.entryPrice,
      contractValue,
      makerFeeRate: params.product.makerFeeRate,
      takerFeeRate: params.product.takerFeeRate,
      orderType,
      spread,
      slippageBps,
      fundingRatePer8h,
      expectedHoldingHours,
    });
    const maxPossibleGrossUsd = computeContractGrossPnlUsd({
      contractType: params.product.contractType,
      settlingAsset: params.product.settlingAsset,
      underlyingAsset: params.product.underlyingAsset,
      contractValue,
      side: params.side,
      quantity: maxSafeContracts,
      entryPrice: params.entryPrice,
      exitPrice: params.side === 'buy' ? params.entryPrice + maxMoveUsd : Math.max(tickSize, params.entryPrice - maxMoveUsd),
    });
    const maxPossibleNetUsd = maxPossibleGrossUsd - sampleCosts.totalCostsUsd;

    if (targetNetProfitUsd > maxPossibleNetUsd) {
      return buildInfeasible(
        `Target currently unavailable under safe trading conditions: ₹${params.targetNetProfitInr.toFixed(2)} ($${targetNetProfitUsd.toFixed(2)}) requires a larger move/size than safe ${maxSafeContracts}-contract risk limits allow (max safe net ~$${Math.max(0, maxPossibleNetUsd).toFixed(2)}).`
      );
    }

    return buildInfeasible(
      `Target currently unavailable under safe trading conditions: ₹${params.targetNetProfitInr.toFixed(2)} ($${targetNetProfitUsd.toFixed(2)}) cannot satisfy minimum tick distance, fee friction, and R:R >= ${params.riskConfig.minRiskRewardRatio} within safe stop-loss bounds.`
    );
  }

  const notionalUsd = roundFixed(selectedPlan.qty * contractValue * params.entryPrice, 2);
  const requiredMarginUsd = roundFixed(notionalUsd / params.leverage, 2);
  const maxLossAtStopUsd = roundFixed(
    selectedPlan.qty * contractValue * slDist + selectedPlan.costs.totalCostsUsd,
    4
  );

  return {
    symbol,
    side: params.side,
    feasible: true,
    reason: `Feasible: ${selectedPlan.qty} contract(s) targeting $${roundFixed(selectedPlan.netUsd, 3)} net (₹${roundFixed(selectedPlan.netUsd * params.fxQuote.rate, 2)}) after fees, slippage & spread.`,
    targetNetProfitInr: roundFixed(params.targetNetProfitInr, 2),
    targetNetProfitUsd: roundFixed(targetNetProfitUsd, 4),
    fxRateUsdToInr: params.fxQuote.rate,
    fxSource: params.fxQuote.source,
    fxVerified: params.fxQuote.verified,
    contractType: params.product.contractType,
    contractValue,
    tickSize,
    entryPrice: params.entryPrice,
    takeProfitPrice: selectedPlan.tpPrice,
    stopLossPrice: roundToTick(params.stopLossPrice, tickSize),
    requiredPriceMoveUsd: roundFixed(selectedPlan.moveUsd, 4),
    requiredPriceMovePct: roundFixed((selectedPlan.moveUsd / params.entryPrice) * 100, 4),
    quantity: selectedPlan.qty,
    quantityUnitLabel: 'contracts',
    cappedBy: selectedPlan.cappedBy,
    notionalUsd,
    requiredMarginUsd,
    leverage: params.leverage,
    estimatedGrossProfitUsd: roundFixed(selectedPlan.grossUsd, 4),
    estimatedFeesUsd: roundFixed(selectedPlan.costs.totalFeesUsd, 4),
    estimatedSlippageUsd: roundFixed(selectedPlan.costs.slippageUsd, 4),
    estimatedFundingUsd: roundFixed(selectedPlan.costs.fundingUsd, 4),
    estimatedSpreadCostUsd: roundFixed(selectedPlan.costs.spreadCostUsd, 4),
    estimatedNetProfitUsd: roundFixed(selectedPlan.netUsd, 4),
    estimatedNetProfitInr: roundFixed(selectedPlan.netUsd * params.fxQuote.rate, 2),
    maxLossAtStopUsd,
    maxLossAtStopInr: roundFixed(maxLossAtStopUsd * params.fxQuote.rate, 2),
    riskRewardRatio: roundFixed(selectedPlan.rr, 2),
    warnings,
    calculatedAt: nowIso,
  };
}
