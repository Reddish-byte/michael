import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { computeV1 } from '../server/lib/paystackSignature';
import { addMonths } from '../shared/membership';

// Monthly membership subscriptions against a LOCAL fake of the Paystack API (no real request, no real money).
// The fake follows Paystack's documented endpoints: /plan/:code, /transaction/initialize (with plan), /transaction/verify/:ref,
// /subscription (list), /subscription/:code, /subscription/disable|enable, /subscription/:code/manage/link.
const SK = 'sk_' + 'test_fakekey1234567890';
const WH = 'whsec_' + 'fake_webhook_secret_123';
process.env.NODE_ENV = 'test';
process.env.DEV_REVEAL = 'true';
process.env.APP_URL = 'https://app.creston-studio.com';
process.env.ADMIN_EMAILS = 'admin@test.dev';
process.env.PAYMENT_MODE = 'paystack';
process.env.PAYSTACK_SECRET_KEY = SK;
process.env.PAYSTACK_WEBHOOK_SECRET = WH;
process.env.GEMINI_API_KEY = '';
process.env.AUTH_RATE_LIMIT_MULTIPLIER = '100';
process.env.MEMBERSHIP_BILLING = 'subscription';
process.env.PAYSTACK_PLAN_ARC = 'PLN_arctest01';
process.env.PAYSTACK_PLAN_CREST = 'PLN_cresttest01';
delete process.env.RESEND_API_KEY;

// Test fixture amounts only (kobo). Real prices are whatever the owner sets on the Paystack plans.
const ARC_KOBO = 123_400, CREST_KOBO = 456_700;

type Tx = { id: number; reference: string; amount: number; currency: string; status: string; metadata: any; plan: string | null; email: string; customer: string | null };
type Sub = { code: string; token: string; status: string; plan: string; customer: string; amount: number; next: string; created: string };
const fake = {
  server: null as http.Server | null, port: 0, nextId: 5000,
  plans: new Map<string, any>([['PLN_arctest01', { plan_code: 'PLN_arctest01', name: 'Arc', amount: ARC_KOBO, interval: 'monthly', currency: 'NGN' }], ['PLN_cresttest01', { plan_code: 'PLN_cresttest01', name: 'Crest', amount: CREST_KOBO, interval: 'monthly', currency: 'NGN' }]]),
  tx: new Map<string, Tx>(), subs: new Map<string, Sub>(), customers: new Map<string, string>(),
  refunds: new Map<string, any[]>(), disputes: new Map<string, any>(),
  calls: [] as { method: string; url: string; body: any }[], down: false, failDisable: 0, delayMs: 0,
  customerFor(email: string) { if (!this.customers.has(email)) this.customers.set(email, `CUS_${this.customers.size + 1}x${Math.random().toString(36).slice(2, 8)}`); return this.customers.get(email)!; },
  /** The member pays the first charge: Paystack marks the transaction successful and creates the subscription. */
  payInitial(ref: string) {
    const t = this.tx.get(ref)!; t.status = 'success'; t.customer = this.customerFor(t.email);
    const code = `SUB_${Math.random().toString(36).slice(2, 12)}`;
    const next = new Date(Date.now() + 30 * 864e5).toISOString();
    this.subs.set(code, { code, token: `tok_${Math.random().toString(36).slice(2, 10)}`, status: 'active', plan: t.plan!, customer: t.customer, amount: t.amount, next, created: new Date().toISOString() });
    return code;
  },
  /** Paystack charges a renewal on its own: a new transaction with Paystack's own reference. */
  renew(code: string, o: { amount?: number; status?: string } = {}) {
    const s = this.subs.get(code)!; const ref = `T${this.nextId}renew`;
    if (!o.status || o.status === 'success') s.next = addMonths(new Date(s.next), 1).toISOString(); // Paystack moves the next date on after a charge
    this.tx.set(ref, { id: this.nextId++, reference: ref, amount: o.amount ?? s.amount, currency: 'NGN', status: o.status ?? 'success', metadata: null, plan: s.plan, email: [...this.customers].find(([, c]) => c === s.customer)![0], customer: s.customer });
    return ref;
  },
};
const subJson = (s: Sub) => ({ subscription_code: s.code, email_token: s.token, status: s.status, amount: s.amount, next_payment_date: s.next, createdAt: s.created,
  plan: { plan_code: s.plan }, customer: { customer_code: s.customer, email: 'x@y.z' }, authorization: { brand: 'visa', last4: '4081', exp_month: '12', exp_year: '2030' } });
function startFake(): Promise<number> {
  return new Promise((resolve) => {
    fake.server = http.createServer((req, res) => {
      let body = ''; req.on('data', (c) => (body += c));
      req.on('end', async () => {
        if (fake.delayMs) await new Promise((r) => setTimeout(r, fake.delayMs)); // a slow Paystack (concurrency tests)
        const url = req.url ?? ''; const b = body ? JSON.parse(body) : null; fake.calls.push({ method: req.method!, url, body: b });
        const send = (code: number, j: any) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(j)); };
        if (fake.down) return req.socket.destroy();
        let m;
        if ((m = url.match(/^\/plan\/([^/?]+)$/)) && req.method === 'GET') { const p = fake.plans.get(decodeURIComponent(m[1])); return p ? send(200, { status: true, data: p }) : send(404, { status: false, message: 'Plan not found' }); }
        if (url === '/transaction/initialize' && req.method === 'POST') {
          const plan = fake.plans.get(b.plan); const amount = plan ? plan.amount : b.amount;
          fake.tx.set(b.reference, { id: fake.nextId++, reference: b.reference, amount, currency: b.currency, status: 'abandoned', metadata: b.metadata, plan: b.plan ?? null, email: b.email, customer: null });
          return send(200, { status: true, data: { authorization_url: `https://checkout.paystack.test/${b.reference}`, access_code: 'ac', reference: b.reference } });
        }
        if ((m = url.match(/^\/transaction\/verify\/(.+)$/))) {
          const t = fake.tx.get(decodeURIComponent(m[1])); if (!t) return send(404, { status: false, message: 'Transaction reference not found' });
          return send(200, { status: true, data: { id: t.id, status: t.status, reference: t.reference, amount: t.amount, currency: t.currency, metadata: t.metadata, paid_at: new Date().toISOString(),
            plan: t.plan ? { plan_code: t.plan } : {}, customer: t.customer ? { customer_code: t.customer, email: t.email } : { email: t.email }, authorization: { brand: 'visa', last4: '4081', exp_month: '12', exp_year: '2030' } } });
        }
        if ((m = url.match(/^\/refund\?(.*)$/)) && req.method === 'GET') return send(200, { status: true, data: fake.refunds.get(new URLSearchParams(m[1]).get('reference') ?? '') ?? [] });
        if ((m = url.match(/^\/dispute\/(\d+)$/)) && req.method === 'GET') { const d = fake.disputes.get(m[1]); return d ? send(200, { status: true, data: d }) : send(404, { status: false, message: 'Dispute not found' }); }
        if ((m = url.match(/^\/subscription\?(.*)$/)) && req.method === 'GET') {
          const q = new URLSearchParams(m[1]);
          return send(200, { status: true, data: [...fake.subs.values()].filter((s) => (!q.get('customer') || s.customer === q.get('customer')) && (!q.get('plan') || s.plan === q.get('plan'))).map(subJson) });
        }
        if ((m = url.match(/^\/subscription\/(SUB_[a-z0-9]+)\/manage\/link$/))) return send(200, { status: true, data: { link: `https://paystack.test/manage/${m[1]}` } });
        if ((m = url.match(/^\/subscription\/(SUB_[a-z0-9]+)$/))) { const s = fake.subs.get(m[1]); return s ? send(200, { status: true, data: subJson(s) }) : send(404, { status: false }); }
        if (url === '/subscription/disable' || url === '/subscription/enable') {
          if (url === '/subscription/disable' && fake.failDisable > 0) { fake.failDisable--; return send(500, { status: false, message: 'Temporary error' }); }
          const s = fake.subs.get(b.code); if (!s || s.token !== b.token) return send(400, { status: false, message: 'Invalid token' });
          s.status = url.endsWith('disable') ? 'non-renewing' : 'active'; return send(200, { status: true, message: 'ok' });
        }
        send(404, { status: false });
      });
    });
    fake.server.listen(0, '127.0.0.1', () => resolve((fake.server!.address() as AddressInfo).port));
  });
}

let base = ''; let server: any; let db: any; let subs: typeof import('../server/lib/subscriptions'); let config: typeof import('../server/config');
function agent() {
  let cookie = '';
  return async (method: string, p: string, body?: any) => {
    const res = await fetch(base + p, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
    const sc = res.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    const text = await res.text(); let json: any = null; try { json = JSON.parse(text); } catch { /* */ }
    return { status: res.status, json, text };
  };
}
async function signIn(a: ReturnType<typeof agent>, email: string) { const r = await a('POST', '/api/auth/request', { email }); const v = await a('POST', '/api/auth/verify', { email, code: r.json.dev.code }); expect(v.status).toBe(200); return v.json.user; }
const poll = async <T>(fn: () => Promise<T | null | undefined | false>, ms = 8000): Promise<T> => { const t = Date.now(); while (Date.now() - t < ms) { const v = await fn(); if (v) return v as T; await new Promise((r) => setTimeout(r, 50)); } throw new Error('poll timeout'); };
const seen = new Set<string>();
async function webhook(evt: any) {
  for (const r of await db.query(`select id from webhook_events`)) seen.add(r.id); // processed() then waits for THIS delivery
  const raw = Buffer.from(JSON.stringify(evt)); const t = Math.floor(Date.now() / 1000);
  return fetch(base + '/api/payments/webhook', { method: 'POST', headers: { 'paystack-signature': `t=${t},v1=whk_testkey001:${computeV1(WH, t, raw)}`, 'content-type': 'application/json' }, body: raw });
}
/** Outcome of the newest webhook of this kind that has not been looked at yet (each test waits for its own event). */
const processed = async (event: string) => {
  const row = await poll(async () => (await db.query(`select id, outcome from webhook_events where event = $1 and processed_at is not null order by received_at desc limit 1`, [event])).find((r: any) => !seen.has(r.id)));
  seen.add(row.id); return row.outcome as string;
};
const subRow = (userId: string) => db.one(`select * from membership_subscriptions where user_id = $1 and status <> 'pending' order by created_at desc limit 1`, [userId]);
const balance = async (u: string) => ((await db.one('select token_balance from memberships where user_id = $1', [u]))?.token_balance ?? 0) as number;
const grants = (u: string) => db.query(`select delta, balance_after, membership_payment_id from change_token_ledger where user_id = $1 and reason = 'subscription_payment' order by id`, [u]);
const mails = (to: string, like: string) => db.query(`select subject, dedupe_key from outbox where to_email = $1 and subject ilike $2`, [to, like]);

const A = agent(), B = agent(), ADMIN = agent(), ANON = agent();
let userA = '', userB = '', refA = '', codeA = '';

beforeAll(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {}); vi.spyOn(console, 'log').mockImplementation(() => {});
  fake.port = await startFake(); process.env.PAYSTACK_BASE_URL = `http://127.0.0.1:${fake.port}`;
  const { openDb } = await import('../server/lib/db'); const { seed } = await import('../server/seed'); const { createApp } = await import('../server/app');
  subs = await import('../server/lib/subscriptions'); config = await import('../server/config');
  db = await openDb({ memory: !process.env.DATABASE_URL }); await seed(db);
  server = createApp(db).listen(0); base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  userA = (await signIn(A, 'sub-a@test.dev')).id; userB = (await signIn(B, 'sub-b@test.dev')).id; await signIn(ADMIN, 'admin@test.dev');
});
afterAll(async () => { server?.close(); fake.server?.close(); await db?.close(); vi.restoreAllMocks(); });

describe('plans and configuration', () => {
  it('reads prices from the Paystack plans (nothing is hard-coded) and hides configuration details from the public', async () => {
    const r = await ANON('GET', '/api/membership/plans');
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ billing: 'subscription', available: true, test_mode: true });
    expect(r.json.plans).toEqual([{ tier: 'arc', amount_kobo: ARC_KOBO, currency: 'NGN', interval: 'monthly' }, { tier: 'crest', amount_kobo: CREST_KOBO, currency: 'NGN', interval: 'monthly' }]);
    expect(r.text).not.toContain('PLN_');
  });
  it('a plan that is not monthly NGN makes checkout unavailable, and the admin sees why', async () => {
    fake.plans.get('PLN_cresttest01').interval = 'weekly'; subs.__resetPlanCacheForTests();
    expect((await ANON('GET', '/api/membership/plans')).json.available).toBe(false);
    const o = (await ADMIN('GET', '/api/admin/memberships/billing')).json;
    expect(o.billing.problems.join(' ')).toMatch(/Crest plan .* bills "weekly"/);
    fake.plans.get('PLN_cresttest01').interval = 'monthly'; subs.__resetPlanCacheForTests();
  });
  it('waitlist mode (the default) takes no payments', async () => {
    process.env.MEMBERSHIP_BILLING = 'waitlist'; subs.__resetPlanCacheForTests();
    expect((await ANON('GET', '/api/membership/plans')).json).toMatchObject({ billing: 'waitlist', available: false, plans: [] });
    expect((await A('POST', '/api/membership/subscribe', { tier: 'arc' })).status).toBe(409);
    process.env.MEMBERSHIP_BILLING = 'subscription'; subs.__resetPlanCacheForTests();
  });
  it('production refuses subscription billing without plans, or with a test key unless explicitly allowed', () => {
    const p = config.membershipBillingProblems;
    expect(p({})).toEqual([]);
    expect(p({ MEMBERSHIP_BILLING: 'subscription', PAYSTACK_SECRET_KEY: 'sk_' + 'live_x1', ALLOW_LIVE_PAYMENTS: 'true' }).join(' ')).toMatch(/PAYSTACK_PLAN_ARC is required.*PAYSTACK_PLAN_CREST is required/);
    const plans = { MEMBERSHIP_BILLING: 'subscription', PAYSTACK_PLAN_ARC: 'PLN_aaaa1', PAYSTACK_PLAN_CREST: 'PLN_bbbb2' };
    expect(p({ ...plans, PAYSTACK_SECRET_KEY: SK }).join(' ')).toMatch(/TEST Paystack key/);
    expect(p({ ...plans, PAYSTACK_SECRET_KEY: SK, MEMBERSHIP_ALLOW_TEST_KEY: 'true' })).toEqual([]);
    expect(p({ ...plans, PAYSTACK_SECRET_KEY: 'sk_' + 'live_x1' }).join(' ')).toMatch(/ALLOW_LIVE_PAYMENTS=true/);
    expect(p({ ...plans, PAYSTACK_SECRET_KEY: 'sk_' + 'live_x1', ALLOW_LIVE_PAYMENTS: 'true' })).toEqual([]);
    expect(p({ ...plans, PAYMENT_MODE: 'mock', PAYSTACK_SECRET_KEY: 'sk_' + 'live_x1', ALLOW_LIVE_PAYMENTS: 'true' }).join(' ')).toMatch(/PAYMENT_MODE=paystack/);
    expect(p({ ...plans, PAYSTACK_PLAN_ARC: 'arc', PAYSTACK_SECRET_KEY: 'sk_' + 'live_x1', ALLOW_LIVE_PAYMENTS: 'true' }).join(' ')).toMatch(/not a Paystack plan code/);
    expect(config.productionConfigProblems({ NODE_ENV: 'production', ...plans, PAYSTACK_SECRET_KEY: SK }).join(' ')).toMatch(/TEST Paystack key/);
  });
});

