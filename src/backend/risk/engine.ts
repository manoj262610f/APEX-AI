import crypto from 'crypto';
import { AUTONOMOUS_SAFE_RISK_DEFAULTS } from '../../shared/constants/trading.ts';
import type {
  DemoOrderRecord,
  DemoPositionRecord,
  NormalizedOrderBookDepth,
  NormalizedOrderBookL1,
  NormalizedTicker,
  PortfolioSummary,
  ProductSpec,
  ProfitTargetPlan,
  RiskCheckStep,
  RiskConfig,
  RiskEvaluationResult,
} from '../../shared/types/trading.ts';
import type { DurableTradingStore } from '../database/store.ts';
import {
  computeContractGrossPnlUsd,
  computeContractNotionalUsd,
} from '../profit-target/engine.ts';

export interface PositionSizeCalculation {
  symbol: string;
  entryPrice: number;
  stopLoss: number;
  takeProfit?: number;
  accountEquityUsd: number;
  riskPct: number;
  riskUsd: number;
  recommendedSize: number;
  notionalUsd: number;
  requiredMarginUsd: number;
  leverage: number;
  riskRewardRatio: number | null;
  cappedByMaxPosition: boolean;
  valid: boolean;
  reason?: string;
}

export function calculateRecommendedPositionSize(params: {
  symbol: string;
  entryPrice: number;
  stopLoss: number;
  takeProfit?: number;
  accountEquityUsd: number;
  riskPct: number;
  leverage: number;
  contractValue?: number;
  maxPositionSizeUsd?: number;
}): PositionSizeCalculation {
  const {
    symbol,
    entryPrice,
    stopLoss,
    takeProfit,
    accountEquityUsd,
    riskPct,
    leverage,
    contractValue = 1,
    maxPositionSizeUsd = 10000,
  } = params;

  const stopDist = Math.abs(entryPrice - stopLoss);
  if (entryPrice <= 0 || stopDist <= 0 || accountEquityUsd <= 0 || riskPct <= 0 || leverage < 1) {
    return {
      symbol: symbol.toUpperCase(),
      entryPrice,
      stopLoss,
      takeProfit,
      accountEquityUsd,
      riskPct,
      riskUsd: 0,
      recommendedSize: 0,
      notionalUsd: 0,
      requiredMarginUsd: 0,
      leverage,
      riskRewardRatio: null,
      cappedByMaxPosition: false,
      valid: false,
      reason: 'Entry price, stop distance, account equity, and risk % must be strictly positive.',
    };
  }

  const targetRiskUsd = accountEquityUsd * (riskPct / 100);
  const perContractRiskUsd = stopDist * contractValue;
  const rawSize = perContractRiskUsd > 0 ? targetRiskUsd / perContractRiskUsd : 0;
  const maxContractsByCap = maxPositionSizeUsd / (entryPrice * contractValue);
  const cappedByMaxPosition = rawSize > maxContractsByCap;
  const recommendedSize = Number(Math.max(0, Math.min(rawSize, maxContractsByCap)).toFixed(4));
  const notionalUsd = Number((recommendedSize * contractValue * entryPrice).toFixed(2));
  const riskUsd = Number((recommendedSize * contractValue * stopDist).toFixed(2));
  const requiredMarginUsd = Number((notionalUsd / leverage).toFixed(2));

  let riskRewardRatio: number | null = null;
  if (typeof takeProfit === 'number' && takeProfit > 0) {
    const tpDist = Math.abs(takeProfit - entryPrice);
    riskRewardRatio = stopDist > 0 ? Number((tpDist / stopDist).toFixed(2)) : null;
  }

  return {
    symbol: symbol.toUpperCase(),
    entryPrice,
    stopLoss,
    takeProfit,
    accountEquityUsd,
    riskPct,
    riskUsd,
    recommendedSize,
    notionalUsd,
    requiredMarginUsd,
    leverage,
    riskRewardRatio,
    cappedByMaxPosition,
    valid: recommendedSize > 0,
  };
}

