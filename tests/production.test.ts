import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { appUrlProblem, config, databaseUrlProblem, productionConfigProblems, sessionSecretProblem } from '../server/config';
import { buildCsp, isAllowedOrigin, isAllowedOriginStrict } from '../server/lib/security';

// Production-hardening regression tests (remediation phase 1: F1, F2, F3, F10, F11, F22, F24).
// Key-shaped fakes are assembled at runtime so no key-like literal is committed (keeps secret scanners quiet).
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP = 'https://app.creston-studio.com';
const SECRET = crypto.randomBytes(32).toString('hex');
const DB_URL = 'postgres://creston:' + 'pw-not-a-real-password' + '@ep-example-123.eu-central-1.aws.neon.tech/creston?sslmode=require';
const GOOD: NodeJS.ProcessEnv = {
  NODE_ENV: 'production', SESSION_SECRET: SECRET, DATABASE_URL: DB_URL, APP_URL: APP, ADMIN_EMAILS: 'owner@creston-studio.com',
  MAIL_FROM: 'Creston <hello@creston-studio.com>', STORAGE_DRIVER: 'r2', R2_ACCOUNT_ID: 'abc123accountid', R2_ACCESS_KEY_ID: 'AKIDFAKE', R2_SECRET_ACCESS_KEY: 'fake-secret-value', R2_BUCKET: 'creston-uploads',
  PAYMENT_MODE: 'paystack', PAYSTACK_SECRET_KEY: 'sk_' + 'test_fakekey1234567890', PAYSTACK_WEBHOOK_SECRET: 'whsec_' + 'fake_webhook_secret_123', RESEND_API_KEY: 're_' + 'fakekey1234567890',
};
const without = (k: string, base = GOOD) => { const e = { ...base }; delete e[k]; return e; };

// ───────────────────────── process env for the in-process app (starts in TEST mode; individual requests flip to production)
process.env.NODE_ENV = 'test';
process.env.DEV_REVEAL = 'true';
process.env.PAYMENT_MODE = 'mock'; // the dangerous combination: mock payments requested AND (later) production
process.env.ADMIN_EMAILS = 'admin@test.dev';
process.env.PAYSTACK_SECRET_KEY = GOOD.PAYSTACK_SECRET_KEY!;
process.env.PAYSTACK_WEBHOOK_SECRET = GOOD.PAYSTACK_WEBHOOK_SECRET!;
process.env.UPLOAD_DIR = path.join(os.tmpdir(), 'creston-prod-uploads-' + process.pid);
process.env.GEMINI_API_KEY = '';
process.env.AUTH_RATE_LIMIT_MULTIPLIER = '100'; // main app: many sign-ins from one IP. Production must IGNORE this.
delete process.env.RESEND_API_KEY; delete process.env.DATABASE_URL;

/** Run fn with environment overrides, restoring them afterwards (config getters read the live environment). */
async function withEnv<T>(over: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(over)) { saved[k] = process.env[k]; if (over[k] === undefined) delete process.env[k]; else process.env[k] = over[k]; }
  try { return await fn(); } finally { for (const k of Object.keys(saved)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }
}
const prod = <T>(fn: () => Promise<T>, extra: Record<string, string | undefined> = {}) => withEnv({ NODE_ENV: 'production', APP_URL: APP, SESSION_SECRET: SECRET, ...extra }, fn);

