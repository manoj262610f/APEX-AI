import crypto from 'crypto';

export interface SignedRequestParams {
  apiKey: string;
  apiSecret: string;
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  queryString?: string;
  body?: string;
  timestampSeconds?: string;
}

export function generateDeltaSignature(params: SignedRequestParams): {
  timestamp: string;
  signature: string;
  prehash: string;
} {
  const timestamp = params.timestampSeconds ?? String(Math.floor(Date.now() / 1000));
  const normalizedPath = params.path.startsWith('/') ? params.path : `/${params.path}`;
  const rawQuery = (params.queryString ?? '').trim();
  const query = rawQuery ? (rawQuery.startsWith('?') ? rawQuery : `?${rawQuery}`) : '';
  const body = params.body ?? '';
  const prehash = `${params.method.toUpperCase()}${timestamp}${normalizedPath}${query}${body}`;

  const signature = crypto
    .createHmac('sha256', params.apiSecret)
    .update(prehash, 'utf8')
    .digest('hex');

  return { timestamp, signature, prehash };
}

export function buildDeltaAuthHeaders(params: SignedRequestParams): Record<string, string> {
  const { timestamp, signature } = generateDeltaSignature(params);
  return {
    'api-key': params.apiKey,
    timestamp,
    signature,
    'Content-Type': 'application/json',
    'User-Agent': 'apex-ai-trading-terminal',
  };
}
