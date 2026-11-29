import type {
  DeltaAccountIdentity,
  DeltaConnectionStatus,
  PrivateAccountApiConnectionStatus,
  PublicMarketDataConnectionStatus,
} from '../../shared/types/trading.ts';
import { isAllowedTestnetUrl } from '../config/env.ts';
import { ExchangeApiError } from './errorHandler.ts';
import type { DeltaRestClient } from './restClient.ts';

export interface WalletBalanceEntry {
  assetSymbol: string;
  balance: number;
  availableBalance: number;
  orderMargin: number;
  positionMargin: number;
}

export interface ConnectivityCheckOptions {
  force?: boolean;
  publicRestHealthy?: boolean;
  publicRestDegraded?: boolean;
  publicWsStatus?: 'connected' | 'reconnecting' | 'disconnected';
  orderExecutionEnabled?: boolean;
}

export function maskEmail(rawEmail: unknown): string | undefined {
  if (typeof rawEmail !== 'string') return undefined;
  const trimmed = rawEmail.trim();
  const at = trimmed.indexOf('@');
  if (at <= 0) return undefined;
  const local = trimmed.slice(0, at);
  const domain = trimmed.slice(at + 1);
  if (!domain) return undefined;
  const prefix = local.slice(0, Math.min(2, local.length));
  return `${prefix}***@${domain}`;
}

export class DeltaAccountClient {
  private readonly rest: DeltaRestClient;
  private readonly authCooldownBaseMs: number;
  private readonly authCooldownMaxMs: number;
  private lastStatusResult: DeltaConnectionStatus | null = null;
  private authCooldownUntil = 0;
  private consecutiveAuthFailures = 0;
  private observedOutboundIp: string | null = null;

  constructor(
    rest: DeltaRestClient,
    options: { authCooldownBaseMs?: number; authCooldownMaxMs?: number } = {}
  ) {
    this.rest = rest;
    this.authCooldownBaseMs = options.authCooldownBaseMs ?? 120_000;
    this.authCooldownMaxMs = options.authCooldownMaxMs ?? 900_000;
  }

  public isAuthBlocked(now = Date.now()): boolean {
    return this.authCooldownUntil > now;
  }

  public getAuthCooldownUntil(): number {
    return this.authCooldownUntil;
  }

  public getObservedOutboundIp(): string | null {
    return this.observedOutboundIp;
  }

  public recordAuthFailure(err: ExchangeApiError): number {
    if (err.clientIp) {
      this.observedOutboundIp = err.clientIp;
    }
    this.consecutiveAuthFailures += 1;
    const delayMs = Math.min(
      this.authCooldownMaxMs,
      this.authCooldownBaseMs * Math.pow(2, Math.max(0, this.consecutiveAuthFailures - 1))
    );
    this.authCooldownUntil = Date.now() + delayMs;
    return this.authCooldownUntil;
  }

  public clearAuthFailure(): void {
    this.consecutiveAuthFailures = 0;
    this.authCooldownUntil = 0;
  }

  private resolvePublicMarketDataStatus(options?: ConnectivityCheckOptions): {
    publicMarketDataConnected: boolean;
    publicMarketDataStatus: PublicMarketDataConnectionStatus;
  } {
    if (options?.publicWsStatus === 'connected' || options?.publicRestHealthy === true) {
      return {
        publicMarketDataConnected: true,
        publicMarketDataStatus: 'PUBLIC_MARKET_DATA_CONNECTED',
      };
    }
    if (options?.publicWsStatus === 'reconnecting' || options?.publicRestDegraded === true) {
      return {
        publicMarketDataConnected: false,
        publicMarketDataStatus: 'PUBLIC_MARKET_DATA_DEGRADED',
      };
    }
    return {
      publicMarketDataConnected: false,
      publicMarketDataStatus: 'PUBLIC_MARKET_DATA_DISCONNECTED',
    };
  }

