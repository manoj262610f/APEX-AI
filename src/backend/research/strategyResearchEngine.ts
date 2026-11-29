import type {
  ClosedTradeRecord,
  PerformanceAnalyticsSummary,
  TradeResearchAttribution,
} from '../../shared/types/trading.ts';
import type { DurableTradingStore } from '../database/store.ts';
import { defaultLatencyProfiler, type LatencyProfiler } from '../monitoring/latencyProfiler.ts';
import { computeWilsonCi95 } from '../prediction/calibratedModel.ts';

function round2(n: number): number {
  return Number(n.toFixed(2));
}

function round4(n: number): number {
  return Number(n.toFixed(4));
}

export class StrategyResearchEngine {
  private readonly store: DurableTradingStore;
  private readonly profiler: LatencyProfiler;

  constructor(store: DurableTradingStore, profiler: LatencyProfiler = defaultLatencyProfiler) {
    this.store = store;
    this.profiler = profiler;
  }

  public recordPostTradeAttribution(trade: ClosedTradeRecord): TradeResearchAttribution {
    const totalCostsUsd = Math.max(
      0,
      trade.feesPaidUsd + trade.slippagePaidUsd + Math.max(0, trade.fundingPaidUsd)
    );
    const grossAbs = Math.max(1e-6, Math.abs(trade.realizedGrossPnlUsd));
    const costDragPct = round2((totalCostsUsd / grossAbs) * 100);
    const actualWin = trade.realizedNetPnlUsd > 0;
    const predictedProb =
      typeof trade.calibratedProbAtEntry === 'number' &&
      Number.isFinite(trade.calibratedProbAtEntry)
        ? trade.calibratedProbAtEntry
        : null;
    const brierError =
      predictedProb !== null
        ? round4(Math.pow(predictedProb - (actualWin ? 1 : 0), 2))
        : null;

    let outcomeCategory: TradeResearchAttribution['outcomeCategory'];
    if (trade.targetMet) {
      outcomeCategory = 'target_met_win';
    } else if (actualWin) {
      outcomeCategory = 'partial_win';
    } else if (
      trade.realizedGrossPnlUsd > 0 &&
      trade.realizedNetPnlUsd <= 0 &&
      totalCostsUsd >= trade.realizedGrossPnlUsd
    ) {
      outcomeCategory = 'high_slippage_drag';
    } else if (trade.exitReason === 'time_exit') {
      outcomeCategory = 'time_decay_exit';
    } else if (
      trade.regimeAtEntry === 'sideways' ||
      trade.regimeAtEntry === 'uncertain' ||
      trade.regimeAtEntry === 'failed_breakout'
    ) {
      outcomeCategory = trade.regimeAtEntry === 'failed_breakout' ? 'false_breakout' : 'regime_mismatch';
    } else if (trade.durationSeconds < 180 && trade.exitReason === 'stop_loss') {
      outcomeCategory = 'false_breakout';
    } else {
      outcomeCategory = 'stop_loss_adverse';
    }

    const note =
      outcomeCategory === 'target_met_win'
        ? `Target INR achieved (+₹${trade.realizedNetPnlInr.toFixed(2)}) via ${trade.exitReason}.`
        : outcomeCategory === 'high_slippage_drag'
          ? `Gross profit ($${trade.realizedGrossPnlUsd.toFixed(3)}) erased by fees/slippage/funding ($${totalCostsUsd.toFixed(3)}).`
          : `Closed (${trade.exitReason}) net ₹${trade.realizedNetPnlInr.toFixed(2)} in ${trade.regimeAtEntry || 'unknown'} regime.`;

    const attribution: TradeResearchAttribution = {
      tradeId: trade.id,
      symbol: trade.symbol,
      outcomeCategory,
      strategyId: trade.strategyId || 'unknown',
      regimeAtEntry: trade.regimeAtEntry || 'unknown',
      predictedProb,
      actualWin,
      brierError,
      netPnlInr: trade.realizedNetPnlInr,
      costDragPct,
      note,
      recordedAt: new Date().toISOString(),
    };

    this.store.addResearchAttribution(attribution);
    return attribution;
  }

