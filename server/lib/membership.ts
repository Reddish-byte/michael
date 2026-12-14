import type { Q } from './db';
import { HttpError } from './http';
import { audit } from './audit';
import type { AuthUser } from './security';
import { addMonths, refilledBalance, tierById, type Tier, type TierId } from '../../shared/membership';

/**
 * Change tokens. Every balance change happens inside a database transaction that first locks the member's row
 * (`select … for update`), so concurrent requests are serialised, the balance can never go below zero (also a
 * database CHECK), and each change writes exactly one append-only ledger row with the resulting balance.
 */

export type MembershipRow = {
  user_id: string; tier: TierId; token_balance: number; started_at: Date | null; tokens_refreshed_at: Date | null;
  free_management_until: Date | null; source: string; updated_at: Date;
};

type LedgerReason = 'monthly_refill' | 'admin_grant' | 'admin_revoke' | 'spend' | 'refund' | 'subscription_payment';
const MAX_CATCH_UP_MONTHS = 36;

async function writeLedger(q: Q, userId: string, delta: number, balanceAfter: number, reason: LedgerReason, extra: { revisionId?: string; actorId?: string | null; note?: string; membershipPaymentId?: string } = {}) {
  await q.query('insert into change_token_ledger (user_id, delta, balance_after, reason, revision_id, actor_id, note, membership_payment_id) values ($1,$2,$3,$4,$5,$6,$7,$8)',
    [userId, delta, balanceAfter, reason, extra.revisionId ?? null, extra.actorId ?? null, extra.note ?? null, extra.membershipPaymentId ?? null]);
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
    // When the last paid period has ended, the tier falls back to Dot. Tokens already credited are kept.
    if (m.tier !== 'dot') {
      const live = await q.one<{ id: string }>(`select id from membership_subscriptions where user_id = $1 and paid_through > $2 and status in ('active','non_renewing','attention','cancelled','completed') limit 1`, [userId, now]);
      if (!live) {
        m = (await q.one<MembershipRow>(`update memberships set tier = 'dot', updated_at = now() where user_id = $1 returning *`, [userId]))!;
        await q.query(`update membership_subscriptions set status = 'expired', ended_at = coalesce(ended_at, now()), updated_at = now() where user_id = $1 and status in ('non_renewing','cancelled','completed') and (paid_through is null or paid_through <= $2)`, [userId, now]);
        await audit(q, null, 'membership.lapsed', 'user', userId, {});
      }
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
