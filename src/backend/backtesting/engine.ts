import crypto from 'crypto';
import type { Timeframe } from '../../shared/constants/trading.ts';
import type {
  BacktestMetrics,
  BacktestRunResult,
  BacktestTradeRecord,
  IndicatorSnapshot,
  NormalizedCandle,
  StrategyConfig,
} from '../../shared/types/trading.ts';
import { extractFeatureVectorAt } from '../features/pipeline.ts';
import { computeIndicatorSeries } from '../indicators/calculations.ts';
import { computeWilsonCi95 } from '../prediction/calibratedModel.ts';
import { evaluateStrategyAt } from '../strategies/engine.ts';

export interface BacktestParams {
  strategy: StrategyConfig;
  symbol: string;
  timeframe: Timeframe;
  candles: NormalizedCandle[];
  initialCapital: number;
  feeRateBps: number;
  slippageBps: number;
  fundingRatePer8hBps: number;
  trainRatio?: number;
  validationRatio?: number;
  exitOnOppositeSignal?: boolean;
  executionDelayBars?: number; // default 0 (next-bar open); 1 models 1-bar extra delay
  partialFillAssumptionRatio?: number; // default 1.0 (e.g. 0.90 models 90% fill under depth limit)
}

interface SegmentSimResult {
  trades: BacktestTradeRecord[];
  equityCurve: Array<{ timestamp: number; equity: number; drawdownPct: number }>;
  metrics: BacktestMetrics;
  endingCapital: number;
}

