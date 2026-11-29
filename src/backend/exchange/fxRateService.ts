import type { FxRateQuote } from '../../shared/types/trading.ts';

export interface FxRateServiceOptions {
  cacheTtlMs?: number;
  maxStaleMs?: number;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
}

const DEFAULT_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const DEFAULT_MAX_STALE_MS = 60 * 60 * 1000; // 1 hour

export class FxRateService {
  private readonly cacheTtlMs: number;
  private readonly maxStaleMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly nowMs: () => number;
  private cachedQuote: FxRateQuote | null = null;
  private cachedAtMs = 0;

  constructor(options: FxRateServiceOptions = {}) {
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.maxStaleMs = options.maxStaleMs ?? DEFAULT_MAX_STALE_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  public getCachedQuote(): FxRateQuote | null {
    if (!this.cachedQuote) return null;
    const age = Math.max(0, this.nowMs() - this.cachedAtMs);
    return {
      ...this.cachedQuote,
      staleAgeMs: age,
      isStale: age > this.maxStaleMs,
    };
  }

  public async getUsdToInrRate(forceRefresh = false): Promise<FxRateQuote> {
    const now = this.nowMs();
    if (!forceRefresh && this.cachedQuote && now - this.cachedAtMs < this.cacheTtlMs) {
      return {
        ...this.cachedQuote,
        staleAgeMs: Math.max(0, now - this.cachedAtMs),
        isStale: false,
      };
    }

    const providers: Array<{ url: string; source: string; parse: (json: unknown) => number | null }> = [
      {
        url: 'https://open.er-api.com/v6/latest/USD',
        source: 'open.er-api.com',
        parse: (json) => {
          const obj = json as { result?: string; rates?: { INR?: unknown } };
          if (obj?.result === 'success' && typeof obj?.rates?.INR === 'number' && obj.rates.INR > 10) {
            return obj.rates.INR;
          }
          return null;
        },
      },
      {
        url: 'https://api.frankfurter.app/latest?from=USD&to=INR',
        source: 'frankfurter.app',
        parse: (json) => {
          const obj = json as { rates?: { INR?: unknown } };
          if (typeof obj?.rates?.INR === 'number' && obj.rates.INR > 10) {
            return obj.rates.INR;
          }
          return null;
        },
      },
    ];

    const errors: string[] = [];
    for (const provider of providers) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5000);
        if (typeof timer.unref === 'function') timer.unref();
        const res = await this.fetchImpl(provider.url, {
          method: 'GET',
          signal: controller.signal,
          headers: { Accept: 'application/json' },
        });
        clearTimeout(timer);
        if (!res.ok) {
          errors.push(`${provider.source}: HTTP ${res.status}`);
          continue;
        }
        const json = await res.json();
        const rate = provider.parse(json);
        if (rate !== null && Number.isFinite(rate) && rate > 10 && rate < 500) {
          const quote: FxRateQuote = {
            base: 'USD',
            quote: 'INR',
            rate: Number(rate.toFixed(4)),
            source: provider.source,
            verified: true,
            fetchedAt: new Date(now).toISOString(),
            staleAgeMs: 0,
            isStale: false,
          };
          this.cachedQuote = quote;
          this.cachedAtMs = now;
          return quote;
        }
        errors.push(`${provider.source}: invalid INR payload`);
      } catch (err) {
        errors.push(`${provider.source}: ${err instanceof Error ? err.message : 'fetch error'}`);
      }
    }

    if (this.cachedQuote) {
      const age = Math.max(0, now - this.cachedAtMs);
      const isStale = age > this.maxStaleMs;
      return {
        ...this.cachedQuote,
        staleAgeMs: age,
        isStale,
        verified: !isStale,
        warning: isStale
          ? `FX rate is stale (${Math.round(age / 60000)}m old); live refresh failed (${errors.join('; ')}).`
          : `Using cached FX rate due to transient refresh issue (${errors.join('; ')}).`,
      };
    }

    return {
      base: 'USD',
      quote: 'INR',
      rate: 0,
      source: 'unavailable',
      verified: false,
      fetchedAt: new Date(now).toISOString(),
      staleAgeMs: Number.MAX_SAFE_INTEGER,
      isStale: true,
      warning: `Verified live USD/INR FX rate unavailable (${errors.join('; ')}).`,
    };
  }
}
