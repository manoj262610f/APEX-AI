import type { DemoPositionRecord } from '../../shared/types/trading.ts';
import { ExchangeApiError } from './errorHandler.ts';
import { normalizeExchangePosition } from './normalizer.ts';
import type { DeltaRestClient } from './restClient.ts';

export class DeltaPositionClient {
  private readonly rest: DeltaRestClient;
  private writeEnabled: boolean;

  constructor(rest: DeltaRestClient, writeEnabled = false) {
    this.rest = rest;
    this.writeEnabled = writeEnabled;
  }

  public setWriteEnabled(enabled: boolean): void {
    this.writeEnabled = enabled;
  }

  public async fetchMarginedPositions(): Promise<DemoPositionRecord[]> {
    const raw = await this.rest.request<Array<Record<string, unknown>>>(
      'GET',
      '/v2/positions/margined',
      { authenticated: true }
    );
    if (!Array.isArray(raw)) return [];
    return raw
      .map((item) => normalizeExchangePosition(item))
      .filter((p): p is DemoPositionRecord => p !== null);
  }

  public async changeLeverage(productId: number, leverage: number): Promise<void> {
    if (!this.writeEnabled) {
      throw new ExchangeApiError(
        'Leverage modification is disabled: Delta Exchange India DEMO account is connected in read-only mode.',
        'EXCHANGE_REJECTED',
        { statusCode: 403, retryable: false }
      );
    }

    await this.rest.request('POST', '/v2/positions/change_leverage', {
      authenticated: true,
      retryable: false,
      body: {
        product_id: productId,
        leverage: String(leverage),
      },
    });
  }
}
