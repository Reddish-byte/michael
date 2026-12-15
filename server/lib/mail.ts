import { config } from '../config';
import type { Db, Q } from './db';

/**
 * Transactional email, built on the existing `outbox` table (one system, not two).
 *
 *  • enqueueMail()  — writes a row. NO network call, so it is safe inside any database transaction (payment settlement included).
 *                     Runs behind a savepoint, so a problem with a notification can never undo the business transaction around it.
 *  • processOutbox() — a worker claims queued rows (FOR UPDATE SKIP LOCKED), sends them to Resend with a hard timeout, and records
 *                     the outcome. Failures back off and retry; when a round runs out the row becomes `failed` and an admin can retry it.
 *  • sendAuthEmail() — sign-in emails. The code is a credential, so it is NEVER stored: it is sent inline and the outbox row keeps
 *                     metadata only (no body). If delivery fails the user simply asks for a new code.
 *
 *  Status is honest: `queued` / `sending` are never reported as delivered; only `sent` (the provider accepted it) sets delivered=true.
 *
 *  DELIVERY GUARANTEE — at-least-once with provider-side de-duplication, NOT exactly-once:
 *   - Every attempt in a retry ROUND sends the same Idempotency-Key (`creston-outbox-<id>-r<round>`), so if Resend accepted a message but we
 *     lost the response, the retry is answered with the original result instead of a second email.
 *   - Resend remembers a key for 24 hours. No attempt is ever STARTED more than RETRY_WINDOW_SECONDS (23 h) after the round's first attempt;
 *     the schedule below finishes inside that window on its own, and the worker enforces it even after downtime.
 *   - An administrator's manual retry starts a NEW round (new key) — a deliberate, fresh send. If the previous failure was "ambiguous"
 *     (timeout / dropped connection / provider 5xx: the provider may have delivered it), the admin must confirm they accept a possible duplicate.
 */
export const MAX_ATTEMPTS = 7;
/** Waits after attempt 1…6. Attempts start at +0, +1m, +6m, +36m, +2.6h, +8.6h, +20.6h — all inside the 24 h idempotency memory. */
export const BACKOFF_SECONDS = [60, 300, 1800, 7200, 21600, 43200];
export const RETRY_WINDOW_SECONDS = 23 * 3600;

export type MailInput = { to: string; subject: string; body: string; kind?: 'client' | 'admin' | 'system'; dedupeKey?: string };

/** Queue an email. Returns 'duplicate' if the same dedupeKey was already queued, 'skipped' if queuing itself failed (logged, never thrown). */
export async function enqueueMail(q: Q, m: MailInput): Promise<'queued' | 'duplicate' | 'skipped'> {
  const inTx = !('tx' in q); // a transaction handle has no tx(); the pool-level Db does
  const sp = 'mail_enqueue';
  try {
    if (inTx) await q.query(`savepoint ${sp}`);
    const r = await q.one<{ id: number }>(
      `insert into outbox (to_email, subject, body, kind, dedupe_key, status) values ($1,$2,$3,$4,$5,'queued')
       on conflict (dedupe_key) where dedupe_key is not null do nothing returning id`,
      [m.to, m.subject.slice(0, 300), m.body, m.kind ?? 'client', m.dedupeKey ?? null]);
    if (inTx) await q.query(`release savepoint ${sp}`);
    return r ? 'queued' : 'duplicate';
  } catch (e: any) {
    if (inTx) await q.query(`rollback to savepoint ${sp}`).catch(() => {});
    console.error('[mail] could not queue an email (the surrounding operation continues):', String(e?.message ?? e).slice(0, 160));
    return 'skipped';
  }
}

/** `note` is what is stored (outbox.last_error); `detail` is Resend's own explanation, sanitised, for the server log only. */
type Delivery = { ok: true; id: string | null } | { ok: false; retryable: boolean; ambiguous: boolean; note: string; status?: number; name?: string | null; detail?: string };

