import type { Q } from './db';
import { HttpError } from './http';
import { audit, notifyAdmins } from './audit';
import type { AuthUser } from './security';
import { addMonths, MEMBERSHIP_GRACE_HOURS, refilledBalance, tierById, type Tier, type TierId } from '../../shared/membership';

/**
 * Change tokens. Every balance change happens inside a database transaction that first locks the member's row
 * (`select … for update`), so concurrent requests are serialised, the balance can never go below zero (also a
 * database CHECK), and each change writes exactly one append-only ledger row with the resulting balance.
 */

export type MembershipRow = {
  user_id: string; tier: TierId; token_balance: number; started_at: Date | null; tokens_refreshed_at: Date | null;
  free_management_until: Date | null; source: string; updated_at: Date;
};

type LedgerReason = 'monthly_refill' | 'admin_grant' | 'admin_revoke' | 'spend' | 'refund' | 'subscription_payment' | 'payment_reversal';
const MAX_CATCH_UP_MONTHS = 36;

async function writeLedger(q: Q, userId: string, delta: number, balanceAfter: number, reason: LedgerReason, extra: { revisionId?: string; actorId?: string | null; note?: string; membershipPaymentId?: string; adjustmentId?: string } = {}) {
  await q.query('insert into change_token_ledger (user_id, delta, balance_after, reason, revision_id, actor_id, note, membership_payment_id, membership_adjustment_id) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
    [userId, delta, balanceAfter, reason, extra.revisionId ?? null, extra.actorId ?? null, extra.note ?? null, extra.membershipPaymentId ?? null, extra.adjustmentId ?? null]);
}

/**
 * The single benefits rule for subscription members (also used by the billing views):
 *  - active / attention: until grace_until (at most 72 hours after paid_through; never stored beyond that);
 *  - non_renewing / cancelled / completed: until paid_through (cancelling forfeits the grace period);
 *  - never while a chargeback on one of the subscription's payments is open or unresolved.
 */
export const BENEFIT_END_SQL = `(case when s.status in ('active','attention') then coalesce(s.grace_until, s.paid_through + interval '${MEMBERSHIP_GRACE_HOURS} hours') else s.paid_through end)`;
export const DISPUTE_OPEN_SQL = `exists (select 1 from membership_payment_adjustments a where a.subscription_id = s.id and a.kind = 'dispute' and a.status in ('open','unresolved'))`;

/** The tier a subscription member is entitled to right now, or null. */
export async function entitledSubscription(q: Q, userId: string, now = new Date()) {
  return q.one<{ id: string; tier: TierId; status: string; paid_through: Date | null }>(`select s.id, s.tier, s.status, s.paid_through from membership_subscriptions s
      where s.user_id = $1 and s.status in ('active','non_renewing','attention','cancelled','completed') and s.paid_through is not null
        and ${BENEFIT_END_SQL} > $2 and not ${DISPUTE_OPEN_SQL} order by s.paid_through desc limit 1`, [userId, now]);
}

/** True while one of the member's membership payments is under an open (or unresolved) chargeback: paid benefits are suspended. */
export async function hasOpenDispute(q: Q, userId: string) {
  return !!(await q.one(`select 1 from membership_payment_adjustments where user_id = $1 and kind = 'dispute' and status in ('open','unresolved') limit 1`, [userId]));
}

/**
 * Locks (creating if needed) the member's row and applies any monthly refills that have fallen due.
 * MUST be called inside db.tx(). Refills are catch-up only: one per whole month since tokens_refreshed_at.
 */