function computeMetrics(
  trades: BacktestTradeRecord[],
  equityCurve: Array<{ timestamp: number; equity: number; drawdownPct: number }>,
  initialCapital: number,
  barCount: number
): BacktestMetrics {
  const grossProfit = trades
    .filter((t) => t.netPnl > 0)
    .reduce((acc, t) => acc + t.netPnl, 0);
  const grossLoss = Math.abs(
    trades.filter((t) => t.netPnl < 0).reduce((acc, t) => acc + t.netPnl, 0)
  );
  const netProfit = trades.reduce((acc, t) => acc + t.netPnl, 0);
  const wins = trades.filter((t) => t.netPnl > 0);
  const losses = trades.filter((t) => t.netPnl < 0);
  const winRate = trades.length > 0 ? (wins.length / trades.length) * 100 : 0;
  const profitFactor =
    grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? 99 : 0;
  const averageWin =
    wins.length > 0 ? grossProfit / wins.length : 0;
  const averageLoss =
    losses.length > 0 ? grossLoss / losses.length : 0;

  let peak = initialCapital;
  let maxDrawdown = 0;
  let maxDrawdownPct = 0;
  for (const pt of equityCurve) {
    if (pt.equity > peak) peak = pt.equity;
    const dd = peak - pt.equity;
    const ddPct = peak > 0 ? (dd / peak) * 100 : 0;
    if (dd > maxDrawdown) maxDrawdown = dd;
    if (ddPct > maxDrawdownPct) maxDrawdownPct = ddPct;
  }

  const returns = trades.map((t) => (initialCapital > 0 ? t.netPnl / initialCapital : 0));
  const meanRet =
    returns.length > 0 ? returns.reduce((a, b) => a + b, 0) / returns.length : 0;
  const variance =
    returns.length > 1
      ? returns.reduce((acc, r) => acc + Math.pow(r - meanRet, 2), 0) / (returns.length - 1)
      : 0;
  const stdDev = Math.sqrt(variance);
  const downsideSquares = returns
    .filter((r) => r < 0)
    .map((r) => r * r);
  const downsideDev =
    downsideSquares.length > 0
      ? Math.sqrt(downsideSquares.reduce((a, b) => a + b, 0) / downsideSquares.length)
      : 0;

  const annualizationFactor = Math.sqrt(Math.max(1, trades.length));
  const sharpeRatio = stdDev > 0 ? (meanRet / stdDev) * annualizationFactor : 0;
  const sortinoRatio = downsideDev > 0 ? (meanRet / downsideDev) * annualizationFactor : 0;

  const totalReturnPct = initialCapital > 0 ? (netProfit / initialCapital) * 100 : 0;
  const calmarRatio =
    maxDrawdownPct > 0.05 ? totalReturnPct / maxDrawdownPct : totalReturnPct > 0 ? 10 : 0;

  const tpHits = trades.filter((t) => t.exitReason === 'take_profit').length;
  const slHits = trades.filter((t) => t.exitReason === 'stop_loss').length;
  const targetAchievementRatePct = trades.length > 0 ? (tpHits / trades.length) * 100 : 0;
  const stopLossFrequencyPct = trades.length > 0 ? (slHits / trades.length) * 100 : 0;

  const ci = computeWilsonCi95(wins.length, trades.length);
  const winRateCi95Pct: [number, number] = [
    Number((ci[0] * 100).toFixed(2)),
    Number((ci[1] * 100).toFixed(2)),
  ];

  const regimeMap = new Map<string, { trades: number; wins: number; netProfit: number }>();
  for (const t of trades) {
    const r = t.regime || 'unknown';
    const cur = regimeMap.get(r) ?? { trades: 0, wins: 0, netProfit: 0 };
    cur.trades += 1;
    if (t.netPnl > 0) cur.wins += 1;
    cur.netProfit += t.netPnl;
    regimeMap.set(r, cur);
  }
  const regimeBreakdown = Array.from(regimeMap.entries()).map(([regime, st]) => ({
    regime,
    trades: st.trades,
    wins: st.wins,
    winRatePct: Number(((st.wins / Math.max(1, st.trades)) * 100).toFixed(2)),
    netProfit: Number(st.netProfit.toFixed(2)),
  }));

  const avgHoldingSeconds =
    trades.length > 0
      ? trades.reduce((acc, t) => acc + t.holdingSeconds, 0) / trades.length
      : 0;

  const winProb = trades.length > 0 ? wins.length / trades.length : 0;
  const lossProb = 1 - winProb;
  const expectancy = winProb * averageWin - lossProb * averageLoss;

  return {
    netProfit: Number(netProfit.toFixed(2)),
    grossProfit: Number(grossProfit.toFixed(2)),
    grossLoss: Number(grossLoss.toFixed(2)),
    winRate: Number(winRate.toFixed(2)),
    profitFactor: Number(profitFactor.toFixed(2)),
    maxDrawdown: Number(maxDrawdown.toFixed(2)),
    maxDrawdownPct: Number(maxDrawdownPct.toFixed(2)),
    averageWin: Number(averageWin.toFixed(2)),
    averageLoss: Number(averageLoss.toFixed(2)),
    sharpeRatio: Number(sharpeRatio.toFixed(2)),
    sortinoRatio: Number(sortinoRatio.toFixed(2)),
    calmarRatio: Number(calmarRatio.toFixed(2)),
    targetAchievementRatePct: Number(targetAchievementRatePct.toFixed(2)),
    stopLossFrequencyPct: Number(stopLossFrequencyPct.toFixed(2)),
    winRateCi95Pct,
    regimeBreakdown,
    tradeCount: trades.length,
    averageHoldingSeconds: Math.round(avgHoldingSeconds),
    expectancy: Number(expectancy.toFixed(2)),
    insufficientDataWarning: trades.length < 10 || barCount < 100,
  };
}

