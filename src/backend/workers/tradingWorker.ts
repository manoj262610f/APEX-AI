import { DEFAULT_WATCHLIST_SYMBOLS, type Timeframe } from '../../shared/constants/trading.ts';
import type { DurableTradingStore } from '../database/store.ts';
import type { DeltaExchangeClient } from '../exchange/exchangeClient.ts';
import type { DemoExecutionEngine } from '../execution/engine.ts';
import type { HistoricalBackfillService } from '../market-data/backfill.ts';
import type { MarketDataEngine } from '../market-data/engine.ts';
import type { SystemMonitor } from '../monitoring/logger.ts';
import type { PortfolioManager } from '../portfolio/manager.ts';
import type { AutonomousOrchestrator } from '../orchestrator/autonomousOrchestrator.ts';
import type { StrategyEngine } from '../strategies/engine.ts';

export class TradingBackgroundWorker {
  private readonly exchange: DeltaExchangeClient;
  private readonly marketData: MarketDataEngine;
  private readonly backfill: HistoricalBackfillService;
  private readonly strategies: StrategyEngine;
  private readonly portfolio: PortfolioManager;
  private readonly execution: DemoExecutionEngine;
  private readonly monitor: SystemMonitor;
  private readonly store: DurableTradingStore;
  private readonly orchestrator?: AutonomousOrchestrator;
  private periodicTimer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(params: {
    exchange: DeltaExchangeClient;
    marketData: MarketDataEngine;
    backfill: HistoricalBackfillService;
    strategies: StrategyEngine;
    portfolio: PortfolioManager;
    execution: DemoExecutionEngine;
    monitor: SystemMonitor;
    store: DurableTradingStore;
    orchestrator?: AutonomousOrchestrator;
  }) {
    this.exchange = params.exchange;
    this.marketData = params.marketData;
    this.backfill = params.backfill;
    this.strategies = params.strategies;
    this.portfolio = params.portfolio;
    this.execution = params.execution;
    this.monitor = params.monitor;
    this.store = params.store;
    this.orchestrator = params.orchestrator;
  }

  public async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.monitor.setWorkerStatus('running');
    this.monitor.log('INFO', 'Worker', 'APEX_AI background trading worker starting (TRADING_MODE=DEMO)');

    this.wireWebSocketEvents();
    this.exchange.ws.start();

    // Non-blocking startup sync & recovery
    void this.runInitialBootstrap();