describe('first payment', () => {
  it('only signed-in clients can subscribe', async () => {
    expect((await ANON('POST', '/api/membership/subscribe', { tier: 'arc' })).status).toBe(401);
    expect((await ADMIN('POST', '/api/membership/subscribe', { tier: 'arc' })).status).toBe(403);
    expect((await A('POST', '/api/membership/subscribe', { tier: 'dot' })).status).toBe(400);
  });
  it('opens a Paystack checkout with the plan code and the plan amount; concurrent clicks reuse one checkout', async () => {
    const rs = await Promise.all([1, 2, 3].map(() => A('POST', '/api/membership/subscribe', { tier: 'arc' })));
    const ok = rs.filter((r) => r.status === 200);
    expect(ok.length).toBeGreaterThanOrEqual(1);
    for (const r of rs) expect([200, 409]).toContain(r.status);
    expect(new Set(ok.map((r) => r.json.reference)).size).toBe(1);
    refA = ok[0].json.reference;
    expect(ok[0].json.authorization_url).toMatch(/^https:\/\/checkout\.paystack\.test\//);
    const init = fake.calls.filter((c) => c.url === '/transaction/initialize');
    expect(init.length).toBe(1);
    expect(init[0].body).toMatchObject({ plan: 'PLN_arctest01', amount: ARC_KOBO, currency: 'NGN', reference: refA, callback_url: 'https://app.creston-studio.com/app/membership/return', metadata: { purpose: 'membership', user_id: userA, tier: 'arc' } });
    expect((await db.query(`select 1 from membership_subscriptions where user_id = $1`, [userA])).length).toBe(1);
    expect(await balance(userA)).toBe(0);
  });
  it('returning from checkout grants nothing until Paystack confirms the payment', async () => {
    const r = await A('GET', `/api/membership/verify?reference=${refA}`);
    expect(r.status).toBe(200); expect(r.json.result).toBe('abandoned');
    expect(r.json.tier).toBe('dot'); expect(r.json.token_balance).toBe(0);
    expect((await B('GET', `/api/membership/verify?reference=${refA}`)).status).toBe(404); // someone else's reference
  });
  it('a confirmed payment activates the membership, credits the first month once, and emails a receipt', async () => {
    codeA = fake.payInitial(refA);
    const r = await A('GET', `/api/membership/verify?reference=${refA}`);
    expect(r.json.result).toBe('paid');
    expect(r.json).toMatchObject({ tier: 'arc', token_balance: 2 });
    expect(r.json.billing.subscription).toMatchObject({ tier: 'arc', status: 'active', amount_kobo: ARC_KOBO, benefits_active: true, can_cancel: true, can_update_card: true });
    expect(r.json.billing.subscription.card).toEqual({ brand: 'visa', last4: '4081', exp_month: '12', exp_year: '2030' });
    const s = await subRow(userA);
    expect(s.subscription_code).toBe(codeA); expect(s.email_token).toBeTruthy();
    const days = (new Date(s.paid_through).getTime() - Date.now()) / 864e5; expect(days).toBeGreaterThan(27); expect(days).toBeLessThan(32);
    expect(await grants(userA)).toHaveLength(1);
    expect(await mails('sub-a@test.dev', '%Arc membership is active%')).toHaveLength(1);
    // the member and the admin never receive the Paystack email token or customer code
    expect(r.text).not.toContain(s.email_token); expect(r.text).not.toContain(s.paystack_customer_code);
    const adm = await ADMIN('GET', '/api/admin/memberships/billing');
    expect(adm.text).not.toContain(s.email_token); expect(adm.text).not.toContain('email_token');
  });
  it('a redelivered charge.success, a second verify and subscription.create change nothing', async () => {
    const t = fake.tx.get(refA)!;
    const evt = { event: 'charge.success', data: { id: t.id, reference: refA, amount: t.amount, currency: 'NGN', plan: { plan_code: 'PLN_arctest01' } } };
    expect((await webhook(evt)).status).toBe(200);
    expect(await processed('charge.success')).toBe('membership_already_paid');
    expect((await (await webhook(evt)).json()).duplicate).toBe(true);
    await A('GET', `/api/membership/verify?reference=${refA}`);
    expect((await webhook({ event: 'subscription.create', data: { id: 77, subscription_code: codeA, status: 'active' } })).status).toBe(200);
    expect(await processed('subscription.create')).toMatch(/^membership_synced/);
    expect(await balance(userA)).toBe(2); expect(await grants(userA)).toHaveLength(1);
    expect((await db.query(`select 1 from membership_payments where user_id = $1 and status = 'paid'`, [userA])).length).toBe(1);
  });
  it('a member cannot open a second subscription, and an admin cannot override a paid tier', async () => {
    expect((await A('POST', '/api/membership/subscribe', { tier: 'crest' })).status).toBe(409);
    expect((await ADMIN('PUT', `/api/admin/memberships/${userA}/tier`, { tier: 'dot' })).status).toBe(409);
  });
});

describe('monthly renewals', () => {
  const renewEvt = (ref: string) => { const t = fake.tx.get(ref)!; return { event: 'charge.success', data: { id: t.id, reference: ref, amount: t.amount, currency: 'NGN', plan: { plan_code: t.plan }, customer: { customer_code: t.customer } } }; };
  it('a renewal is verified with Paystack, extends the paid period by a month and credits that month once', async () => {
    const before = new Date((await subRow(userA)).paid_through).getTime();
    const ref = fake.renew(codeA);
    await webhook(renewEvt(ref)); expect(await processed('charge.success')).toBe('membership_paid');
    const s = await subRow(userA);
    const added = (new Date(s.paid_through).getTime() - before) / 864e5; expect(added).toBeGreaterThan(27); expect(added).toBeLessThan(32);
    expect(await balance(userA)).toBe(4); // 2 + 2, Arc holds up to 4
    expect(await grants(userA)).toHaveLength(2);
    expect(await mails('sub-a@test.dev', '%Arc renewed%')).toHaveLength(1);
    // the same Paystack transaction delivered again with different bytes is still recorded once
    const again = renewEvt(ref); (again.data as any).extra = 'x';
    await webhook(again);
    await poll(async () => (await db.query(`select 1 from webhook_events where event = 'charge.success' and processed_at is null`)).length === 0);
    expect(await grants(userA)).toHaveLength(2); expect(await balance(userA)).toBe(4);
    expect(await subs.processMembershipCharge(db, 'charge.success', ref, renewEvt(ref).data)).toMatch(/^membership_already_/);
  });
  it('another month at the rollover cap extends the period but cannot exceed the cap', async () => {
    const ref = fake.renew(codeA);
    await webhook(renewEvt(ref)); await poll(async () => (await db.query(`select 1 from membership_payments where reference = $1 and status = 'paid'`, [ref])).length);
    expect(await balance(userA)).toBe(4);
    expect((await db.query(`select 1 from membership_payments where user_id = $1 and status = 'paid'`, [userA])).length).toBe(3);
  });
  it('a renewal for the wrong amount is held for review and grants nothing', async () => {
    const before = (await subRow(userA)).paid_through;
    const ref = fake.renew(codeA, { amount: ARC_KOBO - 100 });
    await webhook(renewEvt(ref)); await poll(async () => (await db.one(`select status from membership_payments where reference = $1`, [ref]))?.status === 'needs_review');
    expect((await subRow(userA)).paid_through).toEqual(before); expect(await grants(userA)).toHaveLength(2);
  });
  it('a charge that names no plan keeps the old behaviour: unknown reference, no provider call', async () => {
    const n = fake.calls.length;
    await webhook({ event: 'charge.success', data: { id: 999001, reference: 'SOMEONE-ELSE', amount: 100, currency: 'NGN' } });
    expect(await processed('charge.success')).toBe('unknown_reference');
    expect(fake.calls.slice(n).filter((c) => c.url.startsWith('/transaction/verify'))).toHaveLength(0);
  });
});

describe('failed renewals and cards', () => {
  it('a failed renewal marks the membership as needing attention, emails the member, and grants nothing', async () => {
    const bal = await balance(userA);
    fake.subs.get(codeA)!.status = 'attention';
    await webhook({ event: 'invoice.payment_failed', data: { id: 31, invoice_code: 'INV_1', paid: false, status: 'failed', subscription: { subscription_code: codeA } } });
    expect(await processed('invoice.payment_failed')).toMatch(/^membership_synced/);
    const s = await subRow(userA); expect(s.status).toBe('attention'); expect(s.last_failure_at).toBeTruthy();
    expect(await balance(userA)).toBe(bal);
    expect(await mails('sub-a@test.dev', '%renewal did not go through%')).toHaveLength(1);
    const v = (await A('GET', '/api/membership')).json.billing.subscription;
    expect(v).toMatchObject({ status: 'attention', can_update_card: true, can_restart: true });
    const link = await A('POST', '/api/membership/manage-link');
    expect(link.json.link).toBe(`https://paystack.test/manage/${codeA}`);
    // a repeated failure notice does not email again
    await webhook({ event: 'invoice.payment_failed', data: { id: 31, invoice_code: 'INV_1', paid: false, status: 'failed', subscription: { subscription_code: codeA }, n: 2 } });
    await poll(async () => (await db.query(`select 1 from webhook_events where event = 'invoice.payment_failed' and processed_at is null`)).length === 0);
    expect(await mails('sub-a@test.dev', '%renewal did not go through%')).toHaveLength(1);
  });
  it('a later successful charge (after the card is updated) restores the membership and credits the month', async () => {
    fake.subs.get(codeA)!.status = 'active';
    const ref = fake.renew(codeA); const t = fake.tx.get(ref)!;
    await webhook({ event: 'charge.success', data: { id: t.id, reference: ref, amount: t.amount, currency: 'NGN', plan: { plan_code: 'PLN_arctest01' } } });
    await poll(async () => (await subRow(userA)).status === 'active');
    expect((await subRow(userA)).last_failure_at).toBeNull();
    expect(await grants(userA)).toHaveLength(2); // already at the cap of 4, so no token row, but the period is recorded
    expect((await db.query(`select 1 from membership_payments where user_id = $1 and status = 'paid'`, [userA])).length).toBe(4);
  });
  it('expiring cards: the member is told to update their card', async () => {
    await webhook({ event: 'subscription.expiring_cards', data: [{ expiry_date: '12/2030', brand: 'visa', subscription: { subscription_code: codeA } }] });
    expect(await processed('subscription.expiring_cards')).toMatch(/^membership_synced/);
    expect((await subRow(userA)).card_expiring_at).toBeTruthy();
    expect(await mails('sub-a@test.dev', '%card for your Creston membership%')).toHaveLength(1);
  });
  it('Paystack being unreachable never changes anything and is retried', async () => {
    fake.down = true;
    await webhook({ event: 'subscription.not_renew', data: { id: 41, subscription_code: codeA } });
    // wait until the failed attempt has been fully recorded (not merely claimed) before looking at it
    await poll(async () => (await db.one(`select last_error from webhook_events where event = 'subscription.not_renew'`))?.last_error);
    expect((await db.one(`select processed_at, last_error from webhook_events where event = 'subscription.not_renew'`)).processed_at).toBeNull();
    expect((await subRow(userA)).status).toBe('active');
    fake.down = false;
    await db.query(`update webhook_events set next_attempt_at = now(), processing_started_at = null where event = 'subscription.not_renew'`);
    await (await import('../server/lib/webhooks')).processPendingWebhookEvents(db);
    expect((await subRow(userA)).status).toBe('active'); // Paystack still says active, so nothing changes
  });
});

describe('cancelling', () => {
  it('cancelling stops renewal at Paystack but keeps the paid period and the tier', async () => {
    const before = await subRow(userA);
    const r = await A('POST', '/api/membership/cancel');
    expect(r.status).toBe(200); expect(r.json.status).toBe('non_renewing');
    expect(fake.calls.filter((c) => c.url === '/subscription/disable').at(-1)!.body).toEqual({ code: codeA, token: before.email_token });
    const s = await subRow(userA); expect(s.status).toBe('non_renewing'); expect(s.paid_through).toEqual(before.paid_through);
    const me = (await A('GET', '/api/membership')).json;
    expect(me.tier).toBe('arc'); expect(me.billing.subscription).toMatchObject({ status: 'non_renewing', benefits_active: true, can_resume: true, can_cancel: false, next_payment_date: null });
    expect(await mails('sub-a@test.dev', '%will not renew%')).toHaveLength(1);
    expect((await A('POST', '/api/membership/cancel')).status).toBe(409);
    // Paystack's own not_renew / disable notices for the same cancellation do not email again
    await webhook({ event: 'subscription.not_renew', data: { id: 42, subscription_code: codeA } });
    await poll(async () => (await db.query(`select 1 from webhook_events where processed_at is null`)).length === 0);
    expect(await mails('sub-a@test.dev', '%will not renew%')).toHaveLength(1);
  });
  it('resume turns renewal back on before the period ends', async () => {
    const r = await A('POST', '/api/membership/resume');
    expect(r.status).toBe(200);
    expect(fake.subs.get(codeA)!.status).toBe('active'); expect((await subRow(userA)).status).toBe('active');
  });
  it('after the paid period of a cancelled membership ends, the member returns to Dot and keeps earned tokens', async () => {
    await A('POST', '/api/membership/cancel');
    const tokens = await balance(userA);
    await db.query(`update membership_subscriptions set paid_through = now() - interval '1 minute' where user_id = $1 and status = 'non_renewing'`, [userA]);
    const me = (await A('GET', '/api/membership')).json;
    expect(me.tier).toBe('dot'); expect(me.token_balance).toBe(tokens);
    expect(me.billing.subscription).toMatchObject({ status: 'expired', benefits_active: false, can_cancel: false });
    // a late renewal on an ended membership is never granted
    const ref = fake.renew(codeA); const t = fake.tx.get(ref)!;
    await webhook({ event: 'charge.success', data: { id: t.id, reference: ref, amount: t.amount, currency: 'NGN', plan: { plan_code: 'PLN_arctest01' } } });
    await poll(async () => (await db.one(`select status from membership_payments where reference = $1`, [ref]))?.status === 'needs_review');
    expect(await balance(userA)).toBe(tokens);
  });
  it('the member can join again once it has ended; spending tokens still works as before', async () => {
    const r = await A('POST', '/api/membership/subscribe', { tier: 'crest' });
    expect(r.status).toBe(200);
    fake.payInitial(r.json.reference);
    expect((await A('GET', `/api/membership/verify?reference=${r.json.reference}`)).json).toMatchObject({ result: 'paid', tier: 'crest' });
    expect(await balance(userA)).toBe(Math.min(4 + 5, 10));
    expect((await db.one('select free_management_until from memberships where user_id = $1', [userA])).free_management_until).toBeTruthy();
  });
});

describe('admin view', () => {
  it('shows members, MRR from recorded payments, failed renewals, cancellations and token credits, without secrets', async () => {
    const o = (await ADMIN('GET', '/api/admin/memberships/billing')).json;
    expect(o.mrr_kobo).toBe(CREST_KOBO); expect(o.renewing_members).toBe(1);
    expect(o.subscriptions.some((s: any) => s.email === 'sub-a@test.dev' && s.status === 'active' && s.tier === 'crest')).toBe(true);
    expect(o.payments.some((p: any) => p.status === 'needs_review')).toBe(true);
    expect(o.token_allocations.length).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(o)).not.toMatch(/tok_|CUS_|authorization_url/);
    expect((await A('GET', '/api/admin/memberships/billing')).status).toBe(403);
  });
});

