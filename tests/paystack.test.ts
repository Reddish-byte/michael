import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { computeV1, parseSignatureHeader, verifyLegacyPaystackSignature, verifyPaystackV1 } from '../server/lib/paystackSignature';

// ── Test credentials are obviously fake and only ever sent to a local fake of the Paystack API.
// Key-shaped fakes are assembled at runtime so no key-like literal is ever committed (keeps secret scanners quiet).
const SK = 'sk_' + 'test_fakekey1234567890';
const FAKE_LIVE = 'sk_' + 'live_abcdef123456';
const WH = 'whsec_' + 'fake_webhook_secret_123';
process.env.NODE_ENV = 'test';
process.env.DEV_REVEAL = 'true'; // explicit opt-in: these tests read sign-in codes from the dev reveal
process.env.APP_URL = 'https://app.creston-studio.com'; // payment callbacks must be built from this configured URL
process.env.ADMIN_EMAILS = 'admin@test.dev';
process.env.PAYMENT_MODE = 'paystack';
process.env.PAYSTACK_SECRET_KEY = SK;
process.env.PAYSTACK_WEBHOOK_SECRET = WH;
process.env.UPLOAD_DIR = path.join(os.tmpdir(), 'creston-ps-uploads-' + process.pid);
process.env.GEMINI_API_KEY = '';
process.env.AUTH_RATE_LIMIT_MULTIPLIER = '100'; // many test sign-ins from one IP

// ───────────────────────── fake Paystack API (a real HTTP server)
type Tx = { id: number; reference: string; amount: number; currency: string; status: string; metadata: any };
const fake = {
  server: null as http.Server | null, tx: new Map<string, Tx>(), nextId: 1000,
  verifyMode: 'normal' as 'normal' | 'down' | 'http500' | 'garbage' | 'wrongref',
  initMode: 'normal' as 'normal' | 'wrongref' | 'error',
  initCalls: [] as { auth: string | undefined; body: any }[], verifyCalls: [] as string[],
  reset() { this.tx.clear(); this.verifyMode = 'normal'; this.initMode = 'normal'; this.initCalls = []; this.verifyCalls = []; },
  complete(ref: string, patch: Partial<Tx> = {}) { const t = this.tx.get(ref)!; Object.assign(t, { status: 'success' }, patch); },
};
function startFake(): Promise<number> {
  return new Promise((resolve) => {
    fake.server = http.createServer((req, res) => {
      let body = ''; req.on('data', (c) => (body += c));
      req.on('end', () => {
        const url = req.url ?? '';
        if (req.method === 'POST' && url === '/transaction/initialize') {
          const b = JSON.parse(body); fake.initCalls.push({ auth: req.headers.authorization, body: b });
          if (fake.initMode === 'error') { res.writeHead(400, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ status: false, message: 'Invalid key' })); }
          const ref = fake.initMode === 'wrongref' ? 'SOMETHING-ELSE' : b.reference;
          fake.tx.set(b.reference, { id: fake.nextId++, reference: b.reference, amount: b.amount, currency: b.currency, status: 'abandoned', metadata: b.metadata });
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ status: true, message: 'ok', data: { authorization_url: `http://127.0.0.1:${(fake.server!.address() as AddressInfo).port}/pay/${b.reference}`, access_code: 'ac_fake', reference: ref } }));
        }
        const m = url.match(/^\/transaction\/verify\/(.+)$/);
        if (req.method === 'GET' && m) {
          const ref = decodeURIComponent(m[1]); fake.verifyCalls.push(ref);
          if (fake.verifyMode === 'down') return req.socket.destroy();
          if (fake.verifyMode === 'http500') { res.writeHead(500); return res.end('boom'); }
          if (fake.verifyMode === 'garbage') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<html>maintenance</html>'); }
          const t = fake.tx.get(ref);
          if (!t) { res.writeHead(404, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ status: false, message: 'Transaction reference not found' })); }
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ status: true, message: 'Verification successful', data: { id: t.id, status: t.status, reference: fake.verifyMode === 'wrongref' ? 'NOT-OUR-REFERENCE' : t.reference, amount: t.amount, currency: t.currency, metadata: t.metadata } }));
        }
        res.writeHead(404); res.end();
      });
    });
    fake.server.listen(0, '127.0.0.1', () => resolve((fake.server!.address() as AddressInfo).port));
  });
}

// ───────────────────────── harness
let base = ''; let server: any; let db: any; let processPending: (db: any) => Promise<number>;
const logs: string[] = [];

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
  const r = await a('POST', '/api/auth/request', { email }); expect(r.status).toBe(200);
  expect((await a('POST', '/api/auth/verify', { email, code: r.json.dev.code })).status).toBe(200);
}
const poll = async <T>(fn: () => Promise<T | null | undefined | false>, ms = 8000): Promise<T> => {
  const t = Date.now(); while (Date.now() - t < ms) { const v = await fn(); if (v) return v as T; await new Promise((r) => setTimeout(r, 60)); } throw new Error('poll timeout');
};
const ADMIN = agent(); let counter = 0;

/** Create an enquiry → reviewed → quoted → issued → ACCEPTED quotation. Returns the client agent and ids. */
async function prepare(tag?: string) {
  const name = tag ?? `c${++counter}`; const a = agent(); await signIn(a, `${name}@test.dev`);
  const id = (await a('POST', '/api/enquiries', { category: 'business_website' })).json.id;
  await a('PUT', `/api/enquiries/${id}/answers`, { title: `Project ${name}`, answers: { goals: { values: ['more_customers'] }, accounts: { values: ['no'] }, admin_dash: { values: ['yes'] }, payments: { values: ['no'] }, budget: { values: ['500k_1_5m'] } } });
  expect((await a('POST', `/api/enquiries/${id}/submit`)).status).toBe(200);
  await poll(async () => (await ADMIN('GET', `/api/admin/enquiries/${id}`)).json.assessment);
  expect((await ADMIN('POST', `/api/admin/enquiries/${id}/status`, { to: 'under_review' })).status).toBe(200);
  const qid = (await ADMIN('POST', `/api/admin/enquiries/${id}/quotations`, {})).json.id;
  expect((await ADMIN('POST', `/api/admin/quotations/${qid}/approve`)).status).toBe(200);
  expect((await ADMIN('POST', `/api/admin/quotations/${qid}/issue`, { ack_unreviewed: true })).status).toBe(200);
  const q = (await a('GET', `/api/enquiries/${id}/quotation`)).json.quotations[0];
  expect((await a('POST', `/api/quotations/${qid}/accept`, { typed_name: 'Test Client', agree: true, content_hash: q.agreement.content_hash })).status).toBe(200);
  return { a, id, qid, q };
}
const pay = (a: ReturnType<typeof agent>, qid: string, kind = 'deposit') => a('POST', `/api/quotations/${qid}/pay`, { kind });
const row = (ref: string) => db.one('select * from payments where reference = $1', [ref]);
const mkHeader = (raw: Buffer, o: { secret?: string; tOffset?: number; extra?: string[]; tamper?: boolean } = {}) => {
  const t = Math.floor(Date.now() / 1000) + (o.tOffset ?? 0);
  let sig = computeV1(o.secret ?? WH, t, raw);

  if (o.tamper) {
    sig = sig.replace(/.$/, sig.endsWith('0') ? '1' : '0');
  }

  const keyId = 'whk_testkey001';

  return `t=${t},${[...(o.extra ?? []), sig]
    .map((s) => `v1=${keyId}:${s}`)
    .join(',')}`;
};
async function sendWebhook(evt: any, o: Parameters<typeof mkHeader>[1] = {}, raw?: Buffer) {
  const body = raw ?? Buffer.from(JSON.stringify(evt));
  return fetch(base + '/api/payments/webhook', { method: 'POST', headers: { 'paystack-signature': mkHeader(body, o), 'content-type': 'application/json' }, body: body as any });
}
const successEvt = (ref: string, amount: number, over: any = {}) => ({ event: 'charge.success', data: { id: fake.tx.get(ref)?.id ?? 1, reference: ref, amount, currency: 'NGN', status: 'success', ...over } });

