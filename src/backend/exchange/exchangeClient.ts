import { DEFAULT_WATCHLIST_SYMBOLS } from '../../shared/constants/trading.ts';
import type { DeltaConnectionStatus } from '../../shared/types/trading.ts';
import {
  getAppConfig,
  isAllowedTestnetUrl,
  validateDeltaEnvironment,
  type DeltaEnvironmentValidation,
} from '../config/env.ts';
import { DeltaAccountClient, type ConnectivityCheckOptions } from './accountClient.ts';
import { DeltaMarketDataClient } from './marketDataClient.ts';
import { DeltaOrderClient } from './orderClient.ts';
import { DeltaPositionClient } from './positionClient.ts';
import { DeltaRestClient } from './restClient.ts';
import { DeltaWebSocketClient } from './wsClient.ts';

export class DeltaExchangeClient {
  public readonly rest: DeltaRestClient;
  public readonly ws: DeltaWebSocketClient;
  public readonly marketData: DeltaMarketDataClient;
  public readonly orders: DeltaOrderClient;
  public readonly positions: DeltaPositionClient;
  public readonly account: DeltaAccountClient;
  private readonly envValidation: DeltaEnvironmentValidation;

  constructor() {
    const config = getAppConfig();
    this.envValidation = validateDeltaEnvironment();
    this.rest = new DeltaRestClient({
      baseUrl: config.deltaRestBaseUrl,
      apiKey: config.deltaApiKey,
      apiSecret: config.deltaApiSecret,
      timeoutMs: 10000,
      maxRetries: 2,
      environmentError: this.envValidation.valid ? undefined : this.envValidation.reason,
    });
    this.ws = new DeltaWebSocketClient({
      wsUrl: config.deltaWsUrl,
      symbols: [...DEFAULT_WATCHLIST_SYMBOLS],
      candleTimeframes: ['1m', '5m', '15m', '1h'],
    });
    this.marketData = new DeltaMarketDataClient(this.rest);
    // Start safely in read-only mode; autonomous DEMO sessions explicitly arm testnet-only execution
    this.orders = new DeltaOrderClient(this.rest, false);
    this.positions = new DeltaPositionClient(this.rest, false);
    this.account = new DeltaAccountClient(this.rest);
  }

  public isReadOnly(): boolean {
    return !this.rest.hasCredentials();
  }

  public isOrderExecutionEnabled(): boolean {
    return this.orders.isWriteEnabled();
  }

  public setDemoExecutionEnabled(enabled: boolean): boolean {
    if (!enabled) {
      this.orders.setWriteEnabled(false);
      this.positions.setWriteEnabled(false);
      return false;
    }
    if (
      !this.envValidation.valid ||
      !isAllowedTestnetUrl(this.rest.getBaseUrl()) ||
      !this.rest.hasCredentials()
    ) {
      this.orders.setWriteEnabled(false);
      this.positions.setWriteEnabled(false);
      return false;
    }
    this.orders.setWriteEnabled(true);
    this.positions.setWriteEnabled(true);
    return true;
  }

  public getEnvironmentValidation(): DeltaEnvironmentValidation {
    return this.envValidation;
  }

  public async verifyConnectionStatus(
    options: ConnectivityCheckOptions = {}
  ): Promise<DeltaConnectionStatus> {
    return this.account.verifyReadOnlyConnectivity(this.envValidation.wsUrl, {
      ...options,
      publicWsStatus: options.publicWsStatus ?? this.ws.getStatus().status,
      orderExecutionEnabled: options.orderExecutionEnabled ?? this.isOrderExecutionEnabled(),
    });
  }
}
