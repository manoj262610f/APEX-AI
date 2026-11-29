export type ExchangeErrorCategory =
  | 'AUTH_ERROR'
  | 'MISSING_CREDENTIALS'
  | 'ENVIRONMENT_MISMATCH'
  | 'RATE_LIMIT'
  | 'TIMEOUT'
  | 'NETWORK_ERROR'
  | 'VALIDATION_ERROR'
  | 'EXCHANGE_REJECTED'
  | 'UNAVAILABLE';

export function sanitizeExchangeMessage(text: string, secrets: string[] = []): string {
  let clean = text || '';
  for (const s of secrets) {
    if (s && s.trim().length >= 4) {
      clean = clean.split(s).join('[REDACTED]');
    }
  }
  clean = clean
    .replace(/(api[-_]?key|api[-_]?secret|signature|authorization)\s*[:=]\s*["']?[^\s"',;}]+["']?/gi, '$1=[REDACTED]')
    .slice(0, 400);
  return clean;
}

export class ExchangeApiError extends Error {
  public readonly category: ExchangeErrorCategory;
  public readonly statusCode?: number;
  public readonly retryable: boolean;
  public readonly exchangeCode?: string;
  public readonly clientIp?: string;

  constructor(
    message: string,
    category: ExchangeErrorCategory,
    options: { statusCode?: number; retryable?: boolean; exchangeCode?: string; clientIp?: string } = {}
  ) {
    super(sanitizeExchangeMessage(message));
    this.name = 'ExchangeApiError';
    this.category = category;
    this.statusCode = options.statusCode;
    this.retryable = Boolean(options.retryable);
    this.exchangeCode = options.exchangeCode;
    this.clientIp = options.clientIp;
  }
}

export function classifyHttpError(
  status: number,
  bodyText: string,
  secrets: string[] = []
): ExchangeApiError {
  let exchangeCode: string | undefined;
  let parsedMessage = bodyText;

  let clientIp: string | undefined;

  try {
    const parsed = JSON.parse(bodyText) as {
      error?:
        | string
        | { code?: string; message?: string; context?: { client_ip?: string } };
      message?: string;
    };
    if (typeof parsed.error === 'string') {
      exchangeCode = parsed.error;
      parsedMessage = parsed.message || parsed.error;
    } else if (parsed.error && typeof parsed.error === 'object') {
      exchangeCode = parsed.error.code;
      clientIp = parsed.error.context?.client_ip;
      parsedMessage = parsed.error.message || parsed.message || parsed.error.code || bodyText;
    } else if (parsed.message) {
      parsedMessage = parsed.message;
    }
  } catch {
    // Keep raw text
  }

  parsedMessage = sanitizeExchangeMessage(parsedMessage, secrets);

  if (exchangeCode === 'ip_not_whitelisted_for_api_key') {
    const rawIp = clientIp ? sanitizeExchangeMessage(String(clientIp), secrets).trim() : '';
    const cleanIp = /^[0-9a-fA-F:.]{3,45}$/.test(rawIp) ? rawIp : '';
    const msg = cleanIp
      ? `Delta Exchange India testnet rejected API key because server outbound IP (${cleanIp}) is not whitelisted. Whitelist ${cleanIp} in your Delta Testnet API key permissions.`
      : 'Delta Exchange India testnet rejected API key due to IP whitelist restrictions. Whitelist the server outbound IP in your Delta Testnet API key permissions.';
    return new ExchangeApiError(msg, 'AUTH_ERROR', {
      statusCode: status || 401,
      retryable: false,
      exchangeCode,
      clientIp: cleanIp || undefined,
    });
  }

  const isAuthCode =
    status === 401 ||
    status === 403 ||
    exchangeCode === 'unauthorized' ||
    exchangeCode === 'invalid_api_key' ||
    exchangeCode === 'expired_signature' ||
    exchangeCode === 'bad_signature' ||
    exchangeCode === 'signature_mismatch';

  if (isAuthCode) {
    return new ExchangeApiError(
      `Delta India testnet authentication failed (${parsedMessage}). Verify DELTA_API_KEY and DELTA_API_SECRET belong to Delta Exchange India Testnet.`,
      'AUTH_ERROR',
      {
        statusCode: status,
        retryable: false,
        exchangeCode,
      }
    );
  }

  if (status === 429) {
    return new ExchangeApiError(`Delta rate limit exceeded: ${parsedMessage}`, 'RATE_LIMIT', {
      statusCode: status,
      retryable: true,
      exchangeCode,
    });
  }

  if (status >= 500) {
    return new ExchangeApiError(`Delta upstream error (${status}): ${parsedMessage}`, 'UNAVAILABLE', {
      statusCode: status,
      retryable: true,
      exchangeCode,
    });
  }

  if (status === 400 || status === 422) {
    return new ExchangeApiError(`Delta request rejected: ${parsedMessage}`, 'EXCHANGE_REJECTED', {
      statusCode: status,
      retryable: false,
      exchangeCode,
    });
  }

  return new ExchangeApiError(`Delta HTTP error (${status}): ${parsedMessage}`, 'EXCHANGE_REJECTED', {
    statusCode: status,
    retryable: false,
    exchangeCode,
  });
}

export function classifyUnknownError(err: unknown, secrets: string[] = []): ExchangeApiError {
  if (err instanceof ExchangeApiError) return err;
  if (err instanceof Error) {
    const cleanMsg = sanitizeExchangeMessage(err.message, secrets);
    if (err.name === 'AbortError' || /timeout/i.test(cleanMsg)) {
      return new ExchangeApiError(`Exchange request timeout: ${cleanMsg}`, 'TIMEOUT', {
        retryable: true,
      });
    }
    return new ExchangeApiError(`Exchange network failure: ${cleanMsg}`, 'NETWORK_ERROR', {
      retryable: true,
    });
  }
  return new ExchangeApiError('Unknown exchange communication failure', 'NETWORK_ERROR', {
    retryable: false,
  });
}