export interface OrderRiskEvaluationInput {
  tradingMode: string;
  clientOrderId: string;
  symbol: string;
  side: 'buy' | 'sell';
  orderType: 'market_order' | 'limit_order';
  requestedSize: number;
  limitPrice?: number;
  stopLoss: number;
  takeProfit: number;
  leverage: number;
  exchangeRestHealthy: boolean;
  dataIsStale: boolean;
  ticker: NormalizedTicker | null;
  orderBook: NormalizedOrderBookL1 | null;
  orderBookDepth?: NormalizedOrderBookDepth | null;
  product: ProductSpec | null;
  portfolio: PortfolioSummary;
  peakEquityUsd?: number | null;
  openPositions: DemoPositionRecord[];
  existingOrders: DemoOrderRecord[];
  volatilityAtrPct: number | null;
  consecutiveLosses: number;
  profitTargetPlan?: ProfitTargetPlan | null;
  autonomousMode?: boolean;
  sessionDailyPnlUsd?: number | null;
  riskOverride?: Partial<RiskConfig>;
}

export class RiskEngine {
  private readonly store: DurableTradingStore;

  constructor(store: DurableTradingStore) {
    this.store = store;
  }

  public getConfig(): RiskConfig {
    return this.store.getState().riskConfig;
  }

  public updateConfig(patch: Partial<RiskConfig>): RiskConfig {
    const next: RiskConfig = {
      ...this.store.getState().riskConfig,
      ...patch,
    };
    this.store.getState().riskConfig = next;
    this.store.scheduleSave();
    return next;
  }

  public setKillSwitch(active: boolean, reason: string): RiskConfig {
    const next = this.updateConfig({ killSwitchActive: active });
    this.store.addRiskEvent({
      id: `rsk_${crypto.randomUUID()}`,
      decision: active ? 'KILL_SWITCH' : 'APPROVED',
      symbol: 'SYSTEM',
      side: 'buy',
      requestedSize: 0,
      reason,
      steps: [{ step: 'Emergency Kill Switch', passed: !active, detail: reason }],
      createdAt: new Date().toISOString(),
    });
    return next;
  }

  public getAutonomousEffectiveConfig(): RiskConfig {
    const base = this.getConfig();
    return {
      ...base,
      maxLeverage: Math.min(base.maxLeverage, AUTONOMOUS_SAFE_RISK_DEFAULTS.maxLeverage),
      maxOpenPositions: AUTONOMOUS_SAFE_RISK_DEFAULTS.maxOpenPositions,
      maxSpreadPct: Math.min(base.maxSpreadPct, AUTONOMOUS_SAFE_RISK_DEFAULTS.maxSpreadPct),
      maxVolatilityAtrPct: Math.min(base.maxVolatilityAtrPct, AUTONOMOUS_SAFE_RISK_DEFAULTS.maxVolatilityAtrPct),
    };
  }