function simulateSegment(params: {
  runId: string;
  strategy: StrategyConfig;
  symbol: string;
  timeframe: Timeframe;
  allCandles: NormalizedCandle[];
  allIndicators: IndicatorSnapshot[];
  startIdx: number;
  endIdx: number;
  initialCapital: number;
  feeRateBps: number;
  slippageBps: number;
  fundingRatePer8hBps: number;
  exitOnOppositeSignal?: boolean;
  executionDelayBars?: number;
  partialFillAssumptionRatio?: number;
}): SegmentSimResult {
  const {
    runId,
    strategy,
    symbol,
    timeframe,
    allCandles,
    allIndicators,
    startIdx,
    endIdx,
    initialCapital,
    feeRateBps,
    slippageBps,
    fundingRatePer8hBps,
    exitOnOppositeSignal = false,
    executionDelayBars = 0,
    partialFillAssumptionRatio = 1,
  } = params;

  const feeRate = feeRateBps / 10000;
  const slippageRate = slippageBps / 10000;
  const fundingRate = fundingRatePer8hBps / 10000;
  const fillRatio = Math.max(0.25, Math.min(1, partialFillAssumptionRatio));

  let capital = initialCapital;
  let peakCapital = initialCapital;
  const trades: BacktestTradeRecord[] = [];
  const equityCurve: Array<{ timestamp: number; equity: number; drawdownPct: number }> = [];

  interface OpenSimPos {
    side: 'long' | 'short';
    entryTime: number;
    entryPrice: number;
    quantity: number;
    stopLoss: number;
    takeProfit: number;
    entryFee: number;
    entrySlippage: number;
    regime: string;
  }

  let openPos: OpenSimPos | null = null;
  let pendingEntry: {
    side: 'long' | 'short';
    stopLoss: number;
    takeProfit: number;
    regime: string;
    countdown: number;
  } | null = null;
  let pendingSignalExit = false;

  for (let i = startIdx; i < endIdx; i++) {
    const bar = allCandles[i];

    // 0. Execute pending signal-based exit at this bar's open (zero look-ahead)
    if (openPos && pendingSignalExit) {
      const exitPrice =
        openPos.side === 'long'
          ? bar.open * (1 - slippageRate)
          : bar.open * (1 + slippageRate);
      const priceDiff =
        openPos.side === 'long'
          ? exitPrice - openPos.entryPrice
          : openPos.entryPrice - exitPrice;
      const grossPnl = priceDiff * openPos.quantity;
      const exitNotional = openPos.quantity * exitPrice;
      const exitFee = exitNotional * feeRate;
      const exitSlippage = openPos.quantity * bar.open * slippageRate;
      const holdingSeconds = Math.max(0, bar.timestamp - openPos.entryTime);
      const fundingIntervals = holdingSeconds / (8 * 3600);
      const fundingPaid = Math.abs(exitNotional * fundingRate * fundingIntervals);
      const netPnl = grossPnl - openPos.entryFee - exitFee - fundingPaid;
      capital += grossPnl - exitFee - fundingPaid;

      trades.push({
        id: `btr_${crypto.randomUUID()}`,
        runId,
        symbol,
        side: openPos.side,
        entryTime: openPos.entryTime,
        exitTime: bar.timestamp,
        entryPrice: Number(openPos.entryPrice.toFixed(4)),
        exitPrice: Number(exitPrice.toFixed(4)),
        quantity: Number(openPos.quantity.toFixed(6)),
        grossPnl: Number(grossPnl.toFixed(2)),
        feesPaid: Number((openPos.entryFee + exitFee).toFixed(2)),
        slippagePaid: Number((openPos.entrySlippage + exitSlippage).toFixed(2)),
        fundingPaid: Number(fundingPaid.toFixed(2)),
        netPnl: Number(netPnl.toFixed(2)),
        exitReason: 'signal_exit',
        holdingSeconds,
        regime: openPos.regime,
      });
      openPos = null;
      pendingSignalExit = false;
    }

    // 1. Execute pending entry after executionDelayBars at bar's open (zero look-ahead)
    if (!openPos && pendingEntry) {
      if (pendingEntry.countdown > 0) {
        pendingEntry.countdown -= 1;
      } else {
        const rawOpen = bar.open;
        const slipCost = rawOpen * slippageRate;
        const execPrice =
          pendingEntry.side === 'long' ? rawOpen + slipCost : rawOpen - slipCost;
        const riskAmount = Math.max(10, capital * (strategy.maxRiskPct / 100));
        const slDist = Math.abs(execPrice - pendingEntry.stopLoss);
        const rawQty = slDist > 0 ? riskAmount / slDist : (capital * 0.1) / execPrice;
        const maxAffordableQty = (capital * 0.95) / execPrice;
        const qty = Math.max(0, Math.min(rawQty, maxAffordableQty)) * fillRatio;

        if (qty > 0 && execPrice > 0) {
          const entryNotional = qty * execPrice;
          const entryFee = entryNotional * feeRate;
          const entrySlippage = qty * slipCost;
          capital -= entryFee;
          openPos = {
            side: pendingEntry.side,
            entryTime: bar.timestamp,
            entryPrice: execPrice,
            quantity: qty,
            stopLoss: pendingEntry.stopLoss,
            takeProfit: pendingEntry.takeProfit,
            entryFee,
            entrySlippage,
            regime: pendingEntry.regime,
          };
        }
        pendingEntry = null;
      }
    }

    // 2. Manage open position intra-bar (conservative: stop-loss checked BEFORE take-profit)
    if (openPos) {
      let exitPrice: number | null = null;
      let exitReason: BacktestTradeRecord['exitReason'] | null = null;

      if (openPos.side === 'long') {
        if (bar.low <= openPos.stopLoss) {
          exitPrice = Math.min(bar.open, openPos.stopLoss) * (1 - slippageRate);
          exitReason = 'stop_loss';
        } else if (bar.high >= openPos.takeProfit) {
          exitPrice = openPos.takeProfit * (1 - slippageRate);
          exitReason = 'take_profit';
        }
      } else {
        if (bar.high >= openPos.stopLoss) {
          exitPrice = Math.max(bar.open, openPos.stopLoss) * (1 + slippageRate);
          exitReason = 'stop_loss';
        } else if (bar.low <= openPos.takeProfit) {
          exitPrice = openPos.takeProfit * (1 + slippageRate);
          exitReason = 'take_profit';
        }
      }

      if (!exitPrice && i === endIdx - 1) {
        exitPrice =
          openPos.side === 'long'
            ? bar.close * (1 - slippageRate)
            : bar.close * (1 + slippageRate);
        exitReason = 'end_of_window';
      }

      if (exitPrice !== null && exitReason !== null) {
        const priceDiff =
          openPos.side === 'long'
            ? exitPrice - openPos.entryPrice
            : openPos.entryPrice - exitPrice;
        const grossPnl = priceDiff * openPos.quantity;
        const exitNotional = openPos.quantity * exitPrice;
        const exitFee = exitNotional * feeRate;
        const exitSlippage = openPos.quantity * exitPrice * slippageRate;
        const holdingSeconds = Math.max(0, bar.timestamp - openPos.entryTime);
        const fundingIntervals = holdingSeconds / (8 * 3600);
        const fundingPaid = Math.abs(exitNotional * fundingRate * fundingIntervals);
        const netPnl = grossPnl - openPos.entryFee - exitFee - fundingPaid;

        capital += grossPnl - exitFee - fundingPaid;

        trades.push({
          id: `btr_${crypto.randomUUID()}`,
          runId,
          symbol,
          side: openPos.side,
          entryTime: openPos.entryTime,
          exitTime: bar.timestamp,
          entryPrice: Number(openPos.entryPrice.toFixed(4)),
          exitPrice: Number(exitPrice.toFixed(4)),
          quantity: Number(openPos.quantity.toFixed(6)),
          grossPnl: Number(grossPnl.toFixed(2)),
          feesPaid: Number((openPos.entryFee + exitFee).toFixed(2)),
          slippagePaid: Number((openPos.entrySlippage + exitSlippage).toFixed(2)),
          fundingPaid: Number(fundingPaid.toFixed(2)),
          netPnl: Number(netPnl.toFixed(2)),
          exitReason,
          holdingSeconds,
          regime: openPos.regime,
        });
        openPos = null;
      }
    }

    // 3. Evaluate strategy strictly at closed bar `i`
    if (i < endIdx - 1 && i >= 30) {
      const features = extractFeatureVectorAt({
        symbol,
        timeframe,
        candles: allCandles,
        indicators: allIndicators,
        index: i,
      });
      const evalOut = evaluateStrategyAt({
        strategy,
        candles: allCandles,
        indicators: allIndicators,
        features,
        index: i,
      });
      const regimeLabel = features?.marketRegime ?? 'unknown';
      if (!openPos && !pendingEntry) {
        if (evalOut.direction === 'BUY') {
          pendingEntry = {
            side: 'long',
            stopLoss: evalOut.stopLoss,
            takeProfit: evalOut.takeProfit,
            regime: regimeLabel,
            countdown: Math.max(0, executionDelayBars),
          };
        } else if (evalOut.direction === 'SELL') {
          pendingEntry = {
            side: 'short',
            stopLoss: evalOut.stopLoss,
            takeProfit: evalOut.takeProfit,
            regime: regimeLabel,
            countdown: Math.max(0, executionDelayBars),
          };
        }
      } else if (openPos && exitOnOppositeSignal) {
        if (
          (openPos.side === 'long' && evalOut.direction === 'SELL') ||
          (openPos.side === 'short' && evalOut.direction === 'BUY')
        ) {
          pendingSignalExit = true;
        }
      }
    }

    // 4. Mark-to-market equity point
    let unrealized = 0;
    if (openPos) {
      unrealized =
        openPos.side === 'long'
          ? (bar.close - openPos.entryPrice) * openPos.quantity
          : (openPos.entryPrice - bar.close) * openPos.quantity;
    }
    const equity = Math.max(0, capital + unrealized);
    if (equity > peakCapital) peakCapital = equity;
    const ddPct = peakCapital > 0 ? ((peakCapital - equity) / peakCapital) * 100 : 0;
    equityCurve.push({
      timestamp: bar.timestamp,
      equity: Number(equity.toFixed(2)),
      drawdownPct: Number(ddPct.toFixed(2)),
    });
  }

  return {
    trades,
    equityCurve,
    metrics: computeMetrics(trades, equityCurve, initialCapital, endIdx - startIdx),
    endingCapital: capital,
  };
}