describe('a subscription Paystack creates after the member has returned (no subscription.create webhook)', () => {
  it('is linked from Paystack when the member next manages it, so cancel, resume and card updates work without a webhook', async () => {
    const C = agent(); const userC = (await signIn(C, 'sub-c@test.dev')).id;
    const r = await C('POST', '/api/membership/subscribe', { tier: 'arc' }); expect(r.status).toBe(200);
    const code = fake.payInitial(r.json.reference);
    const late = fake.subs.get(code)!; fake.subs.delete(code); // Paystack has charged but not created the subscription yet
    const v = await C('GET', `/api/membership/verify?reference=${r.json.reference}`);
    expect(v.json).toMatchObject({ result: 'paid', tier: 'arc', token_balance: 2 });
    expect((await db.one('select subscription_code from membership_subscriptions where user_id = $1 and status = $2', [userC, 'active'])).subscription_code).toBeNull();
    // still not at Paystack: refused clearly, nothing changed
    expect((await C('POST', '/api/membership/cancel')).status).toBe(409);
    expect((await db.one(`select status from membership_subscriptions where user_id = $1 and status = 'active'`, [userC]))).toBeTruthy();
    // Paystack now has it; no webhook arrives, the next action links it from Paystack's own API and proceeds
    fake.subs.set(code, late);
    const link = await C('POST', '/api/membership/manage-link'); expect(link.status).toBe(200);
    const s = await db.one('select subscription_code, email_token from membership_subscriptions where user_id = $1 and status = $2', [userC, 'active']);
    expect(s.subscription_code).toBe(code); expect(s.email_token).toBe(late.token);
    expect((await C('POST', '/api/membership/cancel')).json).toMatchObject({ status: 'non_renewing' });
    expect((await C('POST', '/api/membership/resume')).json).toMatchObject({ status: 'active' });
    expect(await balance(userC)).toBe(2); // linking never credits anything
  });
});

// ═════════════════════════════════════ 72-hour renewal grace period and billing-date alignment
// "Time passing" is simulated by moving a member's paid period into the past (and Paystack's own next payment date with it).

/** A fresh member with a paid first month. */
async function member(email: string, tier: 'arc' | 'crest' = 'arc') {
  // Subscribe and confirm through the same server functions the routes call (the routes are rate-limited per IP, and every
  // test client here shares one IP); the HTTP routes themselves are covered by the tests above.
  const X = agent(); const id = (await signIn(X, email)).id;
  const user = await db.one('select id, email, name, role from users where id = $1', [id]);
  const r = await subs.startSubscription(db, user, tier);
  const code = fake.payInitial(r.reference);
  expect(await subs.confirmInitialPayment(db, r.reference)).toBe('paid');
  await subs.memberBillingView(db, id);
  await poll(async () => (await db.one('select subscription_code from membership_subscriptions where user_id = $1 and status = $2', [id, 'active']))?.subscription_code);
  return { X, id, email, code, ref: r.reference, txId: fake.tx.get(r.reference)!.id };
}
/** As if the paid period ended `hours` ago (negative: still in the future). Paystack's next payment date is the same moment. */
async function endedHoursAgo(m: { id: string; code: string }, hours: number) {
  const row = await db.one(`update membership_subscriptions set paid_through = now() - ($2 || ' hours')::interval, grace_until = now() - ($2 || ' hours')::interval + interval '72 hours',
      current_period_start = now() - ($2 || ' hours')::interval - interval '1 month', billing_anchor = now() - ($2 || ' hours')::interval - interval '1 month', next_payment_date = now() - ($2 || ' hours')::interval
      where user_id = $1 and status in ('active','attention','non_renewing') returning paid_through`, [m.id, String(hours)]);
  fake.subs.get(m.code)!.next = new Date(row.paid_through).toISOString();
  return new Date(row.paid_through);
}
async function renewNow(m: { code: string }, o: { amount?: number } = {}) {
  const ref = fake.renew(m.code, o); const t = fake.tx.get(ref)!;
  await webhook({ event: 'charge.success', data: { id: t.id, reference: ref, amount: t.amount, currency: 'NGN', plan: { plan_code: t.plan }, customer: { customer_code: t.customer } } });
  await poll(async () => ['paid', 'needs_review'].includes((await db.one(`select status from membership_payments where reference = $1`, [ref]))?.status) && (await db.query(`select 1 from webhook_events where processed_at is null`)).length === 0);
  return db.one(`select * from membership_payments where reference = $1`, [ref]);
}
const me = async (m: { X: ReturnType<typeof agent> }) => (await m.X('GET', '/api/membership')).json;
const lapses = (u: string) => db.query(`select meta from audit_logs where action = 'membership.lapsed' and entity_id = $1`, [u]);
const adminMail = (like: string) => db.query(`select subject from outbox where to_email = 'admin@test.dev' and subject ilike $1`, [like]);

describe('renewal grace period (72 hours)', () => {
  it('the first payment follows Paystack\'s billing date when it is within 72 hours of ours', async () => {
    const m = await member('grace-align@test.dev');
    const s = await subRow(m.id);
    expect(new Date(s.paid_through).toISOString()).toBe(fake.subs.get(m.code)!.next);
    expect(new Date(s.grace_until).getTime() - new Date(s.paid_through).getTime()).toBe(72 * 3600e3);
    expect(new Date(s.billing_anchor).getTime()).toBe(new Date(s.paid_through).getTime());
  });

  it('on time: the renewal continues from paid_through with no gap and credits the month once', async () => {
    const m = await member('grace-ontime@test.dev');
    const old = await endedHoursAgo(m, 0.05);
    const p = await renewNow(m);
    expect(p.status).toBe('paid'); expect(new Date(p.period_start).getTime()).toBe(old.getTime());
    const days = (new Date(p.period_end).getTime() - old.getTime()) / 864e5; expect(days).toBeGreaterThanOrEqual(28); expect(days).toBeLessThanOrEqual(31);
    expect(await grants(m.id)).toHaveLength(2); expect(await lapses(m.id)).toHaveLength(0);
  });

  it('several hours late: the member keeps the tier meanwhile; the late renewal neither lapses nor gives free time', async () => {
    const m = await member('grace-late@test.dev');
    const old = await endedHoursAgo(m, 6);
    const v = await me(m);
    expect(v.tier).toBe('arc');
    expect(v.billing.subscription).toMatchObject({ status: 'active', benefits_active: true, in_grace: true, suspended: false });
    expect(new Date(v.billing.subscription.grace_until).getTime()).toBe(old.getTime() + 72 * 3600e3);
    expect(await grants(m.id)).toHaveLength(1); // the grace period itself grants no tokens
    const p = await renewNow(m);
    expect(new Date(p.period_start).getTime()).toBe(old.getTime());
    const a = await db.one(`select meta from audit_logs where action = 'membership.paid' and entity_id = $1`, [p.id]);
    expect(a.meta).toMatchObject({ within_grace: true, late_hours: 6 });
    expect((await me(m)).tier).toBe('arc'); expect(await lapses(m.id)).toHaveLength(0);
    expect(await grants(m.id)).toHaveLength(2);
  });

  it('71 hours late is still inside the grace period', async () => {
    const m = await member('grace-71@test.dev');
    const old = await endedHoursAgo(m, 71);
    expect((await me(m)).tier).toBe('arc');
    const p = await renewNow(m);
    expect(new Date(p.period_start).getTime()).toBe(old.getTime()); expect(await lapses(m.id)).toHaveLength(0);
  });

  it('after the grace period the member drops to Dot (once, with an admin notice); a later payment restores them from the payment date, credited once', async () => {
    const m = await member('grace-expired@test.dev');
    await endedHoursAgo(m, 75);
    const tokens = await balance(m.id);
    const v = await me(m);
    expect(v.tier).toBe('dot'); expect(v.token_balance).toBe(tokens); // tokens already earned are kept
    expect(v.billing.subscription).toMatchObject({ benefits_active: false, in_grace: false });
    await me(m);
    expect(await lapses(m.id)).toHaveLength(1);
    expect((await lapses(m.id))[0].meta).toMatchObject({ reason: 'grace_expired' });
    expect(await adminMail('%lapsed after the 72-hour grace period%grace-expired@test.dev%')).toHaveLength(1);
    const before = Date.now();
    const p = await renewNow(m);
    expect(new Date(p.period_start).getTime()).toBeGreaterThanOrEqual(before - 1000); // re-anchored at the payment: no back-dated access
    expect((await me(m)).tier).toBe('arc');
    expect(await grants(m.id)).toHaveLength(2);
    // the same charge delivered again changes nothing
    const t = fake.tx.get(p.reference)!;
    await webhook({ event: 'charge.success', data: { id: t.id, reference: p.reference, amount: t.amount, currency: 'NGN', plan: { plan_code: t.plan }, again: 1 } });
    await poll(async () => (await db.query(`select 1 from webhook_events where processed_at is null`)).length === 0);
    expect(await grants(m.id)).toHaveLength(2);
    expect(await audit('membership.restored', m.id)).toBe(1); // restored once, by the verified renewal
  });

  it('a failed renewal keeps benefits through the grace period (no tokens); paying within it continues the period without a gap', async () => {
    const m = await member('grace-failed@test.dev');
    const old = await endedHoursAgo(m, 10);
    fake.subs.get(m.code)!.status = 'attention';
    await webhook({ event: 'invoice.payment_failed', data: { id: 501, paid: false, status: 'failed', subscription: { subscription_code: m.code } } });
    await poll(async () => (await subRow(m.id)).status === 'attention');
    const v = await me(m);
    expect(v.tier).toBe('arc'); expect(v.billing.subscription).toMatchObject({ status: 'attention', in_grace: true, benefits_active: true });
    expect(await grants(m.id)).toHaveLength(1);
    const g = (await subRow(m.id)).grace_until;
    // repeated failure notices never extend the grace period
    await webhook({ event: 'invoice.payment_failed', data: { id: 501, paid: false, status: 'failed', subscription: { subscription_code: m.code }, n: 2 } });
    await poll(async () => (await db.query(`select 1 from webhook_events where processed_at is null`)).length === 0);
    expect((await subRow(m.id)).grace_until).toEqual(g);
    fake.subs.get(m.code)!.status = 'active';
    const p = await renewNow(m);
    expect(p.status).toBe('paid'); expect(new Date(p.period_start).getTime()).toBe(old.getTime());
    expect((await subRow(m.id)).status).toBe('active'); expect(await grants(m.id)).toHaveLength(2); expect(await lapses(m.id)).toHaveLength(0);
  });

  it('a failed renewal that is not paid within 72 hours ends the paid benefits; tokens are kept', async () => {
    const m = await member('grace-failed-expired@test.dev');
    await endedHoursAgo(m, 1);
    fake.subs.get(m.code)!.status = 'attention';
    await webhook({ event: 'invoice.payment_failed', data: { id: 502, paid: false, status: 'failed', subscription: { subscription_code: m.code } } });
    await poll(async () => (await subRow(m.id)).status === 'attention');
    expect((await me(m)).tier).toBe('arc');
    await endedHoursAgo(m, 73);
    const tokens = await balance(m.id);
    const v = await me(m);
    expect(v.tier).toBe('dot'); expect(v.token_balance).toBe(tokens);
    expect(v.billing.subscription).toMatchObject({ status: 'attention', benefits_active: false, can_restart: true });
  });

  it('cancelling during the grace period ends the benefits at once (cancelling forfeits the grace period)', async () => {
    const m = await member('grace-cancel@test.dev');
    await endedHoursAgo(m, 5);
    expect((await me(m)).tier).toBe('arc');
    const r = await m.X('POST', '/api/membership/cancel');
    expect(r.status).toBe(200); expect(r.json.status).toBe('cancelled');
    const v = await me(m);
    expect(v.tier).toBe('dot'); expect(v.billing.subscription).toMatchObject({ benefits_active: false, can_resume: false });
  });

  it('cancelling with paid time left still keeps access until paid_through, and no grace after it', async () => {
    const m = await member('grace-cancel-ahead@test.dev');
    expect((await m.X('POST', '/api/membership/cancel')).json.status).toBe('non_renewing');
    await endedHoursAgo(m, 1); // the paid month has just ended
    expect((await me(m)).tier).toBe('dot');
  });

  it('a Paystack billing date that disagrees by more than 72 hours is never applied and is flagged to administrators once', async () => {
    const m = await member('grace-mismatch@test.dev');
    const before = (await subRow(m.id)).paid_through;
    fake.subs.get(m.code)!.next = new Date(new Date(before).getTime() + 10 * 864e5).toISOString();
    for (const n of [1, 2]) {
      await webhook({ event: 'subscription.create', data: { id: 600, subscription_code: m.code, status: 'active', n } });
      await poll(async () => (await db.query(`select 1 from webhook_events where processed_at is null`)).length === 0);
    }
    expect((await subRow(m.id)).paid_through).toEqual(before);
    expect((await db.query(`select 1 from audit_logs where action = 'membership.billing_date_mismatch' and entity_id = (select id::text from membership_subscriptions where user_id = $1 and status = 'active')`, [m.id])).length).toBe(1);
  });

  it('the grace period is never stored beyond 72 hours after paid_through', async () => {
    expect((await db.query(`select 1 from membership_subscriptions where status in ('active','attention') and grace_until > paid_through + interval '72 hours'`)).length).toBe(0);
  });
});
const audit = async (action: string, entity: string) => (await db.query(`select 1 from audit_logs where action = $1 and entity_id = $2`, [action, entity])).length;

