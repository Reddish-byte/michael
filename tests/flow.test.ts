import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

process.env.NODE_ENV = 'test';
process.env.ADMIN_EMAILS = 'admin@test.dev';
process.env.PAYMENT_MODE = 'mock';
process.env.PAYSTACK_SECRET_KEY = 'sk_test_secret';
process.env.PAYSTACK_WEBHOOK_SECRET = 'whsec' + '_test_secret_for_flow';
delete process.env.RESEND_API_KEY;
process.env.DEV_REVEAL = 'true';
process.env.UPLOAD_DIR = path.join(os.tmpdir(), 'creston-test-uploads-' + process.pid);
process.env.GEMINI_API_KEY = ''; // no AI provider in this suite: the rules-based assessment is used, and nothing leaves the machine

let base = ''; let server: any; let db: any;

function agent() {
  let cookie = '';
  return async (method: string, p: string, body?: any, extra: Record<string, string> = {}) => {
    const isForm = body instanceof FormData;
    const res = await fetch(base + p, { method, headers: { ...(body && !isForm ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...extra }, body: isForm ? body : body !== undefined ? JSON.stringify(body) : undefined });
    const sc = res.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    const text = await res.text(); let json: any = null; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, json, text, headers: res.headers };
  };
}
async function signIn(a: ReturnType<typeof agent>, email: string) {
  const r = await a('POST', '/api/auth/request', { email });
  expect(r.status).toBe(200); expect(r.json.dev.code).toMatch(/^\d{6}$/);
  const v = await a('POST', '/api/auth/verify', { email, code: r.json.dev.code });
  expect(v.status).toBe(200); return v.json.user;
}
const poll = async <T>(fn: () => Promise<T | null | undefined | false>, ms = 8000): Promise<T> => {
  const t = Date.now();
  while (Date.now() - t < ms) { const v = await fn(); if (v) return v as T; await new Promise((r) => setTimeout(r, 100)); }
  throw new Error('poll timeout');
};

const A = agent(), B = agent(), ADMIN = agent(), ANON = agent();
let enquiryId = '', projectId = '', quoteId = '', assetId = '', paymentRef = '';

