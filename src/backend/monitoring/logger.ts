import crypto from 'crypto';
import type {
  DeltaConnectionStatus,
  PrivateAccountApiConnectionStatus,
  PublicMarketDataConnectionStatus,
  SystemEventRecord,
  SystemMonitoringStatus,
} from '../../shared/types/trading.ts';
import { getAppConfig, hasDeltaCredentials, hasGeminiKey } from '../config/env.ts';
import type { DurableTradingStore } from '../database/store.ts';

export class SystemMonitor {
  private readonly startedAt = Date.now();
  private restApiStatus: SystemMonitoringStatus['restApiStatus'] = 'degraded';
  private wsStatus: SystemMonitoringStatus['wsStatus'] = 'disconnected';
  private lastMarketDataUpdate: string | null = null;
  private workerStatus: SystemMonitoringStatus['workerStatus'] = 'stopped';
  private lastSuccessfulBackfill: string | null = null;
  private pendingRecoveryJobs = 0;
  private reconnectionCount = 0;
  private orderExecutionErrors = 0;
  private geminiLastError: string | null = null;
  private privateAccountApiStatus: PrivateAccountApiConnectionStatus;
  private privateAccountError: string | null = null;
  private privateAccountErrorCode: string | null = null;
  private outboundIp: string | null = null;
  private privateAuthNextRetryAt: string | null = null;
  private credsOverride: boolean | null = null;
  private readonly store: DurableTradingStore;

  constructor(store: DurableTradingStore) {
    this.store = store;
    const creds = hasDeltaCredentials(getAppConfig());
    this.privateAccountApiStatus = creds
      ? 'PRIVATE_ACCOUNT_API_DISCONNECTED'
      : 'PRIVATE_ACCOUNT_API_UNCONFIGURED';
  }

  public log(
    level: SystemEventRecord['level'],
    component: string,
    message: string,
    metadata?: Record<string, unknown>
  ): SystemEventRecord {
    const sanitizedMeta = metadata ? this.redactSecrets(metadata) : undefined;
    const evt: SystemEventRecord = {
      id: `evt_${crypto.randomUUID()}`,
      level,
      component,
      message,
      metadata: sanitizedMeta,
      createdAt: new Date().toISOString(),
    };
    this.store.addSystemEvent(evt);
    const prefix = `[APEX_AI][${level}][${component}]`;
    if (level === 'ERROR' || level === 'CRITICAL') {
      console.error(prefix, message);
    } else if (level === 'WARN') {
      console.warn(prefix, message);
    } else {
      console.info(prefix, message);
    }
    return evt;
  }

  private redactSecrets(obj: Record<string, unknown>): Record<string, unknown> {
    const redacted: Record<string, unknown> = {};
    const sensitiveKeys = /key|secret|token|signature|password|authorization/i;
    for (const [k, v] of Object.entries(obj)) {
      if (sensitiveKeys.test(k)) {
        redacted[k] = '[REDACTED]';
      } else {
        redacted[k] = v;
      }
    }
    return redacted;
  }

  public setRestApiStatus(status: SystemMonitoringStatus['restApiStatus']): void {
    this.restApiStatus = status;
  }

  public setWsStatus(status: SystemMonitoringStatus['wsStatus']): void {
    this.wsStatus = status;
  }

  public markMarketDataUpdate(isoTime = new Date().toISOString()): void {
    this.lastMarketDataUpdate = isoTime;
  }

  public setWorkerStatus(status: SystemMonitoringStatus['workerStatus']): void {
    this.workerStatus = status;
  }

  public markSuccessfulBackfill(isoTime = new Date().toISOString()): void {
    this.lastSuccessfulBackfill = isoTime;
  }

  public setPendingRecoveryJobs(count: number): void {
    this.pendingRecoveryJobs = Math.max(0, count);
  }

  public incrementReconnections(): void {
    this.reconnectionCount += 1;
  }

  public incrementOrderExecutionErrors(): void {
    this.orderExecutionErrors += 1;
  }

  public setGeminiError(err: string | null): void {
    this.geminiLastError = err;
  }

  public syncDeltaConnectivityDiagnostic(diag: DeltaConnectionStatus): void {
    this.credsOverride = diag.credentialsConfigured;
    this.privateAccountApiStatus = diag.privateAccountApiStatus;
    this.privateAccountError = diag.privateAccountApiConnected ? null : diag.message;
    this.privateAccountErrorCode = diag.privateAccountApiConnected ? null : (diag.errorCode ?? diag.errorCategory ?? null);
    if (diag.outboundIp) {
      this.outboundIp = diag.outboundIp;
    }
    this.privateAuthNextRetryAt = diag.nextRetryAt ?? null;
  }

  public setPrivateAuthFailure(params: {
    status?: PrivateAccountApiConnectionStatus;
    error: string;
    errorCode?: string | null;
    outboundIp?: string | null;
    nextRetryAt?: string | null;
  }): void {
    this.credsOverride = params.status !== 'PRIVATE_ACCOUNT_API_UNCONFIGURED';
    this.privateAccountApiStatus = params.status ?? 'PRIVATE_ACCOUNT_API_DISCONNECTED';
    this.privateAccountError = params.error;
    this.privateAccountErrorCode = params.errorCode ?? null;
    if (params.outboundIp) {
      this.outboundIp = params.outboundIp;
    }
    if (params.nextRetryAt !== undefined) {
      this.privateAuthNextRetryAt = params.nextRetryAt;
    }
  }

  public getPublicMarketDataStatus(): PublicMarketDataConnectionStatus {
    if (this.wsStatus === 'connected' || this.restApiStatus === 'healthy') {
      return 'PUBLIC_MARKET_DATA_CONNECTED';
    }
    if (this.wsStatus === 'reconnecting' || this.restApiStatus === 'degraded') {
      return 'PUBLIC_MARKET_DATA_DEGRADED';
    }
    return 'PUBLIC_MARKET_DATA_DISCONNECTED';
  }

  public getStatus(): SystemMonitoringStatus {
    const config = getAppConfig();
    const creds = this.credsOverride ?? hasDeltaCredentials(config);
    const geminiOk = hasGeminiKey(config);
    const persistenceFailures = this.store.getPersistenceFailures();

    return {
      tradingMode: 'DEMO',
      uptimeSeconds: Math.floor((Date.now() - this.startedAt) / 1000),
      restApiStatus: this.restApiStatus,
      wsStatus: this.wsStatus,
      lastMarketDataUpdate: this.lastMarketDataUpdate,
      databaseHealth: persistenceFailures > 3 ? 'degraded' : 'healthy',
      geminiStatus: !geminiOk ? 'missing_key' : this.geminiLastError ? 'error' : 'configured',
      workerStatus: this.workerStatus,
      lastSuccessfulBackfill: this.lastSuccessfulBackfill,
      pendingRecoveryJobs: this.pendingRecoveryJobs,
      persistenceFailures,
      reconnectionCount: this.reconnectionCount,
      orderExecutionErrors: this.orderExecutionErrors,
      credentialsConfigured: creds,
      readOnlyMode: true,
      publicMarketDataStatus: this.getPublicMarketDataStatus(),
      privateAccountApiStatus: creds
        ? this.privateAccountApiStatus
        : 'PRIVATE_ACCOUNT_API_UNCONFIGURED',
      privateAccountError: creds ? this.privateAccountError : null,
      privateAccountErrorCode: creds ? this.privateAccountErrorCode : null,
      outboundIp: this.outboundIp,
      privateAuthNextRetryAt: creds ? this.privateAuthNextRetryAt : null,
    };
  }
}
