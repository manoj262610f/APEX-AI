import express from 'express';
import http from 'http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DurableTradingStore } from '../../src/backend/database/store.ts';
import { ExchangeApiError } from '../../src/backend/exchange/errorHandler.ts';
import type { DeltaExchangeClient } from '../../src/backend/exchange/exchangeClient.ts';
import { DeltaMarketDataClient } from '../../src/backend/exchange/marketDataClient.ts';
import { DeltaRestClient } from '../../src/backend/exchange/restClient.ts';
import type { DemoExecutionEngine } from '../../src/backend/execution/engine.ts';
import {
  calculateIchimokuSeries,
  computeIndicatorSeries,
} from '../../src/backend/indicators/calculations.ts';
import { HistoricalBackfillService } from '../../src/backend/market-data/backfill.ts';
import { MarketDataEngine } from '../../src/backend/market-data/engine.ts';
import { createRateLimiter } from '../../src/backend/middleware/auth.ts';
import { SystemMonitor } from '../../src/backend/monitoring/logger.ts';
import type { PortfolioManager } from '../../src/backend/portfolio/manager.ts';
import { DeepLearningResearchEngine } from '../../src/backend/research/deepLearningEngine.ts';
import {
  computeBlackScholesGreeks,
  DerivativesIntelligenceEngine,
  solveImpliedVolatilityBsm,
} from '../../src/backend/research/derivativesIntelligence.ts';
import { QuantitativeResearchEngine } from '../../src/backend/research/quantitativeEngine.ts';
import type { StrategyEngine } from '../../src/backend/strategies/engine.ts';
import { TradingBackgroundWorker } from '../../src/backend/workers/tradingWorker.ts';
import type { NormalizedCandle, ProductSpec } from '../../src/shared/types/trading.ts';

function buildCorrelatedCandles(
  symbol: string,
  count: number,
  basePrice: number,
  driftPerBar: number,
  phaseSign: 1 | -1
): NormalizedCandle[] {
  const startTs = 1_700_000_000;
  const candles: NormalizedCandle[] = [];
  let price = basePrice;
  for (let i = 0; i < count; i++) {
    const wave = Math.sin(i * 0.35) * 0.008 * phaseSign + driftPerBar;
    const prev = price;
    price = Math.max(1, prev * (1 + wave));
    const high = Math.max(prev, price) * 1.003;
    const low = Math.min(prev, price) * 0.997;
    candles.push({
      id: `${symbol}:15m:${startTs + i * 900}`,
      symbol,
      timeframe: '15m',
      timestamp: startTs + i * 900,
      open: Number(prev.toFixed(4)),
      high: Number(high.toFixed(4)),
      low: Number(low.toFixed(4)),
      close: Number(price.toFixed(4)),
      volume: 100 + (i % 10) * 15,
      source: 'rest_backfill',
      updatedAt: new Date(0).toISOString(),
    });
  }
  return candles;
}

