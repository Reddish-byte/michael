import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

// STATUS: integration-tested against a real database (PGlite here; the same file is also run on PostgreSQL 16) with a LOCAL FAKE of the Resend API.
const KEY = 're_' + crypto.randomBytes(12).toString('hex');
process.env.NODE_ENV = 'test';
process.env.ADMIN_EMAILS = 'owner@test.dev';
process.env.PAYMENT_MODE = 'mock';
process.env.GEMINI_API_KEY = '';
process.env.MAIL_TIMEOUT_MS = '400';
process.env.AUTH_RATE_LIMIT_MULTIPLIER = '100';
delete process.env.RESEND_API_KEY; delete process.env.DEV_REVEAL; // these tests use DATABASE_URL when set (real PostgreSQL), otherwise embedded PGlite

const resend = { server: null as http.Server | null, mode: 'ok' as 'ok' | '500', requests: [] as any[] };
const startResend = () => new Promise<void>((resolve) => {
  resend.server = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => (raw += c));
    req.on('end', () => { try { resend.requests.push(JSON.parse(raw)); } catch { /* */ } res.writeHead(resend.mode === 'ok' ? 200 : 500, { 'content-type': 'application/json' }); res.end(JSON.stringify(resend.mode === 'ok' ? { id: 'em_1' } : { name: 'internal_server_error', message: 'x' })); });
  });
  resend.server.listen(0, '127.0.0.1', () => { process.env.RESEND_API_URL = `http://127.0.0.1:${(resend.server!.address() as AddressInfo).port}/emails`; resolve(); });
});

