import crypto from 'crypto';
import { EventEmitter } from 'events';
import {
  DEFAULT_EXCHANGE_ID,
  type Timeframe,
} from '../../shared/constants/trading.ts';
import type {
  ActiveAutonomousTradeTracker,
  AutonomousActivityEvent,
  AutonomousSessionConfig,
  AutonomousSessionState,
  AutonomousState,
  CalibratedPredictionResult,
  ClosedTradeRecord,
  FxRateQuote,
  MarketAnalysisReport,
  ProductSpec,
  ProfitTargetPlan,
} from '../../shared/types/trading.ts';
import type { GeminiMarketAnalyzer } from '../ai/geminiAnalyzer.ts';
import type { MarketAnalysisEngine } from '../analysis/marketAnalysisEngine.ts';
import { getAppConfig, isAllowedTestnetUrl } from '../config/env.ts';
import type { DurableTradingStore } from '../database/store.ts';
import type { DeltaExchangeClient } from '../exchange/exchangeClient.ts';
import type { FxRateService } from '../exchange/fxRateService.ts';
import type { DemoExecutionEngine } from '../execution/engine.ts';
import { extractFeatureVectorAt } from '../features/pipeline.ts';
import { computeIndicatorSeriesCached } from '../indicators/cachedIndicators.ts';
import type { HistoricalBackfillService } from '../market-data/backfill.ts';
import type { MarketDataEngine } from '../market-data/engine.ts';
import type { SystemMonitor } from '../monitoring/logger.ts';
import type { PortfolioManager } from '../portfolio/manager.ts';
import type { CalibratedPredictionEngine } from '../prediction/calibratedModel.ts';
import {
  calculateProfitTargetPlan,
  computeContractGrossPnlUsd,
  computeContractNotionalUsd,
  roundFixed,
  roundToTick,
} from '../profit-target/engine.ts';
import { StrategyResearchEngine } from '../research/strategyResearchEngine.ts';
import type { RiskEngine } from '../risk/engine.ts';

export interface PreviewTargetResponse {
  fxQuote: FxRateQuote;
  analysis: MarketAnalysisReport;
  plan: ProfitTargetPlan;
  prediction: CalibratedPredictionResult | null;
}

export class AutonomousOrchestrator extends EventEmitter {
  private readonly store: DurableTradingStore;
  private readonly exchange: DeltaExchangeClient;
  private readonly marketData: MarketDataEngine;
  private readonly backfill: HistoricalBackfillService;
  private readonly analysisEngine: MarketAnalysisEngine;
  private readonly predictionEngine: CalibratedPredictionEngine;
  private readonly fxService: FxRateService;
  private readonly riskEngine: RiskEngine;
  private readonly portfolio: PortfolioManager;
  private readonly execution: DemoExecutionEngine;
  private readonly analyzer: GeminiMarketAnalyzer;
  private readonly monitor: SystemMonitor;
  private readonly researchEngine: StrategyResearchEngine;
  private readonly loopIntervalMs: number;
  private readonly ownerUid: string | null;
  private readonly exchangeId: string;
  private readonly accountId: string | null;

  private loopTimer: NodeJS.Timeout | null = null;
  private cycleRunning = false;
  private lastWaitLogKey = '';

  constructor(params: {
    store: DurableTradingStore;
    exchange: DeltaExchangeClient;
    marketData: MarketDataEngine;
    backfill: HistoricalBackfillService;
    analysisEngine: MarketAnalysisEngine;
    predictionEngine: CalibratedPredictionEngine;
    fxService: FxRateService;
    riskEngine: RiskEngine;
    portfolio: PortfolioManager;
    execution: DemoExecutionEngine;
    analyzer: GeminiMarketAnalyzer;
    monitor: SystemMonitor;
    loopIntervalMs?: number;
    ownerUid?: string | null;
    exchangeId?: string;
    accountId?: string | null;
  }) {
    super();
    this.store = params.store;
    this.exchange = params.exchange;
    this.marketData = params.marketData;
    this.backfill = params.backfill;
    this.analysisEngine = params.analysisEngine;
    this.predictionEngine = params.predictionEngine;
    this.fxService = params.fxService;
    this.riskEngine = params.riskEngine;
    this.portfolio = params.portfolio;
    this.execution = params.execution;
    this.analyzer = params.analyzer;
    this.monitor = params.monitor;
    this.researchEngine = new StrategyResearchEngine(this.store);
    this.loopIntervalMs = params.loopIntervalMs ?? 10_000;
    this.ownerUid = params.ownerUid ?? null;
    this.exchangeId = params.exchangeId ?? DEFAULT_EXCHANGE_ID;
    this.accountId = params.accountId ?? null;
  }

  public getSession(): AutonomousSessionState {
    return this.store.getAutonomousSession();
  }