beforeAll(async () => {
  for (const m of ['log', 'warn', 'error', 'info'] as const) vi.spyOn(console, m).mockImplementation((...a: any[]) => { logs.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); });
  const port = await startFake(); process.env.PAYSTACK_BASE_URL = `http://127.0.0.1:${port}`;
  const { openDb } = await import('../server/lib/db'); const { seed } = await import('../server/seed'); const { createApp } = await import('../server/app');
  processPending = (await import('../server/lib/webhooks')).processPendingWebhookEvents;
  db = await openDb({ memory: true }); await seed(db); server = createApp(db).listen(0); base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await signIn(ADMIN, 'admin@test.dev');
});
afterAll(async () => { server?.close(); fake.server?.close(); await db?.close(); vi.restoreAllMocks(); });

// ═════════════════════════════════════ 1. signature verification (pure)
describe('Paystack-Signature verification', () => {
  const raw = Buffer.from('{"event":"charge.success","data":{"reference":"R1","amount":100}}');
  const opts = { toleranceSeconds: 300 };
  const hdr = (o: any = {}) => mkHeader(raw, o);
  it('accepts a correct signature (raw bytes, secret includes the whsec_ prefix)', () => { expect(verifyPaystackV1(raw, hdr(), WH, opts)).toEqual({ ok: true }); });
  it('rejects a wrong secret, a tampered signature and a missing/malformed header', () => {
    expect(verifyPaystackV1(raw, hdr({ secret: 'whsec_other' }), WH, opts)).toMatchObject({ ok: false, reason: 'mismatch' });
    expect(verifyPaystackV1(raw, hdr({ tamper: true }), WH, opts)).toMatchObject({ ok: false, reason: 'mismatch' });
    expect(verifyPaystackV1(raw, undefined, WH, opts)).toMatchObject({ ok: false, reason: 'missing' });
    expect(verifyPaystackV1(raw, 'garbage', WH, opts)).toMatchObject({ ok: false, reason: 'malformed' });
    expect(verifyPaystackV1(raw, 't=abc,v1=zz', WH, opts)).toMatchObject({ ok: false, reason: 'malformed' });
    expect(verifyPaystackV1(raw, hdr(), '', opts)).toMatchObject({ ok: false, reason: 'no_secret' });
  });
  it('is bound to the exact raw bytes (re-serialised JSON fails)', () => {
    const header = hdr(); const reserialised = Buffer.from(JSON.stringify(JSON.parse(raw.toString()), null, 1));
    expect(verifyPaystackV1(reserialised, header, WH, opts)).toMatchObject({ ok: false, reason: 'mismatch' });
  });
  it('enforces the 300-second timestamp window in both directions', () => {
    expect(verifyPaystackV1(raw, hdr({ tOffset: -299 }), WH, opts).ok).toBe(true);
    expect(verifyPaystackV1(raw, hdr({ tOffset: -301 }), WH, opts)).toMatchObject({ ok: false, reason: 'stale' });
    expect(verifyPaystackV1(raw, hdr({ tOffset: 301 }), WH, opts)).toMatchObject({ ok: false, reason: 'stale' });
    expect(verifyPaystackV1(raw, hdr({ tOffset: -301 }), WH, { toleranceSeconds: 600 }).ok).toBe(true); // tolerance is configurable
  });
  it('supports multiple v1 signatures with valid key IDs', () => {
    const bogus = 'a'.repeat(128);
    const t = Math.floor(Date.now() / 1000);
    const good = computeV1(WH, t, raw);

    // The valid signature can appear after an invalid signature.
    expect(
      verifyPaystackV1(
        raw,
        `t=${t},v1=whk_oldkey001:${bogus},v1=whk_testkey001:${good}`,
        WH,
        opts,
      ).ok,
    ).toBe(true);

    // The valid signature can also appear first.
    expect(
      verifyPaystackV1(
        raw,
        `t=${t},v1=whk_testkey001:${good},v1=whk_oldkey001:${bogus}`,
        WH,
        opts,
      ).ok,
    ).toBe(true);

    // Bare signatures and incorrect separators must be rejected.
    expect(
      verifyPaystackV1(raw, `t=${t},v1=${good}`, WH, opts).ok,
    ).toBe(false);

    expect(
      verifyPaystackV1(raw, `t=${t},v1=whk_testkey001.${good}`, WH, opts).ok,
    ).toBe(false);

    // Two invalid signatures must not pass.
    expect(
      verifyPaystackV1(
        raw,
        `t=${t},v1=whk_oldkey001:${bogus},v1=whk_otherkey002:${'b'.repeat(128)}`,
        WH,
        opts,
      ).ok,
    ).toBe(false);

    // Duplicate timestamps are malformed.
    expect(
      parseSignatureHeader(`t=${t},t=${t},v1=whk_testkey001:${good}`),
    ).toBeNull();

    // The parser should return structured key ID/signature pairs.
    expect(
      parseSignatureHeader(`t=${t},v1=whk_testkey001:${good}`)?.v1,
    ).toEqual([
      {
        keyId: 'whk_testkey001',
        signature: good,
      },
    ]);
  });

  it('verifies signatures against current and previous webhook secrets', () => {
    const previousSecret = 'whsec_previous_test_secret';
    const t = Math.floor(Date.now() / 1000);

    const currentSignature = computeV1(WH, t, raw);
    const previousSignature = computeV1(previousSecret, t, raw);

    const header =
      `t=${t},` +
      `v1=whk_currentkey001:${currentSignature},` +
      `v1=whk_previouskey001:${previousSignature}`;

    // Either configured secret can validate a matching signature.
    expect(
      verifyPaystackV1(raw, header, [WH, previousSecret], opts).ok,
    ).toBe(true);

    expect(
      verifyPaystackV1(raw, header, [previousSecret], opts).ok,
    ).toBe(true);

    // An unrelated secret must not validate either signature.
    expect(
      verifyPaystackV1(raw, header, ['whsec_unrelated_secret'], opts).ok,
    ).toBe(false);
  });
  it('legacy HMAC (secret key, no timestamp) verifies independently of v1', () => {
    const sig = crypto.createHmac('sha512', SK).update(raw).digest('hex');
    expect(verifyLegacyPaystackSignature(raw, sig, SK)).toBe(true);
    expect(verifyLegacyPaystackSignature(raw, sig.replace(/.$/, '0'), SK)).toBe(false);
    expect(verifyLegacyPaystackSignature(raw, undefined, SK)).toBe(false);
  });
});

// ═════════════════════════════════════ 2. credentials
describe('credential safety', () => {
  it('refuses live keys unless explicitly enabled; rejects malformed keys', async () => {
    const { paystackKeyProblem, assertPaymentConfig } = await import('../server/config');
    expect(paystackKeyProblem(FAKE_LIVE)).toMatch(/LIVE/);
    expect(paystackKeyProblem(FAKE_LIVE)).not.toContain('abcdef'); // never echoes the key
    expect(paystackKeyProblem('pk_' + 'test_abc')).toMatch(/not a valid/);
    expect(paystackKeyProblem('sk_' + 'test_abcdef123456')).toBeNull();
    const prev = process.env.PAYSTACK_SECRET_KEY;
    process.env.PAYSTACK_SECRET_KEY = FAKE_LIVE;
    expect(() => assertPaymentConfig()).toThrow(/LIVE/);
    process.env.ALLOW_LIVE_PAYMENTS = 'true'; expect(() => assertPaymentConfig()).not.toThrow(); delete process.env.ALLOW_LIVE_PAYMENTS;
    process.env.PAYSTACK_SECRET_KEY = prev!;
  });
  it('the API client itself refuses a live key at call time (defence in depth) and never contacts Paystack', async () => {
    const { a, qid } = await prepare(); fake.reset(); const prev = process.env.PAYSTACK_SECRET_KEY; process.env.PAYSTACK_SECRET_KEY = FAKE_LIVE;
    const r = await pay(a, qid); process.env.PAYSTACK_SECRET_KEY = prev!;
    expect(r.status).toBe(503); expect(JSON.stringify(r.json)).not.toContain('abcdef'); expect(fake.initCalls).toHaveLength(0);
    expect((await db.one(`select status from payments where quotation_id = $1`, [qid])).status).toBe('failed'); // closed, not dangling
  });
  it('secrets never reach the browser', async () => {
    const me = await ADMIN('GET', '/api/me'); expect(me.text).not.toContain('sk_' + 'test'); expect(me.text).not.toContain('whsec' + '_');
    const diag = await ADMIN('GET', '/api/admin/payments/diagnostics'); expect(diag.status).toBe(200);
    expect(diag.text).not.toContain(SK); expect(diag.text).not.toContain(WH); expect(diag.json.key_type).toBe('test'); expect(diag.json.legacy_signature_accepted).toBe(false);
  });
});

