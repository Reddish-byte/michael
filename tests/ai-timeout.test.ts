import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { callModel } from '../server/lib/ai';
import { config } from '../server/config';

// A stalled AI provider must never leave an assessment running indefinitely. (Fetch stubs honour the abort signal exactly like the real fetch.)
process.env.NODE_ENV = 'test'; delete process.env.DATABASE_URL;
const stalled = (calls: { signal?: AbortSignal | null }[]) => (async (_u: any, init: any) => {
  calls.push({ signal: init?.signal });
  return new Promise((_res, rej) => init?.signal?.addEventListener('abort', () => rej(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }))));
}) as unknown as typeof fetch;

let db: any;
beforeAll(async () => { const { openDb } = await import('../server/lib/db'); const { seed } = await import('../server/seed'); db = await openDb({ memory: true }); await seed(db); });
afterAll(async () => { await db?.close(); delete process.env.AI_TIMEOUT_MS; });

describe('AI provider timeout', () => {
  it('has a sensible default and honours a valid override only', () => {
    delete process.env.AI_TIMEOUT_MS; expect(config.aiTimeoutMs).toBe(45_000);
    for (const bad of ['', 'abc', '0', '-5', '99', '999999999']) { process.env.AI_TIMEOUT_MS = bad; expect(config.aiTimeoutMs, bad).toBe(45_000); }
    process.env.AI_TIMEOUT_MS = '2500'; expect(config.aiTimeoutMs).toBe(2500);
  });

  it('abandons a stalled provider after the timeout (two bounded attempts) instead of waiting forever', async () => {
    process.env.AI_TIMEOUT_MS = '150'; (config as any).geminiKey = 'AIzaSy-placeholder'; const calls: any[] = []; const t0 = Date.now();
    try {
      await expect(callModel({ category: 'ecommerce' }, stalled(calls))).rejects.toThrow(/timeout|aborted/i);
      expect(Date.now() - t0).toBeLessThan(2500); expect(calls).toHaveLength(2); // exactly two attempts, each carrying an abort signal
      for (const c of calls) expect(c.signal).toBeInstanceOf(AbortSignal);
    } finally { (config as any).geminiKey = ''; }
  });

  it('an assessment still completes — with the rules-based result and an honest note — when the AI provider stalls', async () => {
    process.env.AI_TIMEOUT_MS = '150'; (config as any).geminiKey = 'AIzaSy-placeholder';
    const u = await db.one(`insert into users (email) values ('ai@test.dev') returning id`);
    const e = await db.one(`insert into enquiries (ref, user_id, category, status, custom_requirements) values ('CRS-AITO', $1, 'business_website', 'submitted', 'A simple five page business website.') returning id`, [u.id]);
    const { runAssessment } = await import('../server/lib/assess'); const calls: any[] = []; const t0 = Date.now();
    try {
      const r = await runAssessment(db, e.id, null, { fetchImpl: stalled(calls) });
      expect(Date.now() - t0).toBeLessThan(4000); expect(r.source).toBe('heuristic'); expect(r.note).toMatch(/AI analysis unavailable/);
      const row = await db.one('select source, summary from ai_assessments where id = $1', [r.id]); expect(row.source).toBe('heuristic'); expect(row.summary).toMatch(/rules/i); // stored, usable, and labelled as rules-based
    } finally { (config as any).geminiKey = ''; }
  });
});
