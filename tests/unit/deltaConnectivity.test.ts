import express from 'express';
import http from 'http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GeminiMarketAnalyzer } from '../../src/backend/ai/geminiAnalyzer.ts';
import { createApiRouter } from '../../src/backend/api/routes.ts';
import { validateDeltaEnvironment } from '../../src/backend/config/env.ts';
import { DurableTradingStore } from '../../src/backend/database/store.ts';
import { DeltaAccountClient, type ConnectivityCheckOptions } from '../../src/backend/exchange/accountClient.ts';
import { generateDeltaSignature } from '../../src/backend/exchange/auth.ts';
import { ExchangeApiError } from '../../src/backend/exchange/errorHandler.ts';
import type { DeltaExchangeClient } from '../../src/backend/exchange/exchangeClient.ts';
import { DeltaOrderClient } from '../../src/backend/exchange/orderClient.ts';
import { DeltaPositionClient } from '../../src/backend/exchange/positionClient.ts';
import { DeltaRestClient } from '../../src/backend/exchange/restClient.ts';
import { DeltaWebSocketClient } from '../../src/backend/exchange/wsClient.ts';
import { DemoExecutionEngine } from '../../src/backend/execution/engine.ts';
import type { HistoricalBackfillService } from '../../src/backend/market-data/backfill.ts';
import { MarketDataEngine } from '../../src/backend/market-data/engine.ts';
import { SystemMonitor } from '../../src/backend/monitoring/logger.ts';
import { PortfolioManager } from '../../src/backend/portfolio/manager.ts';
import { RiskEngine } from '../../src/backend/risk/engine.ts';
import { StrategyEngine } from '../../src/backend/strategies/engine.ts';
import { TradingBackgroundWorker } from '../../src/backend/workers/tradingWorker.ts';

