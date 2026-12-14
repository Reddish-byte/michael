import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { computeV1 } from '../server/lib/paystackSignature';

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
  calls: [] as { method: string; url: string; body: any }[], down: false,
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
      req.on('end', () => {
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
        if ((m = url.match(/^\/subscription\?(.*)$/)) && req.method === 'GET') {
          const q = new URLSearchParams(m[1]);
          return send(200, { status: true, data: [...fake.subs.values()].filter((s) => (!q.get('customer') || s.customer === q.get('customer')) && (!q.get('plan') || s.plan === q.get('plan'))).map(subJson) });
        }
        if ((m = url.match(/^\/subscription\/(SUB_[a-z0-9]+)\/manage\/link$/))) return send(200, { status: true, data: { link: `https://paystack.test/manage/${m[1]}` } });
        if ((m = url.match(/^\/subscription\/(SUB_[a-z0-9]+)$/))) { const s = fake.subs.get(m[1]); return s ? send(200, { status: true, data: subJson(s) }) : send(404, { status: false }); }
        if (url === '/subscription/disable' || url === '/subscription/enable') {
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
