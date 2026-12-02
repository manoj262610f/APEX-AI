import dotenv from 'dotenv';
import fs from 'fs';
import {
  DELTA_INDIA_TESTNET_REST_URL,
  DELTA_INDIA_TESTNET_WS_URL,
  TRADING_MODE,
} from '../../shared/constants/trading.ts';

dotenv.config();

export function resolveServerSecret(
  envVarName: string,
  fileEnvVarName = `${envVarName}_FILE`
): string {
  const direct = (process.env[envVarName] || '').trim();
  if (direct.length > 0) return direct;

  const filePath = (process.env[fileEnvVarName] || '').trim();
  if (filePath.length > 0) {
    try {
      if (fs.existsSync(filePath)) {
        return fs.readFileSync(filePath, 'utf-8').trim();
      }
    } catch {
      // Ignore unreadable secret mount paths cleanly
    }
  }
  return '';
}

export interface AppConfig {
  port: number;
  nodeEnv: string;
  tradingMode: 'DEMO';
  appUrl: string;
  geminiApiKey: string;
  deltaRestBaseUrl: string;
  deltaWsUrl: string;
  deltaApiKey: string;
  deltaApiSecret: string;
  expectedCloudRunProject: string;
  expectedRegion: string;
  expectedOutboundIp: string | null;
}

export function isAllowedTestnetUrl(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr);
    const host = parsed.hostname.toLowerCase();
    // Explicitly block production / mainnet Delta Exchange hosts
    if (
      host === 'api.india.delta.exchange' ||
      host === 'api.delta.exchange' ||
      host === 'socket.india.delta.exchange' ||
      host === 'socket.delta.exchange'
    ) {
      return false;
    }
    return host.includes('testnet') || host === 'localhost' || host === '127.0.0.1';
  } catch {
    return false;
  }
}

export interface DeltaEnvironmentValidation {
  valid: boolean;
  tradingMode: 'DEMO';
  restBaseUrl: string;
  wsUrl: string;
  reason?: string;
}

export function validateDeltaEnvironment(
  env: Record<string, string | undefined> = process.env
): DeltaEnvironmentValidation {
  const rawMode = (env.TRADING_MODE || 'DEMO').trim().toUpperCase();
  const rawRest = (env.DELTA_REST_BASE_URL || DELTA_INDIA_TESTNET_REST_URL).trim().replace(/\/$/, '');
  const rawWs = (env.DELTA_WS_URL || DELTA_INDIA_TESTNET_WS_URL).trim().replace(/\/$/, '');

  if (rawMode !== 'DEMO') {
    return {
      valid: false,
      tradingMode: TRADING_MODE,
      restBaseUrl: DELTA_INDIA_TESTNET_REST_URL,
      wsUrl: DELTA_INDIA_TESTNET_WS_URL,
      reason: `TRADING_MODE="${rawMode}" is rejected. APEX_AI is locked to DEMO read-only mode and will never switch to live production.`,
    };
  }

  if (!isAllowedTestnetUrl(rawRest)) {
    return {
      valid: false,
      tradingMode: TRADING_MODE,
      restBaseUrl: DELTA_INDIA_TESTNET_REST_URL,
      wsUrl: DELTA_INDIA_TESTNET_WS_URL,
      reason: `DELTA_REST_BASE_URL must target Delta Exchange India Testnet (${DELTA_INDIA_TESTNET_REST_URL}). Non-testnet or production URLs are blocked.`,
    };
  }

  if (!isAllowedTestnetUrl(rawWs)) {
    return {
      valid: false,
      tradingMode: TRADING_MODE,
      restBaseUrl: rawRest,
      wsUrl: DELTA_INDIA_TESTNET_WS_URL,
      reason: `DELTA_WS_URL must target Delta Exchange India Testnet (${DELTA_INDIA_TESTNET_WS_URL}). Non-testnet or production URLs are blocked.`,
    };
  }

  return {
    valid: true,
    tradingMode: TRADING_MODE,
    restBaseUrl: rawRest,
    wsUrl: rawWs,
  };
}

export function getAppConfig(): AppConfig {
  // Explicitly enforce DEMO-only mode in this release regardless of external override
  const envMode = (process.env.TRADING_MODE || 'DEMO').toUpperCase();
  if (envMode !== 'DEMO') {
    console.warn('[APEX_AI Config] Non-DEMO TRADING_MODE ignored; system is locked to DEMO mode.');
  }

  const rawRest = (process.env.DELTA_REST_BASE_URL || DELTA_INDIA_TESTNET_REST_URL).replace(/\/$/, '');
  const rawWs = (process.env.DELTA_WS_URL || DELTA_INDIA_TESTNET_WS_URL).replace(/\/$/, '');

  const deltaRestBaseUrl = isAllowedTestnetUrl(rawRest) ? rawRest : DELTA_INDIA_TESTNET_REST_URL;
  const deltaWsUrl = isAllowedTestnetUrl(rawWs) ? rawWs : DELTA_INDIA_TESTNET_WS_URL;

  if (deltaRestBaseUrl !== rawRest || deltaWsUrl !== rawWs) {
    console.warn('[APEX_AI Config] Non-testnet Delta URL rejected; never switching to production.');
  }

  const expectedIp = (process.env.EXPECTED_OUTBOUND_IP || '').trim();

  return {
    port: Number(process.env.PORT || 3000),
    nodeEnv: process.env.NODE_ENV || 'development',
    tradingMode: TRADING_MODE,
    appUrl: (process.env.APP_URL || 'http://localhost:3000').trim(),
    geminiApiKey: resolveServerSecret('GEMINI_API_KEY'),
    deltaRestBaseUrl,
    deltaWsUrl,
    deltaApiKey: resolveServerSecret('DELTA_API_KEY'),
    deltaApiSecret: resolveServerSecret('DELTA_API_SECRET'),
    expectedCloudRunProject: (process.env.GCP_PROJECT_ID || 'hypnic-factor-nlcf1').trim(),
    expectedRegion: (process.env.EXPECTED_CLOUD_RUN_REGION || 'asia-south1').trim(),
    expectedOutboundIp: expectedIp.length > 0 ? expectedIp : null,
  };
}

export function hasDeltaCredentials(config: AppConfig = getAppConfig()): boolean {
  return config.deltaApiKey.length > 0 && config.deltaApiSecret.length > 0;
}

export function hasGeminiKey(config: AppConfig = getAppConfig()): boolean {
  return config.geminiApiKey.length > 0 && config.geminiApiKey !== 'MY_GEMINI_API_KEY';
}

export function hasCredentialVaultEncryptionKey(): boolean {
  return resolveServerSecret('CREDENTIALS_ENCRYPTION_KEY').length > 0;
}