  public async fetchAccountProfile(): Promise<DeltaAccountIdentity> {
    if (!isAllowedTestnetUrl(this.rest.getBaseUrl())) {
      throw new ExchangeApiError(
        'Refused to query account profile on non-testnet endpoint.',
        'ENVIRONMENT_MISMATCH',
        { statusCode: 403, retryable: false }
      );
    }

    let raw: Record<string, unknown>;
    try {
      raw = await this.rest.request<Record<string, unknown>>('GET', '/v2/profile', {
        authenticated: true,
      });
    } catch (err) {
      if (err instanceof ExchangeApiError && err.category === 'AUTH_ERROR') {
        this.recordAuthFailure(err);
      }
      throw err;
    }

    if (!raw || typeof raw !== 'object') {
      throw new ExchangeApiError(
        'Unexpected empty profile response from Delta Exchange India Testnet.',
        'EXCHANGE_REJECTED',
        { statusCode: 502, retryable: false }
      );
    }

    // Validate explicit environment markers if returned by Delta API
    const envRaw = String(raw.environment ?? raw.network ?? '').trim().toLowerCase();
    if (
      raw.is_testnet === false ||
      envRaw === 'production' ||
      envRaw === 'mainnet' ||
      envRaw === 'live'
    ) {
      throw new ExchangeApiError(
        'Account identity indicates a production/mainnet profile. Only Delta Exchange India DEMO/testnet accounts are permitted.',
        'ENVIRONMENT_MISMATCH',
        { statusCode: 403, retryable: false }
      );
    }

    const userId = String(raw.id ?? raw.user_id ?? raw.uid ?? '');
    if (!userId) {
      throw new ExchangeApiError(
        'Delta testnet profile payload did not include an account identifier.',
        'EXCHANGE_REJECTED',
        { statusCode: 502, retryable: false }
      );
    }

    this.clearAuthFailure();

    const emailMasked = maskEmail(raw.email);
    const fullName =
      typeof raw.name === 'string' && raw.name.trim()
        ? raw.name.trim()
        : [raw.first_name, raw.last_name].filter((v) => typeof v === 'string' && v.trim()).join(' ').trim();
    const accountName =
      fullName ||
      (typeof raw.username === 'string' && raw.username.trim()) ||
      emailMasked ||
      `Delta Testnet #${userId}`;

    return {
      userId,
      accountName,
      emailMasked,
      isSubaccount: Boolean(raw.is_subaccount ?? raw.subaccount),
      marginMode: typeof raw.margin_mode === 'string' ? raw.margin_mode : undefined,
      kycStatus: typeof raw.kyc_status === 'string' ? raw.kyc_status : undefined,
      country: typeof raw.country === 'string' ? raw.country : undefined,
      environment: 'DELTA_INDIA_TESTNET',
      validatedTestnet: true,
      verifiedAt: new Date().toISOString(),
    };
  }

  public async fetchWalletBalances(): Promise<WalletBalanceEntry[]> {
    try {
      const raw = await this.rest.request<Array<Record<string, unknown>>>(
        'GET',
        '/v2/wallet/balances',
        { authenticated: true }
      );
      if (!Array.isArray(raw)) return [];

      return raw.map((item) => ({
        assetSymbol: typeof item.asset_symbol === 'string' ? item.asset_symbol : 'USD',
        balance: Number(item.balance ?? 0) || 0,
        availableBalance: Number(item.available_balance ?? 0) || 0,
        orderMargin: Number(item.order_margin ?? 0) || 0,
        positionMargin: Number(item.position_margin ?? 0) || 0,
      }));
    } catch (err) {
      if (err instanceof ExchangeApiError && err.category === 'AUTH_ERROR') {
        this.recordAuthFailure(err);
      }
      throw err;
    }
  }

