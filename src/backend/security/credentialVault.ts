import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { resolveServerSecret } from '../config/env.ts';
import type {
  ConnectedExchangeAccountSummary,
  DeltaAccountIdentity,
  ExchangePermissionReport,
} from '../../shared/types/trading.ts';

export interface StoredAccountCredentials {
  accountId: string;
  ownerUid: string;
  exchangeId: string;
  exchangeName: string;
  label: string;
  maskedApiKey: string;
  apiKey: string;
  apiSecret: string;
  environment: string;
  tradingMode: 'DEMO';
  source: 'user_vault' | 'server_env';
  verified: boolean;
  status: ConnectedExchangeAccountSummary['status'];
  statusMessage: string;
  outboundIp: string | null;
  accountIdentity: DeltaAccountIdentity | null;
  permissions: ExchangePermissionReport | null;
  availableBalanceUsd: number | null;
  totalEquityUsd: number | null;
  lastVerifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface EncryptedVaultFile {
  version: 1;
  iv: string;
  tag: string;
  ciphertext: string;
  updatedAt: string;
}

export function maskApiKey(apiKey: string): string {
  const clean = apiKey.trim();
  if (clean.length <= 6) return '***';
  if (clean.length <= 10) return `${clean.slice(0, 2)}***${clean.slice(-2)}`;
  return `${clean.slice(0, 4)}****${clean.slice(-4)}`;
}

export function redactSecretsFromText(input: string, extraSecrets: string[] = []): string {
  let out = input;
  for (const s of extraSecrets) {
    if (s && s.length >= 6) {
      out = out.split(s).join('[REDACTED_SECRET]');
    }
  }
  out = out.replace(/(api[_-]?key|api[_-]?secret|signature|authorization)\s*[:=]\s*[^\s,;]+/gi, '$1=[REDACTED]');
  return out;
}

export function toPublicAccountSummary(
  rec: StoredAccountCredentials
): ConnectedExchangeAccountSummary {
  return {
    accountId: rec.accountId,
    ownerUid: rec.ownerUid,
    exchangeId: rec.exchangeId,
    exchangeName: rec.exchangeName,
    label: rec.label,
    maskedApiKey: rec.maskedApiKey,
    environment: rec.environment,
    tradingMode: 'DEMO',
    source: rec.source,
    verified: rec.verified,
    status: rec.status,
    statusMessage: rec.statusMessage,
    outboundIp: rec.outboundIp,
    accountIdentity: rec.accountIdentity,
    permissions: rec.permissions,
    availableBalanceUsd: rec.availableBalanceUsd,
    totalEquityUsd: rec.totalEquityUsd,
    lastVerifiedAt: rec.lastVerifiedAt,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
  };
}

export class EncryptedCredentialVault {
  private readonly vaultFilePath: string;
  private readonly keyFilePath: string;
  private readonly masterKey: Buffer;
  private readonly persistToDisk: boolean;
  private records = new Map<string, StoredAccountCredentials>();

  constructor(options: {
    vaultFilePath?: string;
    keyFilePath?: string;
    encryptionSecret?: string;
    persistToDisk?: boolean;
  } = {}) {
    this.persistToDisk = options.persistToDisk ?? true;
    const baseDir = path.resolve(process.cwd(), 'data', 'vault');
    this.vaultFilePath = options.vaultFilePath || path.join(baseDir, 'accounts.enc.json');
    this.keyFilePath = options.keyFilePath || path.join(baseDir, '.master.key');
    this.masterKey = this.resolveMasterKey(options.encryptionSecret);
    if (this.persistToDisk) {
      this.loadFromDisk();
    }
  }

  private resolveMasterKey(explicitSecret?: string): Buffer {
    const envSecret = (explicitSecret ?? resolveServerSecret('CREDENTIALS_ENCRYPTION_KEY')).trim();
    if (envSecret.length > 0) {
      if (/^[0-9a-fA-F]{64}$/.test(envSecret)) {
        return Buffer.from(envSecret, 'hex');
      }
      return crypto.createHash('sha256').update(envSecret).digest();
    }

    if (!this.persistToDisk) {
      return crypto.randomBytes(32);
    }

    const dir = path.dirname(this.keyFilePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    if (fs.existsSync(this.keyFilePath)) {
      const hex = fs.readFileSync(this.keyFilePath, 'utf-8').trim();
      if (/^[0-9a-fA-F]{64}$/.test(hex)) {
        return Buffer.from(hex, 'hex');
      }
    }
    const generated = crypto.randomBytes(32);
    fs.writeFileSync(this.keyFilePath, generated.toString('hex'), { encoding: 'utf-8', mode: 0o600 });
    return generated;
  }

  private encryptPayload(payload: StoredAccountCredentials[]): EncryptedVaultFile {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.masterKey, iv);
    const plaintext = JSON.stringify(payload);
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      version: 1,
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ciphertext: ciphertext.toString('base64'),
      updatedAt: new Date().toISOString(),
    };
  }

