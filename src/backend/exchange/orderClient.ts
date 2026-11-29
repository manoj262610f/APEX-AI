import type { DemoOrderRecord } from '../../shared/types/trading.ts';
import { ExchangeApiError } from './errorHandler.ts';
import { normalizeExchangeOrder } from './normalizer.ts';
import type { DeltaRestClient } from './restClient.ts';

export interface PlaceDeltaOrderInput {
  productId: number;
  symbol: string;
  side: 'buy' | 'sell';
  orderType: 'market_order' | 'limit_order';
  size: number;
  limitPrice?: number;
  clientOrderId: string;
  reduceOnly?: boolean;
}

export class DeltaOrderClient {
  private readonly rest: DeltaRestClient;
  private writeEnabled: boolean;

  constructor(rest: DeltaRestClient, writeEnabled = false) {
    this.rest = rest;
    this.writeEnabled = writeEnabled;
  }

  public isWriteEnabled(): boolean {
    return this.writeEnabled;
  }

  public setWriteEnabled(enabled: boolean): void {
    this.writeEnabled = enabled;
  }

  public async fetchOpenOrders(productId?: number): Promise<DemoOrderRecord[]> {
    const raw = await this.rest.request<Array<Record<string, unknown>>>('GET', '/v2/orders', {
      authenticated: true,
      query: productId ? { product_id: productId } : undefined,
    });
    if (!Array.isArray(raw)) return [];
    return raw
      .map((item) => normalizeExchangeOrder(item))
      .filter((o): o is DemoOrderRecord => o !== null);
  }

  public async fetchOrderHistory(pageSize = 50): Promise<DemoOrderRecord[]> {
    const raw = await this.rest.request<Array<Record<string, unknown>>>('GET', '/v2/orders/history', {
      authenticated: true,
      query: { page_size: pageSize },
    });
    if (!Array.isArray(raw)) return [];
    return raw
      .map((item) => normalizeExchangeOrder(item))
      .filter((o): o is DemoOrderRecord => o !== null);
  }

  public async fetchOrderById(orderId: string): Promise<DemoOrderRecord | null> {
    const raw = await this.rest.request<Record<string, unknown>>(
      'GET',
      `/v2/orders/${encodeURIComponent(orderId)}`,
      { authenticated: true }
    );
    return raw ? normalizeExchangeOrder(raw) : null;
  }

  public async fetchFills(pageSize = 50): Promise<Array<Record<string, unknown>>> {
    const raw = await this.rest.request<Array<Record<string, unknown>>>('GET', '/v2/fills', {
      authenticated: true,
      query: { page_size: pageSize },
    });
    return Array.isArray(raw) ? raw : [];
  }

  public async placeDemoOrder(input: PlaceDeltaOrderInput): Promise<DemoOrderRecord> {
    if (!this.writeEnabled) {
      throw new ExchangeApiError(
        'Order placement is disabled: Delta Exchange India DEMO account is connected in read-only mode.',
        'EXCHANGE_REJECTED',
        { statusCode: 403, retryable: false }
      );
    }

    const body: Record<string, unknown> = {
      product_id: input.productId,
      size: input.size,
      side: input.side,
      order_type: input.orderType,
      client_order_id: input.clientOrderId,
    };
    if (input.reduceOnly) {
      body.reduce_only = true;
    }
    if (input.orderType === 'limit_order' && input.limitPrice !== undefined) {
      body.limit_price = String(input.limitPrice);
    }

    const raw = await this.rest.request<Record<string, unknown>>('POST', '/v2/orders', {
      authenticated: true,
      retryable: false,
      body,
    });

    const normalized = normalizeExchangeOrder({
      ...raw,
      symbol: input.symbol,
      client_order_id: raw.client_order_id ?? input.clientOrderId,
    });
    if (!normalized) {
      throw new Error('Exchange returned an unparseable order confirmation payload.');
    }
    return normalized;
  }

  public async cancelOrder(orderId: number | string, productId: number): Promise<DemoOrderRecord | null> {
    if (!this.writeEnabled) {
      throw new ExchangeApiError(
        'Order cancellation is disabled: Delta Exchange India DEMO account is connected in read-only mode.',
        'EXCHANGE_REJECTED',
        { statusCode: 403, retryable: false }
      );
    }

    const raw = await this.rest.request<Record<string, unknown>>('DELETE', '/v2/orders', {
      authenticated: true,
      retryable: false,
      body: {
        id: Number(orderId),
        product_id: productId,
      },
    });
    return raw ? normalizeExchangeOrder(raw) : null;
  }
}
