import { describe, expect, it } from 'vitest';
import { runBacktestSimulation } from '../../src/backend/backtesting/engine.ts';
import { DurableTradingStore } from '../../src/backend/database/store.ts';
import { StrategyEngine } from '../../src/backend/strategies/engine.ts';
import type { NormalizedCandle } from '../../src/shared/types/trading.ts';

function generateOscillatingCandles(count: number): NormalizedCandle[] {
  const out: NormalizedCandle[] = [];
  let price = 50000;
  const baseTs = 1_700_000_000;
  for (let i = 0; i < count; i++) {
    const wave = Math.sin(i / 8) * 650 + Math.cos(i / 17) * 400;
    const open = price;
    const close = Math.max(1000, 50000 + wave);
    const high = Math.max(open, close) + 180;
    const low = Math.min(open, close) - 180;
    out.push({
      id: `BTCUSD_15m_${baseTs + i * 900}`,
      symbol: 'BTCUSD',
      timeframe: '15m',
      timestamp: baseTs + i * 900,
      open,
      high,
      low,
      close,
      volume: 150 + (i % 7) * 40,
      source: 'rest_backfill',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    price = close;
  }
  return out;
}

describe('Strategy Engine & Backtesting Engine', () => {
  it('registers all 9 strategies and generates deterministic signals with fresh data, or forces HOLD when stale', () => {
    const store = new DurableTradingStore(undefined, false);
    expect(store.getState().strategies).toHaveLength(9);

    const candles = generateOscillatingCandles(260);
    store.upsertCandles('BTCUSD', '15m', candles);
    store.upsertCandles('BTCUSD', '1h', candles);
    store.upsertCandles('BTCUSD', '4h', candles);

    const engine = new StrategyEngine(store);

    // Without fresh ticker, strategy engine must force HOLD
    const staleSignals = engine.evaluateAllEnabledForSymbol('BTCUSD');
    expect(staleSignals.length).toBeGreaterThan(0);
    expect(staleSignals.every((s) => s.direction === 'HOLD')).toBe(true);

    // With fresh ticker, full deterministic evaluation runs
    store.upsertTicker({
      symbol: 'BTCUSD',
      lastPrice: 50000,
      markPrice: 50000,
      volume24h: 1000,
      timestamp: Date.now(),
      receivedAt: Date.now(),
    });
    const freshSignals = engine.evaluateAllEnabledForSymbol('BTCUSD');
    expect(freshSignals.length).toBeGreaterThan(0);
    for (const s of freshSignals) {
      expect(['BUY', 'SELL', 'HOLD']).toContain(s.direction);
      expect(typeof s.signalStrength).toBe('number');
      expect(s.isConfirmedClose).toBe(true);
      expect(s.stopLoss).toBeGreaterThan(0);
      expect(s.takeProfit).toBeGreaterThan(0);
      expect(s.evidence.length).toBeGreaterThan(0);
    }
  });

  it('runs realistic backtest with fees, slippage, funding, opposite-signal exit option, and train/validation/OOS splits', () => {
    const store = new DurableTradingStore(undefined, false);
    const strategy = store.getState().strategies.find((s) => s.id === 'rsi_mean_reversion')!;
    const candles = generateOscillatingCandles(360);

    const run = runBacktestSimulation({
      strategy,
      symbol: 'BTCUSD',
      timeframe: '15m',
      candles,
      initialCapital: 10000,
      feeRateBps: 5,
      slippageBps: 3,
      fundingRatePer8hBps: 1,
      exitOnOppositeSignal: true,
    });

    expect(run.equityCurve.length).toBe(candles.length);
    expect(run.walkForwardWindows.length).toBe(4);
    expect(run.trades.length).toBeGreaterThan(0);

    for (const t of run.trades) {
      expect(t.feesPaid).toBeGreaterThan(0);
      expect(t.slippagePaid).toBeGreaterThan(0);
      expect(t.entryTime).toBeLessThanOrEqual(t.exitTime);
    }
  });
});
