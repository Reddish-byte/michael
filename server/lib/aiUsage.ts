import { config } from '../config';
import type { Db, Q } from './db';
import { AiProviderError, aiUnavailableReason, type AiErrorClass, type AttemptOutcome } from './gemini';

/**
 * AI usage ledger and spending controls.
 *
 * Every request attempt to the AI provider — and every request we REFUSED to make — is a row in `ai_usage`. It stores accounting metadata only
 * (feature, who it was charged to, model, token counts, status, error class, timing, provider request id): never a key, a prompt, a response
 * or customer documents.
 *
 * Limits live in the database, not in memory, so they survive restarts and apply across instances:
 *   • AI_DAILY_TOKEN_BUDGET — tokens per UTC day across all AI calls.
 *   • AI_USER_DAILY_ASSESSMENTS — automatic assessments one customer account can trigger per UTC day.
 *
 * Concurrency: a request first RESERVES its worst-case tokens inside a transaction that holds a database advisory lock, so parallel requests
 * cannot all read "budget available" and overspend together. The reservation is replaced by the real token count when the call finishes.
 *
 * Access: nothing here is exposed to customers. The only readers are administrator routes (see routes/admin.ts).
 */

const BUDGET_LOCK_ID = 727_274_002; // arbitrary constant for pg_advisory_xact_lock, distinct from the migration lock
const UTC_DAY_START = `(date_trunc('day', now() at time zone 'UTC') at time zone 'UTC')`;

export type UsageTrigger = 'submit' | 'clarification' | 'admin_rerun' | 'ai_check' | 'system';
export type UsageContext = {
  db: Db; feature: string; trigger: UsageTrigger; userId: string | null; enquiryId: string | null;
  /** Count this operation against the per-user daily limit (customer-triggered work). Administrators and the verification script are exempt. */
  enforceUserLimit: boolean;
  /** Filled in as attempts are recorded, so the caller can link them to the resulting assessment or mark a fallback. */
  usageIds: string[];
};

/** Status stored for each provider error class. */
function statusFor(c: AiErrorClass): 'error' | 'timeout' | 'rate_limited' | 'overloaded' {
  if (c === 'timeout') return 'timeout';
  if (c === 'rate_limit' || c === 'quota_exhausted') return 'rate_limited';
  if (c === 'overloaded') return 'overloaded';
  return 'error';
}

/**
 * Tokens that count against the budget for a finished attempt. Known usage is exact. If the outcome is unknowable (a timeout or a dropped
 * connection — the provider may still have generated and billed output) we conservatively keep the reservation. Plain HTTP rejections
 * (bad key, rate limit, overload…) were not processed, so they count nothing.
 */
function countedTokens(o: AttemptOutcome, reserved: number): number {
  if (o.usage) return o.usage.inputTokens + o.usage.outputTokens;
  if (o.errorClass === 'timeout' || o.errorClass === 'network') return reserved;
  return o.ok ? reserved : 0; // a "successful" response without usage data: stay conservative
}

export type Reservation = { ok: true; id: string } | { ok: false; id: string; reason: 'budget_exhausted' | 'user_limit' };

/** Check the limits and, if allowed, reserve `estimatedTokens` — atomically. Always leaves exactly one row (reserved, or blocked with the reason). */
export async function reserveUsage(c: UsageContext, o: { attempt: number; model: string; promptVersion: string; estimatedTokens: number }): Promise<Reservation> {
  const reservation = await c.db.tx(async (q): Promise<Reservation> => {
    await q.query('select pg_advisory_xact_lock($1)', [BUDGET_LOCK_ID]); // serialises every reservation in the whole database
    const block = async (reason: 'budget_exhausted' | 'user_limit'): Promise<Reservation> => {
      const r = await q.one<{ id: string }>(
        `insert into ai_usage (feature, trigger, user_id, enquiry_id, provider, model, prompt_version, attempt, status, error_class, fallback_used, finished_at)
         values ($1,$2,$3,$4,'gemini',$5,$6,$7,'blocked',$8,true,now()) returning id`, [c.feature, c.trigger, c.userId, c.enquiryId, o.model, o.promptVersion, o.attempt, reason]);
      return { ok: false, id: r!.id, reason };
    };
    if (c.enforceUserLimit && c.userId && o.attempt === 1) {
      const n = await q.one<{ n: number }>(
        `select count(*)::int as n from ai_usage where user_id = $1 and feature = $2 and attempt = 1 and status <> 'blocked' and trigger not in ('admin_rerun','ai_check') and created_at >= ${UTC_DAY_START}`, [c.userId, c.feature]);
      if ((n?.n ?? 0) >= config.aiUserDailyAssessments) return block('user_limit');
    }
    const used = await q.one<{ t: number }>(`select coalesce(sum(counted_tokens),0)::bigint as t from ai_usage where created_at >= ${UTC_DAY_START}`);
    if ((used?.t ?? 0) + o.estimatedTokens > config.aiDailyTokenBudget) return block('budget_exhausted');
    const r = await q.one<{ id: string }>(
      `insert into ai_usage (feature, trigger, user_id, enquiry_id, provider, model, prompt_version, attempt, status, reserved_tokens, counted_tokens)
       values ($1,$2,$3,$4,'gemini',$5,$6,$7,'reserved',$8,$8) returning id`, [c.feature, c.trigger, c.userId, c.enquiryId, o.model, o.promptVersion, o.attempt, Math.max(0, Math.round(o.estimatedTokens))]);
    return { ok: true, id: r!.id };
  });
  c.usageIds.push(reservation.id);
  return reservation;
}