  private updateSession(
    patch: Partial<AutonomousSessionState>,
    syncImmediate = false
  ): AutonomousSessionState {
    const prev = this.store.getAutonomousSession();
    const next: AutonomousSessionState = {
      ...prev,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    this.store.setAutonomousSession(next, syncImmediate);
    this.emit('session', next);
    return next;
  }

  private transition(
    state: AutonomousState,
    statusMessage: string,
    patch: Partial<AutonomousSessionState> = {},
    syncImmediate = false
  ): AutonomousSessionState {
    return this.updateSession(
      {
        ...patch,
        state,
        statusMessage,
      },
      syncImmediate
    );
  }

  private logActivity(
    level: AutonomousActivityEvent['level'],
    title: string,
    detail: string,
    symbol?: string
  ): void {
    const session = this.getSession();
    const event: AutonomousActivityEvent = {
      id: `act_${crypto.randomUUID()}`,
      sessionId: session.sessionId || 'system',
      state: session.state,
      level,
      title,
      detail,
      symbol,
      timestamp: new Date().toISOString(),
    };
    this.store.addAutonomousActivity(event);
    this.emit('activity', event);
  }

  private startLoop(): void {
    this.stopLoop();
    this.loopTimer = setInterval(() => {
      void this.runCycle();
    }, this.loopIntervalMs);
    if (typeof this.loopTimer.unref === 'function') {
      this.loopTimer.unref();
    }
  }

  private stopLoop(): void {
    if (this.loopTimer) {
      clearInterval(this.loopTimer);
      this.loopTimer = null;
    }
  }

  public handleProcessShutdown(): void {
    this.stopLoop();
    this.exchange.setDemoExecutionEnabled(false);
    this.store.saveSync();
  }

  private recordRejectedAttempt(reason: string, symbol?: string): void {
    const prev = this.getSession();
    const nowIso = new Date().toISOString();
    this.updateSession({
      rejectedAttemptsCount: prev.rejectedAttemptsCount + 1,
      lastRejectedAttempt: { reason, timestamp: nowIso },
      waitingReason: reason,
    });
    this.logActivity('WARN', 'Attempt Rejected (Not Counted)', reason, symbol);
  }

  private async resolveVerifiedFxRate(fallback?: number): Promise<{ rate: number; verified: boolean }> {
    const session = this.getSession();
    const fxQuote = await this.fxService.getUsdToInrRate().catch(() => null);
    if (fxQuote && fxQuote.verified && !fxQuote.isStale && fxQuote.rate > 0) {
      return { rate: fxQuote.rate, verified: true };
    }
    const candidate =
      (fallback && fallback > 0 ? fallback : undefined) ??
      session.activeTrade?.fxRateUsdToInr ??
      session.lastTargetPlan?.fxRateUsdToInr ??
      0;
    return { rate: candidate, verified: false };
  }

  private deriveRecoveryBrackets(symbol: string, side: 'long' | 'short', refPrice: number): {
    sl: number;
    tp: number;
  } {
    const product = this.marketData.getProduct(symbol);
    const tick = product?.tickSize && product.tickSize > 0 ? product.tickSize : 0.01;
    const candles = this.marketData.getConfirmedCandles(symbol, '15m', 60);
    const ind = candles.length >= 20 ? computeIndicatorSeriesCached(symbol, '15m', candles) : [];
    const atr14 = ind.length > 0 ? ind[ind.length - 1]?.atr14 : null;
    const slDist =
      atr14 && atr14 > 0 ? Math.max(atr14 * 1.6, refPrice * 0.005) : refPrice * 0.01;
    const tpDist = Math.max(slDist * 1.5, refPrice * 0.008);

    const rawSl = side === 'long' ? refPrice - slDist : refPrice + slDist;
    const rawTp = side === 'long' ? refPrice + tpDist : Math.max(tick, refPrice - tpDist);
    return {
      sl: roundToTick(Math.max(tick, rawSl), tick),
      tp: roundToTick(Math.max(tick, rawTp), tick),
    };
  }

  private findMatchingCloseFill(
    fills: Array<Record<string, unknown>>,
    tracker: ActiveAutonomousTradeTracker
  ): Record<string, unknown> | undefined {
    const symbol = tracker.symbol.toUpperCase();
    const openedMs = new Date(tracker.openedAt).getTime();
    return fills.find((f) => {
      const fillSym = String(f.product_symbol ?? f.symbol ?? '').toUpperCase();
      if (fillSym && fillSym !== symbol) return false;
      const fillOrderId = f.order_id !== undefined ? String(f.order_id) : '';
      const fillClientId = f.client_order_id !== undefined ? String(f.client_order_id) : '';
      if (fillOrderId && fillOrderId === tracker.entryOrderId) return false;
      if (fillClientId && fillClientId === tracker.entryClientOrderId) return false;

      const rawTs = f.created_at ?? f.timestamp;
      if (rawTs !== undefined && rawTs !== null) {
        const tsMs =
          typeof rawTs === 'number'
            ? rawTs > 1e12
              ? rawTs
              : rawTs * 1000
            : new Date(String(rawTs)).getTime();
        if (Number.isFinite(tsMs) && Number.isFinite(openedMs) && tsMs < openedMs - 5000) {
          return false;
        }
      }
      return fillSym === symbol;
    });
  }

  private computeTradeRealizedCostsAndPnl(params: {
    symbol: string;
    side: 'long' | 'short';
    quantity: number;
    entryPrice: number;
    exitPrice: number;
    entryFeesUsd: number;
    exitFeesUsd: number;
    fxRate: number;
    openedAt: string;
    slippageBps?: number;
    exchangeRealizedPnlUsd?: number | null;
  }): {
    grossPnlUsd: number;
    feesPaidUsd: number;
    slippagePaidUsd: number;
    fundingPaidUsd: number;
    netPnlUsd: number;
    netPnlInr: number;
  } {
    const product = this.marketData.getProduct(params.symbol);
    const cv = product?.contractValue ?? 1;
    const rawGross = computeContractGrossPnlUsd({
      contractType: product?.contractType ?? 'perpetual_futures',
      settlingAsset: product?.settlingAsset ?? 'USD',
      underlyingAsset: product?.underlyingAsset ?? params.symbol.replace(/USD.*/, ''),
      contractValue: cv,
      side: params.side === 'long' ? 'buy' : 'sell',
      quantity: params.quantity,
      entryPrice: params.entryPrice,
      exitPrice: params.exitPrice,
    });

    const grossPnlUsd =
      typeof params.exchangeRealizedPnlUsd === 'number' &&
      Number.isFinite(params.exchangeRealizedPnlUsd) &&
      Math.abs(params.exchangeRealizedPnlUsd) > 0
        ? params.exchangeRealizedPnlUsd
        : rawGross;

    const feesPaidUsd = Math.max(0, params.entryFeesUsd + params.exitFeesUsd);
    const exitNotional = product && product.contractValue > 0
      ? computeContractNotionalUsd({
          contractType: product.contractType,
          settlingAsset: product.settlingAsset,
          underlyingAsset: product.underlyingAsset,
          contractValue: product.contractValue,
          quantity: params.quantity,
          price: params.exitPrice,
        })
      : params.quantity * cv * params.exitPrice;

    const slippagePaidUsd = exitNotional * ((params.slippageBps ?? 2) / 10000);
    const durationHours = Math.max(0, (Date.now() - new Date(params.openedAt).getTime()) / 3_600_000);
    const ticker = this.marketData.getTicker(params.symbol);
    const rawFundingRate = ticker?.fundingRate ?? 0;
    // Positive fundingRate: longs pay (+cost), shorts receive (-cost)
    const signedFundingFactor = params.side === 'long' ? rawFundingRate : -rawFundingRate;
    const fundingPaidUsd = exitNotional * signedFundingFactor * (durationHours / 8);

    const netPnlUsd = grossPnlUsd - feesPaidUsd - fundingPaidUsd;
    const netPnlInr = params.fxRate > 0 ? netPnlUsd * params.fxRate : 0;

    return {
      grossPnlUsd: roundFixed(grossPnlUsd, 4),
      feesPaidUsd: roundFixed(feesPaidUsd, 4),
      slippagePaidUsd: roundFixed(slippagePaidUsd, 4),
      fundingPaidUsd: roundFixed(fundingPaidUsd, 4),
      netPnlUsd: roundFixed(netPnlUsd, 4),
      netPnlInr: roundFixed(netPnlInr, 2),
    };
  }

  private async finalizeClosedTrade(params: {
    activeTrade: ActiveAutonomousTradeTracker;
    exitOrderId?: string;
    exitPrice: number;
    exitFeesUsd: number;
    exitReason: ClosedTradeRecord['exitReason'];
    exchangeRealizedPnlUsd?: number | null;
    verifiedByExchange: boolean;
  }): Promise<ClosedTradeRecord> {
    const session = this.getSession();
    const closedAt = new Date().toISOString();
    const durationSeconds = Math.max(
      1,
      Math.round((new Date(closedAt).getTime() - new Date(params.activeTrade.openedAt).getTime()) / 1000)
    );

    const { rate: fxRate } = await this.resolveVerifiedFxRate(params.activeTrade.fxRateUsdToInr);

    const pnl = this.computeTradeRealizedCostsAndPnl({
      symbol: params.activeTrade.symbol,
      side: params.activeTrade.side,
      quantity: params.activeTrade.quantity,
      entryPrice: params.activeTrade.entryPrice,
      exitPrice: params.exitPrice,
      entryFeesUsd: params.activeTrade.entryFeesUsd,
      exitFeesUsd: params.exitFeesUsd,
      fxRate,
      openedAt: params.activeTrade.openedAt,
      exchangeRealizedPnlUsd: params.exchangeRealizedPnlUsd,
    });

    const targetInr = session.config.targetNetProfitInr;
    const targetMet = targetInr > 0 && pnl.netPnlInr >= targetInr;

    const record: ClosedTradeRecord = {
      id: params.activeTrade.tradeId,
      sessionId: session.sessionId || 'recovered',
      exchangeId: session.exchangeId || session.config.exchangeId || this.exchangeId,
      accountId: session.accountId || session.config.accountId || this.accountId || undefined,
      symbol: params.activeTrade.symbol,
      side: params.activeTrade.side,
      quantity: params.activeTrade.quantity,
      entryOrderId: params.activeTrade.entryOrderId,
      exitOrderId: params.exitOrderId,
      entryPrice: params.activeTrade.entryPrice,
      exitPrice: params.exitPrice,
      predictedProfitInr: params.activeTrade.predictedProfitInr,
      expectedProfitInr: params.activeTrade.expectedNetProfitInr,
      targetNetProfitInr: targetInr,
      targetMet,
      realizedGrossPnlUsd: pnl.grossPnlUsd,
      feesPaidUsd: pnl.feesPaidUsd,
      slippagePaidUsd: pnl.slippagePaidUsd,
      fundingPaidUsd: pnl.fundingPaidUsd,
      realizedNetPnlUsd: pnl.netPnlUsd,
      realizedNetPnlInr: pnl.netPnlInr,
      fxRateUsdToInr: fxRate,
      exitReason: params.exitReason,
      strategyId: params.activeTrade.strategyId,
      regimeAtEntry: params.activeTrade.regimeAtEntry,
      modelVersionAtEntry: params.activeTrade.modelVersionAtEntry,
      calibratedProbAtEntry: params.activeTrade.calibratedProbAtEntry,
      implementationShortfallBps: params.activeTrade.implementationShortfallBps,
      orderTypeUsed: params.activeTrade.orderTypeUsed,
      openedAt: params.activeTrade.openedAt,
      closedAt,
      durationSeconds,
      verifiedByExchange: params.verifiedByExchange,
    };

    this.store.addClosedTrade(record);
    this.researchEngine.recordPostTradeAttribution(record);
    this.emit('trade_closed', record);

    const won = record.realizedNetPnlUsd > 0;
    const completedTradesCount = session.completedTradesCount + 1;
    const winningTradesCount = session.winningTradesCount + (won ? 1 : 0);
    const targetMetTradesCount = (session.targetMetTradesCount ?? 0) + (targetMet ? 1 : 0);
    const losingTradesCount = session.losingTradesCount + (won ? 0 : 1);
    const consecutiveLosses = won ? 0 : session.consecutiveLosses + 1;

    this.updateSession(
      {
        completedTradesCount,
        winningTradesCount,
        targetMetTradesCount,
        losingTradesCount,
        consecutiveLosses,
        realizedGrossPnlUsd: roundFixed(session.realizedGrossPnlUsd + record.realizedGrossPnlUsd, 4),
        realizedNetPnlUsd: roundFixed(session.realizedNetPnlUsd + record.realizedNetPnlUsd, 4),
        realizedNetPnlInr: roundFixed(session.realizedNetPnlInr + record.realizedNetPnlInr, 2),
        totalFeesPaidUsd: roundFixed(session.totalFeesPaidUsd + record.feesPaidUsd, 4),
        activeTrade: null,
        lastSuccessfulTrade: record,
      },
      true
    );

    this.logActivity(
      won ? 'SUCCESS' : 'WARN',
      `Trade Closed (${record.exitReason})`,
      `${record.symbol} ${record.side.toUpperCase()} x${record.quantity} @ $${record.exitPrice.toFixed(2)} | Net: $${record.realizedNetPnlUsd.toFixed(3)} (₹${record.realizedNetPnlInr.toFixed(2)}) | Target ${targetMet ? 'MET' : 'MISSED'}`,
      record.symbol
    );

    return record;
  }

  public async recoverOnStartup(): Promise<AutonomousSessionState> {
    const session = this.getSession();
    const activeStates: AutonomousState[] = [
      'INITIALIZING',
      'CONNECTING',
      'READY',
      'ANALYSING',
      'OPPORTUNITY_FOUND',
      'RISK_VALIDATION',
      'ORDER_PENDING',
      'POSITION_OPEN',
      'EXIT_PENDING',
      'RECONCILING',
    ];
    const pauseSupervising = session.state === 'PAUSED' && Boolean(session.activeTrade);

    if (!activeStates.includes(session.state) && !pauseSupervising) {
      this.exchange.setDemoExecutionEnabled(false);
      return session;
    }

    this.transition(
      'RECONCILING',
      'Recovering autonomous session after server restart...',
      {},
      true
    );
    this.logActivity(
      'WARN',
      'Startup Crash Recovery',
      `Persisted state was ${session.state}; reconciling orders and positions with Delta India Testnet.`,
      session.config.symbol
    );

    const mon = this.monitor.getStatus();
    const diag = await this.exchange.verifyConnectionStatus({
      force: true,
      publicRestHealthy: mon.restApiStatus === 'healthy',
      publicRestDegraded: mon.restApiStatus === 'degraded',
      publicWsStatus: mon.wsStatus,
      orderExecutionEnabled: false,
    });
    this.monitor.syncDeltaConnectivityDiagnostic(diag);

    if (!diag.privateAccountApiConnected || !isAllowedTestnetUrl(this.exchange.rest.getBaseUrl())) {
      this.exchange.setDemoExecutionEnabled(false);
      return this.transition(
        'PAUSED',
        'Recovery paused: Delta India Testnet private account connectivity could not be verified.',
        {
          isPauseSupervisingPosition: false,
          waitingReason: diag.message,
        },
        true
      );
    }

    await this.execution.reconcileOpenOrders();
    await this.portfolio.reconcile();
    const openPositions = this.portfolio.getOpenPositions();
    const matchingPos = openPositions.find(
      (p) => p.symbol.toUpperCase() === session.config.symbol.toUpperCase()
    );

    if (matchingPos) {
      this.exchange.setDemoExecutionEnabled(true);
      const tracked = session.activeTrade;
      let restoredTracker: ActiveAutonomousTradeTracker;

      if (tracked) {
        restoredTracker = {
          ...tracked,
          quantity: matchingPos.size,
          recoveredFromExchange: true,
        };
      } else {
        const ticker = this.marketData.getTicker(matchingPos.symbol);
        const refPrice = ticker?.markPrice || matchingPos.markPrice || matchingPos.entryPrice;
        const { sl, tp } = this.deriveRecoveryBrackets(matchingPos.symbol, matchingPos.side, refPrice);
        const { rate: fxRate } = await this.resolveVerifiedFxRate();
        const product = this.marketData.getProduct(matchingPos.symbol);
        const entryNotional =
          product && product.contractValue > 0
            ? computeContractNotionalUsd({
                contractType: product.contractType,
                settlingAsset: product.settlingAsset,
                underlyingAsset: product.underlyingAsset,
                contractValue: product.contractValue,
                quantity: matchingPos.size,
                price: matchingPos.entryPrice,
              })
            : 0;
        const estEntryFees = product ? roundFixed(entryNotional * product.takerFeeRate, 6) : 0;

        restoredTracker = {
          tradeId: `trd_rec_${crypto.randomUUID()}`,
          symbol: matchingPos.symbol,
          side: matchingPos.side,
          quantity: matchingPos.size,
          entryOrderId: 'reconciled_exchange_position',
          entryClientOrderId: 'reconciled_exchange_position',
          entryPrice: matchingPos.entryPrice,
          stopLossPrice: sl,
          takeProfitPrice: tp,
          expectedNetProfitUsd:
            fxRate > 0 ? roundFixed(session.config.targetNetProfitInr / fxRate, 3) : 0,
          expectedNetProfitInr: session.config.targetNetProfitInr,
          predictedProfitInr: null,
          fxRateUsdToInr: fxRate,
          entryFeesUsd: estEntryFees,
          openedAt: new Date().toISOString(),
          verifiedOpen: true,
          protectionMode: 'server_supervised_reduce_only',
          recoveredFromExchange: true,
        };
      }

      const nextState = this.transition(
        pauseSupervising ? 'PAUSED' : 'POSITION_OPEN',
        `Recovered open ${matchingPos.side.toUpperCase()} position on ${matchingPos.symbol} (x${matchingPos.size}); resuming SL/TP protection.`,
        {
          activeTrade: restoredTracker,
          isPauseSupervisingPosition: pauseSupervising,
          waitingReason: pauseSupervising
            ? 'Paused (no new entries) while supervising recovered SL/TP protection.'
            : 'Monitoring recovered open position.',
        },
        true
      );
      this.startLoop();
      return nextState;
    }

    if (session.activeTrade) {
      const fills = await this.exchange.orders.fetchFills(40).catch(() => []);
      const closeFill = this.findMatchingCloseFill(fills, session.activeTrade);
      const ticker = this.marketData.getTicker(session.activeTrade.symbol);
      const exitPrice =
        Number(closeFill?.price ?? 0) || ticker?.markPrice || session.activeTrade.entryPrice;
      const exitFees = Math.abs(Number(closeFill?.commission ?? 0) || 0);
      const rpnl =
        closeFill?.realized_pnl !== undefined ? Number(closeFill.realized_pnl) : null;

      await this.finalizeClosedTrade({
        activeTrade: session.activeTrade,
        exitOrderId: closeFill?.order_id ? String(closeFill.order_id) : undefined,
        exitPrice,
        exitFeesUsd: exitFees,
        exitReason: 'reconciled_close',
        exchangeRealizedPnlUsd: Number.isFinite(rpnl ?? NaN) ? rpnl : null,
        verifiedByExchange: Boolean(closeFill),
      });
    }

    this.exchange.setDemoExecutionEnabled(false);
    const updated = this.getSession();
    if (updated.completedTradesCount >= updated.config.maxTrades) {
      return this.transition(
        'STOPPED',
        `Recovery complete: session reached ${updated.completedTradesCount}/${updated.config.maxTrades} trades.`,
        {
          isPauseSupervisingPosition: false,
          stoppedAt: new Date().toISOString(),
          waitingReason: 'Session trade limit reached.',
        },
        true
      );
    }

    return this.transition(
      'PAUSED',
      'Recovered safely from restart with no duplicate orders. Press Start to resume.',
      {
        isPauseSupervisingPosition: false,
        waitingReason: 'Paused safely after restart reconciliation.',
      },
      true
    );
  }

  public async previewTarget(input: {
    symbol: string;
    targetNetProfitInr: number;
    leverage?: number;
    side?: 'buy' | 'sell';
  }): Promise<PreviewTargetResponse> {
    const symbol = input.symbol.toUpperCase();
    const fxQuote = await this.fxService.getUsdToInrRate();
    const effRisk = this.riskEngine.getAutonomousEffectiveConfig();
    const leverage = Math.min(effRisk.maxLeverage, Math.max(1, input.leverage ?? 1));

    if (!this.marketData.getProduct(symbol) || !this.marketData.getTicker(symbol)) {
      const [products, tickers] = await Promise.all([
        this.exchange.marketData.fetchProducts().catch(() => []),
        this.exchange.marketData.fetchTickers().catch(() => []),
      ]);
      if (products.length > 0) this.marketData.ingestProducts(products);
      for (const t of tickers) this.marketData.ingestTicker(t);
    }

    const analysis = this.analysisEngine.analyzeSymbol(symbol, effRisk, {
      fxRateUsdToInr: fxQuote.rate,
      targetNetProfitInr: input.targetNetProfitInr,
    });
    const product = this.marketData.getProduct(symbol);
    const ticker = this.marketData.getTicker(symbol);
    const entryPrice = analysis.entryPrice ?? ticker?.markPrice ?? ticker?.lastPrice ?? 0;
    const side: 'buy' | 'sell' =
      analysis.decision === 'SELL'
        ? 'sell'
        : analysis.decision === 'BUY'
          ? 'buy'
          : input.side ?? 'buy';

    const candles15m = this.marketData.getConfirmedCandles(symbol, '15m', 200);
    const ind15m = candles15m.length >= 20 ? computeIndicatorSeriesCached(symbol, '15m', candles15m) : [];
    const lastInd = ind15m.length > 0 ? ind15m[ind15m.length - 1] : null;
    const atr14 = lastInd?.atr14 ?? (entryPrice > 0 ? entryPrice * 0.008 : 0);

    const tickSize = product && product.tickSize > 0 ? product.tickSize : 0.01;
    const slDistance =
      analysis.stopLoss && entryPrice > 0
        ? Math.abs(entryPrice - analysis.stopLoss)
        : Math.max(atr14 * 1.6, entryPrice * 0.004);
    const stopLossPrice =
      entryPrice > 0 && slDistance > 0
        ? roundToTick(
            side === 'buy' ? Math.max(tickSize, entryPrice - slDistance) : entryPrice + slDistance,
            tickSize
          )
        : 0;

    const portfolio = this.portfolio.getSummary();
    const equityUsd = portfolio.totalEquity ?? 1000;
    const availableUsd = portfolio.availableBalance ?? 1000;

    // Never fabricate a fallback ProductSpec — calculateProfitTargetPlan explicitly fails closed if missing
    const plan = calculateProfitTargetPlan({
      symbol,
      side,
      targetNetProfitInr: input.targetNetProfitInr,
      fxQuote,
      product: product as ProductSpec,
      entryPrice,
      stopLossPrice,
      accountEquityUsd: equityUsd,
      availableBalanceUsd: availableUsd,
      currentExposureUsd: portfolio.totalExposureUsd,
      leverage,
      riskConfig: effRisk,
      orderType: 'market_order',
      orderBook: this.marketData.getOrderBook(symbol),
      orderBookDepth: this.marketData.getOrderBookDepth(symbol),
      atr14,
      fundingRatePer8h: ticker?.fundingRate ?? 0,
    });

    let prediction: CalibratedPredictionResult | null = null;
    if (candles15m.length >= 50 && entryPrice > 0 && plan.feasible) {
      prediction = this.predictionEngine.predictSetup({
        symbol,
        timeframe: '15m',
        side,
        candles: candles15m,
        entryPrice,
        stopLossPrice: plan.stopLossPrice,
        takeProfitPrice: plan.takeProfitPrice,
      });
    }

    return { fxQuote, analysis, plan, prediction };
  }

  public async startSession(input: {
    exchangeId?: string;
    accountId?: string;
    symbol: string;
    targetNetProfitInr: number;
    maxTrades: number;
    leverage?: number;
    allowAiAdvisory?: boolean;
  }): Promise<AutonomousSessionState> {
    const current = this.getSession();
    if (
      !['STOPPED', 'PAUSED', 'ERROR', 'EMERGENCY_STOP'].includes(current.state)
    ) {
      throw new Error(`Cannot start session while engine is already ${current.state}.`);
    }

    const appCfg = getAppConfig();
    if (appCfg.tradingMode !== 'DEMO') {
      throw new Error('Autonomous engine is strictly locked to TRADING_MODE=DEMO.');
    }
    if (!isAllowedTestnetUrl(this.exchange.rest.getBaseUrl())) {
      throw new Error('Blocked non-testnet Delta Exchange URL. Production trading is disabled.');
    }

    if (this.riskEngine.getConfig().killSwitchActive) {
      throw new Error('Emergency kill switch is active. Reset kill switch before starting.');
    }

    const effRisk = this.riskEngine.getAutonomousEffectiveConfig();
    const resolvedExchangeId = input.exchangeId || this.exchangeId || DEFAULT_EXCHANGE_ID;
    const resolvedAccountId = input.accountId || this.accountId || undefined;
    const config: AutonomousSessionConfig = {
      exchangeId: resolvedExchangeId,
      accountId: resolvedAccountId,
      symbol: input.symbol.toUpperCase(),
      targetNetProfitInr: input.targetNetProfitInr,
      maxTrades: input.maxTrades,
      leverage: Math.min(effRisk.maxLeverage, Math.max(1, input.leverage ?? 1)),
      allowAiAdvisory: input.allowAiAdvisory ?? true,
    };

    const sessionId = `ses_${crypto.randomUUID().slice(0, 12)}`;
    const nowIso = new Date().toISOString();

    this.transition(
      'INITIALIZING',
      `Initializing autonomous DEMO session for ${config.symbol} (Target ₹${config.targetNetProfitInr}/trade, Max ${config.maxTrades} trades)...`,
      {
        sessionId,
        ownerUid: this.ownerUid,
        exchangeId: resolvedExchangeId,
        accountId: resolvedAccountId ?? null,
        config,
        tradingMode: 'DEMO',
        startedAt: nowIso,
        stoppedAt: null,
        completedTradesCount: 0,
        winningTradesCount: 0,
        targetMetTradesCount: 0,
        losingTradesCount: 0,
        rejectedAttemptsCount: 0,
        consecutiveLosses: 0,
        realizedGrossPnlUsd: 0,
        realizedNetPnlUsd: 0,
        realizedNetPnlInr: 0,
        totalFeesPaidUsd: 0,
        maxDrawdownPct: 0,
        isPauseSupervisingPosition: false,
        emergencyFlattenIncomplete: false,
        remainingOpenPositionsCount: 0,
        activeTrade: null,
        lastRejectedAttempt: null,
        lastTargetPlan: null,
        lastAnalysis: null,
        lastPrediction: null,
      },
      true
    );
    this.logActivity(
      'INFO',
      'Session Initializing',
      `Exchange=${resolvedExchangeId}, Symbol=${config.symbol}, Target=₹${config.targetNetProfitInr}/trade, MaxTrades=${config.maxTrades}, Leverage=${config.leverage}x`,
      config.symbol
    );

    this.transition('CONNECTING', 'Verifying Demo account credentials, FX rate & live instrument metadata...');
    const mon = this.monitor.getStatus();
    const diag = await this.exchange.verifyConnectionStatus({
      force: true,
      publicRestHealthy: mon.restApiStatus === 'healthy',
      publicRestDegraded: mon.restApiStatus === 'degraded',
      publicWsStatus: mon.wsStatus,
      orderExecutionEnabled: false,
    });
    this.monitor.syncDeltaConnectivityDiagnostic(diag);

    if (!diag.privateAccountApiConnected) {
      this.exchange.setDemoExecutionEnabled(false);
      const errMsg = diag.message || 'Demo private account API disconnected.';
      this.transition('ERROR', errMsg, { waitingReason: errMsg }, true);
      this.logActivity('ERROR', 'Testnet Auth Failed', errMsg, config.symbol);
      throw new Error(errMsg);
    }

    // Load fresh tickers/products & backfill timeframes for selected symbol if sparse
    if (!this.marketData.getProduct(config.symbol) || !this.marketData.getTicker(config.symbol)) {
      const [products, tickers] = await Promise.all([
        this.exchange.marketData.fetchProducts().catch(() => []),
        this.exchange.marketData.fetchTickers().catch(() => []),
      ]);
      if (products.length > 0) this.marketData.ingestProducts(products);
      for (const t of tickers) this.marketData.ingestTicker(t);
    }

    const product = this.marketData.getProduct(config.symbol);
    if (
      !product ||
      product.state.toLowerCase() !== 'live' ||
      product.contractValue <= 0 ||
      product.tickSize <= 0
    ) {
      const msg = `Selected instrument "${config.symbol}" is missing verified live contract metadata on ${resolvedExchangeId}.`;
      this.transition('ERROR', msg, { waitingReason: msg }, true);
      this.logActivity('ERROR', 'Invalid Instrument', msg, config.symbol);
      throw new Error(msg);
    }

    const neededTfs: Timeframe[] = ['15m', '1h', '4h'];
    for (const tf of neededTfs) {
      if (this.marketData.getCandles(config.symbol, tf, 60).length < 40) {
        await this.backfill.backfillSeries(config.symbol, tf, 300).catch(() => undefined);
      }
    }

    if (!this.marketData.getOrderBookDepth(config.symbol)) {
      const depthRes = await this.exchange.marketData
        .fetchOrderBookDepth(config.symbol, product.contractValue)
        .catch(() => null);
      if (depthRes) {
        this.marketData.ingestOrderBookDepth(depthRes.depth);
        this.marketData.ingestOrderBook(depthRes.l1);
      }
    }

    const portfolio = await this.portfolio.reconcile();
    if (
      portfolio.totalEquity === null ||
      portfolio.availableBalance === null ||
      portfolio.availableBalance <= 0
    ) {
      const msg = 'Demo account equity or available margin is zero/unavailable.';
      this.transition('ERROR', msg, { waitingReason: msg }, true);
      this.logActivity('ERROR', 'Balance Unavailable', msg, config.symbol);
      throw new Error(msg);
    }

    const fxQuote = await this.fxService.getUsdToInrRate();
    if (!fxQuote.verified || fxQuote.isStale) {
      const msg = fxQuote.warning || 'Verified USD/INR exchange rate is unavailable.';
      this.transition('ERROR', msg, { waitingReason: msg }, true);
      this.logActivity('ERROR', 'FX Verification Failed', msg, config.symbol);
      throw new Error(msg);
    }

    const preview = await this.previewTarget({
      symbol: config.symbol,
      targetNetProfitInr: config.targetNetProfitInr,
      leverage: config.leverage,
    });
    if (!preview.plan.feasible) {
      this.exchange.setDemoExecutionEnabled(false);
      this.transition(
        'STOPPED',
        preview.plan.reason,
        {
          stoppedAt: new Date().toISOString(),
          lastTargetPlan: preview.plan,
          lastAnalysis: preview.analysis,
          waitingReason: preview.plan.reason,
        },
        true
      );
      this.logActivity('WARN', 'Target Unavailable', preview.plan.reason, config.symbol);
      throw new Error(preview.plan.reason);
    }

    const armed = this.exchange.setDemoExecutionEnabled(true);
    if (!armed) {
      throw new Error('Failed to arm Testnet-only DEMO order execution.');
    }

    const ready = this.transition(
      'READY',
      `Active on ${config.symbol} (TRADING_MODE=DEMO). Monitoring multi-timeframe regime & setups.`,
      {
        startBalanceUsd: portfolio.availableBalance,
        startEquityUsd: portfolio.totalEquity,
        peakEquityUsd: portfolio.totalEquity,
        lastTargetPlan: preview.plan,
        lastAnalysis: preview.analysis,
        lastPrediction: preview.prediction,
        waitingReason: preview.analysis.waitingReason,
      },
      true
    );
    this.logActivity(
      'SUCCESS',
      'Autonomous Engine Started',
      `Monitoring ${config.symbol} | Balance=$${portfolio.availableBalance.toFixed(2)} | Plan Qty=${preview.plan.quantity}, Est Net=₹${preview.plan.estimatedNetProfitInr.toFixed(2)}`,
      config.symbol
    );

    this.startLoop();
    return ready;
  }

  public async pauseSession(): Promise<AutonomousSessionState> {
    const cur = this.getSession();
    if (cur.activeTrade) {
      // Keep the supervision loop active strictly to protect SL/TP on the open trade while halting new entries
      this.startLoop();
      const paused = this.transition(
        'PAUSED',
        `Paused new entries; continuing server-supervised SL/TP protection for open ${cur.activeTrade.symbol} position.`,
        {
          isPauseSupervisingPosition: true,
          waitingReason: 'Session paused for new entries. Open trade remains protected until SL/TP closes.',
        },
        true
      );
      this.logActivity(
        'WARN',
        'Session Paused (Supervising Open Trade)',
        `New entries halted; supervising open ${cur.activeTrade.symbol} SL/TP until exit.`,
        cur.config.symbol
      );
      return paused;
    }

    this.stopLoop();
    this.exchange.setDemoExecutionEnabled(false);
    const paused = this.transition(
      'PAUSED',
      'Autonomous session paused by operator.',
      {
        isPauseSupervisingPosition: false,
        waitingReason: 'Session paused. New entries halted.',
      },
      true
    );
    this.logActivity('INFO', 'Session Paused', 'Operator paused autonomous loop.', cur.config.symbol);
    return paused;
  }

  public async stopSession(closeOpenPosition = true): Promise<AutonomousSessionState> {
    this.stopLoop();
    const cur = this.getSession();
    let closeWarning: string | null = null;

    if (closeOpenPosition) {
      await this.portfolio.reconcile().catch(() => undefined);
      const openPos = this.portfolio
        .getOpenPositions()
        .find((p) => p.symbol.toUpperCase() === cur.config.symbol.toUpperCase());

      if (openPos && this.exchange.isOrderExecutionEnabled()) {
        try {
          this.transition('EXIT_PENDING', `Closing open ${openPos.symbol} position on Stop...`);
          const closeRes = await this.execution.closePositionSafely({
            symbol: openPos.symbol,
            side: openPos.side,
            size: openPos.size,
            clientOrderId: `stop_close_${crypto.randomUUID().slice(0, 12)}`,
            strategyId: cur.activeTrade?.strategyId,
            fallbackPrice: openPos.markPrice,
          });
          let tracker = cur.activeTrade;
          if (!tracker) {
            const { rate: fxRate } = await this.resolveVerifiedFxRate();
            const { sl, tp } = this.deriveRecoveryBrackets(openPos.symbol, openPos.side, openPos.markPrice);
            tracker = {
              tradeId: `trd_man_${crypto.randomUUID()}`,
              symbol: openPos.symbol,
              side: openPos.side,
              quantity: openPos.size,
              entryOrderId: 'manual_stop',
              entryClientOrderId: 'manual_stop',
              entryPrice: openPos.entryPrice,
              stopLossPrice: sl,
              takeProfitPrice: tp,
              expectedNetProfitUsd: 0,
              expectedNetProfitInr: cur.config.targetNetProfitInr,
              predictedProfitInr: null,
              fxRateUsdToInr: fxRate,
              entryFeesUsd: 0,
              openedAt: new Date().toISOString(),
              verifiedOpen: true,
              protectionMode: 'server_supervised_reduce_only',
            };
          }
          await this.finalizeClosedTrade({
            activeTrade: tracker,
            exitOrderId: closeRes.order.exchangeOrderId || closeRes.order.id,
            exitPrice: closeRes.exitPrice,
            exitFeesUsd: closeRes.feesUsd,
            exitReason: 'manual_stop',
            exchangeRealizedPnlUsd: closeRes.realizedPnlFromExchangeUsd,
            verifiedByExchange: true,
          });
        } catch (err) {
          closeWarning = err instanceof Error ? err.message : 'Failed to close open position on stop.';
          this.logActivity('ERROR', 'Stop Close Warning', closeWarning, openPos.symbol);
        }
      }
    }

    await this.portfolio.reconcile().catch(() => undefined);
    const remainingOpen = this.portfolio.getOpenPositions();
    this.exchange.setDemoExecutionEnabled(false);

    const statusMsg = closeWarning
      ? `Stopped autonomous loop with warning: ${closeWarning} (${remainingOpen.length} position(s) remain open).`
      : 'Autonomous engine stopped safely.';

    const stopped = this.transition(
      'STOPPED',
      statusMsg,
      {
        isPauseSupervisingPosition: false,
        remainingOpenPositionsCount: remainingOpen.length,
        stoppedAt: new Date().toISOString(),
        waitingReason: closeWarning || 'Engine stopped by operator.',
      },
      true
    );
    this.logActivity('INFO', 'Session Stopped', statusMsg, cur.config.symbol);
    return stopped;
  }

  public async emergencyStop(reason = 'Operator triggered Emergency Stop'): Promise<AutonomousSessionState> {
    this.stopLoop();
    this.riskEngine.setKillSwitch(true, reason);
    const cur = this.getSession();

    this.transition('EMERGENCY_STOP', `EMERGENCY STOP: ${reason}`, { isPauseSupervisingPosition: false }, true);
    this.logActivity('ERROR', 'EMERGENCY STOP', reason, cur.config.symbol);

    // Cancel open orders best-effort
    const openOrders = this.store
      .getState()
      .orders.filter((o) => o.status === 'open' || o.status === 'pending' || o.status === 'partially_filled');
    for (const ord of openOrders) {
      if (this.exchange.isOrderExecutionEnabled() && ord.productId && ord.exchangeOrderId) {
        await this.execution.cancelDemoOrder(ord.exchangeOrderId).catch(() => undefined);
      }
    }

    // Flatten any open Demo positions via reduce_only
    await this.portfolio.reconcile().catch(() => undefined);
    const openPositions = this.portfolio.getOpenPositions();
    for (const pos of openPositions) {
      if (!this.exchange.isOrderExecutionEnabled()) break;
      try {
        const closeRes = await this.execution.closePositionSafely({
          symbol: pos.symbol,
          side: pos.side,
          size: pos.size,
          clientOrderId: `emg_close_${crypto.randomUUID().slice(0, 12)}`,
          strategyId: cur.activeTrade?.strategyId,
          fallbackPrice: pos.markPrice,
        });
        if (cur.activeTrade && cur.activeTrade.symbol === pos.symbol) {
          await this.finalizeClosedTrade({
            activeTrade: cur.activeTrade,
            exitOrderId: closeRes.order.exchangeOrderId || closeRes.order.id,
            exitPrice: closeRes.exitPrice,
            exitFeesUsd: closeRes.feesUsd,
            exitReason: 'emergency_stop',
            exchangeRealizedPnlUsd: closeRes.realizedPnlFromExchangeUsd,
            verifiedByExchange: true,
          });
        }
      } catch (err) {
        this.logActivity(
          'ERROR',
          'Emergency Flatten Error',
          err instanceof Error ? err.message : `Failed to flatten ${pos.symbol}`,
          pos.symbol
        );
      }
    }

    // Verify true exchange state after attempting flatten — never report "completed" if positions remain
    await this.portfolio.reconcile().catch(() => undefined);
    const remaining = this.portfolio.getOpenPositions();
    const incomplete = remaining.length > 0;

    this.exchange.setDemoExecutionEnabled(false);
    const finalMsg = incomplete
      ? `EMERGENCY STOP PARTIAL: Kill switch ACTIVE, but ${remaining.length} open position(s) (${remaining.map((p) => p.symbol).join(', ')}) remain on exchange.`
      : 'Emergency stop completed cleanly. All open positions closed and kill switch is ACTIVE.';

    return this.transition(
      'EMERGENCY_STOP',
      finalMsg,
      {
        isPauseSupervisingPosition: false,
        emergencyFlattenIncomplete: incomplete,
        remainingOpenPositionsCount: remaining.length,
        stoppedAt: new Date().toISOString(),
        waitingReason: incomplete
          ? 'Verify and close remaining open positions directly on exchange before resetting Kill Switch.'
          : 'Emergency Stop active. Reset Risk Kill Switch to trade again.',
      },
      true
    );
  }

  public async runCycle(): Promise<AutonomousSessionState> {
    if (this.cycleRunning) return this.getSession();
    const initial = this.getSession();
    const isPauseSupervising =
      initial.state === 'PAUSED' &&
      Boolean(initial.isPauseSupervisingPosition) &&
      Boolean(initial.activeTrade);

    if (initial.state !== 'READY' && initial.state !== 'POSITION_OPEN' && !isPauseSupervising) {
      return initial;
    }

    if (this.riskEngine.getConfig().killSwitchActive) {
      return this.emergencyStop('Risk Engine kill switch activated');
    }

    this.cycleRunning = true;
    try {
      const session = this.getSession();
      const symbol = session.config.symbol.toUpperCase();

      if (this.marketData.isSymbolDataStale(symbol, 15_000)) {
        const tickers = await this.exchange.marketData.fetchTickers().catch(() => []);
        for (const t of tickers) {
          if (t.symbol.toUpperCase() === symbol) {
            this.marketData.ingestTicker(t);
          }
        }
        const product = this.marketData.getProduct(symbol);
        if (product) {
          const depthRes = await this.exchange.marketData
            .fetchOrderBookDepth(symbol, product.contractValue)
            .catch(() => null);
          if (depthRes) {
            this.marketData.ingestOrderBookDepth(depthRes.depth);
            this.marketData.ingestOrderBook(depthRes.l1);
          }
        }
      }

      const portfolio = await this.portfolio.reconcile();
      const currentEquity = portfolio.totalEquity ?? session.startEquityUsd ?? 0;
      const peakEquity = Math.max(session.peakEquityUsd ?? currentEquity, currentEquity);
      const maxDd =
        peakEquity > 0 && currentEquity < peakEquity
          ? Math.max(session.maxDrawdownPct, ((peakEquity - currentEquity) / peakEquity) * 100)
          : session.maxDrawdownPct;
      this.updateSession({
        peakEquityUsd: peakEquity,
        maxDrawdownPct: roundFixed(maxDd, 2),
      });

      if ((session.state === 'POSITION_OPEN' || isPauseSupervising) && session.activeTrade) {
        return await this.handleOpenPositionCycle(this.getSession());
      }

      if (this.getSession().state === 'PAUSED') {
        this.stopLoop();
        this.exchange.setDemoExecutionEnabled(false);
        return this.getSession();
      }

      return await this.handleReadyCycle(this.getSession());
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unexpected autonomous cycle failure';
      this.monitor.log('ERROR', 'AutonomousOrchestrator', msg);
      this.logActivity('ERROR', 'Cycle Error', msg, initial.config.symbol);
      return this.updateSession({ waitingReason: msg });
    } finally {
      this.cycleRunning = false;
    }
  }

  private async handleOpenPositionCycle(session: AutonomousSessionState): Promise<AutonomousSessionState> {
    const tracker = session.activeTrade!;
    const symbol = tracker.symbol.toUpperCase();
    const openPos = this.portfolio.getOpenPositions().find((p) => p.symbol.toUpperCase() === symbol);

    if (!openPos) {
      const fills = await this.exchange.orders.fetchFills(40).catch(() => []);
      const closeFill = this.findMatchingCloseFill(fills, tracker);
      const ticker = this.marketData.getTicker(symbol);
      const exitPrice = Number(closeFill?.price ?? 0) || ticker?.markPrice || tracker.entryPrice;
      const exitFees = Math.abs(Number(closeFill?.commission ?? 0) || 0);
      const rpnl = closeFill?.realized_pnl !== undefined ? Number(closeFill.realized_pnl) : null;

      await this.finalizeClosedTrade({
        activeTrade: tracker,
        exitOrderId: closeFill?.order_id ? String(closeFill.order_id) : undefined,
        exitPrice,
        exitFeesUsd: exitFees,
        exitReason: 'reconciled_close',
        exchangeRealizedPnlUsd: Number.isFinite(rpnl ?? NaN) ? rpnl : null,
        verifiedByExchange: Boolean(closeFill),
      });

      return this.transitionAfterClose();
    }

    const ticker = this.marketData.getTicker(symbol);
    const livePrice = ticker?.markPrice || ticker?.lastPrice || openPos.markPrice;
    const effRisk = this.riskEngine.getAutonomousEffectiveConfig();
    const product = this.marketData.getProduct(symbol);
    const tick = product?.tickSize && product.tickSize > 0 ? product.tickSize : 0.01;

    // Active trailing ATR stop management (strictly tightens stop toward profit; NEVER widens risk)
    let updatedTracker = tracker;
    const baseSl = tracker.initialStopLossPrice ?? tracker.stopLossPrice;
    const tpDistance = Math.abs(tracker.takeProfitPrice - tracker.entryPrice);
    const favorablePeak =
      tracker.side === 'long'
        ? Math.max(tracker.highestFavorablePrice ?? tracker.entryPrice, livePrice)
        : Math.min(tracker.highestFavorablePrice ?? tracker.entryPrice, livePrice);

    const favorableMove =
      tracker.side === 'long'
        ? favorablePeak - tracker.entryPrice
        : tracker.entryPrice - favorablePeak;

    if (tpDistance > 0 && favorableMove >= tpDistance * 0.52) {
      const candles15m = this.marketData.getConfirmedCandles(symbol, '15m', 60);
      const ind15m = candles15m.length >= 20 ? computeIndicatorSeriesCached(symbol, '15m', candles15m) : [];
      const atr14 = ind15m.length > 0 ? ind15m[ind15m.length - 1]?.atr14 : null;
      const trailOffset = atr14 && atr14 > 0 ? atr14 * 1.05 : Math.abs(tracker.entryPrice - baseSl) * 0.65;
      const candidateSl =
        tracker.side === 'long'
          ? roundToTick(Math.max(tracker.entryPrice + tick, favorablePeak - trailOffset), tick)
          : roundToTick(Math.max(tick, Math.min(tracker.entryPrice - tick, favorablePeak + trailOffset)), tick);

      const tightened =
        tracker.side === 'long'
          ? candidateSl > tracker.stopLossPrice && candidateSl < livePrice
          : candidateSl < tracker.stopLossPrice && candidateSl > livePrice;

      if (tightened) {
        updatedTracker = {
          ...tracker,
          initialStopLossPrice: baseSl,
          highestFavorablePrice: favorablePeak,
          stopLossPrice: candidateSl,
          trailingActivated: true,
        };
        this.updateSession({ activeTrade: updatedTracker });
      } else if (favorablePeak !== tracker.highestFavorablePrice) {
        updatedTracker = { ...tracker, highestFavorablePrice: favorablePeak };
        this.updateSession({ activeTrade: updatedTracker });
      }
    }

    const hitSl =
      updatedTracker.side === 'long'
        ? livePrice <= updatedTracker.stopLossPrice
        : livePrice >= updatedTracker.stopLossPrice;
    const hitTp =
      updatedTracker.side === 'long'
        ? livePrice >= updatedTracker.takeProfitPrice
        : livePrice <= updatedTracker.takeProfitPrice;

    // Time-based stagnation exit & microstructure shock exit
    const elapsedMinutes = Math.max(0, (Date.now() - new Date(updatedTracker.openedAt).getTime()) / 60_000);
    const maxHoldMinutes = updatedTracker.maxHoldMinutes ?? 240;
    const priceProgressPct =
      updatedTracker.entryPrice > 0
        ? ((updatedTracker.side === 'long' ? livePrice - updatedTracker.entryPrice : updatedTracker.entryPrice - livePrice) /
            updatedTracker.entryPrice) *
          100
        : 0;
    const hitTimeExit = !hitSl && !hitTp && elapsedMinutes >= maxHoldMinutes && Math.abs(priceProgressPct) < 0.25;

    const micro = this.marketData.getMicrostructureAnalysis(symbol, effRisk.maxSpreadPct);
    const hitVolatilityExit =
      !hitSl &&
      !hitTp &&
      !hitTimeExit &&
      priceProgressPct < -0.15 &&
      (micro.abnormalSpread || micro.suddenLiquidityWithdrawal);

    if (!hitSl && !hitTp && !hitTimeExit && !hitVolatilityExit) {
      return this.updateSession({
        statusMessage: `Monitoring open ${updatedTracker.side.toUpperCase()} ${symbol} x${updatedTracker.quantity} @ $${livePrice.toFixed(2)} (SL $${updatedTracker.stopLossPrice.toFixed(2)}${updatedTracker.trailingActivated ? ' [TRAIL]' : ''} | TP $${updatedTracker.takeProfitPrice.toFixed(2)})`,
        waitingReason: session.isPauseSupervisingPosition
          ? `Paused for new entries; protecting position until TP ($${updatedTracker.takeProfitPrice.toFixed(2)}) or SL ($${updatedTracker.stopLossPrice.toFixed(2)}).`
          : `Holding position until Take-Profit ($${updatedTracker.takeProfitPrice.toFixed(2)}) or Stop-Loss ($${updatedTracker.stopLossPrice.toFixed(2)}).`,
      });
    }

    const exitReason: ClosedTradeRecord['exitReason'] = hitSl
      ? updatedTracker.trailingActivated
        ? 'trailing_stop'
        : 'stop_loss'
      : hitTp
        ? 'take_profit'
        : hitTimeExit
          ? 'time_exit'
          : 'volatility_exit';
    const wasPauseSupervising = Boolean(session.isPauseSupervisingPosition);
    this.transition(
      'EXIT_PENDING',
      `${exitReason.replace(/_/g, ' ').toUpperCase()} triggered at $${livePrice.toFixed(2)}; closing ${symbol}...`,
      { isPauseSupervisingPosition: wasPauseSupervising }
    );

    const closeRes = await this.execution.closePositionSafely({
      symbol,
      side: tracker.side,
      size: openPos.size,
      clientOrderId: `exit_${crypto.randomUUID().slice(0, 12)}`,
      strategyId: tracker.strategyId,
      fallbackPrice: livePrice,
    });

    await this.finalizeClosedTrade({
      activeTrade: updatedTracker,
      exitOrderId: closeRes.order.exchangeOrderId || closeRes.order.id,
      exitPrice: closeRes.exitPrice,
      exitFeesUsd: closeRes.feesUsd,
      exitReason,
      exchangeRealizedPnlUsd: closeRes.realizedPnlFromExchangeUsd,
      verifiedByExchange: true,
    });

    return this.transitionAfterClose();
  }

  private transitionAfterClose(): AutonomousSessionState {
    const s = this.getSession();
    const effRisk = this.riskEngine.getAutonomousEffectiveConfig();
    const equity = this.portfolio.getSummary().totalEquity ?? s.startEquityUsd ?? 1000;
    const dailyLossPct = s.realizedNetPnlUsd < 0 && equity > 0 ? (Math.abs(s.realizedNetPnlUsd) / equity) * 100 : 0;

    if (s.state === 'PAUSED' || s.isPauseSupervisingPosition) {
      this.stopLoop();
      this.exchange.setDemoExecutionEnabled(false);
      return this.transition(
        'PAUSED',
        `Open position closed cleanly; session remains PAUSED (${s.completedTradesCount}/${s.config.maxTrades} trades completed).`,
        {
          isPauseSupervisingPosition: false,
          waitingReason: 'Paused safely after open trade closure.',
        },
        true
      );
    }

    if (s.completedTradesCount >= s.config.maxTrades) {
      this.stopLoop();
      this.exchange.setDemoExecutionEnabled(false);
      this.logActivity(
        'SUCCESS',
        'Session Limit Reached',
        `Completed ${s.completedTradesCount}/${s.config.maxTrades} trades. Net P&L: ₹${s.realizedNetPnlInr.toFixed(2)}.`,
        s.config.symbol
      );
      return this.transition(
        'STOPPED',
        `Completed session trade limit (${s.completedTradesCount}/${s.config.maxTrades} trades).`,
        { stoppedAt: new Date().toISOString(), waitingReason: 'Maximum session trades completed.' },
        true
      );
    }

    if (
      dailyLossPct >= effRisk.maxDailyLossPct ||
      s.maxDrawdownPct >= effRisk.maxDrawdownPct ||
      s.consecutiveLosses >= effRisk.maxConsecutiveLosses
    ) {
      this.stopLoop();
      this.exchange.setDemoExecutionEnabled(false);
      const haltMsg = `Risk safety halt triggered (DailyLoss=${dailyLossPct.toFixed(2)}%, MaxDD=${s.maxDrawdownPct.toFixed(2)}%, LossStreak=${s.consecutiveLosses}).`;
      this.logActivity('WARN', 'Safety Halt Triggered', haltMsg, s.config.symbol);
      return this.transition(
        'STOPPED',
        haltMsg,
        { stoppedAt: new Date().toISOString(), waitingReason: haltMsg },
        true
      );
    }

    return this.transition(
      'READY',
      `Ready for next setup (${s.completedTradesCount}/${s.config.maxTrades} trades completed).`,
      { waitingReason: 'Scanning market for next high-probability confirmed setup.' },
      true
    );
  }

  private async handleReadyCycle(session: AutonomousSessionState): Promise<AutonomousSessionState> {
    if (session.completedTradesCount >= session.config.maxTrades) {
      return this.transitionAfterClose();
    }

    const effRisk = this.riskEngine.getAutonomousEffectiveConfig();
    const symbol = session.config.symbol.toUpperCase();
    const openPositions = this.portfolio.getOpenPositions();

    // Never duplicate or pyramid an open position
    if (openPositions.length >= effRisk.maxOpenPositions) {
      const existing = openPositions.find((p) => p.symbol.toUpperCase() === symbol);
      if (existing) {
        const ticker = this.marketData.getTicker(symbol);
        const ref = ticker?.markPrice || existing.markPrice || existing.entryPrice;
        const { sl, tp } = this.deriveRecoveryBrackets(symbol, existing.side, ref);
        const { rate: fxRate } = await this.resolveVerifiedFxRate();
        return this.transition(
          'POSITION_OPEN',
          `Attached monitor to open ${existing.symbol} position.`,
          {
            activeTrade: session.activeTrade ?? {
              tradeId: `trd_sync_${crypto.randomUUID()}`,
              symbol: existing.symbol,
              side: existing.side,
              quantity: existing.size,
              entryOrderId: 'exchange_sync',
              entryClientOrderId: 'exchange_sync',
              entryPrice: existing.entryPrice,
              stopLossPrice: sl,
              takeProfitPrice: tp,
              expectedNetProfitUsd:
                fxRate > 0 ? roundFixed(session.config.targetNetProfitInr / fxRate, 3) : 0,
              expectedNetProfitInr: session.config.targetNetProfitInr,
              predictedProfitInr: null,
              fxRateUsdToInr: fxRate,
              entryFeesUsd: 0,
              openedAt: new Date().toISOString(),
              verifiedOpen: true,
              protectionMode: 'server_supervised_reduce_only',
              recoveredFromExchange: true,
            },
          },
          true
        );
      }
      const msg = `Waiting: open position exists on ${openPositions[0]?.symbol}; single-position safety cap active.`;
      return this.updateSession({ waitingReason: msg, statusMessage: msg });
    }

    const portfolio = this.portfolio.getSummary();
    if (
      portfolio.reconciliationDiscrepancies.length > 0 &&
      portfolio.reconciliationDiscrepancies.some((d) => d.includes('error') || d.includes('AUTH'))
    ) {
      const msg = `Paused entries pending clean exchange reconciliation: ${portfolio.reconciliationDiscrepancies[0]}`;
      return this.updateSession({ waitingReason: msg, statusMessage: msg });
    }

    const fxQuote = await this.fxService.getUsdToInrRate();
    if (!fxQuote.verified || fxQuote.isStale) {
      const reason = fxQuote.warning || 'Verified USD/INR FX quote unavailable; holding entries safely.';
      return this.transition('READY', `Waiting on verified FX rate (${symbol})`, { waitingReason: reason });
    }

    this.transition('ANALYSING', `Analysing multi-timeframe structure & liquidity on ${symbol}...`);
    const analysis = this.analysisEngine.analyzeSymbol(symbol, effRisk, {
      fxRateUsdToInr: fxQuote.rate,
      targetNetProfitInr: session.config.targetNetProfitInr,
    });
    this.updateSession({
      lastAnalysis: analysis,
      lastOpportunity: analysis.opportunity ?? null,
    });

    if (analysis.decision === 'WAIT' || analysis.decision === 'NO_TRADE') {
      if (this.lastWaitLogKey !== analysis.waitingReason) {
        this.lastWaitLogKey = analysis.waitingReason;
        this.logActivity('INFO', `Waiting (${analysis.regime})`, analysis.waitingReason, symbol);
      }
      return this.transition(
        'READY',
        `Monitoring ${symbol} (${analysis.regime.replace(/_/g, ' ')})`,
        { waitingReason: analysis.waitingReason }
      );
    }

    this.lastWaitLogKey = '';
    const side: 'buy' | 'sell' = analysis.decision === 'BUY' ? 'buy' : 'sell';
    this.transition(
      'OPPORTUNITY_FOUND',
      `${analysis.decision} opportunity on ${symbol} via ${analysis.selectedStrategyName || 'strategy'}`
    );

    const product = this.marketData.getProduct(symbol);
    const ticker = this.marketData.getTicker(symbol);
    if (
      !product ||
      product.state.toLowerCase() !== 'live' ||
      product.contractValue <= 0 ||
      product.tickSize <= 0 ||
      !ticker ||
      !analysis.entryPrice ||
      !analysis.stopLoss
    ) {
      this.recordRejectedAttempt('Missing verified product spec, live ticker, or valid stop-loss for target calculation.', symbol);
      return this.transition('READY', `Monitoring ${symbol}`);
    }

    const candles15m = this.marketData.getConfirmedCandles(symbol, '15m', 250);
    const ind15m = candles15m.length >= 20 ? computeIndicatorSeriesCached(symbol, '15m', candles15m) : [];
    const lastInd = ind15m.length > 0 ? ind15m[ind15m.length - 1] : null;
    const preferredOrderType: 'market_order' | 'limit_order' =
      analysis.opportunity?.recommendedOrderType === 'limit_order' ? 'limit_order' : 'market_order';

    const plan = calculateProfitTargetPlan({
      symbol,
      side,
      targetNetProfitInr: session.config.targetNetProfitInr,
      fxQuote,
      product,
      entryPrice: analysis.entryPrice,
      stopLossPrice: analysis.stopLoss,
      accountEquityUsd: portfolio.totalEquity ?? 0,
      availableBalanceUsd: portfolio.availableBalance ?? 0,
      currentExposureUsd: portfolio.totalExposureUsd,
      leverage: session.config.leverage,
      riskConfig: effRisk,
      orderType: preferredOrderType,
      orderBook: this.marketData.getOrderBook(symbol),
      orderBookDepth: this.marketData.getOrderBookDepth(symbol),
      atr14: lastInd?.atr14,
      fundingRatePer8h: ticker.fundingRate ?? 0,
    });
    this.updateSession({ lastTargetPlan: plan });

    if (!plan.feasible) {
      this.recordRejectedAttempt(plan.reason, symbol);
      return this.transition('READY', `Monitoring ${symbol} (setup infeasible for safe target)`);
    }

    // Calibrated ML confirmation (non-bypassable approval gate)
    const prediction = this.predictionEngine.predictSetup({
      symbol,
      timeframe: '15m',
      side,
      candles: candles15m,
      entryPrice: plan.entryPrice,
      stopLossPrice: plan.stopLossPrice,
      takeProfitPrice: plan.takeProfitPrice,
    });
    this.updateSession({ lastPrediction: prediction });

    if (!prediction.approved) {
      this.recordRejectedAttempt(
        prediction.rejectionReason ||
          `Calibrated prediction rejected setup (prob=${(prediction.tpBeforeSlProbability * 100).toFixed(1)}%).`,
        symbol
      );
      return this.transition('READY', `Monitoring ${symbol}`);
    }

    // Non-blocking advisory Gemini insight (graceful fallback on error/timeout)
    if (session.config.allowAiAdvisory && lastInd && ind15m.length > 0) {
      const feat = extractFeatureVectorAt({
        symbol,
        timeframe: '15m',
        candles: candles15m,
        indicators: ind15m,
        index: ind15m.length - 1,
        orderBook: this.marketData.getOrderBook(symbol),
      });
      if (feat) {
        await Promise.race([
          this.analyzer
            .analyzeMarket({
              symbol,
              timeframe: '15m',
              indicators: lastInd,
              features: feat,
              higherTimeframeContext: null,
              latestSignal: null,
              dataIsStale: false,
            })
            .catch(() => null),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 3500)),
        ]);
      }
    }

