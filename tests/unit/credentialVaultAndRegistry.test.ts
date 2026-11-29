import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { ExchangeRegistry } from '../../src/backend/exchanges/ExchangeRegistry.ts';
import {
  EncryptedCredentialVault,
  maskApiKey,
  redactSecretsFromText,
} from '../../src/backend/security/credentialVault.ts';

describe('Encrypted Credential Vault & Exchange Registry', () => {
  it('encrypts credentials at rest with AES-256-GCM, masks keys, and isolates ownerUid access', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-vault-'));
    const vaultFile = path.join(tmpDir, 'accounts.enc.json');
    const keyFile = path.join(tmpDir, '.master.key');

    const secretHex = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const vault = new EncryptedCredentialVault({
      vaultFilePath: vaultFile,
      keyFilePath: keyFile,
      encryptionSecret: secretHex,
      persistToDisk: true,
    });

    const summary = vault.saveConnectedAccount({
      ownerUid: 'uid_alice',
      exchangeId: 'delta_india_testnet',
      exchangeName: 'Delta Exchange India Testnet',
      label: 'Alice Demo',
      apiKey: 'delta_test_key_12345678',
      apiSecret: 'super_secret_hmac_987654321',
      environment: 'DELTA_INDIA_TESTNET',
      verified: true,
      status: 'connected_verified',
      statusMessage: 'Connected cleanly',
      outboundIp: null,
      accountIdentity: null,
      permissions: null,
      availableBalanceUsd: 1000,
      totalEquityUsd: 1000,
    });

    // Summary must never leak secrets
    expect(summary.maskedApiKey).toBe('delt****5678');
    expect((summary as unknown as Record<string, unknown>).apiKey).toBeUndefined();
    expect((summary as unknown as Record<string, unknown>).apiSecret).toBeUndefined();

    // Ciphertext file on disk must not contain plaintext API key or secret
    const rawOnDisk = fs.readFileSync(vaultFile, 'utf-8');
    expect(rawOnDisk).not.toContain('delta_test_key_12345678');
    expect(rawOnDisk).not.toContain('super_secret_hmac_987654321');

    // Reload from disk with same key works cleanly
    const reloaded = new EncryptedCredentialVault({
      vaultFilePath: vaultFile,
      keyFilePath: keyFile,
      encryptionSecret: secretHex,
      persistToDisk: true,
    });
    expect(reloaded.listAccountsForOwner('uid_alice')).toHaveLength(1);
    expect(reloaded.listAccountsForOwner('uid_bob')).toHaveLength(0);
    expect(reloaded.getAccountForOwner('uid_bob', summary.accountId)).toBeNull();
    expect(reloaded.disconnectAccount('uid_bob', summary.accountId)).toBe(false);
    expect(reloaded.getAccountForOwner('uid_alice', summary.accountId)?.apiSecret).toBe(
      'super_secret_hmac_987654321'
    );

    // Tampered ciphertext must throw loudly instead of silent failure
    const parsed = JSON.parse(rawOnDisk) as { ciphertext: string; iv: string; tag: string; version: 1; updatedAt: string };
    parsed.ciphertext = Buffer.from('tampered_payload_bytes').toString('base64');
    fs.writeFileSync(vaultFile, JSON.stringify(parsed));
    expect(
      () =>
        new EncryptedCredentialVault({
          vaultFilePath: vaultFile,
          keyFilePath: keyFile,
          encryptionSecret: secretHex,
          persistToDisk: true,
        })
    ).toThrow(/decryption failed/i);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('redacts secrets in error logs and masks keys consistently', () => {
    expect(maskApiKey('abc')).toBe('***');
    expect(maskApiKey('abcdefgh')).toBe('ab***gh');
    const redacted = redactSecretsFromText(
      'Auth failed with secret=my_ultra_secret_token and api_key=abc123456789',
      ['my_ultra_secret_token']
    );
    expect(redacted).not.toContain('my_ultra_secret_token');
    expect(redacted).not.toContain('abc123456789');
  });

  it('enforces verified DEMO-only adapters in ExchangeRegistry and blocks unimplemented exchanges', () => {
    const registry = new ExchangeRegistry();
    const list = registry.listSupportedExchanges();
    expect(list.length).toBeGreaterThanOrEqual(1);
    for (const ex of list) {
      expect(ex.tradingMode).toBe('DEMO');
      expect(ex.capabilities.supportsLive).toBe(false);
      expect(ex.verifiedAdapter).toBe(true);
    }

    expect(() => registry.createAdapter('unimplemented_live_exchange')).toThrow(
      /not implemented or verified/i
    );
  });
});