/** Replace a reservation with the real outcome. Never throws (accounting must not break the operation it measures). */
export async function finishUsage(db: Q, id: string, o: AttemptOutcome): Promise<void> {
  try {
    const row = await db.one<{ reserved_tokens: number }>('select reserved_tokens from ai_usage where id = $1', [id]);
    const reserved = row?.reserved_tokens ?? 0;
    await db.query(
      `update ai_usage set status = $2, error_class = $3, http_status = $4, input_tokens = $5, output_tokens = $6, provider_model = $7, request_id = $8,
         duration_ms = $9, counted_tokens = $10, cached = $11, finished_at = now() where id = $1`,
      [id, o.ok ? 'ok' : statusFor(o.errorClass ?? 'provider_error'), o.errorClass, o.httpStatus, o.usage?.inputTokens ?? null, o.usage?.outputTokens ?? null,
        o.model, o.requestId?.slice(0, 120) ?? null, Math.round(o.durationMs), countedTokens(o, reserved), o.cached]);
  } catch (e: any) { console.error('[ai-usage] could not record an attempt:', String(e?.message ?? e).slice(0, 120)); }
}

/** The assessment fell back to rules because of these attempts. */
export async function markFallback(db: Q, ids: string[]): Promise<void> {
  if (!ids.length) return;
  try { await db.query('update ai_usage set fallback_used = true where id = any($1::uuid[])', [ids]); } catch (e: any) { console.error('[ai-usage] could not mark fallback:', String(e?.message ?? e).slice(0, 120)); }
}

export async function linkAssessment(db: Q, ids: string[], assessmentId: string): Promise<void> {
  if (!ids.length) return;
  try { await db.query('update ai_usage set assessment_id = $2 where id = any($1::uuid[])', [ids, assessmentId]); } catch (e: any) { console.error('[ai-usage] could not link usage to assessment:', String(e?.message ?? e).slice(0, 120)); }
}

/** Build the two callbacks `geminiComplete` needs, wired to this context. */
export function usageHooks(c: UsageContext, model: string, promptVersion: string, estimatedTokens: number) {
  const current: { id: string | null } = { id: null };
  return {
    beforeAttempt: async (attempt: number) => {
      const r = await reserveUsage(c, { attempt, model, promptVersion, estimatedTokens });
      if (!r.ok) throw new AiProviderError(r.reason, r.reason === 'user_limit' ? 'The daily AI assessment limit for this account has been reached' : 'The daily AI token budget has been reached');
      current.id = r.id;
    },
    afterAttempt: async (o: AttemptOutcome) => { if (current.id) await finishUsage(c.db, current.id, o); current.id = null; },
  };
}

// ───────────────────────── administrator-facing status (never exposed to customers)
export type AiStatus = {
  state: 'ready' | 'disabled' | 'no_key' | 'budget_exhausted'; message: string;
  enabled: boolean; keyConfigured: boolean; customerAiEnabled: false; model: string;
  dailyTokenBudget: number; tokensUsedToday: number; tokensRemainingToday: number; userDailyAssessments: number;
};

export async function aiStatus(db: Q): Promise<AiStatus> {
  const used = (await db.one<{ t: number }>(`select coalesce(sum(counted_tokens),0)::bigint as t from ai_usage where created_at >= ${UTC_DAY_START}`))?.t ?? 0;
  const budget = config.aiDailyTokenBudget; const remaining = Math.max(0, budget - used);
  const why = aiUnavailableReason();
  const state: AiStatus['state'] = why ?? (remaining <= 0 ? 'budget_exhausted' : 'ready');
  const message = state === 'disabled' ? 'AI is switched off (AI_ENABLED=false). The rules engine produces every assessment.'
    : state === 'no_key' ? 'No GEMINI_API_KEY is set, so the deterministic rules engine produced this assessment. Set the key to add AI analysis — it can only advise; it can never set prices or approve anything.'
    : state === 'budget_exhausted' ? `Today's AI token budget (${budget.toLocaleString('en')}) is used up; assessments use the rules engine until midnight UTC.`
    : `AI is on (${config.aiModel}). ${remaining.toLocaleString('en')} of ${budget.toLocaleString('en')} tokens remain today. It can only advise; it can never set prices or approve anything.`;
  return { state, message, enabled: config.aiEnabled, keyConfigured: !!config.geminiKey, customerAiEnabled: false, model: config.aiModel,
    dailyTokenBudget: budget, tokensUsedToday: used, tokensRemainingToday: remaining, userDailyAssessments: config.aiUserDailyAssessments };
}

/** Recent ledger rows for administrators. Identifies accounts by id only, and carries no prompt or response content. */
export async function recentUsage(db: Q, limit = 50) {
  return db.query(
    `select id, feature, trigger, user_id, enquiry_id, assessment_id, provider, model, provider_model, prompt_version, attempt, status, error_class, http_status,
            input_tokens, output_tokens, counted_tokens, cached, fallback_used, duration_ms, request_id, created_at
     from ai_usage order by created_at desc, id desc limit $1`, [Math.min(Math.max(1, limit), 200)]);
}
