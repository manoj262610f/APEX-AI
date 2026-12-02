import express from 'express';
import {
  DEFAULT_EXCHANGE_ID,
  DEFAULT_WATCHLIST_SYMBOLS,
  type Timeframe,
} from '../../shared/constants/trading.ts';
import {
  AiAnalyzeRequestSchema,
  AutonomousStartSchema,
  BacktestRequestSchema,
  ConnectExchangeAccountSchema,
  PlaceDemoOrderSchema,
  PositionSizeRequestSchema,
  ProfitTargetPreviewSchema,
  RiskConfigUpdateSchema,
  RotateExchangeAccountSchema,
  SymbolSchema,
  TimeframeSchema,
} from '../../shared/schemas/trading.ts';
import type { GeminiMarketAnalyzer } from '../ai/geminiAnalyzer.ts';
import { MarketAnalysisEngine } from '../analysis/marketAnalysisEngine.ts';
import { runBacktestSimulation } from '../backtesting/engine.ts';
import { buildDeploymentStatusReport } from '../config/deploymentProbe.ts';
import type { DurableTradingStore } from '../database/store.ts';
import { ExchangeApiError } from '../exchange/errorHandler.ts';
import type { DeltaExchangeClient } from '../exchange/exchangeClient.ts';
import { FxRateService } from '../exchange/fxRateService.ts';
import { DeltaExchangeAdapter } from '../exchanges/delta/DeltaAdapter.ts';
import { defaultExchangeRegistry, type ExchangeRegistry } from '../exchanges/ExchangeRegistry.ts';
import type { DemoExecutionEngine } from '../execution/engine.ts';
import { extractFeatureVectorAt } from '../features/pipeline.ts';
import { filterConfirmedCandles } from '../indicators/calculations.ts';
import { computeIndicatorSeriesCached } from '../indicators/cachedIndicators.ts';
import type { HistoricalBackfillService } from '../market-data/backfill.ts';
import type { MarketDataEngine } from '../market-data/engine.ts';
import {
  attachOptionalOperator,
  getRateLimiterMetrics,
  requireOperatorAuth,
  type AuthenticatedOperator,
  type RequestWithOperator,
} from '../middleware/auth.ts';
import type { SystemMonitor } from '../monitoring/logger.ts';
import { AutonomousOrchestrator } from '../orchestrator/autonomousOrchestrator.ts';
import type { PortfolioManager } from '../portfolio/manager.ts';
import { CalibratedPredictionEngine } from '../prediction/calibratedModel.ts';
import { DeepLearningResearchEngine } from '../research/deepLearningEngine.ts';
import { DerivativesIntelligenceEngine } from '../research/derivativesIntelligence.ts';
import { QuantitativeResearchEngine } from '../research/quantitativeEngine.ts';
import { StrategyResearchEngine } from '../research/strategyResearchEngine.ts';
import { calculateRecommendedPositionSize, type RiskEngine } from '../risk/engine.ts';
import type { StrategyEngine } from '../strategies/engine.ts';
import { WorkspaceAccessError, type WorkspaceManager } from '../workspace/workspaceManager.ts';

export interface ApiRouterDeps {
  store: DurableTradingStore;
  exchange: DeltaExchangeClient;
  marketData: MarketDataEngine;
  backfill: HistoricalBackfillService;
  analyzer: GeminiMarketAnalyzer;
  strategies: StrategyEngine;
  riskEngine: RiskEngine;
  portfolio: PortfolioManager;
  execution: DemoExecutionEngine;
  monitor: SystemMonitor;
  fxService?: FxRateService;
  analysisEngine?: MarketAnalysisEngine;
  predictionEngine?: CalibratedPredictionEngine;
  researchEngine?: StrategyResearchEngine;
  orchestrator?: AutonomousOrchestrator;
  exchangeRegistry?: ExchangeRegistry;
  workspaceManager?: WorkspaceManager;
  customTokenVerifier?: (token: string) => Promise<AuthenticatedOperator>;
}

interface ScopedExecutionContext {
  store: DurableTradingStore;
  exchange: DeltaExchangeClient;
  riskEngine: RiskEngine;
  portfolio: PortfolioManager;
  execution: DemoExecutionEngine;
  analysisEngine: MarketAnalysisEngine;
  predictionEngine: CalibratedPredictionEngine;
  researchEngine: StrategyResearchEngine;
  orchestrator: AutonomousOrchestrator;
  accountId: string | null;
}

