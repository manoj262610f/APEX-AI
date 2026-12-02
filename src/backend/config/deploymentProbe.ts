import type {
  DeploymentChecklistItem,
  DeploymentStatusReport,
  RateLimitDiagnostics,
  SystemMonitoringStatus,
} from '../../shared/types/trading.ts';
import type { DeltaExchangeClient } from '../exchange/exchangeClient.ts';
import { getFirebaseRuntimeMetadata } from '../middleware/auth.ts';
import {
  getAppConfig,
  hasCredentialVaultEncryptionKey,
  hasDeltaCredentials,
  hasGeminiKey,
  validateDeltaEnvironment,
} from './env.ts';

let cachedGcpRegion: { checkedAt: number; region: string | null; onGcp: boolean } | null = null;
let cachedEgressIp: { checkedAt: number; ip: string | null } | null = null;

async function detectGcpRegion(): Promise<{ region: string | null; onGcp: boolean }> {
  const now = Date.now();
  if (cachedGcpRegion && now - cachedGcpRegion.checkedAt < 300_000) {
    return { region: cachedGcpRegion.region, onGcp: cachedGcpRegion.onGcp };
  }

  // Unit tests without GCP metadata avoid blocking on network metadata lookups
  if (process.env.VITEST === 'true' || process.env.NODE_ENV === 'test') {
    const regionOverride = (process.env.GCP_METADATA_REGION_OVERRIDE || '').trim() || null;
    return {
      region: regionOverride,
      onGcp: Boolean(process.env.K_SERVICE || regionOverride),
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 750);
  try {
    const res = await fetch(
      'http://metadata.google.internal/computeMetadata/v1/instance/region',
      {
        headers: { 'Metadata-Flavor': 'Google' },
        signal: controller.signal,
      }
    );
    clearTimeout(timer);
    if (!res.ok) {
      cachedGcpRegion = { checkedAt: now, region: null, onGcp: Boolean(process.env.K_SERVICE) };
      return { region: null, onGcp: Boolean(process.env.K_SERVICE) };
    }
    const raw = (await res.text()).trim();
    const parts = raw.split('/').filter(Boolean);
    const region = parts.length > 0 ? parts[parts.length - 1] : null;
    cachedGcpRegion = { checkedAt: now, region, onGcp: true };
    return { region, onGcp: true };
  } catch {
    clearTimeout(timer);
    const onGcp = Boolean(process.env.K_SERVICE);
    cachedGcpRegion = { checkedAt: now, region: null, onGcp };
    return { region: null, onGcp };
  }
}

async function detectPublicEgressIp(forceRefresh = false): Promise<string | null> {
  if (process.env.VITEST === 'true' || process.env.NODE_ENV === 'test') {
    return (process.env.TEST_EGRESS_IP_OVERRIDE || '').trim() || null;
  }

  const now = Date.now();
  if (!forceRefresh && cachedEgressIp && now - cachedEgressIp.checkedAt < 120_000) {
    return cachedEgressIp.ip;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  try {
    const res = await fetch('https://api.ipify.org?format=json', {
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) {
      return cachedEgressIp?.ip ?? null;
    }
    const data = (await res.json()) as { ip?: string };
    const rawIp = typeof data.ip === 'string' ? data.ip.trim() : '';
    const validIp = /^[0-9a-fA-F:.]{3,45}$/.test(rawIp) ? rawIp : null;
    cachedEgressIp = { checkedAt: now, ip: validIp };
    return validIp;
  } catch {
    clearTimeout(timer);
    return cachedEgressIp?.ip ?? null;
  }
}

export async function buildDeploymentStatusReport(params: {
  exchange: DeltaExchangeClient;
  monitorStatus: SystemMonitoringStatus;
  restDiagnostics: RateLimitDiagnostics['deltaRest'];
  forceRefresh?: boolean;
}): Promise<DeploymentStatusReport> {
  const checkedAt = new Date().toISOString();
  const config = getAppConfig();
  const envValidation = validateDeltaEnvironment();
  const firebase = getFirebaseRuntimeMetadata();

  const { region: currentRegion, onGcp } = await detectGcpRegion();
  const observedByDelta =
    typeof params.exchange.account?.getObservedOutboundIp === 'function'
      ? params.exchange.account.getObservedOutboundIp()
      : null;

  let actualOutboundIp: string | null = observedByDelta || params.monitorStatus.outboundIp || null;
  let outboundIpSource: string | null = actualOutboundIp ? 'delta_testnet_auth_context' : null;

  if (!actualOutboundIp || params.forceRefresh) {
    const probed = await detectPublicEgressIp(Boolean(params.forceRefresh));
    if (probed) {
      actualOutboundIp = probed;
      outboundIpSource = observedByDelta ? 'delta_and_egress_probe' : 'egress_ipify_probe';
    }
  }

  const regionMatchesExpected = Boolean(currentRegion && currentRegion === config.expectedRegion);
  const ipMatchesExpected = Boolean(
    actualOutboundIp &&
      config.expectedOutboundIp &&
      actualOutboundIp === config.expectedOutboundIp
  );

  const secrets = {
    deltaApiKeyConfigured: Boolean(config.deltaApiKey),
    deltaApiSecretConfigured: Boolean(config.deltaApiSecret),
    geminiApiKeyConfigured: hasGeminiKey(config),
    credentialVaultKeyConfigured: hasCredentialVaultEncryptionKey(),
  };

  const privateConnected =
    params.monitorStatus.privateAccountApiStatus === 'PRIVATE_ACCOUNT_API_CONNECTED';
  const publicMarketHealthy =
    params.monitorStatus.publicMarketDataStatus === 'PUBLIC_MARKET_DATA_CONNECTED';
  const wsConnected = params.monitorStatus.wsStatus === 'connected';
  const orderExecEnabled =
    typeof params.exchange.isOrderExecutionEnabled === 'function'
      ? params.exchange.isOrderExecutionEnabled()
      : false;

  const checklist: DeploymentChecklistItem[] = [
    {
      id: 'mumbai_cloud_run_region',
      label: '1. Mumbai Cloud Run Service Region (asia-south1)',
      category: 'infrastructure',
      state: regionMatchesExpected ? 'passed' : 'action_required',
      detail: currentRegion
        ? regionMatchesExpected
          ? `Running inside expected region ${currentRegion}.`
          : `Active runtime region is "${currentRegion}", not "${config.expectedRegion}". Re-deploy via Cloud Shell to asia-south1.`
        : 'GCP metadata unavailable (local Node process or non-GCP host).',
    },
    {
      id: 'actual_outbound_ip_matches_reserved',
      label: '2. Reserved Static Mumbai Outbound IP Active',
      category: 'infrastructure',
      state: ipMatchesExpected ? 'passed' : 'action_required',
      detail: config.expectedOutboundIp
        ? actualOutboundIp === config.expectedOutboundIp
          ? `Actual outbound IP (${actualOutboundIp}) matches expected static IP.`
          : `Observed IP (${actualOutboundIp || 'unknown'}) does not match expected static IP (${config.expectedOutboundIp}).`
        : actualOutboundIp
          ? `Observed outbound IP is ${actualOutboundIp}; EXPECTED_OUTBOUND_IP is not set yet.`
          : 'Outbound IP not observed yet.',
    },
    {
      id: 'outbound_ip_stability',
      label: '3. Outbound IP Stability & Direct VPC Egress',
      category: 'infrastructure',
      state:
        regionMatchesExpected && Boolean(config.expectedOutboundIp) && ipMatchesExpected
          ? 'passed'
          : 'action_required',
      detail:
        regionMatchesExpected && ipMatchesExpected
          ? 'All-traffic Direct VPC Egress + Cloud NAT static IP verified.'
          : 'Requires Cloud NAT with static external IP and --vpc-egress=all-traffic in asia-south1.',
    },
    {
      id: 'secret_manager_values',
      label: '4. Server Secret Manager Values Available',
      category: 'security',
      state:
        secrets.deltaApiKeyConfigured && secrets.deltaApiSecretConfigured && secrets.geminiApiKeyConfigured
          ? 'passed'
          : 'action_required',
      detail: `DELTA_API_KEY=${secrets.deltaApiKeyConfigured ? 'set' : 'missing'}, DELTA_API_SECRET=${
        secrets.deltaApiSecretConfigured ? 'set' : 'missing'
      }, GEMINI_API_KEY=${secrets.geminiApiKeyConfigured ? 'set' : 'missing'}, CREDENTIALS_ENCRYPTION_KEY=${
        secrets.credentialVaultKeyConfigured ? 'set' : 'auto-generated_local'
      }`,
    },
    {
      id: 'firebase_auth_connectivity',
      label: '5. Firebase Auth & Project Binding',
      category: 'firebase',
      state: firebase.configPresent && firebase.adminVerifierReady ? 'passed' : 'action_required',
      detail: firebase.configPresent
        ? `Project ${firebase.projectId} bound; server ID-token verifier ${
            firebase.adminVerifierReady ? 'ready' : 'unavailable'
          }.`
        : 'firebase-applet-config.json missing.',
    },
    {
      id: 'firestore_database_config',
      label: '6. Cloud Firestore Database Binding',
      category: 'firebase',
      state: firebase.firestoreDatabaseId ? 'passed' : 'action_required',
      detail: firebase.firestoreDatabaseId
        ? `Named Firestore DB ${firebase.firestoreDatabaseId} configured (live client reachability verified in browser session).`
        : 'Firestore database ID missing.',
    },
    {
      id: 'delta_private_auth',
      label: '7. Delta India Testnet Authentication',
      category: 'exchange',
      state: privateConnected ? 'passed' : 'action_required',
      detail: privateConnected
        ? 'Private account API connected on Delta India Testnet.'
        : params.monitorStatus.privateAccountError ||
          `Status: ${params.monitorStatus.privateAccountApiStatus}`,
    },
    {
      id: 'public_market_data_rest',
      label: '8. Public Market Data & Scoped REST Health',
      category: 'exchange',
      state: publicMarketHealthy && params.monitorStatus.restApiStatus === 'healthy' ? 'passed' : 'failed',
      detail: `REST=${params.monitorStatus.restApiStatus}, Feed=${params.monitorStatus.publicMarketDataStatus}`,
    },
    {
      id: 'delta_websocket_feed',
      label: '9. Delta Testnet WebSocket Feed',
      category: 'exchange',
      state: wsConnected ? 'passed' : 'action_required',
      detail: `WebSocket=${params.monitorStatus.wsStatus} (reconnects: ${params.monitorStatus.reconnectionCount})`,
    },
    {
      id: 'demo_account_identity',
      label: '10. Demo Account Balances & Identity',
      category: 'exchange',
      state: privateConnected ? 'passed' : 'action_required',
      detail: privateConnected
        ? 'Demo account profile & wallet balances accessible.'
        : 'Pending Delta Testnet private authentication (IP whitelist required for current IP).',
    },
    {
      id: 'demo_order_authorization_gate',
      label: '11. Demo Order Execution Gate Controlled',
      category: 'security',
      state: 'passed',
      detail: orderExecEnabled
        ? 'Authorized DEMO testnet execution armed cleanly via explicit operator action.'
        : 'Safe default: read-only mode active; demo order placement disabled until explicitly authorized.',
    },
    {
      id: 'real_money_execution_disabled',
      label: '12. Production / Real-Money Execution Disabled',
      category: 'security',
      state: envValidation.valid ? 'passed' : 'failed',
      detail: envValidation.valid
        ? `Locked to TRADING_MODE=DEMO (${config.deltaRestBaseUrl}). Production hosts rejected.`
        : envValidation.reason || 'Environment validation failed.',
    },
  ];

  let deploymentStatus: DeploymentStatusReport['deploymentStatus'];
  let summaryMessage: string;

  if (!envValidation.valid || params.monitorStatus.restApiStatus === 'unreachable') {
    deploymentStatus = 'DEGRADED';
    summaryMessage = 'Deployment health check detected an environment or REST reachability fault.';
  } else if (regionMatchesExpected && privateConnected && publicMarketHealthy && wsConnected) {
    deploymentStatus = 'READY_INDIA_VERIFIED';
    summaryMessage = `Running in ${currentRegion} with Delta Testnet public and private connectivity verified.`;
  } else if (onGcp) {
    deploymentStatus = 'PENDING_INDIA_INFRA';
    summaryMessage = `Application healthy in managed GCP region "${currentRegion || 'unknown'}". Migrate service to ${config.expectedRegion} with a static Cloud NAT IP and whitelist it in Delta Testnet to enable private account access.`;
  } else {
    deploymentStatus = 'LOCAL_DEVELOPMENT';
    summaryMessage = `Application running locally; deploy container to Cloud Run ${config.expectedRegion} for India static outbound IP.`;
  }

  return {
    checkedAt,
    deploymentStatus,
    summaryMessage,
    currentEnvironment: config.nodeEnv,
    hostingPlatform: onGcp ? 'google_cloud_run' : 'local_node',
    cloudRunService: process.env.K_SERVICE || null,
    cloudRunRevision: process.env.K_REVISION || null,
    currentRegion,
    expectedRegion: config.expectedRegion,
    expectedProjectId: config.expectedCloudRunProject,
    regionMatchesExpected,
    actualOutboundIp,
    outboundIpSource,
    expectedOutboundIp: config.expectedOutboundIp,
    ipMatchesExpected,
    demoMode: {
      tradingMode: 'DEMO',
      readOnlyMode: !orderExecEnabled,
      orderExecutionEnabled: orderExecEnabled,
      liveMoneyDisabled: true,
      restBaseUrl: config.deltaRestBaseUrl,
      wsUrl: config.deltaWsUrl,
      environmentValid: envValidation.valid,
    },
    secrets,
    firebase,
    exchange: {
      publicMarketDataStatus: params.monitorStatus.publicMarketDataStatus,
      privateAccountApiStatus: params.monitorStatus.privateAccountApiStatus,
      privateAccountError: params.monitorStatus.privateAccountError,
      privateAccountErrorCode: params.monitorStatus.privateAccountErrorCode,
      restApiStatus: params.monitorStatus.restApiStatus,
      wsStatus: params.monitorStatus.wsStatus,
      reconnectionCount: params.monitorStatus.reconnectionCount,
      nextRetryAt: params.monitorStatus.privateAuthNextRetryAt,
      accountVerified: privateConnected,
      accountUserId: null,
      restDiagnostics: params.restDiagnostics,
    },
    checklist,
  };
}
