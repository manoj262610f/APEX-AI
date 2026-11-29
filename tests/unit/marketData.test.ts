import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { DurableTradingStore } from '../../src/backend/database/store.ts';
import {
  normalizeCandle,
  normalizeOrderBookDepth,
  normalizeOrderBookL1,
  normalizeTicker,
  normalizeTrade,
} from '../../src/backend/exchange/normalizer.ts';
import { HistoricalBackfillService } from '../../src/backend/market-data/backfill.ts';
import {
  detectMissingCandleIntervals,
  MarketDataEngine,
} from '../../src/backend/market-data/engine.ts';
import { SystemMonitor } from '../../src/backend/monitoring/logger.ts';
import type { DeltaMarketDataClient } from '../../src/backend/exchange/marketDataClient.ts';

describe('Market Data Normalization, Backfill, Gap Detection & Recovery', () => {
  it('validates and normalizes candles, tickers, L1/L2 orderbooks, and trades across REST & Delta WS formats', () => {
    const valid = normalizeCandle(
      { time: 1700000000, open: 50000, high: 50200, low: 49900, close: 50100, volume: 42.5 },
      'btcusd',
      '15m',
      'ws_live'
    );
    expect(valid).not.toBeNull();
    expect(valid?.symbol).toBe('BTCUSD');

    // Verified live Delta WS candlestick payload format (`cst`, `o`, `h`, `l`, `c`, `v`)
    const wsCandle = normalizeCandle(
      { c: 59562.5, cst: 1795858740000000, h: 59562.5, l: 59539, o: 59539, v: 287 },
      'BTCUSD',
      '1m',
      'ws_live'
    );
    expect(wsCandle?.timestamp).toBe(1795858740);
    expect(wsCandle?.close).toBe(59562.5);
    expect(wsCandle?.volume).toBe(287);

    const invalid = normalizeCandle(
      { time: 1700000000, open: -5, high: 10, low: 1, close: 5, volume: 1 },
      'BTCUSD',
      '15m',
      'ws_live'
    );
    expect(invalid).toBeNull();

    // Verified Delta WS ticker item format
    const wsTicker = normalizeTicker({
      i: 84,
      m: '59556.69',
      m24hc: '-3.6353',
      ohlc: [61784, 61831.5, 58755, 59556.5],
      oi: ['2155376', '0'],
      s: 'BTCUSD',
      to: [339166703.29],
      v: 1200,
    });
    expect(wsTicker?.symbol).toBe('BTCUSD');
    expect(wsTicker?.markPrice).toBe(59556.69);
    expect(wsTicker?.lastPrice).toBe(59556.5);

    const bookWs = normalizeOrderBookL1({
      sy: 'ETHUSD',
      bp: '1649.95',
      bs: '1584',
      ap: '1650.00',
      as: '2553',
      ts: 1795858740000000,
    });
    expect(bookWs?.symbol).toBe('ETHUSD');
    expect(bookWs?.bestBid).toBe(1649.95);

    // REST /v2/l2orderbook/:symbol depth
    const depthRest = normalizeOrderBookDepth(
      {
        buy: [{ price: '59500', size: 100 }],
        sell: [{ price: '59510', size: 80 }],
        timestamp: 1795858740000000,
      },
      'BTCUSD',
      0.001
    );
    expect(depthRest?.l1.spread).toBe(10);
    expect(depthRest?.depth.bidLiquidityUsd).toBeGreaterThan(0);

    const tr = normalizeTrade({ p: '59562.5', r: 't', s: 9, sy: 'BTCUSD', t: 1795858740000000 });
    expect(tr?.price).toBe(59562.5);
    expect(tr?.side).toBe('buy');
  });

  it('prevents duplicate candles, logs revisions, and protects newer live candles from REST backfill overwrite', () => {
    const store = new DurableTradingStore(undefined, false);
    const monitor = new SystemMonitor(store);
    const engine = new MarketDataEngine(store, monitor);

    const liveCandle = normalizeCandle(
      { time: 1700000900, open: 60000, high: 60500, low: 59900, close: 60400, volume: 25 },
      'BTCUSD',
      '15m',
      'ws_live'
    )!;
    const revisedLiveCandle = normalizeCandle(
      { time: 1700000900, open: 60000, high: 60550, low: 59900, close: 60450, volume: 28 },
      'BTCUSD',
      '15m',
      'ws_live'
    )!;
    const restDuplicate = normalizeCandle(
      { time: 1700000900, open: 60000, high: 60200, low: 59950, close: 60100, volume: 10 },
      'BTCUSD',
      '15m',
      'rest_backfill'
    )!;

    const r1 = engine.ingestLiveCandle(liveCandle);
    expect(r1.inserted).toBe(1);

    const r2 = engine.ingestLiveCandle(liveCandle);
    expect(r2.duplicatesRejected).toBe(1);

    const rRev = engine.ingestLiveCandle(revisedLiveCandle);
    expect(rRev.revised).toBe(1);
    expect(store.getState().candleRevisionsLog).toHaveLength(1);

    const r3 = engine.ingestHistoricalCandles('BTCUSD', '15m', [restDuplicate]);
    expect(r3.duplicatesRejected).toBe(1);
    const persisted = engine.getCandles('BTCUSD', '15m', 10);
    expect(persisted[0].close).toBe(60450); // Revised live candle preserved
  });

  it('detects missing candle intervals accurately', () => {
    const c1 = normalizeCandle(
      { time: 1700000100, open: 100, high: 101, low: 99, close: 100, volume: 1 },
      'ETHUSD',
      '15m',
      'rest_backfill'
    )!;
    const c3 = normalizeCandle(
      { time: 1700001900, open: 100, high: 102, low: 99, close: 101, volume: 2 },
      'ETHUSD',
      '15m',
      'rest_backfill'
    )!;
    const missing = detectMissingCandleIntervals([c1, c3], '15m');
    expect(missing).toEqual([1700001000]);
  });

  it('retries transient backfill failures and persists state across disk restart recovery', async () => {
    const tmpFile = path.join(os.tmpdir(), `apex_test_${Date.now()}.json`);
    const store1 = new DurableTradingStore(tmpFile, true);
    const monitor = new SystemMonitor(store1);
    const engine = new MarketDataEngine(store1, monitor);

    let calls = 0;
    const mockClient = {
      fetchHistoricalCandles: async () => {
        calls += 1;
        if (calls === 1) {
          throw new Error('Transient timeout');
        }
        return [
          normalizeCandle(
            { time: 1700000100, open: 2000, high: 2010, low: 1990, close: 2005, volume: 50 },
            'ETHUSD',
            '15m',
            'rest_backfill'
          )!,
        ];
      },
    } as unknown as DeltaMarketDataClient;

    const backfill = new HistoricalBackfillService({
      marketDataClient: mockClient,
      marketDataEngine: engine,
      store: store1,
      monitor,
    });

    const result = await backfill.backfillSeries('ETHUSD', '15m', 100);
    expect(result.inserted).toBe(1);
    expect(result.incomplete).toBe(false);
    expect(store1.saveSync()).toBe(true);

    // Simulate restart recovery from disk
    const store2 = new DurableTradingStore(tmpFile, true);
    expect(store2.getCandles('ETHUSD', '15m', 10)).toHaveLength(1);
    fs.unlinkSync(tmpFile);
  });
});
