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
} from '../../shared/types/trading.ts';
import type { Timeframe } from '../../shared/constants/trading.ts';
import type { WalletBalanceEntry, ConnectivityCheckOptions } from '../exchange/accountClient.ts';
import type { PlaceDeltaOrderInput } from '../exchange/orderClient.ts';

export interface ExchangeAccountVerificationSummary {
  connection: DeltaConnectionStatus;
  identity: DeltaAccountIdentity | null;
  permissions: ExchangePermissionReport;
  balances: WalletBalanceEntry[];
  availableBalanceUsd: number | null;
  totalEquityUsd: number | null;
}

export interface ExchangeAdapter {
  readonly id: string;
  readonly displayName: string;
  readonly environment: string;
  readonly tradingMode: 'DEMO';
  readonly capabilities: ExchangeCapabilities;

  isReadOnly(): boolean;
  isOrderExecutionEnabled(): boolean;
  setDemoExecutionEnabled(enabled: boolean): boolean;

  verifyConnection(options?: ConnectivityCheckOptions): Promise<DeltaConnectionStatus>;
  verifyAccountAndBalances(options?: ConnectivityCheckOptions): Promise<ExchangeAccountVerificationSummary>;
  fetchAccountIdentity(): Promise<DeltaAccountIdentity>;
  fetchBalances(): Promise<WalletBalanceEntry[]>;
  fetchInstruments(): Promise<ProductSpec[]>;
  validateInstruments(products?: ProductSpec[]): ValidatedExchangeInstrument[];
  fetchTickers(): Promise<NormalizedTicker[]>;
  fetchCandles(symbol: string, timeframe: Timeframe, startSec: number, endSec: number): Promise<NormalizedCandle[]>;
  fetchOrderBookDepth(
    symbol: string,
    contractValue: number
  ): Promise<{ depth: NormalizedOrderBookDepth; l1: NormalizedOrderBookL1 } | null>;
  fetchPositions(): Promise<DemoPositionRecord[]>;
  fetchOpenOrders(productId?: number): Promise<DemoOrderRecord[]>;
  fetchOrderHistory(pageSize?: number): Promise<DemoOrderRecord[]>;
  fetchOrderById(orderId: string): Promise<DemoOrderRecord | null>;
  fetchFills(pageSize?: number): Promise<Array<Record<string, unknown>>>;
  placeOrder(input: PlaceDeltaOrderInput): Promise<DemoOrderRecord>;
  cancelOrder(orderId: number | string, productId: number): Promise<DemoOrderRecord | null>;
  changeLeverage(productId: number, leverage: number): Promise<void>;
}