  public getPerformanceAnalyticsSummary(): PerformanceAnalyticsSummary {
    const state = this.store.getState();
    const trades = state.closedTrades;
    const eqRecords = state.executionQualityRecords || [];
    const attributions = state.researchAttributions || [];

    const sampleSize = trades.length;
    const realizedNetPnlUsd = round4(
      trades.reduce((acc, t) => acc + t.realizedNetPnlUsd, 0)
    );
    const realizedNetPnlInr = round2(
      trades.reduce((acc, t) => acc + t.realizedNetPnlInr, 0)
    );
    const realizedGrossPnlUsd = round4(
      trades.reduce((acc, t) => acc + t.realizedGrossPnlUsd, 0)
    );
    const totalFeesUsd = round4(trades.reduce((acc, t) => acc + t.feesPaidUsd, 0));
    const totalFundingUsd = round4(trades.reduce((acc, t) => acc + t.fundingPaidUsd, 0));
    const totalSlippageUsd = round4(trades.reduce((acc, t) => acc + t.slippagePaidUsd, 0));

    const wins = trades.filter((t) => t.realizedNetPnlUsd > 0).length;
    const targetMets = trades.filter((t) => Boolean(t.targetMet)).length;
    const winRatePct = sampleSize > 0 ? round2((wins / sampleSize) * 100) : 0;
    const ciRaw = computeWilsonCi95(wins, sampleSize);
    const winRateCi95Pct: [number, number] = [round2(ciRaw[0] * 100), round2(ciRaw[1] * 100)];
    const targetAchievementRatePct =
      sampleSize > 0 ? round2((targetMets / sampleSize) * 100) : 0;

    const grossWinsUsd = trades
      .filter((t) => t.realizedNetPnlUsd > 0)
      .reduce((acc, t) => acc + t.realizedNetPnlUsd, 0);
    const grossLossesUsd = Math.abs(
      trades
        .filter((t) => t.realizedNetPnlUsd < 0)
        .reduce((acc, t) => acc + t.realizedNetPnlUsd, 0)
    );
    const profitFactor =
      grossLossesUsd > 0
        ? round2(grossWinsUsd / grossLossesUsd)
        : grossWinsUsd > 0
          ? 99.99
          : 0;

    // Peak-to-trough drawdown across closed trades ordered chronologically
    const chronoTrades = [...trades].reverse();
    const startEq = Math.max(
      100,
      state.autonomousSession.startEquityUsd ?? state.peakEquityUsd ?? 1000
    );
    let runningEq = startEq;
    let peakEq = startEq;
    let maxDrawdownPct = state.autonomousSession.maxDrawdownPct || 0;
    for (const t of chronoTrades) {
      runningEq += t.realizedNetPnlUsd;
      if (runningEq > peakEq) peakEq = runningEq;
      if (peakEq > 0) {
        const dd = ((peakEq - runningEq) / peakEq) * 100;
        if (dd > maxDrawdownPct) maxDrawdownPct = dd;
      }
    }

    const avgHoldingSeconds =
      sampleSize > 0
        ? Math.round(trades.reduce((acc, t) => acc + t.durationSeconds, 0) / sampleSize)
        : 0;

    const validEq = eqRecords.filter((e) => !e.staleRejected && e.filledSize > 0);
    const avgSlippageBps =
      validEq.length > 0
        ? round2(validEq.reduce((acc, e) => acc + e.slippageBps, 0) / validEq.length)
        : 0;
    const avgImplementationShortfallBps =
      validEq.length > 0
        ? round2(
            validEq.reduce((acc, e) => acc + e.implementationShortfallBps, 0) / validEq.length
          )
        : 0;

    // Prediction calibration vs actual realized closed-trade outcomes
    const probTrades = trades.filter(
      (t) => typeof t.calibratedProbAtEntry === 'number' && Number.isFinite(t.calibratedProbAtEntry)
    );
    const predictionBrierMean =
      probTrades.length > 0
        ? round4(
            probTrades.reduce(
              (acc, t) =>
                acc + Math.pow((t.calibratedProbAtEntry ?? 0.5) - (t.realizedNetPnlUsd > 0 ? 1 : 0), 2),
              0
            ) / probTrades.length
          )
        : null;
    const predictionCalibrationGapPct =
      probTrades.length > 0
        ? round2(
            (probTrades.reduce((acc, t) => acc + (t.calibratedProbAtEntry ?? 0.5), 0) /
              probTrades.length -
              probTrades.filter((t) => t.realizedNetPnlUsd > 0).length / probTrades.length) *
              100
          )
        : null;

    // Group by Regime
    const regimeMap = new Map<string, { trades: number; wins: number; netPnlInr: number }>();
    for (const t of trades) {
      const reg = t.regimeAtEntry || 'unknown';
      const cur = regimeMap.get(reg) || { trades: 0, wins: 0, netPnlInr: 0 };
      cur.trades += 1;
      if (t.realizedNetPnlUsd > 0) cur.wins += 1;
      cur.netPnlInr += t.realizedNetPnlInr;
      regimeMap.set(reg, cur);
    }
    const byRegime = Array.from(regimeMap.entries())
      .map(([regime, v]) => ({
        regime,
        trades: v.trades,
        wins: v.wins,
        winRatePct: v.trades > 0 ? round2((v.wins / v.trades) * 100) : 0,
        netPnlInr: round2(v.netPnlInr),
      }))
      .sort((a, b) => b.trades - a.trades);

    // Group by Strategy
    const stratMap = new Map<string, { trades: number; wins: number; netPnlInr: number }>();
    for (const t of trades) {
      const sid = t.strategyId || 'unknown';
      const cur = stratMap.get(sid) || { trades: 0, wins: 0, netPnlInr: 0 };
      cur.trades += 1;
      if (t.realizedNetPnlUsd > 0) cur.wins += 1;
      cur.netPnlInr += t.realizedNetPnlInr;
      stratMap.set(sid, cur);
    }
    const byStrategy = Array.from(stratMap.entries())
      .map(([strategyId, v]) => ({
        strategyId,
        trades: v.trades,
        wins: v.wins,
        winRatePct: v.trades > 0 ? round2((v.wins / v.trades) * 100) : 0,
        netPnlInr: round2(v.netPnlInr),
        expectancyInr: v.trades > 0 ? round2(v.netPnlInr / v.trades) : 0,
      }))
      .sort((a, b) => b.netPnlInr - a.netPnlInr);

    // Failure & outcome attribution distribution
    const attrMap = new Map<string, { count: number; totalImpactInr: number }>();
    for (const a of attributions) {
      const cur = attrMap.get(a.outcomeCategory) || { count: 0, totalImpactInr: 0 };
      cur.count += 1;
      cur.totalImpactInr += a.netPnlInr;
      attrMap.set(a.outcomeCategory, cur);
    }
    const attrTotal = attributions.length || 1;
    const failureDistribution = Array.from(attrMap.entries())
      .map(([category, v]) => ({
        category,
        count: v.count,
        pct: round2((v.count / attrTotal) * 100),
        totalImpactInr: round2(v.totalImpactInr),
      }))
      .sort((a, b) => b.count - a.count);

    return {
      sampleSize,
      realizedNetPnlUsd,
      realizedNetPnlInr,
      realizedGrossPnlUsd,
      totalFeesUsd,
      totalFundingUsd,
      totalSlippageUsd,
      winRatePct,
      winRateCi95Pct,
      profitFactor,
      maxDrawdownPct: round2(maxDrawdownPct),
      targetAchievementRatePct,
      avgSlippageBps,
      avgImplementationShortfallBps,
      avgHoldingSeconds,
      predictionBrierMean,
      predictionCalibrationGapPct,
      byRegime,
      byStrategy,
      failureDistribution,
      latencies: this.profiler.getSummary(),
      recentExecutionQuality: eqRecords.slice(0, 40),
      championModels: this.store.getModelRegistryList(),
    };
  }
}
