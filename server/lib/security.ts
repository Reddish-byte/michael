import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { config } from '../config';
import type { Db } from './db';

export const hmac = (v: string) => {
  const key = config.sessionSecret;
  // Defence in depth: production has no development fallback, so an unset secret is empty. Never hash with an empty key.
  if (!key) throw new Error('SESSION_SECRET is not configured');
  return crypto.createHmac('sha256', key).update(v).digest('hex');
};
export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
export const sha256 = (v: string | Buffer) => crypto.createHash('sha256').update(v).digest('hex');
export const otpCode = () => String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
export const safeEqual = (a: string, b: string) => {
  const A = Buffer.from(a), B = Buffer.from(b);
  return A.length === B.length && crypto.timingSafeEqual(A, B);
};

export type AuthUser = { id: string; email: string; name: string | null; role: 'client' | 'admin' };
declare global { namespace Express { interface Request { user?: AuthUser; sessionId?: string } } }

/** In production the cookie uses the `__Host-` prefix: browsers then accept it only with Secure, Path=/ and NO Domain attribute,
 *  so a sibling subdomain can neither overwrite nor shadow it. Development keeps the plain name (http://localhost has no Secure). */
export const cookieName = () => (config.isProd ? '__Host-cs_session' : 'cs_session');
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
  res.setHeader('Set-Cookie', `${cookieName()}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${config.isProd ? '; Secure' : ''}`);
}
export function clearSessionCookie(res: Response) {
  res.setHeader('Set-Cookie', `${cookieName()}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${config.isProd ? '; Secure' : ''}`);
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
      const tok = parseCookies(req.headers.cookie)[cookieName()];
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
 * DEVELOPMENT / TEST origin check (kept as-is for local work). A request is allowed when its Origin is:
 *  - the configured APP_URL, or
 *  - the same host the request was addressed to, or
 *  - a loopback address, in development only (so localhost / 127.0.0.1 / any dev port all work).
 * NOT used in production — see isAllowedOriginStrict.
 */
export function isAllowedOrigin(origin: string, reqHost: string | undefined, appUrl = config.appUrl, dev = !config.isProd): boolean {
  let u: URL;
  try { u = new URL(origin); } catch { return false; }
  if (origin.replace(/\/$/, '') === appUrl) return true;
  if (reqHost && u.host.toLowerCase() === reqHost.toLowerCase()) return true;
  if (dev && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) return true;
  return false;
}

/**
 * PRODUCTION origin check: the Origin must be exactly the configured APP_URL origin. Nothing the client sends about itself
 * (Host, X-Forwarded-Host) is trusted, so a misconfigured proxy or a spoofed header cannot widen the allowlist.
 * If APP_URL is unusable this denies everything (fail closed).
 */
export function isAllowedOriginStrict(origin: string, appUrl = config.appUrl): boolean {
  try { return new URL(origin).origin === new URL(appUrl).origin; } catch { return false; }
}

/**
 * CSRF defence for state-changing requests (on top of SameSite=Lax cookies).
 * Production: exact APP_URL origin only. A request with no Origin header must carry a same-origin Referer or a browser-set
 * Sec-Fetch-Site of same-origin/none; Sec-Fetch-Site: cross-site is always refused. (Browsers send Origin on every cross-origin
 * and every non-GET request; scripts cannot forge Sec-Fetch-* headers.) Non-browser callers have no victim cookie to abuse.
 * Development/test: the permissive check above.
 */
export function csrfGuard(req: Request, res: Response, next: NextFunction) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (req.path === '/api/payments/webhook') return next(); // authenticated by signature, no cookies
  if (req.path === '/api/ops/jobs/membership') return next(); // authenticated by a bearer secret (CRON_SECRET), never by cookies
  const deny = () => res.status(403).json({ error: 'Cross-origin request blocked' });
  const origin = req.headers.origin;
  if (config.isProd) {
    const site = req.headers['sec-fetch-site'];
    if (site === 'cross-site') return deny();
    if (origin !== undefined) return isAllowedOriginStrict(String(origin)) ? next() : deny(); // includes the literal "null" origin
    const ref = req.headers.referer;
    if (ref) { try { return new URL(ref).origin === new URL(config.appUrl).origin ? next() : deny(); } catch { return deny(); } }
    return site === 'same-origin' || site === 'none' ? next() : deny();
  }
  if (origin && origin !== 'null' && !isAllowedOrigin(origin, (req.headers['x-forwarded-host'] as string) || req.headers.host)) return deny();
  if (origin === 'null') return deny();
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

/**
 * Content-Security-Policy for the single-page app. Scripts: own origin only (no inline, no eval). Styles allow inline because the
 * UI sets style attributes at runtime (style injection cannot run script). The Google Identity Services origins are added ONLY
 * when Google sign-in is configured. Everything else (frames, plugins, form targets, base URI, embedding) is locked down.
 */
export function buildCsp(opts: { google: boolean; upgrade: boolean }): string {
  const g = opts.google;
  return [
    "default-src 'self'",
    `script-src 'self'${g ? ' https://accounts.google.com/gsi/client' : ''}`,
    `style-src 'self' 'unsafe-inline'${g ? ' https://accounts.google.com/gsi/style' : ''}`,
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "font-src 'self' data:",
    `connect-src 'self'${g ? ' https://accounts.google.com/gsi/' : ''}`,
    `frame-src ${g ? 'https://accounts.google.com/gsi/' : "'none'"}`,
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    ...(opts.upgrade ? ['upgrade-insecure-requests'] : []),
  ].join('; ');
}

export function securityHeaders(req: Request, res: Response, next: NextFunction) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy', buildCsp({ google: !!config.googleClientId, upgrade: config.isProd }));
  // HSTS tells browsers to use HTTPS only for this host (and subdomains) for a year. No "preload": that is a one-way commitment to make later.
  if (config.isProd) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  // API responses carry per-user data: never let a browser or intermediary cache them.
  if (req.path.startsWith('/api')) res.setHeader('Cache-Control', 'no-store');
  next();
}
