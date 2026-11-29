import {
  DELTA_INDIA_TESTNET_REST_URL,
  DELTA_INDIA_TESTNET_WS_URL,
  type ExchangeId,
} from '../../shared/constants/trading.ts';
import type { ExchangeRegistryItem } from '../../shared/types/trading.ts';

export const VERIFIED_EXCHANGE_REGISTRY: Record<ExchangeId, ExchangeRegistryItem> = {
  delta_india_testnet: {
    id: 'delta_india_testnet',
    name: 'Delta Exchange India (Testnet / Demo)',
    shortName: 'Delta India Testnet',
    environment: 'DELTA_INDIA_TESTNET',
    tradingMode: 'DEMO',
    restBaseUrl: DELTA_INDIA_TESTNET_REST_URL,
    wsUrl: DELTA_INDIA_TESTNET_WS_URL,
    verifiedAdapter: true,
    status: 'available',
    description:
      'Official Delta Exchange India DEMO/Testnet perpetual futures adapter using HMAC-SHA256 authentication and real testnet public + private REST/WS feeds.',
    securityGuidance:
      'Generate a Testnet API key from Delta Exchange India Testnet with Read + Trading enabled and Withdrawals DISABLED. Whitelist the server outbound IP shown in Account Diagnostics.',
    capabilities: {
      supportsDemo: true,
      supportsLive: false,
      supportsSpot: false,
      supportsMarginFutures: true,
      supportsPerpetuals: true,
      supportsInverseContracts: true,
      supportsLinearContracts: true,
      supportsPublicWs: true,
      supportsClientOrderId: true,
      supportsReduceOnlyExit: true,
      supportsExchangeNativeBrackets: false,
      supportsLeverageConfig: true,
      supportsAccountIdentity: true,
      supportsPermissionInspection: true,
      supportsWithdrawalPermissionCheck: false,
    },
  },
};

export function listVerifiedExchanges(): ExchangeRegistryItem[] {
  return Object.values(VERIFIED_EXCHANGE_REGISTRY);
}

export function getExchangeMetadata(exchangeId: string): ExchangeRegistryItem | null {
  if (exchangeId in VERIFIED_EXCHANGE_REGISTRY) {
    return VERIFIED_EXCHANGE_REGISTRY[exchangeId as ExchangeId];
  }
  return null;
}
