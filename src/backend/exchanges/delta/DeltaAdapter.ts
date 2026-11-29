import type { Timeframe } from '../../../shared/constants/trading.ts';
import type {
  DeltaAccountIdentity,
  DeltaConnectionStatus,
  DemoOrderRecord,
  DemoPositionRecord,
  ExchangeCapabilities,
  ExchangePermissionReport,
  NormalizedCandle,
  NormalizedOrderBookDepth,
  NormalizedOrderBookL1,
  NormalizedTicker,
  ProductSpec,
  ValidatedExchangeInstrument,
} from '../../../shared/types/trading.ts';
import type { ConnectivityCheckOptions, WalletBalanceEntry } from '../../exchange/accountClient.ts';
import { DeltaExchangeClient, type DeltaExchangeClientOptions } from '../../exchange/exchangeClient.ts';
import type { PlaceDeltaOrderInput } from '../../exchange/orderClient.ts';
import { VERIFIED_EXCHANGE_REGISTRY } from '../capabilities.ts';
import type { ExchangeAccountVerificationSummary, ExchangeAdapter } from '../ExchangeAdapter.ts';

export class DeltaExchangeAdapter implements ExchangeAdapter {
  public readonly id = 'delta_india_testnet';
  public readonly displayName = VERIFIED_EXCHANGE_REGISTRY.delta_india_testnet.name;
  public readonly environment = 'DELTA_INDIA_TESTNET';
  public readonly tradingMode = 'DEMO' as const;
  public readonly capabilities: ExchangeCapabilities =
    VERIFIED_EXCHANGE_REGISTRY.delta_india_testnet.capabilities;

  public readonly client: DeltaExchangeClient;

  constructor(options: DeltaExchangeClientOptions | DeltaExchangeClient = {}) {
    if (options instanceof DeltaExchangeClient) {
      this.client = options;
    } else {
      this.client = new DeltaExchangeClient(options);
    }
  }

  public isReadOnly(): boolean {
    return this.client.isReadOnly();
  }

  public isOrderExecutionEnabled(): boolean {
    return this.client.isOrderExecutionEnabled();
  }

  public setDemoExecutionEnabled(enabled: boolean): boolean {
    return this.client.setDemoExecutionEnabled(enabled);
  }

  public async verifyConnection(options: ConnectivityCheckOptions = {}): Promise<DeltaConnectionStatus> {
    return this.client.verifyConnectionStatus(options);
  }

  public async fetchAccountIdentity(): Promise<DeltaAccountIdentity> {
    return this.client.account.fetchAccountProfile();
  }

  public async fetchBalances(): Promise<WalletBalanceEntry[]> {
    return this.client.account.fetchWalletBalances();
  }

  public async verifyAccountAndBalances(
    options: ConnectivityCheckOptions = {}
  ): Promise<ExchangeAccountVerificationSummary> {
    const connection = await this.verifyConnection({ ...options, force: true });
    let balances: WalletBalanceEntry[] = [];
    let canTradeDemo = false;

    if (connection.privateAccountApiConnected) {
      balances = await this.fetchBalances().catch(() => []);
      canTradeDemo = connection.environmentValid && connection.accountVerified;
    }

    const permissions: ExchangePermissionReport = {
      canReadAccount: connection.privateAccountApiConnected,
      canTradeDemo,
      withdrawalCheckSupported: false,
      withdrawalWarning:
        'Delta Testnet API does not expose withdrawal scope inspection. Verify manually on your Delta Exchange API settings page that Withdrawals are DISABLED.',
      ipWhitelistRequired: true,
      verifiedAt: connection.checkedAt,
    };

    const totalBalance = balances.reduce((sum, b) => sum + b.balance, 0);
    const availBalance = balances.reduce((sum, b) => sum + b.availableBalance, 0);

    return {
      connection,
      identity: connection.account,
      permissions,
      balances,
      availableBalanceUsd: balances.length > 0 ? Number(availBalance.toFixed(4)) : null,
      totalEquityUsd: balances.length > 0 ? Number(totalBalance.toFixed(4)) : null,
    };
  }

