import { isAllowedTestnetUrl } from '../config/env.ts';
import { buildDeltaAuthHeaders } from './auth.ts';
import {
  classifyHttpError,
  classifyUnknownError,
  ExchangeApiError,
  sanitizeExchangeMessage,
} from './errorHandler.ts';

export interface RestClientConfig {
  baseUrl: string;
  apiKey?: string;
  apiSecret?: string;
  timeoutMs?: number;
  maxRetries?: number;
  maxConcurrent?: number;
  minRequestIntervalMs?: number;
  environmentError?: string;
}

export interface RequestOptions {
  query?: Record<string, string | number | boolean | undefined>;
  body?: Record<string, unknown>;
  authenticated?: boolean;
  retryable?: boolean;
  bypassCache?: boolean;
}

export type CircuitScope = 'public_backfill' | 'public_core' | 'private_account';

interface ScopeBreakerState {
  circuitOpenUntil: number;
  consecutiveUpstreamFailures: number;
}

export interface RestClientDiagnostics {
  baseUrl: string;
  totalRequests: number;
  cacheHits: number;
  deduplicatedInFlightHits: number;
  retryAttempts: number;
  rateLimit429Count: number;
  circuitOpenUntil: string | null;
  consecutiveUpstreamFailures: number;
  activeRequests: number;
  queuedRequests: number;
  minRequestIntervalMs: number;
  scopes: {
    public_backfill: { circuitOpenUntil: string | null; consecutiveUpstreamFailures: number };
    public_core: { circuitOpenUntil: string | null; consecutiveUpstreamFailures: number };
    private_account: { circuitOpenUntil: string | null; consecutiveUpstreamFailures: number };
  };
}