export async function lockMembership(q: Q, userId: string, now = new Date()): Promise<MembershipRow> {
  await q.query('insert into memberships (user_id) values ($1) on conflict (user_id) do nothing', [userId]);
  let m = (await q.one<MembershipRow>('select * from memberships where user_id = $1 for update', [userId]))!;
  if (m.source === 'subscription') {
    // Paid by subscription: tokens come only from verified payments (grantSubscriptionPeriod), never from the calendar.
    // The tier follows the benefits rule (BENEFIT_END_SQL): it falls back to Dot when the paid period and any grace period have
    // ended, or while a chargeback is open, and comes back when a dispute is won. Tokens already credited are kept.
    const ent = await entitledSubscription(q, userId, now);
    if (!ent && m.tier !== 'dot') {
      m = (await q.one<MembershipRow>(`update memberships set tier = 'dot', updated_at = now() where user_id = $1 returning *`, [userId]))!;
      await q.query(`update membership_subscriptions set status = 'expired', ended_at = coalesce(ended_at, now()), updated_at = now() where user_id = $1 and status in ('non_renewing','cancelled','completed') and (paid_through is null or paid_through <= $2)`, [userId, now]);
      const overdue = await q.one<any>(`select s.id, s.status, s.tier, (s.grace_until is not null and s.grace_until <= s.paid_through) as revoked from membership_subscriptions s
          where s.user_id = $1 and s.status in ('active','attention') order by s.created_at desc limit 1`, [userId]);
      const why = (await hasOpenDispute(q, userId)) ? 'dispute_open' : overdue?.revoked ? 'payment_revoked' : overdue ? 'grace_expired' : 'period_ended';
      await audit(q, null, 'membership.lapsed', 'user', userId, { reason: why });
      if (why === 'grace_expired') {
        const u = await q.one<{ email: string; name: string | null }>('select email, name from users where id = $1', [userId]);
        await notifyAdmins(q, 'payment', `Membership lapsed after the ${MEMBERSHIP_GRACE_HOURS}-hour grace period — ${u?.name ?? u?.email ?? userId}`,
          overdue.status === 'attention' ? 'The renewal payment failed and no successful payment arrived within the grace period. The member is now on Dot.'
            : 'Paystack has not charged the renewal within the grace period. The member is now on Dot; check the subscription in Paystack.', '/admin/members');
      }
    } else if (ent && m.tier !== ent.tier) {
      m = (await q.one<MembershipRow>(`update memberships set tier = $2, updated_at = now() where user_id = $1 returning *`, [userId, ent.tier]))!;
      await audit(q, null, 'membership.restored', 'user', userId, { tier: ent.tier, subscription: ent.id });
    }
    return m;
  }
  const tier = tierById(m.tier);
  if (!tier || tier.changeTokensPerMonth <= 0 || !m.tokens_refreshed_at) return m;
  let balance = m.token_balance; let at = new Date(m.tokens_refreshed_at); let changed = false;
  for (let i = 0; i < MAX_CATCH_UP_MONTHS; i++) {
    const next = addMonths(at, 1);
    if (next > now) break;
    const after = refilledBalance(balance, tier);
    if (after !== balance) await writeLedger(q, userId, after - balance, after, 'monthly_refill', { note: `${tier.name} monthly tokens` });
    balance = after; at = next; changed = true;
  }
  if (!changed) return m;
  return (await q.one<MembershipRow>('update memberships set token_balance = $2, tokens_refreshed_at = $3, updated_at = now() where user_id = $1 returning *', [userId, balance, at]))!;
}

export function nextRefillAt(m: Pick<MembershipRow, 'tier' | 'tokens_refreshed_at'>): Date | null {
  const tier = tierById(m.tier);
  return tier && tier.changeTokensPerMonth > 0 && m.tokens_refreshed_at ? addMonths(new Date(m.tokens_refreshed_at), 1) : null;
}

/** What the member themselves may see (no actor ids or internal notes from the ledger). */
export async function membershipView(q: Q, m: MembershipRow) {
  const tier = tierById(m.tier) as Tier;
  const ledger = await q.query<any>('select delta, balance_after, reason, revision_id, created_at from change_token_ledger where user_id = $1 order by created_at desc, id desc limit 20', [m.user_id]);
  return {
    tier: m.tier, tier_name: tier.name, token_balance: m.token_balance, tokens_per_month: tier.changeTokensPerMonth, rollover_cap: tier.tokenRolloverCap,
    started_at: m.started_at, next_refill_at: m.source === 'subscription' ? null : nextRefillAt(m), free_management_until: m.free_management_until, billing_source: m.source,
    ledger: ledger.map((l) => ({ delta: l.delta, balance_after: l.balance_after, reason: l.reason, revision_id: l.revision_id, created_at: l.created_at })),
  };
}

