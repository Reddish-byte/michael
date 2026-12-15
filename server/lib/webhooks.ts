import crypto from 'node:crypto';
import { config } from '../config';
import type { Db } from './db';
import { audit, notifyAdmins } from './audit';
import { verifyLegacyPaystackSignature, verifyPaystackV1, SigDetail, SigFailure } from './paystackSignature';
import { verifyTransaction } from './paystack';
import { applyProviderStatus, settleMock, settleVerified } from './payments';
import { isMembershipEvent, isReversalEvent, processMembershipCharge, processMembershipEvent, processReversalEvent } from './subscriptions';

const MAX_ATTEMPTS = 8;

/**
 * In-memory ring of recent rejected deliveries, for operator diagnostics. It holds header NAMES, the reason, and non-secret facts (the key IDs
 * the sender named, clock difference, unreadable entries), never a header value, signature or secret. It is per process and is lost on restart.
 */
export type RejectedDelivery = { at: string; reason: string; headers: string[]; key_ids?: string[]; skew_seconds?: number; skipped_entries?: number };
export const rejectedDeliveries: RejectedDelivery[] = [];
function noteRejection(reason: string, headers: Record<string, unknown>, detail?: SigDetail) {
  const names = Object.keys(headers).filter((h) => /signature/i.test(h));
  const entry: RejectedDelivery = { at: new Date().toISOString(), reason, headers: names };
  if (detail?.keyIds?.length) entry.key_ids = detail.keyIds.map((k) => k.slice(0, 64));
  if (typeof detail?.skewSeconds === 'number') entry.skew_seconds = detail.skewSeconds;
  if (detail?.skippedEntries) entry.skipped_entries = detail.skippedEntries;
  rejectedDeliveries.unshift(entry); rejectedDeliveries.length = Math.min(rejectedDeliveries.length, 20);
  console.warn(`[webhook] rejected delivery: ${reason}${names.length ? ` (signature headers present: ${names.join(', ')})` : ' (no signature header)'}${entry.skew_seconds != null ? ` (clock difference ${entry.skew_seconds}s)` : ''}`);
}

export type Accepted = { status: number; body: Record<string, unknown>; eventId?: string };

/**
 * Authenticate and durably accept a webhook. Signature is verified over the RAW bytes before anything is trusted.
 * Returns 200 only after the event is stored; processing happens afterwards (and is retried if it fails).
 */
export async function acceptWebhook(db: Db, raw: Buffer, headers: Record<string, string | string[] | undefined>): Promise<Accepted> {
  const v1 = headers['paystack-signature']; const legacy = headers['x-paystack-signature'];
  let scheme: 'v1' | 'legacy';
  if (typeof v1 === 'string' && v1) {
    if (!config.paystackWebhookSecret) { noteRejection('no_secret', headers); return { status: 503, body: { error: 'Webhook signing secret is not configured' } }; }
    const webhookSecrets = [
      config.paystackWebhookSecret,
      config.paystackPreviousWebhookSecret,
    ];

    const r = verifyPaystackV1(raw, v1, webhookSecrets, {
      toleranceSeconds: config.webhookToleranceSeconds,
    });
    if (!r.ok) { const f = r as { reason: SigFailure; detail?: SigDetail }; noteRejection(f.reason, headers, f.detail); return { status: 401, body: { error: 'Invalid signature' } }; }
    scheme = 'v1';
  } else if (typeof legacy === 'string' && legacy) {
    if (!config.acceptLegacySignature) { noteRejection('legacy_signature_only_and_disabled', headers); return { status: 401, body: { error: 'Invalid signature' } }; }
    if (!verifyLegacyPaystackSignature(raw, legacy, config.paystackSecret)) { noteRejection('legacy_mismatch', headers); return { status: 401, body: { error: 'Invalid signature' } }; }
    scheme = 'legacy';
  } else { noteRejection('missing', headers); return { status: 401, body: { error: 'Invalid signature' } }; }

  let evt: any; try { evt = JSON.parse(raw.toString('utf8')); } catch { return { status: 400, body: { error: 'Invalid JSON' } }; }
  if (!evt || typeof evt.event !== 'string') return { status: 400, body: { error: 'Invalid event' } };
  const sha = crypto.createHash('sha256').update(raw).digest('hex');
  // charge.* keep their original id (one per transaction). Subscription/invoice and dispute events can arrive several times for the same
  // object with different content (e.g. invoice.update, a second charge.dispute.resolve), so their id also includes the payload hash: only a
  // byte-identical redelivery is a duplicate. Processing those is idempotent anyway (state is re-read from Paystack).
  const perContent = isMembershipEvent(evt.event) || isReversalEvent(evt.event);
  const eventId = evt.data?.id != null && !perContent ? `${evt.event}:${evt.data.id}` : evt.data?.id != null ? `${evt.event}:${evt.data.id}:${sha.slice(0, 16)}` : `${evt.event}:${sha}`;
  const reference = typeof evt.data?.reference === 'string' ? evt.data.reference : null;
  const row = await db.one<{ id: string }>(
    `insert into webhook_events (provider, provider_event_id, event, reference, payload, signature_scheme, raw_sha256) values ('paystack',$1,$2,$3,$4::jsonb,$5,$6)
     on conflict (provider, provider_event_id) do nothing returning id`, [eventId, evt.event, reference, JSON.stringify(evt), scheme, sha]);
  if (!row) return { status: 200, body: { received: true, duplicate: true }, eventId };
  setImmediate(() => { processWebhookEvent(db, row.id).catch((e) => console.error('[webhook] processing error', e?.message ?? e)); });
  return { status: 200, body: { received: true }, eventId: row.id };
}