/** Resend's human-readable error text, made safe to log: key-shaped strings, 6-digit numbers and control characters removed, length capped. */
export function safeProviderDetail(v: unknown): string {
  if (typeof v !== 'string') return '';
  return v.replace(/re_[A-Za-z0-9_]{4,}/g, 're_…').replace(/\b\d{6}\b/g, '••••••').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 240);
}
const maskEmail = (e: string) => { const [u, d] = e.split('@'); return d ? `${(u ?? '').slice(0, 1)}***@${d}` : '***'; };
const senderDomain = () => (/@([^>\s]+)>?\s*$/.exec(config.mailFrom)?.[1] ?? 'unknown').toLowerCase();

/** What to check, for the failures people actually hit. Never includes any configured value. */
export function deliveryHint(d: { status?: number; name?: string | null; detail?: string; note: string }): string {
  const m = (d.detail ?? '').toLowerCase();
  if (d.note === 'provider timed out' || d.note === 'could not reach the provider') return 'The server could not reach api.resend.com: check the internet connection, firewall, VPN or proxy on this machine.';
  if (d.name === 'missing_api_key' || /api key is invalid|invalid api key/.test(m)) return 'Resend rejected RESEND_API_KEY: copy it again from Resend → API Keys (it starts with re_), with no quotes or spaces around it, then restart.';
  if (d.name === 'restricted_api_key' || /restricted|permission|not allowed to send/.test(m)) return 'This API key is not allowed to send from MAIL_FROM: give it "Sending access" for that domain (or full access) in Resend → API Keys.';
  if (/testing emails|own email address/.test(m)) return 'Resend only delivers to your own Resend account address until you send from a verified domain: verify your domain in Resend → Domains and use it in MAIL_FROM, or sign in with the Resend account\'s own address.';
  if (/not verified|verify a domain|domain is not/.test(m)) return 'The MAIL_FROM domain is not verified in Resend: finish its DNS records in Resend → Domains (status must be "Verified"), or use a domain that is.';
  if (d.status === 422 || /\bfrom\b/.test(m)) return 'Resend rejected the message format: MAIL_FROM must look like Creston Studio <hello@your-verified-domain> (straight quotes only, if any).';
  if (d.status === 429) return 'Resend rate limit or daily quota reached: wait a moment, or check usage in the Resend dashboard.';
  if (d.status && d.status >= 500) return 'Resend had a temporary problem: try again shortly.';
  return 'Check RESEND_API_KEY and MAIL_FROM against the Resend dashboard.';
}

/**
 * One call to Resend. Never throws; never returns the provider's response text or any credential.
 *
 * Classification (Resend error names per its API reference):
 *  - 2xx → sent.
 *  - 409 `concurrent_idempotent_requests` → another request with this key is still running: retry later with the SAME key.
 *  - 409 `invalid_idempotent_request` (key reused with a different payload) or any other 409 → retrying cannot help: permanent. An admin retry (new round, new key) fixes it.
 *  - 408 / 429 / 5xx → transient, retry.  - other 4xx (bad key, unverified domain, invalid address…) → permanent.
 *  - timeout / network error → transient, and AMBIGUOUS (the provider may have accepted the message).
 */