/** Takes one token for a revision request. Inside db.tx(); throws 409 when the balance is zero. */
export async function spendToken(q: Q, userId: string, revisionId: string) {
  await lockMembership(q, userId);
  // Paused only when the dispute affects the subscription the member is relying on now: a dispute on an old subscription does not
  // block tokens while another, undisputed subscription is currently entitled.
  if (await hasOpenDispute(q, userId) && !(await entitledSubscription(q, userId))) throw new HttpError(409, 'Your membership benefits, including change tokens, are paused while a payment dispute is open. Send the request without a token and it will be handled through a change quotation as usual.');
  const r = await q.one<{ token_balance: number }>('update memberships set token_balance = token_balance - 1, updated_at = now() where user_id = $1 and token_balance >= 1 returning token_balance', [userId]);
  if (!r) throw new HttpError(409, 'You have no change tokens available. Send the request without a token and it will be handled through a change quotation as usual.');
  await writeLedger(q, userId, -1, r.token_balance, 'spend', { revisionId, actorId: userId });
  return r.token_balance;
}

/**
 * Returns the token spent on a revision request (it was declined, or turned out to be new work that is quoted instead).
 * Idempotent: only a revision currently marked 'spent' is refunded, and the database allows one refund per revision.
 * Inside db.tx(). Returns true if a token was returned.
 */
export async function refundTokenForRevision(q: Q, revisionId: string, actor: AuthUser | null, why: string): Promise<boolean> {
  const rv = await q.one<{ user_id: string }>(`update revision_requests set change_token = 'refunded' where id = $1 and change_token = 'spent' returning user_id`, [revisionId]);
  if (!rv) return false;
  await lockMembership(q, rv.user_id);
  const r = (await q.one<{ token_balance: number }>('update memberships set token_balance = token_balance + 1, updated_at = now() where user_id = $1 returning token_balance', [rv.user_id]))!;
  await writeLedger(q, rv.user_id, 1, r.token_balance, 'refund', { revisionId, actorId: actor?.id ?? null, note: why });
  await audit(q, actor, 'change_token.refund', 'revision', revisionId, { user: rv.user_id, reason: why });
  return true;
}

/** Admin: set a member's tier. Moving onto a paid tier starts it now and credits the first month's tokens. */
export async function setTier(q: Q, userId: string, tierId: TierId, actor: AuthUser) {
  const m = await lockMembership(q, userId);
  const billed = await q.one(`select 1 from membership_subscriptions where user_id = $1 and status in ('pending','active','non_renewing','attention') and (status <> 'non_renewing' or paid_through > now())`, [userId]);
  if (billed) throw new HttpError(409, 'This member pays by subscription, so their tier follows their payments. Ask them to cancel first, or adjust tokens instead.');
  const tier = tierById(tierId)!;
  if (m.tier === tierId) return m;
  const now = new Date();
  let balance = m.token_balance;
  const paid = tier.changeTokensPerMonth > 0;
  if (paid) {
    const after = refilledBalance(balance, tier);
    if (after !== balance) await writeLedger(q, userId, after - balance, after, 'monthly_refill', { actorId: actor.id, note: `${tier.name} first month` });
    balance = after;
  }
  const freeUntil = tier.freeManagementMonths ? addMonths(now, tier.freeManagementMonths) : null;
  const row = (await q.one<MembershipRow>(`update memberships set tier = $2, token_balance = $3, started_at = $4, tokens_refreshed_at = $5,
      free_management_until = coalesce($6::timestamptz, free_management_until), source = 'admin', updated_at = now() where user_id = $1 returning *`,
    [userId, tierId, balance, paid ? now : null, paid ? now : null, freeUntil]))!;
  // Moving back to Dot keeps any tokens already held (they were earned); an admin can remove them explicitly.
  await audit(q, actor, 'membership.tier', 'user', userId, { from: m.tier, to: tierId });
  return row;
}