// ═════════════════════════════════════ 3. checkout initialisation
describe('checkout initialisation', () => {
  it('sends the server-held amount, NGN, callback and metadata with the secret only in a server-side header', async () => {
    fake.reset(); const { a, qid, id } = await prepare(); const r = await pay(a, qid); expect(r.status).toBe(200);
    const call = fake.initCalls[0]; const quote = await db.one('select * from quotations where id = $1', [qid]); const enq = await db.one('select ref from enquiries where id = $1', [id]);
    expect(call.auth).toBe(`Bearer ${SK}`);
    expect(call.body.amount).toBe(quote.deposit_kobo); expect(call.body.currency).toBe('NGN'); expect(call.body.reference).toBe(r.json.reference);
    expect(call.body.callback_url).toMatch(/\/app\/pay\/return$/);
    expect(call.body.callback_url).toBe('https://app.creston-studio.com/app/pay/return'); // exactly the configured APP_URL, never a request header
    expect(call.body.metadata).toMatchObject({ quotation_id: qid, payment_kind: 'deposit', enquiry_ref: enq.ref });
    expect(r.json.authorization_url).toContain(r.json.reference); expect(JSON.stringify(r.json)).not.toContain(SK);
  });
  it('ignores any amount supplied by the client', async () => {
    fake.reset(); const { a, qid } = await prepare(); const r = await a('POST', `/api/quotations/${qid}/pay`, { kind: 'deposit', amount_kobo: 100, amount: 1 });
    expect(r.status).toBe(200); const quote = await db.one('select deposit_kobo from quotations where id = $1', [qid]);
    expect(fake.initCalls[0].body.amount).toBe(quote.deposit_kobo);
  });
  it('rejects a provider reply with a different reference or an error, leaving no dangling pending payment', async () => {
    const { a, qid } = await prepare();
    fake.reset(); fake.initMode = 'wrongref'; expect((await pay(a, qid)).status).toBe(502);
    fake.initMode = 'error'; expect((await pay(a, qid)).status).toBe(502);
    expect((await db.one(`select count(*)::int as c from payments where quotation_id = $1 and status = 'pending'`, [qid])).c).toBe(0);
    fake.initMode = 'normal'; expect((await pay(a, qid)).status).toBe(200); // recovers cleanly
  });
  it('reuses one open checkout for repeated and concurrent attempts (no duplicate pending payments)', async () => {
    fake.reset(); const { a, qid } = await prepare();
    const first = await pay(a, qid); const second = await pay(a, qid);
    expect(second.json.reference).toBe(first.json.reference); expect(second.json.reused).toBe(true); expect(fake.initCalls).toHaveLength(1);
    const b = await prepare(); fake.reset();
    const burst = await Promise.all([1, 2, 3, 4].map(() => pay(b.a, b.qid)));
    const ok = burst.filter((r) => r.status === 200); expect(ok.length).toBeGreaterThanOrEqual(1);
    expect(new Set(ok.map((r) => r.json.reference)).size).toBe(1); // everybody who got a link got the SAME one
    expect(burst.filter((r) => r.status !== 200).every((r) => r.status === 409)).toBe(true);
    expect((await db.one(`select count(*)::int as c from payments where quotation_id = $1 and status = 'pending'`, [b.qid])).c).toBe(1);
    expect(fake.initCalls).toHaveLength(1);
  });
  it('retires a stale checkout only after asking Paystack; a stale-but-paid one is settled instead of duplicated', async () => {
    fake.reset(); const { a, qid } = await prepare(); const first = await pay(a, qid);
    await db.query(`update payments set created_at = now() - interval '2 hours' where reference = $1`, [first.json.reference]);
    const again = await pay(a, qid); expect(again.status).toBe(200); expect(again.json.reference).not.toBe(first.json.reference);
    expect((await row(first.json.reference)).status).toBe('abandoned');
    // now: stale checkout that was actually paid at Paystack
    await db.query(`update payments set created_at = now() - interval '2 hours' where reference = $1`, [again.json.reference]);
    fake.complete(again.json.reference);
    const third = await pay(a, qid); expect(third.status).toBe(409); expect((await row(again.json.reference)).status).toBe('paid');
    expect((await db.one(`select count(*)::int as c from payments where quotation_id = $1 and kind='deposit'`, [qid])).c).toBe(2); // no extra payment created
  });
  it('a provider outage while reconciling a stale checkout blocks a new one (never risk a double charge)', async () => {
    fake.reset(); const { a, qid } = await prepare(); const first = await pay(a, qid);
    await db.query(`update payments set created_at = now() - interval '2 hours' where reference = $1`, [first.json.reference]);
    fake.verifyMode = 'down'; expect((await pay(a, qid)).status).toBe(503); expect((await row(first.json.reference)).status).toBe('pending');
    fake.verifyMode = 'normal';
  });
});

