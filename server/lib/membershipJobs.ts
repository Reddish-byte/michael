/**
 * Scheduled membership work, so nothing depends on someone opening a page:
 *  1. Reconcile tiers: members whose paid time + grace has run out (or who are suspended by a dispute) drop to Dot, and members
 *     entitled to a tier get it back — through the same lockMembership() rule the pages use, so the result is identical.
 *  2. Retry stopping renewals at Paystack after a full refund / lost chargeback (stopRenewalsAtProvider).
 *  3. Process due webhook retries and the email outbox (also run by their own timers; repeating them is safe).
 * One run at a time across every process: a lease row (job_leases) is taken with a conditional update, and every run is recorded
 * in job_runs so administrators can see when it last ran and whether the hosting cron is calling it.
 * Triggers: an in-process timer (works while the app is awake) and POST /api/ops/jobs/membership from a cPanel cron job
 * (needed on shared hosting, where an idle app may be stopped and its timers with it).
 */
import { randomUUID } from 'node:crypto';
import type { Db } from './db';
import { BENEFIT_END_SQL, DISPUTE_OPEN_SQL, lockMembership } from './membership';
import { stopRenewalsAtProvider } from './subscriptions';
import { processPendingWebhookEvents } from './webhooks';
import { processOutbox } from './mail';
import { notifyAdmins } from './audit';

export const MEMBERSHIP_JOB = 'membership';
let LEASE_MS = 5 * 60_000;
/** Tests only: a short lease to exercise renewal and expiry. */
export function __setJobLeaseMsForTests(ms: number) { LEASE_MS = ms; }
const BATCH = 200;

export type JobResult = { ran: false; reason: 'locked' } | { ran: true; lease_lost?: boolean; run_id: string; reconciled: number; renewal_stops: Record<string, number>; webhooks: number; mail: number; errors: string[] };

async function takeLease(db: Db, name: string, holder: string) {
  await db.query('insert into job_leases (name) values ($1) on conflict (name) do nothing', [name]);
  const got = await db.one(`update job_leases set holder = $2, locked_until = now() + ($3 || ' milliseconds')::interval
      where name = $1 and (locked_until is null or locked_until < now()) returning name`, [name, holder, String(LEASE_MS)]);
  return !!got;
}

