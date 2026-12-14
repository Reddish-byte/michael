import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { addMonths, MEMBERSHIP, refilledBalance, tierById } from '../shared/membership';

// Membership tiers, change tokens and the waitlist, driven through the real HTTP API on an in-memory database.
// No payment is involved: tiers are set by an administrator, and Arc/Crest are waitlist-only.
process.env.NODE_ENV = 'test';
process.env.DEV_REVEAL = 'true';
process.env.ADMIN_EMAILS = 'admin@test.dev';
process.env.PAYMENT_MODE = 'mock';
process.env.GEMINI_API_KEY = '';
process.env.AUTH_RATE_LIMIT_MULTIPLIER = '100';
delete process.env.RESEND_API_KEY;

let base = ''; let server: http.Server; let db: any; let rates: typeof import('../server/lib/rates');
function agent() {
  let cookie = '';
  return async (method: string, p: string, body?: any) => {
    const res = await fetch(base + p, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
    const sc = res.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    const text = await res.text(); let json: any = null; try { json = JSON.parse(text); } catch { /* */ }
    return { status: res.status, json, text, headers: res.headers };
  };
}
async function signIn(a: ReturnType<typeof agent>, email: string) { const r = await a('POST', '/api/auth/request', { email }); const v = await a('POST', '/api/auth/verify', { email, code: r.json.dev.code }); expect(v.status).toBe(200); return v.json.user; }
const poll = async <T>(fn: () => Promise<T | null | undefined | false>, ms = 8000): Promise<T> => { const t = Date.now(); while (Date.now() - t < ms) { const v = await fn(); if (v) return v as T; await new Promise((r) => setTimeout(r, 100)); } throw new Error('poll timeout'); };

const A = agent(), B = agent(), ADMIN = agent(), ANON = agent();
let pid = '', userA = '', userB = '';
const revisionCount = async () => (await db.one('select count(*)::int as n from revision_requests where project_id = $1', [pid])).n as number;
const ledger = async (u: string) => db.query('select delta, balance_after, reason, revision_id from change_token_ledger where user_id = $1 order by id', [u]);
const balanceOf = async (u: string) => (await db.one('select token_balance from memberships where user_id = $1', [u]))?.token_balance as number;
const askChange = (body: Record<string, unknown>) => A('POST', `/api/projects/${pid}/revisions`, { description: 'Please change the hero photo on the home page to the new one.', ...body });

beforeAll(async () => {
  const { openDb } = await import('../server/lib/db'); const { seed } = await import('../server/seed'); const { createApp } = await import('../server/app');
  rates = await import('../server/lib/rates');
  db = await openDb({ memory: true }); await seed(db); server = createApp(db).listen(0) as unknown as http.Server; base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  userA = (await signIn(A, 'member-a@test.dev')).id; userB = (await signIn(B, 'member-b@test.dev')).id; await signIn(ADMIN, 'admin@test.dev');
  // The normal order flow up to a live project: enquiry → quote → acceptance → deposit (mock) → project.
  const enq = (await A('POST', '/api/enquiries', { category: 'business_website' })).json.id;
  await A('PUT', `/api/enquiries/${enq}/answers`, { title: 'Salon site', answers: {}, custom_requirements: 'A four page website for my salon with a booking form.' });
  expect((await A('POST', `/api/enquiries/${enq}/submit`)).status).toBe(200);
  await poll(async () => (await ADMIN('GET', `/api/admin/enquiries/${enq}`)).json.assessment);
  expect((await ADMIN('POST', `/api/admin/enquiries/${enq}/status`, { to: 'under_review' })).status).toBe(200);
  const qid = (await ADMIN('POST', `/api/admin/enquiries/${enq}/quotations`, {})).json.id;
  expect((await ADMIN('POST', `/api/admin/quotations/${qid}/approve`)).status).toBe(200); expect((await ADMIN('POST', `/api/admin/quotations/${qid}/issue`, { ack_unreviewed: true })).status).toBe(200);
  const q = (await A('GET', `/api/enquiries/${enq}/quotation`)).json.quotations[0];
  expect((await A('POST', `/api/quotations/${qid}/accept`, { typed_name: 'Member A', agree: true, content_hash: q.agreement.content_hash })).status).toBe(200);
  const pay = (await A('POST', `/api/quotations/${qid}/pay`, { kind: 'deposit' })).json; expect((await A('POST', '/api/payments/mock-confirm', { reference: pay.reference })).status).toBe(200);
  pid = (await A('GET', `/api/enquiries/${enq}`)).json.project_id; expect(pid).toBeTruthy();
});
afterAll(async () => { rates?.__setRatesFetcherForTests(null); server?.close(); await db?.close(); });

describe('membership rules (shared config)', () => {
  it('refills add the monthly tokens but never exceed the rollover cap', () => {
    const arc = tierById('arc')!;
    expect(refilledBalance(0, arc)).toBe(2); expect(refilledBalance(3, arc)).toBe(4); expect(refilledBalance(4, arc)).toBe(4);
    expect(refilledBalance(6, arc)).toBe(6); // a balance already above the cap (admin grant) is kept, not cut
    expect(refilledBalance(5, tierById('dot')!)).toBe(5);
  });
  it('months roll over on the same day, clamped to the end of short months', () => {
    expect(addMonths(new Date('2026-01-31T10:00:00Z'), 1).toISOString()).toBe('2026-02-28T10:00:00.000Z');
    expect(addMonths(new Date('2026-12-15T00:00:00Z'), 1).toISOString()).toBe('2027-01-15T00:00:00.000Z');
  });
  it('every tier the site shows has its numbers in one config', () => {
    expect(MEMBERSHIP.tiers.map((t) => t.id)).toEqual(['dot', 'arc', 'crest']);
    expect(MEMBERSHIP.billing).toBe('waitlist');
  });
});

describe('change tokens', () => {
  it('a new client is on Dot with no tokens', async () => {
    const r = await A('GET', '/api/membership');
    expect(r.status).toBe(200); expect(r.json).toMatchObject({ tier: 'dot', token_balance: 0, tokens_per_month: 0, next_refill_at: null, ledger: [] });
    expect((await ANON('GET', '/api/membership')).status).toBe(401);
    expect((await ADMIN('GET', '/api/membership')).status).toBe(403);
  });

  it('without tokens, asking to use one is refused and NOTHING is saved; the normal request still works', async () => {
    const before = await revisionCount();
    const r = await askChange({ use_token: true });
    expect(r.status).toBe(409); expect(r.json.error).toMatch(/no change tokens/i);
    expect(await revisionCount()).toBe(before); // the request and the deduction are one transaction
    const ok = await askChange({});
    expect(ok.status).toBe(201); expect(ok.json.change_token).toBeNull(); expect(ok.json.token_balance).toBeUndefined();
  });

  it('only an administrator can change a tier, and joining Arc credits the first month', async () => {
    expect((await A('PUT', `/api/admin/memberships/${userA}/tier`, { tier: 'arc' })).status).toBe(403);
    expect((await ADMIN('PUT', `/api/admin/memberships/${userA}/tier`, { tier: 'gold' })).status).toBe(400);
    expect((await ADMIN('PUT', `/api/admin/memberships/${userA}/tier`, { tier: 'arc' })).status).toBe(200);
    const m = (await A('GET', '/api/membership')).json;
    expect(m).toMatchObject({ tier: 'arc', token_balance: 2, tokens_per_month: 2, rollover_cap: 4 }); expect(m.next_refill_at).toBeTruthy();
    expect(await ledger(userA)).toEqual([{ delta: 2, balance_after: 2, reason: 'monthly_refill', revision_id: null }]);
  });

  it('a token is only spent when the client explicitly chooses to use one', async () => {
    expect((await askChange({})).json.change_token).toBeNull();
    expect(await balanceOf(userA)).toBe(2);
    const r = await askChange({ use_token: true });
    expect(r.status).toBe(201); expect(r.json).toMatchObject({ change_token: 'spent', token_balance: 1 });
    const l = await ledger(userA); expect(l.at(-1)).toEqual({ delta: -1, balance_after: 1, reason: 'spend', revision_id: r.json.id });
    const rv = (await A('GET', `/api/projects/${pid}`)).json.revisions.find((x: any) => x.id === r.json.id); expect(rv.change_token).toBe('spent');
  });

  it('concurrent spends can never take the balance below zero (exactly one of five wins with one token left)', async () => {
    expect(await balanceOf(userA)).toBe(1);
    const before = await revisionCount();
    const results = await Promise.all(Array.from({ length: 5 }, () => askChange({ use_token: true })));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(4);
    expect(await balanceOf(userA)).toBe(0);
    expect(await revisionCount()).toBe(before + 1); // the four refused requests left no orphan revision behind
    const spends = (await ledger(userA)).filter((x: any) => x.reason === 'spend'); expect(spends).toHaveLength(2);
  });

  it('a declined or quoted token request gives the token back, exactly once', async () => {
    await ADMIN('POST', `/api/admin/memberships/${userA}/tokens`, { delta: 2, note: 'Goodwill for testing' });
    const a = (await askChange({ use_token: true })).json; const b = (await askChange({ use_token: true, description: 'Please add WhatsApp integration and an online shop with 3 new pages.' })).json;
    expect(await balanceOf(userA)).toBe(0);
    expect((await ADMIN('PATCH', `/api/projects/revisions/${a.id}`, { status: 'declined' })).status).toBe(200);
    expect(await balanceOf(userA)).toBe(1);
    expect((await ADMIN('PATCH', `/api/projects/revisions/${a.id}`, { status: 'declined' })).status).toBe(200); // repeated: no second refund
    expect(await balanceOf(userA)).toBe(1);
    expect((await ADMIN('POST', `/api/projects/revisions/${b.id}/change-quote`)).status).toBe(201); // new work → quoted, token returned
    expect(await balanceOf(userA)).toBe(2);
    const refunds = (await ledger(userA)).filter((x: any) => x.reason === 'refund'); expect(refunds.map((x: any) => x.revision_id).sort()).toEqual([a.id, b.id].sort());
    const rvA = (await A('GET', `/api/projects/${pid}`)).json.revisions.find((x: any) => x.id === a.id); expect(rvA.change_token).toBe('refunded');
    // A normal (non-token) declined request never creates a ledger entry.
    const plain = (await askChange({})).json; await ADMIN('PATCH', `/api/projects/revisions/${plain.id}`, { status: 'declined' });
    expect((await ledger(userA)).filter((x: any) => x.revision_id === plain.id)).toHaveLength(0);
  });

  it('administrators can grant and remove tokens with a reason, but never below zero', async () => {
    const bal = await balanceOf(userA);
    expect((await ADMIN('POST', `/api/admin/memberships/${userA}/tokens`, { delta: -(bal + 1), note: 'too many' })).status).toBe(409);
    expect((await ADMIN('POST', `/api/admin/memberships/${userA}/tokens`, { delta: 0, note: 'nothing' })).status).toBe(400);
    expect((await ADMIN('POST', `/api/admin/memberships/${userA}/tokens`, { delta: 1, note: '' })).status).toBe(400);
    const r = await ADMIN('POST', `/api/admin/memberships/${userA}/tokens`, { delta: -1, note: 'Correction' }); expect(r.status).toBe(200); expect(r.json.token_balance).toBe(bal - 1);
    expect((await B('POST', `/api/admin/memberships/${userA}/tokens`, { delta: 5, note: 'self-serve' })).status).toBe(403);
    // Admin sees who changed what; the member's own view has no actor or notes.
    const adminView = (await ADMIN('GET', `/api/admin/memberships/${userA}`)).json; expect(adminView.ledger[0]).toMatchObject({ reason: 'admin_revoke', note: 'Correction', actor_email: 'admin@test.dev' });
    const own = (await A('GET', '/api/membership')).json; for (const l of own.ledger) expect(Object.keys(l).sort()).toEqual(['balance_after', 'created_at', 'delta', 'reason', 'revision_id']);
    // Memberships are for client accounts only; unknown ids are 404.
    const adminId = (await db.one(`select id from users where email = 'admin@test.dev'`)).id;
    expect((await ADMIN('GET', `/api/admin/memberships/${adminId}`)).status).toBe(404);
    expect((await ADMIN('GET', '/api/admin/memberships/00000000-0000-0000-0000-000000000000')).status).toBe(404);
  });

  it('monthly refills catch up once per whole month, capped, and are never applied twice', async () => {
    await db.query(`update memberships set token_balance = 1, tokens_refreshed_at = now() - interval '2 months 3 days' where user_id = $1`, [userA]);
    const before = (await ledger(userA)).length;
    const [x, y] = await Promise.all([A('GET', '/api/membership'), A('GET', '/api/membership')]);
    expect(x.json.token_balance).toBe(4); expect(y.json.token_balance).toBe(4); // 1 → 3 → 4 (cap), applied once
    const added = (await ledger(userA)).slice(before); expect(added).toEqual([{ delta: 2, balance_after: 3, reason: 'monthly_refill', revision_id: null }, { delta: 1, balance_after: 4, reason: 'monthly_refill', revision_id: null }]);
    expect(new Date(x.json.next_refill_at).getTime()).toBeGreaterThan(Date.now());
  });

  it('the database itself refuses a negative balance and any edit or deletion of ledger rows', async () => {
    await expect(db.query('update memberships set token_balance = -1 where user_id = $1', [userA])).rejects.toThrow();
    await expect(db.query('update change_token_ledger set delta = 99 where user_id = $1', [userA])).rejects.toThrow(/immutable/);
    await expect(db.query('delete from change_token_ledger where user_id = $1', [userA])).rejects.toThrow(/immutable/);
  });

  it('another client cannot spend tokens on this project', async () => {
    expect((await B('POST', `/api/projects/${pid}/revisions`, { description: 'Change the colours of the home page please', use_token: true })).status).toBe(404);
    expect(await balanceOf(userB) ?? 0).toBe(0);
  });
});

describe('membership waitlist (no payment)', () => {
  it('records interest once per email and tier, without revealing whether it was already listed', async () => {
    expect((await ANON('POST', '/api/membership/waitlist', { tier: 'arc', email: 'Visitor@Example.com', name: 'Ada' })).status).toBe(201);
    expect((await ANON('POST', '/api/membership/waitlist', { tier: 'arc', email: 'visitor@example.com' })).status).toBe(201);
    expect((await ANON('POST', '/api/membership/waitlist', { tier: 'crest', email: 'visitor@example.com' })).status).toBe(201);
    expect((await ANON('POST', '/api/membership/waitlist', { tier: 'dot', email: 'visitor@example.com' })).status).toBe(400);
    expect((await ANON('POST', '/api/membership/waitlist', { tier: 'arc' })).status).toBe(400);
    expect((await ANON('POST', '/api/membership/waitlist', { tier: 'arc', email: 'not-an-email' })).status).toBe(400);
    // Signed in: the account's own email is used.
    expect((await B('POST', '/api/membership/waitlist', { tier: 'crest', email: 'someone-else@example.com' })).status).toBe(201);
    const list = (await ADMIN('GET', '/api/admin/memberships/waitlist')).json;
    expect(list.filter((w: any) => w.email === 'visitor@example.com').map((w: any) => w.tier).sort()).toEqual(['arc', 'crest']);
    expect(list.some((w: any) => w.email === 'member-b@test.dev' && w.user_id === userB)).toBe(true);
    expect(list.some((w: any) => w.email === 'someone-else@example.com')).toBe(false);
    expect((await A('GET', '/api/admin/memberships/waitlist')).status).toBe(403);
    expect((await ANON('GET', '/api/admin/memberships/waitlist')).status).toBe(401);
  });
});

describe('display exchange rates (server-side, cached)', () => {
  const ok = (body: unknown) => async () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  it('serves the supported currencies from one cached fetch, and never contacts the source from the browser', async () => {
    let calls = 0;
    rates.__setRatesFetcherForTests((async () => { calls++; return ok({ result: 'success', base_code: 'USD', time_last_update_unix: 1765670400, rates: { USD: 1, NGN: 1530.5, GBP: 0.79, EUR: 0.92, XYZ: 3, KES: -1 } })(); }) as any);
    const r1 = await ANON('GET', '/api/rates'); const r2 = await ANON('GET', '/api/rates');
    expect(r1.status).toBe(200); expect(r1.json.rates).toEqual({ USD: 1, NGN: 1530.5, GBP: 0.79, EUR: 0.92 }); expect(r1.json.stale).toBe(false);
    expect(r2.json.rates.NGN).toBe(1530.5); expect(calls).toBe(1);
    expect(r1.headers.get('cache-control')).toMatch(/max-age=3600/);
  });
  it('answers 503 (the site then shows USD) when the source fails or returns something unexpected', async () => {
    rates.__setRatesFetcherForTests((async () => { throw new Error('network down'); }) as any);
    expect((await ANON('GET', '/api/rates')).status).toBe(503);
    rates.__setRatesFetcherForTests(ok({ result: 'error', 'error-type': 'quota' }) as any);
    const r = await ANON('GET', '/api/rates'); expect(r.status).toBe(503); expect(r.text).not.toMatch(/quota|network/);
  });
});