// ═════════════════════════════════════ refunds and chargebacks of membership payments
// Payload shapes follow Paystack's documentation: refund events carry transaction_reference and a STRING amount and no refund id;
// dispute events carry the dispute id and the transaction. Creston re-reads both from the (fake) Paystack API before acting.

const refundEvt = (event: string, m: { ref: string }, amount: number, extra: Record<string, unknown> = {}) =>
  ({ event, data: { status: event.split('.')[1], transaction_reference: m.ref, refund_reference: null, amount: String(amount), currency: 'NGN', processor: 'instant-transfer', customer: { email: 'x@y.z' }, domain: 'test', ...extra } });
const disputeEvt = (event: string, id: number, m: { ref: string; txId: number }, extra: Record<string, unknown> = {}) =>
  ({ event, data: { id, status: 'awaiting-merchant-feedback', resolution: null, refund_amount: 0, currency: 'NGN', domain: 'test', transaction: { id: m.txId, reference: m.ref }, ...extra } });
const setDispute = (id: number, m: { ref: string; txId: number }, status: string, resolution: string | null) =>
  fake.disputes.set(String(id), { id, status, resolution, refund_amount: ARC_KOBO, currency: 'NGN', transaction: { id: m.txId, reference: m.ref, amount: ARC_KOBO, currency: 'NGN', status: 'success' } });
/** A real enquiry (and optionally an accepted quotation + pending deposit, or a project + revision request) for one user. */
async function projectRows(userId: string, o: { deposit?: string; revision?: boolean } = {}) {
  const e = (await db.one(`insert into enquiries (ref, user_id, category, status) values ($1, $2, 'business_website', 'submitted') returning id`, ['CRS-MT' + Math.random().toString(36).slice(2, 8), userId])).id;
  let revisionId: string | null = null;
  if (o.deposit) {
    const q = (await db.one(`insert into quotations (enquiry_id, version, kind, status, title, subtotal_kobo, total_kobo, deposit_pct, deposit_kobo, balance_kobo) values ($1, 1, 'original', 'accepted', 'test', 10000, 10000, 70, 7000, 3000) returning id`, [e])).id;
    await db.query(`insert into payments (quotation_id, enquiry_id, kind, amount_kobo, currency, reference, provider) values ($1, $2, 'deposit', 7000, 'NGN', $3, 'paystack')`, [q, e, o.deposit]);
  }
  if (o.revision) {
    const pr = (await db.one(`insert into projects (ref, enquiry_id, user_id, name) values ($1, $2, $3, 'Test project') returning id`, ['PRJ-MT' + Math.random().toString(36).slice(2, 8), e, userId])).id;
    revisionId = (await db.one(`insert into revision_requests (project_id, user_id, description) values ($1, $2, 'Change the hero text') returning id`, [pr, userId])).id;
  }
  return { enquiryId: e as string, revisionId };
}
const settle = () => poll(async () => (await db.query(`select 1 from webhook_events where processed_at is null`)).length === 0);
const adjustments = (u: string) => db.query(`select * from membership_payment_adjustments where user_id = $1 order by created_at`, [u]);
const ledgerOf = (u: string) => db.query(`select id, delta, balance_after, reason, membership_payment_id, membership_adjustment_id from change_token_ledger where user_id = $1 order by id`, [u]);

describe('refunds', () => {
  it('a pending refund is recorded but changes nothing; once processed, the period is revoked and its tokens reversed with a compensating entry', async () => {
    const m = await member('refund-full@test.dev');
    expect(await balance(m.id)).toBe(2);
    const credit = (await ledgerOf(m.id))[0];
    fake.refunds.set(m.ref, [{ id: 91001, transaction: m.txId, amount: ARC_KOBO, currency: 'NGN', status: 'pending' }]);
    await webhook(refundEvt('refund.pending', m, ARC_KOBO)); expect(await processed('refund.pending')).toBe('membership_refund_pending');
    expect(await adjustments(m.id)).toMatchObject([{ kind: 'refund', status: 'pending', provider_ref: '91001' }]);
    expect((await me(m)).tier).toBe('arc'); expect(await balance(m.id)).toBe(2);

    fake.refunds.get(m.ref)![0].status = 'processed';
    await webhook(refundEvt('refund.processed', m, ARC_KOBO)); expect(await processed('refund.processed')).toBe('membership_refund_processed');
    const [a] = await adjustments(m.id);
    expect(a).toMatchObject({ status: 'processed', tokens_reversed: 2, token_shortfall: 0, needs_review: false });
    const pay = await db.one(`select * from membership_payments where reference = $1`, [m.ref]);
    expect(pay.status).toBe('paid'); // the original payment record is kept as it was
    expect(Number(pay.refunded_kobo)).toBe(ARC_KOBO); expect(pay.benefits_revoked_at).toBeTruthy();
    const led = await ledgerOf(m.id);
    expect(led[0]).toEqual(credit); // original credit untouched
    expect(led.at(-1)).toMatchObject({ delta: -2, balance_after: 0, reason: 'payment_reversal', membership_adjustment_id: a.id, membership_payment_id: null });
    const s = await subRow(m.id);
    expect(new Date(s.paid_through).getTime()).toBe(new Date(pay.period_start).getTime()); expect(s.grace_until).toEqual(s.paid_through); // no grace after a refund
    const v = await me(m);
    expect(v.tier).toBe('dot'); expect(v.token_balance).toBe(0);
    expect(v.billing.payments[0]).toMatchObject({ refunded_kobo: ARC_KOBO });
    expect((await lapses(m.id)).at(-1).meta).toMatchObject({ reason: 'payment_revoked' });
    expect(await adminMail('%Membership refund processed%refund-full@test.dev%')).toHaveLength(1);
  });

  it('duplicate refund events (identical or re-sent with different bytes) never reverse twice', async () => {
    const m = await member('refund-dup@test.dev');
    fake.refunds.set(m.ref, [{ id: 91002, transaction: { id: m.txId, reference: m.ref }, amount: ARC_KOBO, currency: 'NGN', status: 'processed' }]);
    const e = refundEvt('refund.processed', m, ARC_KOBO);
    await webhook(e); expect(await processed('refund.processed')).toBe('membership_refund_processed');
    expect((await (await webhook(e)).json()).duplicate).toBe(true);
    await webhook({ ...e, data: { ...e.data, resent: true } }); expect(await processed('refund.processed')).toBe('membership_refund_unchanged');
    expect(await adjustments(m.id)).toHaveLength(1);
    expect((await ledgerOf(m.id)).filter((l: any) => l.reason === 'payment_reversal')).toHaveLength(1);
    expect(await adminMail('%Membership refund processed%refund-dup@test.dev%')).toHaveLength(1);
  });

  it('a partial refund is recorded and flagged for review; benefits and tokens are not changed automatically', async () => {
    const m = await member('refund-partial@test.dev');
    fake.refunds.set(m.ref, [{ id: 91003, transaction: m.txId, amount: 50_000, currency: 'NGN', status: 'processed' }]);
    await webhook(refundEvt('refund.processed', m, 50_000)); await processed('refund.processed');
    const [a] = await adjustments(m.id);
    expect(a).toMatchObject({ status: 'processed', needs_review: true, tokens_reversed: 0 }); expect(a.review_reason).toMatch(/partial refund/);
    expect(Number((await db.one(`select refunded_kobo from membership_payments where reference = $1`, [m.ref])).refunded_kobo)).toBe(50_000);
    expect((await me(m)).tier).toBe('arc'); expect(await balance(m.id)).toBe(2);
    expect(await adminMail('%refund needs review%refund-partial@test.dev%')).toHaveLength(1);
  });

  it('a refund for a transaction that is not a membership payment is ignored without asking Paystack (deposits unchanged)', async () => {
    const n = fake.calls.length;
    await webhook(refundEvt('refund.processed', { ref: 'DEP-UNKNOWN-1' }, 1000)); expect(await processed('refund.processed')).toBe('ignored');
    expect(fake.calls.slice(n).filter((c) => c.url.startsWith('/refund'))).toHaveLength(0);
  });

  it('when the refunded tokens were already used, the balance never goes below zero: the shortfall is recorded for review and history is kept', async () => {
    const m = await member('refund-spent@test.dev');
    expect((await ADMIN('POST', `/api/admin/memberships/${m.id}/tokens`, { delta: -1, note: 'used on a change (test)' })).status).toBe(200); // 1 of 2 left
    const before = await ledgerOf(m.id);
    fake.refunds.set(m.ref, [{ id: 91004, transaction: m.txId, amount: ARC_KOBO, currency: 'NGN', status: 'processed' }]);
    await webhook(refundEvt('refund.processed', m, ARC_KOBO)); await processed('refund.processed');
    const [a] = await adjustments(m.id);
    expect(a).toMatchObject({ tokens_reversed: 1, token_shortfall: 1, needs_review: true }); expect(a.review_reason).toMatch(/1 of the 2 tokens .* already spent/);
    expect(await balance(m.id)).toBe(0);
    const after = await ledgerOf(m.id);
    expect(after.slice(0, before.length)).toEqual(before); // nothing edited or removed
    expect(after.at(-1)).toMatchObject({ delta: -1, balance_after: 0, reason: 'payment_reversal' });
    expect((await db.query(`select 1 from change_token_ledger where balance_after < 0`)).length).toBe(0);
    // the administrator reviews it (no benefit or token change by itself); clients cannot
    expect((await m.X('POST', `/api/admin/memberships/adjustments/${a.id}/review`, { note: 'waived' })).status).toBe(403);
    const r = await ADMIN('POST', `/api/admin/memberships/adjustments/${a.id}/review`, { note: 'Shortfall waived for this member' });
    expect(r.status).toBe(200);
    expect((await adjustments(m.id))[0]).toMatchObject({ needs_review: false, review_note: 'Shortfall waived for this member', token_shortfall: 1 });
    expect(await balance(m.id)).toBe(0);
  });

  it('two partial refunds that add up to the full amount revoke the period once; concurrent processing cannot double-reverse', async () => {
    const m = await member('refund-two-parts@test.dev');
    fake.refunds.set(m.ref, [{ id: 91010, transaction: m.txId, amount: 60_000, currency: 'NGN', status: 'processed' }]);
    await Promise.all([1, 2, 3].map(() => subs.processReversalEvent(db, 'refund.processed', { transaction_reference: m.ref })));
    expect(await balance(m.id)).toBe(2); expect((await me(m)).tier).toBe('arc');
    fake.refunds.get(m.ref)!.push({ id: 91011, transaction: m.txId, amount: ARC_KOBO - 60_000, currency: 'NGN', status: 'processed' });
    await Promise.all([1, 2, 3].map(() => subs.processReversalEvent(db, 'refund.processed', { transaction_reference: m.ref })));
    expect(await adjustments(m.id)).toHaveLength(2);
    expect((await ledgerOf(m.id)).filter((l: any) => l.reason === 'payment_reversal')).toHaveLength(1);
    expect(await balance(m.id)).toBe(0); expect((await me(m)).tier).toBe('dot');
    expect(Number((await db.one(`select refunded_kobo from membership_payments where reference = $1`, [m.ref])).refunded_kobo)).toBe(ARC_KOBO);
  });

  it('a failed refund changes nothing in Creston and administrators are told', async () => {
    const m = await member('refund-failed@test.dev');
    fake.refunds.set(m.ref, [{ id: 91005, transaction: m.txId, amount: ARC_KOBO, currency: 'NGN', status: 'failed' }]);
    await webhook(refundEvt('refund.failed', m, ARC_KOBO)); expect(await processed('refund.failed')).toBe('membership_refund_failed');
    expect((await me(m)).tier).toBe('arc'); expect(await balance(m.id)).toBe(2);
    expect(await adminMail('%Membership refund failed%refund-failed@test.dev%')).toHaveLength(1);
  });

  it('a refund Paystack lists against ANOTHER transaction is not applied to this member (retried, then given up)', async () => {
    const m = await member('refund-other@test.dev');
    fake.refunds.set(m.ref, [{ id: 91006, transaction: 99999999, amount: ARC_KOBO, currency: 'NGN', status: 'processed' }]);
    await webhook(refundEvt('refund.processed', m, ARC_KOBO, { other: 1 }));
    await poll(async () => (await db.one(`select last_error from webhook_events where event = 'refund.processed' and processed_at is null`))?.last_error);
    expect(await adjustments(m.id)).toHaveLength(0); expect((await me(m)).tier).toBe('arc'); expect(await balance(m.id)).toBe(2);
    await db.query(`update webhook_events set processed_at = now(), outcome = 'test_cleanup' where event = 'refund.processed' and processed_at is null`);
  });

  it('a refund with conflicting or missing transaction identifiers is never applied: administrators are told once and it is retried', async () => {
    for (const [i, listed] of ([
      (m: any) => [{ id: 91101, transaction: { id: m.txId, reference: 'SOMEONE-ELSES-REF' }, amount: ARC_KOBO, currency: 'NGN', status: 'processed' }], // id matches, reference contradicts
      () => [{ id: 91102, amount: ARC_KOBO, currency: 'NGN', status: 'processed' }], // names no transaction at all
    ] as const).entries()) {
      const m = await member(`refund-unmatched${i}@test.dev`);
      fake.refunds.set(m.ref, listed(m) as any);
      await webhook(refundEvt('refund.processed', m, ARC_KOBO, { u: i }));
      await poll(async () => (await db.one(`select last_error from webhook_events where event = 'refund.processed' and processed_at is null`))?.last_error);
      expect(await adjustments(m.id)).toHaveLength(0); expect((await me(m)).tier).toBe('arc'); expect(await balance(m.id)).toBe(2);
      const pay = await db.one(`select id from membership_payments where reference = $1`, [m.ref]);
      expect(await audit('membership.refund_unattributed', pay.id)).toBe(1);
      expect(await adminMail(`%refund could not be matched%refund-unmatched${i}@test.dev%`)).toHaveLength(1);
      await db.query(`update webhook_events set processed_at = now(), outcome = 'test_cleanup' where event = 'refund.processed' and processed_at is null`);
    }
  });

  it('a refund Paystack ties to the payment by transaction id alone is applied', async () => {
    const m = await member('refund-by-id@test.dev');
    fake.refunds.set(m.ref, [{ id: 91103, transaction: m.txId, amount: ARC_KOBO, currency: 'NGN', status: 'processed' }]);
    await webhook(refundEvt('refund.processed', m, ARC_KOBO, { byid: 1 })); expect(await processed('refund.processed')).toMatch(/^membership_refund_/);
    expect((await adjustments(m.id))[0]).toMatchObject({ kind: 'refund', status: 'processed' });
  });

  it('a refund reverses only tokens from the refunded month: tokens earned in a later month are never taken', async () => {
    const m = await member('refund-scope@test.dev');
    await endedHoursAgo(m, 1); await renewNow(m); // month 2: +2
    expect(await balance(m.id)).toBe(4);
    expect((await ADMIN('POST', `/api/admin/memberships/${m.id}/tokens`, { delta: -2, note: 'used on changes (test)' })).status).toBe(200);
    fake.refunds.set(m.ref, [{ id: 91104, transaction: m.txId, amount: ARC_KOBO, currency: 'NGN', status: 'processed' }]); // refund of month 1
    await webhook(refundEvt('refund.processed', m, ARC_KOBO, { scope: 1 })); await processed('refund.processed');
    const [a] = await adjustments(m.id);
    expect(a).toMatchObject({ tokens_reversed: 0, token_shortfall: 2, needs_review: true });
    expect(await balance(m.id)).toBe(2); // month 2's tokens are untouched
  });

  it('an unsigned or wrongly signed refund event is rejected before anything is stored', async () => {
    const m = await member('refund-unsigned@test.dev');
    fake.refunds.set(m.ref, [{ id: 91007, transaction: m.txId, amount: ARC_KOBO, currency: 'NGN', status: 'processed' }]);
    const raw = Buffer.from(JSON.stringify(refundEvt('refund.processed', m, ARC_KOBO, { forged: true }))); const t = Math.floor(Date.now() / 1000);
    const n = (await db.query('select 1 from webhook_events')).length;
    const bad = await fetch(base + '/api/payments/webhook', { method: 'POST', headers: { 'paystack-signature': `t=${t},v1=whk_testkey001:${computeV1('whsec_wrong', t, raw)}`, 'content-type': 'application/json' }, body: raw });
    const none = await fetch(base + '/api/payments/webhook', { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw });
    expect(bad.status).toBe(401); expect(none.status).toBe(401);
    expect((await db.query('select 1 from webhook_events')).length).toBe(n);
    expect(await adjustments(m.id)).toHaveLength(0); expect(await balance(m.id)).toBe(2);
  });
});

