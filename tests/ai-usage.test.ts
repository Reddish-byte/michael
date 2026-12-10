import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { AddressInfo } from 'node:net';

// AI usage ledger, spending controls and kill switches. Database: PGlite, or PostgreSQL when DATABASE_URL is set (the concurrency tests matter most there).
// The AI provider is a stub of fetch. NOTHING here contacts the real Gemini API.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.env.NODE_ENV = 'test';
process.env.DEV_REVEAL = 'true';
process.env.ADMIN_EMAILS = 'admin@test.dev';
process.env.PAYMENT_MODE = 'mock';
process.env.AUTH_RATE_LIMIT_MULTIPLIER = '100';
delete process.env.RESEND_API_KEY;
const KEY = 'AIzaSy-test-' + 'Y'.repeat(24);

let db: any; let cfg: any; let usage: typeof import('../server/lib/aiUsage'); let assess: typeof import('../server/lib/assess'); let ai: typeof import('../server/lib/ai');
let n = 0;
const mkUser = async (email = `u${++n}@test.dev`) => (await db.one(`insert into users (email) values ($1) returning id`, [email])).id as string;
const mkEnquiry = async (userId: string) => (await db.one(`insert into enquiries (ref, user_id, category, status, custom_requirements) values ($1,$2,'business_website','submitted','A simple five page business website for a local bakery.') returning id`, ['CRS-T' + (++n) + crypto.randomBytes(2).toString('hex'), userId])).id as string;
const rows = (where = 'true', params: any[] = []) => db.query(`select * from ai_usage where ${where} order by created_at, attempt`, params);

const goodAssessment = (over: any = {}) => ({
  summary: 'AI summary of a bakery website.', technical_brief: { overview: 'AI overview', functional_requirements: ['Home page'], deliverables: ['Website'] },
  risks: [{ kind: 'scope', severity: 'medium', title: 'AI-RISK-TITLE-UNIQUE', detail: 'd', recommendation: 'r' }],
  clarification_questions: [{ question: 'AI-QUESTION-UNIQUE: who updates the menu?', reason: 'affects the CMS decision' }],
  opportunities: [{ title: 'Online ordering', rationale: 'later' }],
  complexity: ['frontend', 'backend', 'database', 'authentication', 'integrations', 'automation', 'security', 'infrastructure'].map((dimension) => ({ dimension, score: 5, reasoning: 'ai says high' })),
  architecture: { frontend: 'React', backend: 'Node', database: 'PostgreSQL', hosting: 'Managed', notes: 'n' }, ...over,
});
// Responses in Gemini's generateContent format (usageMetadata: prompt / candidates / thoughts tokens; finishReason; responseId).
const okResp = (a: any = goodAssessment(), usageOver: any = {}) => new Response(JSON.stringify({ candidates: [{ index: 0, finishReason: 'STOP', content: { role: 'model', parts: [{ text: JSON.stringify(a) }] } }],
  usageMetadata: { promptTokenCount: 1200, candidatesTokenCount: 800, totalTokenCount: 2000, ...usageOver }, modelVersion: 'gemini-served-model', responseId: 'resp_abc' }), { status: 200 });