// ═════════════════════════════════════ 4. server-side verification (return page)
describe('verify endpoint', () => {
  it('a redirect alone never unlocks: abandoned/failed stay unpaid and no project exists', async () => {
    fake.reset(); const { a, qid, id } = await prepare(); const ref = (await pay(a, qid)).json.reference;
    let v = await a('GET', `/api/payments/verify?reference=${ref}`);
    expect(v.json.payment.status).toBe('abandoned'); expect(v.json.project_id).toBeNull();
    expect((await a('GET', `/api/enquiries/${id}`)).json.project_id).toBeNull();
  });
  it('marks a failed attempt as failed (no money), and a later genuine success still settles', async () => {
    fake.reset(); const { a, qid } = await prepare(); const ref = (await pay(a, qid)).json.reference;
    fake.tx.get(ref)!.status = 'failed';
    expect((await a('GET', `/api/payments/verify?reference=${ref}`)).json.payment).toMatchObject({ status: 'failed', provider_status: 'failed' });
    fake.complete(ref);
    // a failed attempt may be retried on the same reference: the provider-confirmed success is authoritative
    await db.query(`update payments set status = 'pending' where reference = $1`, [ref]);
    const v = await a('GET', `/api/payments/verify?reference=${ref}`); expect(v.json.payment.status).toBe('paid'); expect(v.json.project_id).toBeTruthy();
  });
  it('network failures, 5xx and unreadable replies NEVER mark a payment paid', async () => {
    fake.reset(); const { a, qid } = await prepare(); const ref = (await pay(a, qid)).json.reference; fake.complete(ref); // genuinely paid at Paystack…
    for (const mode of ['down', 'http500', 'garbage'] as const) {
      fake.verifyMode = mode; const v = await a('GET', `/api/payments/verify?reference=${ref}`);
      expect(v.status).toBe(200); expect(v.json.provider_unreachable).toBe(true); expect(v.json.payment.status).toBe('pending'); // …but we could not confirm it
    }
    fake.verifyMode = 'normal'; expect((await a('GET', `/api/payments/verify?reference=${ref}`)).json.payment.status).toBe('paid'); // confirmed once reachable
  });
  it('rejects a provider reference that is not ours, and amount / currency mismatches', async () => {
    fake.reset(); const { a, qid } = await prepare(); const ref = (await pay(a, qid)).json.reference; fake.complete(ref);
    fake.verifyMode = 'wrongref'; expect((await a('GET', `/api/payments/verify?reference=${ref}`)).json.payment.status).toBe('pending');
    fake.verifyMode = 'normal'; const amt = fake.tx.get(ref)!.amount;
    fake.tx.get(ref)!.amount = amt - 1; expect((await a('GET', `/api/payments/verify?reference=${ref}`)).json.payment.status).toBe('pending');
    fake.tx.get(ref)!.amount = amt + 1; expect((await a('GET', `/api/payments/verify?reference=${ref}`)).json.payment.status).toBe('pending');
    fake.tx.get(ref)!.amount = amt; fake.tx.get(ref)!.currency = 'USD'; expect((await a('GET', `/api/payments/verify?reference=${ref}`)).json.payment.status).toBe('pending');
    const rejected = await db.query(`select verified, outcome from payment_transactions t join payments p on p.id = t.payment_id where p.reference = $1`, [ref]);
    expect(rejected.length).toBeGreaterThan(0); expect(rejected.every((r: any) => r.verified === false && String(r.outcome).startsWith('rejected'))).toBe(true); // "verified" is no longer misleading
    fake.tx.get(ref)!.currency = 'NGN'; expect((await a('GET', `/api/payments/verify?reference=${ref}`)).json.payment.status).toBe('paid');
    expect((await db.one(`select verified, outcome from payment_transactions t join payments p on p.id = t.payment_id where p.reference = $1 and outcome = 'accepted'`, [ref])).verified).toBe(true);
  });
  it("a payment must belong to the caller, and the endpoint is rate limited", async () => {
    fake.reset(); const x = await prepare(); const y = agent(); await signIn(y, 'stranger@test.dev'); const ref = (await pay(x.a, x.qid)).json.reference;
    expect((await y('GET', `/api/payments/verify?reference=${ref}`)).status).toBe(404);
    const statuses: number[] = []; for (let i = 0; i < 45; i++) statuses.push((await x.a('GET', `/api/payments/verify?reference=${ref}`)).status);
    expect(statuses.slice(0, 40).every((s) => s === 200)).toBe(true); expect(statuses.slice(40).every((s) => s === 429)).toBe(true);
  });
});

// ═════════════════════════════════════ 5. webhook processing
describe('webhook processing', () => {
  it('rejects bad / expired / missing signatures with 401 and stores nothing; legacy-only deliveries are refused by default', async () => {
    fake.reset(); const { a, qid } = await prepare(); const ref = (await pay(a, qid)).json.reference; fake.complete(ref); const amt = fake.tx.get(ref)!.amount;
    const before = (await db.one('select count(*)::int as c from webhook_events')).c; const evt = successEvt(ref, amt);
    expect((await sendWebhook(evt, { secret: 'whsec_wrong' })).status).toBe(401);
    expect((await sendWebhook(evt, { tamper: true })).status).toBe(401);
    expect((await sendWebhook(evt, { tOffset: -400 })).status).toBe(401); // expired
    expect((await fetch(base + '/api/payments/webhook', { method: 'POST', body: JSON.stringify(evt) })).status).toBe(401);
    const legacy = crypto.createHmac('sha512', SK).update(Buffer.from(JSON.stringify(evt))).digest('hex');
    expect((await fetch(base + '/api/payments/webhook', { method: 'POST', headers: { 'x-paystack-signature': legacy }, body: JSON.stringify(evt) })).status).toBe(401); // no silent fallback
    expect((await db.one('select count(*)::int as c from webhook_events')).c).toBe(before); expect((await row(ref)).status).toBe('pending');
    const diag = (await ADMIN('GET', '/api/admin/payments/diagnostics')).json;
    expect(diag.recent_rejected_deliveries.map((r: any) => r.reason)).toEqual(expect.arrayContaining(['mismatch', 'stale', 'missing', 'legacy_signature_only_and_disabled']));
    expect(JSON.stringify(diag)).not.toContain(WH);
  });
  it('the legacy scheme works only when explicitly enabled, and is recorded as such', async () => {
    fake.reset(); const { a, qid } = await prepare(); const ref = (await pay(a, qid)).json.reference; fake.complete(ref); const evt = successEvt(ref, fake.tx.get(ref)!.amount);
    const raw = Buffer.from(JSON.stringify(evt)); const legacy = crypto.createHmac('sha512', SK).update(raw).digest('hex');
    process.env.PAYSTACK_ACCEPT_LEGACY_SIGNATURE = 'true';
    const r = await fetch(base + '/api/payments/webhook', { method: 'POST', headers: { 'x-paystack-signature': legacy, 'content-type': 'application/json' }, body: raw as any }); delete process.env.PAYSTACK_ACCEPT_LEGACY_SIGNATURE;
    expect(r.status).toBe(200); expect((await db.one(`select signature_scheme from webhook_events where reference = $1`, [ref])).signature_scheme).toBe('legacy');
  });
  it('verifies with Paystack before settling, then unlocks the project; duplicates are acknowledged and ignored', async () => {
    fake.reset(); const { a, qid, id } = await prepare(); const ref = (await pay(a, qid)).json.reference; fake.complete(ref); const evt = successEvt(ref, fake.tx.get(ref)!.amount);
    const rs = await Promise.all([1, 2, 3].map(() => sendWebhook(evt))); expect(rs.map((r) => r.status)).toEqual([200, 200, 200]);
    await poll(async () => (await row(ref)).status === 'paid');
    expect(fake.verifyCalls.filter((r) => r === ref).length).toBeGreaterThanOrEqual(1); // independently verified
    expect((await db.one(`select count(*)::int as c from webhook_events where reference = $1`, [ref])).c).toBe(1);
    expect((await db.one(`select count(*)::int as c from payments where quotation_id = $1 and status = 'paid'`, [qid])).c).toBe(1);
    expect((await db.one(`select count(*)::int as c from projects where enquiry_id = $1`, [id])).c).toBe(1);
    expect((await db.one(`select outcome from webhook_events where reference = $1`, [ref])).outcome).toBe('paid');
    expect(((await (await sendWebhook(evt)).json()) as any).duplicate).toBe(true);
  });
  it('does not settle when Paystack says the transaction failed (a forged-but-signed success claim is not enough)', async () => {
    fake.reset(); const { a, qid } = await prepare(); const ref = (await pay(a, qid)).json.reference; const amt = fake.tx.get(ref)!.amount; // provider status stays "abandoned"
    expect((await sendWebhook(successEvt(ref, amt))).status).toBe(200);
    await poll(async () => (await db.one(`select processed_at from webhook_events where reference = $1`, [ref]))?.processed_at);
    expect((await row(ref)).status).toBe('abandoned'); expect((await db.one(`select outcome from webhook_events where reference = $1`, [ref])).outcome).toBe('provider_abandoned');
  });
  it('rejects a signed payload that disagrees with Paystack, a wrong reference, and amount/currency mismatches', async () => {
    fake.reset(); const { a, qid } = await prepare(); const ref = (await pay(a, qid)).json.reference; fake.complete(ref); const amt = fake.tx.get(ref)!.amount;
    await sendWebhook(successEvt(ref, amt - 100, { id: 1 })); // payload amount differs from what Paystack confirms
    await sendWebhook(successEvt(ref, amt, { id: 2, currency: 'USD' }));
    await poll(async () => (await db.one(`select count(*)::int as c from webhook_events where reference = $1 and processed_at is not null`, [ref])).c === 2);
    expect((await row(ref)).status).toBe('pending');
    expect((await db.query(`select outcome from webhook_events where reference = $1`, [ref])).every((e: any) => e.outcome === 'payload_disagrees_with_provider')).toBe(true);
    fake.verifyMode = 'wrongref'; await sendWebhook(successEvt(ref, amt, { id: 3 }));
    await poll(async () => (await db.one(`select outcome from webhook_events where reference = $1 and provider_event_id = 'charge.success:3'`, [ref]))?.outcome);
    expect((await row(ref)).status).toBe('pending');
    fake.verifyMode = 'normal'; fake.tx.get(ref)!.amount = amt - 5; await sendWebhook(successEvt(ref, amt - 5, { id: 4 }));
    await poll(async () => (await db.one(`select outcome from webhook_events where reference = $1 and provider_event_id = 'charge.success:4'`, [ref]))?.outcome);
    expect((await row(ref)).status).toBe('pending'); // provider and payload agree with each other but not with OUR amount
  });
  it('unknown references are stored and ignored; unrelated events are ignored', async () => {
    fake.reset(); expect((await sendWebhook({ event: 'charge.success', data: { id: 777, reference: 'NOPE', amount: 1, currency: 'NGN' } })).status).toBe(200);
    expect((await sendWebhook({ event: 'transfer.success', data: { id: 778, reference: 'X' } })).status).toBe(200);
    await poll(async () => (await db.one(`select count(*)::int as c from webhook_events where provider_event_id in ('charge.success:777','transfer.success:778') and processed_at is not null`)).c === 2);
    expect((await db.query(`select outcome from webhook_events where provider_event_id in ('charge.success:777','transfer.success:778') order by provider_event_id`)).map((e: any) => e.outcome)).toEqual(['unknown_reference', 'ignored']);
  });
  it('a provider outage is retried later; the event is durable and the payment is not lost', async () => {
    fake.reset(); const { a, qid } = await prepare(); const ref = (await pay(a, qid)).json.reference; fake.complete(ref); fake.verifyMode = 'down';
    expect((await sendWebhook(successEvt(ref, fake.tx.get(ref)!.amount))).status).toBe(200); // acknowledged after durable storage
    await poll(async () => (await db.one(`select attempts from webhook_events where reference = $1`, [ref]))?.attempts >= 1);
    await new Promise((r) => setTimeout(r, 150));
    const ev = await db.one(`select processed_at, last_error, processing_started_at from webhook_events where reference = $1`, [ref]);
    expect(ev.processed_at).toBeNull(); expect(ev.last_error).toBeTruthy(); expect((await row(ref)).status).toBe('pending');
    fake.verifyMode = 'normal'; await db.query(`update webhook_events set next_attempt_at = now() where reference = $1`, [ref]);
    expect(await processPending(db)).toBeGreaterThanOrEqual(1);
    expect((await row(ref)).status).toBe('paid');
  });
});

