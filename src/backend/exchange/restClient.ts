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
  environmentError?: string;
}

export interface RequestOptions {
  query?: Record<string, string | number | boolean | undefined>;
  body?: Record<string, unknown>;
  authenticated?: boolean;
  retryable?: boolean;
}

export class DeltaRestClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly apiSecret: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly environmentError: string | null;
  private rateLimitResetAt = 0;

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

    const now = Date.now();
    if (this.rateLimitResetAt > now) {
      const waitMs = Math.min(this.rateLimitResetAt - now, 5000);
      await new Promise((r) => setTimeout(r, waitMs));
    }

    const secrets = [this.apiKey, this.apiSecret];
    const queryString = this.buildQueryString(options.query);
    const bodyString = options.body ? JSON.stringify(options.body) : '';
    const canRetry = options.retryable ?? method === 'GET';
    const attempts = canRetry ? this.maxRetries + 1 : 1;

    let lastError: ExchangeApiError | null = null;

    for (let attempt = 0; attempt < attempts; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);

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

        const url = `${this.baseUrl}${path}${queryString}`;
        const response = await fetch(url, {
          method,
          headers,
          body: method === 'GET' || !bodyString ? undefined : bodyString,
          signal: controller.signal,
        });

        clearTimeout(timer);

        const retryAfter = response.headers.get('retry-after');
        if (response.status === 429 && retryAfter) {
          const sec = Number(retryAfter);
          if (Number.isFinite(sec) && sec > 0) {
            this.rateLimitResetAt = Date.now() + sec * 1000;
          }
        }

        const text = await response.text();
        if (!response.ok) {
          const classified = classifyHttpError(response.status, text, secrets);
          lastError = classified;
          if (canRetry && classified.retryable && attempt < attempts - 1) {
            const backoff = 400 * Math.pow(2, attempt);
            await new Promise((r) => setTimeout(r, backoff));
            continue;
          }
          throw classified;
        }

        const json = JSON.parse(text) as {
          success?: boolean;
          result?: T;
          error?: string | { code?: string; message?: string };
        };
        if (json.success === false) {
          const errMsg =
            typeof json.error === 'string'
              ? json.error
              : json.error?.message || 'Exchange returned success=false';
          const errCode = typeof json.error === 'string' ? json.error : json.error?.code;
          throw new ExchangeApiError(sanitizeExchangeMessage(errMsg, secrets), 'EXCHANGE_REJECTED', {
            exchangeCode: errCode,
            retryable: false,
          });
        }

        return (json.result !== undefined ? json.result : json) as T;
      } catch (err) {
        clearTimeout(timer);
        const classified = classifyUnknownError(err, secrets);
        lastError = classified;
        if (canRetry && classified.retryable && attempt < attempts - 1) {
          const backoff = 400 * Math.pow(2, attempt);
          await new Promise((r) => setTimeout(r, backoff));
          continue;
        }
        throw classified;
      }
    }

    throw lastError || new ExchangeApiError('Exchange request failed', 'NETWORK_ERROR');
  }
}
