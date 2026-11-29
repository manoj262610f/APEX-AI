import { EventEmitter } from 'events';
import { DEFAULT_RISK_LIMITS, TIMEFRAME_SECONDS, type Timeframe } from '../../shared/constants/trading.ts';
import type {
  DataQualityReport,
  NormalizedCandle,
  NormalizedOrderBookDepth,
  NormalizedOrderBookL1,
  NormalizedTicker,
  NormalizedTrade,
  ProductSpec,
} from '../../shared/types/trading.ts';
import type { DurableTradingStore } from '../database/store.ts';
import { filterConfirmedCandles } from '../indicators/calculations.ts';
import type { SystemMonitor } from '../monitoring/logger.ts';

export function detectMissingCandleIntervals(
  candles: NormalizedCandle[],
  timeframe: Timeframe
): number[] {
  if (candles.length < 2) return [];
  const step = TIMEFRAME_SECONDS[timeframe];
  const sorted = [...candles].sort((a, b) => a.timestamp - b.timestamp);
  const missing: number[] = [];

  for (let i = 1; i < sorted.length; i++) {
    const diff = sorted[i].timestamp - sorted[i - 1].timestamp;
    if (diff > step) {
      const stepsMissing = Math.floor(diff / step) - 1;
      // Cap per-gap reporting to prevent unbounded loops on huge gaps
      const maxToReport = Math.min(stepsMissing, 200);
      for (let k = 1; k <= maxToReport; k++) {
        missing.push(sorted[i - 1].timestamp + k * step);
      }
    }
  }
  return missing;
}

export class MarketDataEngine extends EventEmitter {
  private readonly store: DurableTradingStore;
  private readonly monitor: SystemMonitor;

  constructor(store: DurableTradingStore, monitor: SystemMonitor) {
    super();
    this.store = store;
    this.monitor = monitor;
  }

  public ingestProducts(products: ProductSpec[]): void {
    if (products.length === 0) return;
    this.store.upsertProducts(products);
    this.emit('products', products);
  }

  public ingestTicker(ticker: NormalizedTicker): void {
    this.store.upsertTicker(ticker);
    this.monitor.markMarketDataUpdate();
    this.emit('ticker', ticker);
  }

  public ingestOrderBook(book: NormalizedOrderBookL1): void {
    this.store.upsertOrderBook(book);
    this.monitor.markMarketDataUpdate();
    this.emit('orderbook', book);
  }

  public ingestOrderBookDepth(depth: NormalizedOrderBookDepth): void {
    const product = this.getProduct(depth.symbol);
    let normalized = depth;
    if (product && product.contractValue > 0 && depth.bids.length > 0 && depth.asks.length > 0) {
      const cv = product.contractValue;
      const bidLiquidityUsd = Number(
        depth.bids.reduce((acc, lvl) => acc + lvl.price * lvl.size * cv, 0).toFixed(2)
      );
      const askLiquidityUsd = Number(
        depth.asks.reduce((acc, lvl) => acc + lvl.price * lvl.size * cv, 0).toFixed(2)
      );
      normalized = {
        ...depth,
        bidLiquidityUsd,
        askLiquidityUsd,
      };
    }
    this.store.upsertOrderBookDepth(normalized);
    this.monitor.markMarketDataUpdate();
    this.emit('depth', normalized);
  }

  public ingestTrades(symbol: string, trades: NormalizedTrade[]): void {
    if (trades.length === 0) return;
    this.store.upsertTrades(symbol, trades);
    this.monitor.markMarketDataUpdate();
    this.emit('trade', trades[0]);
  }

  public ingestLiveCandle(candle: NormalizedCandle): {
    inserted: number;
    revised: number;
    duplicatesRejected: number;
  } {
    const result = this.store.upsertCandles(candle.symbol, candle.timeframe, [candle], {
      allowOverwriteNewerLive: true,
    });
    this.monitor.markMarketDataUpdate();
    if (result.inserted > 0 || result.revised > 0) {
      this.emit('candle', candle);
    }
    return result;
  }