async function deliver(row: { to_email: string; subject: string; body: string }, idempotencyKey: string): Promise<Delivery> {
  try {
    const r = await fetch(config.resendApiUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.resendKey}`, 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
      body: JSON.stringify({ from: config.mailFrom, to: [row.to_email], subject: row.subject, text: row.body }),
      signal: AbortSignal.timeout(config.mailTimeoutMs), // a hung provider can never hold a worker, a request or a transaction open
    });
    if (r.ok) { const j: any = await r.json().catch(() => null); return { ok: true, id: typeof j?.id === 'string' ? j.id.slice(0, 100) : null }; }
    const j: any = await r.json().catch(() => null);
    const name: string | null = typeof j?.name === 'string' && /^[a-z_]{3,60}$/.test(j.name) ? j.name : null; // Resend's machine-readable error name only
    const note = `provider HTTP ${r.status}${name ? ` ${name}` : ''}`;
    const info = { status: r.status, name, detail: safeProviderDetail(j?.message) };
    if (r.status === 409) return { ok: false, retryable: name === 'concurrent_idempotent_requests', ambiguous: name === 'concurrent_idempotent_requests', note, ...info };
    const transient = r.status === 408 || r.status === 429 || r.status >= 500;
    return { ok: false, retryable: transient, ambiguous: r.status >= 500 || r.status === 408, note, ...info };
  } catch (e: any) {
    return { ok: false, retryable: true, ambiguous: true, note: e?.name === 'TimeoutError' || e?.name === 'AbortError' ? 'provider timed out' : 'could not reach the provider' };
  }
}

/** Sign-in emails: sent inline, body never persisted, a unique key per send, no automatic retry. Records metadata only. */
export async function sendAuthEmail(db: Q, to: string, subject: string, body: string): Promise<{ ok: boolean }> {
  let ok = false, note: string | null = null, providerId: string | null = null;
  if (!config.resendKey) note = 'no mail provider configured';
  else {
    const d = await deliver({ to_email: to, subject, body }, `creston-auth-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
    ok = d.ok; if (d.ok) providerId = d.id; else note = d.note;
    // The user only sees "could not send"; the reason goes to the server log. Never the code, the link, the body or the key.
    if (!d.ok) console.error(`[mail] sign-in email to ${maskEmail(to)} was NOT sent (from domain ${senderDomain()}): ${d.note}${d.detail ? ` — Resend says: "${d.detail}"` : ''}. ${deliveryHint(d)}`);
  }
  try {
    await db.query(`insert into outbox (to_email, subject, body, kind, status, delivered, attempts, sent_at, last_error, provider_id) values ($1,$2,'','auth',$3,$4,1,$5,$6,$7)`,
      [to, subject, ok ? 'sent' : 'failed', ok, ok ? new Date() : null, note, providerId]);
  } catch (e: any) { console.error('[mail] could not record a sign-in email attempt:', String(e?.message ?? e).slice(0, 120)); }
  return { ok };
}

export type OnGiveUp = (row: { id: number; to_email: string; subject: string; note: string }) => Promise<void>;
export type OutboxRun = { claimed: number; sent: number; retrying: number; failed: number };