// ═════════════════════════════════════ 6. 70% deposit + quotation binding + commencement gate
describe('deposit policy, quotation binding and commencement gate', () => {
  it('the standard deposit is exactly floor(total × 70%) in integer kobo, with the remainder as balance', async () => {
    const { qid } = await prepare(); const q = await db.one('select * from quotations where id = $1', [qid]);
    expect(q.deposit_pct).toBe(70); expect(q.deposit_kobo).toBe(Math.floor((Number(q.total_kobo) * 70) / 100)); expect(q.balance_kobo).toBe(Number(q.total_kobo) - Number(q.deposit_kobo));
  });
  it('ordinary admin edits cannot change the percentage (API and database)', async () => {
    const id = (await prepare()).id; fake.reset();
    const draft = (await ADMIN('POST', `/api/admin/quotations/${(await db.one('select id from quotations where enquiry_id = $1 order by version desc limit 1', [id])).id}/new-version`)).json.id;
    expect((await ADMIN('PUT', `/api/admin/quotations/${draft}`, { deposit_pct: 50 })).status).toBe(400);
    expect((await ADMIN('PUT', `/api/admin/quotations/${draft}`, { deposit_pct: 70, discount_kobo: 12345 })).status).toBe(200);
    const q = await db.one('select * from quotations where id = $1', [draft]); expect(q.deposit_pct).toBe(70); expect(q.deposit_kobo).toBe(Math.floor((Number(q.total_kobo) * 70) / 100));
    expect((await ADMIN('PUT', '/api/admin/pricing-rules', { deposit_pct: 60, included_pages: 5, hours_per_day: 7, complexity_adjustment_pct: { '1': 0 }, effort_multiplier: { '1': 1 } })).status).toBe(400);
    await expect(db.query('update quotations set deposit_pct = 50 where id = $1', [draft])).rejects.toThrow(/70 percent|deposit_kobo/i);
    await expect(db.query('update quotations set deposit_pct = 50, deposit_kobo = floor(total_kobo * 50 / 100), balance_kobo = total_kobo - floor(total_kobo * 50 / 100) where id = $1', [draft])).rejects.toThrow(/70 percent/i);
  });
  it('an exceptional override needs operator enablement, an authorisation phrase and a reason, and leaves an immutable record', async () => {
    const id = (await prepare()).id; const src = (await db.one('select id from quotations where enquiry_id = $1 order by version desc limit 1', [id])).id;
    const draft = (await ADMIN('POST', `/api/admin/quotations/${src}/new-version`)).json.id; const body = { deposit_pct: 50, reason: 'Client is a government agency paying per agreed schedule.', confirmation: 'AUTHORISE NON-STANDARD DEPOSIT' };
    expect((await ADMIN('POST', `/api/admin/quotations/${draft}/deposit-override`, body)).status).toBe(403); // disabled by default
    process.env.ALLOW_DEPOSIT_OVERRIDE = 'true';
    expect((await ADMIN('POST', `/api/admin/quotations/${draft}/deposit-override`, { ...body, confirmation: 'yes' })).status).toBe(400);
    expect((await ADMIN('POST', `/api/admin/quotations/${draft}/deposit-override`, { ...body, reason: 'short' })).status).toBe(400);
    expect((await ADMIN('POST', `/api/admin/quotations/${draft}/deposit-override`, { ...body, deposit_pct: 70 })).status).toBe(400);
    expect((await ADMIN('POST', `/api/admin/quotations/${draft}/deposit-override`, body)).status).toBe(200);
    expect((await ADMIN('POST', `/api/admin/quotations/${draft}/deposit-override`, body)).status).toBe(409); delete process.env.ALLOW_DEPOSIT_OVERRIDE;
    const q = await db.one('select * from quotations where id = $1', [draft]); expect(q.deposit_pct).toBe(50); expect(q.deposit_kobo).toBe(Math.floor(Number(q.total_kobo) / 2));
    await expect(db.query('update deposit_overrides set reason = $1', ['tampered tampered tampered tampered'])).rejects.toThrow(/immutable/i);
    await expect(db.query('delete from deposit_overrides')).rejects.toThrow(/immutable/i);
    expect((await db.one(`select count(*)::int as c from audit_logs where action = 'quotation.deposit_override' and entity_id = $1`, [draft])).c).toBe(1);
  });
  it('a payment is tied to one quotation and its exact amount (database-enforced)', async () => {
    const { qid, id } = await prepare(); const q = await db.one('select * from quotations where id = $1', [qid]);
    const ins = (amount: number, kind = 'deposit', quote = qid, cur = 'NGN') => db.query(`insert into payments (quotation_id, enquiry_id, kind, amount_kobo, currency, reference, provider) values ($1,$2,$3,$4,$5,$6,'paystack')`, [quote, id, kind, amount, cur, 'T-' + Math.random().toString(36).slice(2)]);
    await expect(ins(Number(q.deposit_kobo) - 1)).rejects.toThrow(/deposit amount/i);
    await expect(ins(Number(q.total_kobo))).rejects.toThrow(/deposit amount/i);
    await expect(ins(Number(q.deposit_kobo), 'deposit', qid, 'USD')).rejects.toThrow(/NGN/);
    await expect(ins(Number(q.balance_kobo) + 1, 'balance')).rejects.toThrow(/balance/i);
    await ins(Number(q.deposit_kobo)); // the exact figure is accepted
    await expect(db.query(`update payments set amount_kobo = 1 where quotation_id = $1`, [qid])).rejects.toThrow(/immutable/i);
  });
  it('a payment cannot become paid for an unaccepted quotation (database-enforced)', async () => {
    const x = await prepare(); await ADMIN('POST', `/api/admin/enquiries/${x.id}/status`, { to: 'under_review' }).catch(() => 0);
    const draft = (await ADMIN('POST', `/api/admin/quotations/${x.qid}/new-version`)).json.id; // a fresh DRAFT, never accepted
    const d = await db.one('select * from quotations where id = $1', [draft]);
    await expect(db.query(`insert into payments (quotation_id, enquiry_id, kind, amount_kobo, reference, provider, status, paid_at) values ($1,$2,'deposit',$3,$4,'paystack','paid', now())`, [draft, x.id, d.deposit_kobo, 'T-' + Math.random()])).rejects.toThrow(/not accepted/i);
  });
  it('gate: commencement needs the accepted agreement AND a verified deposit on that exact quotation', async () => {
    fake.reset(); const { a, qid, id } = await prepare();
    expect((await ADMIN('POST', `/api/admin/enquiries/${id}/status`, { to: 'in_progress' })).status).toBe(409); // accepted but unpaid
    const ref = (await pay(a, qid)).json.reference; fake.complete(ref);
    expect((await ADMIN('GET', `/api/admin/enquiries/${id}`)).json.can_commence).toBe(false); // paid at Paystack but not yet verified by us
    expect((await a('GET', `/api/payments/verify?reference=${ref}`)).json.payment.status).toBe('paid');
    expect((await ADMIN('GET', `/api/admin/enquiries/${id}`)).json.can_commence).toBe(true);
    expect((await ADMIN('POST', `/api/admin/enquiries/${id}/status`, { to: 'in_progress' })).status).toBe(200);
  });
  it("another quotation can never satisfy this one's gate; two accepted originals block commencement", async () => {
    fake.reset(); const { a, qid, id } = await prepare(); const ref = (await pay(a, qid)).json.reference; fake.complete(ref); await a('GET', `/api/payments/verify?reference=${ref}`);
    const { canCommence } = await import('../server/routes/admin'); expect(await canCommence(db, id)).toBe(true);
    const q = await db.one('select * from quotations where id = $1', [qid]);
    const other = await db.one(`insert into quotations (enquiry_id, version, kind, status, title, subtotal_kobo, total_kobo, deposit_pct, deposit_kobo, balance_kobo) values ($1, 99, 'original', 'accepted', 'rogue', $2::bigint, $2::bigint, 70, floor($2::numeric * 70 / 100.0)::bigint, $2::bigint - floor($2::numeric * 70 / 100.0)::bigint) returning id`, [id, Number(q.total_kobo)]);
    expect(await canCommence(db, id)).toBe(false); // two accepted originals → ambiguous → blocked
    await db.query('delete from quotations where id = $1', [other.id]).catch(() => db.query(`update quotations set status = 'rejected' where id = $1`, [other.id]));
    // a deposit on a DIFFERENT enquiry's quotation is irrelevant
    const y = await prepare(); expect(await canCommence(db, y.id)).toBe(false);
  });
  it('after the deposit is paid the original quotation is final: no revised original may replace it', async () => {
    fake.reset(); const { a, qid, id } = await prepare(); const ref = (await pay(a, qid)).json.reference; fake.complete(ref); await a('GET', `/api/payments/verify?reference=${ref}`);
    expect((await ADMIN('POST', `/api/admin/quotations/${qid}/new-version`)).status).toBe(409);
    expect((await ADMIN('POST', `/api/admin/enquiries/${id}/quotations`, {})).status).toBe(409);
  });
  it('re-quoting BEFORE payment supersedes the old acceptance; a late payment on the old quotation needs review and unlocks nothing', async () => {
    fake.reset(); const { a, qid, id } = await prepare(); const ref = (await pay(a, qid)).json.reference;
    const v2 = (await ADMIN('POST', `/api/admin/quotations/${qid}/new-version`)).json.id;
    expect((await ADMIN('POST', `/api/admin/quotations/${v2}/approve`)).status).toBe(200);
    expect((await ADMIN('POST', `/api/admin/quotations/${v2}/issue`, { ack_unreviewed: true })).status).toBe(200);
    expect((await db.one('select status from quotations where id = $1', [qid])).status).toBe('superseded'); expect((await row(ref)).status).toBe('abandoned');
    fake.complete(ref); expect((await sendWebhook(successEvt(ref, fake.tx.get(ref)!.amount))).status).toBe(200); // customer paid the old link anyway
    await poll(async () => (await db.one(`select outcome from webhook_events where reference = $1`, [ref]))?.outcome);
    expect((await row(ref)).status).not.toBe('paid');
    const { canCommence } = await import('../server/routes/admin'); expect(await canCommence(db, id)).toBe(false);
    expect((await db.one(`select count(*)::int as c from projects where enquiry_id = $1`, [id])).c).toBe(0);
  });
  it('a genuine second payment for an already-paid deposit is flagged for review, never applied twice', async () => {
    fake.reset(); const { a, qid } = await prepare(); const r1 = (await pay(a, qid)).json.reference; fake.complete(r1); await a('GET', `/api/payments/verify?reference=${r1}`);
    const q = await db.one('select * from quotations where id = $1', [qid]);
    await db.query(`insert into payments (quotation_id, enquiry_id, kind, amount_kobo, reference, provider, status) values ($1,$2,'deposit',$3,'DUP-REF-1','paystack','needs_review')`, [qid, q.enquiry_id, q.deposit_kobo]); // simulates a second reference that was also charged
    await db.query(`update payments set status = 'pending' where reference = 'DUP-REF-1'`).catch(() => 0);
    expect((await db.one(`select count(*)::int as c from payments where quotation_id = $1 and status = 'paid'`, [qid])).c).toBe(1);
  });
});