export function createApiRouter(deps: ApiRouterDeps): express.Router {
  const router = express.Router();
  const authGuard = requireOperatorAuth(deps.customTokenVerifier);
  router.use(attachOptionalOperator(deps.customTokenVerifier));

  const fxService = deps.fxService ?? new FxRateService();
  const exchangeRegistry = deps.exchangeRegistry ?? defaultExchangeRegistry;
  const defaultAnalysisEngine = deps.analysisEngine ?? new MarketAnalysisEngine(deps.store, deps.marketData);
  const defaultPredictionEngine = deps.predictionEngine ?? new CalibratedPredictionEngine(deps.store);
  const defaultResearchEngine = deps.researchEngine ?? new StrategyResearchEngine(deps.store);
  const quantitativeEngine = new QuantitativeResearchEngine(deps.marketData);
  const deepLearningEngine = new DeepLearningResearchEngine(deps.marketData);
  const derivativesEngine = new DerivativesIntelligenceEngine(deps.store, deps.marketData);
  const defaultOrchestrator =
    deps.orchestrator ??
    new AutonomousOrchestrator({
      store: deps.store,
      exchange: deps.exchange,
      marketData: deps.marketData,
      backfill: deps.backfill,
      analysisEngine: defaultAnalysisEngine,
      predictionEngine: defaultPredictionEngine,
      fxService,
      riskEngine: deps.riskEngine,
      portfolio: deps.portfolio,
      execution: deps.execution,
      analyzer: deps.analyzer,
      monitor: deps.monitor,
    });

  const getRequestedAccountId = (req: express.Request): string => {
    const hdr = req.headers['x-apex-account-id'];
    if (typeof hdr === 'string' && hdr.trim()) return hdr.trim();
    if (typeof req.query.accountId === 'string' && req.query.accountId.trim()) {
      return req.query.accountId.trim();
    }
    if (
      req.body &&
      typeof req.body === 'object' &&
      typeof (req.body as Record<string, unknown>).accountId === 'string'
    ) {
      return String((req.body as Record<string, unknown>).accountId).trim();
    }
    return '';
  };

  const resolveScopedContext = (req: RequestWithOperator): ScopedExecutionContext => {
    const accountId = getRequestedAccountId(req);
    if (accountId && deps.workspaceManager) {
      if (!req.operator?.uid) {
        throw new WorkspaceAccessError(
          'Authentication required to access a connected exchange account.',
          401
        );
      }
      const ws = deps.workspaceManager.resolveWorkspace(req.operator.uid, accountId);
      return {
        store: ws.store,
        exchange: ws.exchange,
        riskEngine: ws.riskEngine,
        portfolio: ws.portfolio,
        execution: ws.execution,
        analysisEngine: ws.analysisEngine,
        predictionEngine: ws.predictionEngine,
        researchEngine: ws.researchEngine,
        orchestrator: ws.orchestrator,
        accountId: ws.accountId,
      };
    }

    return {
      store: deps.store,
      exchange: deps.exchange,
      riskEngine: deps.riskEngine,
      portfolio: deps.portfolio,
      execution: deps.execution,
      analysisEngine: defaultAnalysisEngine,
      predictionEngine: defaultPredictionEngine,
      researchEngine: defaultResearchEngine,
      orchestrator: defaultOrchestrator,
      accountId: null,
    };
  };

  const handleWorkspaceError = (res: express.Response, err: unknown): boolean => {
    if (err instanceof WorkspaceAccessError) {
      res.status(err.statusCode).json({ error: err.message });
      return true;
    }
    return false;
  };

  router.get('/health', (_req, res) => {
    const status = deps.monitor.getStatus();
    res.json({
      ok: true,
      service: 'APEX_AI',
      tradingMode: 'DEMO',
      status,
    });
  });

  // Verified Exchange Registry & Dynamic Instrument Metadata
  router.get('/exchanges', (_req, res) => {
    res.json({
      exchanges: exchangeRegistry.listSupportedExchanges(),
      defaultExchangeId: DEFAULT_EXCHANGE_ID,
      tradingMode: 'DEMO',
    });
  });

  router.get('/instruments', async (req, res) => {
    const exchangeId =
      typeof req.query.exchangeId === 'string' && req.query.exchangeId.trim()
        ? req.query.exchangeId.trim()
        : DEFAULT_EXCHANGE_ID;
    const eligibleOnly = req.query.eligibleOnly === 'true' || req.query.eligibleOnly === '1';

    const def = exchangeRegistry.getExchangeDefinition(exchangeId);
    if (!def) {
      return res.status(400).json({
        error: `Exchange "${exchangeId}" is not implemented or verified in APEX_AI.`,
      });
    }

    let products = Object.values(deps.store.getState().products);
    if (products.length === 0) {
      try {
        const adapter = exchangeRegistry.createAdapter(exchangeId);
        products = await adapter.fetchInstruments();
        if (products.length > 0) {
          deps.marketData.ingestProducts(products);
        }
      } catch (err) {
        return res.status(502).json({
          error:
            err instanceof Error
              ? err.message
              : `Unable to load verified instruments for ${exchangeId}.`,
        });
      }
    }

    const adapter =
      exchangeId === DEFAULT_EXCHANGE_ID
        ? new DeltaExchangeAdapter(deps.exchange)
        : (exchangeRegistry.createAdapter(exchangeId) as DeltaExchangeAdapter);
    const validated = adapter.validateInstruments(products);
    const filtered = eligibleOnly ? validated.filter((i) => i.eligibleForTrading) : validated;

    return res.json({
      exchangeId,
      instruments: filtered,
      eligibleCount: validated.filter((i) => i.eligibleForTrading).length,
      totalCount: validated.length,
    });
  });

  // Encrypted Per-Operator Exchange Account Management (Secrets Never Returned)
  router.get('/accounts', authGuard, (req: RequestWithOperator, res) => {
    if (!deps.workspaceManager) {
      return res.json({
        accounts: [],
        vaultAvailable: false,
        serverEnvConfigured: !deps.exchange.isReadOnly(),
      });
    }
    const accounts = deps.workspaceManager.listAccounts(req.operator!.uid);
    return res.json({
      accounts,
      vaultAvailable: true,
      serverEnvConfigured: !deps.exchange.isReadOnly(),
    });
  });

  router.post('/accounts/connect', authGuard, async (req: RequestWithOperator, res) => {
    const parsed = ConnectExchangeAccountSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Invalid exchange account connection payload.',
        issues: parsed.error.issues,
      });
    }
    if (!deps.workspaceManager) {
      return res.status(503).json({
        error: 'Credential vault is not initialized on this server instance.',
      });
    }
    try {
      const account = await deps.workspaceManager.connectAccount(req.operator!.uid, parsed.data);
      return res.status(201).json({ account });
    } catch (err) {
      if (handleWorkspaceError(res, err)) return;
      return res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to connect exchange account.',
      });
    }
  });

  router.post('/accounts/:accountId/verify', authGuard, async (req: RequestWithOperator, res) => {
    if (!deps.workspaceManager) {
      return res.status(503).json({ error: 'Credential vault unavailable.' });
    }
    try {
      const account = await deps.workspaceManager.verifyAccount(
        req.operator!.uid,
        String(req.params.accountId)
      );
      return res.json({ account });
    } catch (err) {
      if (handleWorkspaceError(res, err)) return;
      return res.status(502).json({
        error: err instanceof Error ? err.message : 'Account verification failed.',
      });
    }
  });

  router.post('/accounts/:accountId/rotate', authGuard, async (req: RequestWithOperator, res) => {
    const parsed = RotateExchangeAccountSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Invalid API credential rotation payload.',
        issues: parsed.error.issues,
      });
    }
    if (!deps.workspaceManager) {
      return res.status(503).json({ error: 'Credential vault unavailable.' });
    }
    try {
      const account = await deps.workspaceManager.rotateAccount(
        req.operator!.uid,
        String(req.params.accountId),
        parsed.data
      );
      return res.json({ account });
    } catch (err) {
      if (handleWorkspaceError(res, err)) return;
      return res.status(400).json({
        error: err instanceof Error ? err.message : 'Credential rotation failed.',
      });
    }
  });

  router.delete('/accounts/:accountId', authGuard, async (req: RequestWithOperator, res) => {
    if (!deps.workspaceManager) {
      return res.status(503).json({ error: 'Credential vault unavailable.' });
    }
    try {
      const removed = await deps.workspaceManager.disconnectAccount(
        req.operator!.uid,
        String(req.params.accountId)
      );
      return res.json({ disconnected: removed, accountId: String(req.params.accountId) });
    } catch (err) {
      if (handleWorkspaceError(res, err)) return;
      return res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to disconnect account.',
      });
    }
  });

  router.get('/dashboard', async (req: RequestWithOperator, res) => {
    try {
      const ctx = resolveScopedContext(req);
      const monitoring = deps.monitor.getStatus();
      const portfolio = ctx.portfolio.getSummary();
      const state = ctx.store.getState();

      const btcCandles = deps.marketData.getConfirmedCandles('BTCUSD', '15m', 60);
      const btcIndicators =
        btcCandles.length > 0 ? computeIndicatorSeriesCached('BTCUSD', '15m', btcCandles) : [];
      const lastBtcInd = btcIndicators.length > 0 ? btcIndicators[btcIndicators.length - 1] : null;

      return res.json({
        monitoring,
        portfolio,
        accountId: ctx.accountId,
        marketVolatilityPct: lastBtcInd?.volatilityPct ?? null,
        activeStrategiesCount: state.strategies.filter((s) => s.enabled).length,
        openPositions: state.positions,
        latestSignals: deps.store.getState().signals.slice(0, 8),
        recentOrders: state.orders.slice(0, 8),
        recentSystemEvents: deps.store.getState().systemEvents.slice(0, 12),
        tickers: DEFAULT_WATCHLIST_SYMBOLS.map((sym) => deps.marketData.getTicker(sym)).filter(Boolean),
      });
    } catch (err) {
      if (handleWorkspaceError(res, err)) return;
      return res.status(500).json({ error: 'Failed to load dashboard data.' });
    }
  });

  router.get('/markets/overview', (_req, res) => {
    const state = deps.store.getState();
    const products = Object.values(state.products)
      .filter((p) => p.contractType === 'perpetual_futures' || (DEFAULT_WATCHLIST_SYMBOLS as readonly string[]).includes(p.symbol))
      .slice(0, 60);
    const tickers = Object.values(state.tickers);
    const orderBooks = Object.values(state.orderBooks);
    const availableSymbols = deps.marketData.getAvailableSymbols();

    res.json({
      watchlist: [...DEFAULT_WATCHLIST_SYMBOLS],
      availableSymbols,
      products,
      tickers,
      orderBooks,
    });
  });

  router.get('/markets/candles', (req, res) => {
    const symParse = SymbolSchema.safeParse(String(req.query.symbol || 'BTCUSD').toUpperCase());
    const tfParse = TimeframeSchema.safeParse(String(req.query.timeframe || '15m'));
    const limit = Math.min(2000, Math.max(10, Number(req.query.limit || 300)));

    if (!symParse.success || !tfParse.success) {
      return res.status(400).json({ error: 'Invalid symbol or timeframe query parameter.' });
    }

    const candles = deps.marketData.getCandles(symParse.data, tfParse.data, limit);
    const quality = deps.marketData.getDataQualityReport(symParse.data, tfParse.data);
    return res.json({
      symbol: symParse.data,
      timeframe: tfParse.data,
      candles,
      quality,
    });
  });

  router.get('/markets/depth', async (req, res) => {
    const symParse = SymbolSchema.safeParse(String(req.query.symbol || 'BTCUSD').toUpperCase());
    if (!symParse.success) {
      return res.status(400).json({ error: 'Invalid symbol query parameter.' });
    }
    const symbol = symParse.data;
    let depth = deps.marketData.getOrderBookDepth(symbol);
    if (!depth || Date.now() - depth.receivedAt > 30_000) {
      const product = deps.marketData.getProduct(symbol);
      const fetched = await deps.exchange.marketData
        .fetchOrderBookDepth(symbol, product?.contractValue ?? 1)
        .catch(() => null);
      if (fetched) {
        deps.marketData.ingestOrderBookDepth(fetched.depth);
        deps.marketData.ingestOrderBook(fetched.l1);
        depth = fetched.depth;
      }
    }
    return res.json({
      symbol,
      depth,
      l1: deps.marketData.getOrderBook(symbol),
    });
  });

  router.get('/markets/trades', async (req, res) => {
    const symParse = SymbolSchema.safeParse(String(req.query.symbol || 'BTCUSD').toUpperCase());
    if (!symParse.success) {
      return res.status(400).json({ error: 'Invalid symbol query parameter.' });
    }
    const symbol = symParse.data;
    let trades = deps.marketData.getRecentTrades(symbol, 50);
    if (trades.length === 0) {
      const fetched = await deps.exchange.marketData.fetchRecentTrades(symbol).catch(() => []);
      if (fetched.length > 0) {
        deps.marketData.ingestTrades(symbol, fetched);
        trades = deps.marketData.getRecentTrades(symbol, 50);
      }
    }
    return res.json({ symbol, trades });
  });

  router.get('/markets/revisions', (_req, res) => {
    return res.json({
      revisions: deps.store.getState().candleRevisionsLog.slice(0, 100),
    });
  });

  router.post('/markets/backfill', authGuard, async (req, res) => {
    const symParse = SymbolSchema.safeParse(String(req.body?.symbol || 'BTCUSD').toUpperCase());
    const tfParse = TimeframeSchema.safeParse(String(req.body?.timeframe || '15m'));
    const bars = Math.min(2000, Math.max(50, Number(req.body?.bars || 300)));

    if (!symParse.success || !tfParse.success) {
      return res.status(400).json({ error: 'Invalid symbol or timeframe.' });
    }

    try {
      const result = await deps.backfill.backfillSeries(symParse.data, tfParse.data, bars);
      deps.strategies.evaluateAllEnabledForSymbol(symParse.data);
      return res.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Backfill failed';
      return res.status(502).json({ error: message });
    }
  });

  router.get('/indicators', (req, res) => {
    const symParse = SymbolSchema.safeParse(String(req.query.symbol || 'BTCUSD').toUpperCase());
    const tfParse = TimeframeSchema.safeParse(String(req.query.timeframe || '15m'));
    if (!symParse.success || !tfParse.success) {
      return res.status(400).json({ error: 'Invalid symbol or timeframe.' });
    }
    const candles = deps.marketData.getConfirmedCandles(symParse.data, tfParse.data, 400);
    const series = computeIndicatorSeriesCached(symParse.data, tfParse.data, candles);
    const latest = series.length > 0 ? series[series.length - 1] : null;
    const features =
      candles.length > 0 && series.length > 0
        ? extractFeatureVectorAt({
            symbol: symParse.data,
            timeframe: tfParse.data,
            candles,
            indicators: series,
            index: series.length - 1,
            orderBook: deps.marketData.getOrderBook(symParse.data),
          })
        : null;

    return res.json({
      symbol: symParse.data,
      timeframe: tfParse.data,
      latest,
      features,
      series: series.slice(-120),
    });
  });

  router.get('/ai/history', (_req, res) => {
    res.json({
      analyses: deps.store.getState().aiAnalyses.slice(0, 50),
    });
  });

  router.post('/ai/analyze', authGuard, async (req, res) => {
    const parsed = AiAnalyzeRequestSchema.safeParse({
      symbol: String(req.body?.symbol || 'BTCUSD').toUpperCase(),
      timeframe: req.body?.timeframe || '15m',
      strategyId: req.body?.strategyId,
    });
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid AI analysis request payload.' });
    }

    const { symbol, timeframe } = parsed.data;
    const riskCfg = deps.riskEngine.getConfig();
    if (deps.marketData.isSymbolDataStale(symbol, riskCfg.maxDataStalenessMs)) {
      return res.status(400).json({
        error: `Live ticker data for ${symbol} is stale or unavailable. Refresh market data before running AI analysis.`,
      });
    }

    const candles = deps.marketData.getConfirmedCandles(symbol, timeframe, 400);
    if (candles.length < 35) {
      return res.status(400).json({
        error: `Insufficient candle history for ${symbol} (${timeframe}). Run backfill first (minimum 35 bars).`,
      });
    }

    const series = computeIndicatorSeriesCached(symbol, timeframe, candles);
    const lastIdx = series.length - 1;
    const features = extractFeatureVectorAt({
      symbol,
      timeframe,
      candles,
      indicators: series,
      index: lastIdx,
      orderBook: deps.marketData.getOrderBook(symbol),
    });

    if (!features) {
      return res.status(400).json({ error: 'Failed to compute feature vector.' });
    }

    const htf: Timeframe = timeframe === '4h' || timeframe === '1d' ? '1d' : '4h';
    const htfCandles = deps.marketData.getConfirmedCandles(symbol, htf, 250);
    let higherTimeframeContext: {
      timeframe: Timeframe;
      trendBias: 'bullish' | 'bearish' | 'neutral';
      rsi14: number | null;
      adx14: number | null;
    } | null = null;
    if (htfCandles.length >= 30) {
      const htfInd = computeIndicatorSeriesCached(symbol, htf, htfCandles);
      const lastHtf = htfInd[htfInd.length - 1];
      if (lastHtf) {
        let trendBias: 'bullish' | 'bearish' | 'neutral' = 'neutral';
        if (lastHtf.ema50 !== null && lastHtf.ema21 !== null) {
          if (lastHtf.close > lastHtf.ema50 && lastHtf.ema21 > lastHtf.ema50) trendBias = 'bullish';
          else if (lastHtf.close < lastHtf.ema50 && lastHtf.ema21 < lastHtf.ema50) trendBias = 'bearish';
        }
        higherTimeframeContext = {
          timeframe: htf,
          trendBias,
          rsi14: lastHtf.rsi14,
          adx14: lastHtf.adx14,
        };
      }
    }

    const latestSignal =
      deps.store.getState().signals.find((s) => s.symbol === symbol && s.timeframe === timeframe) || null;
    const orderBook = deps.marketData.getOrderBook(symbol);
    const depth = deps.marketData.getOrderBookDepth(symbol);
    const ticker = deps.marketData.getTicker(symbol);

    try {
      const analysis = await deps.analyzer.analyzeMarket({
        symbol,
        timeframe,
        indicators: series[lastIdx],
        features,
        higherTimeframeContext,
        latestSignal,
        dataIsStale: false,
        marketMicrostructure: {
          spreadPct: orderBook?.spreadPct ?? null,
          liquidityUsd: depth ? depth.bidLiquidityUsd + depth.askLiquidityUsd : null,
          fundingRate: ticker?.fundingRate ?? null,
          candleCount: candles.length,
        },
      });
      return res.json({ analysis });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'AI analysis failed';
      return res.status(502).json({ error: message });
    }
  });

  router.get('/strategies', (_req, res) => {
    res.json({
      strategies: deps.strategies.getStrategies(),
    });
  });

  router.post('/strategies/:id/toggle', authGuard, (req, res) => {
    const id = String(req.params.id || '');
    const enabled = Boolean(req.body?.enabled);
    const updated = deps.strategies.toggleStrategy(id, enabled);
    if (!updated) {
      return res.status(404).json({ error: 'Strategy not found.' });
    }
    deps.monitor.log('INFO', 'Strategy', `Strategy ${updated.name} ${enabled ? 'enabled' : 'disabled'}`);
    return res.json({ strategy: updated });
  });

  router.post('/signals/evaluate', authGuard, (req, res) => {
    const symParse = SymbolSchema.safeParse(String(req.body?.symbol || 'BTCUSD').toUpperCase());
    if (!symParse.success) {
      return res.status(400).json({ error: 'Invalid symbol.' });
    }
    const signals = deps.strategies.evaluateAllEnabledForSymbol(symParse.data);
    return res.json({ signals });
  });

  router.get('/signals', (req, res) => {
    const symbolFilter = typeof req.query.symbol === 'string' ? req.query.symbol.toUpperCase() : null;
    const directionFilter = typeof req.query.direction === 'string' ? req.query.direction.toUpperCase() : null;
    let list = deps.store.getState().signals;
    if (symbolFilter) list = list.filter((s) => s.symbol === symbolFilter);
    if (directionFilter) list = list.filter((s) => s.direction === directionFilter);
    res.json({ signals: list.slice(0, 100) });
  });

  router.get('/backtest/history', (_req, res) => {
    res.json({
      runs: deps.store.getState().backtestRuns.slice(0, 25),
    });
  });

  router.post('/backtest/run', authGuard, async (req, res) => {
    const parsed = BacktestRequestSchema.safeParse({
      ...req.body,
      symbol: String(req.body?.symbol || 'BTCUSD').toUpperCase(),
    });
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid backtest parameters.' });
    }

    const {
      strategyId,
      symbol,
      timeframe,
      initialCapital,
      feeRateBps,
      slippageBps,
      fundingRatePer8hBps,
      limit,
      exitOnOppositeSignal,
    } = parsed.data;
    const strategy = deps.strategies.getStrategies().find((s) => s.id === strategyId);
    if (!strategy) {
      return res.status(404).json({ error: 'Strategy not found.' });
    }

    let candles = filterConfirmedCandles(
      deps.marketData.getCandles(symbol, timeframe, limit),
      timeframe
    );
    if (candles.length < 100) {
      await deps.backfill.backfillSeries(symbol, timeframe, Math.max(300, limit)).catch(() => undefined);
      candles = filterConfirmedCandles(
        deps.marketData.getCandles(symbol, timeframe, limit),
        timeframe
      );
    }

    if (candles.length < 50) {
      return res.status(400).json({
        error: `Only ${candles.length} historical candles available for ${symbol} (${timeframe}). Minimum 50 required.`,
      });
    }

    try {
      const result = runBacktestSimulation({
        strategy,
        symbol,
        timeframe: timeframe as Timeframe,
        candles,
        initialCapital,
        feeRateBps,
        slippageBps,
        fundingRatePer8hBps,
        exitOnOppositeSignal,
      });
      deps.store.addBacktestRun(result);
      deps.monitor.log(
        'INFO',
        'Backtest',
        `Completed backtest ${strategy.name} on ${symbol} (${timeframe}): OOS Net=${result.outOfSampleMetrics.netProfit}, Trades=${result.trades.length}`
      );
      return res.json({ run: result });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Backtest simulation failed';
      return res.status(400).json({ error: msg });
    }
  });

  router.post('/risk/position-size', (req: RequestWithOperator, res) => {
    try {
      const ctx = resolveScopedContext(req);
      const parsed = PositionSizeRequestSchema.safeParse({
        ...req.body,
        symbol: String(req.body?.symbol || 'BTCUSD').toUpperCase(),
      });
      if (!parsed.success) {
        return res.status(400).json({ error: 'Invalid position sizing parameters.' });
      }

      const cfg = ctx.riskEngine.getConfig();
      const portfolio = ctx.portfolio.getSummary();
      const product = deps.marketData.getProduct(parsed.data.symbol);
      const equity = parsed.data.accountEquityUsd ?? portfolio.totalEquity ?? 10000;
      const riskPct = parsed.data.riskPct ?? cfg.perTradeRiskPct;
      const leverage = Math.min(cfg.maxLeverage, parsed.data.leverage ?? 2);

      const calc = calculateRecommendedPositionSize({
        symbol: parsed.data.symbol,
        entryPrice: parsed.data.entryPrice,
        stopLoss: parsed.data.stopLoss,
        takeProfit: parsed.data.takeProfit,
        accountEquityUsd: equity,
        riskPct,
        leverage,
        contractValue: product?.contractValue ?? 1,
        maxPositionSizeUsd: cfg.maxPositionSizeUsd,
      });

      return res.json({ calculation: calc });
    } catch (err) {
      if (handleWorkspaceError(res, err)) return;
      return res.status(400).json({ error: 'Position sizing calculation failed.' });
    }
  });

  const sendExchangeError = (
    exchange: DeltaExchangeClient,
    res: express.Response,
    err: unknown,
    fallbackMsg: string
  ) => {
    const observedIp =
      typeof exchange.account?.getObservedOutboundIp === 'function'
        ? exchange.account.getObservedOutboundIp()
        : null;
    if (err instanceof ExchangeApiError) {
      const httpStatus =
        err.category === 'MISSING_CREDENTIALS' || err.category === 'AUTH_ERROR'
          ? 401
          : err.category === 'ENVIRONMENT_MISMATCH'
            ? 403
            : err.category === 'RATE_LIMIT'
              ? 429
              : err.category === 'TIMEOUT' || err.category === 'UNAVAILABLE'
                ? 503
                : 502;
      if (err.category === 'AUTH_ERROR' && exchange === deps.exchange) {
        const until =
          typeof exchange.account?.getAuthCooldownUntil === 'function'
            ? exchange.account.getAuthCooldownUntil()
            : 0;
        deps.monitor.setPrivateAuthFailure({
          status: 'PRIVATE_ACCOUNT_API_DISCONNECTED',
          error: err.message,
          errorCode: err.exchangeCode ?? err.category,
          outboundIp: err.clientIp ?? observedIp,
          nextRetryAt: until > Date.now() ? new Date(until).toISOString() : null,
        });
      }
      return res.status(httpStatus).json({
        error: err.message,
        category: err.category,
        errorCode: err.exchangeCode ?? null,
        outboundIp: err.clientIp ?? observedIp,
        environment: 'DELTA_INDIA_TESTNET',
        readOnlyMode: true,
        orderExecutionEnabled: false,
      });
    }
    const msg = err instanceof Error ? err.message : fallbackMsg;
    return res.status(502).json({
      error: msg,
      category: 'NETWORK_ERROR',
      outboundIp: observedIp,
      environment: 'DELTA_INDIA_TESTNET',
      readOnlyMode: true,
      orderExecutionEnabled: false,
    });
  };

  const handleDeltaHealthCheck = async (req: RequestWithOperator, res: express.Response) => {
    let exchange = deps.exchange;
    try {
      const ctx = resolveScopedContext(req);
      exchange = ctx.exchange;
      const force = req.query.force === 'true' || req.query.force === '1';
      const monStatus = deps.monitor.getStatus();
      const verifier = (
        exchange as {
          verifyConnectionStatus?: (opts?: {
            force?: boolean;
            publicRestHealthy?: boolean;
            publicRestDegraded?: boolean;
            publicWsStatus?: 'connected' | 'reconnecting' | 'disconnected';
          }) => Promise<import('../../shared/types/trading.ts').DeltaConnectionStatus>;
        }
      ).verifyConnectionStatus;

      if (typeof verifier === 'function') {
        const status = await verifier.call(exchange, {
          force,
          publicRestHealthy: monStatus.restApiStatus === 'healthy',
          publicRestDegraded: monStatus.restApiStatus === 'degraded',
          publicWsStatus: monStatus.wsStatus,
        });
        if (exchange === deps.exchange) {
          deps.monitor.syncDeltaConnectivityDiagnostic(status);
        }
        return res.json(status);
      }
      const hasCreds = !exchange.isReadOnly();
      return res.json({
        connected: hasCreds,
        publicMarketDataConnected: monStatus.restApiStatus === 'healthy' || monStatus.wsStatus === 'connected',
        privateAccountApiConnected: hasCreds,
        publicMarketDataStatus: monStatus.publicMarketDataStatus,
        privateAccountApiStatus: hasCreds
          ? 'PRIVATE_ACCOUNT_API_CONNECTED'
          : 'PRIVATE_ACCOUNT_API_UNCONFIGURED',
        status: hasCreds ? 'connected_read_only' : 'missing_credentials',
        tradingMode: 'DEMO',
        readOnlyMode: true,
        orderExecutionEnabled: false,
        environment: 'DELTA_INDIA_TESTNET',
        credentialsConfigured: hasCreds,
        environmentValid: true,
        accountVerified: false,
        outboundIp: null,
        message: hasCreds
          ? 'Delta testnet credentials configured.'
          : 'DELTA_API_KEY and DELTA_API_SECRET are not configured.',
        account: null,
        checkedAt: new Date().toISOString(),
      });
    } catch (err) {
      if (handleWorkspaceError(res, err)) return;
      return sendExchangeError(exchange, res, err, 'Failed to check Delta testnet connectivity');
    }
  };

  router.get('/delta/status', handleDeltaHealthCheck);
  router.get('/delta/health', handleDeltaHealthCheck);

  router.get('/delta/account', async (req: RequestWithOperator, res) => {
    let exchange = deps.exchange;
    try {
      const ctx = resolveScopedContext(req);
      exchange = ctx.exchange;
      const profileFetcher = (
        exchange.account as { fetchAccountProfile?: () => Promise<unknown> }
      ).fetchAccountProfile;
      if (typeof profileFetcher !== 'function') {
        return res.status(501).json({ error: 'Account profile verification is not available.' });
      }
      const account = await profileFetcher.call(exchange.account);
      return res.json({
        status: 'connected_read_only',
        privateAccountApiStatus: 'PRIVATE_ACCOUNT_API_CONNECTED',
        tradingMode: 'DEMO',
        environment: 'DELTA_INDIA_TESTNET',
        readOnlyMode: true,
        orderExecutionEnabled: false,
        account,
      });
    } catch (err) {
      if (handleWorkspaceError(res, err)) return;
      return sendExchangeError(exchange, res, err, 'Failed to retrieve Delta testnet account identity');
    }
  });

  router.get('/delta/balances', async (req: RequestWithOperator, res) => {
    let exchange = deps.exchange;
    try {
      const ctx = resolveScopedContext(req);
      exchange = ctx.exchange;
      const balances = await exchange.account.fetchWalletBalances();
      return res.json({
        tradingMode: 'DEMO',
        environment: 'DELTA_INDIA_TESTNET',
        readOnlyMode: true,
        orderExecutionEnabled: false,
        balances,
      });
    } catch (err) {
      if (handleWorkspaceError(res, err)) return;
      return sendExchangeError(exchange, res, err, 'Failed to retrieve Delta testnet wallet balances');
    }
  });

  router.get('/delta/positions', async (req: RequestWithOperator, res) => {
    let exchange = deps.exchange;
    try {
      const ctx = resolveScopedContext(req);
      exchange = ctx.exchange;
      const positions = await exchange.positions.fetchMarginedPositions();
      return res.json({
        tradingMode: 'DEMO',
        environment: 'DELTA_INDIA_TESTNET',
        readOnlyMode: true,
        orderExecutionEnabled: false,
        positions,
      });
    } catch (err) {
      if (handleWorkspaceError(res, err)) return;
      return sendExchangeError(exchange, res, err, 'Failed to retrieve Delta testnet open positions');
    }
  });

  router.get('/delta/orders', async (req: RequestWithOperator, res) => {
    let exchange = deps.exchange;
    try {
      const ctx = resolveScopedContext(req);
      exchange = ctx.exchange;
      const orders = await exchange.orders.fetchOpenOrders();
      return res.json({
        tradingMode: 'DEMO',
        environment: 'DELTA_INDIA_TESTNET',
        readOnlyMode: true,
        orderExecutionEnabled: false,
        orders,
      });
    } catch (err) {
      if (handleWorkspaceError(res, err)) return;
      return sendExchangeError(exchange, res, err, 'Failed to retrieve Delta testnet open orders');
    }
  });

  router.get('/portfolio', async (req: RequestWithOperator, res) => {
    try {
      const ctx = resolveScopedContext(req);
      const summary = ctx.portfolio.getSummary();
      return res.json({
        summary,
        history: ctx.store.getState().portfolioHistory.slice(-150),
      });
    } catch (err) {
      if (handleWorkspaceError(res, err)) return;
      return res.status(500).json({ error: 'Failed to retrieve portfolio summary.' });
    }
  });

  router.post('/portfolio/reconcile', authGuard, async (req: RequestWithOperator, res) => {
    try {
      const ctx = resolveScopedContext(req);
      const summary = await ctx.portfolio.reconcile();
      return res.json({ summary });
    } catch (err) {
      if (handleWorkspaceError(res, err)) return;
      return res.status(502).json({ error: 'Portfolio reconciliation failed.' });
    }
  });

  router.get('/positions', (req: RequestWithOperator, res) => {
    try {
      const ctx = resolveScopedContext(req);
      return res.json({
        positions: ctx.portfolio.getOpenPositions(),
        credentialsConfigured: !ctx.exchange.isReadOnly(),
      });
    } catch (err) {
      if (handleWorkspaceError(res, err)) return;
      return res.status(500).json({ error: 'Failed to retrieve positions.' });
    }
  });

  router.get('/orders', (req: RequestWithOperator, res) => {
    try {
      const ctx = resolveScopedContext(req);
      const state = ctx.store.getState();
      return res.json({
        orders: state.orders.slice(0, 150),
        executionLogs: state.executionLogs.slice(0, 100),
        credentialsConfigured: !ctx.exchange.isReadOnly(),
      });
    } catch (err) {
      if (handleWorkspaceError(res, err)) return;
      return res.status(500).json({ error: 'Failed to retrieve order history.' });
    }
  });

  router.post('/orders', authGuard, async (req: RequestWithOperator, res) => {
    let ctx: ScopedExecutionContext;
    try {
      ctx = resolveScopedContext(req);
    } catch (err) {
      if (handleWorkspaceError(res, err)) return;
      return res.status(500).json({ error: 'Workspace error.' });
    }

    const parsed = PlaceDemoOrderSchema.safeParse({
      ...req.body,
      symbol: String(req.body?.symbol || '').toUpperCase(),
    });
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Invalid demo order request parameters.',
        issues: parsed.error.issues,
      });
    }

    try {
      const result = await ctx.execution.submitDemoOrder(parsed.data);
      if (!result.riskEvaluation.approved) {
        return res.status(422).json({
          error: result.riskEvaluation.reason,
          riskEvaluation: result.riskEvaluation,
        });
      }
      if (!result.order) {
        const msg = ctx.exchange.isReadOnly()
          ? 'Read-only mode active: Exchange testnet API credentials are missing.'
          : 'Order placement is disabled in DEMO read-only account connectivity mode.';
        return res.status(403).json({
          error: msg,
          riskEvaluation: result.riskEvaluation,
        });
      }
      return res.status(201).json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Order execution failed';
      return res.status(502).json({ error: msg });
    }
  });

  router.delete('/orders/:id', authGuard, async (req: RequestWithOperator, res) => {
    try {
      const ctx = resolveScopedContext(req);
      const updated = await ctx.execution.cancelDemoOrder(String(req.params.id));
      return res.json({ order: updated });
    } catch (err) {
      if (handleWorkspaceError(res, err)) return;
      const msg = err instanceof Error ? err.message : 'Failed to cancel order';
      return res.status(400).json({ error: msg });
    }
  });

  router.get('/risk', (req: RequestWithOperator, res) => {
    try {
      const ctx = resolveScopedContext(req);
      return res.json({
        config: ctx.riskEngine.getConfig(),
        events: ctx.store.getState().riskEvents.slice(0, 100),
      });
    } catch (err) {
      if (handleWorkspaceError(res, err)) return;
      return res.status(500).json({ error: 'Failed to retrieve risk configuration.' });
    }
  });

  router.post('/risk/config', authGuard, (req: RequestWithOperator, res) => {
    try {
      const ctx = resolveScopedContext(req);
      const parsed = RiskConfigUpdateSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: 'Invalid risk configuration parameters.' });
      }
      const updated = ctx.riskEngine.updateConfig(parsed.data);
      deps.monitor.log('INFO', 'RiskEngine', 'Risk parameters updated by operator');
      return res.json({ config: updated });
    } catch (err) {
      if (handleWorkspaceError(res, err)) return;
      return res.status(400).json({ error: 'Failed to update risk configuration.' });
    }
  });

  router.post('/risk/kill-switch', authGuard, (req: RequestWithOperator, res) => {
    try {
      const ctx = resolveScopedContext(req);
      const active = Boolean(req.body?.active);
      const reason =
        typeof req.body?.reason === 'string' && req.body.reason.trim()
          ? req.body.reason.trim().slice(0, 200)
          : active
            ? 'Operator activated emergency kill switch'
            : 'Operator reset emergency kill switch';
      const updated = ctx.riskEngine.setKillSwitch(active, reason);
      deps.monitor.log(active ? 'CRITICAL' : 'INFO', 'RiskEngine', reason);
      return res.json({ config: updated });
    } catch (err) {
      if (handleWorkspaceError(res, err)) return;
      return res.status(400).json({ error: 'Failed to toggle kill switch.' });
    }
  });

  router.get('/monitoring', (_req, res) => {
    const state = deps.store.getState();
    const qualityReports = DEFAULT_WATCHLIST_SYMBOLS.map((sym) =>
      deps.marketData.getDataQualityReport(sym, '15m')
    );
    const rateLimits = {
      backendLimiter: getRateLimiterMetrics(),
      deltaRest:
        typeof deps.exchange.rest?.getDiagnostics === 'function'
          ? deps.exchange.rest.getDiagnostics()
          : null,
      gemini:
        typeof deps.analyzer?.getDiagnostics === 'function'
          ? deps.analyzer.getDiagnostics()
          : null,
    };
    res.json({
      status: deps.monitor.getStatus(),
      events: state.systemEvents.slice(0, 150),
      backfillStatus: Object.values(state.backfillStatus),
      qualityReports,
      rateLimits,
    });
  });

  router.get('/deployment/status', async (req: RequestWithOperator, res) => {
    try {
      const ctx = resolveScopedContext(req);
      const forceRefresh = req.query.refresh === 'true' || req.query.refresh === '1';
      const restDiagnostics =
        typeof ctx.exchange.rest?.getDiagnostics === 'function'
          ? ctx.exchange.rest.getDiagnostics()
          : null;
      const report = await buildDeploymentStatusReport({
        exchange: ctx.exchange,
        monitorStatus: deps.monitor.getStatus(),
        restDiagnostics,
        forceRefresh,
      });
      return res.json(report);
    } catch (err) {
      if (handleWorkspaceError(res, err)) return;
      return res.status(500).json({ error: 'Failed to inspect deployment readiness status.' });
    }
  });

  // FX Rate (USD -> INR verified source)
  router.get('/fx/inr', async (req, res) => {
    const force = req.query.force === 'true' || req.query.force === '1';
    const quote = await fxService.getUsdToInrRate(force);
    return res.json({ quote });
  });

  // Autonomous Profit-Target Engine Routes
  router.get('/autonomous/status', async (req: RequestWithOperator, res) => {
    try {
      const ctx = resolveScopedContext(req);
      const state = ctx.store.getState();
      const fxQuote = await fxService.getUsdToInrRate().catch(() => null);
      const session = ctx.orchestrator.getSession();
      return res.json({
        session,
        activity: state.autonomousActivity.slice(0, 80),
        closedTrades: state.closedTrades.slice(0, 100),
        fxQuote,
        opportunity: session.lastOpportunity ?? session.lastAnalysis?.opportunity ?? null,
      });
    } catch (err) {
      if (handleWorkspaceError(res, err)) return;
      return res.status(500).json({ error: 'Failed to load autonomous status.' });
    }
  });

  router.post('/autonomous/preview-target', async (req: RequestWithOperator, res) => {
    let ctx: ScopedExecutionContext;
    try {
      ctx = resolveScopedContext(req);
    } catch (err) {
      if (handleWorkspaceError(res, err)) return;
      return res.status(500).json({ error: 'Workspace error.' });
    }

    const parsed = ProfitTargetPreviewSchema.safeParse({
      ...req.body,
      symbol: String(req.body?.symbol || 'BTCUSD').toUpperCase(),
    });
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Invalid profit-target preview parameters.',
        issues: parsed.error.issues,
      });
    }
    try {
      const preview = await ctx.orchestrator.previewTarget(parsed.data);
      return res.json(preview);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to compute profit target preview.';
      return res.status(502).json({ error: msg });
    }
  });

  router.post('/autonomous/start', authGuard, async (req: RequestWithOperator, res) => {
    let ctx: ScopedExecutionContext;
    try {
      ctx = resolveScopedContext(req);
    } catch (err) {
      if (handleWorkspaceError(res, err)) return;
      return res.status(500).json({ error: 'Workspace error.' });
    }

    const parsed = AutonomousStartSchema.safeParse({
      ...req.body,
      symbol: String(req.body?.symbol || 'BTCUSD').toUpperCase(),
    });
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Invalid autonomous start parameters.',
        issues: parsed.error.issues,
      });
    }
    try {
      const session = await ctx.orchestrator.startSession(parsed.data);
      return res.json({ session });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to start autonomous engine.';
      return res.status(422).json({ error: msg, session: ctx.orchestrator.getSession() });
    }
  });

  router.post('/autonomous/pause', authGuard, async (req: RequestWithOperator, res) => {
    try {
      const ctx = resolveScopedContext(req);
      const session = await ctx.orchestrator.pauseSession();
      return res.json({ session });
    } catch (err) {
      if (handleWorkspaceError(res, err)) return;
      return res.status(500).json({ error: 'Failed to pause autonomous session.' });
    }
  });

  router.post('/autonomous/stop', authGuard, async (req: RequestWithOperator, res) => {
    try {
      const ctx = resolveScopedContext(req);
      const closeOpen = req.body?.closeOpenPosition !== false;
      const session = await ctx.orchestrator.stopSession(closeOpen);
      return res.json({ session });
    } catch (err) {
      if (handleWorkspaceError(res, err)) return;
      return res.status(500).json({ error: 'Failed to stop autonomous session.' });
    }
  });

  router.post('/autonomous/emergency-stop', authGuard, async (req: RequestWithOperator, res) => {
    try {
      const ctx = resolveScopedContext(req);
      const reason =
        typeof req.body?.reason === 'string' && req.body.reason.trim()
          ? req.body.reason.trim().slice(0, 200)
          : 'Operator triggered Emergency Stop';
      const session = await ctx.orchestrator.emergencyStop(reason);
      return res.json({ session });
    } catch (err) {
      if (handleWorkspaceError(res, err)) return;
      return res.status(500).json({ error: 'Failed to execute emergency stop.' });
    }
  });

  router.get('/autonomous/trades', (req: RequestWithOperator, res) => {
    try {
      const ctx = resolveScopedContext(req);
      return res.json({ trades: ctx.store.getState().closedTrades });
    } catch (err) {
      if (handleWorkspaceError(res, err)) return;
      return res.status(500).json({ error: 'Failed to retrieve closed trades.' });
    }
  });

  router.get('/autonomous/activity', (req: RequestWithOperator, res) => {
    try {
      const ctx = resolveScopedContext(req);
      return res.json({ activity: ctx.store.getState().autonomousActivity });
    } catch (err) {
      if (handleWorkspaceError(res, err)) return;
      return res.status(500).json({ error: 'Failed to retrieve activity log.' });
    }
  });

  // Calibrated Statistical Model Registry
  router.get('/analytics/models', (req: RequestWithOperator, res) => {
    try {
      const ctx = resolveScopedContext(req);
      return res.json({
        models: ctx.store.getModelRegistryList(),
      });
    } catch (err) {
      if (handleWorkspaceError(res, err)) return;
      return res.status(500).json({ error: 'Failed to load model registry.' });
    }
  });

  router.post('/analytics/models/train', authGuard, async (req: RequestWithOperator, res) => {
    let ctx: ScopedExecutionContext;
    try {
      ctx = resolveScopedContext(req);
    } catch (err) {
      if (handleWorkspaceError(res, err)) return;
      return res.status(500).json({ error: 'Workspace error.' });
    }

    const symParse = SymbolSchema.safeParse(String(req.body?.symbol || 'BTCUSD').toUpperCase());
    const tfParse = TimeframeSchema.safeParse(String(req.body?.timeframe || '15m'));
    if (!symParse.success || !tfParse.success) {
      return res.status(400).json({ error: 'Invalid symbol or timeframe.' });
    }

    let candles = filterConfirmedCandles(
      deps.marketData.getCandles(symParse.data, tfParse.data, 600),
      tfParse.data
    );
    if (candles.length < 80) {
      await deps.backfill.backfillSeries(symParse.data, tfParse.data, 400).catch(() => undefined);
      candles = filterConfirmedCandles(
        deps.marketData.getCandles(symParse.data, tfParse.data, 600),
        tfParse.data
      );
    }

    if (candles.length < 60) {
      return res.status(400).json({
        error: `Only ${candles.length} confirmed candles available for ${symParse.data} (${tfParse.data}); minimum 60 required for purged walk-forward training.`,
      });
    }

    const model = ctx.predictionEngine.trainAndRegister(symParse.data, tfParse.data, candles);
    deps.monitor.log(
      'INFO',
      'ModelRegistry',
      `Trained ${model.id}: OOS Acc=${(model.outOfSampleAccuracy * 100).toFixed(1)}%, Brier=${model.brierScore}`
    );
    return res.json({ model });
  });

  // V2 Performance, Latency Telemetry, Execution Quality & Research Endpoints
  router.get('/performance', (req: RequestWithOperator, res) => {
    try {
      const ctx = resolveScopedContext(req);
      return res.json({
        performance: ctx.researchEngine.getPerformanceAnalyticsSummary(),
      });
    } catch (err) {
      if (handleWorkspaceError(res, err)) return;
      return res.status(500).json({ error: 'Failed to load performance analytics.' });
    }
  });

  router.get('/research', (req: RequestWithOperator, res) => {
    try {
      const ctx = resolveScopedContext(req);
      const models = ctx.store.getModelRegistryList();
      const state = ctx.store.getState();
      return res.json({
        models,
        attributions: (state.researchAttributions || []).slice(0, 100),
        executionQuality: (state.executionQualityRecords || []).slice(0, 50),
        performance: ctx.researchEngine.getPerformanceAnalyticsSummary(),
      });
    } catch (err) {
      if (handleWorkspaceError(res, err)) return;
      return res.status(500).json({ error: 'Failed to load research intelligence.' });
    }
  });

  router.post('/research/retrain', authGuard, async (req: RequestWithOperator, res) => {
    let ctx: ScopedExecutionContext;
    try {
      ctx = resolveScopedContext(req);
    } catch (err) {
      if (handleWorkspaceError(res, err)) return;
      return res.status(500).json({ error: 'Workspace error.' });
    }

    const symParse = SymbolSchema.safeParse(String(req.body?.symbol || 'BTCUSD').toUpperCase());
    const tfParse = TimeframeSchema.safeParse(String(req.body?.timeframe || '15m'));
    if (!symParse.success || !tfParse.success) {
      return res.status(400).json({ error: 'Invalid symbol or timeframe.' });
    }

    let candles = filterConfirmedCandles(
      deps.marketData.getCandles(symParse.data, tfParse.data, 720),
      tfParse.data
    );
    if (candles.length < 80) {
      await deps.backfill.backfillSeries(symParse.data, tfParse.data, 450).catch(() => undefined);
      candles = filterConfirmedCandles(
        deps.marketData.getCandles(symParse.data, tfParse.data, 720),
        tfParse.data
      );
    }

    if (candles.length < 60) {
      return res.status(400).json({
        error: `Only ${candles.length} confirmed candles available for ${symParse.data} (${tfParse.data}); minimum 60 required.`,
      });
    }

    const model = ctx.predictionEngine.trainAndRegister(symParse.data, tfParse.data, candles);
    deps.monitor.log(
      'INFO',
      'ResearchEngine',
      `Retrained V2 model ${model.id} (${model.modelFamily}/${model.calibrationMethod}): OOS Acc=${(model.outOfSampleAccuracy * 100).toFixed(1)}%, Brier=${model.brierScore}, ECE=${model.ece}`
    );
    return res.json({
      model,
      candidateBenchmarks: model.candidateBenchmarks ?? [],
    });
  });

  // Quantitative Multi-Asset Correlation / Z-Score & Deep Learning Readiness Telemetry
  router.get('/quant/overview', (req, res) => {
    const tfParse = TimeframeSchema.safeParse(String(req.query.timeframe || '15m'));
    const symParse = SymbolSchema.safeParse(String(req.query.symbol || 'BTCUSD').toUpperCase());
    if (!tfParse.success || !symParse.success) {
      return res.status(400).json({ error: 'Invalid symbol or timeframe parameter.' });
    }
    const available = deps.marketData.getAvailableSymbols();
    const watchlist = Array.from(new Set([...DEFAULT_WATCHLIST_SYMBOLS, ...available])).slice(0, 8);
    const quantitative = quantitativeEngine.computeOverview(tfParse.data, watchlist);
    const deepLearning = deepLearningEngine.getStatus(symParse.data, tfParse.data);
    return res.json({
      quantitative,
      deepLearning,
    });
  });

  // Futures Carry/Liquidation & Options BSM Greeks / Strategy Payoff Intelligence
  router.get('/derivatives/intelligence', (req, res) => {
    const rawUnderlying = typeof req.query.underlying === 'string' && req.query.underlying.trim()
      ? req.query.underlying.trim().toUpperCase()
      : 'BTC';
    const cleanUnderlying = rawUnderlying.replace(/[^A-Z0-9]/g, '').slice(0, 12) || 'BTC';
    const report = derivativesEngine.generateReport({
      underlyingAsset: cleanUnderlying,
    });
    return res.json({ report });
  });

  return router;
}