  public async verifyReadOnlyConnectivity(
    wsUrl: string,
    options: ConnectivityCheckOptions = {}
  ): Promise<DeltaConnectionStatus> {
    const now = Date.now();
    const checkedAt = new Date(now).toISOString();
    const restBaseUrl = this.rest.getBaseUrl();
    const envError = this.rest.getEnvironmentError();
    const publicState = this.resolvePublicMarketDataStatus(options);

    if (envError || !isAllowedTestnetUrl(restBaseUrl) || !isAllowedTestnetUrl(wsUrl)) {
      const res: DeltaConnectionStatus = {
        connected: false,
        ...publicState,
        privateAccountApiConnected: false,
        privateAccountApiStatus: 'PRIVATE_ACCOUNT_API_DISCONNECTED',
        status: 'environment_error',
        tradingMode: 'DEMO',
        readOnlyMode: true,
        orderExecutionEnabled: false,
        environment: 'DELTA_INDIA_TESTNET',
        restBaseUrl,
        wsUrl,
        credentialsConfigured: this.rest.hasCredentials(),
        environmentValid: false,
        accountVerified: false,
        outboundIp: this.observedOutboundIp,
        message: envError || 'Non-testnet Delta Exchange URL blocked. Production fallback is disabled.',
        errorCategory: 'ENVIRONMENT_MISMATCH',
        nextRetryAt: null,
        cooldownActive: false,
        account: null,
        checkedAt,
      };
      this.lastStatusResult = res;
      return res;
    }

    if (!this.rest.hasCredentials()) {
      const res: DeltaConnectionStatus = {
        connected: false,
        ...publicState,
        privateAccountApiConnected: false,
        privateAccountApiStatus: 'PRIVATE_ACCOUNT_API_UNCONFIGURED',
        status: 'missing_credentials',
        tradingMode: 'DEMO',
        readOnlyMode: true,
        orderExecutionEnabled: false,
        environment: 'DELTA_INDIA_TESTNET',
        restBaseUrl,
        wsUrl,
        credentialsConfigured: false,
        environmentValid: true,
        accountVerified: false,
        outboundIp: this.observedOutboundIp,
        message:
          'DELTA_API_KEY and DELTA_API_SECRET are not configured. Public testnet market data operates independently; private account sync awaits server Secrets.',
        errorCategory: 'MISSING_CREDENTIALS',
        nextRetryAt: null,
        cooldownActive: false,
        account: null,
        checkedAt,
      };
      this.lastStatusResult = res;
      return res;
    }

    // Avoid continuous retries when private auth recently failed (unless explicit force check requested)
    if (!options.force && this.lastStatusResult && this.isAuthBlocked(now)) {
      return {
        ...this.lastStatusResult,
        ...publicState,
        connected: false,
        privateAccountApiConnected: false,
        privateAccountApiStatus: 'PRIVATE_ACCOUNT_API_DISCONNECTED',
        outboundIp: this.observedOutboundIp,
        nextRetryAt: new Date(this.authCooldownUntil).toISOString(),
        cooldownActive: true,
        checkedAt,
      };
    }

    try {
      const account = await this.fetchAccountProfile();
      const execEnabled = Boolean(options.orderExecutionEnabled);
      const res: DeltaConnectionStatus = {
        connected: true,
        ...publicState,
        privateAccountApiConnected: true,
        privateAccountApiStatus: 'PRIVATE_ACCOUNT_API_CONNECTED',
        status: 'connected_read_only',
        tradingMode: 'DEMO',
        readOnlyMode: !execEnabled,
        orderExecutionEnabled: execEnabled,
        environment: 'DELTA_INDIA_TESTNET',
        restBaseUrl,
        wsUrl,
        credentialsConfigured: true,
        environmentValid: true,
        accountVerified: true,
        outboundIp: this.observedOutboundIp,
        message: execEnabled
          ? 'Authenticated DEMO execution enabled on Delta Exchange India Testnet (TRADING_MODE=DEMO).'
          : 'Authenticated read-only connection verified on Delta Exchange India Testnet. Order placement, modification, and cancellation remain disabled.',
        nextRetryAt: null,
        cooldownActive: false,
        account,
        checkedAt,
      };
      this.lastStatusResult = res;
      return res;
    } catch (err) {
      const exErr = err instanceof ExchangeApiError ? err : null;
      const category = exErr?.category || 'NETWORK_ERROR';
      const status: DeltaConnectionStatus['status'] =
        category === 'ENVIRONMENT_MISMATCH'
          ? 'environment_error'
          : category === 'AUTH_ERROR'
            ? 'auth_failed'
            : category === 'MISSING_CREDENTIALS'
              ? 'missing_credentials'
              : 'api_error';

      const privateStatus: PrivateAccountApiConnectionStatus =
        category === 'MISSING_CREDENTIALS'
          ? 'PRIVATE_ACCOUNT_API_UNCONFIGURED'
          : 'PRIVATE_ACCOUNT_API_DISCONNECTED';

      const nextRetryAt =
        this.authCooldownUntil > Date.now() ? new Date(this.authCooldownUntil).toISOString() : null;

      const res: DeltaConnectionStatus = {
        connected: false,
        ...publicState,
        privateAccountApiConnected: false,
        privateAccountApiStatus: privateStatus,
        status,
        tradingMode: 'DEMO',
        readOnlyMode: true,
        orderExecutionEnabled: false,
        environment: 'DELTA_INDIA_TESTNET',
        restBaseUrl,
        wsUrl,
        credentialsConfigured: true,
        environmentValid: category !== 'ENVIRONMENT_MISMATCH',
        accountVerified: false,
        outboundIp: this.observedOutboundIp,
        message: err instanceof Error ? err.message : 'Failed to verify Delta testnet account connectivity.',
        errorCategory: category,
        errorCode: exErr?.exchangeCode,
        nextRetryAt,
        cooldownActive: Boolean(nextRetryAt),
        account: null,
        checkedAt,
      };
      this.lastStatusResult = res;
      return res;
    }
  }
}