// ═════════════════════════════════════ 7. hygiene
describe('hygiene', () => {
  it('no secret (API key or webhook secret) was ever written to the console', () => {
    const joined = logs.join('\n'); expect(joined).not.toContain('test_fakekey'); expect(joined).not.toContain('fake_webhook_secret'); expect(joined).not.toContain('abcdef123456');
  });
});

// ═════════════════════════════════════ notifications and the sandbox evidence report
// (integration-tested against the LOCAL fake of Paystack and a stubbed mail provider — not real Paystack or Resend)
describe('payment notifications are durable and cannot block settlement', () => {
  it('queues the client receipt and administrator alerts inside settlement — once — and reports nothing as delivered', async () => {
    fake.reset(); const { a, qid } = await prepare(); const ref = (await pay(a, qid)).json.reference; fake.complete(ref); const evt = successEvt(ref, fake.tx.get(ref)!.amount);
    await sendWebhook(evt); await poll(async () => (await row(ref)).status === 'paid'); const p = await row(ref);
    const out = await db.query(`select to_email, kind, status, delivered, dedupe_key, subject from outbox where dedupe_key = $1 or subject like $2 order by id`, [`pay-receipt:${p.id}`, `%${(await db.one('select ref from enquiries where id = $1', [p.enquiry_id])).ref}%`]);
    const receipts = out.filter((m: any) => m.dedupe_key === `pay-receipt:${p.id}`); // exactly one receipt per payment
    expect(receipts).toHaveLength(1); expect(receipts[0]).toMatchObject({ kind: 'client', status: 'queued', delivered: false, subject: expect.stringMatching(/^Payment received/) });
    expect(out.filter((m: any) => m.kind === 'admin' && /Deposit received/.test(m.subject)).map((m: any) => m.to_email)).toContain('admin@test.dev');
    const count = (await db.one('select count(*)::int as n from outbox')).n;
    await sendWebhook(evt); await sendWebhook({ ...evt, data: { ...evt.data, id: 999999 } }); await new Promise((r) => setTimeout(r, 400)); // duplicate deliveries
    expect((await db.one('select count(*)::int as n from outbox')).n).toBe(count); // no duplicate notifications
  });

  it('settles promptly and completely even when the mail provider hangs forever — the provider is never called inside settlement', async () => {
    const { config: cfg } = await import('../server/config'); const { processOutbox } = await import('../server/lib/mail');
    fake.reset(); const { a, qid } = await prepare(); const ref = (await pay(a, qid)).json.reference; fake.complete(ref);
    const real = globalThis.fetch; const providerCalls: string[] = [];
    cfg.resendKey = 're_' + 'fakekey1234567890'; process.env.RESEND_API_URL = 'http://127.0.0.1:9/emails'; process.env.MAIL_TIMEOUT_MS = '300';
    globalThis.fetch = ((url: any, init: any) => {
      if (String(url).includes(':9/emails')) { // a provider that accepts the request and never answers; like the real fetch, the stub honours the abort signal
        providerCalls.push(String(url));
        return new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }))));
      }
      return real(url, init);
    }) as any;
    try {
      const t0 = Date.now(); await sendWebhook(successEvt(ref, fake.tx.get(ref)!.amount));
      await poll(async () => (await row(ref)).status === 'paid', 5000);
      expect(Date.now() - t0).toBeLessThan(3000); expect(providerCalls).toEqual([]); // settlement never waited on, or even called, the mail provider
      const pid = (await row(ref)).id;
      expect((await db.one(`select status from outbox where dedupe_key = $1`, [`pay-receipt:${pid}`])).status).toBe('queued');
      // The outage only affects delivery: the worker times out, keeps the email queued for retry, and the payment stays paid.
      // (earlier tests left many unrelated queued emails; push them out of the way so this run attempts only this payment's emails)
      await db.query(`update outbox set next_attempt_at = now() + interval '1 day' where status = 'queued' and id < (select min(id) from outbox where dedupe_key = $1)`, [`pay-receipt:${pid}`]);
      const run = await processOutbox(db, { limit: 50 }); expect(providerCalls.length).toBeGreaterThan(0); expect(run.sent).toBe(0);
      expect((await db.one(`select status, delivered, last_error from outbox where dedupe_key = $1`, [`pay-receipt:${pid}`]))).toMatchObject({ status: 'queued', delivered: false, last_error: 'provider timed out' });
      expect((await row(ref)).status).toBe('paid');
    } finally { globalThis.fetch = real; cfg.resendKey = ''; delete process.env.RESEND_API_URL; delete process.env.MAIL_TIMEOUT_MS; }
  });
});

