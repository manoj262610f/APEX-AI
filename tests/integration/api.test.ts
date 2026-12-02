import express from 'express';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GeminiMarketAnalyzer } from '../../src/backend/ai/geminiAnalyzer.ts';
import { createApiRouter } from '../../src/backend/api/routes.ts';
import { resolveServerSecret } from '../../src/backend/config/env.ts';
import { DurableTradingStore } from '../../src/backend/database/store.ts';
import type { DeltaExchangeClient } from '../../src/backend/exchange/exchangeClient.ts';
import { FxRateService } from '../../src/backend/exchange/fxRateService.ts';
import { DemoExecutionEngine } from '../../src/backend/execution/engine.ts';
import type { HistoricalBackfillService } from '../../src/backend/market-data/backfill.ts';
import { MarketDataEngine } from '../../src/backend/market-data/engine.ts';
import { SystemMonitor } from '../../src/backend/monitoring/logger.ts';
import { PortfolioManager } from '../../src/backend/portfolio/manager.ts';
import { RiskEngine } from '../../src/backend/risk/engine.ts';
import { StrategyEngine } from '../../src/backend/strategies/engine.ts';
import type { NormalizedCandle } from '../../src/shared/types/trading.ts';

function seedCandles(store: DurableTradingStore) {
  const list: NormalizedCandle[] = [];
  const baseTs = 1_700_000_000;
  for (let i = 0; i < 120; i++) {
    const p = 60000 + Math.sin(i / 6) * 450;
    list.push({
      id: `BTCUSD_15m_${baseTs + i * 900}`,
      symbol: 'BTCUSD',
      timeframe: '15m',
      timestamp: baseTs + i * 900,
      open: p,
      high: p + 120,
      low: p - 120,
      close: p + 20,
      volume: 200,
      source: 'rest_backfill',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
  }
  store.upsertCandles('BTCUSD', '15m', list);
  store.upsertTicker({
    symbol: 'BTCUSD',
    lastPrice: 60100,
    markPrice: 60100,
    volume24h: 12000,
    timestamp: Date.now(),
    receivedAt: Date.now(),
  });
  store.upsertProducts([
    {
      id: 27,
      symbol: 'BTCUSD',
      description: 'BTCUSD Perpetual',
      contractType: 'perpetual_futures',
      settlingAsset: 'USD',
      quotingAsset: 'USD',
      underlyingAsset: 'BTC',
      tickSize: 0.5,
      contractValue: 0.001,
      initialMargin: 0.01,
      maintenanceMargin: 0.005,
      makerFeeRate: 0.0002,
      takerFeeRate: 0.0005,
      state: 'live',
    },
  ]);
}

describe('End-to-End API Integration (Mocked Exchange)', () => {
  let server: http.Server;
  let baseUrl: string;
  let mockExchangeRef: DeltaExchangeClient;

  beforeAll(async () => {
    const store = new DurableTradingStore(undefined, false);
    seedCandles(store);
    const monitor = new SystemMonitor(store);
    monitor.setRestApiStatus('healthy');
    const marketData = new MarketDataEngine(store, monitor);

    let execArmed = false;
    const mockExchange = {
      isReadOnly: () => false,
      isOrderExecutionEnabled: () => execArmed,
      setDemoExecutionEnabled: (enabled: boolean) => {
        execArmed = enabled;
        return execArmed;
      },
      rest: {
        getBaseUrl: () => 'https://cdn-ind.testnet.deltaex.org',
        hasCredentials: () => true,
        getEnvironmentError: () => null,
      },
      ws: { getStatus: () => ({ status: 'connected' }) },
      verifyConnectionStatus: async () => ({
        connected: true,
        publicMarketDataConnected: true,
        privateAccountApiConnected: true,
        publicMarketDataStatus: 'PUBLIC_MARKET_DATA_CONNECTED',
        privateAccountApiStatus: 'PRIVATE_ACCOUNT_API_CONNECTED',
        status: 'connected_read_only',
        tradingMode: 'DEMO',
        readOnlyMode: !execArmed,
        orderExecutionEnabled: execArmed,
        environment: 'DELTA_INDIA_TESTNET',
        restBaseUrl: 'https://cdn-ind.testnet.deltaex.org',
        wsUrl: 'wss://socket-ind-pub.testnet.deltaex.org',
        credentialsConfigured: true,
        environmentValid: true,
        accountVerified: true,
        outboundIp: null,
        message: 'Connected to Delta Exchange India Testnet',
        account: null,
        checkedAt: new Date().toISOString(),
      }),
      marketData: {
        fetchProducts: async () => [],
        fetchTickers: async () => [],
        fetchOrderBookDepth: async () => ({
          depth: {
            symbol: 'BTCUSD',
            bids: [{ price: 60095, size: 1000 }],
            asks: [{ price: 60105, size: 1200 }],
            bestBid: 60095,
            bestAsk: 60105,
            spreadPct: 0.016,
            bidLiquidityUsd: 60095,
            askLiquidityUsd: 72126,
            timestamp: Date.now(),
            receivedAt: Date.now(),
          },
          l1: {
            symbol: 'BTCUSD',
            bestBid: 60095,
            bestBidSize: 1000,
            bestAsk: 60105,
            bestAskSize: 1200,
            spread: 10,
            spreadPct: 0.016,
            timestamp: Date.now(),
            receivedAt: Date.now(),
          },
        }),
        fetchRecentTrades: async () => [
          {
            id: 'tr_1',
            symbol: 'BTCUSD',
            price: 60100,
            size: 2,
            side: 'buy' as const,
            timestamp: Date.now(),
            receivedAt: Date.now(),
          },
        ],
      },
      account: {
        fetchWalletBalances: async () => [
          {
            assetSymbol: 'USD',
            balance: 10000,
            availableBalance: 9500,
            orderMargin: 0,
            positionMargin: 500,
          },
        ],
      },
      positions: {
        fetchMarginedPositions: async () => [],
        changeLeverage: async () => undefined,
      },
      orders: {
        fetchOpenOrders: async () => [],
        fetchOrderHistory: async () => [],
        fetchFills: async () => [],
        placeDemoOrder: async (input: { clientOrderId: string; symbol: string; side: 'buy' | 'sell'; orderType: 'market_order' | 'limit_order'; size: number }) => ({
          id: 'ex_ord_101',
          exchangeOrderId: '101',
          clientOrderId: input.clientOrderId,
          productId: 27,
          symbol: input.symbol,
          side: input.side,
          orderType: input.orderType,
          size: input.size,
          filledSize: input.size,
          status: 'filled' as const,
          tradingMode: 'DEMO' as const,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }),
        cancelOrder: async () => null,
      },
    } as unknown as DeltaExchangeClient;
    mockExchangeRef = mockExchange;

    const mockBackfill = {
      backfillSeries: async () => ({
        symbol: 'BTCUSD',
        timeframe: '15m' as const,
        fetched: 0,
        inserted: 0,
        revised: 0,
        duplicatesRejected: 0,
        remainingMissingCount: 0,
        incomplete: false,
      }),
    } as unknown as HistoricalBackfillService;

    const strategies = new StrategyEngine(store);
    const riskEngine = new RiskEngine(store);
    const portfolio = new PortfolioManager({ store, exchange: mockExchange, marketData, monitor });
    const execution = new DemoExecutionEngine({
      store,
      exchange: mockExchange,
      marketData,
      riskEngine,
      portfolio,
      monitor,
    });
    const analyzer = new GeminiMarketAnalyzer(store, monitor);

    const fxService = new FxRateService({
      fetchImpl: async () =>
        new Response(JSON.stringify({ result: 'success', rates: { INR: 84.5 } }), { status: 200 }),
    });

    const { EncryptedCredentialVault } = await import(
      '../../src/backend/security/credentialVault.ts'
    );
    const { ExchangeRegistry } = await import('../../src/backend/exchanges/ExchangeRegistry.ts');
    const { WorkspaceManager } = await import('../../src/backend/workspace/workspaceManager.ts');

    const exchangeRegistry = new ExchangeRegistry();
    const vault = new EncryptedCredentialVault({ persistToDisk: false });
    const workspaceManager = new WorkspaceManager({
      vault,
      exchangeRegistry,
      marketData,
      backfill: mockBackfill,
      fxService,
      analyzer,
      monitor,
      persistWorkspaces: false,
    });

    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createApiRouter({
        store,
        exchange: mockExchange,
        marketData,
        backfill: mockBackfill,
        analyzer,
        strategies,
        riskEngine,
        portfolio,
        execution,
        monitor,
        fxService,
        exchangeRegistry,
        workspaceManager,
        customTokenVerifier: async (token) => {
          if (token === 'valid-test-token') {
            return { uid: 'test_operator', email: 'op@test.dev', emailVerified: true };
          }
          if (token === 'other-user-token') {
            return { uid: 'other_operator', email: 'other@test.dev', emailVerified: true };
          }
          throw new Error('Invalid');
        },
      })
    );

    server = app.listen(0);
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}/api`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('enforces auth on mutation routes, serves depth/trades/sizing, and executes full backtest + demo order flow', async () => {
    const health = await fetch(`${baseUrl}/health`).then((r) => r.json());
    expect(health.ok).toBe(true);
    expect(health.tradingMode).toBe('DEMO');

    const depthRes = await fetch(`${baseUrl}/markets/depth?symbol=BTCUSD`).then((r) => r.json());
    expect(depthRes.depth.bids[0].price).toBe(60095);

    const tradesRes = await fetch(`${baseUrl}/markets/trades?symbol=BTCUSD`).then((r) => r.json());
    expect(tradesRes.trades[0].price).toBe(60100);

    const revsRes = await fetch(`${baseUrl}/markets/revisions`).then((r) => r.json());
    expect(Array.isArray(revsRes.revisions)).toBe(true);

    const sizingRes = await fetch(`${baseUrl}/risk/position-size`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        symbol: 'BTCUSD',
        entryPrice: 60100,
        stopLoss: 59100,
        takeProfit: 63100,
        accountEquityUsd: 10000,
        riskPct: 1,
        leverage: 2,
      }),
    }).then((r) => r.json());
    expect(sizingRes.calculation.valid).toBe(true);
    expect(sizingRes.calculation.riskRewardRatio).toBe(3);

    // Unauthenticated mutation must return 401
    const unauth = await fetch(`${baseUrl}/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(unauth.status).toBe(401);

    // Authenticated backtest succeeds
    const btRes = await fetch(`${baseUrl}/backtest/run`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid-test-token',
      },
      body: JSON.stringify({
        strategyId: 'rsi_mean_reversion',
        symbol: 'BTCUSD',
        timeframe: '15m',
        initialCapital: 10000,
      }),
    });
    expect(btRes.status).toBe(200);
    const btJson = await btRes.json();
    expect(btJson.run.symbol).toBe('BTCUSD');

    // Authenticated order is blocked (403) while read-only mode is active
    const lockedOrdRes = await fetch(`${baseUrl}/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid-test-token',
      },
      body: JSON.stringify({
        clientOrderId: 'e2e_ord_1',
        symbol: 'BTCUSD',
        side: 'buy',
        orderType: 'market_order',
        size: 1,
        stopLoss: 59000,
        takeProfit: 63000,
        leverage: 2,
      }),
    });
    expect(lockedOrdRes.status).toBe(403);

    // Arm testnet demo execution, then authenticated valid demo order succeeds
    mockExchangeRef.setDemoExecutionEnabled(true);
    const ordRes = await fetch(`${baseUrl}/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid-test-token',
      },
      body: JSON.stringify({
        clientOrderId: 'e2e_ord_1',
        symbol: 'BTCUSD',
        side: 'buy',
        orderType: 'market_order',
        size: 1,
        stopLoss: 59000,
        takeProfit: 63000,
        leverage: 2,
      }),
    });
    expect(ordRes.status).toBe(201);
    const ordJson = await ordRes.json();
    expect(ordJson.order.status).toBe('filled');

    // Duplicate clientOrderId must be rejected
    const dupRes = await fetch(`${baseUrl}/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid-test-token',
      },
      body: JSON.stringify({
        clientOrderId: 'e2e_ord_1',
        symbol: 'BTCUSD',
        side: 'buy',
        orderType: 'market_order',
        size: 1,
        stopLoss: 59000,
        takeProfit: 63000,
        leverage: 2,
      }),
    });
    expect(dupRes.status).toBe(502);
  });

  it('serves verified USD/INR FX rate, autonomous target preview, start/pause/stop/emergency-stop lifecycle, and model registry', async () => {
    const fxRes = await fetch(`${baseUrl}/fx/inr`).then((r) => r.json());
    expect(fxRes.quote.verified).toBe(true);
    expect(fxRes.quote.rate).toBe(84.5);

    const previewRes = await fetch(`${baseUrl}/autonomous/preview-target`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbol: 'BTCUSD', targetNetProfitInr: 50, leverage: 1 }),
    }).then((r) => r.json());
    expect(previewRes.plan.feasible).toBe(true);
    expect(previewRes.plan.quantity).toBeGreaterThanOrEqual(1);
    expect(previewRes.plan.estimatedNetProfitInr).toBeGreaterThanOrEqual(49.5);

    // Unauthenticated start must fail with 401
    const unauthStart = await fetch(`${baseUrl}/autonomous/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbol: 'BTCUSD', targetNetProfitInr: 50, maxTrades: 10 }),
    });
    expect(unauthStart.status).toBe(401);

    // Authenticated start succeeds
    const startRes = await fetch(`${baseUrl}/autonomous/start`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid-test-token',
      },
      body: JSON.stringify({ symbol: 'BTCUSD', targetNetProfitInr: 50, maxTrades: 10, leverage: 1 }),
    });
    expect(startRes.status).toBe(200);
    const startJson = await startRes.json();
    expect(startJson.session.state).toBe('READY');

    // Pause -> Stop -> Train Model -> Emergency Stop
    const pauseJson = await fetch(`${baseUrl}/autonomous/pause`, {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-test-token' },
    }).then((r) => r.json());
    expect(pauseJson.session.state).toBe('PAUSED');

    const stopJson = await fetch(`${baseUrl}/autonomous/stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-test-token' },
      body: JSON.stringify({ closeOpenPosition: false }),
    }).then((r) => r.json());
    expect(stopJson.session.state).toBe('STOPPED');

    const trainRes = await fetch(`${baseUrl}/analytics/models/train`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-test-token' },
      body: JSON.stringify({ symbol: 'BTCUSD', timeframe: '15m' }),
    });
    expect(trainRes.status).toBe(200);
    const trainJson = await trainRes.json();
    expect(trainJson.model.leakageCheckPassed).toBe(true);

    const modelsList = await fetch(`${baseUrl}/analytics/models`).then((r) => r.json());
    expect(modelsList.models.length).toBeGreaterThanOrEqual(1);

    const emgJson = await fetch(`${baseUrl}/autonomous/emergency-stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-test-token' },
      body: JSON.stringify({ reason: 'Integration test emergency halt' }),
    }).then((r) => r.json());
    expect(emgJson.session.state).toBe('EMERGENCY_STOP');
  });

  it('serves verified exchanges, validates instruments dynamically, and isolates encrypted user accounts', async () => {
    const exJson = await fetch(`${baseUrl}/exchanges`).then((r) => r.json());
    expect(exJson.tradingMode).toBe('DEMO');
    expect(exJson.exchanges.some((e: { id: string }) => e.id === 'delta_india_testnet')).toBe(true);

    const instJson = await fetch(
      `${baseUrl}/instruments?exchangeId=delta_india_testnet&eligibleOnly=true`
    ).then((r) => r.json());
    expect(instJson.eligibleCount).toBeGreaterThanOrEqual(1);
    expect(instJson.instruments[0].symbol).toBe('BTCUSD');

    const badEx = await fetch(`${baseUrl}/instruments?exchangeId=unverified_cex`);
    expect(badEx.status).toBe(400);

    // Unauthenticated /accounts rejected
    const unauthAcc = await fetch(`${baseUrl}/accounts`);
    expect(unauthAcc.status).toBe(401);

    // Connect account (returns redacted summary; never echoes plaintext secrets)
    const connRes = await fetch(`${baseUrl}/accounts/connect`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid-test-token',
      },
      body: JSON.stringify({
        exchangeId: 'delta_india_testnet',
        label: 'Test Account',
        apiKey: 'demo_key_99999999',
        apiSecret: 'demo_secret_88888888',
      }),
    });
    expect(connRes.status).toBe(201);
    const connJson = await connRes.json();
    const accountId = connJson.account.accountId;
    expect(connJson.account.maskedApiKey).toBe('demo****9999');
    expect(connJson.account.apiKey).toBeUndefined();
    expect(connJson.account.apiSecret).toBeUndefined();

    // User A sees their account; User B cannot list, verify, or scope to User A's accountId
    const listA = await fetch(`${baseUrl}/accounts`, {
      headers: { Authorization: 'Bearer valid-test-token' },
    }).then((r) => r.json());
    expect(listA.accounts).toHaveLength(1);

    const listB = await fetch(`${baseUrl}/accounts`, {
      headers: { Authorization: 'Bearer other-user-token' },
    }).then((r) => r.json());
    expect(listB.accounts).toHaveLength(0);

    const crossDash = await fetch(`${baseUrl}/dashboard`, {
      headers: {
        Authorization: 'Bearer other-user-token',
        'X-Apex-Account-Id': accountId,
      },
    });
    expect(crossDash.status).toBe(403);

    const delRes = await fetch(`${baseUrl}/accounts/${accountId}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer valid-test-token' },
    }).then((r) => r.json());
    expect(delRes.disconnected).toBe(true);
  });

  it('serves honest /api/deployment/status telemetry, Secret Manager file resolution, and 12-point verification checklist', async () => {
    const tmpSecret = path.join(os.tmpdir(), `apex_secret_test_${Date.now()}.txt`);
    fs.writeFileSync(tmpSecret, '  secret_vault_value_abc123 \n', 'utf-8');
    process.env.TEST_MOUNTED_SECRET_FILE = tmpSecret;
    process.env.GCP_METADATA_REGION_OVERRIDE = 'asia-southeast1';
    process.env.TEST_EGRESS_IP_OVERRIDE = '34.34.254.86';
    process.env.DELTA_API_KEY = 'sensitive_delta_key_xyz';
    process.env.DELTA_API_SECRET = 'sensitive_delta_secret_xyz';

    try {
      expect(resolveServerSecret('TEST_MOUNTED_SECRET')).toBe('secret_vault_value_abc123');

      const depRes = await fetch(`${baseUrl}/deployment/status`);
      expect(depRes.status).toBe(200);
      const rawText = await depRes.text();
      // Never expose raw secrets in deployment report
      expect(rawText).not.toContain('sensitive_delta_key_xyz');
      expect(rawText).not.toContain('sensitive_delta_secret_xyz');

      const dep = JSON.parse(rawText);
      expect(dep.currentRegion).toBe('asia-southeast1');
      expect(dep.expectedRegion).toBe('asia-south1');
      expect(dep.regionMatchesExpected).toBe(false);
      expect(dep.actualOutboundIp).toBe('34.34.254.86');
      expect(dep.ipMatchesExpected).toBe(false);
      expect(dep.deploymentStatus).toBe('PENDING_INDIA_INFRA');
      expect(dep.demoMode.tradingMode).toBe('DEMO');
      expect(dep.demoMode.liveMoneyDisabled).toBe(true);
      expect(dep.firebase.projectId).toBe('hypnic-factor-nlcf1');
      expect(dep.firebase.firestoreDatabaseId).toBe('ai-studio-a60b0458-a3e6-4a72-a226-d577a027b45b');
      expect(dep.checklist).toHaveLength(12);

      const mumbaiGate = dep.checklist.find(
        (c: { id: string }) => c.id === 'mumbai_cloud_run_region'
      );
      expect(mumbaiGate.state).toBe('action_required');
      const liveDisabledGate = dep.checklist.find(
        (c: { id: string }) => c.id === 'real_money_execution_disabled'
      );
      expect(liveDisabledGate.state).toBe('passed');
    } finally {
      delete process.env.TEST_MOUNTED_SECRET_FILE;
      delete process.env.GCP_METADATA_REGION_OVERRIDE;
      delete process.env.TEST_EGRESS_IP_OVERRIDE;
      delete process.env.DELTA_API_KEY;
      delete process.env.DELTA_API_SECRET;
      fs.unlinkSync(tmpSecret);
    }
  });
});
