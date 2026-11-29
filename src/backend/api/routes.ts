import express from 'express';
import { DEFAULT_WATCHLIST_SYMBOLS, type Timeframe } from '../../shared/constants/trading.ts';
import {
  AiAnalyzeRequestSchema,
  AutonomousStartSchema,
  BacktestRequestSchema,
  PlaceDemoOrderSchema,
  PositionSizeRequestSchema,
  ProfitTargetPreviewSchema,
  RiskConfigUpdateSchema,
  SymbolSchema,
  TimeframeSchema,
} from '../../shared/schemas/trading.ts';
import type { GeminiMarketAnalyzer } from '../ai/geminiAnalyzer.ts';
import { MarketAnalysisEngine } from '../analysis/marketAnalysisEngine.ts';
import { runBacktestSimulation } from '../backtesting/engine.ts';
import type { DurableTradingStore } from '../database/store.ts';
import { ExchangeApiError } from '../exchange/errorHandler.ts';
import type { DeltaExchangeClient } from '../exchange/exchangeClient.ts';
import { FxRateService } from '../exchange/fxRateService.ts';
import type { DemoExecutionEngine } from '../execution/engine.ts';
import { extractFeatureVectorAt } from '../features/pipeline.ts';
import { computeIndicatorSeries, filterConfirmedCandles } from '../indicators/calculations.ts';
import type { HistoricalBackfillService } from '../market-data/backfill.ts';
import type { MarketDataEngine } from '../market-data/engine.ts';
import { requireOperatorAuth, type AuthenticatedOperator } from '../middleware/auth.ts';
import type { SystemMonitor } from '../monitoring/logger.ts';
import { AutonomousOrchestrator } from '../orchestrator/autonomousOrchestrator.ts';
import type { PortfolioManager } from '../portfolio/manager.ts';
import { CalibratedPredictionEngine } from '../prediction/calibratedModel.ts';
import { calculateRecommendedPositionSize, type RiskEngine } from '../risk/engine.ts';
import type { StrategyEngine } from '../strategies/engine.ts';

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
  orchestrator?: AutonomousOrchestrator;
  customTokenVerifier?: (token: string) => Promise<AuthenticatedOperator>;
}