export function runBacktestSimulation(params: BacktestParams): BacktestRunResult {
  const sorted = [...params.candles].sort((a, b) => a.timestamp - b.timestamp);
  if (sorted.length < 50) {
    throw new Error(
      `Insufficient historical candles for backtest (${sorted.length} bars found, minimum 50 required). Run historical backfill first.`
    );
  }

  const runId = `bt_${crypto.randomUUID()}`;
  const indicators = computeIndicatorSeries(sorted);
  const trainRatio = params.trainRatio ?? 0.5;
  const validationRatio = params.validationRatio ?? 0.25;
  const executionDelayBars = params.executionDelayBars ?? 0;
  const partialFillAssumptionRatio = params.partialFillAssumptionRatio ?? 1;
  const fillRatio = Math.max(0.25, Math.min(1, partialFillAssumptionRatio));

  const trainEnd = Math.floor(sorted.length * trainRatio);
  const valEnd = Math.floor(sorted.length * (trainRatio + validationRatio));

  const trainSim = simulateSegment({
    runId,
    strategy: params.strategy,
    symbol: params.symbol,
    timeframe: params.timeframe,
    allCandles: sorted,
    allIndicators: indicators,
    startIdx: 0,
    endIdx: trainEnd,
    initialCapital: params.initialCapital,
    feeRateBps: params.feeRateBps,
    slippageBps: params.slippageBps,
    fundingRatePer8hBps: params.fundingRatePer8hBps,
    exitOnOppositeSignal: params.exitOnOppositeSignal,
    executionDelayBars,
    partialFillAssumptionRatio,
  });

  const valSim = simulateSegment({
    runId,
    strategy: params.strategy,
    symbol: params.symbol,
    timeframe: params.timeframe,
    allCandles: sorted,
    allIndicators: indicators,
    startIdx: trainEnd,
    endIdx: valEnd,
    initialCapital: params.initialCapital,
    feeRateBps: params.feeRateBps,
    slippageBps: params.slippageBps,
    fundingRatePer8hBps: params.fundingRatePer8hBps,
    exitOnOppositeSignal: params.exitOnOppositeSignal,
    executionDelayBars,
    partialFillAssumptionRatio,
  });

  const oosSim = simulateSegment({
    runId,
    strategy: params.strategy,
    symbol: params.symbol,
    timeframe: params.timeframe,
    allCandles: sorted,
    allIndicators: indicators,
    startIdx: valEnd,
    endIdx: sorted.length,
    initialCapital: params.initialCapital,
    feeRateBps: params.feeRateBps,
    slippageBps: params.slippageBps,
    fundingRatePer8hBps: params.fundingRatePer8hBps,
    exitOnOppositeSignal: params.exitOnOppositeSignal,
    executionDelayBars,
    partialFillAssumptionRatio,
  });

  const wfWindows: BacktestRunResult['walkForwardWindows'] = [];
  const wfCount = 4;
  const wfSize = Math.floor(sorted.length / wfCount);
  for (let w = 0; w < wfCount; w++) {
    const s = w * wfSize;
    const e = w === wfCount - 1 ? sorted.length : (w + 1) * wfSize;
    if (e - s < 20) continue;
    const sim = simulateSegment({
      runId,
      strategy: params.strategy,
      symbol: params.symbol,
      timeframe: params.timeframe,
      allCandles: sorted,
      allIndicators: indicators,
      startIdx: s,
      endIdx: e,
      initialCapital: params.initialCapital,
      feeRateBps: params.feeRateBps,
      slippageBps: params.slippageBps,
      fundingRatePer8hBps: params.fundingRatePer8hBps,
      exitOnOppositeSignal: params.exitOnOppositeSignal,
      executionDelayBars,
      partialFillAssumptionRatio,
    });
    wfWindows.push({
      windowIndex: w + 1,
      startTime: sorted[s].timestamp,
      endTime: sorted[e - 1].timestamp,
      netProfit: sim.metrics.netProfit,
      winRate: sim.metrics.winRate,
      tradeCount: sim.metrics.tradeCount,
    });
  }

  const combinedCurve: BacktestRunResult['equityCurve'] = [
    ...trainSim.equityCurve.map((p) => ({ ...p, segment: 'train' as const })),
    ...valSim.equityCurve.map((p) => ({ ...p, segment: 'validation' as const })),
    ...oosSim.equityCurve.map((p) => ({ ...p, segment: 'oos' as const })),
  ];

  const allTrades = [...trainSim.trades, ...valSim.trades, ...oosSim.trades];

  return {
    id: runId,
    strategyId: params.strategy.id,
    strategyName: params.strategy.name,
    symbol: params.symbol.toUpperCase(),
    timeframe: params.timeframe,
    initialCapital: params.initialCapital,
    feeRateBps: params.feeRateBps,
    slippageBps: params.slippageBps,
    fundingRatePer8hBps: params.fundingRatePer8hBps,
    executionDelayBars,
    partialFillAssumptionRatio,
    assumptionNote: `Zero-lookahead next-bar-open simulation (delay=${executionDelayBars} bars, fill=${Math.round(fillRatio * 100)}%, fee=${params.feeRateBps}bps/side, slippage=${params.slippageBps}bps/side, conservative SL-before-TP ordering).`,
    trainRatio,
    validationRatio,
    inSampleMetrics: trainSim.metrics,
    validationMetrics: valSim.metrics,
    outOfSampleMetrics: oosSim.metrics,
    walkForwardWindows: wfWindows,
    equityCurve: combinedCurve,
    trades: allTrades,
    createdAt: new Date().toISOString(),
  };
}