describe('chargebacks (disputes)', () => {
  it('an open dispute suspends paid benefits and token spending at once (verified with Paystack), and administrators are told', async () => {
    const m = await member('dispute-won@test.dev');
    setDispute(7001, m, 'awaiting-merchant-feedback', null);
    await webhook(disputeEvt('charge.dispute.create', 7001, m)); expect(await processed('charge.dispute.create')).toBe('membership_dispute_open');
    const v = await me(m);
    expect(v.tier).toBe('dot'); expect(v.token_balance).toBe(2); // tokens are held, not removed
    expect(v.billing.subscription).toMatchObject({ suspended: true, benefits_active: false });
    expect(v.billing.payments[0].dispute_status).toBe('open');
    const ml = await import('../server/lib/membership');
    await expect(db.tx((q: any) => ml.spendToken(q, m.id, '00000000-0000-4000-8000-000000000001'))).rejects.toMatchObject({ status: 409 });
    expect(await balance(m.id)).toBe(2);
    expect(await adminMail('%Chargeback opened%dispute-won@test.dev%')).toHaveLength(1);
    expect((await lapses(m.id)).at(-1).meta).toMatchObject({ reason: 'dispute_open' });
  });

  it('duplicate and reminder events for the same dispute change nothing and do not notify again', async () => {
    const m = { ref: (await db.one(`select p.reference from membership_payments p join users u on u.id = p.user_id where u.email = 'dispute-won@test.dev'`)).reference, txId: 0 };
    m.txId = Number((await db.one(`select provider_transaction_id from membership_payments where reference = $1`, [m.ref])).provider_transaction_id);
    const e = disputeEvt('charge.dispute.create', 7001, m);
    expect((await (await webhook(e)).json()).duplicate).toBe(true);
    await webhook(disputeEvt('charge.dispute.remind', 7001, m)); expect(await processed('charge.dispute.remind')).toBe('membership_dispute_unchanged');
    expect((await db.query(`select 1 from membership_payment_adjustments where kind = 'dispute' and provider_ref = '7001'`)).length).toBe(1);
    expect(await adminMail('%Chargeback opened%dispute-won@test.dev%')).toHaveLength(1);
  });

  it('Paystack reporting a resolution ("declined", "merchant-accepted" or anything else) is NOT taken as the outcome: benefits stay suspended until an administrator records it', async () => {
    const u = await db.one(`select id from users where email = 'dispute-won@test.dev'`);
    const p = await db.one(`select reference, provider_transaction_id from membership_payments where user_id = $1`, [u.id]);
    const m = { ref: p.reference as string, txId: Number(p.provider_transaction_id) };
    for (const [i, res] of (['declined', 'merchant-accepted', 'something-new'] as const).entries()) {
      setDispute(7001, m, 'resolved', res);
      await webhook(disputeEvt('charge.dispute.resolve', 7001, m, { status: 'resolved', resolution: res, n: i })); expect(await processed('charge.dispute.resolve')).toBe('membership_dispute_unresolved'); // Paystack's status is recorded each time
      const a = await db.one(`select * from membership_payment_adjustments where provider_ref = '7001'`);
      expect(a.status).toBe('unresolved'); expect(a.needs_review).toBe(true); expect(a.provider_status).toBe(`resolved/${res}`);
      expect((await db.one(`select tier, token_balance from memberships where user_id = $1`, [u.id]))).toMatchObject({ tier: 'dot', token_balance: 2 });
    }
    expect((await db.query(`select 1 from change_token_ledger where user_id = $1 and reason = 'payment_reversal'`, [u.id])).length).toBe(0);
    expect(await adminMail('%needs an outcome%dispute-won@test.dev%')).toHaveLength(1);
    // marking it "reviewed" cannot be used to leave a member suspended by mistake: the outcome must be recorded
    const a = await db.one(`select id from membership_payment_adjustments where provider_ref = '7001'`);
    expect((await ADMIN('POST', `/api/admin/memberships/adjustments/${a.id}/review`, { note: 'seen' })).status).toBe(409);
  });

  it('won (recorded by an administrator): Paystack must confirm the payment stands; benefits return and exactly the suspended paid time is given back, without touching Paystack\'s schedule', async () => {
    const u = await db.one(`select id, email from users where email = 'dispute-won@test.dev'`);
    const a = await db.one(`select * from membership_payment_adjustments where provider_ref = '7001'`);
    // members cannot record outcomes
    const mm = await member('dispute-nonadmin@test.dev');
    expect((await mm.X('POST', `/api/admin/memberships/adjustments/${a.id}/outcome`, { outcome: 'won', note: 'mine' })).status).toBe(403);
    // the suspension started 5 days ago, inside paid time
    await db.query(`update membership_payment_adjustments set suspended_at = now() - interval '5 days' where id = $1`, [a.id]);
    const s0 = await db.one(`select * from membership_subscriptions where user_id = $1 and status <> 'pending'`, [u.id]);
    const paystackNext = fake.subs.get(s0.subscription_code)!.next;
    // a payment Paystack reports as reversed cannot be recorded as won
    const t = fake.tx.get(await (async () => (await db.one(`select reference from membership_payments where user_id = $1`, [u.id])).reference)())!;
    t.status = 'reversed';
    expect((await ADMIN('POST', `/api/admin/memberships/adjustments/${a.id}/outcome`, { outcome: 'won', note: 'dashboard says won' })).status).toBe(409);
    expect((await db.one(`select status from membership_payment_adjustments where id = $1`, [a.id])).status).toBe('unresolved');
    t.status = 'success';
    const n = fake.calls.length;
    const r = await ADMIN('POST', `/api/admin/memberships/adjustments/${a.id}/outcome`, { outcome: 'won', note: 'Paystack dashboard: chargeback declined, closed' });
    expect(r.status).toBe(200); expect(r.json.compensation_seconds).toBeGreaterThan(5 * 86400 - 60); expect(r.json.compensation_seconds).toBeLessThan(5 * 86400 + 60);
    expect(fake.calls.slice(n).map((c) => c.url).filter((x) => x.startsWith('/subscription'))).toEqual([]); // Paystack's schedule is untouched
    expect(fake.subs.get(s0.subscription_code)!.next).toBe(paystackNext);
    const s1 = await db.one(`select * from membership_subscriptions where id = $1`, [s0.id]);
    const shift = new Date(s1.paid_through).getTime() - new Date(s0.paid_through).getTime();
    expect(Math.abs(shift - r.json.compensation_seconds * 1000)).toBeLessThan(1500);
    expect(Math.abs(new Date(s1.grace_until).getTime() - new Date(s1.paid_through).getTime() - 72 * 3600_000)).toBeLessThan(1000);
    expect(Math.abs(new Date(s1.billing_anchor).getTime() - new Date(s0.billing_anchor).getTime() - shift)).toBeLessThan(1000);
    expect((await db.one(`select tier, token_balance from memberships where user_id = $1`, [u.id]))).toMatchObject({ tier: 'arc', token_balance: 2 });
    expect(await db.one(`select status, outcome_source, restored_at is not null as restored from membership_payment_adjustments where id = $1`, [a.id])).toMatchObject({ status: 'won', outcome_source: 'admin', restored: true });
    expect(await audit('membership.dispute_compensated', s0.id)).toBe(1);
    expect(await mails(u.email, '%benefits are restored%')).toHaveLength(1);
    // recording it again changes nothing and gives nothing twice; the other outcome is refused
    const again = await ADMIN('POST', `/api/admin/memberships/adjustments/${a.id}/outcome`, { outcome: 'won', note: 'again' });
    expect(again.json.already).toBe(true);
    expect((await ADMIN('POST', `/api/admin/memberships/adjustments/${a.id}/outcome`, { outcome: 'lost', note: 'changed my mind' })).status).toBe(409);
    expect(new Date((await db.one(`select paid_through from membership_subscriptions where id = $1`, [s0.id])).paid_through).getTime()).toBe(new Date(s1.paid_through).getTime());
    expect(await mails(u.email, '%benefits are restored%')).toHaveLength(1);
    // a later Paystack event cannot change the recorded outcome; it is flagged instead
    const p = await db.one(`select reference, provider_transaction_id from membership_payments where user_id = $1`, [u.id]);
    setDispute(7001, { ref: p.reference, txId: Number(p.provider_transaction_id) }, 'resolved', 'merchant-accepted');
    await webhook(disputeEvt('charge.dispute.resolve', 7001, { ref: p.reference, txId: Number(p.provider_transaction_id) }, { late: true })); await processed('charge.dispute.resolve');
    expect(await db.one(`select status, needs_review from membership_payment_adjustments where id = $1`, [a.id])).toMatchObject({ status: 'won', needs_review: true });
    expect((await db.one(`select tier from memberships where user_id = $1`, [u.id])).tier).toBe('arc');
  });

  it('after compensation the next real renewal continues from the extended date: no free time beyond the suspension, no double period', async () => {
    const m = await member('dispute-comp-renew@test.dev');
    setDispute(7101, m, 'awaiting-merchant-feedback', null);
    await webhook(disputeEvt('charge.dispute.create', 7101, m)); await processed('charge.dispute.create');
    const a = (await adjustments(m.id))[0];
    // the paid period ends in 2 hours; the suspension began 3 days ago
    const end = await endedHoursAgo(m, -2);
    await db.query(`update membership_payment_adjustments set suspended_at = now() - interval '3 days' where id = $1`, [a.id]);
    const r = await ADMIN('POST', `/api/admin/memberships/adjustments/${a.id}/outcome`, { outcome: 'won', note: 'won in dashboard' });
    expect(Math.abs(r.json.compensation_seconds - 3 * 86400)).toBeLessThan(60);
    const comp = await subRow(m.id);
    expect(Math.abs(new Date(comp.paid_through).getTime() - end.getTime() - 3 * 864e5)).toBeLessThan(60_000);
    // Paystack charges on its own (unchanged) date; the new period starts where the compensated one ends
    const pay = await renewNow(m);
    expect(pay.status).toBe('paid');
    expect(new Date(pay.period_start).getTime()).toBe(new Date(comp.paid_through).getTime());
    expect(new Date(pay.period_end).getTime() - new Date(pay.period_start).getTime()).toBeLessThan(32 * 864e5);
    expect(await balance(m.id)).toBe(4); // one grant for the renewal, none for the compensation
    // Paystack's next date (one month after its own date) + the compensation lines up with Creston's period end: no mismatch flag
    await subs.memberBillingView(db, m.id);
    expect(await audit('membership.billing_date_mismatch', (await subRow(m.id)).id)).toBe(0);
  });

  it('two overlapping disputes give the shared suspended time back only once', async () => {
    const m = await member('dispute-overlap@test.dev');
    setDispute(7201, m, 'awaiting-merchant-feedback', null);
    await webhook(disputeEvt('charge.dispute.create', 7201, m)); await processed('charge.dispute.create');
    const renewal = await renewNow(m); // a second payment, then a second dispute on it
    const m2 = { ref: renewal.reference, txId: fake.tx.get(renewal.reference)!.id };
    setDispute(7202, m2, 'awaiting-merchant-feedback', null); fake.disputes.get('7202')!.refund_amount = ARC_KOBO;
    await webhook(disputeEvt('charge.dispute.create', 7202, m2)); await processed('charge.dispute.create');
    const [d1, d2] = await adjustments(m.id);
    await db.query(`update membership_payment_adjustments set suspended_at = now() - interval '4 days' where id = $1`, [d1.id]);
    await db.query(`update membership_payment_adjustments set suspended_at = now() - interval '2 days' where id = $1`, [d2.id]);
    const r1 = await ADMIN('POST', `/api/admin/memberships/adjustments/${d1.id}/outcome`, { outcome: 'won', note: 'won' });
    expect(Math.abs(r1.json.compensation_seconds - 4 * 86400)).toBeLessThan(60);
    expect((await me(m)).tier).toBe('dot'); // still suspended by the second dispute
    const r2 = await ADMIN('POST', `/api/admin/memberships/adjustments/${d2.id}/outcome`, { outcome: 'won', note: 'won' });
    expect(r2.json.compensation_seconds).toBeLessThan(5); // already covered by the first
    expect((await me(m)).tier).toBe('arc');
    expect(Number((await subRow(m.id)).compensation_seconds)).toBeLessThan(4 * 86400 + 120);
  });

  it('lost (recorded by an administrator): the period is revoked and its tokens reversed once, renewals are stopped at Paystack and confirmed, and the member is told', async () => {
    const m = await member('dispute-lost@test.dev');
    setDispute(7002, m, 'awaiting-bank-feedback', null);
    await webhook(disputeEvt('charge.dispute.create', 7002, m)); await processed('charge.dispute.create');
    expect(await mails(m.email, '%benefits are paused%')).toHaveLength(1);
    const [a0] = await adjustments(m.id);
    const r = await ADMIN('POST', `/api/admin/memberships/adjustments/${a0.id}/outcome`, { outcome: 'lost', note: 'Paystack dashboard: chargeback accepted' });
    expect(r.status).toBe(200);
    const [a] = await adjustments(m.id);
    expect(a).toMatchObject({ kind: 'dispute', status: 'lost', tokens_reversed: 2, token_shortfall: 0, outcome_source: 'admin' });
    expect(await balance(m.id)).toBe(0); expect((await me(m)).tier).toBe('dot');
    expect((await db.one(`select benefits_revoked_reason from membership_payments where reference = $1`, [m.ref])).benefits_revoked_reason).toBe('dispute_lost');
    expect(fake.subs.get(m.code)!.status).toBe('non-renewing');
    const s = await subRow(m.id);
    expect(s.renewal_stop_confirmed_at).toBeTruthy(); expect(s.renewal_stop_reason).toBe('dispute_lost');
    expect((await me(m)).billing.subscription).toMatchObject({ renewal_stop: 'stopped', can_resume: false });
    expect(await mails(m.email, '%Update on the dispute%')).toHaveLength(1);
    expect(await mails(m.email, '%will not renew%')).toHaveLength(1);
    expect((await m.X('POST', '/api/membership/resume')).status).toBe(409);
    // a refund of the same payment afterwards cannot revoke or reverse it a second time
    fake.refunds.set(m.ref, [{ id: 91008, transaction: m.txId, amount: ARC_KOBO, currency: 'NGN', status: 'processed' }]);
    await webhook(refundEvt('refund.processed', m, ARC_KOBO)); await processed('refund.processed');
    expect((await ledgerOf(m.id)).filter((l: any) => l.reason === 'payment_reversal')).toHaveLength(1);
    expect(await mails(m.email, '%will not renew%')).toHaveLength(1);
  });

  it('a dispute on one member\'s payment never touches another member', async () => {
    const x = await member('dispute-iso-x@test.dev'); const y = await member('dispute-iso-y@test.dev');
    const yLedger = await ledgerOf(y.id);
    // the payload names Y's transaction, but Paystack's own record of the dispute is about X's: Paystack's record wins
    fake.disputes.set('7005', { id: 7005, status: 'awaiting-merchant-feedback', resolution: null, refund_amount: ARC_KOBO, currency: 'NGN', transaction: { id: x.txId, reference: x.ref } });
    await webhook(disputeEvt('charge.dispute.create', 7005, y)); await processed('charge.dispute.create');
    expect(await adjustments(y.id)).toHaveLength(0); expect((await me(y)).tier).toBe('arc'); expect(await ledgerOf(y.id)).toEqual(yLedger);
    expect(await adjustments(x.id)).toHaveLength(1); expect((await me(x)).tier).toBe('dot');
  });

  it('a dispute whose payload names a project DEPOSIT is ignored without asking Paystack (deposits keep their own handling)', async () => {
    const ref = 'DEP-' + Math.random().toString(36).slice(2, 10);
    await projectRows(userA, { deposit: ref });
    {
      const n = fake.calls.length;
      await webhook(disputeEvt('charge.dispute.create', 7999, { ref, txId: 123 })); expect(await processed('charge.dispute.create')).toBe('ignored');
      expect(fake.calls.slice(n).filter((c) => c.url.startsWith('/dispute'))).toHaveLength(0);
      expect((await db.one(`select status from payments where reference = $1`, [ref])).status).toBe('pending'); // the deposit is untouched
    }
  });

  it('a dispute whose payload does not say which transaction it is about is looked up with Paystack and applied to the right member', async () => {
    const m = await member('dispute-lookup@test.dev');
    setDispute(7401, m, 'awaiting-merchant-feedback', null);
    const n = fake.calls.length;
    await webhook(disputeEvt('charge.dispute.create', 7401, m, { transaction: null })); expect(await processed('charge.dispute.create')).toBe('membership_dispute_open');
    expect(fake.calls.slice(n).some((c) => c.url === '/dispute/7401')).toBe(true);
    expect((await adjustments(m.id))).toHaveLength(1); expect((await me(m)).tier).toBe('dot');
  });

  it('a dispute Paystack cannot tie to any known payment is never ignored silently: it is flagged to administrators once and changes nothing', async () => {
    const before = (await db.query(`select 1 from membership_payment_adjustments`)).length;
    fake.disputes.set('7402', { id: 7402, status: 'awaiting-merchant-feedback', resolution: null, refund_amount: 100, currency: 'NGN', transaction: { id: 55555555, reference: 'UNKNOWN-REF-1' } });
    await webhook(disputeEvt('charge.dispute.create', 7402, { ref: 'UNKNOWN-REF-1', txId: 55555555 })); expect(await processed('charge.dispute.create')).toBe('dispute_unattributed');
    await webhook(disputeEvt('charge.dispute.remind', 7402, { ref: 'UNKNOWN-REF-1', txId: 55555555 })); expect(await processed('charge.dispute.remind')).toBe('dispute_unattributed');
    expect(await audit('membership.dispute_unattributed', '7402')).toBe(1);
    expect(await adminMail('%chargeback could not be matched%')).toHaveLength(1);
    expect((await db.query(`select 1 from membership_payment_adjustments`)).length).toBe(before);
    // no dispute id at all: administrators are told, nothing is looked up or changed
    await webhook({ event: 'charge.dispute.create', data: { status: 'awaiting-merchant-feedback', domain: 'test', n: 1 } });
    expect(await processed('charge.dispute.create')).toBe('dispute_unidentified');
    expect(await adminMail('%chargeback event without a dispute id%')).toHaveLength(1);
  });

  it('a chargeback REOPENED after it was recorded as won pauses benefits again and alerts everyone once; a second win gives back only the new suspension', async () => {
    const m = await member('dispute-reopen@test.dev');
    setDispute(7403, m, 'awaiting-merchant-feedback', null);
    await webhook(disputeEvt('charge.dispute.create', 7403, m)); await processed('charge.dispute.create');
    let [a] = await adjustments(m.id);
    await db.query(`update membership_payment_adjustments set suspended_at = now() - interval '3 days' where id = $1`, [a.id]);
    expect((await ADMIN('POST', `/api/admin/memberships/adjustments/${a.id}/outcome`, { outcome: 'won', note: 'won, first time' })).status).toBe(200);
    const first = Number((await adjustments(m.id))[0].compensation_seconds);
    expect(first).toBeGreaterThan(3 * 86400 - 120); expect((await me(m)).tier).toBe('arc');
    // as if that win was recorded 3 days ago; the bank reopens the dispute now
    await db.query(`update membership_subscriptions set suspension_compensated_to = now() - interval '3 days' where user_id = $1 and suspension_compensated_to is not null`, [m.id]);
    setDispute(7403, m, 'awaiting-bank-feedback', null);
    await webhook(disputeEvt('charge.dispute.remind', 7403, m, { status: 'awaiting-bank-feedback' })); expect(await processed('charge.dispute.remind')).toBe('membership_dispute_reopened');
    [a] = await adjustments(m.id);
    expect(a).toMatchObject({ status: 'open', reopened_count: 1 }); expect(await adjustments(m.id)).toHaveLength(1);
    expect((await me(m)).tier).toBe('dot');
    expect(await adminMail('%REOPENED%dispute-reopen@test.dev%')).toHaveLength(1);
    expect(await mails(m.email, '%paused again%')).toHaveLength(1);
    // the same reopening delivered again changes nothing
    await webhook(disputeEvt('charge.dispute.remind', 7403, m, { status: 'awaiting-bank-feedback', again: 1 })); await processed('charge.dispute.remind');
    expect((await adjustments(m.id))[0].reopened_count).toBe(1); expect(await mails(m.email, '%paused again%')).toHaveLength(1);
    // won again after 2 more days: only those 2 days are added
    await db.query(`update membership_payment_adjustments set suspended_at = now() - interval '2 days' where id = $1`, [a.id]);
    expect((await ADMIN('POST', `/api/admin/memberships/adjustments/${a.id}/outcome`, { outcome: 'won', note: 'won again' })).status).toBe(200);
    const total = Number((await adjustments(m.id))[0].compensation_seconds);
    expect(total - first).toBeGreaterThan(2 * 86400 - 120); expect(total - first).toBeLessThan(2 * 86400 + 120);
    expect((await me(m)).tier).toBe('arc');
    expect(await mails(m.email, '%benefits are restored%')).toHaveLength(2); // one per win, never duplicated
  });

  it('a dispute on an OLD subscription does not block tokens from a different subscription that is currently paid and undisputed', async () => {
    const m = await member('dispute-old-sub@test.dev');
    await db.query(`update membership_subscriptions set status = 'cancelled', paid_through = now() - interval '10 days', grace_until = now() - interval '10 days', ended_at = now() - interval '10 days' where user_id = $1`, [m.id]);
    const user = await db.one('select id, email, name, role from users where id = $1', [m.id]);
    const r = await subs.startSubscription(db, user, 'arc'); fake.payInitial(r.reference);
    expect(await subs.confirmInitialPayment(db, r.reference)).toBe('paid');
    setDispute(7404, m, 'awaiting-merchant-feedback', null); // about the FIRST (old) payment
    await webhook(disputeEvt('charge.dispute.create', 7404, m)); await processed('charge.dispute.create');
    expect((await me(m)).tier).toBe('arc');
    const ml = await import('../server/lib/membership');
    const { revisionId } = await projectRows(m.id, { revision: true });
    const before = await balance(m.id);
    expect(await db.tx((q: any) => ml.spendToken(q, m.id, revisionId!))).toBe(before - 1);
    expect((await ledgerOf(m.id)).at(-1)).toMatchObject({ delta: -1, reason: 'spend' });
  });

  it('the admin overview lists refunds and disputes without secrets; members cannot see it', async () => {
    const o = (await ADMIN('GET', '/api/admin/memberships/billing')).json;
    expect(o.adjustments.length).toBeGreaterThanOrEqual(8);
    expect(o.open_disputes).toBeGreaterThanOrEqual(1); expect(o.needs_review).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(o)).not.toMatch(/tok_|CUS_|authorization_url/);
  });
});