const errResp = (status: number, gstatus: string, headers: Record<string, string> = {}) => new Response(JSON.stringify({ error: { code: status, message: 'x', status: gstatus } }), { status, headers });
const scripted = (items: any[]) => { const calls: any[] = []; const f = (async (u: any, init: any) => { calls.push({ u, init }); const it = items[Math.min(calls.length - 1, items.length - 1)]; if (typeof it === 'function') return it(init); return it.clone(); }) as unknown as typeof fetch; return { f, calls }; };
const noSleep = async () => {};
const stalled = (init: any) => new Promise<Response>((_r, rej) => init.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted due to timeout'), { name: 'TimeoutError' }))));

beforeAll(async () => {
  cfg = (await import('../server/config')).config; cfg.geminiKey = KEY;
  usage = await import('../server/lib/aiUsage'); assess = await import('../server/lib/assess'); ai = await import('../server/lib/ai');
  const { openDb } = await import('../server/lib/db'); const { seed } = await import('../server/seed'); db = await openDb({ memory: true }); await seed(db);
});
beforeEach(async () => { await db.query('delete from ai_usage'); for (const k of ['AI_ENABLED', 'AI_DAILY_TOKEN_BUDGET', 'AI_USER_DAILY_ASSESSMENTS', 'AI_TIMEOUT_MS', 'AI_MODEL']) delete process.env[k]; cfg.geminiKey = KEY; });
afterAll(async () => { cfg.geminiKey = ''; await db?.close(); });

// ═════════════════════════════════════════ ledger
describe('the ledger holds accounting data and nothing sensitive', () => {
  it('its columns carry no prompt, response, key or document content', async () => {
    const cols = (await db.query(`select column_name from information_schema.columns where table_name = 'ai_usage'`)).map((c: any) => c.column_name);
    expect(cols).toEqual(expect.arrayContaining(['id', 'feature', 'trigger', 'user_id', 'enquiry_id', 'assessment_id', 'provider', 'model', 'provider_model', 'prompt_version', 'status', 'error_class', 'input_tokens', 'output_tokens', 'cached', 'duration_ms', 'created_at']));
    expect(cols.filter((c: string) => /prompt$|response|body|content|key|secret|token$|text|message/i.test(c) && !/_tokens$|prompt_version/.test(c))).toEqual([]);
  });
  it('migration 004: the provider column defaults to gemini, and the migration is recorded', async () => {
    const d = await db.one(`select column_default from information_schema.columns where table_name = 'ai_usage' and column_name = 'provider'`); expect(String(d.column_default)).toContain('gemini');
    expect((await db.query(`select name from schema_migrations where name = '004_ai_provider_gemini.sql'`)).length).toBe(1);
  });
});

describe('successful assessments are recorded and merged', () => {
  it('records one attempt with tokens, model, prompt version, request id and timing — linked to the user, enquiry and resulting assessment', async () => {
    const u = await mkUser(); const e = await mkEnquiry(u); const { f, calls } = scripted([okResp()]);
    const r = await assess.runAssessment(db, e, null, { fetchImpl: f, trigger: 'submit', sleep: noSleep });
    expect(r.source).toBe('ai'); expect(r.ai).toEqual({ status: 'used' }); expect(calls).toHaveLength(1);
    const [row] = await rows(); expect(rows.length).toBeDefined();
    expect(row).toMatchObject({ feature: 'assessment', trigger: 'submit', user_id: u, enquiry_id: e, assessment_id: r.id, provider: 'gemini', model: cfg.aiModel, provider_model: 'gemini-served-model',
      prompt_version: ai.PROMPT_VERSION, attempt: 1, status: 'ok', error_class: null, http_status: 200, input_tokens: 1200, output_tokens: 800, counted_tokens: 2000, cached: false, fallback_used: false, request_id: 'resp_abc' });
    expect(row.duration_ms).toBeGreaterThanOrEqual(0); expect(row.finished_at).not.toBeNull(); expect(row.reserved_tokens).toBeGreaterThan(2000); // the worst-case reservation was replaced by the real count
  });
  it('merges a valid AI result into the stored assessment: AI summary/brief/risks/questions kept, complexity within ±1 of the rules, version history preserved', async () => {
    const u = await mkUser(); const e = await mkEnquiry(u);
    const first = await assess.runAssessment(db, e, null, { fetchImpl: scripted([okResp()]).f, trigger: 'submit', sleep: noSleep });
    const a = await assess.latestAssessment(db, e); expect(a.source).toBe('ai'); expect(a.model).toBe(cfg.aiModel); expect(a.summary).toBe('AI summary of a bakery website.'); expect(a.technical_brief.overview).toBe('AI overview');
    expect(a.risks.some((x: any) => x.title === 'AI-RISK-TITLE-UNIQUE')).toBe(true);
    expect((await db.query(`select question from clarification_requests where enquiry_id = $1 and status = 'draft'`, [e])).some((x: any) => x.question.startsWith('AI-QUESTION-UNIQUE'))).toBe(true); // a DRAFT: an administrator must approve it
    for (const c of a.complexity) { expect(c.score).toBeGreaterThanOrEqual(1); expect(c.score).toBeLessThanOrEqual(5); expect(Math.abs(c.score - c.rules_score)).toBeLessThanOrEqual(1); } // the model cannot move a score by more than 1
    await assess.runAssessment(db, e, null, { forceHeuristic: true });
    expect((await db.query('select version, source from ai_assessments where enquiry_id = $1 order by version', [e])).map((v: any) => v.source)).toEqual(['ai', 'heuristic']); // history preserved
    await expect(db.query(`update ai_assessments set summary = 'tampered' where id = $1`, [first.id])).rejects.toThrow(); // still immutable
    expect((await rows('assessment_id = $1', [first.id])).length).toBe(1);
  });
});

describe('failures are recorded, and the assessment falls back honestly', () => {
  const expectFallback = async (e: string, r: any, cls: string) => {
    expect(r.source).toBe('heuristic'); expect(r.ai.status).toBe('failed'); expect(r.ai.errorClass).toBe(cls); expect(r.note).toMatch(/AI analysis unavailable/); expect(r.note).not.toContain(KEY);
    const a = await assess.latestAssessment(db, e); expect(a.source).toBe('heuristic'); expect(a.model).toBeNull(); // never labelled as AI
  };
  it('invalid credentials (401): one attempt, error recorded, fallback flagged, no retry', async () => {
    const u = await mkUser(); const e = await mkEnquiry(u); const { f, calls } = scripted([errResp(401, 'UNAUTHENTICATED')]);
    const r = await assess.runAssessment(db, e, null, { fetchImpl: f, trigger: 'submit', sleep: noSleep }); await expectFallback(e, r, 'auth'); expect(calls).toHaveLength(1);
    expect(await rows()).toMatchObject([{ status: 'error', error_class: 'auth', http_status: 401, counted_tokens: 0, fallback_used: true, assessment_id: r.id }]);
  });
  it('429 with retry-after then success: both attempts are recorded; the rate-limited one counts nothing', async () => {
    const u = await mkUser(); const e = await mkEnquiry(u); const sleeps: number[] = []; const { f } = scripted([errResp(429, 'RESOURCE_EXHAUSTED', { 'retry-after': '2' }), okResp()]);
    const r = await assess.runAssessment(db, e, null, { fetchImpl: f, trigger: 'submit', sleep: async (ms) => { sleeps.push(ms); } }); expect(r.source).toBe('ai'); expect(sleeps).toEqual([2000]);
    expect((await rows()).map((x: any) => [x.attempt, x.status, x.error_class, x.counted_tokens, x.fallback_used])).toEqual([[1, 'rate_limited', 'rate_limit', 0, false], [2, 'ok', null, 2000, false]]);
  });
  it('a timeout is recorded as a timeout and conservatively keeps its reservation against the budget (the provider may still have billed it)', async () => {
    process.env.AI_TIMEOUT_MS = '100'; const u = await mkUser(); const e = await mkEnquiry(u);
    const r = await assess.runAssessment(db, e, null, { fetchImpl: scripted([stalled]).f, trigger: 'submit', sleep: noSleep }); await expectFallback(e, r, 'timeout');
    const rs = await rows(); expect(rs).toHaveLength(2); for (const x of rs) { expect(x.status).toBe('timeout'); expect(x.counted_tokens).toBe(x.reserved_tokens); expect(x.reserved_tokens).toBeGreaterThan(6000); expect(x.fallback_used).toBe(true); }
  });
  it('a response cut off at MAX_TOKENS is a failure (never an AI result), with its real token usage (thinking tokens included) recorded', async () => {
    const u = await mkUser(); const e = await mkEnquiry(u);
    const trunc = new Response(JSON.stringify({ candidates: [{ index: 0, finishReason: 'MAX_TOKENS', content: { parts: [{ text: JSON.stringify(goodAssessment()) }] } }], usageMetadata: { promptTokenCount: 1500, candidatesTokenCount: 4500, thoughtsTokenCount: 1500, totalTokenCount: 7500 } }), { status: 200 });
    const { f, calls } = scripted([trunc]); const r = await assess.runAssessment(db, e, null, { fetchImpl: f, trigger: 'submit', sleep: noSleep }); await expectFallback(e, r, 'truncated'); expect(calls).toHaveLength(1);
    expect(await rows()).toMatchObject([{ status: 'error', error_class: 'truncated', input_tokens: 1500, output_tokens: 6000, counted_tokens: 7500, fallback_used: true }]);
  });
  it('invalid model output (billed, then rejected) is recorded with its tokens and retried once', async () => {
    const u = await mkUser(); const e = await mkEnquiry(u); const bad = goodAssessment({ complexity: [{ dimension: 'frontend', score: 9, reasoning: 'x' }] });
    const { f, calls } = scripted([okResp(bad), okResp(bad)]); const r = await assess.runAssessment(db, e, null, { fetchImpl: f, trigger: 'submit', sleep: noSleep }); await expectFallback(e, r, 'invalid_schema'); expect(calls).toHaveLength(2);
    expect((await rows()).map((x: any) => [x.error_class, x.counted_tokens])).toEqual([['invalid_schema', 2000], ['invalid_schema', 2000]]);
  });
});

// ═════════════════════════════════════════ Gemini token accounting
describe('Gemini token accounting (only what the provider reported is recorded)', () => {
  it('thinking tokens are billed as output: they are recorded in output_tokens and count against the budget', async () => {
    const u = await mkUser(); const e = await mkEnquiry(u);
    const r = await assess.runAssessment(db, e, null, { fetchImpl: scripted([okResp(goodAssessment(), { thoughtsTokenCount: 1000, totalTokenCount: 3000 })]).f, trigger: 'submit', sleep: noSleep }); expect(r.source).toBe('ai');
    expect(await rows()).toMatchObject([{ input_tokens: 1200, output_tokens: 1800, counted_tokens: 3000, cached: false }]); expect((await usage.aiStatus(db)).tokensUsedToday).toBe(3000);
  });
  it('cached prompt tokens are flagged but not counted twice (promptTokenCount already includes them)', async () => {
    const u = await mkUser(); const e = await mkEnquiry(u);
    await assess.runAssessment(db, e, null, { fetchImpl: scripted([okResp(goodAssessment(), { cachedContentTokenCount: 900 })]).f, trigger: 'submit', sleep: noSleep });
    expect(await rows()).toMatchObject([{ input_tokens: 1200, output_tokens: 800, counted_tokens: 2000, cached: true }]);
  });
  it('a response with no usageMetadata records NULL token counts (nothing invented) and conservatively keeps the reservation', async () => {
    const u = await mkUser(); const e = await mkEnquiry(u); const noUsage = okResp(); const body = await noUsage.json(); delete body.usageMetadata;
    await assess.runAssessment(db, e, null, { fetchImpl: scripted([new Response(JSON.stringify(body), { status: 200 })]).f, trigger: 'submit', sleep: noSleep });
    const [row] = await rows(); expect(row.input_tokens).toBeNull(); expect(row.output_tokens).toBeNull(); expect(row.status).toBe('ok'); expect(row.counted_tokens).toBe(row.reserved_tokens); expect(row.counted_tokens).toBeGreaterThan(6000);
  });
  it('HTTP rejections (5xx, 429, 401) record no tokens and count nothing; a content-blocked answer counts the tokens the provider reported', async () => {
    const u = await mkUser(); const e = await mkEnquiry(u);
    await assess.runAssessment(db, e, null, { fetchImpl: scripted([errResp(503, 'UNAVAILABLE'), errResp(429, 'RESOURCE_EXHAUSTED', { 'retry-after': '1' })]).f, trigger: 'submit', sleep: noSleep });
    for (const x of await rows()) { expect(x.input_tokens).toBeNull(); expect(x.counted_tokens).toBe(0); expect(x.http_status).not.toBe(200); }
    await db.query('delete from ai_usage'); const e2 = await mkEnquiry(u);
    const blocked = new Response(JSON.stringify({ candidates: [{ index: 0, finishReason: 'SAFETY' }], usageMetadata: { promptTokenCount: 700, totalTokenCount: 700 } }), { status: 200 });
    const r = await assess.runAssessment(db, e2, null, { fetchImpl: scripted([blocked]).f, trigger: 'submit', sleep: noSleep }); expect(r.source).toBe('heuristic'); expect(r.ai).toMatchObject({ status: 'failed', errorClass: 'content_blocked' });
    expect(await rows()).toMatchObject([{ status: 'error', error_class: 'content_blocked', input_tokens: 700, output_tokens: 0, counted_tokens: 700, fallback_used: true }]);
  });
  it('a daily-quota 429 is permanent: one attempt, rate_limited status, fallback to rules', async () => {
    const u = await mkUser(); const e = await mkEnquiry(u);
    const quotaResp = new Response(JSON.stringify({ error: { code: 429, message: 'x', status: 'RESOURCE_EXHAUSTED', details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel' }] }] } }), { status: 429 });
    const { f, calls } = scripted([quotaResp]); const r = await assess.runAssessment(db, e, null, { fetchImpl: f, trigger: 'submit', sleep: noSleep }); expect(calls).toHaveLength(1);
    expect(r.ai).toMatchObject({ status: 'failed', errorClass: 'quota_exhausted' }); expect(await rows()).toMatchObject([{ status: 'rate_limited', error_class: 'quota_exhausted', counted_tokens: 0, fallback_used: true }]);
  });
});

// ═════════════════════════════════════════ budget and limits
describe('the daily token budget (persistent, in the database)', () => {
  it('reserves, then replaces the reservation with the real count (token accounting)', async () => {
    const u = await mkUser(); const ctx = { db, feature: 'assessment', trigger: 'submit' as const, userId: u, enquiryId: null, enforceUserLimit: false, usageIds: [] as string[] };
    const r = await usage.reserveUsage(ctx, { attempt: 1, model: 'm', promptVersion: 'p', estimatedTokens: 9000 }); expect(r.ok).toBe(true);
    expect((await usage.aiStatus(db)).tokensUsedToday).toBe(9000); // in flight: the worst case is held
    await usage.finishUsage(db, r.id, { attempt: 1, ok: true, errorClass: null, httpStatus: 200, usage: { inputTokens: 700, outputTokens: 300 }, cached: false, model: 'm', requestId: 'r', durationMs: 10 });
    expect((await usage.aiStatus(db)).tokensUsedToday).toBe(1000); // now the real number
  });
  it('refuses to call the provider once the budget is exhausted: rules-based result, a blocked row, clear status', async () => {
    process.env.AI_DAILY_TOKEN_BUDGET = '1000'; const u = await mkUser(); const e = await mkEnquiry(u); const { f, calls } = scripted([okResp()]);
    const r = await assess.runAssessment(db, e, null, { fetchImpl: f, trigger: 'submit', sleep: noSleep });
    expect(calls).toHaveLength(0); expect(r.source).toBe('heuristic'); expect(r.ai.status).toBe('budget_exhausted'); expect(r.note).toMatch(/token budget is used up/);
    expect(await rows()).toMatchObject([{ status: 'blocked', error_class: 'budget_exhausted', counted_tokens: 0, fallback_used: true, assessment_id: r.id, user_id: u, enquiry_id: e }]);
    expect((await usage.aiStatus(db)).state).toBe('ready'); // (1000 tokens remain in principle; the request just did not fit)
    expect((await assess.latestAssessment(db, e)).source).toBe('heuristic'); // never reported as an AI success
  });
  it('AI_DAILY_TOKEN_BUDGET=0 switches AI off entirely; an invalid value falls back to the safe default', async () => {
    process.env.AI_DAILY_TOKEN_BUDGET = '0'; const u = await mkUser(); const { f, calls } = scripted([okResp()]);
    const r = await assess.runAssessment(db, await mkEnquiry(u), null, { fetchImpl: f, trigger: 'submit', sleep: noSleep }); expect(calls).toHaveLength(0); expect(r.ai.status).toBe('budget_exhausted');
    for (const bad of ['abc', '-5', '1.5', '']) { process.env.AI_DAILY_TOKEN_BUDGET = bad; expect(cfg.aiDailyTokenBudget, bad).toBe(300_000); }
  });
  it('only today (UTC) counts: yesterday\'s usage does not consume today\'s budget', async () => {
    await db.query(`insert into ai_usage (feature, status, counted_tokens, created_at) values ('assessment','ok', 999999, now() - interval '30 hours')`);
    expect((await usage.aiStatus(db)).tokensUsedToday).toBe(0);
    await db.query(`insert into ai_usage (feature, status, counted_tokens) values ('assessment','ok', 1234)`); expect((await usage.aiStatus(db)).tokensUsedToday).toBe(1234);
  });
  it('administrator re-runs are exempt from the per-user limit but still spend the daily budget', async () => {
    process.env.AI_USER_DAILY_ASSESSMENTS = '0'; process.env.AI_DAILY_TOKEN_BUDGET = '50000'; const admin = await mkUser('boss@test.dev'); const e = await mkEnquiry(await mkUser());
    const r = await assess.runAssessment(db, e, { id: admin, email: 'boss@test.dev', name: null, role: 'admin' }, { fetchImpl: scripted([okResp()]).f, sleep: noSleep }); expect(r.source).toBe('ai');
    expect((await rows())[0]).toMatchObject({ trigger: 'admin_rerun', user_id: admin, status: 'ok' }); expect((await usage.aiStatus(db)).tokensUsedToday).toBe(2000);
    process.env.AI_DAILY_TOKEN_BUDGET = '1500'; const r2 = await assess.runAssessment(db, e, { id: admin, email: 'boss@test.dev', name: null, role: 'admin' }, { fetchImpl: scripted([okResp()]).f, sleep: noSleep });
    expect(r2.ai.status).toBe('budget_exhausted'); // exempt from the user limit, NOT from the budget
  });
});

describe('per-user limits on customer-triggered assessments', () => {
  it('a customer account gets a fixed number of automatic AI assessments per day, then rules only; other accounts are unaffected', async () => {
    process.env.AI_USER_DAILY_ASSESSMENTS = '2'; const a = await mkUser(); const b = await mkUser(); const { f, calls } = scripted([okResp()]); const out: string[] = [];
    for (let i = 0; i < 4; i++) out.push((await assess.runAssessment(db, await mkEnquiry(a), null, { fetchImpl: f, trigger: 'submit', sleep: noSleep })).ai.status);
    expect(out).toEqual(['used', 'used', 'user_limit', 'user_limit']); expect(calls).toHaveLength(2); // the limited requests never reached the provider
    expect((await assess.runAssessment(db, await mkEnquiry(b), null, { fetchImpl: f, trigger: 'clarification', sleep: noSleep })).ai.status).toBe('used');
    expect((await rows(`user_id = $1 and status = 'blocked'`, [a])).map((x: any) => x.error_class)).toEqual(['user_limit', 'user_limit']);
  });
  it('a retry inside one assessment does not use up a second assessment from the limit', async () => {
    process.env.AI_USER_DAILY_ASSESSMENTS = '1'; const a = await mkUser();
    const r = await assess.runAssessment(db, await mkEnquiry(a), null, { fetchImpl: scripted([errResp(503, 'UNAVAILABLE'), okResp()]).f, trigger: 'submit', sleep: noSleep }); expect(r.source).toBe('ai');
  });
});

describe('limits cannot be bypassed by concurrent requests', () => {
  const ctxFor = (userId: string | null, enforce: boolean) => ({ db, feature: 'assessment', trigger: 'submit' as const, userId, enquiryId: null, enforceUserLimit: enforce, usageIds: [] as string[] });
  it('20 simultaneous reservations against a 10,000-token budget: exactly the ones that fit succeed', async () => {
    process.env.AI_DAILY_TOKEN_BUDGET = '10000';
    const res = await Promise.all(Array.from({ length: 20 }, async () => usage.reserveUsage(ctxFor(await mkUser(), false), { attempt: 1, model: 'm', promptVersion: 'p', estimatedTokens: 3000 })));
    expect(res.filter((r) => r.ok)).toHaveLength(3); expect(res.filter((r) => !r.ok)).toHaveLength(17); // 3 × 3000 = 9000 ≤ 10000 < 12000
    expect((await usage.aiStatus(db)).tokensUsedToday).toBe(9000); expect((await usage.aiStatus(db)).tokensUsedToday).toBeLessThanOrEqual(10000);
  });
  it('10 simultaneous requests from ONE account with a limit of 2: exactly 2 get through', async () => {
    process.env.AI_USER_DAILY_ASSESSMENTS = '2'; process.env.AI_DAILY_TOKEN_BUDGET = '1000000'; const u = await mkUser();
    const res = await Promise.all(Array.from({ length: 10 }, () => usage.reserveUsage(ctxFor(u, true), { attempt: 1, model: 'm', promptVersion: 'p', estimatedTokens: 100 })));
    expect(res.filter((r) => r.ok)).toHaveLength(2); expect(res.filter((r) => !r.ok && r.reason === 'user_limit')).toHaveLength(8);
  });
  it('simultaneous whole assessments cannot exceed the budget either (the provider is called at most as often as the budget allows)', async () => {
    process.env.AI_DAILY_TOKEN_BUDGET = '20000'; process.env.AI_USER_DAILY_ASSESSMENTS = '100'; // each call reserves roughly 7–8k tokens up front
    const { f, calls } = scripted([async () => { await new Promise((r) => setTimeout(r, 30)); return okResp(); }]);
    const out = await Promise.all(Array.from({ length: 8 }, async () => assess.runAssessment(db, await mkEnquiry(await mkUser()), null, { fetchImpl: f, trigger: 'submit', sleep: noSleep })));
    const used = out.filter((r) => r.ai.status === 'used').length; expect(used).toBe(calls.length); expect(used).toBeGreaterThanOrEqual(1); expect(used).toBeLessThanOrEqual(2); expect(out.length - used).toBe(8 - used);
    expect(out.filter((r) => r.ai.status !== 'used').every((r) => r.source === 'heuristic' && r.ai.status === 'budget_exhausted')).toBe(true);
  });
});

describe('persistence', () => {
  it('limits are computed from the database, not from process memory: a fresh module instance sees the same usage', async () => {
    await db.query(`insert into ai_usage (feature, status, counted_tokens, user_id) values ('assessment','ok', 4321, null)`);
    const spec = '../server/lib/aiUsage.ts?fresh=' + Date.now(); const fresh = await import(/* @vite-ignore */ spec); // a brand-new instance of the module, with none of the old one's memory
    expect(fresh).not.toBe(usage); expect((await fresh.aiStatus(db)).tokensUsedToday).toBe(4321);
  });
});

// ═════════════════════════════════════════ kill switches
describe('kill switches and missing credentials', () => {
  it('AI_ENABLED=false: the provider is never contacted, nothing is charged, the rules assessment still works', async () => {
    process.env.AI_ENABLED = 'false'; const u = await mkUser(); const e = await mkEnquiry(u); const { f, calls } = scripted([okResp()]);
    const r = await assess.runAssessment(db, e, null, { fetchImpl: f, trigger: 'submit', sleep: noSleep });
    expect(calls).toHaveLength(0); expect(r.source).toBe('heuristic'); expect(r.ai.status).toBe('disabled'); expect(r.note).toMatch(/AI is switched off/); expect(await rows()).toHaveLength(0);
    const a = await assess.latestAssessment(db, e); expect(a.technical_brief.overview).toMatch(/explainable rules/); expect(a.complexity.length).toBe(8); expect((await usage.aiStatus(db)).state).toBe('disabled');
  });
  it('a missing key never crashes anything: rules-based assessment, clear status', async () => {
    cfg.geminiKey = ''; const e = await mkEnquiry(await mkUser()); const { f, calls } = scripted([okResp()]);
    const r = await assess.runAssessment(db, e, null, { fetchImpl: f, trigger: 'submit', sleep: noSleep }); expect(calls).toHaveLength(0); expect(r.ai.status).toBe('no_key'); expect(r.note).toBe('GEMINI_API_KEY not configured; rules-based assessment used.');
    expect((await usage.aiStatus(db)).state).toBe('no_key');
  });
  it('forced rules-based re-run never calls the provider', async () => {
    const { f, calls } = scripted([okResp()]); const r = await assess.runAssessment(db, await mkEnquiry(await mkUser()), null, { fetchImpl: f, forceHeuristic: true }); expect(calls).toHaveLength(0); expect(r.ai.status).toBe('rules_requested');
  });
  it('customer-facing AI stays off: no setting enables it, and production refuses to start if one tries', async () => {
    const { productionConfigProblems } = await import('../server/config');
    process.env.CUSTOMER_AI_ENABLED = 'true'; try { expect(cfg.customerAiEnabled).toBe(false); expect((await usage.aiStatus(db)).customerAiEnabled).toBe(false); } finally { delete process.env.CUSTOMER_AI_ENABLED; }
    const good: NodeJS.ProcessEnv = { NODE_ENV: 'production', SESSION_SECRET: crypto.randomBytes(32).toString('hex'), DATABASE_URL: 'postgres://u:p@ep-x.neon.tech/db?sslmode=require', APP_URL: 'https://app.creston-studio.com', ADMIN_EMAILS: 'o@creston-studio.com',
      PAYSTACK_SECRET_KEY: 'sk_' + 'test_abc123def456', PAYSTACK_WEBHOOK_SECRET: 'whsec_' + 'abc123', RESEND_API_KEY: 're_' + 'abc123def456', MAIL_FROM: 'Creston <hello@creston-studio.com>', STORAGE_DRIVER: 'r2', R2_ACCOUNT_ID: 'a', R2_ACCESS_KEY_ID: 'k', R2_SECRET_ACCESS_KEY: 's', R2_BUCKET: 'b' };
    expect(productionConfigProblems(good)).toEqual([]); // no AI settings at all is fine
    expect(productionConfigProblems({ ...good, GEMINI_API_KEY: undefined, AI_ENABLED: undefined })).toEqual([]);
    expect(productionConfigProblems({ ...good, CUSTOMER_AI_ENABLED: 'true' }).join()).toMatch(/CUSTOMER_AI_ENABLED/); expect(productionConfigProblems({ ...good, CUSTOMER_AI_ENABLED: 'false' })).toEqual([]);
    expect(productionConfigProblems({ ...good, AI_ENABLED: 'maybe' }).join()).toMatch(/AI_ENABLED/); expect(productionConfigProblems({ ...good, AI_ENABLED: 'false', AI_DAILY_TOKEN_BUDGET: '50000', AI_USER_DAILY_ASSESSMENTS: '3', AI_MODEL: 'gemini-3.5-flash-lite' })).toEqual([]);
    expect(productionConfigProblems({ ...good, AI_DAILY_TOKEN_BUDGET: '-1' }).join()).toMatch(/AI_DAILY_TOKEN_BUDGET/); expect(productionConfigProblems({ ...good, AI_MODEL: 'bad model!' }).join()).toMatch(/AI_MODEL/);
    for (const notGemini of ['claude-sonnet-5-5', 'gpt-5', 'gemini-../x']) expect(productionConfigProblems({ ...good, AI_MODEL: notGemini }).join(), notGemini).toMatch(/AI_MODEL/); // Gemini is the only provider
  });
});

// ═════════════════════════════════════════ access: administrators only
describe('the ledger and AI status are administrator-only, and customers never see AI metadata', () => {
  let base = ''; let server: http.Server;
  beforeAll(async () => { const { createApp } = await import('../server/app'); server = createApp(db).listen(0) as unknown as http.Server; base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; });
  afterAll(() => { server?.close(); });
  function agent() { let cookie = ''; return async (method: string, p: string, body?: any) => { const res = await fetch(base + p, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined }); const sc = res.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0]; const text = await res.text(); let json: any = null; try { json = JSON.parse(text); } catch { /* */ } return { status: res.status, json, text }; }; }
  const signIn = async (a: ReturnType<typeof agent>, email: string) => { const r = await a('POST', '/api/auth/request', { email }); await a('POST', '/api/auth/verify', { email, code: r.json.dev.code }); };

  it('anonymous: 401, customer: 403, administrator: 200 with status and recent rows (no prompts, keys or response text)', async () => {
    const e = await mkEnquiry(await mkUser()); await assess.runAssessment(db, e, null, { fetchImpl: scripted([okResp()]).f, trigger: 'submit', sleep: noSleep });
    const anon = agent(), cust = agent(), admin = agent(); await signIn(cust, 'customer-x@test.dev'); await signIn(admin, 'admin@test.dev');
    for (const p of ['/api/admin/ai/status', '/api/admin/ai/usage']) { expect((await anon('GET', p)).status).toBe(401); expect((await cust('GET', p)).status).toBe(403); }
    const s = (await admin('GET', '/api/admin/ai/status')).json; expect(s).toMatchObject({ state: 'ready', enabled: true, keyConfigured: true, customerAiEnabled: false, dailyTokenBudget: 300000 }); expect(s.tokensUsedToday).toBe(2000);
    const u = await admin('GET', '/api/admin/ai/usage'); expect(u.json.recent.length).toBeGreaterThan(0); expect(u.text).not.toContain(KEY); expect(u.text).not.toMatch(/AI summary of a bakery|client_data|SYSTEM|prompt":/);
  });
  it('a customer\'s own responses carry no AI, token or ledger fields', async () => {
    const cust = agent(); await signIn(cust, 'customer-y@test.dev'); const c = (await cust('POST', '/api/enquiries', { category: 'business_website' })).json;
    await cust('PUT', `/api/enquiries/${c.id}/answers`, { answers: {}, custom_requirements: 'A website for my bakery, please.' });
    // Submitting starts the assessment in the background with the default (global) fetch. Route the Gemini endpoint to a local stand-in so
    // no real request is ever made (previously this reached generativelanguage.googleapis.com with the placeholder key), and so the stored
    // assessment really contains AI data — which makes the "no AI fields leak" check below meaningful.
    const { GEMINI_BASE_URL } = await import('../server/lib/gemini'); const realFetch = globalThis.fetch; const gemini = scripted([okResp()]);
    globalThis.fetch = ((u: any, init?: any) => (String(u?.url ?? u).startsWith(GEMINI_BASE_URL) ? gemini.f(u, init) : realFetch(u, init))) as typeof fetch;
    try {
      expect((await cust('POST', `/api/enquiries/${c.id}/submit`)).status).toBe(200);
      // Wait for the background work to FINISH (assessment stored and its ledger rows linked) instead of sleeping a fixed time.
      // A fixed 600 ms was not enough on slower machines (Windows): the file then closed the database under the still-running assessment.
      const settled = async () => (await db.one(`select count(*)::int as n from ai_assessments a where a.enquiry_id = $1 and a.source = 'ai'
        and exists (select 1 from ai_usage u where u.assessment_id = a.id)`, [c.id]))!.n === 1;
      for (let i = 0; i < 200 && !(await settled()); i++) await new Promise((r) => setTimeout(r, 50));
      expect(await settled()).toBe(true); expect(gemini.calls).toHaveLength(1);
    } finally { globalThis.fetch = realFetch; }
    for (const p of ['/api/me', '/api/enquiries', `/api/enquiries/${c.id}`, `/api/enquiries/${c.id}/quotation`, '/api/notifications', '/api/payments']) {
      const t = (await cust('GET', p)).text; expect(t, p).not.toMatch(/ai_usage|input_tokens|output_tokens|counted_tokens|prompt_version|ai_status|technical_brief|rules_score|overall_complexity|tokensUsedToday/);
    }
  });
});

// ═════════════════════════════════════════ verification script safety
describe('scripts/ai-check.mjs refuses to run without a key or explicit confirmation, and makes no request', () => {
  const run = (args: string[], env: Record<string, string> = {}) => spawnSync(process.execPath, ['--import', 'tsx', 'scripts/ai-check.mjs', ...args], { cwd: ROOT, encoding: 'utf8', timeout: 60_000, env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env } as NodeJS.ProcessEnv });
  it('no key → exit 1 with instructions (even with --yes)', () => {
    for (const args of [[], ['--yes']]) { const r = run(args); expect(r.status).toBe(1); expect(r.stdout + r.stderr).toMatch(/GEMINI_API_KEY/); expect(r.stdout + r.stderr).not.toMatch(/AIzaSy|sk-ant/); }
  });
  it('a key but no --yes → exit 1, explains the possible charge, makes no request', () => {
    const r = run([], { GEMINI_API_KEY: 'AIzaSy-placeholder-not-real' }); expect(r.status).toBe(1); expect(r.stdout + r.stderr).toMatch(/--yes/); expect(r.stdout + r.stderr).toMatch(/charge/i); expect(r.stdout + r.stderr).not.toContain('AIzaSy-placeholder-not-real');
  });
  // The copy below lives outside the project, so the script's relative imports ('../server/...') are rewritten to absolute ones.
  // These are ESM import specifiers, so they must be URLs: a bare Windows path ('C:\\...') is read as the URL scheme "c:" and refused
  // (ERR_UNSUPPORTED_ESM_URL_SCHEME). A file:// URL works on every platform. (The copy's own path, passed to node as the entry file, stays a plain path.)
  const serverImportBase = (root: string, windows = process.platform === 'win32') =>
    pathToFileURL((windows ? path.win32 : path.posix).join(root, 'server') + (windows ? '\\' : '/'), { windows }).href;
  const absolutiseServerImports = (src: string, base: string) => src.replaceAll("'../server/", `'${base}`);
  it('the rewritten imports are valid file:// URLs on Windows and POSIX alike (no bare drive-letter paths)', () => {
    const src = fs.readFileSync(path.join(ROOT, 'scripts/ai-check.mjs'), 'utf8');
    const imports = (code: string) => [...code.matchAll(/import\('([^']+)'\)/g)].map((m) => m[1]);
    expect(imports(src).filter((s) => s.startsWith('../server/')).length).toBeGreaterThanOrEqual(5); // the specifiers being rewritten really exist
    for (const [root, windows, expected] of [
      ['C:\\Users\\PC\\OneDrive\\Desktop\\creston-verified', true, 'file:///C:/Users/PC/OneDrive/Desktop/creston-verified/server/'],
      ['C:\\Users\\My Name\\proj#1', true, 'file:///C:/Users/My%20Name/proj%231/server/'], // spaces and '#' are encoded, not mistaken for URL syntax
      ['/home/user/creston', false, 'file:///home/user/creston/server/'],
    ] as const) {
      const base = serverImportBase(root, windows); expect(base).toBe(expected);
      const rewritten = imports(absolutiseServerImports(src, base)).filter((s) => s.includes('/server/'));
      expect(rewritten.length).toBeGreaterThanOrEqual(5);
      for (const spec of rewritten) { expect(spec.startsWith('file:///')).toBe(true); expect(spec).not.toMatch(/^[A-Za-z]:/); expect(new URL(spec).protocol).toBe('file:'); }
    }
    // On this machine the URLs point at the real files.
    for (const spec of imports(absolutiseServerImports(src, serverImportBase(ROOT))).filter((s) => s.startsWith('file:'))) expect(fs.existsSync(fileURLToPath(spec)), spec).toBe(true);
  });
  it('isolation is verified, not assumed: with a DATABASE_URL still present the script refuses BEFORE opening any database or sending anything', () => {
    // Run a copy of the script in which the line that deletes DATABASE_URL has been removed, pointing at an unreachable address (nothing real is ever contacted).
    const src = fs.readFileSync(path.join(ROOT, 'scripts/ai-check.mjs'), 'utf8');
    expect(src).toContain('delete process.env.DATABASE_URL;');
    const copy = path.join(os.tmpdir(), `ai-check-nodelete-${process.pid}.mjs`);
    fs.writeFileSync(copy, absolutiseServerImports(src.replace('delete process.env.DATABASE_URL;', ''), serverImportBase(ROOT)));
    try {
      const r = spawnSync(process.execPath, ['--import', 'tsx', copy, '--yes'], { cwd: ROOT, encoding: 'utf8', timeout: 60_000, env: { PATH: process.env.PATH, HOME: process.env.HOME, GEMINI_API_KEY: 'AIzaSy-placeholder-not-real', DATABASE_URL: 'postgres://nobody:nothing@127.0.0.1:1/never' } as NodeJS.ProcessEnv });
      expect(r.status).toBe(1); expect(r.stdout + r.stderr).toMatch(/DATABASE_URL is still configured/); expect(r.stdout + r.stderr).toMatch(/No database was opened and no request was made/);
      expect(r.stdout + r.stderr).not.toMatch(/Sending one request|AIzaSy-placeholder|nobody:nothing/);
    } finally { fs.rmSync(copy, { force: true }); }
  });
  it('the script checks the database kind before it can send a request (static order check)', () => {
    const src = fs.readFileSync(path.join(ROOT, 'scripts/ai-check.mjs'), 'utf8');
    const i = (t: string) => src.indexOf(t);
    expect(i('delete process.env.DATABASE_URL')).toBeGreaterThan(-1);
    expect(i('delete process.env.DATABASE_URL')).toBeLessThan(i('await import(\'../server/config.ts\')'));
    expect(i('config.databaseUrl')).toBeGreaterThan(-1); expect(i('config.databaseUrl')).toBeLessThan(i('await openDb('));
    expect(i("db.kind !== 'pglite'")).toBeGreaterThan(i('await openDb(')); expect(i("db.kind !== 'pglite'")).toBeLessThan(i('runAssessment(db'));
  });
  it('AI_ENABLED=false → refuses (nothing to verify)', () => { const r = run(['--yes'], { GEMINI_API_KEY: 'AIzaSy-placeholder-not-real', AI_ENABLED: 'false' }); expect(r.status).toBe(1); expect(r.stdout + r.stderr).toMatch(/AI_ENABLED/); });
});