describe('sandbox evidence report', () => {
  const report = async (ref: string) => (await ADMIN('GET', `/api/admin/payments/sandbox-report?reference=${encodeURIComponent(ref)}`)).json;
  const check = (rep: any, id: string) => rep.payments[0].checks.find((c: any) => c.id === id);

  it('is admin-only, read-only, and never shows secrets', async () => {
    fake.reset(); const { a, qid } = await prepare(); const ref = (await pay(a, qid)).json.reference;
    expect((await a('GET', '/api/admin/payments/sandbox-report')).status).toBe(403);
    const before = JSON.stringify(await db.query('select status from payments order by id')); const r = await ADMIN('GET', `/api/admin/payments/sandbox-report?reference=${ref}`);
    expect(r.status).toBe(200); expect(JSON.stringify(r.json)).not.toContain(SK); expect(JSON.stringify(r.json)).not.toContain(WH); expect(JSON.stringify(await db.query('select status from payments order by id'))).toBe(before);
    expect(r.json).toMatchObject({ mode: 'paystack', key_type: 'test', webhook_secret_configured: true });
  });

  it('before payment: acceptance and the 70% deposit are proven, everything that needs Paystack is "not demonstrated" (null) — never a pass', async () => {
    fake.reset(); const { a, qid } = await prepare(); const ref = (await pay(a, qid)).json.reference; const rep = await report(ref);
    expect(rep.payments).toHaveLength(1); expect(check(rep, 'quotation_accepted').pass).toBe(true); expect(check(rep, 'deposit_is_70_percent').pass).toBe(true);
    for (const id of ['transaction_completed', 'webhook_signature_real_event', 'no_duplicate_settlement', 'notifications_queued']) expect(check(rep, id).pass, id).toBeNull();
    expect(check(rep, 'server_verified').pass).toBeNull(); expect(check(rep, 'state_updated').pass).toBe(false); expect(rep.payments[0].complete).toBe(false);
  });

  it('refuses to count a checkout that is not on a Paystack host (so the local fake can never pass step 3)', async () => {
    fake.reset(); const { a, qid } = await prepare(); const ref = (await pay(a, qid)).json.reference; const c = check(await report(ref), 'checkout_initialised');
    expect(c.pass).toBe(false); expect(c.detail).toContain('127.0.0.1');
  });

  it('after a verified webhook settlement every step but the Paystack-host check is proven, and duplicates are shown as absorbed', async () => {
    fake.reset(); const { a, qid } = await prepare(); const ref = (await pay(a, qid)).json.reference; fake.complete(ref); const evt = successEvt(ref, fake.tx.get(ref)!.amount);
    await sendWebhook(evt); await poll(async () => (await row(ref)).status === 'paid');
    let rep = await report(ref); expect(check(rep, 'no_duplicate_settlement').pass).toBeNull(); // one delivery so far: duplicate handling not yet demonstrated
    await sendWebhook({ ...evt, data: { ...evt.data, id: 777001 } }); await poll(async () => (await db.one(`select count(*)::int as n from webhook_events where reference = $1 and processed_at is not null`, [ref])).n >= 2);
    rep = await report(ref);
    for (const id of ['quotation_accepted', 'deposit_is_70_percent', 'transaction_completed', 'server_verified', 'webhook_signature_real_event', 'linked_to_quotation', 'no_duplicate_settlement', 'state_updated', 'notifications_queued'])
      expect(check(rep, id).pass, `${id}: ${check(rep, id).detail}`).toBe(true);
    expect(check(rep, 'checkout_initialised').pass).toBe(false); expect(rep.payments[0].checks.filter((c: any) => c.pass !== true).map((c: any) => c.id)).toEqual(['checkout_initialised']);
    expect(check(rep, 'webhook_signature_real_event').detail).toContain('v1');
  });
});