// ═════════════════════════════════════ stopping renewals at Paystack after a full refund / lost chargeback
describe('stopping renewals at Paystack', () => {
  const fullRefund = async (m: { ref: string; txId: number }, id: number) => {
    fake.refunds.set(m.ref, [{ id, transaction: m.txId, amount: ARC_KOBO, currency: 'NGN', status: 'processed' }]);
    await webhook(refundEvt('refund.processed', m, ARC_KOBO, { id })); return processed('refund.processed');
  };

  it('a full refund turns renewals off at Paystack; the subscription is only shown as stopped once Paystack confirms it, and the member is emailed once', async () => {
    const m = await member('stop-ok@test.dev');
    expect(await fullRefund(m, 92001)).toBe('membership_refund_processed');
    expect(fake.subs.get(m.code)!.status).toBe('non-renewing');
    const s = await subRow(m.id);
    expect(s).toMatchObject({ renewal_stop_reason: 'refund', renewal_stop_attempts: 0, renewal_stop_blocked: false });
    expect(s.renewal_stop_confirmed_at).toBeTruthy(); expect(s.status).toBe('cancelled'); // nothing paid ahead after the refund
    expect(await audit('membership.renewals_stopped', s.id)).toBe(1);
    expect(await mails(m.email, '%refund has been processed%')).toHaveLength(1);
    expect(await mails(m.email, '%will not renew%')).toHaveLength(1);
    expect(await mails(m.email, '%cancel%')).toHaveLength(0); // not also the ordinary "you cancelled" email
    // the refund email says renewal is being turned off — never that it already is
    const body = (await db.one(`select body from outbox where to_email = $1 and subject ilike '%refund has been processed%'`, [m.email])).body as string;
    expect(body).toMatch(/turning off automatic renewal/); expect(body).not.toMatch(/CUS_|SUB_|tok_|4081|authorization/i);
    // Paystack's own later events about the same subscription change nothing and send nothing
    await webhook({ event: 'subscription.not_renew', data: { subscription_code: m.code, status: 'non-renewing', plan: { plan_code: 'PLN_arctest01' }, customer: { customer_code: fake.subs.get(m.code)!.customer } } });
    await settle();
    expect(await mails(m.email, '%will not renew%')).toHaveLength(1);
    expect((await me(m)).billing.subscription.renewal_stop).toBe('stopped');
  });

  it('a temporary Paystack failure is retried with backoff by the scheduled job; administrators are alerted, every attempt is kept, and it is not reported as stopped until confirmed', async () => {
    const m = await member('stop-retry@test.dev');
    fake.failDisable = 2;
    await fullRefund(m, 92002);
    let s = await subRow(m.id);
    expect(s.renewal_stop_confirmed_at).toBeNull(); expect(s.renewal_stop_attempts).toBe(1); expect(s.renewal_stop_last_error).toMatch(/Paystack/);
    expect(new Date(s.renewal_stop_next_attempt_at).getTime()).toBeGreaterThan(Date.now());
    expect(fake.subs.get(m.code)!.status).toBe('active');
    expect((await me(m)).billing.subscription.renewal_stop).toBe('stopping');
    expect(await mails(m.email, '%will not renew%')).toHaveLength(0);
    expect(await adminMail('%Could not stop membership renewals%stop-retry@test.dev%')).toHaveLength(1);
    expect((await ADMIN('GET', '/api/admin/memberships/billing')).json.renewal_stops.find((r: any) => r.id === s.id)).toMatchObject({ attempts: 1, blocked: false, confirmed_at: null });
    // not due yet: the job leaves it alone
    const { runMembershipJobs } = await import('../server/lib/membershipJobs');
    await runMembershipJobs(db, 'test');
    expect((await subRow(m.id)).renewal_stop_attempts).toBe(1);
    // due: second attempt fails, third succeeds
    for (let i = 0; i < 2; i++) { await db.query(`update membership_subscriptions set renewal_stop_next_attempt_at = now() - interval '1 second' where id = $1`, [s.id]); await runMembershipJobs(db, 'test'); }
    s = await subRow(m.id);
    expect(s.renewal_stop_confirmed_at).toBeTruthy(); expect(s.renewal_stop_attempts).toBe(2);
    expect(fake.subs.get(m.code)!.status).toBe('non-renewing');
    expect(await audit('membership.renewal_stop_failed', s.id)).toBe(2);
    expect(await adminMail('%Could not stop membership renewals%stop-retry@test.dev%')).toHaveLength(1); // alerted on the 1st (and 5th) failure, not every one
    expect(await mails(m.email, '%will not renew%')).toHaveLength(1);
    await runMembershipJobs(db, 'test'); // confirmed: never retried again
    expect(await audit('membership.renewals_stopped', s.id)).toBe(1);
  });

  it('never disables another member\'s subscription: a code Paystack reports under a different customer is blocked for an administrator', async () => {
    const x = await member('stop-iso-x@test.dev'); const y = await member('stop-iso-y@test.dev');
    // X's row has (wrongly) been linked to Y's Paystack subscription code and token
    // X's row has (wrongly) been linked to a Paystack subscription that belongs to Y's customer
    const ys = { ...fake.subs.get(y.code)!, code: 'SUB_isoy2' }; fake.subs.set(ys.code, ys);
    await db.query(`update membership_subscriptions set subscription_code = $2, email_token = $3 where user_id = $1 and status = 'active'`, [x.id, ys.code, ys.token]);
    await fullRefund(x, 92003);
    const s = await subRow(x.id);
    expect(s.renewal_stop_blocked).toBe(true); expect(s.renewal_stop_confirmed_at).toBeNull(); expect(s.renewal_stop_last_error).toMatch(/customer and plan/);
    expect(ys.status).toBe('active'); // Y is untouched
    expect(fake.calls.filter((c) => c.url === '/subscription/disable' && (c.body?.code === y.code || c.body?.code === ys.code))).toHaveLength(0);
    expect((await subRow(y.id)).renewal_stop_requested_at).toBeNull();
    expect(await adminMail('%Could not stop membership renewals%stop-iso-x@test.dev%')).toHaveLength(1);
    // blocked is never retried by the job
    const { runMembershipJobs } = await import('../server/lib/membershipJobs');
    await runMembershipJobs(db, 'test');
    expect(fake.calls.filter((c) => c.url === '/subscription/disable' && (c.body?.code === y.code || c.body?.code === ys.code))).toHaveLength(0);
    // after the administrator corrects the link, "retry" stops X's own subscription
    await db.query(`update membership_subscriptions set subscription_code = $2, email_token = $3 where id = $1`, [s.id, x.code, fake.subs.get(x.code)!.token]);
    expect((await x.X('POST', `/api/admin/memberships/subscriptions/${s.id}/stop-renewals`)).status).toBe(403);
    expect((await ADMIN('POST', `/api/admin/memberships/subscriptions/${s.id}/stop-renewals`)).json.result).toBe('stopped');
    expect(fake.subs.get(x.code)!.status).toBe('non-renewing'); expect(ys.status).toBe('active'); expect(fake.subs.get(y.code)!.status).toBe('active');
  });
});