export class DeltaRestClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly apiSecret: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly maxConcurrent: number;
  private readonly minRequestIntervalMs: number;
  private readonly environmentError: string | null;

  private rateLimitResetAt = 0;
  private nextDispatchAt = 0;
  private readonly scopeState: Record<CircuitScope, ScopeBreakerState> = {
    public_backfill: { circuitOpenUntil: 0, consecutiveUpstreamFailures: 0 },
    public_core: { circuitOpenUntil: 0, consecutiveUpstreamFailures: 0 },
    private_account: { circuitOpenUntil: 0, consecutiveUpstreamFailures: 0 },
  };
  private activeCount = 0;
  private waitQueue: Array<() => void> = [];

  // Telemetry counters
  private totalRequests = 0;
  private cacheHits = 0;
  private deduplicatedInFlightHits = 0;
  private retryAttempts = 0;
  private rateLimit429Count = 0;

  private readonly inFlightGets = new Map<string, Promise<unknown>>();
  private readonly responseCache = new Map<string, { expiresAt: number; data: unknown }>();

  constructor(config: RestClientConfig) {
    const cleanUrl = config.baseUrl.replace(/\/$/, '');
    if (!isAllowedTestnetUrl(cleanUrl)) {
      throw new ExchangeApiError(
        `Security block: non-testnet Delta REST URL rejected (${cleanUrl}). APEX_AI never connects to production.`,
        'ENVIRONMENT_MISMATCH',
        { statusCode: 403, retryable: false }
      );
    }
    this.baseUrl = cleanUrl;
    this.apiKey = (config.apiKey || '').trim();
    this.apiSecret = (config.apiSecret || '').trim();
    this.timeoutMs = config.timeoutMs ?? 10000;
    this.maxRetries = config.maxRetries ?? 2;
    this.maxConcurrent = Math.max(1, config.maxConcurrent ?? 3);
    this.minRequestIntervalMs = Math.max(0, config.minRequestIntervalMs ?? 55);
    this.environmentError = config.environmentError || null;
  }

  public getBaseUrl(): string {
    return this.baseUrl;
  }

  public getEnvironmentError(): string | null {
    return this.environmentError;
  }

  public hasCredentials(): boolean {
    return this.apiKey.length > 0 && this.apiSecret.length > 0;
  }

  public clearCache(): void {
    this.responseCache.clear();
  }

  private getScope(path: string, authenticated?: boolean): CircuitScope {
    if (authenticated) return 'private_account';
    if (
      path === '/v2/history/candles' ||
      path.startsWith('/v2/l2orderbook') ||
      path.startsWith('/v2/trades')
    ) {
      return 'public_backfill';
    }
    return 'public_core';
  }

  public getDiagnostics(): RestClientDiagnostics {
    const now = Date.now();
    const maxCircuitUntil = Math.max(
      this.scopeState.public_backfill.circuitOpenUntil,
      this.scopeState.public_core.circuitOpenUntil,
      this.scopeState.private_account.circuitOpenUntil
    );
    const maxFailures = Math.max(
      this.scopeState.public_backfill.consecutiveUpstreamFailures,
      this.scopeState.public_core.consecutiveUpstreamFailures,
      this.scopeState.private_account.consecutiveUpstreamFailures
    );
    const fmt = (s: ScopeBreakerState) => ({
      circuitOpenUntil: s.circuitOpenUntil > now ? new Date(s.circuitOpenUntil).toISOString() : null,
      consecutiveUpstreamFailures: s.consecutiveUpstreamFailures,
    });
    return {
      baseUrl: this.baseUrl,
      totalRequests: this.totalRequests,
      cacheHits: this.cacheHits,
      deduplicatedInFlightHits: this.deduplicatedInFlightHits,
      retryAttempts: this.retryAttempts,
      rateLimit429Count: this.rateLimit429Count,
      circuitOpenUntil:
        maxCircuitUntil > now ? new Date(maxCircuitUntil).toISOString() : null,
      consecutiveUpstreamFailures: maxFailures,
      activeRequests: this.activeCount,
      queuedRequests: this.waitQueue.length,
      minRequestIntervalMs: this.minRequestIntervalMs,
      scopes: {
        public_backfill: fmt(this.scopeState.public_backfill),
        public_core: fmt(this.scopeState.public_core),
        private_account: fmt(this.scopeState.private_account),
      },
    };
  }

  private getPublicGetTtlMs(path: string): number {
    if (path === '/v2/products') return 30_000;
    if (path === '/v2/tickers') return 2_500;
    if (path.startsWith('/v2/tickers/')) return 2_000;
    if (path === '/v2/history/candles') return 5_000;
    return 0;
  }

  private async acquireSlot(): Promise<void> {
    if (this.activeCount < this.maxConcurrent) {
      this.activeCount += 1;
    } else {
      await new Promise<void>((resolve) => {
        this.waitQueue.push(resolve);
      });
      this.activeCount += 1;
    }

    if (this.minRequestIntervalMs > 0) {
      const now = Date.now();
      const targetAt = Math.max(now, this.nextDispatchAt);
      this.nextDispatchAt = targetAt + this.minRequestIntervalMs;
      const waitMs = targetAt - now;
      if (waitMs > 0) {
        await new Promise((r) => setTimeout(r, waitMs));
      }
    }
  }

  private releaseSlot(): void {
    this.activeCount = Math.max(0, this.activeCount - 1);
    const next = this.waitQueue.shift();
    if (next) next();
  }

  private computeJitterBackoffMs(attempt: number, minDelayMs = 0): number {
    const base = 400 * Math.pow(2, attempt);
    const jitter = Math.floor(Math.random() * 250);
    return Math.max(minDelayMs, base + jitter);
  }

  private buildQueryString(query?: Record<string, string | number | boolean | undefined>): string {
    if (!query) return '';
    const entries = Object.entries(query).filter(([, v]) => v !== undefined && v !== '');
    if (entries.length === 0) return '';
    const search = new URLSearchParams();
    for (const [k, v] of entries) {
      search.append(k, String(v));
    }
    return `?${search.toString()}`;
  }

  private recordScopeOutcome(scope: CircuitScope, success: boolean, err?: ExchangeApiError): void {
    const state = this.scopeState[scope];
    if (success) {
      state.consecutiveUpstreamFailures = 0;
      state.circuitOpenUntil = 0;
      return;
    }

    const isUpstreamStress =
      err &&
      (err.category === 'RATE_LIMIT' ||
        err.category === 'UNAVAILABLE' ||
        err.category === 'TIMEOUT' ||
        err.category === 'NETWORK_ERROR' ||
        err.statusCode === 429 ||
        (err.statusCode !== undefined && err.statusCode >= 500));

    if (!isUpstreamStress) {
      // Do not trip upstream breaker for 400/401/403 validation or auth configuration errors
      return;
    }

    state.consecutiveUpstreamFailures += 1;
    const threshold = scope === 'public_backfill' ? 6 : 6;
    if (state.consecutiveUpstreamFailures >= threshold) {
      const cooldownMs = scope === 'public_backfill' ? 15_000 : 20_000;
      state.circuitOpenUntil = Date.now() + cooldownMs;
    }
  }

  public async request<T>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    options: RequestOptions = {}
  ): Promise<T> {
    if (options.authenticated && this.environmentError) {
      throw new ExchangeApiError(this.environmentError, 'ENVIRONMENT_MISMATCH', {
        statusCode: 403,
        retryable: false,
      });
    }

    if (options.authenticated && !this.hasCredentials()) {
      throw new ExchangeApiError(
        'Delta Exchange testnet API credentials are not configured (read-only mode active). Set DELTA_API_KEY and DELTA_API_SECRET in server Secrets.',
        'MISSING_CREDENTIALS',
        { statusCode: 401, retryable: false }
      );
    }

    const scope = this.getScope(path, options.authenticated);
    const queryString = this.buildQueryString(options.query);
    const url = `${this.baseUrl}${path}${queryString}`;
    const cacheKey = `${method}:${url}:${Boolean(options.authenticated)}`;
    const ttlMs = method === 'GET' && !options.authenticated && !options.bypassCache ? this.getPublicGetTtlMs(path) : 0;

    if (ttlMs > 0) {
      const cached = this.responseCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        this.cacheHits += 1;
        return cached.data as T;
      }
    }

    // Scoped circuit breaker check on sustained upstream 429 / 5xx failures
    const now = Date.now();
    const breaker = this.scopeState[scope];
    if (breaker.circuitOpenUntil > now) {
      const waitSec = Math.max(1, Math.ceil((breaker.circuitOpenUntil - now) / 1000));
      throw new ExchangeApiError(
        `Delta upstream circuit breaker active (${scope}) after repeated rate-limit/upstream errors. Retrying in ${waitSec}s.`,
        'RATE_LIMIT',
        { statusCode: 429, retryable: false }
      );
    }

    // Coalesce concurrent identical GET requests (in-flight deduplication)
    if (method === 'GET') {
      const existing = this.inFlightGets.get(cacheKey);
      if (existing) {
        this.deduplicatedInFlightHits += 1;
        return (await existing) as T;
      }
    }

    const execute = async (): Promise<T> => {
      this.totalRequests += 1;
      const nowWait = Date.now();
      if (this.rateLimitResetAt > nowWait) {
        const waitMs = Math.min(this.rateLimitResetAt - nowWait, 5000);
        await new Promise((r) => setTimeout(r, waitMs));
      }

      const secrets = [this.apiKey, this.apiSecret];
      const bodyString = options.body ? JSON.stringify(options.body) : '';
      const canRetry = options.retryable ?? method === 'GET';
      const attempts = canRetry ? this.maxRetries + 1 : 1;

      let lastError: ExchangeApiError | null = null;

      await this.acquireSlot();
      try {
        for (let attempt = 0; attempt < attempts; attempt++) {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), this.timeoutMs);

          let response: Response;
          let text: string;
          try {
            const headers: Record<string, string> = options.authenticated
              ? buildDeltaAuthHeaders({
                  apiKey: this.apiKey,
                  apiSecret: this.apiSecret,
                  method,
                  path,
                  queryString,
                  body: bodyString,
                })
              : {
                  'Content-Type': 'application/json',
                  'User-Agent': 'apex-ai-trading-terminal',
                };

            response = await fetch(url, {
              method,
              headers,
              body: method === 'GET' || !bodyString ? undefined : bodyString,
              signal: controller.signal,
            });
            text = await response.text();
          } catch (err) {
            clearTimeout(timer);
            const classified = classifyUnknownError(err, secrets);
            lastError = classified;
            if (canRetry && classified.retryable && attempt < attempts - 1) {
              this.retryAttempts += 1;
              const backoff = this.computeJitterBackoffMs(attempt);
              await new Promise((r) => setTimeout(r, backoff));
              continue;
            }
            this.recordScopeOutcome(scope, false, classified);
            throw classified;
          }

          clearTimeout(timer);

          const retryAfter = response.headers.get('retry-after');
          let retryAfterMs = 0;
          if (response.status === 429) {
            this.rateLimit429Count += 1;
            if (retryAfter) {
              const sec = Number(retryAfter);
              if (Number.isFinite(sec) && sec > 0) {
                retryAfterMs = Math.min(sec * 1000, 15_000);
                this.rateLimitResetAt = Date.now() + retryAfterMs;
              }
            }
          }

          if (!response.ok) {
            const classified = classifyHttpError(response.status, text, secrets);
            lastError = classified;
            if (canRetry && classified.retryable && attempt < attempts - 1) {
              this.retryAttempts += 1;
              const backoff = this.computeJitterBackoffMs(attempt, retryAfterMs);
              await new Promise((r) => setTimeout(r, backoff));
              continue;
            }
            this.recordScopeOutcome(scope, false, classified);
            throw classified;
          }

          let json: {
            success?: boolean;
            result?: T;
            error?: string | { code?: string; message?: string };
          };
          try {
            json = JSON.parse(text) as {
              success?: boolean;
              result?: T;
              error?: string | { code?: string; message?: string };
            };
          } catch {
            const parseErr = new ExchangeApiError(
              'Invalid JSON payload returned by Delta upstream.',
              'UNAVAILABLE',
              { statusCode: 502, retryable: false }
            );
            this.recordScopeOutcome(scope, false, parseErr);
            throw parseErr;
          }

          if (json.success === false) {
            const errMsg =
              typeof json.error === 'string'
                ? json.error
                : json.error?.message || 'Exchange returned success=false';
            const errCode = typeof json.error === 'string' ? json.error : json.error?.code;
            const rejectedErr = new ExchangeApiError(
              sanitizeExchangeMessage(errMsg, secrets),
              'EXCHANGE_REJECTED',
              {
                exchangeCode: errCode,
                retryable: false,
              }
            );
            this.recordScopeOutcome(scope, false, rejectedErr);
            throw rejectedErr;
          }

          this.recordScopeOutcome(scope, true);
          const resolved = (json.result !== undefined ? json.result : json) as T;
          if (ttlMs > 0) {
            this.responseCache.set(cacheKey, {
              expiresAt: Date.now() + ttlMs,
              data: resolved,
            });
            if (this.responseCache.size > 120) {
              const firstKey = this.responseCache.keys().next().value;
              if (firstKey) this.responseCache.delete(firstKey);
            }
          }
          return resolved;
        }
      } finally {
        this.releaseSlot();
      }

      const fallbackErr = lastError || new ExchangeApiError('Exchange request failed', 'NETWORK_ERROR');
      this.recordScopeOutcome(scope, false, fallbackErr);
      throw fallbackErr;
    };

    const promise = execute();
    if (method === 'GET') {
      this.inFlightGets.set(cacheKey, promise);
    }
    try {
      return await promise;
    } finally {
      if (method === 'GET') {
        this.inFlightGets.delete(cacheKey);
      }
    }
  }
}