export async function runMembershipJobs(db: Db, trigger: 'timer' | 'cron' | 'admin' | 'test' = 'timer'): Promise<JobResult> {
  const holder = randomUUID();
  if (!(await takeLease(db, MEMBERSHIP_JOB, holder))) return { ran: false, reason: 'locked' };
  const run = (await db.one<{ id: string }>('insert into job_runs (name, trigger) values ($1, $2) returning id', [MEMBERSHIP_JOB, trigger]))!;
  const errors: string[] = [];
  const out = { reconciled: 0, renewal_stops: {} as Record<string, number>, webhooks: 0, mail: 0 };
  // The lease is renewed every third of its length while this run is alive, so a slow run never lets a second one start. If a
  // renewal finds the lease gone (this process stalled past it and another run took over), this run stops before its next step.
  let leaseLost = false;
  const heartbeat = setInterval(() => {
    db.one(`update job_leases set locked_until = now() + ($3 || ' milliseconds')::interval where name = $1 and holder = $2 returning name`, [MEMBERSHIP_JOB, holder, String(LEASE_MS)])
      .then((r) => { if (!r) leaseLost = true; }).catch(() => {});
  }, Math.max(50, Math.floor(LEASE_MS / 3)));
  heartbeat.unref?.();
  const check = async () => {
    if (leaseLost) throw new Error('lease lost — stopped so that two runs never overlap');
    const r = await db.one(`select 1 from job_leases where name = $1 and holder = $2 and locked_until > now()`, [MEMBERSHIP_JOB, holder]);
    if (!r) { leaseLost = true; throw new Error('lease lost — stopped so that two runs never overlap'); }
  };
  try {
    // 1. Members whose stored tier disagrees with what their subscriptions entitle them to right now.
    const users = await db.query<{ user_id: string }>(`select m.user_id from memberships m where m.source = 'subscription' and (
        (m.tier <> 'dot' and not exists (select 1 from membership_subscriptions s where s.user_id = m.user_id
            and s.status in ('active','non_renewing','attention','cancelled','completed') and s.paid_through is not null and ${BENEFIT_END_SQL} > now() and not ${DISPUTE_OPEN_SQL}))
        or (m.tier = 'dot' and exists (select 1 from membership_subscriptions s where s.user_id = m.user_id
            and s.status in ('active','non_renewing','attention','cancelled','completed') and s.paid_through is not null and ${BENEFIT_END_SQL} > now() and not ${DISPUTE_OPEN_SQL})))
      limit ${BATCH}`);
    for (const u of users) {
      await check();
      try { await db.tx(async (q) => { await lockMembership(q, u.user_id); }); out.reconciled++; }
      catch (e: any) { errors.push(`reconcile: ${String(e?.message ?? e).slice(0, 160)}`); }
    }
    // 2. Renewal stops that are due a (re)try.
    const stops = await db.query<{ id: string }>(`select id from membership_subscriptions where renewal_stop_requested_at is not null and renewal_stop_confirmed_at is null
        and not renewal_stop_blocked and (renewal_stop_next_attempt_at is null or renewal_stop_next_attempt_at <= now()) order by renewal_stop_requested_at limit 50`);
    for (const s of stops) {
      await check();
      const r = await stopRenewalsAtProvider(db, s.id).catch((e: any) => { errors.push(`renewal stop: ${String(e?.message ?? e).slice(0, 160)}`); return 'error'; });
      out.renewal_stops[r] = (out.renewal_stops[r] ?? 0) + 1;
    }
    // 3. Due webhook retries and queued email.
    await check();
    try { out.webhooks = await processPendingWebhookEvents(db); } catch (e: any) { errors.push(`webhooks: ${String(e?.message ?? e).slice(0, 160)}`); }
    try { out.mail = (await processOutbox(db, { onGiveUp: async (row) => { await notifyAdmins(db, 'system', 'An email could not be delivered', `"${row.subject}" to ${row.to_email} failed (${row.note}). Retry it from Admin → Outbox once the cause is fixed.`, '/admin/outbox'); } })).sent; } catch (e: any) { errors.push(`mail: ${String(e?.message ?? e).slice(0, 160)}`); }
    await db.query(`delete from job_runs where name = $1 and started_at < now() - interval '90 days'`, [MEMBERSHIP_JOB]);
  } catch (e: any) {
    errors.push(String(e?.message ?? e).slice(0, 300));
  } finally {
    clearInterval(heartbeat);
    await db.query('update job_runs set finished_at = now(), outcome = $2, error = $3 where id = $1', [run.id, JSON.stringify(out), errors.length ? errors.join(' | ').slice(0, 1000) : null]).catch(() => {});
    await db.query('update job_leases set locked_until = null, holder = null where name = $1 and holder = $2', [MEMBERSHIP_JOB, holder]).catch(() => {});
  }
  if (errors.length) {
    // One alert per error streak: only when the previous run was clean.
    const prev = await db.one<{ error: string | null }>(`select error from job_runs where name = $1 and id <> $2 and finished_at is not null order by started_at desc limit 1`, [MEMBERSHIP_JOB, run.id]).catch(() => null);
    if (!prev?.error) await notifyAdmins(db, 'system', 'The scheduled membership job reported errors', errors.join('\n').slice(0, 900), '/admin/members').catch(() => {});
  }
  return { ran: true, run_id: String(run.id), ...out, errors, ...(leaseLost ? { lease_lost: true } : {}) };
}

/** In-process timer. On shared hosting the app can be stopped when idle, so production should also call the cron URL. */
export function startMembershipJobWorker(db: Db, everyMs = 15 * 60_000) {
  const tick = () => { runMembershipJobs(db, 'timer').catch((e) => console.error('[membership-job]', String(e?.message ?? e).slice(0, 200))); };
  const first = setTimeout(tick, 30_000); first.unref();
  const t = setInterval(tick, everyMs); t.unref();
  return () => { clearTimeout(first); clearInterval(t); };
}