  public async fetchInstruments(): Promise<ProductSpec[]> {
    return this.client.marketData.fetchProducts();
  }

  public validateInstruments(products: ProductSpec[]): ValidatedExchangeInstrument[] {
    return products.map((p) => {
      const isPerpOrFut =
        p.contractType === 'perpetual_futures' || p.contractType.includes('futures');
      const metadataValid =
        Number.isFinite(p.id) &&
        p.id > 0 &&
        Number.isFinite(p.tickSize) &&
        p.tickSize > 0 &&
        Number.isFinite(p.contractValue) &&
        p.contractValue > 0;
      const isLive = p.state.toLowerCase() === 'live';

      let eligibleForTrading = true;
      let ineligibleReason: string | undefined;

      if (!isLive) {
        eligibleForTrading = false;
        ineligibleReason = `Instrument state is "${p.state}", not live.`;
      } else if (!isPerpOrFut) {
        eligibleForTrading = false;
        ineligibleReason = `Contract type "${p.contractType}" is excluded from perpetual autonomous trading.`;
      } else if (!metadataValid) {
        eligibleForTrading = false;
        ineligibleReason = 'Missing verified tickSize, contractValue, or productId metadata.';
      }

      return {
        exchangeId: this.id,
        symbol: p.symbol,
        productId: p.id,
        description: p.description,
        contractType: p.contractType,
        settlingAsset: p.settlingAsset,
        quotingAsset: p.quotingAsset,
        underlyingAsset: p.underlyingAsset,
        tickSize: p.tickSize,
        contractValue: p.contractValue,
        makerFeeRate: p.makerFeeRate,
        takerFeeRate: p.takerFeeRate,
        initialMargin: p.initialMargin,
        maintenanceMargin: p.maintenanceMargin,
        state: p.state,
        minOrderSize: 1,
        eligibleForTrading,
        ineligibleReason,
      };
    });
  }

  public async fetchTickers(): Promise<NormalizedTicker[]> {
    return this.client.marketData.fetchTickers();
  }

  public async fetchCandles(
    symbol: string,
    timeframe: Timeframe,
    startSec: number,
    endSec: number
  ): Promise<NormalizedCandle[]> {
    return this.client.marketData.fetchHistoricalCandles({
      symbol,
      timeframe,
      startSeconds: startSec,
      endSeconds: endSec,
    });
  }

  public async fetchOrderBookDepth(symbol: string, contractValue: number) {
    return this.client.marketData.fetchOrderBookDepth(symbol, contractValue);
  }

  public async fetchPositions(): Promise<DemoPositionRecord[]> {
    return this.client.positions.fetchMarginedPositions();
  }

  public async fetchOpenOrders(productId?: number): Promise<DemoOrderRecord[]> {
    return this.client.orders.fetchOpenOrders(productId);
  }

  public async fetchOrderHistory(pageSize = 50): Promise<DemoOrderRecord[]> {
    return this.client.orders.fetchOrderHistory(pageSize);
  }

  public async fetchOrderById(orderId: string): Promise<DemoOrderRecord | null> {
    return this.client.orders.fetchOrderById(orderId);
  }

  public async fetchFills(pageSize = 50): Promise<Array<Record<string, unknown>>> {
    return this.client.orders.fetchFills(pageSize);
  }

  public async placeOrder(input: PlaceDeltaOrderInput): Promise<DemoOrderRecord> {
    return this.client.orders.placeDemoOrder(input);
  }

  public async cancelOrder(orderId: number | string, productId: number): Promise<DemoOrderRecord | null> {
    return this.client.orders.cancelOrder(orderId, productId);
  }

  public async changeLeverage(productId: number, leverage: number): Promise<void> {
    return this.client.positions.changeLeverage(productId, leverage);
  }
}