let base = ''; let server: http.Server; let db: any;
beforeAll(async () => {
  const { openDb } = await import('../server/lib/db');
  const { seed } = await import('../server/seed');
  const { createApp } = await import('../server/app');
  db = await openDb({ memory: true });
  await seed(db);
  server = createApp(db).listen(0) as unknown as http.Server;
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { server?.close(); await db?.close(); });

/** Raw HTTP so tests control every header (Host, Origin, Sec-Fetch-Site …), which fetch() restricts. */
function call(method: string, p: string, o: { headers?: Record<string, string>; body?: unknown; url?: string } = {}) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string; json: any }>((resolve, reject) => {
    const u = new URL((o.url ?? base) + p);
    const payload = o.body === undefined ? undefined : JSON.stringify(o.body);
    const req = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method, headers: { ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}), ...o.headers } }, (res) => {
      let text = ''; res.on('data', (c) => (text += c));
      res.on('end', () => { let json: any = null; try { json = JSON.parse(text); } catch { /* not json */ } resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json }); });
    });
    req.on('error', reject); if (payload) req.write(payload); req.end();
  });
}
const ORIGIN = { origin: APP };
/** Sign-in codes are NOT stored in the database any more, so tests read them from what would be sent to the mail provider (fetch stub; not a real provider). */
const sentMail: { to: string; subject: string; text: string }[] = [];
async function withResend<T>(fn: () => Promise<T>): Promise<T> {
  const realFetch = globalThis.fetch; const prevKey = config.resendKey;
  (config as any).resendKey = 're_' + 'fakekey1234567890';
  globalThis.fetch = (async (url: any, init: any) => {
    if (!String(url).includes('resend')) return realFetch(url, init);
    const b = JSON.parse(init.body); sentMail.push({ to: b.to[0], subject: b.subject, text: b.text });
    return new Response(JSON.stringify({ id: 'em_test_' + sentMail.length }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as any;
  try { return await fn(); } finally { globalThis.fetch = realFetch; (config as any).resendKey = prevKey; }
}
const prodMail = <T>(fn: () => Promise<T>, extra: Record<string, string | undefined> = {}) => prod(() => withResend(fn), extra);
const lastCode = async (email: string) => /\b(\d{6})\b/.exec([...sentMail].reverse().find((m) => m.to === email)!.text)![1];

// ═════════════════════════════════════════════ F1 / F10 / F11 / F24: configuration validation (pure)
describe('production configuration guard', () => {
  it('a complete, valid production environment has no problems', () => { expect(productionConfigProblems(GOOD)).toEqual([]); });

  it('development and test modes are not subject to the production guard', () => {
    expect(productionConfigProblems({ NODE_ENV: 'development' })).toEqual([]);
    expect(productionConfigProblems({ NODE_ENV: 'test' })).toEqual([]);
  });

  it('fails CLOSED when NODE_ENV is missing, misspelled or unknown (never silently development)', () => {
    for (const v of [undefined, '', 'prod', 'Production', 'staging', 'dev']) {
      const p = productionConfigProblems({ ...GOOD, NODE_ENV: v });
      expect(p.some((x) => x.includes('NODE_ENV'))).toBe(true);
    }
    expect(productionConfigProblems({})).not.toEqual([]); // a completely empty environment is refused
  });

  it('refuses every missing required production setting, naming each one', () => {
    const p = productionConfigProblems({ NODE_ENV: 'production' }).join(' | ');
    for (const need of ['SESSION_SECRET', 'DATABASE_URL', 'APP_URL', 'PAYSTACK_SECRET_KEY', 'PAYSTACK_WEBHOOK_SECRET', 'RESEND_API_KEY', 'ADMIN_EMAILS']) expect(p).toContain(need);
  });

  it('rejects missing, default, placeholder, short and repetitive session secrets', () => {
    expect(sessionSecretProblem(undefined)).toMatch(/not set/);
    expect(sessionSecretProblem('')).toMatch(/not set/);
    expect(sessionSecretProblem('dev-only-insecure-secret')).toMatch(/development|placeholder/);
    expect(sessionSecretProblem('change-me-long-random')).toMatch(/placeholder/);
    expect(sessionSecretProblem('a1b2c3d4e5f6a7b8')).toMatch(/short/);
    expect(sessionSecretProblem('x'.repeat(64))).toMatch(/repetitive/);
    expect(sessionSecretProblem('abababababababababababababababababababab')).toMatch(/repetitive/);
    expect(sessionSecretProblem(SECRET)).toBeNull();
    for (const bad of [undefined, 'dev-only-insecure-secret', 'short', 'change-me-long-random-change-me-long-random']) expect(productionConfigProblems({ ...GOOD, SESSION_SECRET: bad }).some((x) => x.includes('SESSION_SECRET'))).toBe(true);
  });

  it('rejects insecure or development APP_URL values and accepts a bare https domain', () => {
    for (const bad of [undefined, '', 'http://app.creston-studio.com', 'https://localhost', 'https://localhost:5173', 'http://localhost:5173', 'https://127.0.0.1', 'https://192.168.1.10',
      'https://[::1]', 'https://studio.local', 'https://x.localhost', 'https://creston.test', 'https://app', 'https://user:pw@app.creston-studio.com', 'https://app.creston-studio.com/app',
      'https://app.creston-studio.com/?a=1', 'ftp://app.creston-studio.com', 'not a url', 'app.creston-studio.com'])
      expect(appUrlProblem(bad), String(bad)).not.toBeNull();
    for (const ok of ['https://app.creston-studio.com', 'https://app.creston-studio.com/', 'https://creston-studio.com:8443']) expect(appUrlProblem(ok), ok).toBeNull();
    expect(productionConfigProblems({ ...GOOD, APP_URL: 'http://localhost:5173' }).some((x) => x.includes('APP_URL'))).toBe(true);
  });

  it('requires a remote Postgres DATABASE_URL in production', () => {
    for (const bad of [undefined, '', 'mysql://u:p@db.example.com/x', 'not a url', 'postgres://u:p@localhost/db', 'postgres://u:p@127.0.0.1:5432/db', 'postgres://u:p@[::1]/db', 'postgres://u:p@0.0.0.0/db', 'postgres://u:p@db.neon.tech/x?sslmode=disable'])
      expect(databaseUrlProblem(bad), String(bad)).not.toBeNull();
    expect(databaseUrlProblem(DB_URL)).toBeNull();
    expect(productionConfigProblems(without('DATABASE_URL')).some((x) => x.includes('DATABASE_URL'))).toBe(true);
  });

  it('a PostgreSQL server on THIS machine (cPanel hosting) is accepted only with the explicit DATABASE_ALLOW_LOCAL=true', () => {
    const LOCAL = ['postgres://u:p@localhost/acct_creston', 'postgresql://u:p@127.0.0.1:5432/acct_creston', 'postgres://u:p@[::1]/db',
      'postgresql://u:p@localhost/acct_creston?host=/var/run/postgresql', 'postgresql://u:p@localhost:5432/acct_creston?sslmode=disable'];
    for (const url of LOCAL) {
      expect(databaseUrlProblem(url), url).toMatch(/DATABASE_ALLOW_LOCAL=true/);   // default: still refused, with the way out named
      expect(databaseUrlProblem(url, true), url).toBeNull();                         // opted in: accepted (TLS is optional on the same machine)
    }
    expect(productionConfigProblems({ ...GOOD, DATABASE_URL: LOCAL[0], DATABASE_ALLOW_LOCAL: 'true' })).toEqual([]);
    expect(productionConfigProblems({ ...GOOD, DATABASE_URL: LOCAL[0] }).some((x) => x.includes('DATABASE_ALLOW_LOCAL=true'))).toBe(true);
    expect(productionConfigProblems({ ...GOOD, DATABASE_URL: LOCAL[0], DATABASE_ALLOW_LOCAL: 'false' }).some((x) => x.includes('DATABASE_URL'))).toBe(true);
    expect(productionConfigProblems({ ...GOOD, DATABASE_URL: LOCAL[0], DATABASE_ALLOW_LOCAL: 'maybe' }).some((x) => x.includes('DATABASE_ALLOW_LOCAL must be true or false'))).toBe(true);
  });

  it('the opt-in widens nothing else: still PostgreSQL only, no listening addresses, TLS still required for remote servers, and ?host= cannot hide the real host', () => {
    for (const bad of ['mysql://u:p@localhost/x', 'postgres://u:p@0.0.0.0/db', 'postgres://u:p@[::]/db', 'not a url',
      'postgres://u:p@db.example.com/db?sslmode=disable',                 // remote without TLS
      'postgres://u:p@localhost/db?host=db.attacker.example',              // ?host= pointing elsewhere
      'postgres://u:p@db.example.com/db?host=other.example.net'])
      expect(databaseUrlProblem(bad, true), bad).not.toBeNull();
    // the driver connects to ?host=, so a "remote-looking" URL that really points at this machine counts as local
    expect(databaseUrlProblem('postgres://u:p@db.example.com/db?host=localhost')).toMatch(/DATABASE_ALLOW_LOCAL/);
    expect(databaseUrlProblem(DB_URL, true)).toBeNull(); // a remote managed database is unaffected by the switch
    // an unencoded special character in the password produces a helpful message, never the password itself
    const m = databaseUrlProblem('postgres://u:pa ss#word@localhost/db', true); expect(m).toMatch(/URL-encoded/); expect(m).not.toContain('pa ss');
  });

  it('DATABASE_POOL_MAX is validated (1–50) and defaults to 10', () => {
    for (const ok of ['1', '5', '50']) expect(productionConfigProblems({ ...GOOD, DATABASE_POOL_MAX: ok }), ok).toEqual([]);
    for (const bad of ['0', '51', '2.5', 'ten']) expect(productionConfigProblems({ ...GOOD, DATABASE_POOL_MAX: bad }).some((x) => x.includes('DATABASE_POOL_MAX')), bad).toBe(true);
    const was = process.env.DATABASE_POOL_MAX;
    try { delete process.env.DATABASE_POOL_MAX; expect(config.databasePoolMax).toBe(10); process.env.DATABASE_POOL_MAX = '4'; expect(config.databasePoolMax).toBe(4); process.env.DATABASE_POOL_MAX = 'x'; expect(config.databasePoolMax).toBe(10); }
    finally { if (was === undefined) delete process.env.DATABASE_POOL_MAX; else process.env.DATABASE_POOL_MAX = was; }
  });

  it('the database server is checked before any schema change: PostgreSQL 13+ and permission to create tables', async () => {
    const { databaseServerProblem } = await import('../server/lib/db');
    const ok = { versionNum: 130023, version: '13.23', schema: 'public', canCreate: true, user: 'acct_app' };
    expect(databaseServerProblem(ok)).toBeNull();
    expect(databaseServerProblem({ ...ok, versionNum: 160004, version: '16.4' })).toBeNull();
    expect(databaseServerProblem({ ...ok, versionNum: 100023, version: '10.23' })).toMatch(/PostgreSQL 10\.23 is too old: Creston needs PostgreSQL 13 or newer/);
    expect(databaseServerProblem({ ...ok, versionNum: 120020, version: '12.20' })).toMatch(/too old/);
    expect(databaseServerProblem({ ...ok, versionNum: NaN, version: '?' })).toMatch(/too old/); // unreadable version: fail closed
    expect(databaseServerProblem({ ...ok, canCreate: false })).toMatch(/cannot create tables in schema "public".*GRANT CREATE ON SCHEMA public TO "acct_app"/);
    expect(databaseServerProblem({ ...ok, schema: null })).toMatch(/no usable schema/);
    expect(databaseServerProblem({ ...ok, tablesOwner: 'acct_app', ownsTables: true })).toBeNull();
    expect(databaseServerProblem({ ...ok, tablesOwner: null, ownsTables: true })).toBeNull(); // fresh database
    expect(databaseServerProblem({ ...ok, tablesOwner: 'acct_owner', ownsTables: false })).toMatch(/belong to the database user "acct_owner", but the app connected as "acct_app"/);
  });

  it('refuses mock payments and every development-only switch in production', () => {
    expect(productionConfigProblems({ ...GOOD, PAYMENT_MODE: 'mock' }).some((x) => /mock.*forbidden/.test(x))).toBe(true);
    expect(productionConfigProblems({ ...GOOD, PAYMENT_MODE: 'whatever' }).some((x) => x.includes('PAYMENT_MODE'))).toBe(true);
    expect(productionConfigProblems({ ...GOOD, DEV_REVEAL: 'true' }).some((x) => x.includes('DEV_REVEAL'))).toBe(true);
    expect(productionConfigProblems({ ...GOOD, DEV_REVEAL: 'false' })).toEqual([]);
    expect(productionConfigProblems({ ...GOOD, AUTH_RATE_LIMIT_MULTIPLIER: '100' }).some((x) => x.includes('AUTH_RATE_LIMIT_MULTIPLIER'))).toBe(true);
    expect(productionConfigProblems({ ...GOOD, TRUST_PROXY_HOPS: '99' }).some((x) => x.includes('TRUST_PROXY_HOPS'))).toBe(true);
    expect(productionConfigProblems({ ...GOOD, TRUST_PROXY_HOPS: '1' })).toEqual([]);
  });

  it('never echoes secret values in its messages', () => {
    const msg = productionConfigProblems({ ...GOOD, SESSION_SECRET: 'weak-secret-value-123', DATABASE_URL: 'postgres://creston:SuperSecretPw@localhost/db', APP_URL: 'http://user:HuntErTwo@localhost' }).join(' | ');
    for (const leak of ['weak-secret-value-123', 'SuperSecretPw', 'HuntErTwo']) expect(msg).not.toContain(leak);
  });
});

// ═════════════════════════════════════════════ F1 / F10 / F11: the real server process refuses to start
describe('production startup (real process)', () => {
  function boot(env: NodeJS.ProcessEnv) {
    const pglite = path.join(os.tmpdir(), 'creston-nostart-' + crypto.randomBytes(4).toString('hex'));
    const r = spawnSync(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
      cwd: ROOT, encoding: 'utf8', timeout: 60_000,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, PGLITE_DIR: pglite, PORT: '0', ...env } as NodeJS.ProcessEnv,
    });
    return { code: r.status, out: (r.stdout ?? '') + (r.stderr ?? ''), pglite };
  }

  it('exits non-zero, before opening any database, when required production settings are missing', () => {
    const r = boot({ NODE_ENV: 'production' });
    expect(r.code).toBe(1);
    expect(r.out).toContain('REFUSING TO START');
    for (const need of ['SESSION_SECRET', 'DATABASE_URL', 'APP_URL', 'PAYSTACK_SECRET_KEY', 'RESEND_API_KEY', 'ADMIN_EMAILS']) expect(r.out).toContain(need);
    expect(fs.existsSync(r.pglite)).toBe(false); // the embedded development database was never created
  });

  it('refuses to start with NODE_ENV unset, even when everything else is valid', () => {
    const r = boot(without('NODE_ENV'));
    expect(r.code).toBe(1); expect(r.out).toContain('NODE_ENV'); expect(fs.existsSync(r.pglite)).toBe(false);
  });

  it('refuses to start with an insecure APP_URL', () => {
    for (const bad of ['http://localhost:5173', 'http://app.creston-studio.com']) {
      const r = boot({ ...GOOD, APP_URL: bad });
      expect(r.code).toBe(1); expect(r.out).toContain('APP_URL'); expect(r.out).not.toContain('DATABASE_URL'); expect(fs.existsSync(r.pglite)).toBe(false);
    }
  });

  it('refuses to start without DATABASE_URL (no fallback to the embedded database)', () => {
    const r = boot(without('DATABASE_URL'));
    expect(r.code).toBe(1); expect(r.out).toContain('DATABASE_URL'); expect(r.out).toContain('REFUSING TO START'); expect(fs.existsSync(r.pglite)).toBe(false);
  });

  it('refuses a weak or default session secret and never prints it', () => {
    const r = boot({ ...GOOD, SESSION_SECRET: 'dev-only-insecure-secret' });
    expect(r.code).toBe(1); expect(r.out).toContain('SESSION_SECRET');
    const r2 = boot({ ...GOOD, DATABASE_URL: DB_URL, SESSION_SECRET: 'weak-secret-value-123' });
    expect(r2.code).toBe(1); expect(r2.out).not.toContain('weak-secret-value-123'); expect(r2.out).not.toContain('pw-not-a-real-password');
  });
});

// ═════════════════════════════════════════════ F10: the database layer itself refuses PGlite in production
describe('database fallback', () => {
  it('openDb refuses the embedded development database in production, even if called directly', async () => {
    const { openDb } = await import('../server/lib/db');
    await withEnv({ NODE_ENV: 'production', DATABASE_URL: undefined }, async () => {
      await expect(openDb({ memory: true })).rejects.toThrow(/embedded development database|DATABASE_URL/);
    });
    await withEnv({ NODE_ENV: undefined, DATABASE_URL: undefined }, async () => { // unset NODE_ENV is production too
      await expect(openDb({ memory: true })).rejects.toThrow(/DATABASE_URL/);
    });
  });
});

// ═════════════════════════════════════════════ F1: derived configuration is fail-closed
describe('derived configuration', () => {
  it('has no development fallbacks outside explicit development/test', async () => {
    await withEnv({ NODE_ENV: 'production', SESSION_SECRET: undefined, APP_URL: undefined, DEV_REVEAL: 'true', AUTH_RATE_LIMIT_MULTIPLIER: '500' }, async () => {
      expect(config.isProd).toBe(true);
      expect(config.sessionSecret).toBe(''); // never the known development secret
      expect(config.appUrl).toBe(''); // never http://localhost:5173
      expect(config.devReveal).toBe(false); expect(config.mockPaymentsAllowed).toBe(false); expect(config.rateLimitMultiplier).toBe(1);
    });
    await withEnv({ NODE_ENV: undefined, SESSION_SECRET: undefined, APP_URL: undefined }, async () => {
      expect(config.isProd).toBe(true); expect(config.sessionSecret).toBe(''); expect(config.appUrl).toBe('');
    });
  });
  it('keeps development conveniences in explicit development/test', async () => {
    await withEnv({ NODE_ENV: 'development', SESSION_SECRET: undefined, APP_URL: undefined, DEV_REVEAL: 'true', PAYMENT_MODE: 'mock', AUTH_RATE_LIMIT_MULTIPLIER: '50' }, async () => {
      expect(config.isProd).toBe(false); expect(config.appUrl).toBe('http://localhost:5173'); expect(config.sessionSecret.length).toBeGreaterThan(0);
      expect(config.devReveal).toBe(true); expect(config.mockPaymentsAllowed).toBe(true); expect(config.rateLimitMultiplier).toBe(50);
    });
    await withEnv({ NODE_ENV: 'development', DEV_REVEAL: undefined }, async () => { expect(config.devReveal).toBe(false); }); // explicit opt-in is required
  });
  it('hashing refuses an empty secret (no silent weak HMAC)', async () => {
    const { hmac } = await import('../server/lib/security');
    await withEnv({ NODE_ENV: 'production', SESSION_SECRET: undefined }, async () => { expect(() => hmac('x')).toThrow(/SESSION_SECRET/); });
  });
});

// ═════════════════════════════════════════════ F2: sign-in codes never leak in production
describe('development OTP reveal', () => {
  it('still works in development/test when DEV_REVEAL=true (convenience preserved)', async () => {
    const r = await call('POST', '/api/auth/request', { body: { email: 'reveal1@test.dev' } });
    expect(r.status).toBe(200); expect(r.json.dev.code).toMatch(/^\d{6}$/); expect(r.json.dev.link).toContain('/auth/verify?token=');
  });
  it('is OFF in development/test unless DEV_REVEAL=true is explicitly set', async () => {
    // Without the explicit flag nothing is revealed — and with no mail provider the API now says so honestly (503) instead of claiming an email was sent.
    await withEnv({ DEV_REVEAL: undefined }, async () => {
      const r = await call('POST', '/api/auth/request', { body: { email: 'reveal2@test.dev' } });
      expect(r.status).toBe(503); expect(r.json.dev).toBeUndefined(); expect(r.text).not.toMatch(/\b\d{6}\b/);
    });
    await withEnv({ DEV_REVEAL: 'false' }, async () => { const r = await call('POST', '/api/auth/request', { body: { email: 'reveal3@test.dev' } }); expect(r.json.dev).toBeUndefined(); expect(r.status).toBe(503); });
  });
  it('NEVER returns the code or link in production — even with DEV_REVEAL=true and a loopback caller, with no mail provider configured', async () => {
    await prod(async () => {
      const r = await call('POST', '/api/auth/request', { body: { email: 'reveal4@test.dev' }, headers: ORIGIN });
      expect(r.status).toBe(503); // honest: nothing could be sent, and nothing is revealed instead
      expect(r.json.dev).toBeUndefined(); expect(r.text).not.toMatch(/\b\d{6}\b/); expect(r.text).not.toContain('/auth/verify');
      const r2 = await call('POST', '/api/auth/request', { body: { email: 'reveal5@test.dev' }, headers: { ...ORIGIN, 'x-forwarded-for': '127.0.0.1' } }); // spoofed "loopback"
      expect(r2.status).toBe(503); expect(r2.json.dev).toBeUndefined();
    }, { DEV_REVEAL: 'true' });
  });
  it('with a mail provider, production answers exactly {ok:true} — the code goes only to the mailbox', async () => {
    await prodMail(async () => {
      const email = 'reveal4b@test.dev';
      const r = await call('POST', '/api/auth/request', { body: { email }, headers: ORIGIN });
      expect(r.status).toBe(200); expect(r.json).toEqual({ ok: true }); // no `dev`, nothing else
      const code = await lastCode(email); expect(r.text).not.toContain(code); expect(r.text).not.toContain('/auth/verify');
    }, { DEV_REVEAL: 'true' });
  });
  it('an unset NODE_ENV is production for this purpose too', async () => {
    await withEnv({ NODE_ENV: undefined, APP_URL: APP, SESSION_SECRET: SECRET, DEV_REVEAL: 'true' }, async () => {
      const r = await call('POST', '/api/auth/request', { body: { email: 'reveal6@test.dev' }, headers: ORIGIN });
      expect(r.json.dev).toBeUndefined(); expect(r.text).not.toMatch(/\b\d{6}\b/); // 503 (no provider) — and no code either way
      await withResend(async () => { expect((await call('POST', '/api/auth/request', { body: { email: 'reveal6b@test.dev' }, headers: ORIGIN })).json).toEqual({ ok: true }); });
    });
  });
});

// ═════════════════════════════════════════════ F3: mock payments cannot run in production
describe('mock payments in production', () => {
  const trap = () => { const calls: string[] = []; const t: any = { query: async (s: string) => { calls.push(s); throw new Error('DB touched'); }, one: async (s: string) => { calls.push(s); throw new Error('DB touched'); }, tx: async () => { throw new Error('DB touched'); } }; return { db: t, calls }; };

  it('the mock-confirm endpoint is a hard 404 for everyone in production (signed-out and signed-in)', async () => {
    await prodMail(async () => {
      expect((await call('POST', '/api/payments/mock-confirm', { body: { reference: 'PAY-X' }, headers: ORIGIN })).status).toBe(404); // signed out: 404, not 401
      const email = 'mockuser@test.dev';
      await call('POST', '/api/auth/request', { body: { email }, headers: ORIGIN });
      const v = await call('POST', '/api/auth/verify', { body: { email, code: await lastCode(email) }, headers: ORIGIN });
      expect(v.status).toBe(200);
      const cookie = String(v.headers['set-cookie']).split(';')[0];
      const r = await call('POST', '/api/payments/mock-confirm', { body: { reference: 'PAY-X' }, headers: { ...ORIGIN, cookie } });
      expect(r.status).toBe(404);
    }, { PAYMENT_MODE: 'mock' });
  });
  it('/api/me never advertises a mock checkout in production', async () => {
    await prod(async () => { expect((await call('GET', '/api/me')).json.config.mockPayments).toBe(false); }, { PAYMENT_MODE: 'mock' });
    expect((await call('GET', '/api/me')).json.config.mockPayments).toBe(true); // development: still available
  });
  it('settleMock / mock evidence / mock checkout creation are refused before touching the database', async () => {
    const { settleMock, settleVerified, initPayment } = await import('../server/lib/payments');
    await prod(async () => {
      const t = trap();
      await expect(settleMock(t.db, 'PAY-X')).rejects.toMatchObject({ status: 404 });
      await expect(settleVerified(t.db, 'PAY-X', { source: 'mock', tx: { reference: 'PAY-X', amount: 100, currency: 'NGN', id: 'mock', status: 'success', metadata: null, raw: {} } as any })).rejects.toMatchObject({ status: 404 });
      await expect(initPayment(t.db, { quotationId: 'q', kind: 'deposit', email: 'a@b.co', enquiryId: 'e', enquiryRef: 'R', amountKobo: 100 })).rejects.toThrow(/disabled in production/);
      expect(t.calls).toEqual([]); // not one query: no payment record can be created or settled
    }, { PAYMENT_MODE: 'mock' });
  });
  it('the unsafe configuration cannot even boot (guard), and stays usable in development', () => {
    expect(productionConfigProblems({ ...GOOD, PAYMENT_MODE: 'mock' }).length).toBeGreaterThan(0);
    expect(productionConfigProblems({ NODE_ENV: 'development', PAYMENT_MODE: 'mock' })).toEqual([]);
  });
});

// ═════════════════════════════════════════════ F24: production rate limits cannot be weakened
describe('rate limits', () => {
  async function appUnder(env: Record<string, string | undefined>) {
    const { createApp } = await import('../server/app');
    return withEnv(env, async () => { const s = createApp(db).listen(0) as unknown as http.Server; return { s, url: `http://127.0.0.1:${(s.address() as AddressInfo).port}` }; });
  }
  const burst = async (url: string, tag: string, headers: Record<string, string>, n = 12) => { const out: number[] = []; for (let i = 0; i < n; i++) out.push((await call('POST', '/api/auth/request', { url, body: { email: `${tag}${i}@test.dev` }, headers })).status); return out; };

  it('production ignores AUTH_RATE_LIMIT_MULTIPLIER: the 11th sign-in request in 10 minutes is refused', async () => {
    const { s, url } = await appUnder({ NODE_ENV: 'production', APP_URL: APP, SESSION_SECRET: SECRET, AUTH_RATE_LIMIT_MULTIPLIER: '100' });
    try { await prodMail(async () => { const codes = await burst(url, 'rlprod', ORIGIN); expect(codes.slice(0, 10).every((c) => c === 200)).toBe(true); expect(codes[10]).toBe(429); expect(codes[11]).toBe(429); }, { AUTH_RATE_LIMIT_MULTIPLIER: '100' }); } finally { s.close(); }
  });
  it('the same multiplier still works in test mode (so the test suites keep functioning)', async () => {
    const { s, url } = await appUnder({ NODE_ENV: 'test', AUTH_RATE_LIMIT_MULTIPLIER: '100' });
    try { const codes = await burst(url, 'rltest', {}); expect(codes.every((c) => c === 200)).toBe(true); } finally { s.close(); }
  });
});

// ═════════════════════════════════════════════ F22: headers, origin validation, cookies
describe('security headers', () => {
  it('production responses carry HSTS, a strict CSP, framing/sniffing/referrer protections and no-store on the API', async () => {
    await prod(async () => {
      const r = await call('GET', '/api/health');
      expect(r.headers['strict-transport-security']).toBe('max-age=31536000; includeSubDomains');
      const csp = String(r.headers['content-security-policy']);
      for (const d of ["default-src 'self'", "script-src 'self'", "object-src 'none'", "base-uri 'self'", "form-action 'self'", "frame-ancestors 'none'", "frame-src 'none'", 'upgrade-insecure-requests']) expect(csp).toContain(d);
      const scriptSrc = csp.split('; ').find((x) => x.startsWith('script-src'))!;
      expect(scriptSrc).not.toContain('unsafe-inline'); expect(scriptSrc).not.toContain('unsafe-eval'); expect(csp).not.toContain('unsafe-eval');
      expect(r.headers['x-frame-options']).toBe('DENY'); expect(r.headers['x-content-type-options']).toBe('nosniff');
      expect(r.headers['referrer-policy']).toBe('strict-origin-when-cross-origin'); expect(r.headers['permissions-policy']).toContain('camera=()');
      expect(r.headers['cache-control']).toBe('no-store');
    });
  });
  it('development/test keep the CSP but do not send HSTS or force HTTPS upgrades on http://localhost', async () => {
    const r = await call('GET', '/api/health');
    expect(r.headers['strict-transport-security']).toBeUndefined();
    expect(String(r.headers['content-security-policy'])).not.toContain('upgrade-insecure-requests');
    expect(String(r.headers['content-security-policy'])).toContain("script-src 'self'");
  });
  it('the CSP only opens the Google sign-in origins when Google sign-in is configured', () => {
    expect(buildCsp({ google: false, upgrade: true })).not.toContain('accounts.google.com');
    const g = buildCsp({ google: true, upgrade: true });
    expect(g).toContain('script-src \'self\' https://accounts.google.com/gsi/client'); expect(g).toContain('frame-src https://accounts.google.com/gsi/');
    expect(g).not.toContain('unsafe-eval');
  });
});

describe('origin validation and CSRF', () => {
  const post = (headers: Record<string, string>) => call('POST', '/api/auth/logout', { body: {}, headers });
  it('production accepts only the exact APP_URL origin', async () => {
    await prod(async () => {
      expect((await post({ origin: APP })).status).toBe(200);
      for (const bad of ['https://evil.example', 'http://app.creston-studio.com', 'https://app.creston-studio.com.evil.example', 'https://creston-studio.com', 'https://sub.app.creston-studio.com', 'null', 'http://localhost:5173', base])
        expect((await post({ origin: bad })).status, bad).toBe(403);
    });
  });
  it('production does NOT trust the Host or X-Forwarded-Host headers (spoofing them cannot widen the allowlist)', async () => {
    await prod(async () => {
      expect((await post({ origin: base })).status).toBe(403); // same host as the request: allowed in dev, refused in production
      expect((await post({ origin: 'https://evil.example', host: 'evil.example' })).status).toBe(403);
      expect((await post({ origin: 'https://evil.example', 'x-forwarded-host': 'evil.example' })).status).toBe(403);
    });
    expect((await post({ origin: base })).status).toBe(200); // development behaviour unchanged
  });
  it('production refuses state-changing requests with no browser attestation, and cross-site fetch metadata', async () => {
    await prod(async () => {
      expect((await post({})).status).toBe(403); // no Origin, no Referer, no Sec-Fetch-Site
      expect((await post({ 'sec-fetch-site': 'cross-site' })).status).toBe(403);
      expect((await post({ origin: APP, 'sec-fetch-site': 'cross-site' })).status).toBe(403);
      expect((await post({ 'sec-fetch-site': 'same-site' })).status).toBe(403);
      expect((await post({ 'sec-fetch-site': 'same-origin' })).status).toBe(200);
      expect((await post({ referer: APP + '/auth' })).status).toBe(200);
      expect((await post({ referer: 'https://evil.example/x' })).status).toBe(403);
      expect((await post({ referer: 'garbage' })).status).toBe(403);
    });
  });
  it('production fails closed if APP_URL is somehow unusable', async () => {
    await withEnv({ NODE_ENV: 'production', SESSION_SECRET: SECRET, APP_URL: undefined }, async () => { expect((await post({ origin: APP })).status).toBe(403); });
  });
  it('development/test origin behaviour is unchanged (same-host, loopback, no-Origin non-browser clients)', async () => {
    expect((await post({})).status).toBe(200);
    expect((await post({ origin: 'http://localhost:5199' })).status).toBe(200);
    expect((await post({ origin: 'https://evil.example' })).status).toBe(403);
    expect((await post({ origin: 'null' })).status).toBe(403);
  });
  it('pure helpers: strict check is exact-origin only; the dev check is unchanged', () => {
    expect(isAllowedOriginStrict(APP, APP)).toBe(true); expect(isAllowedOriginStrict(APP + '/', APP)).toBe(true);
    expect(isAllowedOriginStrict('https://evil.example', APP)).toBe(false); expect(isAllowedOriginStrict('http://localhost', 'bad url')).toBe(false); expect(isAllowedOriginStrict('x', APP)).toBe(false);
    expect(isAllowedOrigin('http://localhost:5199', 'localhost:5173', 'http://localhost:5173', true)).toBe(true);
  });
  it('the payment webhook stays reachable without an Origin (it is authenticated by signature, not cookies)', async () => {
    await prod(async () => {
      const r = await call('POST', '/api/payments/webhook', { body: { event: 'charge.success' } });
      expect(r.status).toBe(401); expect(r.json.error).toBe('Invalid signature'); // reached the signature check, not the CSRF guard
    });
  });
});

describe('production sign-in, cookies and links (legitimate routes keep working)', () => {
  it('signs in, sets a Secure/HttpOnly/__Host- cookie, authenticates, and signs out', async () => {
    await prodMail(async () => {
      const email = 'prodcookie@test.dev';
      expect((await call('POST', '/api/auth/request', { body: { email }, headers: ORIGIN })).status).toBe(200);
      const v = await call('POST', '/api/auth/verify', { body: { email, code: await lastCode(email) }, headers: ORIGIN });
      expect(v.status).toBe(200); expect(v.json.user.email).toBe(email);
      const sc = String(v.headers['set-cookie']);
      expect(sc.startsWith('__Host-cs_session=')).toBe(true);
      for (const a of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/']) expect(sc).toContain(a);
      expect(sc).not.toMatch(/Domain=/i);
      const cookie = sc.split(';')[0];
      const me = await call('GET', '/api/me', { headers: { cookie } });
      expect(me.json.user.email).toBe(email);
      // the development cookie name is not honoured in production
      expect((await call('GET', '/api/me', { headers: { cookie: cookie.replace('__Host-', '') } })).json.user).toBeNull();
      const out = await call('POST', '/api/auth/logout', { headers: { ...ORIGIN, cookie } });
      expect(out.status).toBe(200); expect(String(out.headers['set-cookie'])).toMatch(/__Host-cs_session=;.*Secure/);
      expect((await call('GET', '/api/me', { headers: { cookie } })).json.user).toBeNull();
    });
  });
  it('development cookies stay un-prefixed and non-Secure so http://localhost keeps working', async () => {
    const email = 'devcookie@test.dev';
    const r = await call('POST', '/api/auth/request', { body: { email } });
    const v = await call('POST', '/api/auth/verify', { body: { email, code: r.json.dev.code } });
    const sc = String(v.headers['set-cookie']);
    expect(sc.startsWith('cs_session=')).toBe(true); expect(sc).toContain('HttpOnly'); expect(sc).not.toContain('Secure');
  });
  it('sign-in links always use the configured APP_URL — never the request Host or X-Forwarded-Host', async () => {
    await prodMail(async () => {
      const email = 'linkhost@test.dev';
      const r = await call('POST', '/api/auth/request', { body: { email }, headers: { ...ORIGIN, host: 'evil.example', 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'http' } });
      expect(r.status).toBe(200);
      const body: string = sentMail.filter((m) => m.to === email).at(-1)!.text;
      expect(body).toContain(`${APP}/auth/verify?token=`);
      expect(body).not.toContain('evil.example'); expect(body).not.toMatch(/localhost|127\.0\.0\.1/);
    });
  });
});

// ═════════════════════════════════════════════ hardening review: error responses, health, mail timeout
describe('secure error responses', () => {
  const fakeRes = () => { const r: any = { code: 0, body: null, status(c: number) { r.code = c; return r; }, json(b: any) { r.body = b; return r; } }; return r; };
  it('never exposes internal error codes or messages on a 500 (database / network / filesystem errors)', async () => {
    const { errorHandler } = await import('../server/lib/http');
    for (const err of [Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:5432'), { code: 'ECONNREFUSED' }), Object.assign(new Error('relation "payments" does not exist'), { code: '42P01' }), Object.assign(new Error('boom'), { code: '23505' })]) {
      const res = fakeRes(); const quiet = console.error; console.error = () => {};
      try { errorHandler(err, {} as any, res, () => {}); } finally { console.error = quiet; }
      expect(res.code).toBe(500); expect(res.body).toEqual({ error: 'Internal error' }); // exactly this: no code, no message
    }
  });
  it('still returns intended messages and codes for client errors (4xx)', async () => {
    const { errorHandler, HttpError } = await import('../server/lib/http');
    const res = fakeRes(); errorHandler(new HttpError(409, 'Already paid'), {} as any, res, () => {});
    expect(res.code).toBe(409); expect(res.body.error).toBe('Already paid');
    const res2 = fakeRes(); errorHandler(Object.assign(new Error('Payload too large'), { type: 'entity.too.large' }), {} as any, res2, () => {});
    expect(res2.code).toBe(413);
  });
});

describe('health check', () => {
  it('reports ok when the database answers', async () => {
    const r = await call('GET', '/api/health');
    expect(r.status).toBe(200); expect(r.json.ok).toBe(true);
  });
  it('answers 503 with no detail when the database is down', async () => {
    const { createApp } = await import('../server/app');
    const dead: any = { kind: 'pg', query: async () => { throw new Error('connect ECONNREFUSED secret-host:5432'); }, one: async () => { throw new Error('connect ECONNREFUSED secret-host:5432'); }, tx: async () => { throw new Error('x'); }, close: async () => {} };
    const s = createApp(dead).listen(0) as unknown as http.Server;
    try {
      const r = await call('GET', '/api/health', { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}` });
      expect(r.status).toBe(503); expect(r.json).toEqual({ ok: false }); expect(r.text).not.toContain('secret-host');
    } finally { s.close(); }
  });
});

describe('email provider timeout', () => {
  it('bounds every provider call, so a hung mail service cannot hold a worker, a payment or a sign-in open', async () => {
    const { enqueueMail, processOutbox } = await import('../server/lib/mail');
    const realFetch = globalThis.fetch; let signal: AbortSignal | undefined | null;
    (config as any).resendKey = 're_' + 'fakekey1234567890';
    globalThis.fetch = (async (_u: any, init: any) => { signal = init?.signal; throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }); }) as any;
    try {
      await enqueueMail(db, { to: 'timeout@test.dev', subject: 'subject', body: 'body' });
      const run = await processOutbox(db);
      expect(signal).toBeInstanceOf(AbortSignal); // a timeout signal was attached
      expect(run.retrying).toBeGreaterThanOrEqual(1); // failure is recorded and scheduled for retry, not thrown
      const row = await db.one('select status, delivered, last_error from outbox where to_email = $1', ['timeout@test.dev']);
      expect(row.status).toBe('queued'); expect(row.delivered).toBe(false); expect(row.last_error).toMatch(/timed out/i); // never reported as delivered
    } finally { globalThis.fetch = realFetch; (config as any).resendKey = ''; }
  });
});

// ═════════════════════════════════════════════ ADMIN_EMAILS must be strictly valid in production
describe('ADMIN_EMAILS validation', () => {
  const probs = (v: string | undefined) => productionConfigProblems({ ...GOOD, ADMIN_EMAILS: v }).filter((x) => x.includes('ADMIN_EMAILS'));
  it('requires at least one administrator (missing, empty and whitespace-only are all refused, with a clear message)', () => {
    for (const v of [undefined, '', '   ', ',', ' , ,']) expect(probs(v).join(), JSON.stringify(v)).toMatch(/at least one administrator/);
  });
  it('rejects malformed addresses (and tells the operator which one)', () => {
    for (const bad of ['admin', 'admin@', '@creston-studio.com', 'a@b', 'a b@creston-studio.com', 'admin@@creston-studio.com', 'admin@creston-studio.c', 'admin@-bad.com', 'a@creston-studio.com;b@creston-studio.com', 'admin@creston studio.com', '<admin@creston-studio.com>']) {
      const p = probs(bad); expect(p.length, bad).toBeGreaterThan(0); expect(p.join(), bad).toMatch(/invalid address/);
    }
    expect(probs('owner@creston-studio.com, nope')[0]).toContain('"nope"'); // one bad entry spoils the list, and is named
  });
  it('rejects placeholder and reserved values copied from documentation', () => {
    for (const bad of ['you@example.com', 'YOU@EXAMPLE.COM', 'admin@example.org', 'someone@example.net', 'changeme@creston-studio.com', 'your-email@gmail.com', 'admin@yourdomain.com', 'admin@yourcompany.co.uk', 'admin@domain.com', 'a@localhost.test', 'ops@studio.local', 'x@mail.invalid', 'user@test.com'])
      expect(probs(bad).join(), bad).toMatch(/placeholder/);
  });
  it('accepts one or several real addresses, any case, with spaces around the commas', () => {
    for (const ok of ['owner@creston-studio.com', 'Owner@Creston-Studio.com', ' owner@creston-studio.com , ops@creston-studio.com ', 'first.last+admin@sub.creston-studio.co.uk']) expect(probs(ok), ok).toEqual([]);
  });
  it('the example value shipped in .env.example is itself refused in production (copying it to a server cannot start one)', () => {
    const line = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8').split('\n').find((l) => l.startsWith('ADMIN_EMAILS='))!;
    const value = line.slice('ADMIN_EMAILS='.length).replace(/\s+#.*$/, '').trim();
    expect(value).not.toBe(''); expect(probs(value).join()).toMatch(/placeholder/);
  });
  it('a long invalid entry is truncated in the message, never echoed whole', () => { expect(probs('x'.repeat(500))[0].length).toBeLessThan(200); });
  it('a real process refuses to start with an invalid or placeholder administrator list', () => {
    for (const bad of ['you@example.com', 'not-an-email']) {
      const r = spawnSync(process.execPath, ['--import', 'tsx', 'server/index.ts'], { cwd: ROOT, encoding: 'utf8', timeout: 60_000, env: { PATH: process.env.PATH, HOME: process.env.HOME, PORT: '0', PGLITE_DIR: path.join(os.tmpdir(), 'creston-nostart-admin'), ...GOOD, ADMIN_EMAILS: bad } as NodeJS.ProcessEnv });
      expect(r.status).toBe(1); expect(r.stdout + r.stderr).toContain('REFUSING TO START'); expect(r.stdout + r.stderr).toContain('ADMIN_EMAILS');
    }
  });
});