/** Admin: grant (+) or remove (−) tokens with a reason. Removal can never take the balance below zero. */
export async function adjustTokens(q: Q, userId: string, delta: number, note: string, actor: AuthUser) {
  await lockMembership(q, userId);
  const r = await q.one<{ token_balance: number }>('update memberships set token_balance = token_balance + $2, updated_at = now() where user_id = $1 and token_balance + $2 >= 0 returning token_balance', [userId, delta]);
  if (!r) throw new HttpError(409, 'That would take the balance below zero.');
  await writeLedger(q, userId, delta, r.token_balance, delta > 0 ? 'admin_grant' : 'admin_revoke', { actorId: actor.id, note });
  await audit(q, actor, 'change_token.adjust', 'user', userId, { delta, note });
  return r.token_balance;
}

/**
 * One PAID subscription period: sets the member's tier and credits that month's tokens (rollover cap applies), linked to the
 * membership payment. Inside db.tx(), called only after the payment is verified and marked paid in the same transaction.
 * The database allows one credit per membership payment, so this can never double-grant.
 */
export async function grantSubscriptionPeriod(q: Q, userId: string, tierId: TierId, membershipPaymentId: string, opts: { first: boolean }) {
  const m = await lockMembership(q, userId);
  const tier = tierById(tierId)!;
  const after = refilledBalance(m.token_balance, tier);
  if (after !== m.token_balance) await writeLedger(q, userId, after - m.token_balance, after, 'subscription_payment', { membershipPaymentId, note: `${tier.name} ${opts.first ? 'first month' : 'monthly tokens'}` });
  const now = new Date();
  const freeUntil = opts.first && tier.freeManagementMonths && !m.free_management_until ? addMonths(now, tier.freeManagementMonths) : null;
  await q.query(`update memberships set tier = $2, token_balance = $3, started_at = case when tier = $2 and started_at is not null then started_at else $4 end,
      tokens_refreshed_at = $4, free_management_until = coalesce($5::timestamptz, free_management_until), source = 'subscription', updated_at = now() where user_id = $1`,
    [userId, tierId, after, now, freeUntil]);
  if (m.tier !== tierId) await audit(q, null, 'membership.tier', 'user', userId, { from: m.tier, to: tierId, source: 'subscription' });
  return after;
}

/**
 * Undoes the token credit of one membership payment after a full refund or a lost chargeback, with a compensating
 * 'payment_reversal' ledger row linked to the refund / dispute record. Inside db.tx(), after lockMembership().
 * Never takes the balance below zero: tokens from the period that were already spent are recorded as a shortfall for an
 * administrator to review (the spending history is kept as it is). Returns what was reversed and the shortfall.
 */
export async function reverseTokensForPayment(q: Q, userId: string, membershipPaymentId: string, adjustmentId: string, note: string): Promise<{ credited: number; reversed: number; shortfall: number }> {
  const credit = await q.one<{ n: number; last_id: string | null }>(`select coalesce(sum(delta),0)::int as n, max(id) as last_id from change_token_ledger where membership_payment_id = $1 and reason = 'subscription_payment'`, [membershipPaymentId]);
  const credited = Math.max(0, Number(credit?.n ?? 0));
  if (credited === 0 || !credit?.last_id) return { credited: 0, reversed: 0, shortfall: 0 };
  // Only tokens of THIS paid period are reversed. Tokens are treated as spent oldest-first, so every token added after this
  // payment's credit (later paid months, administrator grants, returned spends) is assumed to still be in the balance and is
  // never taken: unused-from-this-period = balance − tokens added later, between 0 and what this payment credited.
  const later = await q.one<{ n: number }>(`select coalesce(sum(delta),0)::int as n from change_token_ledger where user_id = $1 and id > $2 and delta > 0`, [userId, credit.last_id]);
  const m = (await q.one<{ token_balance: number }>('select token_balance from memberships where user_id = $1', [userId]))!;
  const reversed = Math.min(credited, Math.max(0, m.token_balance - Math.max(0, Number(later?.n ?? 0))));
  if (reversed > 0) {
    const r = (await q.one<{ token_balance: number }>('update memberships set token_balance = token_balance - $2, updated_at = now() where user_id = $1 and token_balance >= $2 returning token_balance', [userId, reversed]))!;
    await writeLedger(q, userId, -reversed, r.token_balance, 'payment_reversal', { adjustmentId, note });
  }
  return { credited, reversed, shortfall: credited - reversed };
}