  private decryptPayload(file: EncryptedVaultFile): StoredAccountCredentials[] {
    const iv = Buffer.from(file.iv, 'base64');
    const tag = Buffer.from(file.tag, 'base64');
    const ciphertext = Buffer.from(file.ciphertext, 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', this.masterKey, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    const parsed = JSON.parse(plain);
    return Array.isArray(parsed) ? (parsed as StoredAccountCredentials[]) : [];
  }

  private loadFromDisk(): void {
    try {
      const dir = path.dirname(this.vaultFilePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      if (!fs.existsSync(this.vaultFilePath)) {
        return;
      }
      const raw = fs.readFileSync(this.vaultFilePath, 'utf-8');
      if (!raw.trim()) return;
      const envelope = JSON.parse(raw) as EncryptedVaultFile;
      const list = this.decryptPayload(envelope);
      for (const rec of list) {
        if (rec?.accountId && rec?.ownerUid && rec?.apiKey && rec?.apiSecret) {
          this.records.set(rec.accountId, rec);
        }
      }
    } catch (err) {
      throw new Error(
        `Credential vault decryption failed (${err instanceof Error ? err.message : 'corrupted envelope'}). Refusing silent key loss.`
      );
    }
  }

  private saveSync(): void {
    if (!this.persistToDisk) return;
    const dir = path.dirname(this.vaultFilePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const envelope = this.encryptPayload(Array.from(this.records.values()));
    const tmpPath = `${this.vaultFilePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(envelope, null, 2), { encoding: 'utf-8', mode: 0o600 });
    fs.renameSync(tmpPath, this.vaultFilePath);
  }

  public listAccountsForOwner(ownerUid: string): ConnectedExchangeAccountSummary[] {
    return Array.from(this.records.values())
      .filter((r) => r.ownerUid === ownerUid)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(toPublicAccountSummary);
  }

  public getAccountForOwner(
    ownerUid: string,
    accountId: string
  ): StoredAccountCredentials | null {
    const rec = this.records.get(accountId);
    if (!rec || rec.ownerUid !== ownerUid) return null;
    return rec;
  }

  public saveConnectedAccount(input: {
    accountId?: string;
    ownerUid: string;
    exchangeId: string;
    exchangeName: string;
    label: string;
    apiKey: string;
    apiSecret: string;
    environment: string;
    source?: 'user_vault' | 'server_env';
    verified: boolean;
    status: ConnectedExchangeAccountSummary['status'];
    statusMessage: string;
    outboundIp: string | null;
    accountIdentity: DeltaAccountIdentity | null;
    permissions: ExchangePermissionReport | null;
    availableBalanceUsd: number | null;
    totalEquityUsd: number | null;
  }): ConnectedExchangeAccountSummary {
    const now = new Date().toISOString();
    const accountId = input.accountId || `acc_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
    const existing = this.records.get(accountId);
    if (existing && existing.ownerUid !== input.ownerUid) {
      throw new Error('Ownership violation: cannot overwrite another user exchange account.');
    }

    const record: StoredAccountCredentials = {
      accountId,
      ownerUid: input.ownerUid,
      exchangeId: input.exchangeId,
      exchangeName: input.exchangeName,
      label: input.label.trim() || existing?.label || 'Demo Trading Account',
      maskedApiKey: maskApiKey(input.apiKey),
      apiKey: input.apiKey.trim(),
      apiSecret: input.apiSecret.trim(),
      environment: input.environment,
      tradingMode: 'DEMO',
      source: input.source ?? existing?.source ?? 'user_vault',
      verified: input.verified,
      status: input.status,
      statusMessage: input.statusMessage,
      outboundIp: input.outboundIp,
      accountIdentity: input.accountIdentity,
      permissions: input.permissions,
      availableBalanceUsd: input.availableBalanceUsd,
      totalEquityUsd: input.totalEquityUsd,
      lastVerifiedAt: input.verified ? now : existing?.lastVerifiedAt ?? null,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    this.records.set(accountId, record);
    this.saveSync();
    return toPublicAccountSummary(record);
  }

  public updateVerificationState(
    ownerUid: string,
    accountId: string,
    patch: {
      verified: boolean;
      status: ConnectedExchangeAccountSummary['status'];
      statusMessage: string;
      outboundIp?: string | null;
      accountIdentity?: DeltaAccountIdentity | null;
      permissions?: ExchangePermissionReport | null;
      availableBalanceUsd?: number | null;
      totalEquityUsd?: number | null;
    }
  ): ConnectedExchangeAccountSummary | null {
    const existing = this.getAccountForOwner(ownerUid, accountId);
    if (!existing) return null;
    const now = new Date().toISOString();
    const updated: StoredAccountCredentials = {
      ...existing,
      verified: patch.verified,
      status: patch.status,
      statusMessage: patch.statusMessage,
      outboundIp: patch.outboundIp !== undefined ? patch.outboundIp : existing.outboundIp,
      accountIdentity:
        patch.accountIdentity !== undefined ? patch.accountIdentity : existing.accountIdentity,
      permissions: patch.permissions !== undefined ? patch.permissions : existing.permissions,
      availableBalanceUsd:
        patch.availableBalanceUsd !== undefined
          ? patch.availableBalanceUsd
          : existing.availableBalanceUsd,
      totalEquityUsd:
        patch.totalEquityUsd !== undefined ? patch.totalEquityUsd : existing.totalEquityUsd,
      lastVerifiedAt: patch.verified ? now : existing.lastVerifiedAt,
      updatedAt: now,
    };
    this.records.set(accountId, updated);
    this.saveSync();
    return toPublicAccountSummary(updated);
  }

  public disconnectAccount(ownerUid: string, accountId: string): boolean {
    const existing = this.getAccountForOwner(ownerUid, accountId);
    if (!existing) return false;
    this.records.delete(accountId);
    this.saveSync();
    return true;
  }
}
