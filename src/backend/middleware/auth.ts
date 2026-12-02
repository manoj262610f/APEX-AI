import type { NextFunction, Request, Response } from 'express';
import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import fs from 'fs';
import path from 'path';

export interface AuthenticatedOperator {
  uid: string;
  email?: string;
  emailVerified: boolean;
}

export interface RequestWithOperator extends Request {
  operator?: AuthenticatedOperator;
}

let cachedProjectId: string | null = null;

export interface FirebaseRuntimeMetadata {
  projectId: string | null;
  firestoreDatabaseId: string | null;
  authDomain: string | null;
  configPresent: boolean;
  adminVerifierReady: boolean;
}

export function getFirebaseRuntimeMetadata(): FirebaseRuntimeMetadata {
  try {
    const cfgPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf-8')) as {
        projectId?: string;
        firestoreDatabaseId?: string;
        authDomain?: string;
      };
      const projectId =
        parsed.projectId && parsed.projectId !== 'remixed-project-id' ? parsed.projectId : null;
      if (projectId) {
        cachedProjectId = projectId;
      }
      const adminReady = Boolean(projectId && getFirebaseAdminAuth());
      return {
        projectId,
        firestoreDatabaseId: parsed.firestoreDatabaseId || null,
        authDomain: parsed.authDomain || null,
        configPresent: Boolean(projectId),
        adminVerifierReady: adminReady,
      };
    }
  } catch {
    // Ignore read/parse errors safely
  }
  return {
    projectId: cachedProjectId,
    firestoreDatabaseId: null,
    authDomain: null,
    configPresent: false,
    adminVerifierReady: false,
  };
}

function getFirebaseProjectId(): string | null {
  if (cachedProjectId) return cachedProjectId;
  return getFirebaseRuntimeMetadata().projectId;
}

function getFirebaseAdminAuth() {
  const projectId = cachedProjectId || (() => {
    try {
      const cfgPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
      if (!fs.existsSync(cfgPath)) return null;
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf-8')) as { projectId?: string };
      return parsed.projectId && parsed.projectId !== 'remixed-project-id' ? parsed.projectId : null;
    } catch {
      return null;
    }
  })();
  if (!projectId) return null;
  cachedProjectId = projectId;
  const app = getApps().length ? getApp() : initializeApp({ projectId });
  return getAuth(app);
}

export async function verifyBearerToken(
  authHeader: string | undefined,
  customVerifier?: (token: string) => Promise<AuthenticatedOperator>
): Promise<AuthenticatedOperator | null> {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return null;
  }
  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) return null;

  if (customVerifier) {
    return customVerifier(token);
  }

  const adminAuth = getFirebaseAdminAuth();
  if (!adminAuth) return null;
  const decoded = await adminAuth.verifyIdToken(token);
  return {
    uid: decoded.uid,
    email: decoded.email,
    emailVerified: Boolean(decoded.email_verified),
  };
}

export function requireOperatorAuth(
  customVerifier?: (token: string) => Promise<AuthenticatedOperator>
) {
  return async (req: RequestWithOperator, res: Response, next: NextFunction) => {
    try {
      const operator = await verifyBearerToken(req.headers.authorization, customVerifier);
      if (!operator) {
        return res.status(401).json({
          error: 'Authentication required. Sign in with Google to authorize operator actions.',
        });
      }
      const allowedEmail = (process.env.AUTHORIZED_OPERATOR_EMAIL || '').trim().toLowerCase();
      if (allowedEmail && operator.email?.toLowerCase() !== allowedEmail) {
        return res.status(403).json({
          error: 'Access denied: signed-in Google account is not authorized for this deployment.',
        });
      }
      req.operator = operator;
      return next();
    } catch {
      return res.status(401).json({
        error: 'Invalid or expired authentication token.',
      });
    }
  };
}

export function attachOptionalOperator(
  customVerifier?: (token: string) => Promise<AuthenticatedOperator>
) {
  return async (req: RequestWithOperator, _res: Response, next: NextFunction) => {
    try {
      const operator = await verifyBearerToken(req.headers.authorization, customVerifier);
      if (operator) {
        const allowedEmail = (process.env.AUTHORIZED_OPERATOR_EMAIL || '').trim().toLowerCase();
        if (!allowedEmail || operator.email?.toLowerCase() === allowedEmail) {
          req.operator = operator;
        }
      }
    } catch {
      // Ignore invalid optional token on public read routes
    }
    return next();
  };
}

