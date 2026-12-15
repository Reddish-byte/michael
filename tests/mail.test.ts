import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

// STATUS: queue, retry, timeout, idempotency, safe-error and alert behaviour are INTEGRATION-tested against a real database and a LOCAL FAKE
// of the Resend HTTP API (protocol-level: auth header, Idempotency-Key, JSON body). Nothing here has been run against a real Resend account.
const KEY = 're_' + crypto.randomBytes(12).toString('hex');
process.env.NODE_ENV = 'test';
process.env.ADMIN_EMAILS = 'admin@test.dev,boss@test.dev'; // boss@ never signs in: alerts must still reach them
process.env.PAYMENT_MODE = 'mock';
process.env.GEMINI_API_KEY = '';
process.env.MAIL_TIMEOUT_MS = '400';
process.env.MAIL_FROM = 'Creston <hello@creston-studio.com>';
process.env.AUTH_RATE_LIMIT_MULTIPLIER = '100';
delete process.env.RESEND_API_KEY; delete process.env.DEV_REVEAL; // these tests use DATABASE_URL when set (real PostgreSQL), otherwise embedded PGlite

type Mode = 'ok' | '500' | '429' | '422' | '401' | 'hang' | '409c' | '409i' | '409x' | 'badkey' | 'unverified' | 'testonly';
const resend = { server: null as http.Server | null, port: 0, mode: 'ok' as Mode, requests: [] as { headers: http.IncomingHttpHeaders; body: any }[], sockets: new Set<any>(),
  reset() { this.mode = 'ok'; this.requests = []; } };
