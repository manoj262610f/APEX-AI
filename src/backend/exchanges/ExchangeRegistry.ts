import type { ExchangeRegistryItem } from '../../shared/types/trading.ts';
import { getExchangeMetadata, listVerifiedExchanges } from './capabilities.ts';
import { DeltaExchangeAdapter } from './delta/DeltaAdapter.ts';
import type { ExchangeAdapter } from './ExchangeAdapter.ts';

export class ExchangeRegistry {
  public listSupportedExchanges(): ExchangeRegistryItem[] {
    return listVerifiedExchanges();
  }

  public getExchangeDefinition(exchangeId: string): ExchangeRegistryItem | null {
    return getExchangeMetadata(exchangeId);
  }

  public createAdapter(
    exchangeId: string,
    credentials?: { apiKey?: string; apiSecret?: string }
  ): ExchangeAdapter {
    const def = getExchangeMetadata(exchangeId);
    if (!def) {
      throw new Error(
        `Exchange "${exchangeId}" is not implemented or verified in APEX_AI. Only verified Testnet/DEMO adapters may be selected.`
      );
    }

    if (def.id === 'delta_india_testnet') {
      return new DeltaExchangeAdapter({
        apiKey: credentials?.apiKey ?? '',
        apiSecret: credentials?.apiSecret ?? '',
        restBaseUrl: def.restBaseUrl,
        wsUrl: def.wsUrl,
      });
    }

    throw new Error(`No adapter implementation bound for exchange "${exchangeId}".`);
  }
}

export const defaultExchangeRegistry = new ExchangeRegistry();
