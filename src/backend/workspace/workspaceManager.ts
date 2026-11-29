import fs from 'fs';
import path from 'path';
import type { ConnectedExchangeAccountSummary } from '../../shared/types/trading.ts';
import type { GeminiMarketAnalyzer } from '../ai/geminiAnalyzer.ts';
import { MarketAnalysisEngine } from '../analysis/marketAnalysisEngine.ts';
import { DurableTradingStore } from '../database/store.ts';
import { DeltaExchangeClient } from '../exchange/exchangeClient.ts';
import type { FxRateService } from '../exchange/fxRateService.ts';
import { DeltaExchangeAdapter } from '../exchanges/delta/DeltaAdapter.ts';
import type { ExchangeRegistry } from '../exchanges/ExchangeRegistry.ts';
import { DemoExecutionEngine } from '../execution/engine.ts';
import type { HistoricalBackfillService } from '../market-data/backfill.ts';
import type { MarketDataEngine } from '../market-data/engine.ts';
import type { SystemMonitor } from '../monitoring/logger.ts';
import { AutonomousOrchestrator } from '../orchestrator/autonomousOrchestrator.ts';
import { PortfolioManager } from '../portfolio/manager.ts';
import { CalibratedPredictionEngine } from '../prediction/calibratedModel.ts';
import { StrategyResearchEngine } from '../research/strategyResearchEngine.ts';
import { RiskEngine } from '../risk/engine.ts';
import {
  EncryptedCredentialVault,
  redactSecretsFromText,
  type StoredAccountCredentials,
} from '../security/credentialVault.ts';

export class WorkspaceAccessError extends Error {
  public readonly statusCode: number;

  constructor(message: string, statusCode = 403) {
    super(message);
    this.name = 'WorkspaceAccessError';
    this.statusCode = statusCode;
  }
}

export interface AccountWorkspace {
  key: string;
  ownerUid: string;
  accountId: string;
  exchangeId: string;
  store: DurableTradingStore;
  exchange: DeltaExchangeClient;
  adapter: DeltaExchangeAdapter;
  riskEngine: RiskEngine;
  portfolio: PortfolioManager;
  execution: DemoExecutionEngine;
  analysisEngine: MarketAnalysisEngine;
  predictionEngine: CalibratedPredictionEngine;
  researchEngine: StrategyResearchEngine;
  orchestrator: AutonomousOrchestrator;
}

function sanitizeSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48);
}

export class WorkspaceManager {
  private readonly vault: EncryptedCredentialVault;
  private readonly exchangeRegistry: ExchangeRegistry;
  private readonly marketData: MarketDataEngine;
  private readonly backfill: HistoricalBackfillService;
  private readonly fxService: FxRateService;
  private readonly analyzer: GeminiMarketAnalyzer;
  private readonly monitor: SystemMonitor;
  private readonly workspaceDir: string;
  private readonly persistWorkspaces: boolean;
  private readonly onOrchestratorCreated?: (ws: AccountWorkspace) => void;

  private readonly workspaces = new Map<string, AccountWorkspace>();

  constructor(params: {
    vault: EncryptedCredentialVault;
    exchangeRegistry: ExchangeRegistry;
    marketData: MarketDataEngine;
    backfill: HistoricalBackfillService;
    fxService: FxRateService;
    analyzer: GeminiMarketAnalyzer;
    monitor: SystemMonitor;
    workspaceDir?: string;
    persistWorkspaces?: boolean;
    onOrchestratorCreated?: (ws: AccountWorkspace) => void;
  }) {
    this.vault = params.vault;
    this.exchangeRegistry = params.exchangeRegistry;
    this.marketData = params.marketData;
    this.backfill = params.backfill;
    this.fxService = params.fxService;
    this.analyzer = params.analyzer;
    this.monitor = params.monitor;
    this.workspaceDir = params.workspaceDir || path.resolve(process.cwd(), 'data', 'workspaces');
    this.persistWorkspaces = params.persistWorkspaces ?? true;
    this.onOrchestratorCreated = params.onOrchestratorCreated;
  }

  public listAccounts(ownerUid: string): ConnectedExchangeAccountSummary[] {
    return this.vault.listAccountsForOwner(ownerUid);
  }

