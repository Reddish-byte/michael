import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

// Customers must never receive internal analysis. Strategy: plant recognisable "canary" values in every internal-only place, drive the real HTTP API as a
// customer, and prove no customer-reachable response contains a canary or an internal field name — while administrators still see everything.
process.env.NODE_ENV = 'test';
process.env.DEV_REVEAL = 'true';
process.env.ADMIN_EMAILS = 'admin@test.dev';
process.env.PAYMENT_MODE = 'mock';
process.env.GEMINI_API_KEY = '';
process.env.AUTH_RATE_LIMIT_MULTIPLIER = '100';
delete process.env.RESEND_API_KEY;

const CANARY = {
  quoteNotes: 'INTERNAL-QUOTE-NOTE-CANARY', analysisNote: 'INTERNAL-ANALYSIS-NOTE-CANARY', future: 'FUTURE-INTERNAL-CANARY',
  kobo: 777777700, days: 13.37, quoteEffort: 424242.5, projEst: 31337.7, projAct: 4242.4,
};
const FORBIDDEN_KEYS = ['estimated_additional_kobo', 'estimated_additional_effort_days', 'effort_days', 'estimated_effort_days', 'actual_effort_days', 'method', 'technical_brief', 'assessment_id',
  'rules_score', 'overall_complexity', 'created_by', 'approved_by', 'notes', 'price_kobo', 'secret_future_field'];
const keysDeep = (v: any, out = new Set<string>()): Set<string> => { if (Array.isArray(v)) v.forEach((x) => keysDeep(x, out)); else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { out.add(k); keysDeep(x, out); } return out; };

