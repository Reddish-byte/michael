import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

// STATUS: integration-tested against a real database (PGlite; also run on PostgreSQL 16). Sign-in uses the real flow with a local fake of the mail API.
process.env.NODE_ENV = 'test';
process.env.ADMIN_EMAILS = 'founder@test.dev';
process.env.PAYMENT_MODE = 'mock';
process.env.GEMINI_API_KEY = '';
process.env.AUTH_RATE_LIMIT_MULTIPLIER = '100';
delete process.env.RESEND_API_KEY; delete process.env.DEV_REVEAL; // these tests use DATABASE_URL when set (real PostgreSQL), otherwise embedded PGlite

const mails: any[] = []; let mailSrv: http.Server; let db: any; let server: http.Server; let base = ''; let cfg: any;
const startMail = () => new Promise<void>((resolve) => {
  mailSrv = http.createServer((req, res) => { let raw = ''; req.on('data', (c) => (raw += c)); req.on('end', () => { try { mails.push(JSON.parse(raw)); } catch { /* */ } res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"id":"em_1"}'); }); });
  mailSrv.listen(0, '127.0.0.1', () => { process.env.RESEND_API_URL = `http://127.0.0.1:${(mailSrv.address() as AddressInfo).port}/emails`; resolve(); });
});
const code = (e: string) => /\b(\d{6})\b/.exec([...mails].reverse().find((m) => m.to[0] === e).text)![1];
function agent() {
  let cookie = '';
  return async (method: string, p: string, body?: any) => {
    const res = await fetch(base + p, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
    const sc = res.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    const text = await res.text(); let json: any = null; try { json = JSON.parse(text); } catch { /* */ }
    return { status: res.status, json, text };
  };
}
async function signIn(a: ReturnType<typeof agent>, email: string) { await a('POST', '/api/auth/request', { email }); return a('POST', '/api/auth/verify', { email, code: code(email) }); }
const user = (email: string) => db.one('select id, email, role, last_login_at, name from users where lower(email) = $1', [email]);
const audits = (action: string) => db.query('select * from audit_logs where action = $1 order by id', [action]);

let provisionRaw: typeof import('../server/lib/admins').provisionAdmins;
/** Production reads ONE list (ADMIN_EMAILS) for both startup provisioning and login; the tests keep the two in step. */
const provision = (d: any, list: string[]) => { cfg.adminEmails = list.map((e) => e.trim().toLowerCase()).filter(Boolean); return provisionRaw(d, list); };
beforeAll(async () => {
  await startMail(); cfg = (await import('../server/config')).config; cfg.resendKey = 're_' + crypto.randomBytes(10).toString('hex');
  provisionRaw = (await import('../server/lib/admins')).provisionAdmins;
  const { openDb } = await import('../server/lib/db'); const { seed } = await import('../server/seed'); const { createApp } = await import('../server/app');
  db = await openDb({ memory: true }); await seed(db);
  server = createApp(db).listen(0) as unknown as http.Server; base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { server?.close(); mailSrv?.close(); await db?.close(); });

describe('provisioning administrators from explicit configuration', () => {
  it('creates an admin account for every configured address — with an audit record, no password, and no session', async () => {
    const r = await provision(db, ['founder@test.dev', 'Second.Admin@Test.dev']);
    expect(r.created.sort()).toEqual(['founder@test.dev', 'second.admin@test.dev']);
    for (const e of r.created) {
      const u = await user(e); expect(u).toMatchObject({ role: 'admin', last_login_at: null, name: null });
      expect((await db.query('select 1 from sessions where user_id = $1', [u.id])).length).toBe(0); // provisioning logs nobody in
      expect((await db.query('select 1 from client_profiles where user_id = $1', [u.id])).length).toBe(1);
    }
    const a = await audits('admin.provisioned'); expect(a).toHaveLength(2); expect(a[0]).toMatchObject({ actor_role: 'system', entity: 'user' }); expect(a[0].meta).toMatchObject({ source: 'ADMIN_EMAILS' });
  });
  it('has no credential to guess: the user table has no password/secret column', async () => {
    const cols = (await db.query(`select column_name from information_schema.columns where table_name = 'users'`)).map((c: any) => c.column_name);
    expect(cols.filter((c: string) => /pass|secret|pwd|credential/i.test(c))).toEqual([]);
    expect(cols).not.toContain('password');
  });
  it('is idempotent: running it again changes and audits nothing', async () => {
    const r = await provision(db, ['founder@test.dev', 'second.admin@test.dev']);
    expect(r).toEqual({ created: [], promoted: [], demoted: [], invalid: [] }); expect(await audits('admin.provisioned')).toHaveLength(2);
  });
  it('ignores malformed entries (and reports them) instead of creating anything from them', async () => {
    const before = (await db.one('select count(*)::int as n from users')).n;
    const r = await provision(db, ['founder@test.dev', 'second.admin@test.dev', 'not-an-email', '<script>@x', '', '   ']); // blank entries are skipped silently
    expect(r.invalid.length).toBe(2); expect((await db.one('select count(*)::int as n from users')).n).toBe(before);
  });
  it('the first login is the normal emailed one-time code — and only then does the account have a sign-in time', async () => {
    const A = agent(); expect((await user('founder@test.dev')).last_login_at).toBeNull();
    const r = await signIn(A, 'founder@test.dev'); expect(r.status).toBe(200); expect(r.json.user.role).toBe('admin');
    expect((await user('founder@test.dev')).last_login_at).not.toBeNull();
    expect((await A('GET', '/api/admin/dashboard')).status).toBe(200);
    const wrong = await agent()('POST', '/api/auth/verify', { email: 'second.admin@test.dev', code: '000000' }); expect(wrong.status).toBe(401); // no code, no admin
  });
});

describe('administrator status cannot be obtained any other way', () => {
  it('an address that is not configured signs in as a client, whatever the request says', async () => {
    const A = agent(); const r = await signIn(A, 'rando@test.dev'); expect(r.json.user.role).toBe('client');
    expect((await A('GET', '/api/admin/dashboard')).status).toBe(403); expect((await A('GET', '/api/admin/outbox')).status).toBe(403);
    await A('PATCH', '/api/me', { role: 'admin', name: 'Rando' }); await A('PATCH', '/api/me', { email: 'founder@test.dev', role: 'admin' });
    expect((await user('rando@test.dev')).role).toBe('client');
    const B = agent(); await B('POST', '/api/auth/request', { email: 'rando2@test.dev', role: 'admin' }); const v = await B('POST', '/api/auth/verify', { email: 'rando2@test.dev', code: code('rando2@test.dev'), role: 'admin' });
    expect(v.json.user.role).toBe('client');
  });
  it('there is no endpoint for creating or promoting an administrator', async () => {
    const A = agent(); await signIn(A, 'founder@test.dev'); const C = agent(); await signIn(C, 'rando@test.dev');
    for (const [m, p] of [['POST', '/api/admin/users'], ['POST', '/api/admin/admins'], ['PUT', '/api/admin/users/x/role'], ['POST', '/api/auth/register'], ['POST', '/api/auth/admin'], ['POST', '/api/admin/promote']] as const) {
      expect([401, 403, 404]).toContain((await C(m, p, { email: 'rando@test.dev', role: 'admin' })).status); // a client is refused (403 on /api/admin, 404 elsewhere)
      expect((await A(m, p, { email: 'rando@test.dev', role: 'admin' })).status).toBe(404); // even an admin finds no such endpoint
    }
    expect((await user('rando@test.dev')).role).toBe('client');
  });
  it('promotes an existing client who is later added to the list, with an audit record', async () => {
    const r = await provision(db, ['founder@test.dev', 'second.admin@test.dev', 'rando@test.dev']); expect(r.promoted).toEqual(['rando@test.dev']);
    expect((await user('rando@test.dev')).role).toBe('admin'); const a = await audits('admin.promoted'); expect(a).toHaveLength(1); expect(a[0].meta.email).toBe('rando@test.dev');
  });
});

describe('removing an administrator revokes their access immediately', () => {
  it('demotes them, deletes every session, and refuses their existing cookie on the very next request', async () => {
    const R = agent(); await signIn(R, 'rando@test.dev'); expect((await R('GET', '/api/admin/dashboard')).status).toBe(200); // a live admin session
    const r = await provision(db, ['founder@test.dev', 'second.admin@test.dev']); // rando removed from the list
    expect(r.demoted).toEqual(['rando@test.dev']);
    expect((await user('rando@test.dev')).role).toBe('client');
    expect((await db.query(`select 1 from sessions s join users u on u.id = s.user_id where lower(u.email) = 'rando@test.dev'`)).length).toBe(0);
    expect((await R('GET', '/api/admin/dashboard')).status).toBe(401); expect((await R('GET', '/api/me')).json.user).toBeNull(); // signed out entirely
    const d = await audits('admin.demoted'); expect(d).toHaveLength(1); expect(d[0].meta).toMatchObject({ email: 'rando@test.dev', sessions_revoked: true });
    expect((await signIn(agent(), 'rando@test.dev')).json.user.role).toBe('client'); // they can still sign in — as a client
  });
  it('an EMPTY list never demotes anyone (guards against locking the studio out)', async () => {
    const r = await provision(db, []); expect(r).toEqual({ created: [], promoted: [], demoted: [], invalid: [] });
    expect((await user('founder@test.dev')).role).toBe('admin');
  });
});

describe('administrator alerts exist before the administrator has ever signed in', () => {
  it('in-app alerts reach a provisioned admin who has never logged in', async () => {
    const { notifyAdmins } = await import('../server/lib/audit'); await provision(db, ['founder@test.dev', 'second.admin@test.dev']);
    await notifyAdmins(db, 'enquiry', 'New enquiry CRS-TEST', 'body', '/admin/enquiries/x');
    const n = await db.query(`select 1 from notifications n join users u on u.id = n.user_id where lower(u.email) = 'second.admin@test.dev' and n.title = 'New enquiry CRS-TEST'`);
    expect(n.length).toBe(1); expect((await user('second.admin@test.dev')).last_login_at).toBeNull(); // still never logged in
  });
});