    this.transition('RISK_VALIDATION', `Validating ${side.toUpperCase()} ${plan.quantity} ${symbol} against 12 risk gates...`);
    const clientOrderId = `apx_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;

    const limitPrice =
      preferredOrderType === 'limit_order' && analysis.opportunity?.recommendedEntryPrice
        ? roundToTick(analysis.opportunity.recommendedEntryPrice, product.tickSize)
        : undefined;

    this.transition(
      'ORDER_PENDING',
      `Submitting DEMO ${preferredOrderType === 'limit_order' ? 'limit' : 'market'} order (${side.toUpperCase()} x${plan.quantity} ${symbol})...`
    );
    let execResult;
    try {
      execResult = await this.execution.submitDemoOrder({
        clientOrderId,
        symbol,
        side,
        orderType: preferredOrderType,
        limitPrice,
        size: plan.quantity,
        stopLoss: plan.stopLossPrice,
        takeProfit: plan.takeProfitPrice,
        leverage: session.config.leverage,
        strategyId: analysis.selectedStrategyId ?? undefined,
        autonomousMode: true,
        profitTargetPlan: plan,
        sessionDailyPnlUsd: session.realizedNetPnlUsd,
        waitForTerminalMs: preferredOrderType === 'limit_order' ? 2500 : 3500,
        cancelOnTimeout: true,
        expectedPrice: ticker.markPrice,
        signalGeneratedAt: analysis.opportunity?.signalGeneratedAt,
        signalExpiresAt: analysis.opportunity?.signalExpiresAt,
        maxPriceDriftPct: 0.45,
      });
    } catch (err) {
      this.recordRejectedAttempt(
        err instanceof Error ? err.message : 'Exchange order placement failed.',
        symbol
      );
      return this.transition('READY', `Monitoring ${symbol}`);
    }

    if (!execResult.riskEvaluation.approved) {
      this.recordRejectedAttempt(execResult.riskEvaluation.reason, symbol);
      return this.transition('READY', `Monitoring ${symbol}`);
    }

    if (!execResult.order || execResult.order.filledSize <= 0) {
      this.recordRejectedAttempt(
        execResult.order
          ? `Order ${execResult.order.clientOrderId} ended ${execResult.order.status} with 0 filled contracts.`
          : 'Order was not placed by exchange.',
        symbol
      );
      return this.transition('READY', `Monitoring ${symbol}`);
    }

    const filledSize = execResult.order.filledSize;
    const fillPrice = execResult.order.avgFillPrice || plan.entryPrice;
    const fillRatio = plan.quantity > 0 ? filledSize / plan.quantity : 1;
    const entryNotionalUsd = computeContractNotionalUsd({
      contractType: product.contractType,
      settlingAsset: product.settlingAsset,
      underlyingAsset: product.underlyingAsset,
      contractValue: product.contractValue,
      quantity: filledSize,
      price: fillPrice,
    });
    const entryFeeRate = preferredOrderType === 'limit_order' ? product.makerFeeRate : product.takerFeeRate;
    const entryFeesUsd = roundFixed(entryNotionalUsd * entryFeeRate, 6);
    const predictedProfitInr = roundFixed(
      plan.estimatedNetProfitInr * fillRatio * (2 * prediction.tpBeforeSlProbability - 1),
      2
    );

    const activeTrade: ActiveAutonomousTradeTracker = {
      tradeId: `trd_${crypto.randomUUID().slice(0, 12)}`,
      symbol,
      side: side === 'buy' ? 'long' : 'short',
      quantity: filledSize,
      entryOrderId: execResult.order.exchangeOrderId || execResult.order.id,
      entryClientOrderId: execResult.order.clientOrderId,
      entryPrice: fillPrice,
      initialStopLossPrice: plan.stopLossPrice,
      stopLossPrice: plan.stopLossPrice,
      takeProfitPrice: plan.takeProfitPrice,
      highestFavorablePrice: fillPrice,
      trailingActivated: false,
      expectedNetProfitUsd: roundFixed(plan.estimatedNetProfitUsd * fillRatio, 4),
      expectedNetProfitInr: roundFixed(plan.estimatedNetProfitInr * fillRatio, 2),
      predictedProfitInr,
      fxRateUsdToInr: fxQuote.rate,
      entryFeesUsd,
      strategyId: analysis.selectedStrategyId ?? undefined,
      regimeAtEntry: analysis.regime,
      modelVersionAtEntry: prediction.modelVersion,
      calibratedProbAtEntry: prediction.tpBeforeSlProbability,
      implementationShortfallBps: execResult.executionQuality?.implementationShortfallBps,
      orderTypeUsed: preferredOrderType,
      maxHoldMinutes: Math.max(90, Math.round(prediction.expectedHoldingMinutes * 2.5)),
      openedAt: new Date().toISOString(),
      verifiedOpen: true,
      protectionMode: 'server_supervised_reduce_only',
      recoveredFromExchange: false,
    };

    this.logActivity(
      'SUCCESS',
      `Entered ${activeTrade.side.toUpperCase()} ${symbol}`,
      `Filled ${filledSize} contract(s) @ $${fillPrice.toFixed(2)} (${preferredOrderType}) | SL=$${activeTrade.stopLossPrice.toFixed(2)} | TP=$${activeTrade.takeProfitPrice.toFixed(2)} | Expected Net=₹${activeTrade.expectedNetProfitInr.toFixed(2)}`,
      symbol
    );

    return this.transition(
      'POSITION_OPEN',
      `Position open: ${activeTrade.side.toUpperCase()} ${filledSize} ${symbol} @ $${fillPrice.toFixed(2)}`,
      {
        activeTrade,
        waitingReason: `Monitoring open trade toward Take-Profit $${activeTrade.takeProfitPrice.toFixed(2)}.`,
      },
      true
    );
  }
}