  public async connectAccount(
    ownerUid: string,
    input: {
      exchangeId: string;
      label: string;
      apiKey: string;
      apiSecret: string;
    }
  ): Promise<ConnectedExchangeAccountSummary> {
    const def = this.exchangeRegistry.getExchangeDefinition(input.exchangeId);
    if (!def) {
      throw new WorkspaceAccessError(
        `Exchange "${input.exchangeId}" is not implemented or verified in APEX_AI.`,
        400
      );
    }

    const adapter = this.exchangeRegistry.createAdapter(input.exchangeId, {
      apiKey: input.apiKey,
      apiSecret: input.apiSecret,
    });

    const mon = this.monitor.getStatus();
    const verification = await adapter.verifyAccountAndBalances({
      force: true,
      publicRestHealthy: mon.restApiStatus === 'healthy',
      publicRestDegraded: mon.restApiStatus === 'degraded',
      publicWsStatus: mon.wsStatus,
    });

    const conn = verification.connection;
    const status: ConnectedExchangeAccountSummary['status'] = conn.privateAccountApiConnected
      ? 'connected_verified'
      : conn.status === 'environment_error'
        ? 'environment_blocked'
        : 'auth_failed';

    const safeMessage = redactSecretsFromText(conn.message, [input.apiKey, input.apiSecret]);

    return this.vault.saveConnectedAccount({
      ownerUid,
      exchangeId: def.id,
      exchangeName: def.name,
      label: input.label,
      apiKey: input.apiKey,
      apiSecret: input.apiSecret,
      environment: def.environment,
      source: 'user_vault',
      verified: conn.privateAccountApiConnected,
      status,
      statusMessage: safeMessage,
      outboundIp: conn.outboundIp,
      accountIdentity: verification.identity,
      permissions: verification.permissions,
      availableBalanceUsd: verification.availableBalanceUsd,
      totalEquityUsd: verification.totalEquityUsd,
    });
  }

  public async verifyAccount(
    ownerUid: string,
    accountId: string
  ): Promise<ConnectedExchangeAccountSummary> {
    const existing = this.vault.getAccountForOwner(ownerUid, accountId);
    if (!existing) {
      throw new WorkspaceAccessError('Exchange account not found for current operator.', 404);
    }

    const adapter = this.exchangeRegistry.createAdapter(existing.exchangeId, {
      apiKey: existing.apiKey,
      apiSecret: existing.apiSecret,
    });
    const mon = this.monitor.getStatus();
    const verification = await adapter.verifyAccountAndBalances({
      force: true,
      publicRestHealthy: mon.restApiStatus === 'healthy',
      publicRestDegraded: mon.restApiStatus === 'degraded',
      publicWsStatus: mon.wsStatus,
    });

    const conn = verification.connection;
    const status: ConnectedExchangeAccountSummary['status'] = conn.privateAccountApiConnected
      ? 'connected_verified'
      : conn.status === 'environment_error'
        ? 'environment_blocked'
        : 'auth_failed';

    const safeMessage = redactSecretsFromText(conn.message, [
      existing.apiKey,
      existing.apiSecret,
    ]);

    const updated = this.vault.updateVerificationState(ownerUid, accountId, {
      verified: conn.privateAccountApiConnected,
      status,
      statusMessage: safeMessage,
      outboundIp: conn.outboundIp,
      accountIdentity: verification.identity,
      permissions: verification.permissions,
      availableBalanceUsd: verification.availableBalanceUsd,
      totalEquityUsd: verification.totalEquityUsd,
    });

    if (!updated) {
      throw new WorkspaceAccessError('Exchange account not found for current operator.', 404);
    }
    return updated;
  }

  public async rotateAccount(
    ownerUid: string,
    accountId: string,
    input: {
      apiKey: string;
      apiSecret: string;
      label?: string;
    }
  ): Promise<ConnectedExchangeAccountSummary> {
    const existing = this.vault.getAccountForOwner(ownerUid, accountId);
    if (!existing) {
      throw new WorkspaceAccessError('Exchange account not found for current operator.', 404);
    }

    this.evictWorkspace(ownerUid, accountId);

    const def = this.exchangeRegistry.getExchangeDefinition(existing.exchangeId);
    if (!def) {
      throw new WorkspaceAccessError(`Unsupported exchange ${existing.exchangeId}.`, 400);
    }

    const adapter = this.exchangeRegistry.createAdapter(existing.exchangeId, {
      apiKey: input.apiKey,
      apiSecret: input.apiSecret,
    });
    const mon = this.monitor.getStatus();
    const verification = await adapter.verifyAccountAndBalances({
      force: true,
      publicRestHealthy: mon.restApiStatus === 'healthy',
      publicRestDegraded: mon.restApiStatus === 'degraded',
      publicWsStatus: mon.wsStatus,
    });
    const conn = verification.connection;
    const status: ConnectedExchangeAccountSummary['status'] = conn.privateAccountApiConnected
      ? 'connected_verified'
      : conn.status === 'environment_error'
        ? 'environment_blocked'
        : 'auth_failed';

    return this.vault.saveConnectedAccount({
      accountId,
      ownerUid,
      exchangeId: def.id,
      exchangeName: def.name,
      label: input.label ?? existing.label,
      apiKey: input.apiKey,
      apiSecret: input.apiSecret,
      environment: def.environment,
      source: 'user_vault',
      verified: conn.privateAccountApiConnected,
      status,
      statusMessage: redactSecretsFromText(conn.message, [input.apiKey, input.apiSecret]),
      outboundIp: conn.outboundIp,
      accountIdentity: verification.identity,
      permissions: verification.permissions,
      availableBalanceUsd: verification.availableBalanceUsd,
      totalEquityUsd: verification.totalEquityUsd,
    });
  }