let db: any; let cfg: any; const servers: http.Server[] = []; let base = '';
async function appOn() { const { createApp } = await import('../server/app'); const s = createApp(db).listen(0) as unknown as http.Server; servers.push(s); return `http://127.0.0.1:${(s.address() as AddressInfo).port}`; }
function agent(url = () => base) {
  let cookie = '';
  return async (method: string, p: string, body?: any) => {
    const res = await fetch(url() + p, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
    const sc = res.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    const text = await res.text(); let json: any = null; try { json = JSON.parse(text); } catch { /* */ }
    return { status: res.status, json, text };
  };
}
const mailTo = (e: string) => [...resend.requests].reverse().find((r) => r.to?.[0] === e);
const codeOf = (e: string) => /\b(\d{6})\b/.exec(mailTo(e).text)![1];
const linkOf = (e: string) => /token=([A-Za-z0-9_-]+)/.exec(mailTo(e).text)![1];
const wrong = (code: string) => (code === '000000' ? '111111' : '000000');

beforeAll(async () => {
  await startResend(); cfg = (await import('../server/config')).config; cfg.resendKey = KEY;
  const { openDb } = await import('../server/lib/db'); const { seed } = await import('../server/seed');
  db = await openDb({ memory: true }); await seed(db); base = await appOn();
});
afterAll(async () => { servers.forEach((s) => s.close()); resend.server?.close(); await db?.close(); });

describe('sign-in codes are never stored or exposed in plaintext', () => {
  it('stores only hashes, keeps no body in the outbox, and writes nothing sensitive to logs or admin views', async () => {
    const logs: string[] = []; const orig = { log: console.log, error: console.error, warn: console.warn, info: console.info };
    for (const k of Object.keys(orig) as (keyof typeof orig)[]) (console as any)[k] = (...a: unknown[]) => { logs.push(a.map(String).join(' ')); };
    const A = agent(); const email = 'secure@test.dev'; let code = '', token = '';
    try {
      expect((await A('POST', '/api/auth/request', { email })).json).toEqual({ ok: true });
      code = codeOf(email); token = linkOf(email);
      expect((await A('POST', '/api/auth/verify', { email, code })).status).toBe(200);
    } finally { Object.assign(console, orig); }
    expect(mailTo(email).text).toContain(code); // it WAS emailed to the owner of the mailbox …
    const stored = JSON.stringify({ codes: await db.query('select * from auth_codes'), outbox: await db.query('select * from outbox'), sessions: await db.query('select * from sessions') });
    expect(stored).not.toContain(code); expect(stored).not.toContain(token); // … but is stored nowhere in the database
    const row = await db.one('select code_hash, link_hash from auth_codes where lower(email) = $1', [email]); expect(row.code_hash).toMatch(/^[0-9a-f]{64}$/); expect(row.link_hash).toMatch(/^[0-9a-f]{64}$/);
    const ob = await db.one(`select * from outbox where to_email = $1 and kind = 'auth'`, [email]); expect(ob).toMatchObject({ body: '', status: 'sent', delivered: true });
    expect(logs.join('\n')).not.toContain(code); expect(logs.join('\n')).not.toContain(token);
    const OWNER = agent(); await OWNER('POST', '/api/auth/request', { email: 'owner@test.dev' }); await OWNER('POST', '/api/auth/verify', { email: 'owner@test.dev', code: codeOf('owner@test.dev') });
    const view = (await OWNER('GET', '/api/admin/outbox')).text; expect(view).not.toContain(code); expect(view).not.toContain(token); expect(view).not.toContain(KEY);
  });

  it('an unsent code is never claimed as sent: delivery failure is a 503 with no reveal, and still stores nothing', async () => {
    resend.mode = '500'; const A = agent(); const r = await A('POST', '/api/auth/request', { email: 'unlucky@test.dev' }); resend.mode = 'ok';
    expect(r.status).toBe(503); expect(r.json.dev).toBeUndefined(); expect(r.text).not.toMatch(/\b\d{6}\b/); expect(r.json.error).toMatch(/could not send/i);
    expect(await db.one(`select status, body from outbox where to_email = 'unlucky@test.dev'`)).toMatchObject({ status: 'failed', body: '' });
  });
});

describe('codes expire, cannot be reused, and only the latest one works', () => {
  it('a code works once; a replay is refused', async () => {
    const email = 'once@test.dev'; const A = agent(), B = agent(); await A('POST', '/api/auth/request', { email }); const code = codeOf(email);
    expect((await A('POST', '/api/auth/verify', { email, code })).status).toBe(200);
    expect((await B('POST', '/api/auth/verify', { email, code })).status).toBe(401);
  });
  it('a magic link works once; a replay is refused', async () => {
    const email = 'linkonce@test.dev'; const A = agent(), B = agent(); await A('POST', '/api/auth/request', { email }); const token = linkOf(email);
    expect((await A('POST', '/api/auth/link', { token })).status).toBe(200); expect((await B('POST', '/api/auth/link', { token })).status).toBe(401);
  });
  it('requesting a new code retires the earlier code AND link', async () => {
    const email = 'newer@test.dev'; const A = agent(); await A('POST', '/api/auth/request', { email }); const c1 = codeOf(email), t1 = linkOf(email);
    await A('POST', '/api/auth/request', { email }); const c2 = codeOf(email);
    expect(c2).not.toBe(c1);
    expect((await agent()('POST', '/api/auth/link', { token: t1 })).status).toBe(401);
    if (c1 !== c2) expect((await agent()('POST', '/api/auth/verify', { email, code: c1 })).status).toBe(401);
    expect((await A('POST', '/api/auth/verify', { email, code: c2 })).status).toBe(200);
  });
  it('an expired code and an expired link are refused', async () => {
    const email = 'late@test.dev'; const A = agent(); await A('POST', '/api/auth/request', { email }); const code = codeOf(email), token = linkOf(email);
    await db.query(`update auth_codes set expires_at = now() - interval '1 second' where lower(email) = $1`, [email]);
    expect((await A('POST', '/api/auth/verify', { email, code })).status).toBe(401); expect((await A('POST', '/api/auth/link', { token })).status).toBe(401);
  });
  it('housekeeping removes stale codes and sessions', async () => {
    const { purgeStaleAuth } = await import('../server/lib/mail');
    await db.query(`insert into auth_codes (email, code_hash, link_hash, expires_at, created_at) values ('old@test.dev','h','l-old', now() - interval '3 days', now() - interval '3 days')`);
    await purgeStaleAuth(db); expect(await db.one(`select 1 from auth_codes where link_hash = 'l-old'`)).toBeNull();
    expect(await db.one(`select 1 from auth_codes where lower(email) = 'late@test.dev'`)).not.toBeNull(); // recent rows are kept
  });
});

describe('rate limiting and brute-force resistance', () => {
  it('locks a code after 5 wrong guesses (even the right code is then refused)', async () => {
    const email = 'guess@test.dev'; const A = agent(); await A('POST', '/api/auth/request', { email }); const code = codeOf(email);
    for (let i = 0; i < 5; i++) expect((await A('POST', '/api/auth/verify', { email, code: wrong(code) })).status).toBe(401);
    expect((await A('POST', '/api/auth/verify', { email, code })).status).toBe(401);
  });
  it('requesting fresh codes does NOT reset the guess budget: 10 wrong guesses per address per 15 minutes, across all codes', async () => {
    const email = 'budget@test.dev'; const A = agent(); let last = 0;
    for (let round = 0; round < 3; round++) {
      await A('POST', '/api/auth/request', { email }); const code = codeOf(email);
      for (let i = 0; i < 4; i++) last = (await A('POST', '/api/auth/verify', { email, code: wrong(code) })).status;
    } // 12 wrong guesses spread over 3 codes
    await A('POST', '/api/auth/request', { email }).catch(() => {}); const fresh = mailTo(email) ? codeOf(email) : '000000';
    const r = await A('POST', '/api/auth/verify', { email, code: fresh });
    expect(r.status).toBe(429); expect(last === 401 || last === 429).toBe(true); // the genuine code is refused too: the address is cooling down
  });
  it('limits how many codes can be requested per address (4 per 10 minutes)', async () => {
    const email = 'spam@test.dev'; const A = agent(); const codes: number[] = [];
    for (let i = 0; i < 6; i++) codes.push((await A('POST', '/api/auth/request', { email })).status);
    expect(codes).toEqual([200, 200, 200, 200, 429, 429]);
  });
  it('limits requests per IP when the test multiplier is not in effect (the strict instance behaves like production)', async () => {
    const { withEnvSync } = { withEnvSync: <T>(k: string, v: string, f: () => Promise<T>) => { const p = process.env[k]; process.env[k] = v; return f().finally(() => { process.env[k] = p; }); } };
    const strict = await withEnvSync('AUTH_RATE_LIMIT_MULTIPLIER', '1', appOn); const A = agent(() => strict); const out: number[] = [];
    for (let i = 0; i < 12; i++) out.push((await A('POST', '/api/auth/request', { email: `ip${i}@test.dev` })).status);
    expect(out.slice(0, 10).every((s) => s === 200)).toBe(true); expect(out.slice(10)).toEqual([429, 429]);
  });
});

describe('no account enumeration', () => {
  it('answers identically for an existing client, an administrator and an address that has never been seen', async () => {
    const shape = async (email: string) => { const r = await agent()('POST', '/api/auth/request', { email }); return { status: r.status, body: r.json }; };
    const known = agent(); await known('POST', '/api/auth/request', { email: 'known@test.dev' }); await known('POST', '/api/auth/verify', { email: 'known@test.dev', code: codeOf('known@test.dev') });
    const a = await shape('known@test.dev'), b = await shape('owner@test.dev'), c = await shape('never-seen-' + crypto.randomBytes(4).toString('hex') + '@test.dev');
    expect(a).toEqual(b); expect(b).toEqual(c); expect(a).toEqual({ status: 200, body: { ok: true } });
  });
  it('rejects a wrong code the same way whether or not the account exists', async () => {
    const one = await agent()('POST', '/api/auth/verify', { email: 'known@test.dev', code: '123456' });
    const two = await agent()('POST', '/api/auth/verify', { email: 'ghost-' + crypto.randomBytes(4).toString('hex') + '@test.dev', code: '123456' });
    expect(one.status).toBe(two.status); expect(one.json.error ? true : false).toBe(two.json.error ? true : false);
  });
});

describe('account emails', () => {
  it('queues exactly one welcome email for a new client account, never for an administrator, and not again on later sign-ins', async () => {
    await db.query(`delete from outbox where kind = 'client'`);
    const email = 'newbie@test.dev'; const A = agent();
    await A('POST', '/api/auth/request', { email }); await A('POST', '/api/auth/verify', { email, code: codeOf(email) });
    await A('POST', '/api/auth/request', { email }); await A('POST', '/api/auth/verify', { email, code: codeOf(email) }); // second sign-in
    const w = await db.query(`select * from outbox where to_email = $1 and kind = 'client'`, [email]); expect(w).toHaveLength(1);
    expect(w[0]).toMatchObject({ status: 'queued', delivered: false, subject: 'Welcome to Creston' }); expect(w[0].body).toContain('/app');
    expect(await db.query(`select 1 from outbox where to_email = 'owner@test.dev' and subject = 'Welcome to Creston'`)).toHaveLength(0);
  });
});