/** Claim, verify with Paystack and settle one stored event. Safe to run concurrently / repeatedly. */
export async function processWebhookEvent(db: Db, id: string): Promise<string> {
  const ev = await db.one<any>(
    `update webhook_events set processing_started_at = now(), attempts = attempts + 1 where id = $1 and processed_at is null
       and (processing_started_at is null or processing_started_at < now() - interval '2 minutes') returning *`, [id]);
  if (!ev) return 'skipped';
  // Every attempt is kept as history (outcome or error). Recording it can never break processing.
  const note = async (outcome: string | null, error: string | null) => {
    try { await db.query('insert into webhook_event_attempts (webhook_event_id, attempt, outcome, error) values ($1,$2,$3,$4)', [id, ev.attempts, outcome, error]); }
    catch (e: any) { console.warn('[webhook] could not record the attempt:', e?.message ?? e); }
  };
  const finish = async (outcome: string) => { await db.query('update webhook_events set processed_at = now(), outcome = $2, last_error = null where id = $1', [id, outcome]); await note(outcome, null); return outcome; };
  const retry = async (why: string) => {
    if (ev.attempts >= MAX_ATTEMPTS) {
      await db.query(`update webhook_events set processed_at = now(), outcome = 'gave_up', last_error = $2 where id = $1`, [id, why]);
      await note('gave_up', why);
      await notifyAdmins(db, 'payment', 'A payment webhook could not be processed', `Event ${ev.event} for ${ev.reference ?? 'unknown'} failed ${ev.attempts} times (${why}).`);
      return 'gave_up';
    }
    const delay = Math.min(3600, 15 * 2 ** ev.attempts);
    await db.query(`update webhook_events set processing_started_at = null, next_attempt_at = now() + ($2 || ' seconds')::interval, last_error = $3 where id = $1`, [id, String(delay), why]);
    await note('retry', why);
    // A refund or dispute that keeps failing is surfaced early (after the 3rd attempt), not only when retries are exhausted.
    if (ev.attempts === 3 && isReversalEvent(ev.event)) await notifyAdmins(db, 'payment', 'A membership refund / dispute is waiting on Paystack', `Event ${ev.event} has failed ${ev.attempts} times (${why}). Creston keeps retrying; nothing has been changed for the member yet.`, '/admin/members');
    return 'retry';
  };
  try {
    // Memberships (subscription.* / invoice.*): state is re-read from Paystack; provider errors throw and are retried below.
    if (isMembershipEvent(ev.event)) return await finish(await processMembershipEvent(db, ev.event, ev.payload?.data));
    // Refunds and chargebacks of membership payments (re-read from Paystack). Those of project deposits are ignored, as before.
    if (isReversalEvent(ev.event)) { const o = await processReversalEvent(db, ev.event, ev.payload?.data); return await finish(o.startsWith('ignored_') ? 'ignored' : o); }
    if (!ev.event.startsWith('charge.') || !ev.reference) return await finish('ignored');
    const p = await db.one<any>('select * from payments where reference = $1', [ev.reference]);
    // Not a project payment: it may be a membership first payment or a monthly renewal (verified with Paystack first).
    if (!p) return await finish(await processMembershipCharge(db, ev.event, ev.reference, ev.payload?.data));
    const data = ev.payload?.data ?? {};

    if (p.provider === 'mock') { // development only: a signed event for a mock payment settles via the mock path
      if (config.isProd) return await finish('mock_payment_rejected_in_production');
      if (ev.event !== 'charge.success') return await finish('ignored');
      const r = await settleMock(db, ev.reference); return await finish(r.status);
    }

    // Real payments: never trust the webhook alone — ask Paystack.
    const v = await verifyTransaction(ev.reference);
    if (v.kind === 'error') return await retry(v.message);
    if (v.kind === 'success') {
      if (ev.event === 'charge.success') {
        // the signed payload must agree with what Paystack confirms
        if (data.reference !== v.tx.reference || Number(data.amount) !== v.tx.amount || String(data.currency) !== v.tx.currency) {
          await audit(db, null, 'webhook.payload_disagrees_with_provider', 'payment', p.id, { reference: ev.reference });
          return await finish('payload_disagrees_with_provider');
        }
      }
      const r = await settleVerified(db, ev.reference, { source: 'webhook', tx: v.tx });
      return await finish(r.status);
    }
    await applyProviderStatus(db, ev.reference, v);
    return await finish(`provider_${v.kind}`);
  } catch (e: any) {
    return retry(String(e?.message ?? e).slice(0, 300));
  }
}

export async function processPendingWebhookEvents(db: Db, limit = 20): Promise<number> {
  const due = await db.query<{ id: string }>(`select id from webhook_events where processed_at is null and next_attempt_at <= now() and attempts < $1 order by received_at limit $2`, [MAX_ATTEMPTS + 1, limit]);
  let n = 0; for (const e of due) { const r = await processWebhookEvent(db, e.id); if (r !== 'skipped') n++; }
  return n;
}

/** Background retry loop for events whose processing failed (e.g. Paystack was unreachable). */
export function startWebhookWorker(db: Db, everyMs = 30_000) {
  const t = setInterval(() => { processPendingWebhookEvents(db).catch((e) => console.error('[webhook-worker]', e?.message ?? e)); }, everyMs);
  t.unref(); return () => clearInterval(t);
}