let base = ''; let server: http.Server; let db: any;
function agent() {
  let cookie = '';
  return async (method: string, p: string, body?: any) => {
    const res = await fetch(base + p, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
    const sc = res.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    const text = await res.text(); let json: any = null; try { json = JSON.parse(text); } catch { /* */ }
    return { status: res.status, json, text };
  };
}
async function signIn(a: ReturnType<typeof agent>, email: string) { const r = await a('POST', '/api/auth/request', { email }); expect((await a('POST', '/api/auth/verify', { email, code: r.json.dev.code })).status).toBe(200); }
const poll = async <T>(fn: () => Promise<T | null | undefined | false>, ms = 8000): Promise<T> => { const t = Date.now(); while (Date.now() - t < ms) { const v = await fn(); if (v) return v as T; await new Promise((r) => setTimeout(r, 100)); } throw new Error('poll timeout'); };

const A = agent(), B = agent(), ADMIN = agent();
let enq = '', qid = '', pid = '', revId = '', assessmentSummary = '', changeQuoteId = '';

beforeAll(async () => {
  const { openDb } = await import('../server/lib/db'); const { seed } = await import('../server/seed'); const { createApp } = await import('../server/app');
  db = await openDb({ memory: true }); await seed(db); server = createApp(db).listen(0) as unknown as http.Server; base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await signIn(A, 'cust-a@test.dev'); await signIn(B, 'cust-b@test.dev'); await signIn(ADMIN, 'admin@test.dev');
  // customer → submitted enquiry → admin reviews and quotes (planting an INTERNAL note and a CLIENT note) → customer accepts and pays the deposit → project exists
  enq = (await A('POST', '/api/enquiries', { category: 'business_website' })).json.id;
  await A('PUT', `/api/enquiries/${enq}/answers`, { title: 'Bakery site', answers: {}, custom_requirements: 'A five page website for my bakery with a contact form.' });
  expect((await A('POST', `/api/enquiries/${enq}/submit`)).status).toBe(200);
  const w = await poll(async () => { const r = await ADMIN('GET', `/api/admin/enquiries/${enq}`); return r.json.assessment ? r.json : null; }); assessmentSummary = w.assessment.summary;
  expect((await ADMIN('POST', `/api/admin/enquiries/${enq}/status`, { to: 'under_review' })).status).toBe(200);
  qid = (await ADMIN('POST', `/api/admin/enquiries/${enq}/quotations`, {})).json.id;
  expect((await ADMIN('PUT', `/api/admin/quotations/${qid}`, { notes: CANARY.quoteNotes, client_notes: 'Thank you — hosting for the first year is included.' })).status).toBe(200);
  expect((await ADMIN('POST', `/api/admin/quotations/${qid}/approve`)).status).toBe(200); expect((await ADMIN('POST', `/api/admin/quotations/${qid}/issue`, { ack_unreviewed: true })).status).toBe(200);
  const q = (await A('GET', `/api/enquiries/${enq}/quotation`)).json.quotations[0];
  expect((await A('POST', `/api/quotations/${qid}/accept`, { typed_name: 'Cust A', agree: true, content_hash: q.agreement.content_hash })).status).toBe(200);
  const pay = (await A('POST', `/api/quotations/${qid}/pay`, { kind: 'deposit' })).json; expect((await A('POST', '/api/payments/mock-confirm', { reference: pay.reference })).status).toBe(200);
  pid = (await A('GET', `/api/enquiries/${enq}`)).json.project_id; expect(pid).toBeTruthy();
  // a customer revision request, then plant internal canaries everywhere an internal-only value can live
  const rv = await A('POST', `/api/projects/${pid}/revisions`, { description: 'Please add WhatsApp integration and 2 new pages for the brand story' }); expect(rv.status).toBe(201); revId = rv.json.id;
  await db.query(`update revision_requests set analysis = analysis || $2::jsonb where id = $1`, [revId, JSON.stringify({ estimated_additional_kobo: CANARY.kobo, estimated_additional_effort_days: CANARY.days, notes: [CANARY.analysisNote], secret_future_field: CANARY.future })]);
  await db.query(`update quotations set effort_days = $2 where id = $1`, [qid, CANARY.quoteEffort]);
  await db.query(`update projects set estimated_effort_days = $2, actual_effort_days = $3 where id = $1`, [pid, CANARY.projEst, CANARY.projAct]);
});
afterAll(async () => { server?.close(); await db?.close(); });

const sweep = (extra: string[] = []) => [`/api/me`, `/api/enquiries`, `/api/enquiries/${enq}`, `/api/enquiries/${enq}/quotation`, `/api/projects`, `/api/projects/${pid}`, `/api/projects/${pid}/messages`, `/api/payments`, `/api/notifications`, ...extra];
const canaryStrings = () => [CANARY.quoteNotes, CANARY.analysisNote, CANARY.future, String(CANARY.kobo), String(CANARY.days), String(CANARY.quoteEffort), String(CANARY.projEst), String(CANARY.projAct),
  'keyword-rules', 'Detection method', 'Generated from revision request', assessmentSummary];

describe('Exposure 1 — revision analysis: customers get an explicit allow-list', () => {
  it('no customer-reachable endpoint returns any canary value or internal field name', async () => {
    for (const p of sweep()) {
      const r = await A('GET', p); expect(r.status, p).toBe(200);
      for (const c of canaryStrings()) expect(r.text, `${p} must not contain ${c}`).not.toContain(c);
      const keys = keysDeep(r.json); for (const k of FORBIDDEN_KEYS) expect(keys.has(k), `${p} must not expose a "${k}" field`).toBe(false);
    }
  });
  it('the project response gives the customer exactly the allow-listed revision view (and still shows what they asked for)', async () => {
    const rv = (await A('GET', `/api/projects/${pid}`)).json.revisions[0];
    expect(Object.keys(rv).sort()).toEqual(['analysis', 'change_quotation_id', 'change_token', 'classification', 'created_at', 'description', 'id', 'status']);
    expect(Object.keys(rv.analysis).sort()).toEqual(['extra_pages', 'modified', 'new_features', 'removed']); expect(rv.classification).toBe('scope_change'); expect(rv.description).toMatch(/WhatsApp/);
    expect(rv.analysis.new_features.some((f: any) => /whatsapp/i.test(f.label))).toBe(true); expect(rv.analysis.extra_pages).toBe(2); for (const f of rv.analysis.new_features) expect(Object.keys(f)).toEqual(['label']);
  });
  it('the response to creating a revision is allow-listed too (the creator is the customer)', async () => {
    const r = await A('POST', `/api/projects/${pid}/revisions`, { description: 'Could you also add a Spanish version of the menu page?' });
    expect(r.status).toBe(201); expect(Object.keys(r.json).sort()).toEqual(['analysis', 'change_token', 'classification', 'id']); expect(Object.keys(r.json.analysis).sort()).toEqual(['extra_pages', 'modified', 'new_features', 'removed']);
    for (const k of FORBIDDEN_KEYS) expect(keysDeep(r.json).has(k)).toBe(false);
  });
  it('administrators keep the full analysis they need (catalogue keys, estimates, notes, detection method, future fields)', async () => {
    const rv = (await ADMIN('GET', `/api/projects/${pid}`)).json.revisions.find((x: any) => x.id === revId);
    expect(rv.analysis).toMatchObject({ estimated_additional_kobo: CANARY.kobo, estimated_additional_effort_days: CANARY.days, method: 'keyword-rules', secret_future_field: CANARY.future }); expect(rv.analysis.notes).toContain(CANARY.analysisNote);
    expect(rv.analysis.new_features.some((f: any) => f.key === 'int_whatsapp' && typeof f.price_kobo === 'number')).toBe(true);
    const ep = (await ADMIN('GET', `/api/projects/${pid}`)).json.project; expect(ep.estimated_effort_days).toBe(CANARY.projEst); expect(ep.actual_effort_days).toBe(CANARY.projAct); // internal effort is still visible to admins
  });
});

describe('Exposure 2 — quotation notes: internal and customer-visible notes are separate', () => {
  it('a customer receives the customer-visible note, never the internal `notes`, and only allow-listed quotation fields', async () => {
    const r = await A('GET', `/api/enquiries/${enq}/quotation`); const q = r.json.quotations[0];
    expect(q.client_notes).toBe('Thank you — hosting for the first year is included.'); expect('notes' in q).toBe(false); expect(r.text).not.toContain(CANARY.quoteNotes);
    for (const k of ['effort_days', 'assessment_id', 'created_by', 'approved_by', 'approved_at']) expect(k in q, k).toBe(false);
    expect(q).toMatchObject({ id: qid, kind: 'original', status: 'accepted', currency: 'NGN' }); expect(q.title).toBeTruthy(); expect(q.description).toBeTruthy(); expect(q.scope.length).toBeGreaterThan(0); expect(typeof q.total_kobo).toBe('number'); expect(q.lines.length).toBeGreaterThan(0); // the legitimate content is intact
  });
  it('administrators still see both notes and the effort figure', async () => {
    const q = (await ADMIN('GET', `/api/admin/enquiries/${enq}`)).json.quotations.find((x: any) => x.id === qid);
    expect(q.notes).toBe(CANARY.quoteNotes); expect(q.client_notes).toMatch(/hosting/); expect(q.effort_days).toBe(CANARY.quoteEffort);
  });
  it('change quotations: the generated analysis text stays internal; the customer sees only what the administrator chose to tell them', async () => {
    const cq = await ADMIN('POST', `/api/projects/revisions/${revId}/change-quote`); expect(cq.status).toBe(201); changeQuoteId = cq.json.id;
    const draft = (await ADMIN('GET', `/api/admin/enquiries/${enq}`)).json.quotations.find((x: any) => x.id === changeQuoteId);
    expect(draft.notes).toMatch(/^Generated from revision request\. Detection method: keyword-rules/); expect(draft.client_notes).toBeNull(); // the generated text is stored as an INTERNAL note
    expect((await ADMIN('PUT', `/api/admin/quotations/${changeQuoteId}`, { client_notes: 'This covers the WhatsApp integration you asked for.' })).status).toBe(200);
    expect((await ADMIN('POST', `/api/admin/quotations/${changeQuoteId}/approve`)).status).toBe(200); expect((await ADMIN('POST', `/api/admin/quotations/${changeQuoteId}/issue`, { ack_unreviewed: true })).status).toBe(200);
    const r = await A('GET', `/api/enquiries/${enq}/quotation`); const q = r.json.quotations.find((x: any) => x.id === changeQuoteId);
    expect(q.kind).toBe('change'); expect(q.client_notes).toBe('This covers the WhatsApp integration you asked for.'); expect('notes' in q).toBe(false);
    for (const s of ['Detection method', 'keyword-rules', 'Generated from revision request']) expect(r.text, s).not.toContain(s);
    expect(q.description).toMatch(/WhatsApp/); // the customer's own request text remains visible as the description
  });
  it('a customer-visible note is frozen once the quotation is issued (API and database), like the rest of its content', async () => {
    expect((await ADMIN('PUT', `/api/admin/quotations/${changeQuoteId}`, { client_notes: 'sneaky edit' })).status).toBe(409);
    await expect(db.query(`update quotations set client_notes = 'sneaky edit' where id = $1`, [changeQuoteId])).rejects.toThrow(/immutable/i);
    const nv = await ADMIN('POST', `/api/admin/quotations/${changeQuoteId}/new-version`, {}); expect(nv.status).toBe(201); // a new draft version carries both notes forward, ready to edit
    const d = (await ADMIN('GET', `/api/admin/enquiries/${enq}`)).json.quotations.find((x: any) => x.id === nv.json.id); expect(d.client_notes).toMatch(/WhatsApp/); expect(d.notes).toMatch(/Generated from revision request/);
  });
});

describe('isolation between customers and from administrator tools', () => {
  it('another customer cannot read or act on this customer\'s project, revisions or quotation', async () => {
    for (const p of [`/api/projects/${pid}`, `/api/projects/${pid}/messages`, `/api/enquiries/${enq}`, `/api/enquiries/${enq}/quotation`]) expect((await B('GET', p)).status, p).toBe(404);
    expect((await B('POST', `/api/projects/${pid}/revisions`, { description: 'Add a blog and a shop please' })).status).toBe(404);
    const mine = await B('GET', '/api/projects'); expect(mine.json).toEqual([]); for (const c of canaryStrings()) expect(mine.text).not.toContain(c);
  });
  it('customers cannot reach administrator, revision-management or AI routes', async () => {
    for (const [m, p] of [['GET', '/api/admin/ai/status'], ['GET', '/api/admin/ai/usage'], ['GET', `/api/admin/enquiries/${enq}`], ['POST', `/api/projects/revisions/${revId}/change-quote`], ['PATCH', `/api/projects/revisions/${revId}`]] as const)
      expect([401, 403], `${m} ${p}`).toContain((await A(m, p, m === 'GET' ? undefined : {})).status);
  });
  it('the assessment itself never reaches a customer response', async () => {
    for (const p of sweep()) { const t = (await A('GET', p)).text; expect(t, p).not.toContain(assessmentSummary); expect(t, p).not.toMatch(/Generated by rules|explainable rules|opportunities|suggested_questions/); }
  });
});