/** Send everything that is due. Safe to run concurrently (rows are claimed atomically) and repeatedly. */
export async function processOutbox(db: Db, opts: { limit?: number; onGiveUp?: OnGiveUp } = {}): Promise<OutboxRun> {
  const run: OutboxRun = { claimed: 0, sent: 0, retrying: 0, failed: 0 };
  if (!config.resendKey) return run; // nothing can be delivered: leave rows queued (they are never reported as sent)
  await db.query(`update outbox set status = 'queued', locked_at = null where status = 'sending' and locked_at < now() - interval '2 minutes'`); // a crashed worker's claims

  // A round whose first attempt is too old must NOT be attempted again: the provider may have forgotten the idempotency key, so a retry could duplicate.
  const stale = await db.query<{ id: number; to_email: string; subject: string }>(
    `update outbox set status = 'failed', delivered = false, locked_at = null,
       last_error = 'retry window expired — use Retry in Admin → Outbox to start a fresh attempt'
     where status = 'queued' and kind <> 'auth' and first_attempt_at is not null and first_attempt_at < now() - ($1 || ' seconds')::interval
     returning id, to_email, subject`, [String(RETRY_WINDOW_SECONDS)]);
  for (const s of stale) { run.failed++; if (opts.onGiveUp) await opts.onGiveUp({ ...s, note: 'retry window expired' }).catch(() => {}); }

  const rows = await db.query<{ id: number; to_email: string; subject: string; body: string; attempts: number; retry_round: number }>(
    `update outbox set status = 'sending', locked_at = now(), attempts = attempts + 1, first_attempt_at = coalesce(first_attempt_at, now())
       where id in (select id from outbox where status = 'queued' and kind <> 'auth' and next_attempt_at <= now() order by id limit $1 for update skip locked)
     returning id, to_email, subject, body, attempts, retry_round`, [opts.limit ?? 20]);
  run.claimed = rows.length;
  for (const row of rows) {
    const d = await deliver(row, `creston-outbox-${row.id}-r${row.retry_round}`); // network I/O happens here — outside any transaction, holding no row lock beyond the claim
    if (d.ok) {
      await db.query(`update outbox set status = 'sent', delivered = true, ambiguous = false, sent_at = now(), provider_id = $2, last_error = null, locked_at = null where id = $1`, [row.id, d.id]);
      run.sent++; continue;
    }
    if (d.retryable && row.attempts < MAX_ATTEMPTS) {
      const wait = BACKOFF_SECONDS[Math.min(row.attempts - 1, BACKOFF_SECONDS.length - 1)];
      await db.query(`update outbox set status = 'queued', locked_at = null, ambiguous = $4, last_error = $2, next_attempt_at = now() + ($3 || ' seconds')::interval where id = $1`, [row.id, d.note, String(wait), d.ambiguous]);
      run.retrying++; continue;
    }
    await db.query(`update outbox set status = 'failed', delivered = false, locked_at = null, ambiguous = $3, last_error = $2 where id = $1`, [row.id, d.note, d.ambiguous]);
    run.failed++;
    if (opts.onGiveUp) await opts.onGiveUp({ id: row.id, to_email: row.to_email, subject: row.subject, note: d.note }).catch(() => {});
  }
  return run;
}

export type RetryResult = 'queued' | 'not_retryable' | 'needs_acknowledgement';

/**
 * Put a failed email back in the queue (admin action) as a NEW round with a NEW idempotency key. Sign-in emails are never retried.
 * If the previous failure was ambiguous the email may already have been delivered, so the caller must explicitly accept a possible duplicate.
 */
export async function retryOutbox(db: Q, id: number, opts: { acknowledgeDuplicateRisk?: boolean } = {}): Promise<RetryResult> {
  const row = await db.one<{ ambiguous: boolean }>(`select ambiguous from outbox where id = $1 and status = 'failed' and kind <> 'auth'`, [id]);
  if (!row) return 'not_retryable';
  if (row.ambiguous && !opts.acknowledgeDuplicateRisk) return 'needs_acknowledgement';
  const r = await db.one(
    `update outbox set status = 'queued', attempts = 0, retry_round = retry_round + 1, first_attempt_at = null, ambiguous = false,
       next_attempt_at = now(), locked_at = null, last_error = null where id = $1 and status = 'failed' and kind <> 'auth' returning id`, [id]);
  return r ? 'queued' : 'not_retryable';
}

/** Housekeeping for credentials that have outlived their use. */
export async function purgeStaleAuth(db: Q) {
  await db.query(`delete from auth_codes where created_at < now() - interval '1 day'`);
  await db.query(`delete from sessions where expires_at < now() - interval '1 day'`);
}

/** Background loop: deliver queued mail, and hourly purge stale sign-in records. */
export function startMailWorker(db: Db, everyMs = 15_000, onGiveUp?: OnGiveUp) {
  let lastPurge = 0; let busy = false;
  const tick = async () => {
    if (busy) return; busy = true;
    try {
      await processOutbox(db, { onGiveUp });
      if (Date.now() - lastPurge > 3_600_000) { lastPurge = Date.now(); await purgeStaleAuth(db); }
    } catch (e: any) { console.error('[mail-worker]', String(e?.message ?? e).slice(0, 160)); } finally { busy = false; }
  };
  const t = setInterval(() => { void tick(); }, everyMs); t.unref();
  return () => clearInterval(t);
}
