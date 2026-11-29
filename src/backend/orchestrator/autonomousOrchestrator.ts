import crypto from 'crypto';
import { EventEmitter } from 'events';
import {
  AUTONOMOUS_SAFE_RISK_DEFAULTS,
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
import { computeIndicatorSeries } from '../indicators/calculations.ts';
import type { HistoricalBackfillService } from '../market-data/backfill.ts';
import type { MarketDataEngine } from '../market-data/engine.ts';
import type { SystemMonitor } from '../monitoring/logger.ts';
import type { PortfolioManager } from '../portfolio/manager.ts';
import type { CalibratedPredictionEngine } from '../prediction/calibratedModel.ts';
import {
  calculateProfitTargetPlan,
  computeContractGrossPnlUsd,
  roundFixed,
  roundToTick,
} from '../profit-target/engine.ts';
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
  private readonly loopIntervalMs: number;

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
    this.loopIntervalMs = params.loopIntervalMs ?? 10_000;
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
    const exitNotional = params.quantity * cv * params.exitPrice;
    const slippagePaidUsd = exitNotional * ((params.slippageBps ?? 2) / 10000);
    const durationHours = Math.max(0, (Date.now() - new Date(params.openedAt).getTime()) / 3_600_000);
    const ticker = this.marketData.getTicker(params.symbol);
    const fundingRate = Math.abs(ticker?.fundingRate ?? 0.0001);
    const fundingPaidUsd = exitNotional * fundingRate * (durationHours / 8);

    const netPnlUsd = grossPnlUsd - feesPaidUsd - fundingPaidUsd;
    const netPnlInr = netPnlUsd * params.fxRate;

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

    const fxQuote = await this.fxService.getUsdToInrRate().catch(() => null);
    const fxRate =
      fxQuote && fxQuote.verified && fxQuote.rate > 0 ? fxQuote.rate : params.activeTrade.fxRateUsdToInr;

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

    const record: ClosedTradeRecord = {
      id: params.activeTrade.tradeId,
      sessionId: session.sessionId || 'recovered',
      symbol: params.activeTrade.symbol,
      side: params.activeTrade.side,
      quantity: params.activeTrade.quantity,
      entryOrderId: params.activeTrade.entryOrderId,
      exitOrderId: params.exitOrderId,
      entryPrice: params.activeTrade.entryPrice,
      exitPrice: params.exitPrice,
      predictedProfitInr: params.activeTrade.predictedProfitInr,
      expectedProfitInr: params.activeTrade.expectedNetProfitInr,
      realizedGrossPnlUsd: pnl.grossPnlUsd,
      feesPaidUsd: pnl.feesPaidUsd,
      slippagePaidUsd: pnl.slippagePaidUsd,
      fundingPaidUsd: pnl.fundingPaidUsd,
      realizedNetPnlUsd: pnl.netPnlUsd,
      realizedNetPnlInr: pnl.netPnlInr,
      fxRateUsdToInr: fxRate,
      exitReason: params.exitReason,
      strategyId: params.activeTrade.strategyId,
      openedAt: params.activeTrade.openedAt,
      closedAt,
      durationSeconds,
      verifiedByExchange: params.verifiedByExchange,
    };

    this.store.addClosedTrade(record);
    this.emit('trade_closed', record);

    const won = record.realizedNetPnlUsd > 0;
    const completedTradesCount = session.completedTradesCount + 1;
    const winningTradesCount = session.winningTradesCount + (won ? 1 : 0);
    const losingTradesCount = session.losingTradesCount + (won ? 0 : 1);
    const consecutiveLosses = won ? 0 : session.consecutiveLosses + 1;

    this.updateSession(
      {
        completedTradesCount,
        winningTradesCount,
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
      `${record.symbol} ${record.side.toUpperCase()} x${record.quantity} @ $${record.exitPrice.toFixed(2)} | Net: $${record.realizedNetPnlUsd.toFixed(3)} (₹${record.realizedNetPnlInr.toFixed(2)})`,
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

    if (!activeStates.includes(session.state)) {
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
        { waitingReason: diag.message },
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
      const ticker = this.marketData.getTicker(matchingPos.symbol);
      const refPrice = ticker?.markPrice || matchingPos.markPrice || matchingPos.entryPrice;
      const defaultSl =
        matchingPos.side === 'long' ? refPrice * 0.99 : refPrice * 1.01;
      const defaultTp =
        matchingPos.side === 'long' ? refPrice * 1.015 : refPrice * 0.985;

      const restoredTracker: ActiveAutonomousTradeTracker = tracked ?? {
        tradeId: `trd_rec_${crypto.randomUUID()}`,
        symbol: matchingPos.symbol,
        side: matchingPos.side,
        quantity: matchingPos.size,
        entryOrderId: 'reconciled_exchange_position',
        entryClientOrderId: 'reconciled_exchange_position',
        entryPrice: matchingPos.entryPrice,
        stopLossPrice: defaultSl,
        takeProfitPrice: defaultTp,
        expectedNetProfitUsd: roundFixed(session.config.targetNetProfitInr / 84, 3),
        expectedNetProfitInr: session.config.targetNetProfitInr,
        predictedProfitInr: null,
        fxRateUsdToInr: 84,
        entryFeesUsd: 0,
        openedAt: new Date().toISOString(),
        verifiedOpen: true,
      };

      const nextState = this.transition(
        'POSITION_OPEN',
        `Recovered open ${matchingPos.side.toUpperCase()} position on ${matchingPos.symbol} (x${matchingPos.size}); resuming SL/TP protection.`,
        { activeTrade: restoredTracker, waitingReason: 'Monitoring recovered open position.' },
        true
      );
      this.startLoop();
      return nextState;
    }

    if (session.activeTrade) {
      const fills = await this.exchange.orders.fetchFills(30).catch(() => []);
      const closeFill = fills.find(
        (f) => String(f.product_symbol ?? f.symbol ?? '').toUpperCase() === session.activeTrade!.symbol
      );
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
        { stoppedAt: new Date().toISOString(), waitingReason: 'Session trade limit reached.' },
        true
      );
    }

    return this.transition(
      'PAUSED',
      'Recovered safely from restart with no duplicate orders. Press Start to resume.',
      { waitingReason: 'Paused safely after restart reconciliation.' },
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

    // Ensure basic market data exists for preview
    if (!this.marketData.getProduct(symbol) || !this.marketData.getTicker(symbol)) {
      const [products, tickers] = await Promise.all([
        this.exchange.marketData.fetchProducts().catch(() => []),
        this.exchange.marketData.fetchTickers().catch(() => []),
      ]);
      if (products.length > 0) this.marketData.ingestProducts(products);
      for (const t of tickers) this.marketData.ingestTicker(t);
    }

    const analysis = this.analysisEngine.analyzeSymbol(symbol, effRisk);
    const product = this.marketData.getProduct(symbol) ?? {
      id: 0,
      symbol,
      description: symbol,
      contractType: 'perpetual_futures',
      settlingAsset: 'USD',
      quotingAsset: 'USD',
      underlyingAsset: symbol.replace(/USD.*$/, ''),
      tickSize: 0.5,
      contractValue: 0.001,
      initialMargin: 1,
      maintenanceMargin: 0.5,
      makerFeeRate: 0.0002,
      takerFeeRate: 0.0005,
      state: 'live',
    };

    const ticker = this.marketData.getTicker(symbol);
    const entryPrice = analysis.entryPrice ?? ticker?.markPrice ?? ticker?.lastPrice ?? 0;
    const side: 'buy' | 'sell' =
      analysis.decision === 'SELL'
        ? 'sell'
        : analysis.decision === 'BUY'
          ? 'buy'
          : input.side ?? 'buy';

    const candles15m = this.marketData.getConfirmedCandles(symbol, '15m', 200);
    const ind15m = candles15m.length >= 20 ? computeIndicatorSeries(candles15m) : [];
    const lastInd = ind15m.length > 0 ? ind15m[ind15m.length - 1] : null;
    const atr14 = lastInd?.atr14 ?? (entryPrice > 0 ? entryPrice * 0.008 : 10);

    const slDistance =
      analysis.stopLoss && entryPrice > 0
        ? Math.abs(entryPrice - analysis.stopLoss)
        : Math.max(atr14 * 1.6, entryPrice * 0.004);
    const stopLossPrice =
      entryPrice > 0
        ? roundToTick(
            side === 'buy' ? entryPrice - slDistance : entryPrice + slDistance,
            product.tickSize
          )
        : 0;

    const portfolio = this.portfolio.getSummary();
    const equityUsd = portfolio.totalEquity ?? 1000;
    const availableUsd = portfolio.availableBalance ?? 1000;

    const plan = calculateProfitTargetPlan({
      symbol,
      side,
      targetNetProfitInr: input.targetNetProfitInr,
      fxQuote,
      product,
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
      fundingRatePer8h: ticker?.fundingRate ?? 0.0001,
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
    const config: AutonomousSessionConfig = {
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
        config,
        tradingMode: 'DEMO',
        startedAt: nowIso,
        stoppedAt: null,
        completedTradesCount: 0,
        winningTradesCount: 0,
        losingTradesCount: 0,
        rejectedAttemptsCount: 0,
        consecutiveLosses: 0,
        realizedGrossPnlUsd: 0,
        realizedNetPnlUsd: 0,
        realizedNetPnlInr: 0,
        totalFeesPaidUsd: 0,
        maxDrawdownPct: 0,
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
      `Symbol=${config.symbol}, Target=₹${config.targetNetProfitInr}/trade, MaxTrades=${config.maxTrades}, Leverage=${config.leverage}x`,
      config.symbol
    );

    this.transition('CONNECTING', 'Verifying Delta Exchange India Testnet credentials & FX rate...');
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
      const errMsg = diag.message || 'Delta Testnet private account API disconnected.';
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

    const neededTfs: Timeframe[] = ['15m', '1h', '4h'];
    for (const tf of neededTfs) {
      if (this.marketData.getCandles(config.symbol, tf, 60).length < 40) {
        await this.backfill.backfillSeries(config.symbol, tf, 300).catch(() => undefined);
      }
    }

    const product = this.marketData.getProduct(config.symbol);
    if (product && !this.marketData.getOrderBookDepth(config.symbol)) {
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

    // Feasibility check against live account & spread/cost bounds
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
    this.stopLoop();
    const cur = this.getSession();
    if (!cur.activeTrade) {
      this.exchange.setDemoExecutionEnabled(false);
    }
    const paused = this.transition(
      'PAUSED',
      'Autonomous session paused by operator.',
      { waitingReason: 'Session paused. New entries halted.' },
      true
    );
    this.logActivity('INFO', 'Session Paused', 'Operator paused autonomous loop.', cur.config.symbol);
    return paused;
  }

  public async stopSession(closeOpenPosition = true): Promise<AutonomousSessionState> {
    this.stopLoop();
    const cur = this.getSession();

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
          const tracker: ActiveAutonomousTradeTracker = cur.activeTrade ?? {
            tradeId: `trd_man_${crypto.randomUUID()}`,
            symbol: openPos.symbol,
            side: openPos.side,
            quantity: openPos.size,
            entryOrderId: 'manual_stop',
            entryClientOrderId: 'manual_stop',
            entryPrice: openPos.entryPrice,
            stopLossPrice: openPos.markPrice * 0.99,
            takeProfitPrice: openPos.markPrice * 1.01,
            expectedNetProfitUsd: 0,
            expectedNetProfitInr: cur.config.targetNetProfitInr,
            predictedProfitInr: null,
            fxRateUsdToInr: 84,
            entryFeesUsd: 0,
            openedAt: new Date().toISOString(),
            verifiedOpen: true,
          };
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
          this.logActivity(
            'ERROR',
            'Stop Close Warning',
            err instanceof Error ? err.message : 'Failed to close open position on stop.',
            openPos.symbol
          );
        }
      }
    }

    this.exchange.setDemoExecutionEnabled(false);
    const stopped = this.transition(
      'STOPPED',
      'Autonomous engine stopped safely.',
      { stoppedAt: new Date().toISOString(), waitingReason: 'Engine stopped by operator.' },
      true
    );
    this.logActivity('INFO', 'Session Stopped', 'Autonomous session cleanly stopped.', cur.config.symbol);
    return stopped;
  }

  public async emergencyStop(reason = 'Operator triggered Emergency Stop'): Promise<AutonomousSessionState> {
    this.stopLoop();
    this.riskEngine.setKillSwitch(true, reason);
    const cur = this.getSession();

    this.transition('EMERGENCY_STOP', `EMERGENCY STOP: ${reason}`, {}, true);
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

    this.exchange.setDemoExecutionEnabled(false);
    return this.transition(
      'EMERGENCY_STOP',
      `Emergency stop completed. Kill switch is ACTIVE.`,
      {
        stoppedAt: new Date().toISOString(),
        waitingReason: 'Emergency Stop active. Reset Risk Kill Switch to trade again.',
      },
      true
    );
  }

  public async runCycle(): Promise<AutonomousSessionState> {
    if (this.cycleRunning) return this.getSession();
    const initial = this.getSession();
    if (initial.state !== 'READY' && initial.state !== 'POSITION_OPEN') {
      return initial;
    }

    if (this.riskEngine.getConfig().killSwitchActive) {
      return this.emergencyStop('Risk Engine kill switch activated');
    }

    this.cycleRunning = true;
    try {
      const session = this.getSession();
      const symbol = session.config.symbol.toUpperCase();

      // Refresh live ticker if approaching staleness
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

      // Handle POSITION_OPEN supervision
      if (session.state === 'POSITION_OPEN' && session.activeTrade) {
        return await this.handleOpenPositionCycle(this.getSession());
      }

      // Otherwise handle READY opportunity scanning & safe execution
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
      // Position already closed externally on exchange
      const fills = await this.exchange.orders.fetchFills(30).catch(() => []);
      const closeFill = fills.find(
        (f) => String(f.product_symbol ?? f.symbol ?? '').toUpperCase() === symbol
      );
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

    const hitSl =
      tracker.side === 'long'
        ? livePrice <= tracker.stopLossPrice
        : livePrice >= tracker.stopLossPrice;
    const hitTp =
      tracker.side === 'long'
        ? livePrice >= tracker.takeProfitPrice
        : livePrice <= tracker.takeProfitPrice;

    if (!hitSl && !hitTp) {
      return this.updateSession({
        statusMessage: `Monitoring open ${tracker.side.toUpperCase()} ${symbol} x${tracker.quantity} @ $${livePrice.toFixed(2)} (SL $${tracker.stopLossPrice.toFixed(2)} | TP $${tracker.takeProfitPrice.toFixed(2)})`,
        waitingReason: `Holding position until Take-Profit ($${tracker.takeProfitPrice.toFixed(2)}) or Stop-Loss ($${tracker.stopLossPrice.toFixed(2)}).`,
      });
    }

    const exitReason: ClosedTradeRecord['exitReason'] = hitSl ? 'stop_loss' : 'take_profit';
    this.transition(
      'EXIT_PENDING',
      `${exitReason === 'take_profit' ? 'Take-Profit' : 'Stop-Loss'} triggered at $${livePrice.toFixed(2)}; closing ${symbol}...`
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
      activeTrade: tracker,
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
        `Completed session target limit (${s.completedTradesCount}/${s.config.maxTrades} trades).`,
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
        const sl = existing.side === 'long' ? ref * 0.99 : ref * 1.01;
        const tp = existing.side === 'long' ? ref * 1.015 : ref * 0.985;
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
              expectedNetProfitUsd: roundFixed(session.config.targetNetProfitInr / 84, 3),
              expectedNetProfitInr: session.config.targetNetProfitInr,
              predictedProfitInr: null,
              fxRateUsdToInr: 84,
              entryFeesUsd: 0,
              openedAt: new Date().toISOString(),
              verifiedOpen: true,
            },
          },
          true
        );
      }
      const msg = `Waiting: open position exists on ${openPositions[0]?.symbol}; single-position safety cap active.`;
      return this.updateSession({ waitingReason: msg, statusMessage: msg });
    }

    const portfolio = this.portfolio.getSummary();
    if (portfolio.reconciliationDiscrepancies.length > 0 && portfolio.reconciliationDiscrepancies.some((d) => d.includes('error') || d.includes('AUTH'))) {
      const msg = `Paused entries pending clean exchange reconciliation: ${portfolio.reconciliationDiscrepancies[0]}`;
      return this.updateSession({ waitingReason: msg, statusMessage: msg });
    }

    this.transition('ANALYSING', `Analysing multi-timeframe structure & liquidity on ${symbol}...`);
    const analysis = this.analysisEngine.analyzeSymbol(symbol, effRisk);
    this.updateSession({ lastAnalysis: analysis });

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

    const fxQuote = await this.fxService.getUsdToInrRate();
    const product = this.marketData.getProduct(symbol);
    const ticker = this.marketData.getTicker(symbol);
    if (!product || !ticker || !analysis.entryPrice || !analysis.stopLoss) {
      this.recordRejectedAttempt('Missing product spec, live ticker, or valid stop-loss for target calculation.', symbol);
      return this.transition('READY', `Monitoring ${symbol}`);
    }

    const candles15m = this.marketData.getConfirmedCandles(symbol, '15m', 250);
    const ind15m = candles15m.length >= 20 ? computeIndicatorSeries(candles15m) : [];
    const lastInd = ind15m.length > 0 ? ind15m[ind15m.length - 1] : null;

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
      orderType: 'market_order',
      orderBook: this.marketData.getOrderBook(symbol),
      orderBookDepth: this.marketData.getOrderBookDepth(symbol),
      atr14: lastInd?.atr14,
      fundingRatePer8h: ticker.fundingRate ?? 0.0001,
    });
    this.updateSession({ lastTargetPlan: plan });

    if (!plan.feasible) {
      this.recordRejectedAttempt(plan.reason, symbol);
      return this.transition('READY', `Monitoring ${symbol} (setup infeasible for safe target)`);
    }

    // Calibrated ML confirmation (deterministic-first, bounded confidence)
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

    if (!prediction.insufficientData && prediction.brierScore <= 0.29 && prediction.tpBeforeSlProbability < 0.28) {
      this.recordRejectedAttempt(
        `Calibrated probability of hitting TP before SL (${(prediction.tpBeforeSlProbability * 100).toFixed(1)}%) below safety threshold (28%).`,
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

    // Risk Validation + Safe Order Execution
    this.transition('RISK_VALIDATION', `Validating ${side.toUpperCase()} ${plan.quantity} ${symbol} against 12 risk gates...`);
    const clientOrderId = `apx_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;

    this.transition('ORDER_PENDING', `Submitting DEMO market order (${side.toUpperCase()} x${plan.quantity} ${symbol})...`);
    let execResult;
    try {
      execResult = await this.execution.submitDemoOrder({
        clientOrderId,
        symbol,
        side,
        orderType: 'market_order',
        size: plan.quantity,
        stopLoss: plan.stopLossPrice,
        takeProfit: plan.takeProfitPrice,
        leverage: session.config.leverage,
        strategyId: analysis.selectedStrategyId ?? undefined,
        autonomousMode: true,
        profitTargetPlan: plan,
        sessionDailyPnlUsd: session.realizedNetPnlUsd,
        waitForTerminalMs: 3500,
        cancelOnTimeout: true,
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
    const entryFeesUsd = roundFixed(filledSize * product.contractValue * fillPrice * product.takerFeeRate, 6);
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
      stopLossPrice: plan.stopLossPrice,
      takeProfitPrice: plan.takeProfitPrice,
      expectedNetProfitUsd: roundFixed(plan.estimatedNetProfitUsd * fillRatio, 4),
      expectedNetProfitInr: roundFixed(plan.estimatedNetProfitInr * fillRatio, 2),
      predictedProfitInr,
      fxRateUsdToInr: fxQuote.rate,
      entryFeesUsd,
      strategyId: analysis.selectedStrategyId ?? undefined,
      openedAt: new Date().toISOString(),
      verifiedOpen: true,
    };

    this.logActivity(
      'SUCCESS',
      `Entered ${activeTrade.side.toUpperCase()} ${symbol}`,
      `Filled ${filledSize} contract(s) @ $${fillPrice.toFixed(2)} | SL=$${activeTrade.stopLossPrice.toFixed(2)} | TP=$${activeTrade.takeProfitPrice.toFixed(2)} | Expected Net=₹${activeTrade.expectedNetProfitInr.toFixed(2)}`,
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
