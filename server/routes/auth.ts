import { Router } from 'express';
import { z } from 'zod';
import { config } from '../config';
import type { Db } from '../lib/db';
import { clearSessionCookie, createSession, hmac, otpCode, randomToken, rateLimit, requireAuth, safeEqual } from '../lib/security';
import { sendMail } from '../lib/mail';
import { audit } from '../lib/audit';
import { parse, HttpError } from '../lib/http';

const email = z.string().trim().toLowerCase().email().max(200);

async function upsertUser(db: Db, e: string, extra: { name?: string | null; google_sub?: string | null } = {}) {
  const role = config.adminEmails.includes(e) ? 'admin' : 'client';
  let u = await db.one<any>('select * from users where lower(email) = $1', [e]);
  if (!u) {
    u = await db.one<any>('insert into users (email, name, role, google_sub) values ($1,$2,$3,$4) returning *', [e, extra.name ?? null, role, extra.google_sub ?? null]);
    await db.query('insert into client_profiles (user_id) values ($1) on conflict do nothing', [u.id]);
  } else {
    // role is derived from ADMIN_EMAILS on every sign-in: removing an email demotes it.
    await db.query('update users set role = $2, last_login_at = now(), name = coalesce(name, $3), google_sub = coalesce(google_sub, $4) where id = $1', [u.id, role, extra.name ?? null, extra.google_sub ?? null]);
    u = await db.one<any>('select * from users where id = $1', [u.id]);
  }
  await db.query('insert into client_profiles (user_id) values ($1) on conflict do nothing', [u.id]);
  return u;
}

/** Test harnesses (many sign-ins from one IP) can scale the auth limits; production leaves this unset (= 1). */
const K = Math.max(1, Number(process.env.AUTH_RATE_LIMIT_MULTIPLIER ?? 1) || 1);

export function authRoutes(db: Db) {
  const r = Router();

  r.post('/request', rateLimit('auth-ip', 10 * K, 10 * 60_000), async (req, res) => {
    const { email: e } = parse(z.object({ email }), req.body);
    const perEmail = await db.one<{ c: number }>(`select count(*)::int as c from auth_codes where lower(email) = $1 and created_at > now() - interval '10 minutes'`, [e]);
    if (perEmail && perEmail.c >= 4) throw new HttpError(429, 'Too many codes requested. Try again in a few minutes.');
    const code = otpCode(); const link = randomToken(24);
    await db.query(`insert into auth_codes (email, code_hash, link_hash, expires_at) values ($1,$2,$3, now() + interval '10 minutes')`, [e, hmac(`${e}:${code}`), hmac(link)]);
    const url = `${config.appUrl}/auth/verify?token=${link}`;
    await sendMail(db, e, 'Your sign-in code', `Your sign-in code is ${code}. It expires in 10 minutes.\n\nOr open this one-time link:\n${url}\n\nIf you did not request this, ignore this email.`);
    // Local development only: no mail provider configured, so surface the code to make the app testable.
    // Only ever revealed to a loopback caller, so a mis-set NODE_ENV on a public host cannot leak sign-in codes.
    const loopback = /^(::1|127\.0\.0\.1|::ffff:127\.0\.0\.1)$/.test(req.ip ?? '');
    const dev = !config.isProd && !config.resendKey && loopback ? { code, link: url } : undefined;
    res.json({ ok: true, dev });
  });

  const finish = async (req: any, res: any, e: string, extra?: any) => {
    const u = await upsertUser(db, e, extra);
    await createSession(db, u.id, req, res);
    await audit(db, { id: u.id, email: u.email, name: u.name, role: u.role }, 'auth.login', 'user', u.id);
    res.json({ user: { id: u.id, email: u.email, name: u.name, role: u.role } });
  };

  r.post('/verify', rateLimit('verify-ip', 20 * K, 10 * 60_000), async (req, res) => {
    const { email: e, code } = parse(z.object({ email, code: z.string().regex(/^\d{6}$/) }), req.body);
    const row = await db.one<any>(`select * from auth_codes where lower(email) = $1 and consumed_at is null and expires_at > now() order by created_at desc limit 1`, [e]);
    if (!row || row.attempts >= 5) throw new HttpError(401, 'Code expired or too many attempts. Request a new one.');
    if (!safeEqual(row.code_hash, hmac(`${e}:${code}`))) {
      await db.query('update auth_codes set attempts = attempts + 1 where id = $1', [row.id]);
      throw new HttpError(401, 'Incorrect code');
    }
    await db.query('update auth_codes set consumed_at = now() where id = $1', [row.id]);
    await finish(req, res, e);
  });

  r.post('/link', rateLimit('link-ip', 20 * K, 10 * 60_000), async (req, res) => {
    const { token } = parse(z.object({ token: z.string().min(10).max(200) }), req.body);
    const row = await db.one<any>(`update auth_codes set consumed_at = now() where link_hash = $1 and consumed_at is null and expires_at > now() returning email`, [hmac(token)]);
    if (!row) throw new HttpError(401, 'This link has expired or was already used.');
    await finish(req, res, row.email.toLowerCase());
  });

  r.post('/google', rateLimit('google-ip', 20 * K, 10 * 60_000), async (req, res) => {
    if (!config.googleClientId) throw new HttpError(503, 'Google sign-in is not configured.');
    const { credential } = parse(z.object({ credential: z.string().min(20).max(4000) }), req.body);
    const r2 = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`);
    const t: any = await r2.json().catch(() => ({}));
    if (!r2.ok || t.aud !== config.googleClientId || !(t.email_verified === 'true' || t.email_verified === true) || !t.email || Number(t.exp) * 1000 < Date.now())
      throw new HttpError(401, 'Google sign-in could not be verified.');
    await finish(req, res, String(t.email).toLowerCase(), { name: t.name ?? null, google_sub: t.sub });
  });

  r.post('/logout', async (req, res) => {
    if (req.sessionId) await db.query('delete from sessions where id = $1', [req.sessionId]);
    clearSessionCookie(res); res.json({ ok: true });
  });
  r.post('/logout-all', requireAuth, async (req, res) => {
    await db.query('delete from sessions where user_id = $1', [req.user!.id]); clearSessionCookie(res); res.json({ ok: true });
  });
  return r;
}

export function meRoutes(db: Db) {
  const r = Router();
  r.get('/', async (req, res) => {
    if (!req.user) return res.json({ user: null, config: { google: config.googleClientId || null, mockPayments: config.paymentMode === 'mock' && !config.isProd } });
    const profile = await db.one('select business, phone, country, welcome_seen_at from client_profiles where user_id = $1', [req.user.id]);
    res.json({ user: req.user, profile, config: { google: config.googleClientId || null, mockPayments: config.paymentMode === 'mock' && !config.isProd } });
  });
  r.patch('/', requireAuth, async (req, res) => {
    const b = parse(z.object({ name: z.string().trim().max(120).optional(), business: z.string().trim().max(160).optional(), phone: z.string().trim().max(40).optional() }), req.body);
    if (b.name !== undefined) await db.query('update users set name = $2 where id = $1', [req.user!.id, b.name || null]);
    await db.query('update client_profiles set business = coalesce($2, business), phone = coalesce($3, phone) where user_id = $1', [req.user!.id, b.business ?? null, b.phone ?? null]);
    res.json({ ok: true });
  });
  r.post('/welcome-seen', requireAuth, async (req, res) => {
    await db.query('update client_profiles set welcome_seen_at = coalesce(welcome_seen_at, now()) where user_id = $1', [req.user!.id]); res.json({ ok: true });
  });
  return r;
}