    this.periodicTimer = setInterval(() => {
      void this.runPeriodicTick();
    }, 45_000);
    if (typeof this.periodicTimer.unref === 'function') {
      this.periodicTimer.unref();
    }
  }

  public stop(): void {
    this.running = false;
    if (this.periodicTimer) {
      clearInterval(this.periodicTimer);
      this.periodicTimer = null;
    }
    this.exchange.ws.stop();
    this.store.saveSync();
    this.monitor.setWorkerStatus('stopped');
  }

  private wireWebSocketEvents(): void {
    this.exchange.ws.on('status', (wsStatus) => {
      this.monitor.setWsStatus(wsStatus.status);
      if (wsStatus.status === 'reconnecting') {
        this.monitor.incrementReconnections();
        this.monitor.log('WARN', 'DeltaWS', `WebSocket reconnecting (attempt #${wsStatus.reconnectionCount})`);
      } else if (wsStatus.status === 'connected') {
        this.monitor.log('INFO', 'DeltaWS', 'Connected to Delta Exchange India testnet WebSocket');
      }
    });

    this.exchange.ws.on('ticker', (ticker) => {
      this.marketData.ingestTicker(ticker);
    });

    this.exchange.ws.on('orderbook', (book) => {
      this.marketData.ingestOrderBook(book);
    });

    this.exchange.ws.on('depth', (depth) => {
      this.marketData.ingestOrderBookDepth(depth);
    });

    this.exchange.ws.on('trade', (trade) => {
      this.marketData.ingestTrades(trade.symbol, [trade]);
    });

    this.exchange.ws.on('candle', (candle) => {
      this.marketData.ingestLiveCandle(candle);
    });

    this.exchange.ws.on('subscription_error', (errMsg: string) => {
      this.monitor.log('WARN', 'DeltaWS', `WebSocket subscription notice: ${errMsg}`);
    });

    this.exchange.ws.on('ws_error', (err: Error) => {
      this.monitor.log('WARN', 'DeltaWS', `WebSocket transport error: ${err.message}`);
    });
  }

  public getActiveCoreSymbols(): string[] {
    const livePerps = Object.values(this.store.getState().products)
      .filter((p) => p.contractType === 'perpetual_futures' && p.state === 'live')
      .map((p) => p.symbol);
    if (livePerps.length === 0) {
      return ['BTCUSD', 'ETHUSD', 'SOLUSD', 'XRPUSD'];
    }

    const secondaryPreferredOrder = [
      'DOGEUSD',
      'ADAUSD',
      'AVAXUSD',
      'LINKUSD',
      'XAUTUSD',
      'PAXGUSD',
      '1000SHIBUSD',
    ];
    const preferred: string[] = DEFAULT_WATCHLIST_SYMBOLS.filter((s) => livePerps.includes(s));
    const secondary: string[] = secondaryPreferredOrder.filter(
      (s) => livePerps.includes(s) && !preferred.includes(s)
    );

    const tickers = this.store.getState().tickers;
    const remaining = livePerps
      .filter((s) => !preferred.includes(s) && !secondary.includes(s))
      .sort((a, b) => (tickers[b]?.volume24h ?? 0) - (tickers[a]?.volume24h ?? 0));

    return Array.from(new Set([...preferred, ...secondary, ...remaining])).slice(0, 12);
  }

  public async runInitialBootstrap(): Promise<void> {
    let activeSymbols: string[] = ['BTCUSD', 'ETHUSD', 'SOLUSD', 'XRPUSD'];

    try {
      const [products, tickers] = await Promise.all([
        this.exchange.marketData.fetchProducts(),
        this.exchange.marketData.fetchTickers(),
      ]);
      this.marketData.ingestProducts(products);
      const livePerps = new Set(
        products
          .filter((p) => p.contractType === 'perpetual_futures' && p.state === 'live')
          .map((p) => p.symbol)
      );

      for (const t of tickers) {
        if ((DEFAULT_WATCHLIST_SYMBOLS as readonly string[]).includes(t.symbol) || livePerps.has(t.symbol)) {
          this.marketData.ingestTicker(t);
        }
      }

      activeSymbols = this.getActiveCoreSymbols();
      this.exchange.ws.updateSymbols(activeSymbols);

      this.monitor.setRestApiStatus('healthy');
      this.monitor.log(
        'INFO',
        'DeltaREST',
        `Loaded ${products.length} products (${livePerps.size} live perpetuals) and ${tickers.length} tickers from Delta India testnet`
      );
    } catch (err) {
      this.monitor.setRestApiStatus('unreachable');
      const msg = err instanceof Error ? err.message : 'REST bootstrap failed';
      this.monitor.log('ERROR', 'DeltaREST', `Bootstrap failed: ${msg}`);
    }

    // Verify private account connectivity independently before bulk candle backfill
    await this.runPrivateAccountHealthCheck(true);

    const backfillSymbols = activeSymbols.slice(0, 5);
    const primaryTimeframes: Timeframe[] = ['15m', '1h', '4h'];

    for (const symbol of backfillSymbols) {
      const product = this.marketData.getProduct(symbol);
      try {
        const depthRes = await this.exchange.marketData.fetchOrderBookDepth(
          symbol,
          product?.contractValue ?? 1
        );
        if (depthRes) {
          this.marketData.ingestOrderBookDepth(depthRes.depth);
          this.marketData.ingestOrderBook(depthRes.l1);
        }
        const trades = await this.exchange.marketData.fetchRecentTrades(symbol).catch(() => []);
        if (trades.length > 0) {
          this.marketData.ingestTrades(symbol, trades);
        }
      } catch {
        // Non-fatal if an individual symbol book/trades poll fails
      }

      let hitBackfillRateLimit = false;
      for (const tf of primaryTimeframes) {
        const res = await this.backfill.backfillSeries(symbol, tf, 300).catch(() => undefined);
        if (res?.rateLimited) {
          hitBackfillRateLimit = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 140));
      }
      this.strategies.evaluateAllEnabledForSymbol(symbol);
      if (hitBackfillRateLimit) {
        break;
      }
    }

    if (this.orchestrator) {
      await this.orchestrator.recoverOnStartup().catch((err) => {
        const msg = err instanceof Error ? err.message : 'Autonomous startup recovery warning';
        this.monitor.log('WARN', 'Recovery', msg);
      });
    }
  }

  public async runPrivateAccountHealthCheck(force = false): Promise<boolean> {
    const mon = this.monitor.getStatus();
    const isBlocked =
      !force &&
      typeof this.exchange.account?.isAuthBlocked === 'function' &&
      this.exchange.account.isAuthBlocked();

    if (isBlocked) {
      return false;
    }

    const diag = await this.exchange.verifyConnectionStatus({
      force,
      publicRestHealthy: mon.restApiStatus === 'healthy',
      publicRestDegraded: mon.restApiStatus === 'degraded',
      publicWsStatus: mon.wsStatus,
    });
    this.monitor.syncDeltaConnectivityDiagnostic(diag);

    if (diag.privateAccountApiConnected) {
      await this.portfolio.reconcile();
      await this.execution.reconcileOpenOrders();
      return true;
    }

    if (diag.credentialsConfigured) {
      const ipNote = diag.outboundIp ? ` [Server Outbound IP: ${diag.outboundIp}]` : '';
      const retryNote = diag.nextRetryAt ? ` (next retry after ${diag.nextRetryAt})` : '';
      this.monitor.log(
        'WARN',
        'DeltaAuth',
        `${diag.privateAccountApiStatus}: ${diag.message}${ipNote}${retryNote}`
      );
    }
    return false;
  }

  public async runPeriodicTick(): Promise<void> {
    if (!this.running) return;
    const activeSymbols = this.getActiveCoreSymbols().slice(0, 5);

    try {
      const tickers = await this.exchange.marketData.fetchTickers();
      for (const t of tickers) {
        if ((DEFAULT_WATCHLIST_SYMBOLS as readonly string[]).includes(t.symbol) || activeSymbols.includes(t.symbol)) {
          this.marketData.ingestTicker(t);
        }
      }

      this.monitor.setRestApiStatus('healthy');

      for (const sym of activeSymbols.slice(0, 4)) {
        const product = this.marketData.getProduct(sym);
        const depthRes = await this.exchange.marketData
          .fetchOrderBookDepth(sym, product?.contractValue ?? 1)
          .catch(() => null);
        if (depthRes) {
          this.marketData.ingestOrderBookDepth(depthRes.depth);
          this.marketData.ingestOrderBook(depthRes.l1);
        }
        await new Promise((r) => setTimeout(r, 100));
      }
    } catch (err) {
      this.monitor.setRestApiStatus('degraded');
      const msg = err instanceof Error ? err.message : 'Ticker refresh failed';
      this.monitor.log('WARN', 'DeltaREST', msg);
    }

    for (const symbol of activeSymbols) {
      this.strategies.evaluateAllEnabledForSymbol(symbol);
    }

    // Only attempt private authenticated checks/reconciliation when not in auth-failure cooldown
    await this.runPrivateAccountHealthCheck(false);
  }
}