function startResend(): Promise<void> {
  return new Promise((resolve) => {
    resend.server = http.createServer((req, res) => {
      let raw = ''; req.on('data', (c) => (raw += c));
      req.on('end', () => {
        let body: any = null; try { body = JSON.parse(raw); } catch { /* */ }
        resend.requests.push({ headers: req.headers, body });
        const j = (st: number, o: any) => { res.writeHead(st, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
        if (resend.mode === 'hang') { resend.sockets.add(res); return; }
        if (resend.mode === '500') return j(500, { name: 'internal_server_error', message: 'upstream exploded' });
        if (resend.mode === '429') return j(429, { name: 'rate_limit_exceeded', message: 'slow down' });
        if (resend.mode === '422') return j(422, { name: 'validation_error', message: 'Invalid `to` field: leaked-detail-xyz' });
        if (resend.mode === '401') return j(401, { name: 'restricted_api_key', message: 'key rejected' });
        if (resend.mode === '409c') return j(409, { name: 'concurrent_idempotent_requests', message: 'still running' });
        if (resend.mode === '409i') return j(409, { name: 'invalid_idempotent_request', message: 'payload changed' });
        if (resend.mode === '409x') return j(409, { message: 'some other conflict' });
        // Exact shapes returned by api.resend.com (the first was observed live with a deliberately invalid key)
        if (resend.mode === 'badkey') return j(401, { statusCode: 401, name: 'validation_error', message: 'API key is invalid' });
        if (resend.mode === 'unverified') return j(403, { statusCode: 403, name: 'validation_error', message: 'The creston-studio.com domain is not verified. Please, add and verify your domain on https://resend.com/domains' });
        if (resend.mode === 'testonly') return j(403, { statusCode: 403, name: 'validation_error', message: 'You can only send testing emails to your own email address (owner@example.com). To send emails to other recipients, please verify a domain at resend.com/domains, and change the `from` address to an email using this domain.' });
        j(200, { id: 'em_' + resend.requests.length });
      });
    });
    resend.server.listen(0, '127.0.0.1', () => { resend.port = (resend.server!.address() as AddressInfo).port; process.env.RESEND_API_URL = `http://127.0.0.1:${resend.port}/emails`; resolve(); });
  });
}

let base = ''; let server: http.Server; let db: any; let cfg: any; let mail: typeof import('../server/lib/mail');
const codeFor = (email: string) => /\b(\d{6})\b/.exec([...resend.requests].reverse().find((r) => r.body?.to?.[0] === email)!.body.text)![1];
function agent() {
  let cookie = '';
  return async (method: string, p: string, body?: any) => {
    const res = await fetch(base + p, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
    const sc = res.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    const text = await res.text(); let json: any = null; try { json = JSON.parse(text); } catch { /* */ }
    return { status: res.status, json, text };
  };
}
async function signIn(a: ReturnType<typeof agent>, email: string) {
  expect((await a('POST', '/api/auth/request', { email })).status).toBe(200);
  expect((await a('POST', '/api/auth/verify', { email, code: codeFor(email) })).status).toBe(200);
}
const ADMIN = agent(), USER = agent();
const rows = (where = '1=1', params: any[] = []) => db.query(`select * from outbox where ${where} order by id`, params);
const clearOutbox = () => db.query('delete from outbox');

beforeAll(async () => {
  await startResend(); cfg = (await import('../server/config')).config; cfg.resendKey = KEY; mail = await import('../server/lib/mail');
  const { openDb } = await import('../server/lib/db'); const { seed } = await import('../server/seed'); const { createApp } = await import('../server/app');
  db = await openDb({ memory: true }); await seed(db);
  server = createApp(db).listen(0) as unknown as http.Server; base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await signIn(ADMIN, 'admin@test.dev'); await signIn(USER, 'client@test.dev');
});
afterAll(async () => { for (const r of resend.sockets) r.destroy?.(); server?.close(); resend.server?.close(); resend.server?.closeAllConnections?.(); await db?.close(); });

describe('queue semantics', () => {
  it('enqueueing writes a queued row, makes no network call, and is idempotent per dedupe key', async () => {
    await clearOutbox(); resend.reset();
    expect(await mail.enqueueMail(db, { to: 'a@test.dev', subject: 'Hello', body: 'Body', dedupeKey: 'k1' })).toBe('queued');
    expect(await mail.enqueueMail(db, { to: 'a@test.dev', subject: 'Hello', body: 'Body', dedupeKey: 'k1' })).toBe('duplicate');
    const r = await rows(); expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ status: 'queued', delivered: false, attempts: 0, kind: 'client' }); expect(r[0].sent_at).toBeNull();
    expect(resend.requests).toHaveLength(0); // enqueue never touches the provider
  });

  it('without a configured provider nothing is sent and nothing is ever reported as delivered', async () => {
    await clearOutbox(); resend.reset(); await mail.enqueueMail(db, { to: 'a@test.dev', subject: 'S', body: 'B' });
    cfg.resendKey = ''; try { const run = await mail.processOutbox(db); expect(run).toEqual({ claimed: 0, sent: 0, retrying: 0, failed: 0 }); } finally { cfg.resendKey = KEY; }
    expect((await rows())[0]).toMatchObject({ status: 'queued', delivered: false }); expect(resend.requests).toHaveLength(0);
  });

  it('delivers through the provider with the right request, then records sent (and only then delivered)', async () => {
    await clearOutbox(); resend.reset(); await mail.enqueueMail(db, { to: 'client@test.dev', subject: 'Your quotation', body: 'Line one\nLine two' });
    const before = (await rows())[0]; expect(before.delivered).toBe(false);
    const run = await mail.processOutbox(db); expect(run).toMatchObject({ claimed: 1, sent: 1 });
    expect(resend.requests).toHaveLength(1); const rq = resend.requests[0];
    expect(rq.headers.authorization).toBe(`Bearer ${KEY}`); expect(rq.headers['content-type']).toBe('application/json');
    expect(rq.headers['idempotency-key']).toBe(`creston-outbox-${before.id}-r0`); // <row id>-r<retry round>
    expect(rq.body).toEqual({ from: 'Creston <hello@creston-studio.com>', to: ['client@test.dev'], subject: 'Your quotation', text: 'Line one\nLine two' });
    const after = (await rows())[0]; expect(after).toMatchObject({ status: 'sent', delivered: true, attempts: 1, last_error: null }); expect(after.sent_at).not.toBeNull(); expect(after.provider_id).toMatch(/^em_/);
    expect((await mail.processOutbox(db)).claimed).toBe(0); expect(resend.requests).toHaveLength(1); // a sent email is never sent twice
  });
});

describe('failure handling and retries', () => {
  it('a transient provider failure schedules a retry with backoff and reuses the same idempotency key', async () => {
    await clearOutbox(); resend.reset(); resend.mode = '500'; await mail.enqueueMail(db, { to: 'r@test.dev', subject: 'Retry me', body: 'x' });
    expect(await mail.processOutbox(db)).toMatchObject({ claimed: 1, retrying: 1, sent: 0 });
    let r = (await rows())[0]; expect(r).toMatchObject({ status: 'queued', delivered: false, attempts: 1, last_error: 'provider HTTP 500 internal_server_error' });
    expect(new Date(r.next_attempt_at).getTime()).toBeGreaterThan(Date.now() + 50_000); // ~1 minute backoff
    expect((await mail.processOutbox(db)).claimed).toBe(0); expect(resend.requests).toHaveLength(1); // not due yet: no hammering
    resend.mode = 'ok'; await db.query('update outbox set next_attempt_at = now()');
    expect(await mail.processOutbox(db)).toMatchObject({ sent: 1 });
    r = (await rows())[0]; expect(r).toMatchObject({ status: 'sent', delivered: true, attempts: 2, last_error: null });
    expect(resend.requests[1].headers['idempotency-key']).toBe(resend.requests[0].headers['idempotency-key']); // the same round reuses the same key: a retry can never double-send
  });

  it('429 is retried; a hung provider is cut off by the timeout and retried', async () => {
    await clearOutbox(); resend.reset(); resend.mode = '429'; await mail.enqueueMail(db, { to: 'r@test.dev', subject: 'Slow down', body: 'x' });
    await mail.processOutbox(db); expect((await rows())[0]).toMatchObject({ status: 'queued', last_error: 'provider HTTP 429 rate_limit_exceeded' });
    resend.mode = 'hang'; await db.query('update outbox set next_attempt_at = now()');
    const t0 = Date.now(); const run = await mail.processOutbox(db); const took = Date.now() - t0;
    expect(run.retrying).toBe(1); expect(took).toBeLessThan(3000); // bounded by MAIL_TIMEOUT_MS (400 ms here), not by the provider
    expect((await rows())[0]).toMatchObject({ status: 'queued', delivered: false, last_error: 'provider timed out' });
  });

  it('a permanent provider rejection fails immediately, is not retried, notifies the admin hook, and stores no provider detail', async () => {
    await clearOutbox(); resend.reset(); resend.mode = '422'; await mail.enqueueMail(db, { to: 'bad@test.dev', subject: 'Nope', body: 'x' });
    const gave: any[] = []; const run = await mail.processOutbox(db, { onGiveUp: async (r) => { gave.push(r); } });
    expect(run).toMatchObject({ failed: 1, retrying: 0 }); expect(gave).toHaveLength(1); expect(gave[0].to_email).toBe('bad@test.dev');
    const r = (await rows())[0]; expect(r).toMatchObject({ status: 'failed', delivered: false, last_error: 'provider HTTP 422 validation_error' });
    expect(JSON.stringify(r)).not.toContain('leaked-detail-xyz'); // the provider's free-text message is never stored
    expect((await mail.processOutbox(db)).claimed).toBe(0); // failed rows are not auto-retried
    resend.mode = '401'; await clearOutbox(); await mail.enqueueMail(db, { to: 'k@test.dev', subject: 'Key', body: 'x' }); await mail.processOutbox(db);
    expect((await rows())[0]).toMatchObject({ status: 'failed', last_error: 'provider HTTP 401 restricted_api_key' });
  });

  it('gives up after the maximum number of attempts', async () => {
    await clearOutbox(); resend.reset(); resend.mode = '500'; await mail.enqueueMail(db, { to: 'x@test.dev', subject: 'Final', body: 'x' });
    await db.query('update outbox set attempts = $1, first_attempt_at = now()', [mail.MAX_ATTEMPTS - 1]); const gave: any[] = [];
    expect(await mail.processOutbox(db, { onGiveUp: async (r) => { gave.push(r); } })).toMatchObject({ failed: 1 });
    expect((await rows())[0]).toMatchObject({ status: 'failed', attempts: mail.MAX_ATTEMPTS, delivered: false }); expect(gave).toHaveLength(1);
  });

  it('never leaks the API key into the database or the admin API', async () => {
    await clearOutbox(); resend.reset(); resend.mode = '401'; await mail.enqueueMail(db, { to: 'k@test.dev', subject: 'Key', body: 'x' }); await mail.processOutbox(db);
    expect(JSON.stringify(await rows())).not.toContain(KEY);
    expect((await ADMIN('GET', '/api/admin/outbox')).text).not.toContain(KEY);
  });

  it('is safe under concurrent workers: every queued email is sent exactly once', async () => {
    await clearOutbox(); resend.reset();
    for (let i = 0; i < 6; i++) await mail.enqueueMail(db, { to: `c${i}@test.dev`, subject: `S${i}`, body: 'x' });
    await Promise.all([mail.processOutbox(db), mail.processOutbox(db), mail.processOutbox(db)]);
    expect(resend.requests).toHaveLength(6); expect(new Set(resend.requests.map((r) => r.body.to[0])).size).toBe(6);
    expect((await rows('status = $1', ['sent']))).toHaveLength(6);
  });

  it('reclaims work left "sending" by a crashed worker', async () => {
    await clearOutbox(); resend.reset(); await mail.enqueueMail(db, { to: 'crash@test.dev', subject: 'Crash', body: 'x' });
    await db.query(`update outbox set status = 'sending', locked_at = now() - interval '10 minutes'`);
    expect(await mail.processOutbox(db)).toMatchObject({ sent: 1 });
  });
});

describe('notifications never endanger the transaction they belong to', () => {
  it('a failure while queuing an email is contained: the surrounding transaction still commits', async () => {
    await clearOutbox(); const quiet = console.error; console.error = () => {};
    try {
      await db.tx(async (q: any) => {
        await q.query(`insert into notifications (user_id, kind, title) select id, 'x', 'before' from users limit 1`);
        expect(await mail.enqueueMail(q, { to: null as any, subject: 'x', body: 'x' })).toBe('skipped'); // NOT NULL violation inside the savepoint
        await q.query(`insert into notifications (user_id, kind, title) select id, 'x', 'after' from users limit 1`);
      });
    } finally { console.error = quiet; }
    expect((await db.one(`select count(*)::int as n from notifications where title in ('before','after')`)).n).toBe(2);
  });
  it('a hung provider cannot delay queuing (no network call happens in enqueue)', async () => {
    resend.reset(); resend.mode = 'hang'; const t0 = Date.now();
    await db.tx(async (q: any) => { await mail.enqueueMail(q, { to: 'fast@test.dev', subject: 'S', body: 'B' }); });
    expect(Date.now() - t0).toBeLessThan(500); expect(resend.requests).toHaveLength(0); resend.reset();
  });
});

describe('administrator alerts do not depend on an administrator having signed in', () => {
  it('a new enquiry emails every configured administrator, including one who has never logged in', async () => {
    await clearOutbox(); resend.reset();
    expect((await db.query(`select 1 from users where lower(email) = 'boss@test.dev'`))).toHaveLength(0); // boss has no account at all
    const enq = (await USER('POST', '/api/enquiries', { category: 'ecommerce' })).json;
    expect((await USER('PUT', `/api/enquiries/${enq.id}/answers`, { answers: {}, custom_requirements: 'A shop that sells handmade soap with card payments.' })).status).toBe(200);
    expect((await USER('POST', `/api/enquiries/${enq.id}/submit`)).status).toBe(200);
    const admin = await rows(`kind = 'admin'`);
    expect(admin.map((r: any) => r.to_email).sort()).toEqual(['admin@test.dev', 'boss@test.dev']);
    for (const r of admin) { expect(r.subject).toMatch(/^\[Creston\] New enquiry CRS-/); expect(r.body).toContain(`/admin/enquiries/${enq.id}`); expect(r).toMatchObject({ status: 'queued', delivered: false }); }
    await mail.processOutbox(db); expect(resend.requests.map((r) => r.body.to[0])).toEqual(expect.arrayContaining(['admin@test.dev', 'boss@test.dev']));
  });

  it('chat-style notifications are coalesced to one email per project per hour', async () => {
    await clearOutbox(); const { notifyAdmins } = await import('../server/lib/audit');
    await notifyAdmins(db, 'message', 'New message on P-1', 'hi', '/admin/projects/p1'); await notifyAdmins(db, 'message', 'New message on P-1', 'hi again', '/admin/projects/p1');
    expect(await rows(`kind = 'admin'`)).toHaveLength(2); // one per admin address, not four
  });

  it('the in-app "system" alert used for mail failures never emails (no alert loops)', async () => {
    await clearOutbox(); const { notifyAdmins } = await import('../server/lib/audit');
    await notifyAdmins(db, 'system', 'An email could not be delivered', 'detail', '/admin/outbox'); expect(await rows()).toHaveLength(0);
  });
});

describe('admin outbox API', () => {
  it('lists honest status, hides sign-in content, and lets an admin retry a failed (non-sign-in) email', async () => {
    await clearOutbox(); resend.reset(); resend.mode = '422'; await mail.enqueueMail(db, { to: 'bad@test.dev', subject: 'Broken', body: 'Visible body' }); await mail.processOutbox(db);
    resend.mode = 'ok'; await USER('POST', '/api/auth/request', { email: 'someone@test.dev' });
    const list = (await ADMIN('GET', '/api/admin/outbox')).json;
    const failed = list.find((m: any) => m.subject === 'Broken'); expect(failed).toMatchObject({ status: 'failed', delivered: false, body: 'Visible body' });
    const auth = list.find((m: any) => m.kind === 'auth'); expect(auth).toMatchObject({ status: 'sent', body: null });
    expect((await USER('POST', `/api/admin/outbox/${failed.id}/retry`, {})).status).toBe(403); // clients cannot
    expect((await ADMIN('POST', `/api/admin/outbox/${auth.id}/retry`, {})).status).toBe(409); // sign-in emails are never retried
    expect((await ADMIN('POST', `/api/admin/outbox/${failed.id}/retry`, {})).status).toBe(200);
    expect((await rows('id = $1', [failed.id]))[0]).toMatchObject({ status: 'queued', attempts: 0 });
    expect((await ADMIN('POST', `/api/admin/outbox/${failed.id}/retry`, {})).status).toBe(409); // only failed rows
    expect((await db.one(`select count(*)::int as n from audit_logs where action = 'outbox.retry'`)).n).toBe(1);
  });
});

describe('legacy data redaction (migration 002)', () => {
  it('overwrites stored sign-in codes and classifies old rows without deleting any', async () => {
    const { default: pg } = await import('pg').catch(() => ({ default: null as any })); void pg;
    const fs = await import('node:fs'); const sql = fs.readFileSync(new URL('../server/migrations/002_mail_queue_and_storage.sql', import.meta.url), 'utf8');
    const { PGlite } = await import('@electric-sql/pglite'); const lite = new PGlite();
    await lite.exec(`create table outbox (id bigserial primary key, to_email text not null, subject text not null, body text not null, delivered boolean not null default false, provider_note text, created_at timestamptz not null default now());
      create table uploaded_assets (id serial primary key);
      insert into outbox (to_email, subject, body, delivered) values ('a@x.dev','Your sign-in code','Your sign-in code is 123456. link https://x/auth/verify?token=SECRET', true),
        ('b@x.dev','Your quotation','Please review', true), ('c@x.dev','Questions','Answer please', false);`);
    await lite.exec(sql); await lite.exec(sql); // applying twice must be harmless
    const r = (await lite.query<any>('select to_email, kind, status, body, delivered from outbox order by id')).rows;
    expect(r).toHaveLength(3); // nothing deleted
    expect(r[0]).toMatchObject({ kind: 'auth', status: 'sent', body: '[sign-in code redacted]' }); expect(JSON.stringify(r)).not.toMatch(/123456|SECRET/);
    expect(r[1]).toMatchObject({ status: 'sent', body: 'Please review' }); expect(r[2]).toMatchObject({ status: 'failed', delivered: false, body: 'Answer please' });
    await lite.close();
  });
});


// ═════════════════════════════ retry schedule, 24-hour idempotency window, 409 handling, retry rounds
describe('retry schedule stays inside the provider idempotency window', () => {
  it('every scheduled attempt starts within the 23 h cut-off (and so within Resend\'s 24 h key memory)', () => {
    expect(mail.BACKOFF_SECONDS).toHaveLength(mail.MAX_ATTEMPTS - 1);
    let t = 0; const starts = [0]; for (const w of mail.BACKOFF_SECONDS) { t += w; starts.push(t); }
    expect(starts).toHaveLength(mail.MAX_ATTEMPTS);
    expect(Math.max(...starts)).toBeLessThanOrEqual(mail.RETRY_WINDOW_SECONDS); expect(mail.RETRY_WINDOW_SECONDS).toBeLessThan(24 * 3600);
    expect(starts.map((s) => +(s / 3600).toFixed(1))).toEqual([0, 0.0, 0.1, 0.6, 2.6, 8.6, 20.6]); // documented schedule: 1 m, 6 m, 36 m, 2.6 h, 8.6 h, 20.6 h
  });

  it('never starts an attempt after the window: an old round is failed (not sent), and the admin is told', async () => {
    await clearOutbox(); resend.reset(); await mail.enqueueMail(db, { to: 'late@test.dev', subject: 'Too late', body: 'x' });
    await db.query(`update outbox set attempts = 3, first_attempt_at = now() - interval '24 hours', next_attempt_at = now(), ambiguous = true`); const gave: any[] = [];
    const run = await mail.processOutbox(db, { onGiveUp: async (r) => { gave.push(r); } });
    expect(resend.requests).toHaveLength(0); // the provider is NOT contacted: its idempotency memory may have expired, so a send could duplicate
    expect(run.failed).toBe(1); expect(gave).toHaveLength(1);
    expect((await rows())[0]).toMatchObject({ status: 'failed', delivered: false, last_error: expect.stringMatching(/retry window expired/) });
  });

  it('a round still inside the window is retried normally', async () => {
    await clearOutbox(); resend.reset(); await mail.enqueueMail(db, { to: 'ok@test.dev', subject: 'Still fine', body: 'x' });
    await db.query(`update outbox set attempts = 2, first_attempt_at = now() - interval '20 hours', next_attempt_at = now()`);
    expect(await mail.processOutbox(db)).toMatchObject({ sent: 1 }); expect(resend.requests).toHaveLength(1);
  });
});

describe('HTTP 409 (idempotency conflicts) are handled by their meaning', () => {
  const one = async (mode: Mode) => { await clearOutbox(); resend.reset(); resend.mode = mode; await mail.enqueueMail(db, { to: 'c@test.dev', subject: 'Conflict', body: 'x' }); const run = await mail.processOutbox(db); resend.mode = 'ok'; return { run, row: (await rows())[0] }; };
  it('concurrent_idempotent_requests → retry later with the same key', async () => {
    const { run, row } = await one('409c'); expect(run).toMatchObject({ retrying: 1, failed: 0 });
    expect(row).toMatchObject({ status: 'queued', last_error: 'provider HTTP 409 concurrent_idempotent_requests', ambiguous: true });
  });
  it('invalid_idempotent_request (same key, different payload) → permanent, never auto-retried', async () => {
    const { run, row } = await one('409i'); expect(run).toMatchObject({ failed: 1, retrying: 0 });
    expect(row).toMatchObject({ status: 'failed', last_error: 'provider HTTP 409 invalid_idempotent_request', ambiguous: false });
  });
  it('an unrecognised 409 is treated as permanent too (no endless loop)', async () => {
    const { run, row } = await one('409x'); expect(run).toMatchObject({ failed: 1 }); expect(row).toMatchObject({ status: 'failed', last_error: 'provider HTTP 409' });
  });
});

describe('manual retries start a new round with a new idempotency key', () => {
  it('after a payload change (e.g. a corrected sender) the retry is a fresh, distinct send', async () => {
    await clearOutbox(); resend.reset(); const prevFrom = process.env.MAIL_FROM;
    await mail.enqueueMail(db, { to: 'fix@test.dev', subject: 'Fix sender', body: 'x' });
    resend.mode = '409i'; await mail.processOutbox(db); resend.mode = 'ok'; const first = resend.requests[0];
    const failed = (await rows())[0]; expect(failed).toMatchObject({ status: 'failed', retry_round: 0, ambiguous: false });
    process.env.MAIL_FROM = 'Creston <billing@creston-studio.com>';
    try {
      expect((await ADMIN('POST', `/api/admin/outbox/${failed.id}/retry`, {})).status).toBe(200); // not ambiguous → no confirmation needed
      expect((await rows())[0]).toMatchObject({ status: 'queued', attempts: 0, retry_round: 1, first_attempt_at: null });
      resend.reset(); await mail.processOutbox(db); const second = resend.requests[0];
      expect(first.headers['idempotency-key']).toBe(`creston-outbox-${failed.id}-r0`); expect(second.headers['idempotency-key']).toBe(`creston-outbox-${failed.id}-r1`);
      expect(second.body.from).toBe('Creston <billing@creston-studio.com>'); expect((await rows())[0]).toMatchObject({ status: 'sent', delivered: true });
    } finally { process.env.MAIL_FROM = prevFrom; }
  });

  it('an ambiguous failure (provider may have delivered it) needs the admin to accept a possible duplicate', async () => {
    await clearOutbox(); resend.reset(); await mail.enqueueMail(db, { to: 'maybe@test.dev', subject: 'Maybe delivered', body: 'x' });
    await db.query('update outbox set attempts = $1, first_attempt_at = now()', [mail.MAX_ATTEMPTS - 1]); resend.mode = 'hang'; await mail.processOutbox(db); resend.reset();
    const f = (await rows())[0]; expect(f).toMatchObject({ status: 'failed', ambiguous: true, last_error: 'provider timed out' });
    expect((await ADMIN('GET', '/api/admin/outbox')).json.find((m: any) => m.id === f.id).ambiguous).toBe(true); // the UI is told, so it can warn
    const refused = await ADMIN('POST', `/api/admin/outbox/${f.id}/retry`, {}); expect(refused.status).toBe(409); expect(refused.json.error).toMatch(/duplicate/i);
    expect((await rows())[0]).toMatchObject({ status: 'failed', retry_round: 0 }); // nothing changed
    expect((await ADMIN('POST', `/api/admin/outbox/${f.id}/retry`, { acknowledge_duplicate_risk: true })).status).toBe(200);
    expect((await rows())[0]).toMatchObject({ status: 'queued', retry_round: 1, ambiguous: false });
    expect((await db.one(`select meta from audit_logs where action = 'outbox.retry' order by id desc limit 1`)).meta.acknowledged_duplicate_risk).toBe(true); // the decision is audited
  });

  it('sign-in emails use a unique key per send and are never auto-retried', async () => {
    resend.reset(); await mail.sendAuthEmail(db, 'k1@test.dev', 'Your sign-in code', 'code 111111'); await mail.sendAuthEmail(db, 'k1@test.dev', 'Your sign-in code', 'code 222222');
    const keys = resend.requests.map((r) => r.headers['idempotency-key']); expect(new Set(keys).size).toBe(2); expect(keys.every((k) => String(k).startsWith('creston-auth-'))).toBe(true);
    resend.mode = '500'; await mail.sendAuthEmail(db, 'k2@test.dev', 'Your sign-in code', 'code 333333'); resend.mode = 'ok';
    await db.query(`delete from outbox where kind <> 'auth'`); // (other tests' queued mail would legitimately be sent; isolate the sign-in rows)
    const before = resend.requests.length; await mail.processOutbox(db); expect(resend.requests.length).toBe(before); // the failed sign-in row is not picked up by the worker
    expect((await db.one(`select status from outbox where to_email = 'k2@test.dev'`)).status).toBe('failed');
  });
});

describe('a failed sign-in email explains itself in the server log (never the code, the link or the key)', () => {
  const attempt = async (mode: Mode, email: string) => {
    resend.reset(); resend.mode = mode;
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = await agent()('POST', '/api/auth/request', { email });
    const logged = spy.mock.calls.map((c) => c.map(String).join(' ')).join('\n'); spy.mockRestore(); resend.mode = 'ok';
    const sent = resend.requests.at(-1)?.body?.text ?? '';
    return { r, logged, code: /\b(\d{6})\b/.exec(sent)?.[1], link: /token=([A-Za-z0-9_-]+)/.exec(sent)?.[1] };
  };
  const neverLeaks = (x: { logged: string; code?: string; link?: string }) => {
    expect(x.code).toMatch(/^\d{6}$/); expect(x.link).toBeTruthy();
    expect(x.logged).not.toContain(x.code!); expect(x.logged).not.toContain(x.link!); expect(x.logged).not.toContain(KEY); expect(x.logged).not.toContain('Your sign-in code is');
  };
  it('an invalid API key: the user gets the generic 503; the log names Resend\'s reason and what to fix', async () => {
    const x = await attempt('badkey', 'reader@test.dev');
    expect(x.r.status).toBe(503); expect(x.r.json.error).toMatch(/could not send your sign-in email/);
    expect(x.logged).toMatch(/\[mail\] sign-in email to r\*\*\*@test\.dev was NOT sent \(from domain creston-studio\.com\): provider HTTP 401 validation_error — Resend says: "API key is invalid"\. Resend rejected RESEND_API_KEY/);
    neverLeaks(x);
    // the stored outbox note is unchanged (metadata only, no body)
    expect((await rows(`kind = 'auth' and to_email = $1`, ['reader@test.dev'])).at(-1)).toMatchObject({ status: 'failed', delivered: false, body: '', last_error: 'provider HTTP 401 validation_error' });
  });
  it('an unverified sending domain', async () => {
    const x = await attempt('unverified', 'writer@test.dev');
    expect(x.r.status).toBe(503); expect(x.logged).toMatch(/domain is not verified.*The MAIL_FROM domain is not verified in Resend/s); neverLeaks(x);
  });
  it("Resend's test mode (only the account owner's own address can receive)", async () => {
    const x = await attempt('testonly', 'someone@test.dev');
    expect(x.logged).toMatch(/You can only send testing emails.*Resend only delivers to your own Resend account address/s); neverLeaks(x);
  });
  it('Resend unreachable', async () => {
    const url = process.env.RESEND_API_URL; process.env.RESEND_API_URL = 'http://127.0.0.1:9/emails';
    try { const x = await attempt('ok', 'offline@test.dev'); expect(x.r.status).toBe(503); expect(x.logged).toMatch(/could not reach the provider\. The server could not reach api\.resend\.com/); expect(x.logged).not.toContain(KEY); }
    finally { process.env.RESEND_API_URL = url; }
  });
  it('a successful send logs nothing and still answers 200', async () => {
    const x = await attempt('ok', 'fine@test.dev'); expect(x.r.status).toBe(200); expect(x.logged).toBe('');
  });
  it('the provider text is sanitised before logging', () => {
    expect(mail.safeProviderDetail('bad key re_AbC123xyz_9 for code 123456\n\tend')).toBe('bad key re_… for code •••••• end');
    expect(mail.safeProviderDetail(undefined)).toBe('');
  });
});
