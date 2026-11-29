import type { Timeframe } from '../../shared/constants/trading.ts';
import type {
  NormalizedCandle,
  NormalizedOrderBookDepth,
  NormalizedOrderBookL1,
  NormalizedTicker,
  NormalizedTrade,
  ProductSpec,
} from '../../shared/types/trading.ts';
import {
  normalizeCandle,
  normalizeOrderBookDepth,
  normalizeProduct,
  normalizeTicker,
  normalizeTrade,
} from './normalizer.ts';
import type { DeltaRestClient } from './restClient.ts';

export class DeltaMarketDataClient {
  private readonly rest: DeltaRestClient;

  constructor(rest: DeltaRestClient) {
    this.rest = rest;
  }

  public async fetchProducts(): Promise<ProductSpec[]> {
    const rawList = await this.rest.request<Array<Record<string, unknown>>>('GET', '/v2/products');
    if (!Array.isArray(rawList)) return [];
    const specs: ProductSpec[] = [];
    for (const item of rawList) {
      const normalized = normalizeProduct(item);
      if (normalized) specs.push(normalized);
    }
    return specs;
  }

  public async fetchTickers(): Promise<NormalizedTicker[]> {
    const rawList = await this.rest.request<Array<Record<string, unknown>>>('GET', '/v2/tickers');
    if (!Array.isArray(rawList)) return [];
    const tickers: NormalizedTicker[] = [];
    for (const item of rawList) {
      const normalized = normalizeTicker(item);
      if (normalized) tickers.push(normalized);
    }
    return tickers;
  }

  public async fetchTickerBySymbol(symbol: string): Promise<NormalizedTicker | null> {
    const raw = await this.rest.request<Record<string, unknown>>(
      'GET',
      `/v2/tickers/${encodeURIComponent(symbol.toUpperCase())}`
    );
    return raw ? normalizeTicker(raw) : null;
  }

  public async fetchOrderBookDepth(
    symbol: string,
    contractValue = 1
  ): Promise<{ depth: NormalizedOrderBookDepth; l1: NormalizedOrderBookL1 } | null> {
    const upper = symbol.toUpperCase();
    const raw = await this.rest.request<Record<string, unknown>>(
      'GET',
      `/v2/l2orderbook/${encodeURIComponent(upper)}`
    );
    if (!raw) return null;
    return normalizeOrderBookDepth(raw, upper, contractValue);
  }

  public async fetchOrderBookL1(
    _productId: number,
    symbol: string
  ): Promise<NormalizedOrderBookL1 | null> {
    const parsed = await this.fetchOrderBookDepth(symbol);
    return parsed ? parsed.l1 : null;
  }

  public async fetchRecentTrades(symbol: string): Promise<NormalizedTrade[]> {
    const upper = symbol.toUpperCase();
    const rawList = await this.rest.request<Array<Record<string, unknown>>>(
      'GET',
      `/v2/trades/${encodeURIComponent(upper)}`
    );
    if (!Array.isArray(rawList)) return [];
    const trades: NormalizedTrade[] = [];
    for (const item of rawList) {
      const t = normalizeTrade(item, upper);
      if (t) trades.push(t);
    }
    return trades.sort((a, b) => b.timestamp - a.timestamp).slice(0, 50);
  }

  public async fetchHistoricalCandles(params: {
    symbol: string;
    timeframe: Timeframe;
    startSeconds: number;
    endSeconds: number;
  }): Promise<NormalizedCandle[]> {
    const rawList = await this.rest.request<Array<Record<string, unknown>>>(
      'GET',
      '/v2/history/candles',
      {
        query: {
          symbol: params.symbol.toUpperCase(),
          resolution: params.timeframe,
          start: params.startSeconds,
          end: params.endSeconds,
        },
      }
    );

    if (!Array.isArray(rawList)) return [];
    const candles: NormalizedCandle[] = [];
    for (const item of rawList) {
      const normalized = normalizeCandle(item, params.symbol, params.timeframe, 'rest_backfill');
      if (normalized) candles.push(normalized);
    }
    return candles.sort((a, b) => a.timestamp - b.timestamp);
  }
}