  public ingestHistoricalCandles(
    symbol: string,
    timeframe: Timeframe,
    candles: NormalizedCandle[]
  ): { inserted: number; revised: number; duplicatesRejected: number } {
    return this.store.upsertCandles(symbol, timeframe, candles, {
      allowOverwriteNewerLive: false,
    });
  }

  public getCandles(symbol: string, timeframe: Timeframe, limit = 500): NormalizedCandle[] {
    return this.store.getCandles(symbol.toUpperCase(), timeframe, limit);
  }

  public getConfirmedCandles(
    symbol: string,
    timeframe: Timeframe,
    limit = 500,
    nowSec: number = Math.floor(Date.now() / 1000)
  ): NormalizedCandle[] {
    const all = this.store.getCandles(symbol.toUpperCase(), timeframe, limit + 5);
    const confirmed = filterConfirmedCandles(all, timeframe, nowSec);
    return confirmed.slice(-limit);
  }

  public getTicker(symbol: string): NormalizedTicker | null {
    return this.store.getState().tickers[symbol.toUpperCase()] || null;
  }

  public getAllTickers(): NormalizedTicker[] {
    return Object.values(this.store.getState().tickers);
  }

  public getOrderBook(symbol: string): NormalizedOrderBookL1 | null {
    return this.store.getState().orderBooks[symbol.toUpperCase()] || null;
  }

  public getOrderBookDepth(symbol: string): NormalizedOrderBookDepth | null {
    return this.store.getState().orderBookDepths[symbol.toUpperCase()] || null;
  }

  public getRecentTrades(symbol: string, limit = 50): NormalizedTrade[] {
    return (this.store.getState().recentTrades[symbol.toUpperCase()] || []).slice(0, limit);
  }

  public getProduct(symbol: string): ProductSpec | null {
    return this.store.getState().products[symbol.toUpperCase()] || null;
  }

  public getAvailableSymbols(): string[] {
    const state = this.store.getState();
    const perpProducts = Object.values(state.products)
      .filter((p) => p.contractType === 'perpetual_futures' && p.state === 'live')
      .map((p) => p.symbol);
    const tickerSymbols = Object.keys(state.tickers);
    return Array.from(new Set([...perpProducts, ...tickerSymbols]));
  }

  public isSymbolDataStale(
    symbol: string,
    maxStalenessMs: number = DEFAULT_RISK_LIMITS.maxDataStalenessMs
  ): boolean {
    const ticker = this.getTicker(symbol);
    if (!ticker) return true;
    const latestRx = Math.max(ticker.receivedAt, this.getOrderBook(symbol)?.receivedAt ?? 0);
    return Date.now() - latestRx > maxStalenessMs;
  }

  public getDataQualityReport(symbol: string, timeframe: Timeframe): DataQualityReport {
    const upper = symbol.toUpperCase();
    const key = this.store.getCandleSeriesKey(upper, timeframe);
    const candles = this.getCandles(upper, timeframe, 1000);
    const missingIntervals = detectMissingCandleIntervals(candles, timeframe);
    const ticker = this.getTicker(upper);
    const backfill = this.store.getState().backfillStatus[key];
    const lastCandleTimestamp =
      candles.length > 0 ? candles[candles.length - 1].timestamp : null;
    const lastUpdatedAt = ticker?.receivedAt ?? null;
    const isStale = this.isSymbolDataStale(upper);

    return {
      symbol: upper,
      timeframe,
      candleCount: candles.length,
      missingIntervals,
      duplicateRejections: this.store.getState().duplicateCandleRejections[key] || 0,
      revisionCount: this.store.getState().candleRevisionCounts[key] || 0,
      lastCandleTimestamp,
      lastUpdatedAt,
      isStale,
      incompleteBackfill: Boolean(backfill?.incomplete || missingIntervals.length > 0),
      backfillError: backfill?.error,
    };
  }
}