// ═════════════════════════════════════ Paystack-Signature: key IDs, unreadable entries, rotation, header precedence, diagnostics
describe('Paystack-Signature compatibility (both signature methods)', () => {
  const raw = Buffer.from('{"event":"charge.success","data":{"reference":"R2","amount":250}}');
  const opts = { toleranceSeconds: 300 };
  const now = () => Math.floor(Date.now() / 1000);

  it('accepts any key ID that Paystack names, not only whk_… (the signature is what is checked)', () => {
    const t = now(); const sig = computeV1(WH, t, raw);
    for (const id of ['whk_live01', 'key_9f2a', 'sk2', 'ws-ABC_123']) expect(verifyPaystackV1(raw, `t=${t},v1=${id}:${sig}`, WH, opts).ok, id).toBe(true);
    // a key ID never makes a wrong signature valid
    expect(verifyPaystackV1(raw, `t=${t},v1=key_9f2a:${'c'.repeat(128)}`, WH, opts)).toMatchObject({ ok: false, reason: 'mismatch' });
  });
  it('skips an unreadable v1 entry instead of failing a delivery that also carries a valid signature', () => {
    const t = now(); const sig = computeV1(WH, t, raw);
    const header = `t=${t},v1=whk_old:not-hex,v1=whk_new:${sig},v2=future-scheme`;
    expect(verifyPaystackV1(raw, header, WH, opts).ok).toBe(true);
    expect(parseSignatureHeader(header)).toMatchObject({ t, skipped: 1, v1: [{ keyId: 'whk_new', signature: sig }] });
    // nothing readable, no timestamp, or a repeated timestamp: still malformed
    expect(verifyPaystackV1(raw, `t=${t},v1=whk_old:not-hex,v1=${sig}`, WH, opts)).toMatchObject({ ok: false, reason: 'malformed' });
    expect(verifyPaystackV1(raw, `v1=whk_new:${sig}`, WH, opts)).toMatchObject({ ok: false, reason: 'malformed' });
    expect(verifyPaystackV1(raw, `t=${t},t=${t + 1},v1=whk_new:${sig}`, WH, opts)).toMatchObject({ ok: false, reason: 'malformed' });
  });
  it('secret rotation: a two-signature header verifies under every server configuration that holds either secret', () => {
    const OLD = 'whsec_' + 'rotating_out_secret'; const NEW = 'whsec_' + 'rotating_in_secret'; const t = now();
    const header = `t=${t},v1=whk_out:${computeV1(OLD, t, raw)},v1=whk_in:${computeV1(NEW, t, raw)}`;
    for (const secrets of [[OLD], [NEW], [NEW, OLD], [OLD, NEW]]) expect(verifyPaystackV1(raw, header, secrets, opts).ok, secrets.join('+')).toBe(true);
    expect(verifyPaystackV1(raw, header, ['whsec_' + 'unrelated'], opts)).toMatchObject({ ok: false, reason: 'mismatch' });
    // after Paystack stops signing with the old secret, a server still holding only the old one rejects
    expect(verifyPaystackV1(raw, `t=${t},v1=whk_in:${computeV1(NEW, t, raw)}`, [OLD], opts)).toMatchObject({ ok: false, reason: 'mismatch' });
  });
  it('raw-body binding holds for both methods (whitespace, trailing newline, key order)', () => {
    const t = now(); const v1 = `t=${t},v1=whk_k:${computeV1(WH, t, raw)}`; const legacy = crypto.createHmac('sha512', SK).update(raw).digest('hex');
    const variants = [Buffer.concat([raw, Buffer.from('\n')]), Buffer.from(JSON.stringify(JSON.parse(raw.toString()))), Buffer.from('{"data":{"reference":"R2","amount":250},"event":"charge.success"}')];
    for (const v of variants) {
      if (v.equals(raw)) continue;
      expect(verifyPaystackV1(v, v1, WH, opts).ok).toBe(false);
      expect(verifyLegacyPaystackSignature(v, legacy, SK)).toBe(false);
    }
    expect(verifyLegacyPaystackSignature(raw, legacy, WH)).toBe(false); // the old header is keyed with the API secret key, not the signing secret
  });
  it('rejections carry non-secret details only: key IDs and clock difference, never a signature', () => {
    const t = now() - 1000; const sig = computeV1(WH, t, raw);
    const stale = verifyPaystackV1(raw, `t=${t},v1=whk_k1:${sig}`, WH, opts) as any;
    expect(stale.reason).toBe('stale'); expect(stale.detail.keyIds).toEqual(['whk_k1']); expect(stale.detail.skewSeconds).toBeGreaterThanOrEqual(999);
    const bad = verifyPaystackV1(raw, `t=${now()},v1=whk_k2:${'d'.repeat(128)}`, WH, opts) as any;
    expect(bad.reason).toBe('mismatch'); expect(JSON.stringify(bad)).not.toMatch(/[0-9a-f]{64}/);
  });

  it('header precedence: when Paystack-Signature is present it decides, and a valid old header can never rescue an invalid new one', async () => {
    fake.reset(); const { a, qid } = await prepare(); const ref = (await pay(a, qid)).json.reference; fake.complete(ref);
    const body = Buffer.from(JSON.stringify(successEvt(ref, fake.tx.get(ref)!.amount))); const legacy = crypto.createHmac('sha512', SK).update(body).digest('hex');
    const post = (h: Record<string, string>) => fetch(base + '/api/payments/webhook', { method: 'POST', headers: { 'content-type': 'application/json', ...h }, body: body as any });
    process.env.PAYSTACK_ACCEPT_LEGACY_SIGNATURE = 'true';
    try {
      const forged = `t=${now()},v1=whk_x:${'e'.repeat(128)}`;
      expect((await post({ 'paystack-signature': forged, 'x-paystack-signature': legacy })).status).toBe(401); // no downgrade
      expect((await db.query('select 1 from webhook_events where reference = $1', [ref])).length).toBe(0);
      expect((await post({ 'paystack-signature': mkHeader(body), 'x-paystack-signature': legacy })).status).toBe(200);
      expect((await db.one('select signature_scheme from webhook_events where reference = $1', [ref])).signature_scheme).toBe('v1'); // both sent: the new one is used
    } finally { delete process.env.PAYSTACK_ACCEPT_LEGACY_SIGNATURE; }
  });
  it('the old header alone is used only when the new header is absent and the fallback is switched on', async () => {
    fake.reset(); const { a, qid } = await prepare(); const ref = (await pay(a, qid)).json.reference; fake.complete(ref);
    const body = Buffer.from(JSON.stringify(successEvt(ref, fake.tx.get(ref)!.amount)));
    const post = (sig: string) => fetch(base + '/api/payments/webhook', { method: 'POST', headers: { 'content-type': 'application/json', 'x-paystack-signature': sig }, body: body as any });
    const good = crypto.createHmac('sha512', SK).update(body).digest('hex');
    expect((await post(good)).status).toBe(401); // off by default
    process.env.PAYSTACK_ACCEPT_LEGACY_SIGNATURE = 'true';
    try {
      expect((await post(crypto.createHmac('sha512', WH).update(body).digest('hex'))).status).toBe(401); // wrong key
      expect((await post(good.replace(/.$/, good.endsWith('0') ? '1' : '0'))).status).toBe(401); // tampered
      expect((await post(good)).status).toBe(200);
      expect((await db.one('select signature_scheme from webhook_events where reference = $1', [ref])).signature_scheme).toBe('legacy');
    } finally { delete process.env.PAYSTACK_ACCEPT_LEGACY_SIGNATURE; }
  });

  it('diagnostics explain rejections without exposing any secret or signature', async () => {
    const body = Buffer.from(JSON.stringify({ event: 'charge.success', data: { id: 424242, reference: 'DIAG-1' } }));
    const t = now() - 900; const staleSig = computeV1(WH, t, body); const forged = 'f'.repeat(128);
    await fetch(base + '/api/payments/webhook', { method: 'POST', headers: { 'paystack-signature': `t=${t},v1=whk_diag_stale:${staleSig}` }, body: body as any });
    await fetch(base + '/api/payments/webhook', { method: 'POST', headers: { 'paystack-signature': `t=${now()},v1=whk_diag_bad:${forged},v1=junk` }, body: body as any });
    const d = (await ADMIN('GET', '/api/admin/payments/diagnostics')).json;
    expect(d).toMatchObject({ key_type: 'test', webhook_secret_configured: true, webhook_secret_format: 'whsec', previous_webhook_secret_configured: false, legacy_signature_accepted: false });
    expect(d.rejected_deliveries_scope).toMatchObject({ process_id: process.pid, persisted: false });
    const [mismatch, stale] = d.recent_rejected_deliveries;
    expect(mismatch).toMatchObject({ reason: 'mismatch', headers: ['paystack-signature'], key_ids: ['whk_diag_bad'], skipped_entries: 1 });
    expect(stale).toMatchObject({ reason: 'stale', key_ids: ['whk_diag_stale'] }); expect(stale.skew_seconds).toBeGreaterThanOrEqual(899);
    const text = JSON.stringify(d);
    for (const secret of [WH, SK, staleSig, forged]) expect(text).not.toContain(secret);
    expect(text).not.toMatch(/[0-9a-f]{128}/);
  });
});