  public evaluateOrder(input: OrderRiskEvaluationInput): RiskEvaluationResult {
    const cfg: RiskConfig = {
      ...(input.autonomousMode ? this.getAutonomousEffectiveConfig() : this.getConfig()),
      ...(input.riskOverride || {}),
    };
    const steps: RiskCheckStep[] = [];
    const nowIso = new Date().toISOString();

    const recordAndReturn = (
      approved: boolean,
      decision: RiskEvaluationResult['decision'],
      reason: string,
      calculatedQuantity = 0,
      calculatedRiskUsd = 0,
      computedNotionalUsd?: number
    ): RiskEvaluationResult => {
      this.store.addRiskEvent({
        id: `rsk_${crypto.randomUUID()}`,
        decision,
        symbol: input.symbol.toUpperCase(),
        side: input.side,
        requestedSize: input.requestedSize,
        reason,
        steps,
        createdAt: nowIso,
      });
      return {
        approved,
        decision,
        reason,
        calculatedQuantity,
        calculatedRiskUsd,
        ...(computedNotionalUsd !== undefined ? { computedNotionalUsd } : {}),
        steps,
        timestamp: nowIso,
      };
    };

    // 1. Validate trading mode (DEMO only)
    const modeOk = input.tradingMode === 'DEMO';
    steps.push({
      step: '1. Trading Mode Lock',
      passed: modeOk,
      detail: modeOk ? 'TRADING_MODE=DEMO verified' : `Unsupported mode: ${input.tradingMode}`,
    });
    if (!modeOk) return recordAndReturn(false, 'REJECTED', 'Trading mode must be DEMO.');

    // 2. Kill switch check
    if (cfg.killSwitchActive) {
      steps.push({
        step: '2. Emergency Kill Switch',
        passed: false,
        detail: 'Emergency kill switch is ACTIVE. All orders blocked.',
      });
      return recordAndReturn(false, 'KILL_SWITCH', 'Emergency kill switch is active.');
    }
    steps.push({ step: '2. Emergency Kill Switch', passed: true, detail: 'Kill switch inactive' });

    // 3. Market-data freshness
    const freshOk = !input.dataIsStale && input.ticker !== null;
    steps.push({
      step: '3. Market-Data Freshness',
      passed: freshOk,
      detail: freshOk ? 'Live ticker is fresh' : 'Market data missing or stale',
    });
    if (!freshOk) return recordAndReturn(false, 'REJECTED', 'Market data is missing or stale.');

    // 4. Exchange connectivity
    steps.push({
      step: '4. Exchange Connectivity',
      passed: input.exchangeRestHealthy,
      detail: input.exchangeRestHealthy
        ? 'Delta Exchange testnet REST healthy'
        : 'Delta Exchange testnet REST unhealthy or unreachable',
    });
    if (!input.exchangeRestHealthy) {
      return recordAndReturn(false, 'REJECTED', 'Exchange REST connectivity is unhealthy.');
    }

    // 5. Available balance & equity check (fail closed when missing)
    const equity = input.portfolio.totalEquity;
    const avail = input.portfolio.availableBalance;
    const balanceOk = equity !== null && avail !== null && equity > 0 && avail > 0;
    steps.push({
      step: '5. Available Balance',
      passed: balanceOk,
      detail: balanceOk
        ? `Equity=$${equity!.toFixed(2)}, Available=$${avail!.toFixed(2)}`
        : 'Available balance unavailable (credentials missing or zero balance)',
    });
    if (!balanceOk) {
      return recordAndReturn(
        false,
        'REJECTED',
        'Available account balance is missing or insufficient.'
      );
    }

    // 6. Symbol & Product specification (strict metadata check)
    const productOk =
      input.product !== null &&
      input.product.state === 'live' &&
      Number.isFinite(input.product.contractValue) &&
      input.product.contractValue > 0 &&
      Number.isFinite(input.product.tickSize) &&
      input.product.tickSize > 0;
    steps.push({
      step: '6. Symbol & Product Spec',
      passed: productOk,
      detail: productOk
        ? `Product ${input.product!.symbol} (ID ${input.product!.id}, cv=${input.product!.contractValue}) active`
        : `Product specification or contractValue/tickSize metadata missing/inactive for ${input.symbol}`,
    });
    if (!productOk) {
      return recordAndReturn(
        false,
        'REJECTED',
        `Product ${input.symbol} is not live or lacks verified contractValue/tickSize metadata.`
      );
    }

    // 7. Order quantity, Stop-Loss, Take-Profit, and Risk/Reward ratio
    const entryPrice =
      input.orderType === 'limit_order' && input.limitPrice
        ? input.limitPrice
        : input.ticker!.markPrice;
    const slValid =
      input.side === 'buy' ? input.stopLoss < entryPrice : input.stopLoss > entryPrice;
    const tpValid =
      input.side === 'buy' ? input.takeProfit > entryPrice : input.takeProfit < entryPrice;
    const slDist = Math.abs(entryPrice - input.stopLoss);
    const tpDist = Math.abs(input.takeProfit - entryPrice);
    const rrRatio = slDist > 0 ? tpDist / slDist : 0;
    const qtyOk = Number.isFinite(input.requestedSize) && input.requestedSize > 0;
    const rrOk = slValid && tpValid && rrRatio >= cfg.minRiskRewardRatio;
    const targetPlanOk =
      !input.profitTargetPlan ||
      (input.profitTargetPlan.feasible &&
        input.profitTargetPlan.fxVerified &&
        input.requestedSize <= input.profitTargetPlan.quantity);

    steps.push({
      step: '7. Quantity, SL/TP, Profit Target & R:R',
      passed: qtyOk && rrOk && targetPlanOk,
      detail: !targetPlanOk
        ? input.profitTargetPlan?.reason || 'Profit target feasibility check failed'
        : qtyOk && rrOk
          ? `Size=${input.requestedSize}, R:R=${rrRatio.toFixed(2)} (>= ${cfg.minRiskRewardRatio})`
          : `Invalid SL/TP or R:R (${rrRatio.toFixed(2)} < ${cfg.minRiskRewardRatio})`,
    });
    if (!qtyOk || !rrOk || !targetPlanOk) {
      return recordAndReturn(
        false,
        'REJECTED',
        !targetPlanOk
          ? input.profitTargetPlan?.reason || 'Target currently unavailable under safe trading conditions.'
          : 'Order quantity, stop-loss/take-profit placement, or risk/reward ratio failed validation.'
      );
    }

    // 8. Position risk & max position size (linear & inverse contract accurate)
    const notionalUsd = computeContractNotionalUsd({
      contractType: input.product!.contractType,
      settlingAsset: input.product!.settlingAsset,
      underlyingAsset: input.product!.underlyingAsset,
      contractValue: input.product!.contractValue,
      quantity: input.requestedSize,
      price: entryPrice,
    });
    const riskUsd = Math.abs(
      computeContractGrossPnlUsd({
        contractType: input.product!.contractType,
        settlingAsset: input.product!.settlingAsset,
        underlyingAsset: input.product!.underlyingAsset,
        contractValue: input.product!.contractValue,
        side: input.side,
        quantity: input.requestedSize,
        entryPrice,
        exitPrice: input.stopLoss,
      })
    );
    const maxRiskUsd = equity! * (cfg.perTradeRiskPct / 100);
    const sizeWithinCap =
      notionalUsd > 0 && notionalUsd <= cfg.maxPositionSizeUsd && riskUsd <= maxRiskUsd * 1.05;

    steps.push({
      step: '8. Position Risk & Size',
      passed: sizeWithinCap,
      detail: `Notional=$${notionalUsd.toFixed(2)} (cap $${cfg.maxPositionSizeUsd}), Risk=$${riskUsd.toFixed(2)} (cap $${maxRiskUsd.toFixed(2)})`,
    });
    if (!sizeWithinCap) {
      return recordAndReturn(
        false,
        'REJECTED',
        `Position notional ($${notionalUsd.toFixed(2)}) or trade risk ($${riskUsd.toFixed(2)}) exceeds limits.`,
        input.requestedSize,
        riskUsd,
        Number(notionalUsd.toFixed(2))
      );
    }

    // 9. Leverage & Margin check
    const requiredMargin = notionalUsd / input.leverage;
    const levOk = input.leverage >= 1 && input.leverage <= cfg.maxLeverage && requiredMargin <= avail!;
    steps.push({
      step: '9. Leverage & Margin',
      passed: levOk,
      detail: `Leverage=${input.leverage}x (max ${cfg.maxLeverage}x), ReqMargin=$${requiredMargin.toFixed(2)}`,
    });
    if (!levOk) {
      return recordAndReturn(
        false,
        'REJECTED',
        `Leverage (${input.leverage}x) exceeds ${cfg.maxLeverage}x or required margin ($${requiredMargin.toFixed(2)}) exceeds available balance.`
      );
    }

    // 10. Daily Loss, Drawdown & Consecutive Losses
    const effectiveDailyPnl = input.sessionDailyPnlUsd ?? input.portfolio.dailyPnl;
    const dailyLossPct =
      effectiveDailyPnl !== null && effectiveDailyPnl < 0
        ? (Math.abs(effectiveDailyPnl) / equity!) * 100
        : 0;
    const peakEquity = input.peakEquityUsd ?? this.store.getState().peakEquityUsd ?? equity!;
    const drawdownPct =
      peakEquity > 0 && equity! < peakEquity
        ? ((peakEquity - equity!) / peakEquity) * 100
        : 0;

    const lossGuardOk =
      dailyLossPct < cfg.maxDailyLossPct &&
      drawdownPct < cfg.maxDrawdownPct &&
      input.consecutiveLosses < cfg.maxConsecutiveLosses;
    steps.push({
      step: '10. Daily Loss, Drawdown & Streak Guard',
      passed: lossGuardOk,
      detail: `DailyLoss=${dailyLossPct.toFixed(2)}% (max ${cfg.maxDailyLossPct}%), Drawdown=${drawdownPct.toFixed(2)}% (max ${cfg.maxDrawdownPct}%), LossStreak=${input.consecutiveLosses} (max ${cfg.maxConsecutiveLosses})`,
    });
    if (!lossGuardOk) {
      return recordAndReturn(
        false,
        'REJECTED',
        'Daily loss limit, maximum drawdown limit, or consecutive-loss circuit breaker triggered.'
      );
    }

    // 11. Portfolio Exposure, Open Positions & Anti-Martingale / No Averaging Down Guard
    const projectedExposure = input.portfolio.totalExposureUsd + notionalUsd;
    const exposurePct = (projectedExposure / equity!) * 100;
    const alreadyOpenSameSymbol =
      Boolean(input.autonomousMode) &&
      input.openPositions.some((p) => p.symbol.toUpperCase() === input.symbol.toUpperCase());
    const exposureOk =
      !alreadyOpenSameSymbol &&
      exposurePct <= cfg.maxAccountExposurePct &&
      input.openPositions.length < cfg.maxOpenPositions;
    steps.push({
      step: '11. Portfolio Exposure, Positions & No-Martingale Guard',
      passed: exposureOk,
      detail: alreadyOpenSameSymbol
        ? `Open position already active on ${input.symbol}; averaging down / martingale prohibited`
        : `ProjectedExposure=${exposurePct.toFixed(1)}% (max ${cfg.maxAccountExposurePct}%), OpenPos=${input.openPositions.length}/${cfg.maxOpenPositions}`,
    });
    if (!exposureOk) {
      return recordAndReturn(
        false,
        'REJECTED',
        alreadyOpenSameSymbol
          ? `Position already open on ${input.symbol}; martingale and averaging down are disabled.`
          : 'Maximum portfolio exposure or open positions cap exceeded.'
      );
    }

    // 12. Liquidity / Spread / Volatility & Duplicate Client Order ID
    const spreadOk = !input.orderBook || input.orderBook.spreadPct <= cfg.maxSpreadPct;
    const depthLiquidityUsd = input.orderBookDepth
      ? input.orderBookDepth.bidLiquidityUsd + input.orderBookDepth.askLiquidityUsd
      : input.ticker?.turnover24h ?? null;
    const liquidityOk =
      cfg.minLiquidityUsd <= 0 ||
      depthLiquidityUsd === null ||
      depthLiquidityUsd >= cfg.minLiquidityUsd;
    const volOk =
      input.volatilityAtrPct === null || input.volatilityAtrPct <= cfg.maxVolatilityAtrPct;
    const dupOrder = input.existingOrders.some((o) => o.clientOrderId === input.clientOrderId);
    const step12Ok = spreadOk && liquidityOk && volOk && !dupOrder;

    steps.push({
      step: '12. Liquidity, Spread, Volatility & Idempotency',
      passed: step12Ok,
      detail: dupOrder
        ? `Duplicate clientOrderId: ${input.clientOrderId}`
        : `Spread=${input.orderBook?.spreadPct.toFixed(3) ?? 'N/A'}%, DepthLiq=${depthLiquidityUsd !== null ? `$${depthLiquidityUsd.toFixed(0)}` : 'N/A'} (min $${cfg.minLiquidityUsd}), ATR%=${input.volatilityAtrPct?.toFixed(2) ?? 'N/A'}%`,
    });
    if (!step12Ok) {
      return recordAndReturn(
        false,
        'REJECTED',
        dupOrder
          ? `Duplicate clientOrderId (${input.clientOrderId}) rejected.`
          : !liquidityOk
            ? `Orderbook/market liquidity ($${depthLiquidityUsd?.toFixed(0) ?? '0'}) below minimum $${cfg.minLiquidityUsd}.`
            : 'Spread or volatility filter breached.'
      );
    }

    return recordAndReturn(
      true,
      'APPROVED',
      `Approved: ${input.side.toUpperCase()} ${input.requestedSize} ${input.symbol} (risk $${riskUsd.toFixed(2)}, R:R ${rrRatio.toFixed(2)})`,
      input.requestedSize,
      Number(riskUsd.toFixed(2)),
      Number(notionalUsd.toFixed(2))
    );
  }
}
