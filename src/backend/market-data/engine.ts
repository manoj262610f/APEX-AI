import { EventEmitter } from 'events';
import { DEFAULT_RISK_LIMITS, TIMEFRAME_SECONDS, type Timeframe } from '../../shared/constants/trading.ts';
import type {
  DataQualityReport,
  MicrostructureAnalysis,
  NormalizedCandle,
  NormalizedOrderBookDepth,
  NormalizedOrderBookL1,
  NormalizedTicker,
  NormalizedTrade,
  ProductSpec,
} from '../../shared/types/trading.ts';
import type { DurableTradingStore } from '../database/store.ts';
import { filterConfirmedCandles } from '../indicators/calculations.ts';
import { defaultIndicatorCache } from '../indicators/cachedIndicators.ts';
import { defaultLatencyProfiler } from '../monitoring/latencyProfiler.ts';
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
  private readonly prevDepthLiquidityUsd = new Map<string, number>();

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
    const start = performance.now();
    this.store.upsertTicker(ticker);
    this.monitor.markMarketDataUpdate();
    defaultLatencyProfiler.record('ws_event_ms', Math.max(0, ticker.receivedAt - ticker.timestamp));
    defaultLatencyProfiler.record('data_normalization_ms', performance.now() - start);
    this.emit('ticker', ticker);
  }

  public ingestOrderBook(book: NormalizedOrderBookL1): void {
    const start = performance.now();
    this.store.upsertOrderBook(book);
    this.monitor.markMarketDataUpdate();
    defaultLatencyProfiler.record('data_normalization_ms', performance.now() - start);
    this.emit('orderbook', book);
  }

  public ingestOrderBookDepth(depth: NormalizedOrderBookDepth): void {
    const start = performance.now();
    const sym = depth.symbol.toUpperCase();
    const prevDepth = this.store.getState().orderBookDepths[sym];
    if (prevDepth) {
      const prevTot = prevDepth.bidLiquidityUsd + prevDepth.askLiquidityUsd;
      if (prevTot > 0) this.prevDepthLiquidityUsd.set(sym, prevTot);
    }

    const product = this.getProduct(sym);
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
    defaultLatencyProfiler.record('data_normalization_ms', performance.now() - start);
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
    const start = performance.now();
    const result = this.store.upsertCandles(candle.symbol, candle.timeframe, [candle], {
      allowOverwriteNewerLive: true,
    });
    this.monitor.markMarketDataUpdate();
    if (result.inserted > 0 || result.revised > 0) {
      defaultIndicatorCache.invalidate(candle.symbol, candle.timeframe);
      this.emit('candle', candle);
    }
    defaultLatencyProfiler.record('data_normalization_ms', performance.now() - start);
    return result;
  }

  public ingestHistoricalCandles(
    symbol: string,
    timeframe: Timeframe,
    candles: NormalizedCandle[]
  ): { inserted: number; revised: number; duplicatesRejected: number } {
    const res = this.store.upsertCandles(symbol, timeframe, candles, {
      allowOverwriteNewerLive: false,
    });
    if (res.inserted > 0 || res.revised > 0) {
      defaultIndicatorCache.invalidate(symbol, timeframe);
    }
    return res;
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

  public getMicrostructureAnalysis(
    symbolInput: string,
    maxSpreadPct: number = DEFAULT_RISK_LIMITS.maxSpreadPct
  ): MicrostructureAnalysis {
    const symbol = symbolInput.toUpperCase();
    const orderBook = this.getOrderBook(symbol);
    const depth = this.getOrderBookDepth(symbol);
    const product = this.getProduct(symbol);
    const trades = this.getRecentTrades(symbol, 40);

    const spreadPct = orderBook?.spreadPct ?? depth?.spreadPct ?? null;
    const liquidityUsd = depth
      ? Number((depth.bidLiquidityUsd + depth.askLiquidityUsd).toFixed(2))
      : null;

    let top3LiquidityUsd: number | null = null;
    let top3ConcentrationRatio: number | null = null;
    let estimatedSlippage1kBps: number | null = null;

    if (depth && (depth.bids.length > 0 || depth.asks.length > 0)) {
      const cv = product?.contractValue && product.contractValue > 0 ? product.contractValue : 1;
      const top3Bids = depth.bids.slice(0, 3).reduce((acc, l) => acc + l.price * l.size * cv, 0);
      const top3Asks = depth.asks.slice(0, 3).reduce((acc, l) => acc + l.price * l.size * cv, 0);
      top3LiquidityUsd = Number((top3Bids + top3Asks).toFixed(2));
      if (liquidityUsd && liquidityUsd > 0) {
        top3ConcentrationRatio = Number(Math.min(1, top3LiquidityUsd / liquidityUsd).toFixed(4));
      }

      // Walk the ask book to estimate market impact bps for a $1,000 USD order
      if (depth.bestAsk > 0 && depth.asks.length > 0) {
        let remainingUsd = 1000;
        let weightedCost = 0;
        let filledUsd = 0;
        for (const lvl of depth.asks) {
          const lvlUsd = Math.max(0, lvl.price * lvl.size * cv);
          const takeUsd = Math.min(remainingUsd, lvlUsd);
          weightedCost += takeUsd * lvl.price;
          filledUsd += takeUsd;
          remainingUsd -= takeUsd;
          if (remainingUsd <= 0) break;
        }
        if (filledUsd > 0) {
          const avgExec = weightedCost / filledUsd;
          estimatedSlippage1kBps = Number(
            Math.max(0, ((avgExec - depth.bestAsk) / depth.bestAsk) * 10000).toFixed(2)
          );
        }
      }
    }

    const prevTotal = this.prevDepthLiquidityUsd.get(symbol);
    let liquidityChangePct: number | null = null;
    let suddenLiquidityWithdrawal = false;
    if (prevTotal && prevTotal > 0 && liquidityUsd !== null) {
      liquidityChangePct = Number((((liquidityUsd - prevTotal) / prevTotal) * 100).toFixed(2));
      if (liquidityChangePct <= -45) {
        suddenLiquidityWithdrawal = true;
      }
    }

    let tradeAggressionImbalance: number | null = null;
    if (trades.length > 0) {
      let buyVol = 0;
      let sellVol = 0;
      for (const t of trades) {
        if (t.side === 'buy') buyVol += t.size;
        else if (t.side === 'sell') sellVol += t.size;
      }
      const tot = buyVol + sellVol;
      if (tot > 0) {
        tradeAggressionImbalance = Number(((buyVol - sellVol) / tot).toFixed(4));
      }
    }

    return {
      spreadPct,
      liquidityUsd,
      top3LiquidityUsd,
      top3ConcentrationRatio,
      liquidityChangePct,
      suddenLiquidityWithdrawal,
      estimatedSlippage1kBps,
      tradeAggressionImbalance,
      abnormalSpread: spreadPct !== null && spreadPct > maxSpreadPct,
    };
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
