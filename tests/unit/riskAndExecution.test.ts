import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { isAllowedTestnetUrl } from '../../src/backend/config/env.ts';
import { DurableTradingStore } from '../../src/backend/database/store.ts';
import { generateDeltaSignature } from '../../src/backend/exchange/auth.ts';
import { normalizeExchangeOrder } from '../../src/backend/exchange/normalizer.ts';
import { DeltaWebSocketClient } from '../../src/backend/exchange/wsClient.ts';
import { calculateRecommendedPositionSize, RiskEngine } from '../../src/backend/risk/engine.ts';

describe('Exchange Auth, WS Deduplication, Risk Engine & Security Rules', () => {
  it('enforces Delta Exchange India Testnet-only URL lock', () => {
    expect(isAllowedTestnetUrl('https://cdn-ind.testnet.deltaex.org')).toBe(true);
    expect(isAllowedTestnetUrl('wss://socket-ind-pub.testnet.deltaex.org')).toBe(true);
    expect(isAllowedTestnetUrl('https://api.india.delta.exchange')).toBe(false);
    expect(isAllowedTestnetUrl('https://api.delta.exchange')).toBe(false);
  });

  it('computes deterministic Delta Exchange HMAC-SHA256 signature with Unix seconds', () => {
    const res = generateDeltaSignature({
      apiKey: 'k1',
      apiSecret: 'secret123',
      method: 'GET',
      path: '/v2/wallet/balances',
      timestampSeconds: '1700000000',
    });
    expect(res.prehash).toBe('GET1700000000/v2/wallet/balances');
    expect(res.signature).toHaveLength(64);
  });

  it('deduplicates repeated WebSocket messages and emits ticker, depth, trade, and candlestick events', () => {
    const ws = new DeltaWebSocketClient({
      wsUrl: 'wss://socket-ind-pub.testnet.deltaex.org',
      symbols: ['BTCUSD'],
    });
    let tickerCount = 0;
    let candleCount = 0;
    let depthCount = 0;
    let tradeCount = 0;
    ws.on('ticker', () => {
      tickerCount += 1;
    });
    ws.on('candle', () => {
      candleCount += 1;
    });
    ws.on('depth', () => {
      depthCount += 1;
    });
    ws.on('trade', () => {
      tradeCount += 1;
    });

    const tickerFrame = JSON.stringify({
      type: 'ticker',
      d: [{ s: 'BTCUSD', m: '65010', ohlc: [64000, 65500, 63900, 65000], v: 100 }],
    });
    ws.handleMessage(tickerFrame);
    ws.handleMessage(tickerFrame);
    expect(tickerCount).toBe(1);

    ws.handleMessage(
      JSON.stringify({
        type: 'candlestick_1m',
        sy: 'BTCUSD',
        cst: 1700000000000000,
        o: 64900,
        h: 65100,
        l: 64850,
        c: 65000,
        v: 42,
      })
    );
    expect(candleCount).toBe(1);

    ws.handleMessage(
      JSON.stringify({
        type: 'ob_l2',
        sy: 'BTCUSD',
        b: [['64995', '10']],
        a: [['65005', '12']],
      })
    );
    expect(depthCount).toBe(1);

    ws.handleMessage(
      JSON.stringify({
        type: 'trades',
        sy: 'BTCUSD',
        p: '65000',
        s: 4,
        r: 't',
        t: 1700000000000000,
      })
    );
    expect(tradeCount).toBe(1);
  });

  it('normalizes partially filled exchange orders accurately', () => {
    const ord = normalizeExchangeOrder({
      id: 9912,
      product_id: 27,
      product_symbol: 'BTCUSD',
      side: 'buy',
      order_type: 'limit_order',
      size: 10,
      unfilled_size: 4,
      state: 'open',
      limit_price: '64000',
      client_order_id: 'apex_partial_1',
    });
    expect(ord?.status).toBe('partially_filled');
    expect(ord?.filledSize).toBe(6);
  });

  it('enforces independent 12-step risk gate including maxDrawdownPct, minLiquidityUsd, consecutiveLosses & position sizing', () => {
    const store = new DurableTradingStore(undefined, false);
    const risk = new RiskEngine(store);

    const sizing = calculateRecommendedPositionSize({
      symbol: 'BTCUSD',
      entryPrice: 60000,
      stopLoss: 59000,
      takeProfit: 63000,
      accountEquityUsd: 10000,
      riskPct: 1,
      leverage: 2,
      contractValue: 0.001,
      maxPositionSizeUsd: 10000,
    });
    expect(sizing.valid).toBe(true);
    expect(sizing.recommendedSize).toBe(100); // $100 risk / ($1000 stop * 0.001) = 100 contracts
    expect(sizing.riskRewardRatio).toBe(3);

    const baseInput = {
      tradingMode: 'DEMO',
      clientOrderId: 'ord_test_1',
      symbol: 'BTCUSD',
      side: 'buy' as const,
      orderType: 'market_order' as const,
      requestedSize: 1,
      stopLoss: 59000,
      takeProfit: 62000,
      leverage: 2,
      exchangeRestHealthy: true,
      dataIsStale: false,
      ticker: {
        symbol: 'BTCUSD',
        lastPrice: 60000,
        markPrice: 60000,
        volume24h: 1000,
        turnover24h: 500000,
        timestamp: Date.now(),
        receivedAt: Date.now(),
      },
      orderBook: {
        symbol: 'BTCUSD',
        bestBid: 59995,
        bestBidSize: 5,
        bestAsk: 60005,
        bestAskSize: 5,
        spread: 10,
        spreadPct: 0.016,
        timestamp: Date.now(),
        receivedAt: Date.now(),
      },
      product: {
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
      portfolio: {
        tradingMode: 'DEMO' as const,
        credentialsConfigured: true,
        source: 'exchange_testnet' as const,
        totalEquity: 10000,
        availableBalance: 9000,
        usedMargin: 1000,
        unrealizedPnl: 0,
        realizedPnl: 0,
        dailyPnl: 0,
        winRate: 55,
        totalTrades: 4,
        openPositionsCount: 0,
        totalExposureUsd: 0,
        effectiveLeverage: 0,
        assetAllocations: [],
        reconciliationDiscrepancies: [],
        lastReconciledAt: new Date().toISOString(),
      },
      openPositions: [],
      existingOrders: [],
      volatilityAtrPct: 1.5,
      consecutiveLosses: 0,
    };

    const okRes = risk.evaluateOrder(baseInput);
    expect(okRes.approved).toBe(true);
    expect(okRes.decision).toBe('APPROVED');

    // Drawdown breach check
    const ddBreach = risk.evaluateOrder({
      ...baseInput,
      peakEquityUsd: 12000, // 16.6% drawdown > default 10%
    });
    expect(ddBreach.approved).toBe(false);
    expect(ddBreach.reason.toLowerCase()).toContain('drawdown');

    // Low liquidity depth check
    const liqBreach = risk.evaluateOrder({
      ...baseInput,
      orderBookDepth: {
        symbol: 'BTCUSD',
        bids: [{ price: 59995, size: 1 }],
        asks: [{ price: 60005, size: 1 }],
        bestBid: 59995,
        bestAsk: 60005,
        spreadPct: 0.016,
        bidLiquidityUsd: 100,
        askLiquidityUsd: 100,
        timestamp: Date.now(),
        receivedAt: Date.now(),
      },
    });
    expect(liqBreach.approved).toBe(false);
    expect(liqBreach.reason.toLowerCase()).toContain('liquidity');

    // Consecutive losses check
    const streakBreach = risk.evaluateOrder({
      ...baseInput,
      consecutiveLosses: 3,
    });
    expect(streakBreach.approved).toBe(false);

    // Missing balance must fail closed
    const missingBal = risk.evaluateOrder({
      ...baseInput,
      portfolio: { ...baseInput.portfolio, availableBalance: null },
    });
    expect(missingBal.approved).toBe(false);
    expect(missingBal.decision).toBe('REJECTED');

    // Kill switch must block
    risk.setKillSwitch(true, 'Test emergency stop');
    const killed = risk.evaluateOrder(baseInput);
    expect(killed.approved).toBe(false);
    expect(killed.decision).toBe('KILL_SWITCH');

    // Reset kill switch and verify spread, volatility, daily loss, stale data, and anti-martingale autonomous protections
    risk.setKillSwitch(false, 'Reset');

    const spreadBreach = risk.evaluateOrder({
      ...baseInput,
      orderBook: { ...baseInput.orderBook, spreadPct: 0.9 },
    });
    expect(spreadBreach.approved).toBe(false);

    const volBreach = risk.evaluateOrder({
      ...baseInput,
      volatilityAtrPct: 12.5,
    });
    expect(volBreach.approved).toBe(false);

    const dailyLossBreach = risk.evaluateOrder({
      ...baseInput,
      sessionDailyPnlUsd: -450, // 4.5% > 3% daily limit
    });
    expect(dailyLossBreach.approved).toBe(false);

    const staleBreach = risk.evaluateOrder({
      ...baseInput,
      dataIsStale: true,
    });
    expect(staleBreach.approved).toBe(false);

    const martingaleBlocked = risk.evaluateOrder({
      ...baseInput,
      autonomousMode: true,
      leverage: 1,
      openPositions: [
        {
          id: 'pos_BTCUSD',
          symbol: 'BTCUSD',
          side: 'long',
          size: 1,
          entryPrice: 60000,
          markPrice: 59800,
          unrealizedPnl: -0.2,
          realizedPnl: 0,
          leverage: 1,
          marginUsed: 60,
          source: 'exchange_testnet',
          updatedAt: new Date().toISOString(),
        },
      ],
    });
    expect(martingaleBlocked.approved).toBe(false);
    expect(martingaleBlocked.reason.toLowerCase()).toContain('martingale');
  });

  it('verifies firestore.rules contains default-deny, DEMO lock, and all blueprint collections', () => {
    const rules = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf-8');
    const blueprint = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'firebase-blueprint.json'), 'utf-8')
    ) as { firestore: Record<string, unknown> };

    expect(rules).toContain("allow read, write: if false;");
    expect(rules).toContain("data.tradingMode == 'DEMO'");
    expect(rules).toContain("email_verified == true");

    for (const collectionPath of Object.keys(blueprint.firestore)) {
      const colName = collectionPath.split('/')[1];
      expect(rules).toContain(`match /${colName}/`);
    }
  });
});