describe('Quant Research, Ichimoku, Deep Learning, Derivatives & Rate-Limit Hardening', () => {
  let mockUpstream: http.Server;
  let upstreamUrl: string;
  let hitCountProducts = 0;
  let hitCountRetry = 0;

  let limiterServer: http.Server;
  let limiterUrl: string;

  beforeAll(async () => {
    const app = express();
    app.get('/v2/products', (_req, res) => {
      hitCountProducts += 1;
      setTimeout(() => {
        res.json({ success: true, result: [{ id: 27, symbol: 'BTCUSD' }] });
      }, 30);
    });
    app.get('/v2/tickers', (_req, res) => {
      hitCountRetry += 1;
      if (hitCountRetry === 1) {
        res.setHeader('Retry-After', '1');
        return res.status(429).json({ success: false, error: { code: 'rate_limit', message: 'slow down' } });
      }
      return res.json({ success: true, result: [{ symbol: 'BTCUSD', mark_price: '65000' }] });
    });
    app.get('/v2/history/candles', (_req, res) => {
      return res.status(503).json({ success: false, error: { code: 'upstream_busy', message: 'Busy' } });
    });
    app.get('/v2/profile', (_req, res) => {
      return res.json({ success: true, result: { id: 99, email: 'demo@delta.exchange' } });
    });

    await new Promise<void>((resolve) => {
      mockUpstream = app.listen(0, '127.0.0.1', () => {
        const addr = mockUpstream.address() as { port: number };
        upstreamUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    const limApp = express();
    limApp.use('/api', createRateLimiter(3, 60_000, { maxWriteRequests: 2 }));
    limApp.get('/api/health', (_req, res) => res.json({ ok: true }));
    limApp.get('/api/data', (_req, res) => res.json({ ok: true }));
    limApp.post('/api/action', (_req, res) => res.json({ ok: true }));

    await new Promise<void>((resolve) => {
      limiterServer = limApp.listen(0, '127.0.0.1', () => {
        const addr = limiterServer.address() as { port: number };
        limiterUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => mockUpstream.close(() => resolve()));
    await new Promise<void>((resolve) => limiterServer.close(() => resolve()));
  });

  it('computes Ichimoku Cloud indicators (9, 26, 52) cleanly without look-ahead', () => {
    const candles = buildCorrelatedCandles('BTCUSD', 80, 60_000, 0.002, 1);
    const ichimoku = calculateIchimokuSeries(candles);
    expect(ichimoku.tenkan[7]).toBeNull();
    expect(ichimoku.tenkan[8]).not.toBeNull();
    expect(ichimoku.kijun[24]).toBeNull();
    expect(ichimoku.kijun[25]).not.toBeNull();
    expect(ichimoku.senkouB[50]).toBeNull();
    expect(ichimoku.senkouB[51]).not.toBeNull();

    const series = computeIndicatorSeries(candles);
    const last = series[series.length - 1];
    expect(last.ichimokuTenkan).toBeGreaterThan(0);
    expect(last.ichimokuKijun).toBeGreaterThan(0);
    expect(last.ichimokuSenkouA).toBeGreaterThan(0);
    expect(last.ichimokuSenkouB).toBeGreaterThan(0);
  });

  it('computes cross-asset Pearson correlation, covariance, Z-scores & stat-arb spreads', () => {
    const store = new DurableTradingStore(undefined, false);
    const monitor = new SystemMonitor(store);
    const marketData = new MarketDataEngine(store, monitor);

    const btc = buildCorrelatedCandles('BTCUSD', 100, 62_000, 0.001, 1);
    const eth = buildCorrelatedCandles('ETHUSD', 100, 3_100, 0.0012, 1);
    const xrp = buildCorrelatedCandles('XRPUSD', 100, 0.65, -0.0005, -1);

    marketData.ingestHistoricalCandles('BTCUSD', '15m', btc);
    marketData.ingestHistoricalCandles('ETHUSD', '15m', eth);
    marketData.ingestHistoricalCandles('XRPUSD', '15m', xrp);

    const quant = new QuantitativeResearchEngine(marketData);
    const overview = quant.computeOverview('15m', ['BTCUSD', 'ETHUSD', 'XRPUSD']);

    expect(overview.assets).toHaveLength(3);
    expect(overview.correlationMatrix).toHaveLength(3);

    const btcEth = overview.correlationMatrix.find(
      (c) => c.symbolA === 'BTCUSD' && c.symbolB === 'ETHUSD'
    );
    const btcXrp = overview.correlationMatrix.find(
      (c) => c.symbolA === 'BTCUSD' && c.symbolB === 'XRPUSD'
    );

    expect(btcEth?.pearsonCorrelation).toBeGreaterThan(0.95);
    expect(btcXrp?.pearsonCorrelation).toBeLessThan(-0.85);
  });

  it('reports Deep Learning architectures honestly as inactive with deterministic drift telemetry', () => {
    const store = new DurableTradingStore(undefined, false);
    const monitor = new SystemMonitor(store);
    const marketData = new MarketDataEngine(store, monitor);
    marketData.ingestHistoricalCandles('BTCUSD', '15m', buildCorrelatedCandles('BTCUSD', 90, 62_000, 0.0015, 1));

    const dl = new DeepLearningResearchEngine(marketData);
    const status = dl.getStatus('BTCUSD', '15m');

    expect(status.overallStatus).toBe('deterministic_telemetry_only');
    expect(status.neuralTrainingEnabled).toBe(false);
    expect(status.architectures.every((a) => a.status === 'inactive' && a.trainedWeightsAvailable === false)).toBe(true);
    expect(status.sequenceDriftScore).not.toBeNull();
    expect(status.volatilityAnomalyScore).not.toBeNull();
  });

  it('evaluates Black-Scholes-Merton Greeks, implied volatility solver, Futures carry, and 8 Options strategies', () => {
    const call = computeBlackScholesGreeks({
      spot: 65000,
      strike: 65000,
      timeToExpiryYears: 30 / 365,
      riskFreeRate: 0.045,
      volatility: 0.6,
      optionType: 'call',
    });
    const put = computeBlackScholesGreeks({
      spot: 65000,
      strike: 65000,
      timeToExpiryYears: 30 / 365,
      riskFreeRate: 0.045,
      volatility: 0.6,
      optionType: 'put',
    });

    // Put-Call Parity: C - P = S - K * exp(-rT)
    const parityDiff = call.price - put.price - (65000 - 65000 * Math.exp(-0.045 * (30 / 365)));
    expect(Math.abs(parityDiff)).toBeLessThan(0.05);
    expect(call.greeks.delta).toBeGreaterThan(0.5);
    expect(call.greeks.delta).toBeLessThan(0.65);
    expect(put.greeks.delta).toBeLessThan(0);

    const solvedIv = solveImpliedVolatilityBsm({
      marketPrice: call.price,
      spot: 65000,
      strike: 65000,
      timeToExpiryYears: 30 / 365,
      riskFreeRate: 0.045,
      optionType: 'call',
    });
    expect(solvedIv).not.toBeNull();
    expect(Math.abs((solvedIv ?? 0) - 60)).toBeLessThan(0.25);

    const store = new DurableTradingStore(undefined, false);
    const monitor = new SystemMonitor(store);
    const marketData = new MarketDataEngine(store, monitor);
    const products: ProductSpec[] = [
      {
        id: 27,
        symbol: 'BTCUSD',
        description: 'BTC Perpetual',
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
      {
        id: 8001,
        symbol: 'C-BTC-66000-271226',
        description: 'BTC Call Option',
        contractType: 'call_options',
        settlingAsset: 'USD',
        quotingAsset: 'USD',
        underlyingAsset: 'BTC',
        tickSize: 0.5,
        contractValue: 0.001,
        initialMargin: 0.1,
        maintenanceMargin: 0.05,
        makerFeeRate: 0.0003,
        takerFeeRate: 0.0005,
        state: 'live',
      },
    ];
    marketData.ingestProducts(products);
    marketData.ingestTicker({
      symbol: 'BTCUSD',
      lastPrice: 65000,
      markPrice: 65020,
      spotPrice: 65000,
      volume24h: 150_000_000,
      fundingRate: 0.0002,
      timestamp: Date.now(),
      receivedAt: Date.now(),
    });

    const deriv = new DerivativesIntelligenceEngine(store, marketData);
    const report = deriv.generateReport({ underlyingAsset: 'BTC' });
    expect(report.futures.length).toBe(1);
    expect(report.futures[0].annualizedCarryPct).toBeCloseTo(21.9, 1);
    expect(report.optionsChainCount).toBe(1);
    expect(report.exchangeOptionsAvailable).toBe(false);
    expect(report.strategies).toHaveLength(8);
    expect(report.strategies.every((s) => s.simulationOnly === true)).toBe(true);
  });

  it('deduplicates concurrent GET requests, caches public GETs, and handles Retry-After headers cleanly', async () => {
    const client = new DeltaRestClient({
      baseUrl: upstreamUrl,
      timeoutMs: 4000,
      maxRetries: 2,
    });

    hitCountProducts = 0;
    const concurrent = await Promise.all([
      client.request('GET', '/v2/products'),
      client.request('GET', '/v2/products'),
      client.request('GET', '/v2/products'),
    ]);
    expect(concurrent).toHaveLength(3);
    expect(hitCountProducts).toBe(1);

    const cachedCall = await client.request('GET', '/v2/products');
    expect(cachedCall).toBeDefined();
    expect(hitCountProducts).toBe(1);

    const diagAfterCache = client.getDiagnostics();
    expect(diagAfterCache.deduplicatedInFlightHits).toBeGreaterThanOrEqual(2);
    expect(diagAfterCache.cacheHits).toBeGreaterThanOrEqual(1);

    // Retry-After on 429 recovery
    hitCountRetry = 0;
    const tickersRes = await client.request<Array<{ symbol: string }>>('GET', '/v2/tickers');
    expect(tickersRes[0].symbol).toBe('BTCUSD');
    expect(hitCountRetry).toBe(2);

    // Express limiter headers & GET/POST separation & /health exemption
    const r1 = await fetch(`${limiterUrl}/api/data`);
    const r2 = await fetch(`${limiterUrl}/api/data`);
    const r3 = await fetch(`${limiterUrl}/api/data`);
    const r4 = await fetch(`${limiterUrl}/api/data`);
    expect(r1.status).toBe(200);
    expect(r1.headers.get('x-ratelimit-limit')).toBe('3');
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(200);
    expect(r4.status).toBe(429);
    expect(Number(r4.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);

    // /api/health bypasses limiter even when /api/data is exhausted
    const healthRes = await fetch(`${limiterUrl}/api/health`);
    expect(healthRes.status).toBe(200);

    // Write quota is independent
    const w1 = await fetch(`${limiterUrl}/api/action`, { method: 'POST' });
    const w2 = await fetch(`${limiterUrl}/api/action`, { method: 'POST' });
    const w3 = await fetch(`${limiterUrl}/api/action`, { method: 'POST' });
    expect(w1.status).toBe(200);
    expect(w2.status).toBe(200);
    expect(w3.status).toBe(429);
  });

  it('isolates public_backfill circuit breaker from public_core and private_account, counts logical failures, and prioritizes liquid crypto perps', async () => {
    const client = new DeltaRestClient({
      baseUrl: upstreamUrl,
      apiKey: 'test_key_isolated_1234',
      apiSecret: 'test_secret_isolated_5678',
      timeoutMs: 3000,
      maxRetries: 1,
      minRequestIntervalMs: 0,
    });

    // Two failing candle calls (4 HTTP attempts with maxRetries=1) should count as 2 logical failures (< threshold 6)
    await expect(
      client.request('GET', '/v2/history/candles', { query: { symbol: 'QQQXUSD' }, bypassCache: true })
    ).rejects.toThrow();
    await expect(
      client.request('GET', '/v2/history/candles', { query: { symbol: 'QQQXUSD' }, bypassCache: true })
    ).rejects.toThrow();
    expect(client.getDiagnostics().consecutiveUpstreamFailures).toBe(2);
    expect(client.getDiagnostics().circuitOpenUntil).toBeNull();

    // Trip public_backfill breaker after 6 consecutive exhausted failures
    for (let i = 0; i < 4; i++) {
      await expect(
        client.request('GET', '/v2/history/candles', {
          query: { symbol: `QQQXUSD_${i}` },
          bypassCache: true,
        })
      ).rejects.toThrow();
    }
    expect(client.getDiagnostics().circuitOpenUntil).not.toBeNull();

    // public_backfill is now circuit-open
    await expect(
      client.request('GET', '/v2/history/candles', { query: { symbol: 'BTCUSD' }, bypassCache: true })
    ).rejects.toThrow(/public_backfill/);

    // public_core (/v2/tickers) and private_account (/v2/profile) remain completely unblocked!
    hitCountRetry = 10; // Ensure 200 OK
    const tickers = await client.request<Array<{ symbol: string }>>('GET', '/v2/tickers', {
      bypassCache: true,
    });
    expect(tickers[0].symbol).toBe('BTCUSD');

    const profile = await client.request<{ id: number }>('GET', '/v2/profile', {
      authenticated: true,
    });
    expect(profile.id).toBe(99);

    // HistoricalBackfillService aborts remaining batches cleanly without double-retrying when RATE_LIMIT occurs
    const store = new DurableTradingStore(undefined, false);
    const monitor = new SystemMonitor(store);
    const marketData = new MarketDataEngine(store, monitor);
    let fetchCalls = 0;
    const rateLimitedMockClient = {
      fetchHistoricalCandles: async () => {
        fetchCalls += 1;
        throw new ExchangeApiError(
          'Delta upstream circuit breaker active (public_backfill) after repeated rate-limit/upstream errors. Retrying in 15s.',
          'RATE_LIMIT',
          { statusCode: 429, retryable: false }
        );
      },
    } as unknown as DeltaMarketDataClient;

    const backfill = new HistoricalBackfillService({
      marketDataClient: rateLimitedMockClient,
      marketDataEngine: marketData,
      store,
      monitor,
    });
    // 1800 bars would normally trigger 4 batches; must abort immediately on batch 1 with 1 call
    const bfRes = await backfill.backfillSeries('QQQXUSD', '15m', 1800);
    expect(fetchCalls).toBe(1);
    expect(bfRes.rateLimited).toBe(true);
    expect(bfRes.incomplete).toBe(true);

    // TradingBackgroundWorker prioritizes core crypto perpetuals ahead of low-volume equity perps like QQQXUSD
    marketData.ingestProducts([
      {
        id: 1,
        symbol: 'QQQXUSD',
        description: 'QQQX Perp',
        contractType: 'perpetual_futures',
        settlingAsset: 'USD',
        quotingAsset: 'USD',
        underlyingAsset: 'QQQX',
        tickSize: 0.01,
        contractValue: 1,
        initialMargin: 0.1,
        maintenanceMargin: 0.05,
        makerFeeRate: 0.0002,
        takerFeeRate: 0.0005,
        state: 'live',
      },
      {
        id: 2,
        symbol: 'BTCUSD',
        description: 'BTC Perp',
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
      {
        id: 3,
        symbol: 'DOGEUSD',
        description: 'DOGE Perp',
        contractType: 'perpetual_futures',
        settlingAsset: 'USD',
        quotingAsset: 'USD',
        underlyingAsset: 'DOGE',
        tickSize: 0.0001,
        contractValue: 1,
        initialMargin: 0.02,
        maintenanceMargin: 0.01,
        makerFeeRate: 0.0002,
        takerFeeRate: 0.0005,
        state: 'live',
      },
    ]);
    const worker = new TradingBackgroundWorker({
      exchange: { marketData: new DeltaMarketDataClient(client) } as unknown as DeltaExchangeClient,
      marketData,
      backfill,
      strategies: {} as StrategyEngine,
      portfolio: {} as PortfolioManager,
      execution: {} as DemoExecutionEngine,
      monitor,
      store,
    });
    const active = worker.getActiveCoreSymbols();
    expect(active[0]).toBe('BTCUSD');
    expect(active[1]).toBe('DOGEUSD');
    expect(active.indexOf('DOGEUSD')).toBeLessThan(active.indexOf('QQQXUSD'));
  });
});