  public async disconnectAccount(ownerUid: string, accountId: string): Promise<boolean> {
    const existing = this.vault.getAccountForOwner(ownerUid, accountId);
    if (!existing) {
      throw new WorkspaceAccessError('Exchange account not found for current operator.', 404);
    }

    const key = `${ownerUid}:${accountId}`;
    const cached = this.workspaces.get(key);
    if (cached) {
      await cached.orchestrator.pauseSession().catch(() => undefined);
      cached.orchestrator.handleProcessShutdown();
      this.workspaces.delete(key);
    }

    return this.vault.disconnectAccount(ownerUid, accountId);
  }

  private evictWorkspace(ownerUid: string, accountId: string): void {
    const key = `${ownerUid}:${accountId}`;
    const cached = this.workspaces.get(key);
    if (cached) {
      cached.orchestrator.handleProcessShutdown();
      this.workspaces.delete(key);
    }
  }

  public resolveWorkspace(ownerUid: string, accountId: string): AccountWorkspace {
    const creds = this.vault.getAccountForOwner(ownerUid, accountId);
    if (!creds) {
      throw new WorkspaceAccessError(
        'Connected exchange account not found or belongs to another operator.',
        403
      );
    }

    const key = `${ownerUid}:${accountId}`;
    const existing = this.workspaces.get(key);
    if (existing) {
      return existing;
    }

    const ws = this.createWorkspaceFromCredentials(creds);
    this.workspaces.set(key, ws);
    this.onOrchestratorCreated?.(ws);
    return ws;
  }

  private createWorkspaceFromCredentials(creds: StoredAccountCredentials): AccountWorkspace {
    const key = `${creds.ownerUid}:${creds.accountId}`;
    let storeFilePath: string | undefined;
    if (this.persistWorkspaces) {
      if (!fs.existsSync(this.workspaceDir)) {
        fs.mkdirSync(this.workspaceDir, { recursive: true });
      }
      storeFilePath = path.join(
        this.workspaceDir,
        `${sanitizeSegment(creds.ownerUid)}_${sanitizeSegment(creds.accountId)}.json`
      );
    }

    const store = new DurableTradingStore(storeFilePath, this.persistWorkspaces);
    const adapter = this.exchangeRegistry.createAdapter(creds.exchangeId, {
      apiKey: creds.apiKey,
      apiSecret: creds.apiSecret,
    });
    if (!(adapter instanceof DeltaExchangeAdapter)) {
      throw new WorkspaceAccessError(`Adapter mismatch for ${creds.exchangeId}`, 500);
    }

    const exchange: DeltaExchangeClient = adapter.client;
    const riskEngine = new RiskEngine(store);
    const portfolio = new PortfolioManager({
      store,
      exchange,
      marketData: this.marketData,
      monitor: this.monitor,
    });
    const execution = new DemoExecutionEngine({
      store,
      exchange,
      marketData: this.marketData,
      riskEngine,
      portfolio,
      monitor: this.monitor,
    });
    const analysisEngine = new MarketAnalysisEngine(store, this.marketData);
    const predictionEngine = new CalibratedPredictionEngine(store);
    const researchEngine = new StrategyResearchEngine(store);
    const orchestrator = new AutonomousOrchestrator({
      store,
      exchange,
      marketData: this.marketData,
      backfill: this.backfill,
      analysisEngine,
      predictionEngine,
      fxService: this.fxService,
      riskEngine,
      portfolio,
      execution,
      analyzer: this.analyzer,
      monitor: this.monitor,
      ownerUid: creds.ownerUid,
      exchangeId: creds.exchangeId,
      accountId: creds.accountId,
    });

    return {
      key,
      ownerUid: creds.ownerUid,
      accountId: creds.accountId,
      exchangeId: creds.exchangeId,
      store,
      exchange,
      adapter,
      riskEngine,
      portfolio,
      execution,
      analysisEngine,
      predictionEngine,
      researchEngine,
      orchestrator,
    };
  }

  public shutdownAll(): void {
    for (const ws of this.workspaces.values()) {
      ws.orchestrator.handleProcessShutdown();
    }
  }
}
