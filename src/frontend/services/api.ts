import { auth } from './firebase.ts';

const ACTIVE_ACCOUNT_KEY = 'apex_active_account_id';
const listeners = new Set<(accountId: string | null) => void>();

export function getActiveAccountId(): string | null {
  try {
    const val = window.sessionStorage.getItem(ACTIVE_ACCOUNT_KEY);
    return val && val.trim() ? val.trim() : null;
  } catch {
    return null;
  }
}

export function setActiveAccountId(accountId: string | null): void {
  try {
    if (accountId && accountId.trim()) {
      window.sessionStorage.setItem(ACTIVE_ACCOUNT_KEY, accountId.trim());
    } else {
      window.sessionStorage.removeItem(ACTIVE_ACCOUNT_KEY);
    }
  } catch {
    // Ignore storage unavailability
  }
  const normalized = accountId && accountId.trim() ? accountId.trim() : null;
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
    const err = new Error(
      (errBody as { error?: string })?.error || `Request failed (${res.status})`
    ) as Error & { payload?: unknown };
    err.payload = errBody;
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
  const headers = await getAuthHeaders();
  const res = await fetch(`/api${path}`, {
    method: 'GET',
    headers,
  });
  return parseApiResponse<T>(res, path);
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