export interface RateLimiterMetrics {
  windowMs: number;
  maxReadRequests: number;
  maxWriteRequests: number;
  totalAllowed: number;
  totalRejected429: number;
  activeBuckets: number;
  lastRejectedAt: string | null;
}

const limiterMetrics: RateLimiterMetrics = {
  windowMs: 60_000,
  maxReadRequests: 600,
  maxWriteRequests: 140,
  totalAllowed: 0,
  totalRejected429: 0,
  activeBuckets: 0,
  lastRejectedAt: null,
};

export function getRateLimiterMetrics(): RateLimiterMetrics {
  return { ...limiterMetrics };
}

// Sliding-window in-memory rate limiter per IP with read/write separation & standard Retry-After headers
export function createRateLimiter(
  maxRequests = 600,
  windowMs = 60_000,
  options: { maxWriteRequests?: number } = {}
) {
  const maxWrite = options.maxWriteRequests ?? Math.max(60, Math.floor(maxRequests / 4));
  limiterMetrics.windowMs = windowMs;
  limiterMetrics.maxReadRequests = maxRequests;
  limiterMetrics.maxWriteRequests = maxWrite;

  const buckets = new Map<string, { count: number; resetAt: number }>();

  return (req: Request, res: Response, next: NextFunction) => {
    // Health probes should remain readable even during bursts
    if (req.method === 'GET' && req.path === '/health') {
      return next();
    }

    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const isRead = req.method === 'GET' || req.method === 'HEAD';
    const key = `${ip}:${isRead ? 'R' : 'W'}`;
    const limit = isRead ? maxRequests : maxWrite;
    const now = Date.now();

    if (buckets.size > 500) {
      for (const [k, b] of buckets.entries()) {
        if (b.resetAt <= now) buckets.delete(k);
      }
    }

    let entry = buckets.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 1, resetAt: now + windowMs };
      buckets.set(key, entry);
      limiterMetrics.totalAllowed += 1;
      limiterMetrics.activeBuckets = buckets.size;
      res.setHeader('X-RateLimit-Limit', String(limit));
      res.setHeader('X-RateLimit-Remaining', String(Math.max(0, limit - 1)));
      res.setHeader('X-RateLimit-Reset', String(Math.ceil(entry.resetAt / 1000)));
      return next();
    }

    if (entry.count >= limit) {
      const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      limiterMetrics.totalRejected429 += 1;
      limiterMetrics.activeBuckets = buckets.size;
      limiterMetrics.lastRejectedAt = new Date(now).toISOString();
      res.setHeader('Retry-After', String(retryAfterSec));
      res.setHeader('X-RateLimit-Limit', String(limit));
      res.setHeader('X-RateLimit-Remaining', '0');
      res.setHeader('X-RateLimit-Reset', String(Math.ceil(entry.resetAt / 1000)));
      return res.status(429).json({
        error: `Too many requests. Please slow down and try again in ${retryAfterSec}s.`,
        retryAfterSeconds: retryAfterSec,
      });
    }

    entry.count += 1;
    limiterMetrics.totalAllowed += 1;
    limiterMetrics.activeBuckets = buckets.size;
    res.setHeader('X-RateLimit-Limit', String(limit));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, limit - entry.count)));
    res.setHeader('X-RateLimit-Reset', String(Math.ceil(entry.resetAt / 1000)));
    return next();
  };
}

export function createCorsMiddleware(allowedOrigins: string[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    const forwardedHost = (req.headers['x-forwarded-host'] as string | undefined) || req.headers.host;
    const isSameHostOrigin =
      Boolean(origin && forwardedHost) &&
      (origin === `https://${forwardedHost}` || origin === `http://${forwardedHost}`);
    if (
      origin &&
      (isSameHostOrigin ||
        allowedOrigins.includes(origin) ||
        origin.startsWith('http://localhost:') ||
        origin.startsWith('http://127.0.0.1:'))
    ) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Apex-Account-Id');
    if (req.method === 'OPTIONS') {
      return res.status(204).end();
    }
    return next();
  };
}