// ═════════════════════════════════════ the scheduled membership job and its cron endpoint
describe('scheduled membership job', () => {
  it('drops an expired grace period to Dot without anyone opening a page, once, and records the run', async () => {
    const m = await member('job-grace@test.dev');
    await endedHoursAgo(m, 80); // the 72-hour grace period ran out 8 hours ago; nobody has looked since
    expect((await db.one(`select tier from memberships where user_id = $1`, [m.id])).tier).toBe('arc');
    const { runMembershipJobs } = await import('../server/lib/membershipJobs');
    const r1 = await runMembershipJobs(db, 'test');
    expect(r1.ran).toBe(true);
    expect((await db.one(`select tier from memberships where user_id = $1`, [m.id])).tier).toBe('dot');
    expect((await lapses(m.id)).map((l: any) => l.meta.reason)).toEqual(['grace_expired']);
    expect(await adminMail('%lapsed after the 72-hour grace period%job-grace@test.dev%')).toHaveLength(1);
    await runMembershipJobs(db, 'test');
    expect(await lapses(m.id)).toHaveLength(1); // idempotent
    expect(await db.one(`select trigger, finished_at is not null as done, error from job_runs where name = 'membership' order by started_at desc limit 1`)).toMatchObject({ trigger: 'test', done: true, error: null });
    // a member still inside the grace period is not touched
    const n = await member('job-in-grace@test.dev'); await endedHoursAgo(n, 10);
    await runMembershipJobs(db, 'test');
    expect((await db.one(`select tier from memberships where user_id = $1`, [n.id])).tier).toBe('arc');
  });

  it('only one run at a time: concurrent calls and a held lease do nothing', async () => {
    const { runMembershipJobs } = await import('../server/lib/membershipJobs');
    const rs = await Promise.all([1, 2, 3, 4].map(() => runMembershipJobs(db, 'test')));
    // On a real PostgreSQL pool a run can finish before a later call starts, so more than one may run, but never at the same time.
    const ran = rs.filter((r): r is Extract<typeof r, { ran: true }> => r.ran); expect(ran.length).toBeGreaterThanOrEqual(1);
    const spans = (await db.query(`select started_at, finished_at from job_runs where id = any($1::bigint[]) order by started_at`, [ran.map((r) => r.run_id)]))
      .map((x: any) => [new Date(x.started_at).getTime(), new Date(x.finished_at).getTime()]);
    for (let i = 1; i < spans.length; i++) expect(spans[i][0]).toBeGreaterThanOrEqual(spans[i - 1][1]);
    await db.query(`update job_leases set holder = 'other', locked_until = now() + interval '1 minute' where name = 'membership'`);
    expect(await runMembershipJobs(db, 'test')).toEqual({ ran: false, reason: 'locked' });
    await db.query(`update job_leases set locked_until = now() - interval '1 second' where name = 'membership'`); // an expired lease (crashed run) is taken over
    expect((await runMembershipJobs(db, 'test')).ran).toBe(true);
  });

  it('the cron endpoint is off without CRON_SECRET, rejects a wrong secret, and runs the job with the right one (no cookies, no Origin needed)', async () => {
    const call = (h: Record<string, string> = {}) => fetch(base + '/api/ops/jobs/membership', { method: 'POST', headers: h });
    delete process.env.CRON_SECRET;
    expect((await call({ authorization: 'Bearer x' })).status).toBe(404);
    process.env.CRON_SECRET = 'too-short';
    expect((await call({ authorization: 'Bearer too-short' })).status).toBe(404); // under 32 characters counts as not configured
    const secret = 'c'.repeat(20) + '-cron-secret-for-tests-01';
    process.env.CRON_SECRET = secret;
    try {
      expect((await call()).status).toBe(401);
      expect((await call({ authorization: `Bearer ${secret}x` })).status).toBe(401);
      expect((await call({ authorization: secret })).status).toBe(401);
      const ok = await call({ authorization: `Bearer ${secret}` });
      expect(ok.status).toBe(200);
      const j = await ok.json(); expect(j.ran).toBe(true); expect(JSON.stringify(j)).not.toContain(secret);
      expect((await db.one(`select trigger from job_runs where name = 'membership' order by started_at desc limit 1`)).trigger).toBe('cron');
      expect((await ADMIN('GET', '/api/admin/memberships/billing')).json.job.last_cron_at).toBeTruthy();
    } finally { delete process.env.CRON_SECRET; }
  });
});