describe('Delta Exchange India Testnet Authenticated Read-Only Connectivity', () => {
  let mockDeltaServer: http.Server;
  let mockDeltaUrl: string;
  let scenario: 'ok' | 'auth_fail' | 'ip_whitelist' | 'mainnet_profile' | 'api_error' | 'success_false' = 'ok';
  let writeAttempted = false;
  let authAttemptCount = 0;

  const TEST_KEY = 'delta_test_key_secret_abc123';
  const TEST_SECRET = 'delta_test_secret_xyz987654';

  beforeAll(async () => {
    const app = express();
    app.use(express.json());

    app.use((req, res, next) => {
      if (req.method !== 'GET') {
        writeAttempted = true;
      }
      if (req.path === '/v2/profile' || req.path === '/v2/wallet/balances' || req.path === '/v2/orders') {
        authAttemptCount += 1;
      }
      if (scenario === 'auth_fail') {
        return res.status(401).json({
          success: false,
          error: {
            code: 'invalid_api_key',
            message: `Invalid api key ${TEST_KEY} with secret ${TEST_SECRET}`,
          },
        });
      }
      if (scenario === 'ip_whitelist') {
        return res.status(401).json({
          success: false,
          error: {
            code: 'ip_not_whitelisted_for_api_key',
            context: { client_ip: '34.34.254.189' },
          },
        });
      }
      if (scenario === 'api_error') {
        return res.status(503).json({
          success: false,
          error: { code: 'service_unavailable', message: 'Testnet maintenance' },
        });
      }
      if (scenario === 'success_false') {
        return res.status(200).json({
          success: false,
          error: { code: 'upstream_rejected', message: 'Account query rejected' },
        });
      }

      // Verify HMAC-SHA256 signature on authenticated GET calls
      const apiKey = req.header('api-key');
      const timestamp = req.header('timestamp');
      const signature = req.header('signature');
      if (!apiKey || !timestamp || !signature) {
        return res.status(401).json({ success: false, error: 'unauthorized' });
      }
      const queryIdx = req.originalUrl.indexOf('?');
      const queryString = queryIdx >= 0 ? req.originalUrl.slice(queryIdx) : '';
      const expected = generateDeltaSignature({
        apiKey,
        apiSecret: TEST_SECRET,
        method: 'GET',
        path: req.path,
        queryString,
        timestampSeconds: timestamp,
      });
      if (apiKey !== TEST_KEY || signature !== expected.signature) {
        return res.status(401).json({ success: false, error: { code: 'bad_signature', message: 'Signature mismatch' } });
      }
      return next();
    });

    app.get('/v2/profile', (_req, res) => {
      if (scenario === 'mainnet_profile') {
        return res.json({
          success: true,
          result: {
            id: 777,
            email: 'operator@delta.exchange',
            is_testnet: false,
            environment: 'production',
          },
        });
      }
      return res.json({
        success: true,
        result: {
          id: 42019,
          name: 'Demo Quant Account',
          email: 'operator@delta.exchange',
          is_subaccount: false,
          margin_mode: 'isolated',
          country: 'IN',
        },
      });
    });

    app.get('/v2/wallet/balances', (_req, res) => {
      return res.json({
        success: true,
        result: [
          {
            asset_symbol: 'USD',
            balance: '10000.50',
            available_balance: '9500.25',
            order_margin: '100.00',
            position_margin: '400.25',
          },
        ],
      });
    });

    app.get('/v2/positions/margined', (_req, res) => {
      return res.json({
        success: true,
        result: [
          {
            product_id: 27,
            product_symbol: 'BTCUSD',
            size: 5,
            entry_price: '60000',
            mark_price: '60500',
            unrealized_pnl: '2.5',
            realized_pnl: '0',
            leverage: '5',
            margin: '60',
          },
        ],
      });
    });

    app.get('/v2/orders', (_req, res) => {
      return res.json({
        success: true,
        result: [
          {
            id: 9001,
            product_id: 27,
            product_symbol: 'BTCUSD',
            side: 'buy',
            order_type: 'limit_order',
            size: 3,
            unfilled_size: 3,
            state: 'open',
            limit_price: '59000',
            client_order_id: 'demo_ro_1',
          },
        ],
      });
    });

    mockDeltaServer = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = mockDeltaServer.address() as { port: number };
    mockDeltaUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => mockDeltaServer.close(() => resolve()));
  });

  function buildRouterApp(restClient: DeltaRestClient) {
    const store = new DurableTradingStore(undefined, false);
    const monitor = new SystemMonitor(store);
    const marketData = new MarketDataEngine(store, monitor);
    const account = new DeltaAccountClient(restClient);
    const orders = new DeltaOrderClient(restClient, false);
    const positions = new DeltaPositionClient(restClient, false);

    const exchange = {
      rest: restClient,
      account,
      orders,
      positions,
      marketData,
      ws: {
        getStatus: () => ({ status: monitor.getStatus().wsStatus }),
      },
      isReadOnly: () => !restClient.hasCredentials(),
      isOrderExecutionEnabled: () => orders.isWriteEnabled(),
      verifyConnectionStatus: (opts: ConnectivityCheckOptions = {}) =>
        account.verifyReadOnlyConnectivity('wss://socket-ind-pub.testnet.deltaex.org', opts),
    } as unknown as DeltaExchangeClient;

    const strategies = new StrategyEngine(store);
    const riskEngine = new RiskEngine(store);
    const portfolio = new PortfolioManager({ store, exchange, marketData, monitor });
    const execution = new DemoExecutionEngine({
      store,
      exchange,
      marketData,
      riskEngine,
      portfolio,
      monitor,
    });
    const analyzer = new GeminiMarketAnalyzer(store, monitor);
    const backfill = {} as HistoricalBackfillService;

    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createApiRouter({
        store,
        exchange,
        marketData,
        backfill,
        analyzer,
        strategies,
        riskEngine,
        portfolio,
        execution,
        monitor,
      })
    );
    return { app, orders, positions, monitor, exchange, marketData, backfill, strategies, portfolio, execution, store };
  }

  it('validates official Delta HMAC-SHA256 signing and rejects production environments without silent fallback', () => {
    const sig = generateDeltaSignature({
      apiKey: TEST_KEY,
      apiSecret: TEST_SECRET,
      method: 'GET',
      path: 'v2/orders',
      queryString: 'product_id=27',
      timestampSeconds: '1700000100',
    });
    expect(sig.prehash).toBe('GET1700000100/v2/orders?product_id=27');
    expect(sig.signature).toMatch(/^[a-f0-9]{64}$/);

    const badMode = validateDeltaEnvironment({ TRADING_MODE: 'LIVE' });
    expect(badMode.valid).toBe(false);
    expect(badMode.reason).toContain('DEMO');

    const prodRest = validateDeltaEnvironment({
      TRADING_MODE: 'DEMO',
      DELTA_REST_BASE_URL: 'https://api.india.delta.exchange',
    });
    expect(prodRest.valid).toBe(false);
    expect(prodRest.reason).toContain('Testnet');

    const prodWs = validateDeltaEnvironment({
      TRADING_MODE: 'DEMO',
      DELTA_WS_URL: 'wss://socket.india.delta.exchange',
    });
    expect(prodWs.valid).toBe(false);

    expect(() => new DeltaRestClient({ baseUrl: 'https://api.india.delta.exchange' })).toThrowError(
      ExchangeApiError
    );
    expect(
      () => new DeltaWebSocketClient({ wsUrl: 'wss://socket.delta.exchange', symbols: ['BTCUSD'] })
    ).toThrowError(/non-testnet/i);
  });

  it('reports missing credentials cleanly with HTTP 401 and read-only status', async () => {
    const rest = new DeltaRestClient({ baseUrl: mockDeltaUrl });
    const { app } = buildRouterApp(rest);
    const srv = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = (srv.address() as { port: number }).port;

    try {
      const statusRes = await fetch(`http://127.0.0.1:${port}/api/delta/status`);
      expect(statusRes.status).toBe(200);
      const statusJson = await statusRes.json();
      expect(statusJson.status).toBe('missing_credentials');
      expect(statusJson.readOnlyMode).toBe(true);
      expect(statusJson.orderExecutionEnabled).toBe(false);

      for (const ep of ['/api/delta/account', '/api/delta/balances', '/api/delta/positions', '/api/delta/orders']) {
        const r = await fetch(`http://127.0.0.1:${port}${ep}`);
        expect(r.status).toBe(401);
        const body = await r.json();
        expect(body.category).toBe('MISSING_CREDENTIALS');
      }
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('retrieves authenticated read-only identity, balances, positions, and open orders while blocking mutations', async () => {
    scenario = 'ok';
    writeAttempted = false;
    const rest = new DeltaRestClient({
      baseUrl: mockDeltaUrl,
      apiKey: TEST_KEY,
      apiSecret: TEST_SECRET,
      maxRetries: 0,
    });
    const { app, orders, positions } = buildRouterApp(rest);
    const srv = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = (srv.address() as { port: number }).port;

    try {
      const statusJson = await fetch(`http://127.0.0.1:${port}/api/delta/status`).then((r) => r.json());
      expect(statusJson.connected).toBe(true);
      expect(statusJson.status).toBe('connected_read_only');
      expect(statusJson.orderExecutionEnabled).toBe(false);
      expect(statusJson.account.userId).toBe('42019');
      expect(statusJson.account.emailMasked).toBe('op***@delta.exchange');
      expect(statusJson.account.validatedTestnet).toBe(true);

      const acctJson = await fetch(`http://127.0.0.1:${port}/api/delta/account`).then((r) => r.json());
      expect(acctJson.account.accountName).toBe('Demo Quant Account');

      const balJson = await fetch(`http://127.0.0.1:${port}/api/delta/balances`).then((r) => r.json());
      expect(balJson.balances).toHaveLength(1);
      expect(balJson.balances[0].availableBalance).toBe(9500.25);

      const posJson = await fetch(`http://127.0.0.1:${port}/api/delta/positions`).then((r) => r.json());
      expect(posJson.positions).toHaveLength(1);
      expect(posJson.positions[0].symbol).toBe('BTCUSD');

      const ordJson = await fetch(`http://127.0.0.1:${port}/api/delta/orders`).then((r) => r.json());
      expect(ordJson.orders).toHaveLength(1);
      expect(ordJson.orders[0].clientOrderId).toBe('demo_ro_1');

      // Ensure order placement, cancellation, and leverage changes remain locked
      await expect(
        orders.placeDemoOrder({
          productId: 27,
          symbol: 'BTCUSD',
          side: 'buy',
          orderType: 'market_order',
          size: 1,
          clientOrderId: 'blocked_1',
        })
      ).rejects.toThrow(/disabled/i);
      await expect(orders.cancelOrder('9001', 27)).rejects.toThrow(/disabled/i);
      await expect(positions.changeLeverage(27, 3)).rejects.toThrow(/disabled/i);
      expect(writeAttempted).toBe(false);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('handles auth failures without leaking secrets, rejects wrong environments, and surfaces API errors', async () => {
    const rest = new DeltaRestClient({
      baseUrl: mockDeltaUrl,
      apiKey: TEST_KEY,
      apiSecret: TEST_SECRET,
      maxRetries: 0,
    });
    const { app } = buildRouterApp(rest);
    const srv = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = (srv.address() as { port: number }).port;

    try {
      // 1. Auth failure & secret redaction
      scenario = 'auth_fail';
      const authStatus = await fetch(`http://127.0.0.1:${port}/api/delta/status`).then((r) => r.json());
      expect(authStatus.connected).toBe(false);
      expect(authStatus.status).toBe('auth_failed');
      expect(authStatus.message).not.toContain(TEST_KEY);
      expect(authStatus.message).not.toContain(TEST_SECRET);

      const authAcct = await fetch(`http://127.0.0.1:${port}/api/delta/account`);
      expect(authAcct.status).toBe(401);
      const authAcctText = await authAcct.text();
      expect(authAcctText).not.toContain(TEST_KEY);
      expect(authAcctText).not.toContain(TEST_SECRET);

      // 1b. IP whitelist rejection formatted clearly with outbound IP (force re-check past cooldown)
      scenario = 'ip_whitelist';
      const ipStatus = await fetch(`http://127.0.0.1:${port}/api/delta/status?force=true`).then((r) => r.json());
      expect(ipStatus.connected).toBe(false);
      expect(ipStatus.status).toBe('auth_failed');
      expect(ipStatus.privateAccountApiStatus).toBe('PRIVATE_ACCOUNT_API_DISCONNECTED');
      expect(ipStatus.errorCategory).toBe('AUTH_ERROR');
      expect(ipStatus.outboundIp).toBe('34.34.254.189');
      expect(ipStatus.message).toContain('34.34.254.189');
      expect(ipStatus.message).toContain('not whitelisted');
      const ipAcct = await fetch(`http://127.0.0.1:${port}/api/delta/account`);
      expect(ipAcct.status).toBe(401);
      const ipAcctJson = await ipAcct.json();
      expect(ipAcctJson.outboundIp).toBe('34.34.254.189');

      // 2. Non-testnet profile rejected
      scenario = 'mainnet_profile';
      const envStatus = await fetch(`http://127.0.0.1:${port}/api/delta/status?force=true`).then((r) => r.json());
      expect(envStatus.connected).toBe(false);
      expect(envStatus.status).toBe('environment_error');
      expect(envStatus.environmentValid).toBe(false);

      const envAcct = await fetch(`http://127.0.0.1:${port}/api/delta/account`);
      expect(envAcct.status).toBe(403);

      // 3. Upstream HTTP 503 API error
      scenario = 'api_error';
      const errStatus = await fetch(`http://127.0.0.1:${port}/api/delta/status?force=true`).then((r) => r.json());
      expect(errStatus.status).toBe('api_error');
      const errBal = await fetch(`http://127.0.0.1:${port}/api/delta/balances`);
      expect(errBal.status).toBe(503);

      // 4. Upstream 200 with success=false
      scenario = 'success_false';
      const rejOrd = await fetch(`http://127.0.0.1:${port}/api/delta/orders`);
      expect(rejOrd.status).toBe(502);
      const rejJson = await rejOrd.json();
      expect(rejJson.category).toBe('EXCHANGE_REJECTED');

      // 5. Environment mismatch propagated through DeltaRestClient
      const badEnvRest = new DeltaRestClient({
        baseUrl: mockDeltaUrl,
        apiKey: TEST_KEY,
        apiSecret: TEST_SECRET,
        environmentError: 'TRADING_MODE="LIVE" is rejected.',
      });
      const badEnvApp = buildRouterApp(badEnvRest).app;
      const badSrv = await new Promise<http.Server>((resolve) => {
        const s = badEnvApp.listen(0, '127.0.0.1', () => resolve(s));
      });
      const badPort = (badSrv.address() as { port: number }).port;
      try {
        const badRes = await fetch(`http://127.0.0.1:${badPort}/api/delta/balances`);
        expect(badRes.status).toBe(403);
        const badBody = await badRes.json();
        expect(badBody.category).toBe('ENVIRONMENT_MISMATCH');
      } finally {
        await new Promise<void>((resolve) => badSrv.close(() => resolve()));
      }
    } finally {
      scenario = 'ok';
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('separates PUBLIC_MARKET_DATA_CONNECTED from PRIVATE_ACCOUNT_API_DISCONNECTED and avoids continuous auth retries', async () => {
    scenario = 'ip_whitelist';
    const rest = new DeltaRestClient({
      baseUrl: mockDeltaUrl,
      apiKey: TEST_KEY,
      apiSecret: TEST_SECRET,
      maxRetries: 0,
    });
    const ctx = buildRouterApp(rest);
    // Simulate healthy public market data REST & Delta WS while private account key fails IP whitelist
    ctx.monitor.setRestApiStatus('healthy');
    ctx.monitor.setWsStatus('connected');

    const worker = new TradingBackgroundWorker({
      exchange: ctx.exchange,
      marketData: ctx.marketData,
      backfill: ctx.backfill,
      strategies: ctx.strategies,
      portfolio: ctx.portfolio,
      execution: ctx.execution,
      monitor: ctx.monitor,
      store: ctx.store,
    });

    const srv = await new Promise<http.Server>((resolve) => {
      const s = ctx.app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = (srv.address() as { port: number }).port;

    try {
      authAttemptCount = 0;
      const firstOk = await worker.runPrivateAccountHealthCheck(true);
      expect(firstOk).toBe(false);
      expect(authAttemptCount).toBe(1);

      // Verify /api/delta/health reports public connected + private disconnected + outbound IP
      const healthRes = await fetch(`http://127.0.0.1:${port}/api/delta/health`);
      expect(healthRes.status).toBe(200);
      const health = await healthRes.json();
      expect(health.connected).toBe(false);
      expect(health.publicMarketDataConnected).toBe(true);
      expect(health.publicMarketDataStatus).toBe('PUBLIC_MARKET_DATA_CONNECTED');
      expect(health.privateAccountApiConnected).toBe(false);
      expect(health.privateAccountApiStatus).toBe('PRIVATE_ACCOUNT_API_DISCONNECTED');
      expect(health.outboundIp).toBe('34.34.254.189');
      expect(health.cooldownActive).toBe(true);

      // Verify /api/monitoring mirrors separated statuses and outbound IP
      const monRes = await fetch(`http://127.0.0.1:${port}/api/monitoring`).then((r) => r.json());
      expect(monRes.status.publicMarketDataStatus).toBe('PUBLIC_MARKET_DATA_CONNECTED');
      expect(monRes.status.privateAccountApiStatus).toBe('PRIVATE_ACCOUNT_API_DISCONNECTED');
      expect(monRes.status.outboundIp).toBe('34.34.254.189');
      expect(monRes.status.privateAccountError).not.toContain(TEST_KEY);
      expect(monRes.status.privateAccountError).not.toContain(TEST_SECRET);

      // Repeated polling & worker health checks during cooldown must NOT hammer Delta auth endpoints
      await fetch(`http://127.0.0.1:${port}/api/delta/status`);
      await fetch(`http://127.0.0.1:${port}/api/delta/health`);
      await worker.runPrivateAccountHealthCheck(false);
      await worker.runPrivateAccountHealthCheck(false);
      await ctx.portfolio.reconcile();
      await ctx.execution.reconcileOpenOrders();
      expect(authAttemptCount).toBe(1);

      // Explicit force check after IP is whitelisted recovers cleanly to PRIVATE_ACCOUNT_API_CONNECTED
      scenario = 'ok';
      const recovered = await fetch(`http://127.0.0.1:${port}/api/delta/status?force=true`).then((r) => r.json());
      expect(recovered.connected).toBe(true);
      expect(recovered.publicMarketDataStatus).toBe('PUBLIC_MARKET_DATA_CONNECTED');
      expect(recovered.privateAccountApiConnected).toBe(true);
      expect(recovered.privateAccountApiStatus).toBe('PRIVATE_ACCOUNT_API_CONNECTED');
      expect(recovered.orderExecutionEnabled).toBe(false);
      expect(authAttemptCount).toBe(2);
    } finally {
      scenario = 'ok';
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});
