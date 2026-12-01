import { auth } from './firebase.ts';

const ACTIVE_ACCOUNT_KEY = 'apex_active_account_id';
const listeners = new Set<(accountId: string | null) => void>();
const inFlightGets = new Map<string, Promise<unknown>>();

export function getActiveAccountId(): string | null {
  try {
    const val = window.sessionStorage.getItem(ACTIVE_ACCOUNT_KEY);
    return val && val.trim() ? val.trim() : null;
  } catch {
    return null;
  }
}

export function setActiveAccountId(accountId: string | null): void {
  const normalized = accountId && accountId.trim() ? accountId.trim() : null;
  const previous = getActiveAccountId();
  if (previous === normalized) {
    return;
  }
  try {
    if (normalized) {
      window.sessionStorage.setItem(ACTIVE_ACCOUNT_KEY, normalized);
    } else {
      window.sessionStorage.removeItem(ACTIVE_ACCOUNT_KEY);
    }
  } catch {
    // Ignore storage unavailability
  }
  for (const cb of listeners) {
    cb(normalized);
  }
}

export function subscribeActiveAccountChange(
  cb: (accountId: string | null) => void
): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

async function getAuthHeaders(): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  const accountId = getActiveAccountId();
  if (accountId) {
    headers['X-Apex-Account-Id'] = accountId;
  }
  const user = auth.currentUser;
  if (user) {
    try {
      const token = await user.getIdToken();
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
    } catch {
      // Proceed without Authorization header if token refresh temporarily fails
    }
  }
  return headers;
}

async function parseApiResponse<T>(res: Response, path: string): Promise<T> {
  const contentType = res.headers.get('content-type') || '';
  if (!res.ok) {
    const errBody = contentType.includes('application/json')
      ? await res.json().catch(() => ({}))
      : {};
    const retryAfter = res.headers.get('Retry-After');
    const baseMsg =
      (errBody as { error?: string })?.error || `Request failed (${res.status})`;
    const msg =
      res.status === 429 && retryAfter && !baseMsg.includes(retryAfter)
        ? `${baseMsg} (retry in ${retryAfter}s)`
        : baseMsg;
    const err = new Error(msg) as Error & { payload?: unknown; status?: number };
    err.payload = errBody;
    err.status = res.status;
    throw err;
  }

  let data: unknown;
  try {
    data = await res.json();
  } catch {
    throw new Error(`Invalid non-JSON response received from /api${path}`);
  }
  if (!data || typeof data !== 'object') {
    throw new Error(`Unexpected response payload from /api${path}`);
  }
  return data as T;
}

export async function apiGet<T>(path: string): Promise<T> {
  const accountKey = getActiveAccountId() || 'default';
  const uidKey = auth.currentUser?.uid || 'anon';
  const dedupKey = `${uidKey}:${accountKey}:${path}`;
  const existing = inFlightGets.get(dedupKey);
  if (existing) {
    return (await existing) as T;
  }

  const run = (async () => {
    const headers = await getAuthHeaders();
    const res = await fetch(`/api${path}`, {
      method: 'GET',
      headers,
    });
    return parseApiResponse<T>(res, path);
  })();

  inFlightGets.set(dedupKey, run);
  try {
    return await run;
  } finally {
    inFlightGets.delete(dedupKey);
  }
}

export async function apiPost<T>(path: string, body?: unknown): Promise<T> {
  const headers = await getAuthHeaders();
  const res = await fetch(`/api${path}`, {
    method: 'POST',
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return parseApiResponse<T>(res, path);
}

export async function apiDelete<T>(path: string): Promise<T> {
  const headers = await getAuthHeaders();
  const res = await fetch(`/api${path}`, {
    method: 'DELETE',
    headers,
  });
  return parseApiResponse<T>(res, path);
}
