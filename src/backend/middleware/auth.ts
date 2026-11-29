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

function getFirebaseProjectId(): string | null {
  if (cachedProjectId) return cachedProjectId;
  try {
    const cfgPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf-8')) as { projectId?: string };
      if (parsed.projectId && parsed.projectId !== 'remixed-project-id') {
        cachedProjectId = parsed.projectId;
        return cachedProjectId;
      }
    }
  } catch {
    // Ignore read errors
  }
  return null;
}

function getFirebaseAdminAuth() {
  const projectId = getFirebaseProjectId();
  if (!projectId) return null;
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

// Simple sliding-window in-memory rate limiter per IP
export function createRateLimiter(maxRequests: number, windowMs: number) {
  const buckets = new Map<string, { count: number; resetAt: number }>();

  return (req: Request, res: Response, next: NextFunction) => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const entry = buckets.get(ip);

    if (!entry || entry.resetAt <= now) {
      buckets.set(ip, { count: 1, resetAt: now + windowMs });
      return next();
    }

    if (entry.count >= maxRequests) {
      return res.status(429).json({
        error: 'Too many requests. Please slow down and try again shortly.',
      });
    }

    entry.count += 1;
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

