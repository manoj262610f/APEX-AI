import express from 'express';
import http from 'http';
import path from 'path';
import { WebSocket, WebSocketServer } from 'ws';
import { GeminiMarketAnalyzer } from './src/backend/ai/geminiAnalyzer.ts';
import { MarketAnalysisEngine } from './src/backend/analysis/marketAnalysisEngine.ts';
import { createApiRouter } from './src/backend/api/routes.ts';
import { getAppConfig } from './src/backend/config/env.ts';
import { defaultStore } from './src/backend/database/store.ts';
import { DeltaExchangeClient } from './src/backend/exchange/exchangeClient.ts';
import { FxRateService } from './src/backend/exchange/fxRateService.ts';
import { defaultExchangeRegistry } from './src/backend/exchanges/ExchangeRegistry.ts';
import { DemoExecutionEngine } from './src/backend/execution/engine.ts';
import { HistoricalBackfillService } from './src/backend/market-data/backfill.ts';
import { MarketDataEngine } from './src/backend/market-data/engine.ts';
import { createCorsMiddleware, createRateLimiter } from './src/backend/middleware/auth.ts';
import { SystemMonitor } from './src/backend/monitoring/logger.ts';
import { AutonomousOrchestrator } from './src/backend/orchestrator/autonomousOrchestrator.ts';
import { PortfolioManager } from './src/backend/portfolio/manager.ts';
import { CalibratedPredictionEngine } from './src/backend/prediction/calibratedModel.ts';
import { RiskEngine } from './src/backend/risk/engine.ts';
import { EncryptedCredentialVault } from './src/backend/security/credentialVault.ts';
import { StrategyEngine } from './src/backend/strategies/engine.ts';
import { TradingBackgroundWorker } from './src/backend/workers/tradingWorker.ts';
import { WorkspaceManager } from './src/backend/workspace/workspaceManager.ts';

async function bootstrapServer() {
  const config = getAppConfig();
  const app = express();
  app.set('trust proxy', 1);

  const allowedOrigins = [
    config.appUrl,
    'http://localhost:3000',
    'http://127.0.0.1:3000',
  ].filter(Boolean);

  app.use(createCorsMiddleware(allowedOrigins));
  app.use(express.json({ limit: '1mb' }));
  app.use('/api', createRateLimiter(600, 60_000, { maxWriteRequests: 140 }));

  const monitor = new SystemMonitor(defaultStore);
  const exchange = new DeltaExchangeClient();
  const marketData = new MarketDataEngine(defaultStore, monitor);
  const backfill = new HistoricalBackfillService({
    marketDataClient: exchange.marketData,
    marketDataEngine: marketData,
    store: defaultStore,
    monitor,
  });
  const analyzer = new GeminiMarketAnalyzer(defaultStore, monitor);
  const strategies = new StrategyEngine(defaultStore);
  const riskEngine = new RiskEngine(defaultStore);
  const portfolio = new PortfolioManager({
    store: defaultStore,
    exchange,
    marketData,
    monitor,
  });
  const execution = new DemoExecutionEngine({
    store: defaultStore,
    exchange,
    marketData,
    riskEngine,
    portfolio,
    monitor,
  });
  const fxService = new FxRateService();
  const analysisEngine = new MarketAnalysisEngine(defaultStore, marketData);
  const predictionEngine = new CalibratedPredictionEngine(defaultStore);
  const orchestrator = new AutonomousOrchestrator({
    store: defaultStore,
    exchange,
    marketData,
    backfill,
    analysisEngine,
    predictionEngine,
    fxService,
    riskEngine,
    portfolio,
    execution,
    analyzer,
    monitor,
  });

  const httpServer = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });
  httpServer.on('upgrade', (req, socket, head) => {
    const pathname = new URL(req.url || '/', 'http://localhost').pathname;
    if (pathname === '/ws') {
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
      return;
    }
    if (config.nodeEnv === 'production') {
      socket.destroy();
    }
  });

  const broadcast = (event: string, payload: unknown) => {
    const frame = JSON.stringify({ event, payload, timestamp: Date.now() });
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(frame);
      }
    }
  };

  const credentialVault = new EncryptedCredentialVault({ persistToDisk: true });
  const workspaceManager = new WorkspaceManager({
    vault: credentialVault,
    exchangeRegistry: defaultExchangeRegistry,
    marketData,
    backfill,
    fxService,
    analyzer,
    monitor,
    persistWorkspaces: true,
    onOrchestratorCreated: (ws) => {
      ws.orchestrator.on('session', (session) => broadcast('autonomous', session));
      ws.orchestrator.on('activity', (event) => broadcast('autonomous_activity', event));
      ws.orchestrator.on('trade_closed', (trade) => broadcast('trade_closed', trade));
    },
  });

  app.use(
    '/api',
    createApiRouter({
      store: defaultStore,
      exchange,
      marketData,
      backfill,
      analyzer,
      strategies,
      riskEngine,
      portfolio,
      execution,
      monitor,
      fxService,
      analysisEngine,
      predictionEngine,
      orchestrator,
      exchangeRegistry: defaultExchangeRegistry,
      workspaceManager,
    })
  );

  // Ensure unknown /api/* paths always return structured JSON 404 rather than HTML SPA fallback
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API route not found' });
  });

  // Serve Vite in dev or built dist/ in production
  if (config.nodeEnv !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const hmrDisabled = process.env.DISABLE_HMR === 'true';
    const vite = await createViteServer({
      server: {
        middlewareMode: { server: httpServer },
        allowedHosts: true,
        ws: hmrDisabled
          ? false
          : {
              server: httpServer,
              path: '/vite-hmr',
            },
        ...(hmrDisabled ? { hmr: false } : {}),
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  wss.on('connection', (socket) => {
    socket.send(
      JSON.stringify({
        event: 'init',
        payload: {
          monitoring: monitor.getStatus(),
          tickers: marketData.getAllTickers(),
          autonomous: orchestrator.getSession(),
        },
        timestamp: Date.now(),
      })
    );
  });

  marketData.on('ticker', (ticker) => broadcast('ticker', ticker));
  marketData.on('orderbook', (book) => broadcast('orderbook', book));
  marketData.on('depth', (depth) => broadcast('depth', depth));
  marketData.on('trade', (trade) => broadcast('trade', trade));
  marketData.on('candle', (candle) => broadcast('candle', candle));
  orchestrator.on('session', (session) => broadcast('autonomous', session));
  orchestrator.on('activity', (event) => broadcast('autonomous_activity', event));
  orchestrator.on('trade_closed', (trade) => broadcast('trade_closed', trade));

  const worker = new TradingBackgroundWorker({
    exchange,
    marketData,
    backfill,
    strategies,
    portfolio,
    execution,
    monitor,
    store: defaultStore,
    orchestrator,
  });

  httpServer.listen(config.port, '0.0.0.0', () => {
    console.info(`[APEX_AI] Server listening on http://0.0.0.0:${config.port} (TRADING_MODE=${config.tradingMode})`);
    void worker.start();
  });

  const shutdown = () => {
    orchestrator.handleProcessShutdown();
    workspaceManager.shutdownAll();
    worker.stop();
    wss.close();
    httpServer.close(() => process.exit(0));
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

bootstrapServer().catch((err) => {
  console.error('[APEX_AI] Fatal startup error:', err);
  process.exit(1);
});