beforeAll(async () => {
  const { openDb } = await import('../server/lib/db');
  const { seed } = await import('../server/seed');
  const { createApp } = await import('../server/app');
  db = await openDb({ memory: true });
  await seed(db);
  server = createApp(db).listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { server?.close(); await db?.close(); });

describe('authentication', () => {
  it('rejects wrong codes and locks out after repeated attempts', async () => {
    const x = agent();
    const r = await x('POST', '/api/auth/request', { email: 'lock@test.dev' });
    for (let i = 0; i < 5; i++) expect((await x('POST', '/api/auth/verify', { email: 'lock@test.dev', code: '000000' })).status).toBe(401);
    expect((await x('POST', '/api/auth/verify', { email: 'lock@test.dev', code: r.json.dev.code })).status).toBe(401); // even the right code is now refused
  });
  it('magic link works once only', async () => {
    const x = agent(); const r = await x('POST', '/api/auth/request', { email: 'link@test.dev' });
    const token = new URL(r.json.dev.link).searchParams.get('token');
    expect((await x('POST', '/api/auth/link', { token })).status).toBe(200);
    expect((await agent()('POST', '/api/auth/link', { token })).status).toBe(401);
  });
  it('signs in clients and derives admin from ADMIN_EMAILS only', async () => {
    expect((await signIn(A, 'a@test.dev')).role).toBe('client');
    expect((await signIn(B, 'b@test.dev')).role).toBe('client');
    expect((await signIn(ADMIN, 'admin@test.dev')).role).toBe('admin');
    expect((await A('GET', '/api/me')).json.user.email).toBe('a@test.dev');
  });
  it('blocks cross-origin writes and unauthenticated access', async () => {
    expect((await A('POST', '/api/enquiries', { category: 'ecommerce' }, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await ANON('GET', '/api/enquiries')).status).toBe(401);
    expect((await ANON('GET', '/api/admin/dashboard')).status).toBe(401);
  });
});

describe('client acquisition', () => {
  it('creates an enquiry, autosaves answers with history, validates input', async () => {
    const c = await A('POST', '/api/enquiries', { category: 'ecommerce' }); expect(c.status).toBe(201); enquiryId = c.json.id;
    expect((await A('POST', '/api/enquiries', { category: 'nonsense' })).status).toBe(400);
    const s = await A('PUT', `/api/enquiries/${enquiryId}/answers`, { title: 'Perfume store', custom_requirements: 'Needs Yoruba language switch', answers: {
      goals: { values: ['sell_online'], other: 'Gift cards' }, accounts: { values: ['yes'] }, payments: { values: ['yes'] }, payment_providers: { values: ['paystack'] },
      inventory: { unsure: true }, admin_dash: { values: ['yes'] }, budget: { values: ['3m_7m'] }, timeline: { values: ['2_3m'] }, int: { values: [] } } });
    expect(s.status).toBe(400); // "int" is not a question → rejected, nothing saved
    const ok = await A('PUT', `/api/enquiries/${enquiryId}/answers`, { title: 'Perfume store', custom_requirements: 'Needs Yoruba language switch', answers: {
      goals: { values: ['sell_online'], other: 'Gift cards' }, accounts: { values: ['yes'] }, payments: { values: ['yes'] }, payment_providers: { values: ['paystack'] },
      inventory: { unsure: true }, admin_dash: { values: ['yes'] }, budget: { values: ['3m_7m'] }, timeline: { values: ['2_3m'] } } });
    expect(ok.status).toBe(200);
    expect((await A('PUT', `/api/enquiries/${enquiryId}/answers`, { answers: { accounts: { values: ['no'] } } })).status).toBe(200); // edit previous answer
    await A('PUT', `/api/enquiries/${enquiryId}/answers`, { answers: { accounts: { values: ['yes'] } } });
    const hist = await db.query('select * from questionnaire_response_history where enquiry_id = $1', [enquiryId]);
    expect(hist.length).toBeGreaterThanOrEqual(2);
    expect((await A('PUT', `/api/enquiries/${enquiryId}/answers`, { answers: { inventory: { values: ['maybe'] } } })).status).toBe(400);
    expect((await A('PUT', `/api/enquiries/${enquiryId}/answers`, { answers: { shipping: { values: ['ship_flat'] }, pages: { values: ['home'] } } })).status).toBe(200);
  });
  it('accepts valid uploads, rejects disguised/executable ones, protects downloads', async () => {
    const png = Buffer.concat([Buffer.from('89504e47', 'hex'), crypto.randomBytes(64)]);
    const f = new FormData(); f.append('file', new Blob([png]), 'logo.png'); f.append('category', 'logo'); f.append('description', 'Primary logo');
    const up = await A('POST', `/api/enquiries/${enquiryId}/assets`, f); expect(up.status).toBe(201); assetId = up.json.id;
    expect(up.json.scan_status).toBe('unscanned'); // honest: no scanner configured
    const bad = new FormData(); bad.append('file', new Blob([Buffer.from('MZ\x90 fake')]), 'invoice.png');
    expect((await A('POST', `/api/enquiries/${enquiryId}/assets`, bad)).status).toBe(415);
    const exe = new FormData(); exe.append('file', new Blob([png]), 'run.exe');
    expect((await A('POST', `/api/enquiries/${enquiryId}/assets`, exe)).status).toBe(415);
    const dl = await A('GET', `/api/assets/${assetId}/download`);
    expect(dl.status).toBe(200); expect(dl.headers.get('content-disposition')).toContain('attachment');
    expect((await B('GET', `/api/assets/${assetId}/download`)).status).toBe(404);
    expect((await ANON('GET', `/api/assets/${assetId}/download`)).status).toBe(401);
    expect((await ADMIN('GET', `/api/assets/${assetId}/download`)).status).toBe(200);
  });
  it('submits and produces an assessment in the background', async () => {
    expect((await B('POST', `/api/enquiries/${enquiryId}/submit`)).status).toBe(404);
    expect((await A('POST', `/api/enquiries/${enquiryId}/submit`)).status).toBe(200);
    expect((await A('POST', `/api/enquiries/${enquiryId}/submit`)).status).toBe(409);
    expect((await A('PUT', `/api/enquiries/${enquiryId}/answers`, { answers: { goals: { values: ['sell_online'] } } })).status).toBe(409); // locked after submit
    const w = await poll(async () => { const r = await ADMIN('GET', `/api/admin/enquiries/${enquiryId}`); return r.json.assessment ? r.json : null; });
    expect(w.assessment.source).toBe('heuristic');
    const st = (k: string) => w.assessment.requirements.find((r: any) => r.key === k)?.status;
    expect(st('online_payments')).toBe('confirmed'); expect(st('payment_verification')).toBe('inferred'); expect(st('inventory')).toBe('missing');
    expect(w.assessment.complexity).toHaveLength(8);
    expect(w.assessment.technical_brief.functional_requirements.length).toBeGreaterThan(0);
    expect(w.clarifications.length).toBeGreaterThan(0); expect(w.clarifications.every((c: any) => c.status === 'draft')).toBe(true);
  });
});

describe('isolation & permissions', () => {
  it('clients cannot read each other or any admin endpoint', async () => {
    expect((await B('GET', `/api/enquiries/${enquiryId}`)).status).toBe(404);
    expect((await B('GET', `/api/enquiries/${enquiryId}/quotation`)).status).toBe(404);
    expect((await B('GET', '/api/enquiries')).json).toEqual([]);
    for (const p of ['/api/admin/dashboard', '/api/admin/catalogue', '/api/admin/analytics', `/api/admin/enquiries/${enquiryId}`, '/api/admin/outbox']) expect((await A('GET', p)).status).toBe(403);
    expect((await A('PUT', '/api/admin/catalogue/base.ecommerce', { label: 'x', kind: 'base', unit_price_kobo: 1, effort_days: 1, active: true })).status).toBe(403);
    expect((await A('GET', '/api/enquiries/not-a-uuid')).status).toBe(404);
  });
});

describe('admin review, clarification, quotation', () => {
  it('moves through valid statuses only and logs actions', async () => {
    expect((await ADMIN('POST', `/api/admin/enquiries/${enquiryId}/status`, { to: 'in_progress' })).status).toBe(409);
    expect((await ADMIN('POST', `/api/admin/enquiries/${enquiryId}/status`, { to: 'deposit_paid' })).status).toBe(400); // system-only
    expect((await ADMIN('POST', `/api/admin/enquiries/${enquiryId}/status`, { to: 'under_review' })).status).toBe(200);
    const w = (await ADMIN('GET', `/api/admin/enquiries/${enquiryId}`)).json;
    expect(w.audit.some((a: any) => a.action === 'status.change')).toBe(true);
  });
  it('clients only see clarification questions after admin approval and sending; answers trigger reassessment', async () => {
    const w = (await ADMIN('GET', `/api/admin/enquiries/${enquiryId}`)).json;
    expect((await A('GET', `/api/enquiries/${enquiryId}`)).json.clarifications).toEqual([]);
    const first = w.clarifications[0];
    expect((await ADMIN('PATCH', `/api/admin/clarifications/${first.id}`, { status: 'approved' })).status).toBe(200);
    expect((await ADMIN('PATCH', `/api/admin/clarifications/${w.clarifications[1].id}`, { status: 'dismissed' })).status).toBe(200);
    expect((await A('GET', `/api/enquiries/${enquiryId}`)).json.clarifications).toEqual([]); // approved ≠ sent
    expect((await ADMIN('POST', `/api/admin/enquiries/${enquiryId}/clarifications/send`)).json.sent).toBe(1);
    const mine = (await A('GET', `/api/enquiries/${enquiryId}`)).json;
    expect(mine.enquiry.status).toBe('awaiting_clarification'); expect(mine.clarifications).toHaveLength(1);
    expect((await B('POST', `/api/clarifications/${first.id}/answer`, { answer: 'hack' })).status).toBe(404);
    expect((await A('POST', `/api/clarifications/${first.id}/answer`, { answer: 'Yes, about 300 SKUs with stock counts.' })).json.allAnswered).toBe(true);
    const after = await poll(async () => { const r = (await ADMIN('GET', `/api/admin/enquiries/${enquiryId}`)).json; return r.assessment_history.length >= 2 ? r : null; });
    expect(after.enquiry.status).toBe('under_review');
    expect(after.assessment_history.length).toBeGreaterThanOrEqual(2); // history preserved
  });
  it('drafts a quotation from confirmed requirements, flags unpriced items, supports admin edits', async () => {
    const d = await ADMIN('POST', `/api/admin/enquiries/${enquiryId}/quotations`, {}); expect(d.status).toBe(201); quoteId = d.json.id;
    expect(d.json.unpriced.some((u: any) => u.key === 'online_payments')).toBe(false);
    const w = (await ADMIN('GET', `/api/admin/enquiries/${enquiryId}`)).json;
    expect(w.enquiry.status).toBe('quotation_in_preparation');
    const qt = w.quotations[0];
    expect(qt.status).toBe('draft'); expect(qt.deposit_kobo + qt.balance_kobo).toBe(qt.total_kobo); expect(qt.deposit_pct).toBe(70);
    expect(qt.lines.some((l: any) => l.origin === 'catalogue')).toBe(true);
    const lines = [...qt.lines.map((l: any) => ({ ...l, id: undefined })), { label: 'Custom: gift-card module', qty: 1, unit_price_kobo: 15_000_000, effort_days: 6, origin: 'custom' }];
    const up = await ADMIN('PUT', `/api/admin/quotations/${quoteId}`, { lines, discount_kobo: 5_000_00, timeline_weeks: 8 });
    expect(up.status).toBe(200); expect(up.json.total_kobo).toBe(up.json.subtotal_kobo - 500_000);
    expect((await ADMIN('POST', `/api/admin/quotations/${quoteId}/issue`)).status).toBe(409); // must approve first
    expect((await ADMIN('POST', `/api/admin/quotations/${quoteId}/approve`)).status).toBe(200);
    const blocked = await ADMIN('POST', `/api/admin/quotations/${quoteId}/issue`);
    expect(blocked.status).toBe(409); expect(blocked.json.code).toBe('unreviewed_agreement'); // unreviewed contract cannot be issued silently
    expect((await ADMIN('POST', `/api/admin/quotations/${quoteId}/issue`, { ack_unreviewed: true })).status).toBe(200);
    expect((await db.query(`select 1 from audit_logs where action = 'quotation.issue_unreviewed_agreement'`)).length).toBe(1);
    expect((await A('GET', `/api/enquiries/${enquiryId}`)).json.enquiry.status).toBe('quotation_issued');
  });
  it('issued quotations are immutable (API and database level)', async () => {
    expect((await ADMIN('PUT', `/api/admin/quotations/${quoteId}`, { title: 'sneaky' })).status).toBe(409);
    await expect(db.query('update quotations set total_kobo = 1 where id = $1', [quoteId])).rejects.toThrow(/immutable/i);
    await expect(db.query(`update quotation_line_items set unit_price_kobo = 1 where quotation_id = $1`, [quoteId])).rejects.toThrow(/immutable/i);
    await expect(db.query('delete from quotations where id = $1', [quoteId])).rejects.toThrow();
    await expect(db.query('update audit_logs set action = $1', ['x'])).rejects.toThrow(/immutable/i);
  });
});

describe('quotation acceptance & payment', () => {
  let hash = '';
  it('client sees only their issued quotation without internal effort data', async () => {
    const r = await A('GET', `/api/enquiries/${enquiryId}/quotation`);
    expect(r.status).toBe(200); const q = r.json.quotations[0];
    expect(q.effort_days).toBeUndefined(); expect(q.agreement.rendered.length).toBeGreaterThan(10);
    expect(JSON.stringify(q.agreement.rendered)).toContain('Perfume store'); // personalised
    expect(JSON.stringify(q.agreement.rendered)).not.toMatch(/\{\{/);
    hash = q.agreement.content_hash;
    expect((await B('GET', `/api/enquiries/${enquiryId}/quotation`)).status).toBe(404);
    expect((await A('GET', `/api/enquiries/${enquiryId}`)).json.enquiry.status).toBe('awaiting_acceptance');
  });
  it('requires explicit acceptance bound to the exact agreement hash', async () => {
    expect((await A('POST', `/api/quotations/${quoteId}/accept`, { typed_name: 'A Client', agree: false, content_hash: hash })).status).toBe(400);
    expect((await A('POST', `/api/quotations/${quoteId}/accept`, { typed_name: 'A Client', agree: true, content_hash: 'f'.repeat(64) })).status).toBe(409);
    expect((await B('POST', `/api/quotations/${quoteId}/accept`, { typed_name: 'B Client', agree: true, content_hash: hash })).status).toBe(404);
    expect((await A('POST', `/api/quotations/${quoteId}/pay`, { kind: 'deposit' })).status).toBe(409); // cannot pay before accepting
    expect((await A('POST', `/api/quotations/${quoteId}/accept`, { typed_name: 'A Client', agree: true, content_hash: hash })).status).toBe(200);
    expect((await A('POST', `/api/quotations/${quoteId}/accept`, { typed_name: 'A Client', agree: true, content_hash: hash })).status).toBe(409);
    const acc = await db.one('select * from acceptances where quotation_id = $1', [quoteId]);
    expect(acc.typed_name).toBe('A Client'); expect(acc.content_hash).toBe(hash); expect(acc.quotation_version).toBe(1); expect(acc.accepted_at).toBeTruthy();
    await expect(db.query('delete from acceptances')).rejects.toThrow(/immutable/i);
    expect((await A('GET', `/api/enquiries/${enquiryId}`)).json.enquiry.status).toBe('awaiting_payment');
  });
  it('does not commence before verified payment', async () => {
    expect((await ADMIN('POST', `/api/admin/enquiries/${enquiryId}/status`, { to: 'in_progress' })).status).toBe(409);
    expect((await A('GET', `/api/enquiries/${enquiryId}`)).json.project_id).toBeNull();
  });
  it('a browser redirect / verify call alone never marks a payment paid', async () => {
    const p = await A('POST', `/api/quotations/${quoteId}/pay`, { kind: 'deposit' }); expect(p.status).toBe(200); paymentRef = p.json.reference;
    const qt = await db.one('select deposit_kobo from quotations where id = $1', [quoteId]);
    const row = await db.one('select amount_kobo from payments where reference = $1', [paymentRef]);
    expect(row.amount_kobo).toBe(qt.deposit_kobo); // server-computed amount, not client supplied
    const v = await A('GET', `/api/payments/verify?reference=${paymentRef}`);
    expect(v.json.payment.status).toBe('pending'); expect((await A('GET', `/api/enquiries/${enquiryId}`)).json.enquiry.status).toBe('awaiting_payment');
    expect((await B('GET', `/api/payments/verify?reference=${paymentRef}`)).status).toBe(404);
  });
  // Webhooks use Paystack's current scheme: Paystack-Signature: t=<unix>,v1=<HMAC-SHA512(`${t}.${rawBody}`) keyed with the whsec_ secret>
  const hook = async (evt: any, secret = 'whsec' + '_test_secret_for_flow', tamper = false) => {
  const raw = Buffer.from(JSON.stringify(evt));
  const t = Math.floor(Date.now() / 1000);

  const sig = crypto
    .createHmac('sha512', secret)
    .update(Buffer.concat([Buffer.from(`${t}.`), raw]))
    .digest('hex');

  const keyId = 'whk_testkey001';

  return fetch(base + '/api/payments/webhook', {
    method: 'POST',
    headers: {
      'paystack-signature': `t=${t},v1=${keyId}:${tamper ? sig.replace(/.$/, sig.endsWith('0') ? '1' : '0') : sig}`,
      'content-type': 'application/json',
    },
    body: raw,
  });
};

  const waitPaid = async (ref: string) => poll(async () => ((await db.one('select status from payments where reference = $1', [ref])).status === 'paid') || null);
  it('webhook: rejects bad / missing / legacy-only signatures and stores nothing', async () => {
    const amount = (await db.one('select amount_kobo from payments where reference = $1', [paymentRef])).amount_kobo;
    const evt = { event: 'charge.success', data: { id: 1, reference: paymentRef, amount, currency: 'NGN' } };
    expect((await hook(evt, 'wrong-secret')).status).toBe(401);
    expect((await hook(evt, undefined, true)).status).toBe(401);
    expect((await fetch(base + '/api/payments/webhook', { method: 'POST', body: JSON.stringify(evt) })).status).toBe(401);
    const legacy = crypto.createHmac('sha512', 'sk_test_secret').update(Buffer.from(JSON.stringify(evt))).digest('hex'); // legacy is OFF by default → no silent fallback
    expect((await fetch(base + '/api/payments/webhook', { method: 'POST', headers: { 'x-paystack-signature': legacy }, body: JSON.stringify(evt) })).status).toBe(401);
    expect((await db.one('select count(*)::int as c from webhook_events')).c).toBe(0);
    expect((await db.one('select status from payments where reference = $1', [paymentRef])).status).toBe('pending');
  });
  it('webhook: a valid event settles once (idempotent) and unlocks the project', async () => {
    const amount = (await db.one('select amount_kobo from payments where reference = $1', [paymentRef])).amount_kobo;
    const evt = { event: 'charge.success', data: { id: 99, reference: paymentRef, amount, currency: 'NGN' } };
    expect((await hook(evt)).status).toBe(200);
    await waitPaid(paymentRef);
    expect(((await (await hook(evt)).json()) as any).duplicate).toBe(true);
    expect((await db.one(`select count(*)::int as c from payments where status = 'paid'`)).c).toBe(1);
    expect((await db.one(`select count(*)::int as c from webhook_events`)).c).toBe(1);
    expect((await db.one(`select count(*)::int as c from projects`)).c).toBe(1);
    const mine = (await A('GET', `/api/enquiries/${enquiryId}`)).json; expect(mine.enquiry.status).toBe('deposit_paid'); projectId = mine.project_id; expect(projectId).toBeTruthy();
    expect((await db.one('select receipt_no from payments where reference = $1', [paymentRef])).receipt_no).toMatch(/^RCPT-/);
  });
});

describe('project portal', () => {
  it('isolates the project and exposes welcome data', async () => {
    expect((await B('GET', `/api/projects/${projectId}`)).status).toBe(404);
    const p = (await A('GET', `/api/projects/${projectId}`)).json;
    expect(p.project.ref).toBeTruthy(); expect(p.milestones.length).toBe(4); expect(p.money.paid_kobo).toBe(p.quotations[0].deposit_kobo);
    expect(p.money.balance_kobo).toBe(p.quotations[0].balance_kobo); expect(p.project.estimated_effort_days).toBeUndefined();
    expect(p.agreements[0].acceptance.typed_name).toBe('A Client');
    expect((await A('GET', '/api/projects')).json).toHaveLength(1); expect((await B('GET', '/api/projects')).json).toHaveLength(0);
  });
  it('admin commences the project; milestones get dates; clients cannot control progress', async () => {
    expect((await A('PATCH', `/api/projects/milestones/${(await A('GET', `/api/projects/${projectId}`)).json.milestones[0].id}`, { status: 'completed' })).status).toBe(403);
    expect((await ADMIN('POST', `/api/admin/enquiries/${enquiryId}/status`, { to: 'in_progress' })).status).toBe(200);
    const m = (await A('GET', `/api/projects/${projectId}`)).json.milestones;
    expect(m.every((x: any) => x.due_date)).toBe(true);
    expect((await ADMIN('PATCH', `/api/projects/milestones/${m[0].id}`, { status: 'completed', progress_note: 'Design approved' })).status).toBe(200);
    expect((await A('GET', `/api/projects/${projectId}`)).json.milestones[0].status).toBe('completed');
  });
  it('supports two-way messaging with isolation and unread tracking', async () => {
    expect((await A('POST', `/api/projects/${projectId}/messages`, { body: 'Hello studio' })).status).toBe(201);
    expect((await B('POST', `/api/projects/${projectId}/messages`, { body: 'intruder' })).status).toBe(404);
    expect((await ADMIN('GET', '/api/projects')).json[0].unread).toBe(1);
    expect((await ADMIN('POST', `/api/projects/${projectId}/messages`, { body: 'Welcome aboard' })).status).toBe(201);
    expect((await ADMIN('GET', `/api/projects/${projectId}/messages`)).json).toHaveLength(2);
    expect((await ADMIN('GET', '/api/projects')).json[0].unread).toBe(0);
    expect((await A('GET', '/api/notifications')).json.items.some((n: any) => n.kind === 'message')).toBe(true);
  });
  it('detects scope change and creates a draft change quotation under admin control', async () => {
    const f = new FormData(); f.append('file', new Blob([Buffer.from('plain text brief')]), 'brief.txt'); f.append('kind', 'message');
    expect((await A('POST', `/api/projects/${projectId}/assets`, f)).status).toBe(201);
    expect((await A('POST', `/api/projects/${projectId}/revisions`, { description: 'Please add WhatsApp integration and 2 new pages for the brand story' })).status).toBe(201);
    const rv = (await A('GET', `/api/projects/${projectId}`)).json.revisions[0];
    expect(rv.classification).toBe('scope_change'); expect(rv.analysis.new_features.some((x: any) => /whatsapp/i.test(x.label))).toBe(true); // the customer sees what THEY asked for, by name…
    expect(rv.analysis.new_features.every((x: any) => Object.keys(x).join() === 'label')).toBe(true); // …and nothing internal (no catalogue key, price or effort)
    const adminView = (await ADMIN('GET', `/api/projects/${projectId}`)).json.revisions[0]; // administrators keep the full analysis they legitimately need
    expect(adminView.analysis.new_features.some((x: any) => x.key === 'int_whatsapp')).toBe(true); expect(typeof adminView.analysis.estimated_additional_kobo).toBe('number'); expect(adminView.analysis.method).toBe('keyword-rules');
    expect((await A('POST', `/api/projects/revisions/${rv.id}/change-quote`)).status).toBe(403);
    const cq = await ADMIN('POST', `/api/projects/revisions/${rv.id}/change-quote`); expect(cq.status).toBe(201);
    const w = (await ADMIN('GET', `/api/admin/enquiries/${enquiryId}`)).json;
    const chg = w.quotations.find((q: any) => q.kind === 'change'); expect(chg.status).toBe('draft'); expect(chg.deposit_pct).toBe(100);
    expect((await A('GET', `/api/enquiries/${enquiryId}/quotation`)).json.quotations.every((q: any) => q.kind === 'original')).toBe(true); // clients never see drafts
    expect((await ADMIN('POST', `/api/admin/quotations/${chg.id}/approve`)).status).toBe(200);
    expect((await ADMIN('POST', `/api/admin/quotations/${chg.id}/issue`, { ack_unreviewed: true })).status).toBe(200);
    const orig = await db.one('select status from quotations where id = $1', [quoteId]); expect(orig.status).toBe('accepted'); // original untouched
    const view = (await A('GET', `/api/enquiries/${enquiryId}/quotation`)).json.quotations.find((q: any) => q.kind === 'change');
    expect((await A('POST', `/api/quotations/${chg.id}/accept`, { typed_name: 'A Client', agree: true, content_hash: view.agreement.content_hash })).status).toBe(200);
    const pay = await A('POST', `/api/quotations/${chg.id}/pay`, { kind: 'change' }); expect(pay.status).toBe(200);
    expect((await A('POST', '/api/payments/mock-confirm', { reference: pay.json.reference })).json.status).toBe('paid');
  });
  it('collects the 30% balance only after the deposit', async () => {
    const pay = await A('POST', `/api/quotations/${quoteId}/pay`, { kind: 'balance' }); expect(pay.status).toBe(200);
    expect((await B('POST', '/api/payments/mock-confirm', { reference: pay.json.reference })).status).toBe(404);
    expect((await A('POST', '/api/payments/mock-confirm', { reference: pay.json.reference })).json.status).toBe('paid');
    expect((await A('POST', `/api/quotations/${quoteId}/pay`, { kind: 'balance' })).status).toBe(409);
    const p = (await A('GET', `/api/projects/${projectId}`)).json;
    expect(p.payments.filter((x: any) => x.status === 'paid')).toHaveLength(3);
    const paidOriginal = p.payments.filter((x: any) => x.status === 'paid' && x.kind !== 'change').reduce((a: number, x: any) => a + x.amount_kobo, 0);
    expect(paidOriginal).toBe(p.quotations.find((q: any) => q.kind === 'original').total_kobo);
    const rc = await A('GET', `/api/payments/${p.payments[0].id}/receipt`); expect(rc.status).toBe(200); expect((await B('GET', `/api/payments/${p.payments[0].id}/receipt`)).status).toBe(404);
  });
});

describe('business intelligence', () => {
  it('reports conversion, revenue and outstanding balances from real records', async () => {
    await ADMIN('PATCH', `/api/projects/${projectId}`, { actual_effort_days: 31 });
    const a = (await ADMIN('GET', '/api/admin/analytics')).json;
    expect(a.submitted).toBe(1); expect(a.converted).toBe(1); expect(a.conversion_rate).toBe(1); expect(a.acceptance_rate).toBe(1);
    expect(a.revenue_kobo).toBeGreaterThan(0); expect(a.outstanding_kobo).toBe(0);
    expect(a.categories[0].category).toBe('ecommerce'); expect(a.budgets[0].band).toBe('3m_7m'); expect(a.effort[0].actual_effort_days).toBe(31);
    expect(a.common_scope_changes.length).toBeGreaterThan(0);
    const d = (await ADMIN('GET', '/api/admin/dashboard')).json; expect(d.counts.active_projects).toBe(1);
  });
  it('records an audit trail that cannot be altered', async () => {
    const logs = (await ADMIN('GET', `/api/admin/audit?entity=quotation`)).json;
    expect(logs.some((l: any) => l.action === 'quotation.issue')).toBe(true); expect(logs.some((l: any) => l.action === 'quotation.accept')).toBe(true);
  });
  it('catalogue is admin-editable and pricing is read from it', async () => {
    expect((await ADMIN('PUT', '/api/admin/catalogue/feat.int_whatsapp', { label: 'WhatsApp integration', kind: 'integration', unit_price_kobo: 12_345_00, unit: 'each', effort_days: 2, active: true })).status).toBe(200);
    expect((await ADMIN('GET', '/api/admin/catalogue')).json.items.find((i: any) => i.code === 'feat.int_whatsapp').unit_price_kobo).toBe(1234500);
  });
});

// ═════════════════════════════ notifications across the whole lifecycle (queued in the outbox; no provider in this suite, so none is "delivered")
describe('email notifications across the lifecycle', () => {
  it('queues the right emails for each event — administrators are emailed even though ADMIN_EMAILS was configured, not just account holders', async () => {
    const out: any[] = await db.query(`select to_email, subject, kind, status, delivered from outbox where kind <> 'auth' order by id`);
    const has = (kind: string, re: RegExp, to?: string) => out.some((m) => m.kind === kind && re.test(m.subject) && (!to || m.to_email === to));
    expect(has('admin', /^\[Creston\] New enquiry CRS-/, 'admin@test.dev')).toBe(true);        // new client enquiry
    expect(has('admin', /^\[Creston\] Quotation accepted/, 'admin@test.dev')).toBe(true);      // quotation accepted
    expect(has('admin', /^\[Creston\] Deposit received/, 'admin@test.dev')).toBe(true);        // payment confirmed
    expect(has('client', /^Your quotation CRS-/)).toBe(true);                                  // quotation issued → client
    expect(has('client', /^Payment received/)).toBe(true);                                     // deposit receipt → client
    expect(has('client', /^Welcome to Creston$/)).toBe(true);                                  // account created
    expect(out.every((m) => m.delivered === false && m.status === 'queued')).toBe(true);       // queued is never reported as delivered
  });
});

// ═════════════════════════════ hosting diagnostics (used to set TRUST_PROXY_HOPS on a new host such as cPanel/Passenger)
describe('admin request-info diagnostic', () => {
  it('shows an administrator what the app sees about the request origin; clients and visitors are refused', async () => {
    const r = await ADMIN('GET', '/api/admin/hosting/request-info');
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ trust_proxy_hops: 1, forwarded_for: [] });
    expect(r.json.ip).toMatch(/127\.0\.0\.1|::1/); expect(r.json.ok).toBe(false); // a loopback address is NOT a real client address
    expect((await A('GET', '/api/admin/hosting/request-info')).status).toBe(403);
    expect((await ANON('GET', '/api/admin/hosting/request-info')).status).toBe(401);
  });
});
