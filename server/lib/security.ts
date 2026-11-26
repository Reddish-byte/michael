import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { config } from '../config';
import type { Db } from './db';

export const hmac = (v: string) => crypto.createHmac('sha256', config.sessionSecret).update(v).digest('hex');
export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
export const sha256 = (v: string | Buffer) => crypto.createHash('sha256').update(v).digest('hex');
export const otpCode = () => String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
export const safeEqual = (a: string, b: string) => {
  const A = Buffer.from(a), B = Buffer.from(b);
  return A.length === B.length && crypto.timingSafeEqual(A, B);
};

export type AuthUser = { id: string; email: string; name: string | null; role: 'client' | 'admin' };
declare global { namespace Express { interface Request { user?: AuthUser; sessionId?: string } } }

export const COOKIE = 'cs_session';
export const SESSION_DAYS = 14;

export function parseCookies(h?: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (h ?? '').split(';')) {
    const i = part.indexOf('='); if (i < 0) continue;
    try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* ignore */ }
  }
  return out;
}

export function setSessionCookie(res: Response, token: string) {
  res.setHeader('Set-Cookie', `${COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${config.isProd ? '; Secure' : ''}`);
}
export function clearSessionCookie(res: Response) {
  res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${config.isProd ? '; Secure' : ''}`);
}

export async function createSession(db: Db, userId: string, req: Request, res: Response) {
  const token = randomToken(32);
  await db.query(`insert into sessions (user_id, token_hash, expires_at, ip, user_agent) values ($1,$2, now() + ($3 || ' days')::interval, $4, $5)`,
    [userId, hmac(token), String(SESSION_DAYS), req.ip ?? null, (req.headers['user-agent'] ?? '').toString().slice(0, 300)]);
  setSessionCookie(res, token);
}

export function sessionMiddleware(db: Db) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    try {
      const tok = parseCookies(req.headers.cookie)[COOKIE];
      if (tok) {
        const row = await db.one<any>(
          `select s.id as sid, u.id, u.email, u.name, u.role from sessions s join users u on u.id = s.user_id
           where s.token_hash = $1 and s.expires_at > now()`, [hmac(tok)]);
        if (row) { req.user = { id: row.id, email: row.email, name: row.name, role: row.role }; req.sessionId = row.sid; }
      }
      next();
    } catch (e) { next(e); }
  };
}

export const requireAuth = (req: Request, res: Response, next: NextFunction) =>
  req.user ? next() : res.status(401).json({ error: 'Sign in required' });
export const requireAdmin = (req: Request, res: Response, next: NextFunction) =>
  !req.user ? res.status(401).json({ error: 'Sign in required' }) : req.user.role !== 'admin' ? res.status(403).json({ error: 'Forbidden' }) : next();

/**
 * CSRF defence for state-changing requests (on top of SameSite=Lax). A request is allowed when its Origin is:
 *  - the configured APP_URL, or
 *  - the same host the request was addressed to (true same-origin — an attacker's page can never match this), or
 *  - a loopback address, in development only (so localhost / 127.0.0.1 / any dev port all work).
 */
export function isAllowedOrigin(origin: string, reqHost: string | undefined, appUrl = config.appUrl, dev = !config.isProd): boolean {
  let u: URL;
  try { u = new URL(origin); } catch { return false; }
  if (origin.replace(/\/$/, '') === appUrl) return true;
  if (reqHost && u.host.toLowerCase() === reqHost.toLowerCase()) return true;
  if (dev && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) return true;
  return false;
}

export function csrfGuard(req: Request, res: Response, next: NextFunction) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (req.path === '/api/payments/webhook') return next(); // authenticated by signature, no cookies
  const origin = req.headers.origin;
  if (origin && origin !== 'null' && !isAllowedOrigin(origin, (req.headers['x-forwarded-host'] as string) || req.headers.host)) return res.status(403).json({ error: 'Cross-origin request blocked' });
  if (origin === 'null') return res.status(403).json({ error: 'Cross-origin request blocked' });
  next();
}

/** Small in-memory sliding-window limiter. Replace with Redis if you scale horizontally. */
export function rateLimit(name: string, max: number, windowMs: number, key: (req: Request) => string = (r) => r.ip ?? 'ip') {
  const hits = new Map<string, number[]>();
  return (req: Request, res: Response, next: NextFunction) => {
    const k = `${name}:${key(req)}`; const now = Date.now();
    const arr = (hits.get(k) ?? []).filter((t) => now - t < windowMs);
    if (arr.length >= max) { res.setHeader('Retry-After', Math.ceil(windowMs / 1000)); return res.status(429).json({ error: 'Too many requests, slow down.' }); }
    arr.push(now); hits.set(k, arr);
    if (hits.size > 5000) for (const [kk, v] of hits) if (!v.some((t) => now - t < windowMs)) hits.delete(kk);
    next();
  };
}

export function securityHeaders(_req: Request, res: Response, next: NextFunction) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
}