export function createApiRouter(deps: ApiRouterDeps): express.Router {
  const router = express.Router();
  const authGuard = requireOperatorAuth(deps.customTokenVerifier);
  const fxService = deps.fxService ?? new FxRateService();
  const analysisEngine = deps.analysisEngine ?? new MarketAnalysisEngine(deps.store, deps.marketData);
  const predictionEngine = deps.predictionEngine ?? new CalibratedPredictionEngine(deps.store);
  const orchestrator =
    deps.orchestrator ??
    new AutonomousOrchestrator({
      store: deps.store,
      exchange: deps.exchange,
      marketData: deps.marketData,
      backfill: deps.backfill,
      analysisEngine,
      predictionEngine,
      fxService,
      riskEngine: deps.riskEngine,
      portfolio: deps.portfolio,
      execution: deps.execution,
      analyzer: deps.analyzer,
      monitor: deps.monitor,
    });

  router.get('/health', (_req, res) => {
    const status = deps.monitor.getStatus();
    res.json({
      ok: true,
      service: 'APEX_AI',
      tradingMode: 'DEMO',
      status,
    });
  });

  router.get('/dashboard', async (_req, res) => {
    const monitoring = deps.monitor.getStatus();
    const portfolio = deps.portfolio.getSummary();
    const state = deps.store.getState();

    const btcCandles = deps.marketData.getConfirmedCandles('BTCUSD', '15m', 60);
    const btcIndicators = btcCandles.length > 0 ? computeIndicatorSeries(btcCandles) : [];
    const lastBtcInd = btcIndicators.length > 0 ? btcIndicators[btcIndicators.length - 1] : null;

    res.json({
      monitoring,
      portfolio,
      marketVolatilityPct: lastBtcInd?.volatilityPct ?? null,
      activeStrategiesCount: state.strategies.filter((s) => s.enabled).length,
      openPositions: state.positions,
      latestSignals: state.signals.slice(0, 8),
      recentOrders: state.orders.slice(0, 8),
      recentSystemEvents: state.systemEvents.slice(0, 12),
      tickers: DEFAULT_WATCHLIST_SYMBOLS.map((sym) => deps.marketData.getTicker(sym)).filter(Boolean),
    });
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
    const series = computeIndicatorSeries(candles);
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

    const series = computeIndicatorSeries(candles);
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

    // Build higher-timeframe context (4h or 1h)
    const htf: Timeframe = timeframe === '4h' || timeframe === '1d' ? '1d' : '4h';
    const htfCandles = deps.marketData.getConfirmedCandles(symbol, htf, 250);
    let higherTimeframeContext: {
      timeframe: Timeframe;
      trendBias: 'bullish' | 'bearish' | 'neutral';
      rsi14: number | null;
      adx14: number | null;
    } | null = null;
    if (htfCandles.length >= 30) {
      const htfInd = computeIndicatorSeries(htfCandles);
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

    try {
      const analysis = await deps.analyzer.analyzeMarket({
        symbol,
        timeframe,
        indicators: series[lastIdx],
        features,
        higherTimeframeContext,
        latestSignal,
        dataIsStale: false,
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

  router.post('/risk/position-size', (req, res) => {
    const parsed = PositionSizeRequestSchema.safeParse({
      ...req.body,
      symbol: String(req.body?.symbol || 'BTCUSD').toUpperCase(),
    });
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid position sizing parameters.' });
    }

    const cfg = deps.riskEngine.getConfig();
    const portfolio = deps.portfolio.getSummary();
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
  });

  const sendExchangeError = (res: express.Response, err: unknown, fallbackMsg: string) => {
    const observedIp =
      typeof deps.exchange.account?.getObservedOutboundIp === 'function'
        ? deps.exchange.account.getObservedOutboundIp()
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
      if (err.category === 'AUTH_ERROR') {
        const until =
          typeof deps.exchange.account?.getAuthCooldownUntil === 'function'
            ? deps.exchange.account.getAuthCooldownUntil()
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

  const handleDeltaHealthCheck = async (req: express.Request, res: express.Response) => {
    try {
      const force = req.query.force === 'true' || req.query.force === '1';
      const monStatus = deps.monitor.getStatus();
      const verifier = (
        deps.exchange as {
          verifyConnectionStatus?: (opts?: {
            force?: boolean;
            publicRestHealthy?: boolean;
            publicRestDegraded?: boolean;
            publicWsStatus?: 'connected' | 'reconnecting' | 'disconnected';
          }) => Promise<import('../../shared/types/trading.ts').DeltaConnectionStatus>;
        }
      ).verifyConnectionStatus;

      if (typeof verifier === 'function') {
        const status = await verifier.call(deps.exchange, {
          force,
          publicRestHealthy: monStatus.restApiStatus === 'healthy',
          publicRestDegraded: monStatus.restApiStatus === 'degraded',
          publicWsStatus: monStatus.wsStatus,
        });
        deps.monitor.syncDeltaConnectivityDiagnostic(status);
        return res.json(status);
      }
      const hasCreds = !deps.exchange.isReadOnly();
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
      return sendExchangeError(res, err, 'Failed to check Delta testnet connectivity');
    }
  };

  router.get('/delta/status', handleDeltaHealthCheck);
  router.get('/delta/health', handleDeltaHealthCheck);

  router.get('/delta/account', async (_req, res) => {
    try {
      const profileFetcher = (
        deps.exchange.account as { fetchAccountProfile?: () => Promise<unknown> }
      ).fetchAccountProfile;
      if (typeof profileFetcher !== 'function') {
        return res.status(501).json({ error: 'Account profile verification is not available.' });
      }
      const account = await profileFetcher.call(deps.exchange.account);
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
      return sendExchangeError(res, err, 'Failed to retrieve Delta testnet account identity');
    }
  });

  router.get('/delta/balances', async (_req, res) => {
    try {
      const balances = await deps.exchange.account.fetchWalletBalances();
      return res.json({
        tradingMode: 'DEMO',
        environment: 'DELTA_INDIA_TESTNET',
        readOnlyMode: true,
        orderExecutionEnabled: false,
        balances,
      });
    } catch (err) {
      return sendExchangeError(res, err, 'Failed to retrieve Delta testnet wallet balances');
    }
  });

  router.get('/delta/positions', async (_req, res) => {
    try {
      const positions = await deps.exchange.positions.fetchMarginedPositions();
      return res.json({
        tradingMode: 'DEMO',
        environment: 'DELTA_INDIA_TESTNET',
        readOnlyMode: true,
        orderExecutionEnabled: false,
        positions,
      });
    } catch (err) {
      return sendExchangeError(res, err, 'Failed to retrieve Delta testnet open positions');
    }
  });

  router.get('/delta/orders', async (_req, res) => {
    try {
      const orders = await deps.exchange.orders.fetchOpenOrders();
      return res.json({
        tradingMode: 'DEMO',
        environment: 'DELTA_INDIA_TESTNET',
        readOnlyMode: true,
        orderExecutionEnabled: false,
        orders,
      });
    } catch (err) {
      return sendExchangeError(res, err, 'Failed to retrieve Delta testnet open orders');
    }
  });

  router.get('/portfolio', async (_req, res) => {
    const summary = deps.portfolio.getSummary();
    res.json({
      summary,
      history: deps.store.getState().portfolioHistory.slice(-150),
    });
  });

  router.post('/portfolio/reconcile', authGuard, async (_req, res) => {
    const summary = await deps.portfolio.reconcile();
    res.json({ summary });
  });

  router.get('/positions', (_req, res) => {
    res.json({
      positions: deps.portfolio.getOpenPositions(),
      credentialsConfigured: !deps.exchange.isReadOnly(),
    });
  });

  router.get('/orders', (_req, res) => {
    const state = deps.store.getState();
    res.json({
      orders: state.orders.slice(0, 150),
      executionLogs: state.executionLogs.slice(0, 100),
      credentialsConfigured: !deps.exchange.isReadOnly(),
    });
  });

  router.post('/orders', authGuard, async (req, res) => {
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
      const result = await deps.execution.submitDemoOrder(parsed.data);
      if (!result.riskEvaluation.approved) {
        return res.status(422).json({
          error: result.riskEvaluation.reason,
          riskEvaluation: result.riskEvaluation,
        });
      }
      if (!result.order) {
        const msg = deps.exchange.isReadOnly()
          ? 'Read-only mode active: Delta Exchange testnet API credentials are missing.'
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

  router.delete('/orders/:id', authGuard, async (req, res) => {
    try {
      const updated = await deps.execution.cancelDemoOrder(String(req.params.id));
      return res.json({ order: updated });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to cancel order';
      return res.status(400).json({ error: msg });
    }
  });

  router.get('/risk', (_req, res) => {
    res.json({
      config: deps.riskEngine.getConfig(),
      events: deps.store.getState().riskEvents.slice(0, 100),
    });
  });

  router.post('/risk/config', authGuard, (req, res) => {
    const parsed = RiskConfigUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid risk configuration parameters.' });
    }
    const updated = deps.riskEngine.updateConfig(parsed.data);
    deps.monitor.log('INFO', 'RiskEngine', 'Risk parameters updated by operator');
    return res.json({ config: updated });
  });

  router.post('/risk/kill-switch', authGuard, (req, res) => {
    const active = Boolean(req.body?.active);
    const reason =
      typeof req.body?.reason === 'string' && req.body.reason.trim()
        ? req.body.reason.trim().slice(0, 200)
        : active
          ? 'Operator activated emergency kill switch'
          : 'Operator reset emergency kill switch';
    const updated = deps.riskEngine.setKillSwitch(active, reason);
    deps.monitor.log(active ? 'CRITICAL' : 'INFO', 'RiskEngine', reason);
    return res.json({ config: updated });
  });

  router.get('/monitoring', (_req, res) => {
    const state = deps.store.getState();
    const qualityReports = DEFAULT_WATCHLIST_SYMBOLS.map((sym) =>
      deps.marketData.getDataQualityReport(sym, '15m')
    );
    res.json({
      status: deps.monitor.getStatus(),
      events: state.systemEvents.slice(0, 150),
      backfillStatus: Object.values(state.backfillStatus),
      qualityReports,
    });
  });

  // FX Rate (USD -> INR verified source)
  router.get('/fx/inr', async (req, res) => {
    const force = req.query.force === 'true' || req.query.force === '1';
    const quote = await fxService.getUsdToInrRate(force);
    return res.json({ quote });
  });

  // Autonomous Profit-Target Engine Routes
  router.get('/autonomous/status', async (_req, res) => {
    const state = deps.store.getState();
    const fxQuote = await fxService.getUsdToInrRate().catch(() => null);
    return res.json({
      session: orchestrator.getSession(),
      activity: state.autonomousActivity.slice(0, 80),
      closedTrades: state.closedTrades.slice(0, 100),
      fxQuote,
    });
  });

  router.post('/autonomous/preview-target', async (req, res) => {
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
      const preview = await orchestrator.previewTarget(parsed.data);
      return res.json(preview);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to compute profit target preview.';
      return res.status(502).json({ error: msg });
    }
  });

  router.post('/autonomous/start', authGuard, async (req, res) => {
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
      const session = await orchestrator.startSession(parsed.data);
      return res.json({ session });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to start autonomous engine.';
      return res.status(422).json({ error: msg, session: orchestrator.getSession() });
    }
  });

  router.post('/autonomous/pause', authGuard, async (_req, res) => {
    const session = await orchestrator.pauseSession();
    return res.json({ session });
  });

  router.post('/autonomous/stop', authGuard, async (req, res) => {
    const closeOpen = req.body?.closeOpenPosition !== false;
    const session = await orchestrator.stopSession(closeOpen);
    return res.json({ session });
  });

  router.post('/autonomous/emergency-stop', authGuard, async (req, res) => {
    const reason =
      typeof req.body?.reason === 'string' && req.body.reason.trim()
        ? req.body.reason.trim().slice(0, 200)
        : 'Operator triggered Emergency Stop';
    const session = await orchestrator.emergencyStop(reason);
    return res.json({ session });
  });

  router.get('/autonomous/trades', (_req, res) => {
    return res.json({ trades: deps.store.getState().closedTrades });
  });

  router.get('/autonomous/activity', (_req, res) => {
    return res.json({ activity: deps.store.getState().autonomousActivity });
  });

  // Calibrated Statistical Model Registry
  router.get('/analytics/models', (_req, res) => {
    return res.json({
      models: deps.store.getModelRegistryList(),
    });
  });

  router.post('/analytics/models/train', authGuard, async (req, res) => {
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

    const model = predictionEngine.trainAndRegister(symParse.data, tfParse.data, candles);
    deps.monitor.log(
      'INFO',
      'ModelRegistry',
      `Trained ${model.id}: OOS Acc=${(model.outOfSampleAccuracy * 100).toFixed(1)}%, Brier=${model.brierScore}`
    );
    return res.json({ model });
  });

  return router;
}