// ═════════════════════════════════════ webhook attempt history and alerts for refunds/disputes Paystack cannot answer
describe('refund and dispute retries', () => {
  it('a refund event Paystack cannot answer is retried; every attempt is kept; administrators are told at the 3rd failure; it completes once Paystack answers', async () => {
    const m = await member('retry-refund@test.dev');
    // Paystack does not list the refund yet
    await webhook(refundEvt('refund.processed', m, ARC_KOBO, { retry: 1 }));
    const ev = await poll(async () => db.one(`select id, attempts from webhook_events where event = 'refund.processed' and processed_at is null and attempts >= 1 and last_error is not null and processing_started_at is null`));
    const { processPendingWebhookEvents } = await import('../server/lib/webhooks');
    for (let i = 0; i < 2; i++) { await db.query(`update webhook_events set next_attempt_at = now() - interval '1 second' where id = $1`, [ev.id]); await processPendingWebhookEvents(db); }
    expect((await db.one(`select attempts from webhook_events where id = $1`, [ev.id])).attempts).toBe(3);
    expect((await db.query(`select attempt, outcome, error from webhook_event_attempts where webhook_event_id = $1 order by attempt`, [ev.id])).map((r: any) => [r.attempt, r.outcome])).toEqual([[1, 'retry'], [2, 'retry'], [3, 'retry']]);
    expect(await adminMail('%membership refund / dispute is waiting on Paystack%')).toHaveLength(1);
    expect((await ADMIN('GET', '/api/admin/memberships/billing')).json.stuck_events.some((e: any) => e.id === ev.id)).toBe(true);
    // Paystack now answers
    fake.refunds.set(m.ref, [{ id: 92100, transaction: m.txId, amount: ARC_KOBO, currency: 'NGN', status: 'processed' }]);
    await db.query(`update webhook_events set next_attempt_at = now() - interval '1 second' where id = $1`, [ev.id]); await processPendingWebhookEvents(db);
    expect((await db.one(`select processed_at is not null as done, outcome from webhook_events where id = $1`, [ev.id]))).toMatchObject({ done: true, outcome: 'membership_refund_processed' });
    expect((await db.query(`select outcome from webhook_event_attempts where webhook_event_id = $1 order by attempt`, [ev.id])).map((r: any) => r.outcome)).toEqual(['retry', 'retry', 'retry', 'membership_refund_processed']);
    expect(await adminMail('%membership refund / dispute is waiting on Paystack%')).toHaveLength(1);
    expect((await ADMIN('GET', '/api/admin/memberships/billing')).json.stuck_events.some((e: any) => e.id === ev.id)).toBe(false);
  });
});

// ═════════════════════════════════════ member emails reach Resend: provider failures, retries, duplicates
describe('member notification emails through Resend', () => {
  it('a dispute email is queued once per event, retried after a Resend failure, delivered once, and contains no payment identifiers', async () => {
    const got: { to: string; subject: string; text: string; key: string }[] = []; let failFor = 0;
    const rs = http.createServer((req, res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
      const j = JSON.parse(b || '{}'); const to = Array.isArray(j.to) ? j.to[0] : j.to;
      if (to === 'mail-dispute@test.dev' && failFor > 0) { failFor--; res.writeHead(500, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ name: 'internal_server_error', message: 'temporary' })); }
      got.push({ to, subject: j.subject, text: j.text ?? '', key: String(req.headers['idempotency-key'] ?? '') });
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ id: `re_${got.length}` }));
    }); });
    await new Promise<void>((r) => rs.listen(0, '127.0.0.1', () => r()));
    const m = await member('mail-dispute@test.dev'); // signed in before mail is switched on (codes are only shown on screen without a provider)
    const oldKey = config.config.resendKey; const oldUrl = process.env.RESEND_API_URL;
    process.env.RESEND_API_URL = `http://127.0.0.1:${(rs.address() as AddressInfo).port}/emails`; (config.config as any).resendKey = 're_' + 'x'.repeat(30);
    try {
      const { processOutbox } = await import('../server/lib/mail');
      await processOutbox(db, { limit: 500 }); // flush what earlier tests queued
      setDispute(7301, m, 'awaiting-merchant-feedback', null);
      await webhook(disputeEvt('charge.dispute.create', 7301, m)); await processed('charge.dispute.create');
      await webhook(disputeEvt('charge.dispute.remind', 7301, m)); await processed('charge.dispute.remind'); // a reminder: no second email
      expect(await mails(m.email, '%benefits are paused%')).toHaveLength(1);
      failFor = 1; // Resend has a temporary failure for this member's next email
      await processOutbox(db, { limit: 500 });
      const row = await db.one(`select status, attempts, last_error from outbox where to_email = $1 and subject ilike '%benefits are paused%'`, [m.email]);
      expect(row.status).toBe('queued'); expect(row.attempts).toBeGreaterThanOrEqual(1); expect(row.last_error).toBeTruthy();
      await db.query(`update outbox set next_attempt_at = now() where to_email = $1`, [m.email]);
      await processOutbox(db, { limit: 500 });
      const mine = got.filter((g) => g.to === m.email && /benefits are paused/.test(g.subject));
      expect(mine).toHaveLength(1);
      expect(mine[0].text).toMatch(/dispute/); expect(mine[0].text).not.toMatch(/CUS_|SUB_|tok_|4081|7301|authorization|whsec_|sk_test/i);
      expect((await db.one(`select status from outbox where to_email = $1 and subject ilike '%benefits are paused%'`, [m.email])).status).toBe('sent');
      await processOutbox(db, { limit: 500 });
      expect(got.filter((g) => g.to === m.email && /benefits are paused/.test(g.subject))).toHaveLength(1); // never sent twice
    } finally {
      (config.config as any).resendKey = oldKey; if (oldUrl === undefined) delete process.env.RESEND_API_URL; else process.env.RESEND_API_URL = oldUrl;
      rs.close();
    }
  });
});

describe('review fixes: concurrency, compensation, reporting', () => {
  const requestStop = (subId: string) => db.query(`update membership_subscriptions set renewal_stop_requested_at = now(), renewal_stop_reason = 'refund', renewal_stop_next_attempt_at = null where id = $1`, [subId]);

  it('simultaneous renewal-stop attempts (webhook, job, administrator) call Paystack once and a failure can never overwrite a confirmation', async () => {
    const m = await member('stop-race@test.dev'); const s = await subRow(m.id); await requestStop(s.id);
    const n = fake.calls.length; fake.delayMs = 150;
    try {
      const rs = await Promise.all([1, 2, 3].map(() => subs.stopRenewalsAtProvider(db, s.id)));
      expect(rs.filter((r) => r === 'stopped')).toHaveLength(1); expect(rs.filter((r) => r === 'busy')).toHaveLength(2);
    } finally { fake.delayMs = 0; }
    expect(fake.calls.slice(n).filter((c) => c.url === '/subscription/disable')).toHaveLength(1);
    const row = await subRow(m.id);
    expect(row.renewal_stop_confirmed_at).toBeTruthy(); expect(row.renewal_stop_last_error).toBeNull(); expect(row.renewal_stop_claimed_until).toBeNull();
    expect(await audit('membership.renewal_stop_failed', s.id)).toBe(0);
    expect(await subs.stopRenewalsAtProvider(db, s.id)).toBe('already');
    // a stale claim (a crashed attempt) expires and is taken over
    const m2 = await member('stop-stale@test.dev'); const s2 = await subRow(m2.id); await requestStop(s2.id);
    await db.query(`update membership_subscriptions set renewal_stop_claimed_until = now() + interval '1 minute' where id = $1`, [s2.id]);
    expect(await subs.stopRenewalsAtProvider(db, s2.id)).toBe('busy');
    await db.query(`update membership_subscriptions set renewal_stop_claimed_until = now() - interval '1 second' where id = $1`, [s2.id]);
    expect(await subs.stopRenewalsAtProvider(db, s2.id)).toBe('stopped');
  });

  it('while a renewal is being stopped the member sees no next payment date and cannot open the card page', async () => {
    const m = await member('stop-view@test.dev'); const s = await subRow(m.id);
    fake.failDisable = 1; await requestStop(s.id); await subs.stopRenewalsAtProvider(db, s.id);
    const v = (await me(m)).billing.subscription;
    expect(v).toMatchObject({ renewal_stop: 'stopping', next_payment_date: null, can_update_card: false });
    expect((await m.X('POST', '/api/membership/manage-link')).status).toBe(409);
    fake.failDisable = 0;
  });

  it('a long job run renews its lease, so a second run cannot start; a run that loses its lease stops before its next step', async () => {
    const jobs = await import('../server/lib/membershipJobs');
    await db.query(`update job_leases set locked_until = now() - interval '1 second' where name = 'membership'`);
    const a = await member('job-lease-a@test.dev'), b = await member('job-lease-b@test.dev');
    const sa = await subRow(a.id), sb = await subRow(b.id);
    jobs.__setJobLeaseMsForTests(300); fake.delayMs = 250;
    try {
      await requestStop(sa.id); await requestStop(sb.id);
      const run1 = jobs.runMembershipJobs(db, 'test');
      await new Promise((r) => setTimeout(r, 700)); // well past the 300 ms lease: only the heartbeat keeps it
      expect(await jobs.runMembershipJobs(db, 'test')).toEqual({ ran: false, reason: 'locked' });
      const r1 = await run1; expect(r1.ran).toBe(true); expect((r1 as any).lease_lost).toBeUndefined();
      expect((await subRow(a.id)).renewal_stop_confirmed_at).toBeTruthy(); expect((await subRow(b.id)).renewal_stop_confirmed_at).toBeTruthy();
      // lease taken away mid-run: the run stops before the next step
      const c = await member('job-lease-c@test.dev'), d = await member('job-lease-d@test.dev');
      const sc = await subRow(c.id), sd = await subRow(d.id); await requestStop(sc.id); await requestStop(sd.id);
      await db.query(`update job_leases set locked_until = now() - interval '1 second' where name = 'membership'`);
      const run2 = jobs.runMembershipJobs(db, 'test');
      await new Promise((r) => setTimeout(r, 120));
      await db.query(`update job_leases set holder = 'intruder', locked_until = now() + interval '1 minute' where name = 'membership'`);
      const r2: any = await run2;
      expect(r2.lease_lost).toBe(true); expect(r2.errors.join(' ')).toMatch(/lease lost/);
      const done = [(await subRow(c.id)).renewal_stop_confirmed_at, (await subRow(d.id)).renewal_stop_confirmed_at].filter(Boolean);
      expect(done.length).toBeLessThan(2);
    } finally { jobs.__setJobLeaseMsForTests(5 * 60_000); fake.delayMs = 0; await db.query(`update job_leases set holder = 'released', locked_until = now() - interval '1 second' where name = 'membership'`); }
    await jobs.runMembershipJobs(db, 'test'); // the rest completes on the next run
  });

  it('wrong-secret calls cannot use up the cron allowance: they are limited separately and the real cron call still runs', async () => {
    const secret = 'd'.repeat(20) + '-cron-secret-for-tests-02'; process.env.CRON_SECRET = secret;
    const call = (h: Record<string, string> = {}) => fetch(base + '/api/ops/jobs/membership', { method: 'POST', headers: h });
    try {
      const codes: number[] = [];
      for (let i = 0; i < 25; i++) codes.push((await call({ authorization: `Bearer wrong-${i}` })).status);
      expect(codes.every((c) => c === 401 || c === 429)).toBe(true); expect(codes.at(-1)).toBe(429); // refused, then limited
      expect(codes.indexOf(429)).toBeGreaterThan(0); expect(codes.slice(codes.indexOf(429)).every((c) => c === 429)).toBe(true);
      expect((await call({ authorization: `Bearer ${secret}` })).status).toBe(200);
    } finally { delete process.env.CRON_SECRET; }
  });

  it('a renewal after the paid period fully lapsed starts a new period without carrying old given-back time (never counted twice)', async () => {
    const m = await member('comp-reset@test.dev'); const s = await subRow(m.id);
    await db.query(`update membership_subscriptions set compensation_seconds = 3 * 86400 where id = $1`, [s.id]);
    await endedHoursAgo(m, 24 * 10); await subs.memberBillingView(db, m.id); // lapsed past the grace period
    const before = Date.now(); await renewNow(m);
    const row = await subRow(m.id);
    expect(Number(row.compensation_seconds)).toBe(0);
    const expected = addMonths(new Date(before), 1).getTime();
    expect(Math.abs(new Date(row.paid_through).getTime() - expected)).toBeLessThan(86400_000); // not 3 days later
  });

  it('revenue figures exclude refunded and charged-back payments, and pending renewal stops are counted apart from confirmed ones', async () => {
    const o0 = await subs.adminBillingOverview(db);
    const m = await member('revenue@test.dev');
    const o1 = await subs.adminBillingOverview(db);
    expect(o1.mrr_kobo - o0.mrr_kobo).toBe(ARC_KOBO); expect(o1.collected_30d_kobo - o0.collected_30d_kobo).toBe(ARC_KOBO);
    fake.failDisable = 1;
    fake.refunds.set(m.ref, [{ id: 91201, transaction: m.txId, amount: ARC_KOBO, currency: 'NGN', status: 'processed' }]);
    await webhook(refundEvt('refund.processed', m, ARC_KOBO, { rev: 1 })); await processed('refund.processed');
    const o2 = await subs.adminBillingOverview(db);
    expect(o2.mrr_kobo).toBe(o0.mrr_kobo); expect(o2.collected_30d_kobo).toBe(o0.collected_30d_kobo);
    expect(o2.gross_30d_kobo - o0.gross_30d_kobo).toBe(ARC_KOBO); expect(o2.refunded_30d_kobo - o0.refunded_30d_kobo).toBe(ARC_KOBO);
    expect(o2.renewal_stops_pending - o0.renewal_stops_pending).toBe(1); expect(o2.renewal_stops_confirmed).toBe(o0.renewal_stops_confirmed);
    fake.failDisable = 0; await subs.stopRenewalsAtProvider(db, (await subRow(m.id)).id).catch(() => {});
    await db.query(`update membership_subscriptions set renewal_stop_next_attempt_at = null where user_id = $1`, [m.id]);
    await subs.stopRenewalsAtProvider(db, (await subRow(m.id)).id);
    const o3 = await subs.adminBillingOverview(db);
    expect(o3.renewal_stops_pending).toBe(o0.renewal_stops_pending); expect(o3.renewal_stops_confirmed - o0.renewal_stops_confirmed).toBe(1);
  });
});
