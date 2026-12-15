import crypto from 'node:crypto';
import { config } from '../config';
import type { Db, Q } from './db';
import { HttpError } from './http';
import { audit, notify, notifyAdmins } from './audit';
import { enqueueMail } from './mail';
import type { AuthUser } from './security';
import { BENEFIT_END_SQL, DISPUTE_OPEN_SQL, grantSubscriptionPeriod, lockMembership, reverseTokensForPayment } from './membership';
import {
  disableSubscription, enableSubscription, fetchDispute, fetchPlan, fetchSubscription, initializeSubscriptionCheckout, listRefunds, listSubscriptions, ProviderError,
  type ProviderRefund, type ProviderSubscription, type ProviderTx, subscriptionManageLink, txSubscriptionInfo, verifyTransaction,
} from './paystack';
import { addMonths, MEMBERSHIP_GRACE_HOURS, MEMBERSHIP_GRACE_MS, providerDateRelation, renewalPeriod, tierById } from '../../shared/membership';

/**
 * Monthly membership subscriptions (Arc / Crest), billed by Paystack.
 *
 * Money rules (same principles as project deposits in payments.ts):
 *  - A period is granted ONLY after Paystack confirms a successful charge server-side (transaction verify), never because a
 *    browser reached a page or because a webhook payload says so.
 *  - Each Paystack transaction is recorded once (unique provider_transaction_id / reference), and each paid membership payment
 *    credits tokens at most once (unique index on the ledger). Redelivered webhooks are harmless.
 *  - Amount and currency must match the plan recorded when the subscription started; anything else is held for review.
 *
 * Access rule (BENEFIT_END_SQL in membership.ts): benefits last until `paid_through`, the end of the last paid month, plus a grace
 * period of at most 72 hours (`grace_until`) while the subscription is still renewing — so a renewal Paystack charges a few hours
 * late, or a failed renewal that is paid within 72 hours, never drops the member to Dot. The grace period grants no tokens and is
 * never extended: it is always counted from paid_through, which moves only when a payment is verified. Cancelling stops renewals,
 * keeps paid time and forfeits the grace period. Tokens already credited stay with the member.
 *
 * Billing dates: periods are counted from a billing anchor (no month-end drift) and follow Paystack's next_payment_date when it is
 * within 72 hours of ours; a larger disagreement is never applied and is flagged to administrators instead.
 *
 * Refunds and chargebacks (bottom of this file): recorded per Paystack refund / dispute, confirmed with Paystack's API, never deleting
 * history. A full refund or a lost chargeback revokes that payment's period and reverses its tokens with a compensating ledger row
 * (never below zero; spent tokens become a recorded shortfall for review). An open chargeback suspends paid benefits.
 */

export type PaidTier = 'arc' | 'crest';
const LIVE = ['pending', 'active', 'non_renewing', 'attention'];
const PENDING_REUSE_MS = 30 * 60_000;
const isUniqueViolation = (e: any) => e?.code === '23505';
const newRef = () => `MEM-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
const tierName = (t: string) => tierById(t)?.name ?? t;
const naira = (kobo: number) => `NGN ${(kobo / 100).toLocaleString('en-NG', { maximumFractionDigits: 2 })}`;
const day = (d: Date | string | null) => (d ? new Date(d).toUTCString().slice(0, 16) : '—');
const membershipUrl = () => `${config.appUrl}/app/membership`;

// ───────────────────────── plans

export type PlanInfo = { tier: PaidTier; plan_code: string; amount_kobo: number; currency: string; interval: string };
export type PlansState = { billing: 'waitlist' | 'subscription'; available: boolean; test_mode: boolean; plans: PlanInfo[]; problems: string[] };

let planCache: { at: number; key: string; state: PlansState } | null = null;

/** The configured Paystack plans, checked: monthly, NGN, a positive amount. Cached 10 minutes (1 minute after a failure). */
export async function membershipPlans(force = false): Promise<PlansState> {
  const codes = config.membershipPlanCodes;
  const off: PlansState = { billing: 'waitlist', available: false, test_mode: config.paystackTestMode, plans: [], problems: [] };
  if (config.membershipBilling !== 'subscription') return off;
  if (config.paymentMode !== 'paystack') return { ...off, billing: 'subscription', problems: ['Membership subscriptions need PAYMENT_MODE=paystack'] };
  const key = `${codes.arc}|${codes.crest}`;
  if (!force && planCache && planCache.key === key && Date.now() - planCache.at < (planCache.state.available ? 600_000 : 60_000)) return planCache.state;
  const plans: PlanInfo[] = []; const problems: string[] = [];
  for (const tier of ['arc', 'crest'] as const) {
    const code = codes[tier];
    if (!code) { problems.push(`No Paystack plan code is set for ${tierName(tier)} (PAYSTACK_PLAN_${tier.toUpperCase()})`); continue; }
    try {
      const p = await fetchPlan(code);
      if (p.interval !== 'monthly') problems.push(`The ${tierName(tier)} plan (${code}) bills "${p.interval}", not monthly`);
      else if (p.currency !== 'NGN') problems.push(`The ${tierName(tier)} plan (${code}) is in ${p.currency}, not NGN`);
      else if (!Number.isInteger(p.amount) || p.amount <= 0) problems.push(`The ${tierName(tier)} plan (${code}) has no valid amount`);
      else plans.push({ tier, plan_code: p.plan_code, amount_kobo: p.amount, currency: p.currency, interval: p.interval });
    } catch (e: any) {
      problems.push(`Could not load the ${tierName(tier)} plan from Paystack (${e instanceof ProviderError ? e.message : 'request failed'})`);
    }
  }
  const state: PlansState = { billing: 'subscription', available: plans.length === 2 && problems.length === 0, test_mode: config.paystackTestMode, plans, problems };
  planCache = { at: Date.now(), key, state };
  return state;
}
export function __resetPlanCacheForTests() { planCache = null; }

// ───────────────────────── starting a subscription

/**
 * Opens the first-payment checkout for a paid tier. At most one open or running subscription per member (database-enforced).
 * A stale unpaid checkout is reconciled with Paystack before it is replaced, so a payment that actually went through is never lost.
 */
export async function startSubscription(db: Db, user: AuthUser, tier: PaidTier, opts: { replaceAttention?: boolean } = {}) {
  if (user.role !== 'client') throw new HttpError(403, 'Memberships belong to client accounts.');
  const state = await membershipPlans();
  if (state.billing !== 'subscription') throw new HttpError(409, 'Membership payments are not open yet. Join the waitlist instead.');
  const plan = state.plans.find((p) => p.tier === tier);
  if (!state.available || !plan) throw new HttpError(503, 'Membership checkout is temporarily unavailable. Please try again later.');

  const existing = await db.query<any>(`select s.*, (select row_to_json(p) from membership_payments p where p.subscription_id = s.id and p.kind = 'initial' order by p.created_at desc limit 1) as initial
    from membership_subscriptions s where s.user_id = $1 and s.status = any($2) order by s.created_at desc`, [user.id, LIVE]);
  for (const s of existing) {
    if (s.status === 'pending') {
      const p = s.initial;
      const young = p && Date.now() - new Date(p.created_at).getTime() < PENDING_REUSE_MS;
      if (young && p.authorization_url && s.tier === tier && p.status === 'pending') return { reference: p.reference as string, authorization_url: p.authorization_url as string, reused: true };
      if (young && !p?.authorization_url) throw new HttpError(409, 'Your checkout is being prepared. Please try again in a moment.');
      if (p) {
        const r = await confirmInitialPayment(db, p.reference);
        if (r === 'paid' || r === 'already_paid') throw new HttpError(409, 'Your membership payment has already gone through.');
        if (r === 'pending') throw new HttpError(409, 'A membership payment is still in progress. Please wait a moment and refresh.');
        if (r === 'error') throw new HttpError(503, 'Could not confirm your earlier checkout with the payment provider. Please try again shortly.');
      }
      await db.query(`update membership_subscriptions set status = 'expired', ended_at = now(), updated_at = now() where id = $1 and status = 'pending'`, [s.id]);
      continue;
    }
    if (s.status === 'attention' && opts.replaceAttention) { await endAtProvider(db, s, user, 'replaced by a new subscription after a failed renewal'); continue; }
    if (s.status === 'attention') throw new HttpError(409, 'Your last renewal did not go through. Update your card, or restart your membership from your account.');
    throw new HttpError(409, s.status === 'non_renewing'
      ? 'Your membership is cancelled but still paid until the end of this period. Resume it from your account, or wait until it ends to choose another plan.'
      : 'You already have an active membership. Changing plans is not available yet: cancel, then join the other plan once the paid period ends.');
  }

  const reference = newRef();
  let sub: any; let pay: any;
  try {
    ({ sub, pay } = await db.tx(async (q) => {
      const sub = (await q.one<any>(`insert into membership_subscriptions (user_id, tier, status, plan_code, amount_kobo, currency) values ($1,$2,'pending',$3,$4,$5) returning *`,
        [user.id, tier, plan.plan_code, plan.amount_kobo, plan.currency]))!;
      const pay = (await q.one<any>(`insert into membership_payments (user_id, subscription_id, kind, tier, plan_code, amount_kobo, currency, reference) values ($1,$2,'initial',$3,$4,$5,$6,$7) returning *`,
        [user.id, sub.id, tier, plan.plan_code, plan.amount_kobo, plan.currency, reference]))!;
      await audit(q, user, 'membership.checkout', 'membership_subscription', sub.id, { tier, reference });
      return { sub, pay };
    }));
  } catch (e) {
    if (isUniqueViolation(e)) throw new HttpError(409, 'Your checkout is being prepared. Please try again in a moment.');
    throw e;
  }
  try {
    const init = await initializeSubscriptionCheckout({
      email: user.email, planCode: plan.plan_code, amountKobo: plan.amount_kobo, reference,
      callbackUrl: `${config.appUrl}/app/membership/return`,
      metadata: { app: 'creston', purpose: 'membership', user_id: user.id, tier, subscription_id: sub.id,
        custom_fields: [{ display_name: 'Membership', variable_name: 'membership_tier', value: tierName(tier) }] },
    });
    await db.query('update membership_payments set authorization_url = $2 where id = $1', [pay.id, init.authorization_url]);
    return { reference, authorization_url: init.authorization_url, reused: false };
  } catch (e) {
    await db.query(`update membership_payments set status = 'failed', failure_reason = 'checkout initialisation failed' where id = $1 and status = 'pending'`, [pay.id]);
    await db.query(`update membership_subscriptions set status = 'expired', ended_at = now(), updated_at = now() where id = $1 and status = 'pending'`, [sub.id]);
    throw e;
  }
}

// ───────────────────────── first payment

export type ConfirmResult = 'paid' | 'already_paid' | 'pending' | 'failed' | 'abandoned' | 'needs_review' | 'unknown_reference' | 'error';

/** Asks Paystack about a first payment and applies the answer. Used by the return page and by charge.* webhooks. Idempotent. */
export async function confirmInitialPayment(db: Db, reference: string): Promise<ConfirmResult> {
  const p = await db.one<any>('select * from membership_payments where reference = $1', [reference]);
  if (!p) return 'unknown_reference';
  if (p.status === 'paid') return 'already_paid';
  const v = await verifyTransaction(reference);
  if (v.kind === 'error') return 'error';
  if (v.kind === 'success') return activateInitial(db, reference, v.tx);
  if (v.kind === 'pending') return 'pending';
  const status = v.kind === 'abandoned' || v.kind === 'not_found' ? 'abandoned' : 'failed';
  await db.tx(async (q) => {
    const r = await q.one(`update membership_payments set status = $2, failure_reason = $3 where id = $1 and status = 'pending' returning id`, [p.id, status, `provider: ${v.kind}`]);
    if (r) await q.query(`update membership_subscriptions set status = 'expired', ended_at = now(), updated_at = now() where id = $1 and status = 'pending'`, [p.subscription_id]);
  });
  return status;
}

async function holdForReview(q: Q, p: any, why: string, extra: Record<string, unknown> = {}) {
  await q.query(`update membership_payments set status = 'needs_review', failure_reason = $2 where id = $1 and status <> 'paid'`, [p.id, why]);
  await audit(q, null, 'membership.payment_needs_review', 'membership_payment', p.id, { reason: why, reference: p.reference, ...extra });
  await notifyAdmins(q, 'payment', 'Membership payment needs review', `${why}. Reference ${p.reference}. Nothing was granted; refund or reconcile in Paystack.`, '/admin/members');
}

async function activateInitial(db: Db, reference: string, tx: ProviderTx): Promise<ConfirmResult> {
  const out = await db.tx(async (q) => {
    const p = await q.one<any>('select * from membership_payments where reference = $1 for update', [reference]);
    if (!p) return 'unknown_reference' as const;
    if (p.status === 'paid') return 'already_paid' as const;
    const info = txSubscriptionInfo(tx);
    const meta = tx.metadata && typeof tx.metadata === 'object' ? tx.metadata : {};
    const problems: string[] = [];
    if (tx.status !== 'success') problems.push(`status:${tx.status}`);
    if (tx.reference !== p.reference) problems.push('reference');
    if (!Number.isInteger(tx.amount) || tx.amount !== Number(p.amount_kobo)) problems.push('amount');
    if (tx.currency !== p.currency) problems.push('currency');
    if (meta.user_id !== undefined && meta.user_id !== p.user_id) problems.push('metadata');
    if (info.plan_code && info.plan_code !== p.plan_code) problems.push('plan');
    if (problems.length) { await holdForReview(q, p, `payment did not match the membership checkout (${problems.join(', ')})`, { got_amount: tx.amount, got_currency: tx.currency }); return 'needs_review' as const; }
    if (tx.id) {
      const twin = await q.one('select 1 from membership_payments where provider_transaction_id = $1 and id <> $2', [tx.id, p.id]);
      if (twin) { await holdForReview(q, p, 'this Paystack transaction is already recorded on another membership payment'); return 'needs_review' as const; }
    }

    await lockMembership(q, p.user_id); // serialises with every other membership change for this member
    const sub = (await q.one<any>('select * from membership_subscriptions where id = $1 for update', [p.subscription_id]))!;
    const other = await q.one('select 1 from membership_subscriptions where user_id = $1 and id <> $2 and status = any($3)', [p.user_id, sub.id, ['active', 'non_renewing', 'attention']]);
    if (other || !['pending', 'expired'].includes(sub.status)) {
      await holdForReview(q, p, other ? 'the member already has another running membership (possible double charge)' : `the subscription is ${sub.status}`);
      return 'needs_review' as const;
    }
    const now = new Date(); const end = addMonths(now, 1);
    const receipt = 'RCPT-' + p.reference.replace(/^MEM-/, 'M');
    await q.query(`update membership_payments set status = 'paid', paid_at = $2, period_start = $2, period_end = $3, receipt_no = $4, provider_transaction_id = $5, failure_reason = null where id = $1`,
      [p.id, now, end, receipt, tx.id || null]);
    await q.query(`update membership_subscriptions set status = 'active', paystack_customer_code = coalesce($2, paystack_customer_code), current_period_start = $3, paid_through = $4,
        billing_anchor = $3, grace_until = $4::timestamptz + interval '${MEMBERSHIP_GRACE_HOURS} hours', next_payment_date = coalesce(next_payment_date, $4), card_brand = coalesce($5, card_brand), card_last4 = coalesce($6, card_last4), card_exp_month = coalesce($7, card_exp_month),
        card_exp_year = coalesce($8, card_exp_year), ended_at = null, updated_at = now() where id = $1`,
      [sub.id, info.customer_code, now, end, info.card?.brand ?? null, info.card?.last4 ?? null, info.card?.exp_month ?? null, info.card?.exp_year ?? null]);
    const tokens = await grantSubscriptionPeriod(q, p.user_id, sub.tier, p.id, { first: true });
    await audit(q, null, 'membership.paid', 'membership_payment', p.id, { reference, kind: 'initial', tier: sub.tier, amount: p.amount_kobo, tokens });
    const u = (await q.one<{ email: string; name: string | null }>('select email, name from users where id = $1', [p.user_id]))!;
    await notify(q, p.user_id, 'payment', `Welcome to ${tierName(sub.tier)}`, `Your membership is active until ${day(end)} and renews monthly.`, '/app/membership');
    await enqueueMail(q, { to: u.email, subject: `Your Creston ${tierName(sub.tier)} membership is active`, kind: 'client', dedupeKey: `membership-receipt:${p.id}`,
      body: `Thank you. Your ${tierName(sub.tier)} membership is active.\n\nAmount: ${naira(Number(p.amount_kobo))} (monthly)\nPaid until: ${day(end)}\nReceipt: ${receipt}\nChange tokens available: ${tokens}\n\nIt renews automatically each month. You can see your plan, payments and tokens, or cancel renewal, here:\n${membershipUrl()}\n\n— Creston` });
    await notifyAdmins(q, 'payment', `New ${tierName(sub.tier)} member`, `${u.name ?? u.email} · ${naira(Number(p.amount_kobo))}/month`, '/admin/members');
    return 'paid' as const;
  });
  if (out === 'paid') await linkProviderSubscription(db, reference).catch((e) => console.warn('[membership] could not link the Paystack subscription yet:', e?.message ?? e));
  return out;
}

/** After a first payment, find the subscription Paystack created and store its code (subscription.create also does this). */
async function linkProviderSubscription(db: Db, reference: string) {
  const row = await db.one<any>(`select s.* from membership_payments p join membership_subscriptions s on s.id = p.subscription_id where p.reference = $1`, [reference]);
  if (!row || row.subscription_code || !row.paystack_customer_code) return;
  const found = (await listSubscriptions({ customer: row.paystack_customer_code, plan: row.plan_code }))
    .filter((s) => s.status === 'active' || s.status === 'non-renewing' || s.status === 'attention')
    .sort((a, b) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')));
  for (const s of found) {
    const taken = await db.one('select 1 from membership_subscriptions where subscription_code = $1', [s.subscription_code]);
    if (taken) continue;
    await applyProviderSubscription(db, row.id, s, { link: true });
    return;
  }
}

// ───────────────────────── provider state

const PROVIDER_TO_LOCAL: Record<string, string> = { active: 'active', 'non-renewing': 'non_renewing', attention: 'attention', cancelled: 'cancelled', complete: 'completed', completed: 'completed' };

/**
 * Applies Paystack's own view of a subscription (fetched from the API, not taken from a webhook payload) to our row.
 * Never grants time or tokens: only a verified payment does that. Emails go out once per change (deduplicated).
 */
async function applyProviderSubscription(db: Db, subId: string, s: ProviderSubscription, opts: { link?: boolean; failed?: boolean } = {}) {
  await db.tx(async (q) => {
    const row = (await q.one<any>('select * from membership_subscriptions where id = $1', [subId]))!;
    await lockMembership(q, row.user_id);
    const cur = (await q.one<any>('select * from membership_subscriptions where id = $1 for update', [subId]))!;
    if (cur.status === 'expired' && !opts.link) return;
    const mapped = PROVIDER_TO_LOCAL[s.status] ?? null;
    let next = cur.status as string;
    if (opts.failed || mapped === 'attention') next = cur.status === 'pending' ? cur.status : 'attention';
    else if (mapped === 'non_renewing' && ['active', 'attention'].includes(cur.status)) next = 'non_renewing';
    else if ((mapped === 'cancelled' || mapped === 'completed') && cur.status !== 'pending') next = cur.paid_through && new Date(cur.paid_through) > new Date() && cur.status !== 'attention' ? 'non_renewing' : mapped;
    else if (mapped === 'active' && cur.status === 'non_renewing') next = 'active'; // renewals turned back on
    // 'attention' only clears when a renewal payment is verified (see recordRenewal), never on a status string alone.

    await q.query(`update membership_subscriptions set subscription_code = coalesce(subscription_code, $2), email_token = coalesce($3, email_token),
        next_payment_date = coalesce($4, next_payment_date), paystack_customer_code = coalesce(paystack_customer_code, $5),
        card_brand = coalesce($6, card_brand), card_last4 = coalesce($7, card_last4), card_exp_month = coalesce($8, card_exp_month), card_exp_year = coalesce($9, card_exp_year),
        provider_status = $10, status = $11,
        last_failure_at = case when $11 = 'attention' and status <> 'attention' then now() else last_failure_at end,
        last_failure_reason = case when $11 = 'attention' and status <> 'attention' then $12 else last_failure_reason end,
        cancel_requested_at = case when $11 in ('non_renewing','cancelled','completed') then coalesce(cancel_requested_at, now()) else cancel_requested_at end,
        ended_at = case when $11 in ('cancelled','completed') then coalesce(ended_at, now()) else ended_at end, updated_at = now() where id = $1`,
      [subId, s.subscription_code, s.email_token, s.next_payment_date, s.customer_code, s.card?.brand ?? null, s.card?.last4 ?? null, s.card?.exp_month ?? null, s.card?.exp_year ?? null,
        s.status, next, 'The renewal payment did not go through']);

    await alignBillingDate(q, cur, next, s);
    if (next === cur.status) return;
    await audit(q, null, 'membership.status', 'membership_subscription', subId, { from: cur.status, to: next, provider_status: s.status });
    const u = (await q.one<{ email: string; name: string | null }>('select email, name from users where id = $1', [cur.user_id]))!;
    const name = tierName(cur.tier);
    if (next === 'attention') {
      await notify(q, cur.user_id, 'payment', `Your ${name} renewal did not go through`, 'Update your card to keep your membership.', '/app/membership');
      await enqueueMail(q, { to: u.email, subject: `Action needed: your Creston ${name} renewal did not go through`, kind: 'client', dedupeKey: `membership-failed:${subId}:${s.next_payment_date ?? day(new Date())}`,
        body: `We could not take this month's payment for your ${name} membership, so it has not renewed.\n\nNo new change tokens are added until a payment succeeds. Tokens you already have are still yours.\n\nUpdate your card, or restart your membership, here:\n${membershipUrl()}\n\n— Creston` });
      await notifyAdmins(q, 'payment', `Membership renewal failed — ${u.name ?? u.email}`, `${name} · ${naira(Number(cur.amount_kobo))}`, '/admin/members');
    } else if (next === 'non_renewing' || next === 'cancelled' || next === 'completed') {
      if (cur.status === 'non_renewing' && next !== 'non_renewing') return; // already told the member when they cancelled
      if (cur.renewal_stop_requested_at) return; // Creston stopped renewals after a refund / chargeback and sends its own confirmation
      const until = cur.paid_through && new Date(cur.paid_through) > new Date() ? `Your benefits continue until ${day(cur.paid_through)}.` : 'Your paid period has ended.';
      await enqueueMail(q, { to: u.email, subject: `Your Creston ${name} membership will not renew`, kind: 'client', dedupeKey: `membership-cancelled:${subId}`,
        body: `Automatic renewal of your ${name} membership is off, so you will not be charged again.\n\n${until} Tokens you already have stay in your account.\n\nChanged your mind? You can resume from your account before the period ends:\n${membershipUrl()}\n\n— Creston` });
      await notifyAdmins(q, 'payment', `Membership cancelled — ${u.name ?? u.email}`, `${name} · paid until ${day(cur.paid_through)}`, '/admin/members');
    } else if (next === 'active' && cur.status === 'non_renewing') {
      await enqueueMail(q, { to: u.email, subject: `Your Creston ${name} membership will renew again`, kind: 'client', dedupeKey: `membership-resumed:${subId}:${Date.now()}`,
        body: `Automatic renewal is back on for your ${name} membership. The next payment is due ${day(s.next_payment_date ?? cur.paid_through)}.\n\n${membershipUrl()}\n\n— Creston` });
    }
  });
}

/**
 * Billing-date alignment: Paystack's next_payment_date is the billing authority. Within 72 hours of our paid_through, paid_through
 * (and the grace end and billing anchor) follow it; further apart, nothing is changed and administrators are told once per date.
 * Only for a renewing subscription whose last period was not revoked. Never grants tokens.
 */
async function alignBillingDate(q: Q, cur: any, next: string, s: ProviderSubscription) {
  if (next !== 'active' || !cur.paid_through || !s.next_payment_date) return;
  const pt = new Date(cur.paid_through);
  if (cur.grace_until && new Date(cur.grace_until).getTime() <= pt.getTime()) return; // the last period was revoked (refund / chargeback)
  // After a won chargeback, Creston's periods run `compensation_seconds` ahead of Paystack's dates (Paystack's schedule is untouched).
  const P = new Date(new Date(s.next_payment_date).getTime() + Number(cur.compensation_seconds ?? 0) * 1000);
  const rel = providerDateRelation(pt, cur.current_period_start ? new Date(cur.current_period_start) : null, P);
  if (rel === 'align') {
    await q.query(`update membership_subscriptions set paid_through = $2, grace_until = $3, billing_anchor = $2, updated_at = now() where id = $1`, [cur.id, P, new Date(P.getTime() + MEMBERSHIP_GRACE_MS)]);
    await audit(q, null, 'membership.period_aligned', 'membership_subscription', cur.id, { from: pt.toISOString(), to: P.toISOString() });
  } else if (rel === 'mismatch' && (!cur.next_payment_date || new Date(cur.next_payment_date).getTime() !== P.getTime())) {
    await audit(q, null, 'membership.billing_date_mismatch', 'membership_subscription', cur.id, { paid_through: pt.toISOString(), provider_next_payment: P.toISOString() });
    const u = await q.one<{ email: string; name: string | null }>('select email, name from users where id = $1', [cur.user_id]);
    await notifyAdmins(q, 'payment', `Membership billing dates disagree — ${u?.name ?? u?.email ?? cur.user_id}`,
      `Creston has this member paid until ${day(pt)}, but Paystack's next payment date is ${day(P)}. Nothing was changed; check the subscription in Paystack.`, '/admin/members');
  }
}

// ───────────────────────── renewals

/** A verified charge for a membership plan that is not a first payment we started: a monthly renewal. Idempotent per transaction. */
async function recordRenewal(db: Db, tx: ProviderTx): Promise<string> {
  const info = txSubscriptionInfo(tx);
  if (!info.plan_code || !info.customer_code) return 'ignored_not_membership';
  const sub = await db.one<any>(`select * from membership_subscriptions where paystack_customer_code = $1 and plan_code = $2 and status <> 'pending'
      order by (status in ('active','attention','non_renewing')) desc, created_at desc limit 1`, [info.customer_code, info.plan_code]);
  if (!sub) {
    const ours = Object.values(config.membershipPlanCodes).includes(info.plan_code) || !!(await db.one('select 1 from membership_subscriptions where plan_code = $1 limit 1', [info.plan_code]));
    if (!ours) return 'ignored_not_membership';
    await notifyAdmins(db, 'payment', 'Unmatched membership payment', `A ${naira(tx.amount)} charge on plan ${info.plan_code} (reference ${tx.reference}) could not be matched to a member. Nothing was granted.`, '/admin/members');
    return 'membership_unmatched';
  }
  const out = await db.tx(async (q) => {
    await lockMembership(q, sub.user_id);
    const s = (await q.one<any>('select * from membership_subscriptions where id = $1 for update', [sub.id]))!;
    if (tx.id && await q.one('select 1 from membership_payments where provider_transaction_id = $1', [tx.id])) return 'already_recorded';
    if (await q.one('select 1 from membership_payments where reference = $1', [tx.reference])) return 'already_recorded';
    const pay = (await q.one<any>(`insert into membership_payments (user_id, subscription_id, kind, tier, plan_code, amount_kobo, currency, reference, provider_transaction_id)
        values ($1,$2,'renewal',$3,$4,$5,$6,$7,$8) returning *`, [s.user_id, s.id, s.tier, s.plan_code, tx.amount > 0 ? tx.amount : 1, tx.currency || 'NGN', tx.reference, tx.id || null]))!;
    const problems: string[] = [];
    if (!Number.isInteger(tx.amount) || tx.amount !== Number(s.amount_kobo)) problems.push('amount');
    if (tx.currency !== s.currency) problems.push('currency');
    if (problems.length) { await holdForReview(q, pay, `renewal did not match the plan (${problems.join(', ')})`, { got_amount: tx.amount }); return 'needs_review'; }
    if (!['active', 'attention'].includes(s.status)) { await holdForReview(q, pay, `renewal charged on a ${s.status} membership`); return 'needs_review'; }

    const now = new Date();
    // Within the grace period (or early) the new month continues from paid_through; after it, it starts now (no back-dated time).
    const period = renewalPeriod({ paidThrough: s.paid_through ? new Date(s.paid_through) : null, anchor: s.billing_anchor ? new Date(s.billing_anchor) : s.current_period_start ? new Date(s.current_period_start) : null, now });
    const { start, end } = period;
    const receipt = 'RCPT-M' + pay.id.replace(/-/g, '').slice(0, 12).toUpperCase();
    await q.query(`update membership_payments set status = 'paid', paid_at = $2, period_start = $3, period_end = $4, receipt_no = $5 where id = $1`, [pay.id, now, start, end, receipt]);
    // A period that does not continue the previous one (the paid time and grace had run out) restarts the billing base, so any
    // earlier dispute compensation no longer offsets Creston's dates from Paystack's: it is cleared and can never be added again.
    await q.query(`update membership_subscriptions set status = 'active', current_period_start = $2, paid_through = $3, billing_anchor = $8, grace_until = $3::timestamptz + interval '${MEMBERSHIP_GRACE_HOURS} hours',
        compensation_seconds = case when $9 then compensation_seconds else 0 end,
        last_failure_at = null, last_failure_reason = null,
        card_brand = coalesce($4, card_brand), card_last4 = coalesce($5, card_last4), card_exp_month = coalesce($6, card_exp_month), card_exp_year = coalesce($7, card_exp_year), updated_at = now() where id = $1`,
      [s.id, start, end, info.card?.brand ?? null, info.card?.last4 ?? null, info.card?.exp_month ?? null, info.card?.exp_year ?? null, period.anchor, period.continuous]);
    const tokens = await grantSubscriptionPeriod(q, s.user_id, s.tier, pay.id, { first: false });
    await lockMembership(q, s.user_id); // re-applies the benefits rule (an open chargeback keeps paid benefits suspended)
    const lateHours = s.paid_through ? Math.max(0, Math.round((now.getTime() - new Date(s.paid_through).getTime()) / 3_600_000)) : 0;
    await audit(q, null, 'membership.paid', 'membership_payment', pay.id, { reference: tx.reference, kind: 'renewal', tier: s.tier, amount: tx.amount, tokens, recovered: s.status === 'attention',
      late_hours: lateHours, within_grace: period.continuous, period_start: start.toISOString(), period_end: end.toISOString() });
    const u = (await q.one<{ email: string }>('select email from users where id = $1', [s.user_id]))!;
    await enqueueMail(q, { to: u.email, subject: `Creston ${tierName(s.tier)} renewed`, kind: 'client', dedupeKey: `membership-receipt:${pay.id}`,
      body: `Your ${tierName(s.tier)} membership has renewed.\n\nAmount: ${naira(tx.amount)}\nPaid until: ${day(end)}\nReceipt: ${receipt}\nChange tokens available: ${tokens}\n\n${membershipUrl()}\n\n— Creston` });
    return 'paid';
  });
  if (out === 'paid' && sub.subscription_code) await syncSubscription(db, sub.id).catch(() => {});
  return out;
}

async function syncSubscription(db: Db, subId: string) {
  const row = await db.one<any>('select subscription_code from membership_subscriptions where id = $1', [subId]);
  if (!row?.subscription_code) return;
  await applyProviderSubscription(db, subId, await fetchSubscription(row.subscription_code));
}

// ───────────────────────── webhooks

/** Subscription codes mentioned by a subscription.* / invoice.* payload (several places, all optional). */
function subscriptionCodes(data: any): string[] {
  const out = new Set<string>();
  const add = (v: unknown) => { if (typeof v === 'string' && /^SUB_[A-Za-z0-9]+$/.test(v)) out.add(v); };
  const visit = (d: any) => { if (!d || typeof d !== 'object') return; add(d.subscription_code); if (d.subscription && typeof d.subscription === 'object') add(d.subscription.subscription_code); else add(d.subscription); };
  if (Array.isArray(data)) data.forEach(visit); else visit(data);
  return [...out];
}

export const isMembershipEvent = (event: string) => event.startsWith('subscription.') || event.startsWith('invoice.');

/**
 * subscription.create / not_renew / disable / expiring_cards and invoice.create / update / payment_failed.
 * The payload only tells us WHICH subscription to look at; its state is always re-read from Paystack. Provider errors throw
 * (the webhook worker retries later). Unknown subscriptions are ignored.
 */
export async function processMembershipEvent(db: Db, event: string, data: any): Promise<string> {
  if (config.membershipBilling !== 'subscription' && !(await db.one('select 1 from membership_subscriptions limit 1'))) return 'ignored_membership_billing_off';
  const codes = subscriptionCodes(data);
  if (!codes.length) return 'ignored_no_subscription';
  const outcomes: string[] = [];
  for (const code of codes) {
    let row = await db.one<any>('select * from membership_subscriptions where subscription_code = $1', [code]);
    const s = await fetchSubscription(code); // throws ProviderError → retried by the worker
    if (!row && s.customer_code && s.plan_code) {
      row = await db.one<any>(`select * from membership_subscriptions where subscription_code is null and paystack_customer_code = $1 and plan_code = $2 and status in ('active','attention','non_renewing')
          order by created_at desc limit 1`, [s.customer_code, s.plan_code]);
    }
    if (!row) { outcomes.push('ignored_unknown_subscription'); continue; }
    await applyProviderSubscription(db, row.id, s, { link: !row.subscription_code, failed: event === 'invoice.payment_failed' || (event === 'invoice.update' && data?.paid === false && /fail/i.test(String(data?.status ?? ''))) });
    if (event === 'subscription.expiring_cards') await noteExpiringCard(db, row.id);
    outcomes.push('synced');
  }
  return `membership_${outcomes.join(',')}`;
}

async function noteExpiringCard(db: Db, subId: string) {
  await db.tx(async (q) => {
    const s = (await q.one<any>(`update membership_subscriptions set card_expiring_at = now(), updated_at = now() where id = $1 returning *`, [subId]))!;
    const u = (await q.one<{ email: string }>('select email from users where id = $1', [s.user_id]))!;
    const month = new Date().toISOString().slice(0, 7);
    await enqueueMail(q, { to: u.email, subject: 'The card for your Creston membership is about to expire', kind: 'client', dedupeKey: `membership-card-expiring:${subId}:${month}`,
      body: `The card used for your ${tierName(s.tier)} membership expires soon. To keep your membership renewing, update your card here:\n${membershipUrl()}\n\n— Creston` });
    await notify(q, s.user_id, 'payment', 'Your membership card expires soon', 'Update it to keep renewing.', '/app/membership');
  });
}

/**
 * charge.success for a reference that is not a project payment: a first membership payment we started, or a monthly renewal.
 * The transaction is verified with Paystack before anything is recorded. Provider errors throw (retried).
 */
export async function processMembershipCharge(db: Db, event: string, reference: string, data: any): Promise<string> {
  const mine = await db.one<any>('select id from membership_payments where reference = $1', [reference]);
  if (!mine) {
    // Only a charge that names a plan can be a renewal; anything else keeps the previous behaviour (unknown reference, no provider call).
    const plan = data?.plan && typeof data.plan === 'object' ? data.plan.plan_code : data?.plan;
    if (event !== 'charge.success' || typeof plan !== 'string' || !plan) return 'unknown_reference';
  }
  if (mine && event !== 'charge.success') {
    const r = await confirmInitialPayment(db, reference); // a failed/abandoned first payment: record it (never grants anything)
    if (r === 'error') throw new ProviderError('Paystack verification failed');
    return `membership_${r}`;
  }
  if (mine) {
    const r = await confirmInitialPayment(db, reference);
    if (r === 'error') throw new ProviderError('Paystack verification failed');
    return `membership_${r}`;
  }
  const v = await verifyTransaction(reference);
  if (v.kind === 'error') throw new ProviderError(v.message);
  if (v.kind !== 'success') return 'unknown_reference';
  const info = txSubscriptionInfo(v.tx);
  if (!info.plan_code) return 'unknown_reference';
  return `membership_${await recordRenewal(db, v.tx)}`;
}

// ───────────────────────── member actions

async function liveSubscription(q: Q, userId: string) {
  return q.one<any>(`select * from membership_subscriptions where user_id = $1 and status = any($2) order by created_at desc limit 1`, [userId, ['active', 'non_renewing', 'attention']]);
}

/**
 * A paid membership whose Paystack subscription code is not stored yet (Paystack creates the subscription moments after the first
 * charge, and the subscription.create webhook may be late or, on a local copy, never arrive): ask Paystack once more before refusing.
 * Linking uses the same checked path as the return page (customer + plan, codes never taken from the browser). Never throws.
 */
async function withProviderLink(db: Db, s: any) {
  if (!s || s.subscription_code || !s.paystack_customer_code) return s;
  const p = await db.one<{ reference: string }>(`select reference from membership_payments where subscription_id = $1 and status = 'paid' order by paid_at asc limit 1`, [s.id]);
  if (!p) return s;
  await linkProviderSubscription(db, p.reference).catch((e) => console.warn('[membership] could not link the Paystack subscription yet:', e?.message ?? e));
  return (await db.one<any>('select * from membership_subscriptions where id = $1', [s.id])) ?? s;
}

async function endAtProvider(db: Db, s: any, actor: AuthUser, why: string) {
  if (s.subscription_code && s.email_token) {
    try { await disableSubscription(s.subscription_code, s.email_token); }
    catch (e) { throw new HttpError(503, e instanceof ProviderError ? 'The payment provider could not be reached. Nothing was changed; please try again shortly.' : 'Could not update the subscription.'); }
  } else if (s.subscription_code || s.status !== 'attention') {
    throw new HttpError(409, 'Your subscription is still being set up with the payment provider. Please try again in a few minutes.');
  }
  await db.tx(async (q) => {
    await q.query(`update membership_subscriptions set status = 'cancelled', cancel_requested_at = coalesce(cancel_requested_at, now()), ended_at = now(), updated_at = now() where id = $1`, [s.id]);
    await audit(q, actor, 'membership.ended', 'membership_subscription', s.id, { reason: why });
  });
}

/** Stops automatic renewal. Paid time is kept: benefits continue until paid_through. */
export async function cancelSubscription(db: Db, user: AuthUser) {
  const s = await withProviderLink(db, await liveSubscription(db, user.id));
  if (!s || s.status === 'non_renewing') throw new HttpError(409, s ? 'Automatic renewal is already off.' : 'You have no membership to cancel.');
  if (!s.subscription_code || !s.email_token) throw new HttpError(409, 'Your subscription is still being set up with the payment provider. Please try again in a few minutes.');
  try { await disableSubscription(s.subscription_code, s.email_token); }
  catch (e) { throw new HttpError(503, e instanceof ProviderError ? 'The payment provider could not be reached. Your membership was NOT cancelled; please try again shortly.' : 'Could not cancel.'); }
  const paidAhead = s.paid_through && new Date(s.paid_through) > new Date();
  await db.tx(async (q) => {
    await lockMembership(q, user.id);
    await q.query(`update membership_subscriptions set status = $2, cancel_requested_at = now(), ended_at = case when $2 = 'cancelled' then now() else ended_at end, updated_at = now() where id = $1`,
      [s.id, paidAhead && s.status !== 'attention' ? 'non_renewing' : 'cancelled']);
    await audit(q, user, 'membership.cancel', 'membership_subscription', s.id, { paid_through: s.paid_through });
    await enqueueMail(q, { to: user.email, subject: `Your Creston ${tierName(s.tier)} membership will not renew`, kind: 'client', dedupeKey: `membership-cancelled:${s.id}`,
      body: `You turned off automatic renewal for your ${tierName(s.tier)} membership, so you will not be charged again.\n\n${paidAhead ? `Your benefits continue until ${day(s.paid_through)}.` : 'Your paid period has ended.'} Tokens you already have stay in your account.\n\nChanged your mind? Resume before the period ends:\n${membershipUrl()}\n\n— Creston` });
    await notifyAdmins(q, 'payment', `Membership cancelled — ${user.name ?? user.email}`, `${tierName(s.tier)} · paid until ${day(s.paid_through)}`, '/admin/members');
  });
  return { status: paidAhead ? 'non_renewing' : 'cancelled', paid_through: s.paid_through };
}

/** Turns renewal back on before the paid period ends. */
export async function resumeSubscription(db: Db, user: AuthUser) {
  const s = await withProviderLink(db, await liveSubscription(db, user.id));
  if (!s || s.status !== 'non_renewing') throw new HttpError(409, 'There is no cancelled membership to resume.');
  if (s.renewal_stop_requested_at) throw new HttpError(409, 'Renewal was turned off after a refund or a payment dispute, so it cannot be resumed. You can join again once this period ends.');
  if (!s.paid_through || new Date(s.paid_through) <= new Date()) throw new HttpError(409, 'This membership has already ended. Join again from the membership page.');
  if (!s.subscription_code || !s.email_token) throw new HttpError(409, 'Your subscription is still being set up with the payment provider.');
  try { await enableSubscription(s.subscription_code, s.email_token); }
  catch (e) { throw new HttpError(503, e instanceof ProviderError ? 'The payment provider could not be reached. Nothing was changed; please try again shortly.' : 'Could not resume.'); }
  await db.tx(async (q) => {
    await q.query(`update membership_subscriptions set status = 'active', cancel_requested_at = null, ended_at = null, updated_at = now() where id = $1 and status = 'non_renewing'`, [s.id]);
    await audit(q, user, 'membership.resume', 'membership_subscription', s.id, {});
  });
  await syncSubscription(db, s.id).catch(() => {});
  return { status: 'active' };
}

/** A short-lived Paystack page where the member updates the card used for renewals. */
export async function manageLink(db: Db, user: AuthUser) {
  const s = await withProviderLink(db, await liveSubscription(db, user.id));
  if (!s?.subscription_code) throw new HttpError(409, s ? 'Your subscription is still being set up with the payment provider.' : 'You have no membership to manage.');
  if (s.renewal_stop_requested_at) throw new HttpError(409, 'Automatic renewal on this membership is being turned off after a refund or dispute, so the card cannot be changed.');
  try { return { link: await subscriptionManageLink(s.subscription_code) }; }
  catch { throw new HttpError(503, 'The payment provider could not be reached. Please try again shortly.'); }
}

// ───────────────────────── views

/** What the member sees. Never includes email_token, customer codes or authorization data. */
export async function memberBillingView(q: Q, userId: string) {
  const s = await q.one<any>(`select s.*, ${BENEFIT_END_SQL} as benefits_until, ${DISPUTE_OPEN_SQL} as suspended from membership_subscriptions s
      where s.user_id = $1 and s.status <> 'pending' order by (s.status in ('active','non_renewing','attention')) desc, s.created_at desc limit 1`, [userId]);
  const pending = await q.one<any>(`select s.tier, p.reference, p.created_at from membership_subscriptions s join membership_payments p on p.subscription_id = s.id
      where s.user_id = $1 and s.status = 'pending' and p.status = 'pending' order by p.created_at desc limit 1`, [userId]);
  const payments = await q.query<any>(`select p.kind, p.tier, p.amount_kobo, p.currency, p.status, p.reference, p.receipt_no, p.period_start, p.period_end, p.paid_at, p.created_at,
      p.refunded_kobo, p.benefits_revoked_at, (select a.status from membership_payment_adjustments a where a.payment_id = p.id and a.kind = 'dispute' order by a.created_at desc limit 1) as dispute_status,
      exists (select 1 from membership_payment_adjustments a where a.payment_id = p.id and a.kind = 'refund' and a.status in ('pending','processing')) as refund_in_progress
      from membership_payments p where p.user_id = $1 and p.status in ('paid','needs_review','failed') order by p.created_at desc limit 50`, [userId]);
  const now = Date.now();
  const until = s?.benefits_until ? new Date(s.benefits_until).getTime() : 0;
  const benefits = !!s && until > now && !s.suspended;
  const inGrace = benefits && !!s.paid_through && new Date(s.paid_through).getTime() <= now;
  const stopping = !!s?.renewal_stop_requested_at && !s?.renewal_stop_confirmed_at;
  return {
    subscription: s ? {
      tier: s.tier, tier_name: tierName(s.tier), status: s.status, amount_kobo: Number(s.amount_kobo), currency: s.currency,
      current_period_start: s.current_period_start, paid_through: s.paid_through, next_payment_date: s.status === 'active' && !s.renewal_stop_requested_at ? s.next_payment_date : null,
      benefits_active: benefits, in_grace: inGrace, grace_until: inGrace ? s.benefits_until : null, suspended: !!s.suspended,
      renewal_stop: s.renewal_stop_requested_at ? (stopping ? 'stopping' : 'stopped') : null,
      compensation_days: Math.round(Number(s.compensation_seconds ?? 0) / 86_400 * 10) / 10,
      card: s.card_last4 ? { brand: s.card_brand, last4: s.card_last4, exp_month: s.card_exp_month, exp_year: s.card_exp_year } : null,
      card_expiring: !!s.card_expiring_at, last_failure_at: s.last_failure_at, cancel_requested_at: s.cancel_requested_at, ended_at: s.ended_at,
      can_cancel: ['active', 'attention'].includes(s.status) && !s.renewal_stop_requested_at,
      can_resume: s.status === 'non_renewing' && !s.renewal_stop_requested_at && !!s.paid_through && new Date(s.paid_through) > new Date(),
      can_update_card: ['active', 'attention', 'non_renewing'].includes(s.status) && !!s.subscription_code && !s.renewal_stop_requested_at,
      can_restart: s.status === 'attention' || !(s.paid_through && new Date(s.paid_through) > new Date()) && !['active'].includes(s.status),
    } : null,
    pending_checkout: pending ? { tier: pending.tier, reference: pending.reference, started_at: pending.created_at } : null,
    payments: payments.map((p) => ({ ...p, amount_kobo: Number(p.amount_kobo), refunded_kobo: Number(p.refunded_kobo ?? 0) })),
  };
}

/** Administrator overview. Excludes email tokens and any authorization data. */
export async function adminBillingOverview(db: Db) {
  const subs = await db.query<any>(`select s.id, s.user_id, u.email, u.name, s.tier, s.status, s.amount_kobo, s.currency, s.paid_through, s.next_payment_date, s.current_period_start,
      s.card_brand, s.card_last4, s.card_expiring_at, s.last_failure_at, s.last_failure_reason, s.cancel_requested_at, s.ended_at, s.subscription_code is not null as linked, s.created_at,
      s.renewal_stop_requested_at, s.renewal_stop_reason, s.renewal_stop_confirmed_at, s.renewal_stop_attempts, s.renewal_stop_last_error, s.renewal_stop_blocked, s.compensation_seconds,
      ${BENEFIT_END_SQL} as benefits_until, ${DISPUTE_OPEN_SQL} as suspended,
      m.token_balance
    from membership_subscriptions s join users u on u.id = s.user_id left join memberships m on m.user_id = s.user_id
    where s.status <> 'pending' or s.created_at > now() - interval '1 day' order by s.created_at desc limit 500`);
  const payments = await db.query<any>(`select p.id, u.email, p.kind, p.tier, p.amount_kobo, p.currency, p.status, p.reference, p.receipt_no, p.period_start, p.period_end, p.paid_at, p.failure_reason, p.created_at
    from membership_payments p join users u on u.id = p.user_id where p.status <> 'pending' or p.created_at > now() - interval '1 day' order by p.created_at desc limit 300`);
  const tokens = await db.query<any>(`select l.delta, l.balance_after, l.created_at, l.note, u.email from change_token_ledger l join users u on u.id = l.user_id
    where l.reason = 'subscription_payment' order by l.created_at desc, l.id desc limit 200`);
  // MRR: what renewing members pay per month, taken from each running subscription's last PAID charge (recorded money, not list prices).
  // Only subscriptions that will really renew: not ones whose renewal Creston is stopping (or has stopped) after a full refund or a
  // lost chargeback, and never counting a last charge that was refunded in full or charged back. Partial refunds count net.
  const mrr = await db.one<{ kobo: number; n: number }>(`select coalesce(sum(last.amount_kobo - last.refunded_kobo),0)::bigint as kobo, count(*)::int as n from membership_subscriptions s
    join lateral (select amount_kobo, refunded_kobo, benefits_revoked_at from membership_payments p where p.subscription_id = s.id and p.status = 'paid' order by p.paid_at desc limit 1) last on true
    where s.status = 'active' and s.renewal_stop_requested_at is null and last.benefits_revoked_at is null and last.refunded_kobo < last.amount_kobo`);
  // Collected in the last 30 days, net: processed refunds are subtracted and charged-back payments are excluded (listed separately).
  const last30 = await db.one<{ kobo: number; n: number; gross: number; refunded: number; charged_back: number }>(`select
      coalesce(sum(case when coalesce(benefits_revoked_reason,'') <> 'dispute_lost' then amount_kobo - refunded_kobo else 0 end),0)::bigint as kobo,
      count(*) filter (where coalesce(benefits_revoked_reason,'') <> 'dispute_lost' and refunded_kobo < amount_kobo)::int as n,
      coalesce(sum(amount_kobo),0)::bigint as gross,
      coalesce(sum(case when coalesce(benefits_revoked_reason,'') <> 'dispute_lost' then refunded_kobo else 0 end),0)::bigint as refunded,
      coalesce(sum(case when benefits_revoked_reason = 'dispute_lost' then amount_kobo else 0 end),0)::bigint as charged_back
    from membership_payments where status = 'paid' and paid_at > now() - interval '30 days'`);
  const adjustments = await db.query<any>(`select a.id, a.kind, a.status, a.amount_kobo, a.currency, a.provider_status, a.resolution, a.tokens_reversed, a.token_shortfall, a.needs_review, a.review_reason,
      a.reviewed_at, a.review_note, a.resolved_at, a.created_at, a.suspended_at, a.restored_at, a.compensation_seconds, a.reopened_count, a.outcome_source, a.outcome_note, p.reference, p.receipt_no, p.amount_kobo as payment_kobo, p.benefits_revoked_at, u.email, u.name
    from membership_payment_adjustments a join membership_payments p on p.id = a.payment_id join users u on u.id = a.user_id order by a.needs_review desc, a.created_at desc limit 300`);
  const stuck = await db.query<any>(`select e.id, e.event, e.attempts, e.outcome, e.last_error, e.received_at, e.processed_at from webhook_events e
    where (e.event like 'refund.%' or e.event like 'charge.dispute.%' or e.event like 'subscription.%' or e.event like 'invoice.%')
      and ((e.processed_at is null and e.attempts > 0) or e.outcome = 'gave_up') order by e.received_at desc limit 50`);
  const job = await db.one<any>(`select started_at, finished_at, trigger, outcome, error from job_runs where name = 'membership' order by started_at desc limit 1`);
  const lastCron = await db.one<any>(`select started_at from job_runs where name = 'membership' and trigger = 'cron' order by started_at desc limit 1`);
  const plans = await membershipPlans();
  return {
    billing: { mode: plans.billing, available: plans.available, test_mode: plans.test_mode, problems: plans.problems, plans: plans.plans },
    mrr_kobo: Number(mrr?.kobo ?? 0), renewing_members: mrr?.n ?? 0, collected_30d_kobo: Number(last30?.kobo ?? 0), payments_30d: last30?.n ?? 0,
    gross_30d_kobo: Number(last30?.gross ?? 0), refunded_30d_kobo: Number(last30?.refunded ?? 0), charged_back_30d_kobo: Number(last30?.charged_back ?? 0),
    renewal_stops_pending: subs.filter((s) => s.renewal_stop_requested_at && !s.renewal_stop_confirmed_at).length,
    renewal_stops_confirmed: subs.filter((s) => s.renewal_stop_confirmed_at).length,
    subscriptions: subs.map((s) => ({ ...s, amount_kobo: Number(s.amount_kobo) })),
    failed: subs.filter((s) => s.status === 'attention'),
    // Confirmed cancellations and renewals Creston is still turning off at Paystack (shown with their own status).
    cancellations: subs.filter((s) => ['non_renewing', 'cancelled', 'completed'].includes(s.status) || (s.renewal_stop_requested_at && !s.renewal_stop_confirmed_at)),
    payments: payments.map((p) => ({ ...p, amount_kobo: Number(p.amount_kobo) })),
    token_allocations: tokens,
    adjustments: adjustments.map((a) => ({ ...a, amount_kobo: Number(a.amount_kobo), payment_kobo: Number(a.payment_kobo) })),
    stuck_events: stuck,
    renewal_stops: subs.filter((s) => s.renewal_stop_requested_at).map((s) => ({ id: s.id, email: s.email, reason: s.renewal_stop_reason, requested_at: s.renewal_stop_requested_at,
      confirmed_at: s.renewal_stop_confirmed_at, attempts: s.renewal_stop_attempts, last_error: s.renewal_stop_last_error, blocked: s.renewal_stop_blocked })),
    job: { last_run: job ?? null, last_cron_at: lastCron?.started_at ?? null },
    open_disputes: adjustments.filter((a) => a.kind === 'dispute' && ['open', 'unresolved'].includes(a.status)).length,
    needs_review: adjustments.filter((a) => a.needs_review).length,
  };
}

// ───────────────────────── refunds and chargebacks

/** Paystack answered, but its record cannot be tied to a Creston payment with certainty: retried, and never guessed at. */
export class ReversalUnattributed extends ProviderError {}

/** refund.pending / processing / processed / failed and charge.dispute.create / remind / resolve. */
export const isReversalEvent = (event: string) => event.startsWith('refund.') || event.startsWith('charge.dispute.');

const REFUND_STATUS: Record<string, string> = { pending: 'pending', processing: 'processing', processed: 'processed', failed: 'failed' };
const strv = (v: unknown) => (typeof v === 'string' && v ? v : null);
const idv = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? String(v) : typeof v === 'string' && v ? v : null);
const receiptOf = (p: any) => p.receipt_no ?? p.reference;
const days = (seconds: number) => { const d = Math.round(seconds / 8640) / 10; return `${d} day${d === 1 ? '' : 's'}`; };

async function memberOf(q: Q, userId: string) {
  return (await q.one<{ email: string; name: string | null }>('select email, name from users where id = $1', [userId]))!;
}

/** Flags a record for administrator review. Returns false (and changes nothing) when every reason was already recorded. */
async function flagAdjustment(q: Q, id: string, reasons: string[]): Promise<boolean> {
  const cur = await q.one<{ review_reason: string | null; needs_review: boolean }>('select review_reason, needs_review from membership_payment_adjustments where id = $1', [id]);
  const fresh = reasons.filter((r) => !(cur?.needs_review && (cur.review_reason ?? '').includes(r)));
  if (!fresh.length) return false;
  await q.query(`update membership_payment_adjustments set needs_review = true, review_reason = concat_ws('; ', nullif(case when needs_review then review_reason end, ''), $2::text), reviewed_at = null, updated_at = now() where id = $1`,
    [id, fresh.join('; ')]);
  return true;
}

/**
 * Revokes one paid period after a full refund or a lost chargeback. Once per payment (a refund and a lost dispute on the same
 * payment revoke it only once). Reverses the period's tokens (never below zero), ends the paid time at the period's start with no
 * grace period if it was the latest period, and records that renewals must be stopped at Paystack (done after the transaction by
 * stopRenewalsAtProvider, and retried by the membership job until Paystack confirms). Inside db.tx() after lockMembership().
 */
async function revokePeriod(q: Q, p: any, adjustmentId: string, why: 'refund' | 'dispute_lost') {
  const r = await q.one<any>(`update membership_payments set benefits_revoked_at = now(), benefits_revoked_reason = $2 where id = $1 and benefits_revoked_at is null returning *`, [p.id, why]);
  if (!r) return { already: true, reversed: 0, shortfall: 0 };
  const tok = await reverseTokensForPayment(q, p.user_id, p.id, adjustmentId, why === 'refund' ? `Refunded payment ${p.reference}` : `Chargeback lost on payment ${p.reference}`);
  await q.query('update membership_payment_adjustments set tokens_reversed = $2, token_shortfall = $3, updated_at = now() where id = $1', [adjustmentId, tok.reversed, tok.shortfall]);
  if (tok.shortfall > 0) await flagAdjustment(q, adjustmentId, [`${tok.shortfall} of the ${tok.credited} tokens credited by this payment were already spent (tokens from later months are never taken); the balance was not taken below zero`]);
  const sub = (await q.one<any>('select * from membership_subscriptions where id = $1 for update', [p.subscription_id]))!;
  const latest = await q.one<{ id: string }>(`select id from membership_payments where subscription_id = $1 and status = 'paid' and period_end is not null order by period_end desc limit 1`, [sub.id]);
  let periodRevoked = false;
  if (latest?.id === p.id && p.period_start && sub.paid_through && new Date(sub.paid_through) > new Date(p.period_start)) {
    const prev = await q.one<{ period_start: Date }>(`select period_start from membership_payments where subscription_id = $1 and status = 'paid' and benefits_revoked_at is null and period_end <= $2
        order by period_end desc limit 1`, [sub.id, p.period_start]);
    await q.query(`update membership_subscriptions set paid_through = $2, grace_until = $2, current_period_start = $3, updated_at = now() where id = $1`, [sub.id, p.period_start, prev?.period_start ?? null]);
    periodRevoked = true;
  }
  // Stop future renewals (the decision is recorded here; it is only reported as done once Paystack confirms it).
  if (['active', 'attention', 'non_renewing'].includes(sub.status) && !sub.renewal_stop_requested_at) {
    await q.query(`update membership_subscriptions set renewal_stop_requested_at = now(), renewal_stop_reason = $2, renewal_stop_next_attempt_at = now(), updated_at = now() where id = $1`, [sub.id, why]);
  }
  await audit(q, null, 'membership.period_revoked', 'membership_payment', p.id, { reason: why, adjustment: adjustmentId, tokens_reversed: tok.reversed, token_shortfall: tok.shortfall, period_revoked: periodRevoked });
  return { already: false, reversed: tok.reversed, shortfall: tok.shortfall };
}

const STOPPED = new Set(['non-renewing', 'cancelled', 'complete', 'completed']);
const STOP_BACKOFF_MIN = [5, 15, 60, 180, 360, 720];

/**
 * Turns off renewals at Paystack for one subscription that Creston decided to stop (full refund / lost chargeback). Idempotent.
 * Safety: the subscription code, its email token and the customer all come from THIS subscription's row, and Paystack's own record
 * of the code must belong to the same customer and plan before anything is disabled — otherwise it is blocked for an administrator.
 * The subscription is only reported as stopped after Paystack itself reports it as no longer renewing. Failures are retried with
 * backoff by the membership job; administrators are alerted on the first failure and again after five.
 */
export type StopResult = 'stopped' | 'already' | 'retry' | 'blocked' | 'not_requested' | 'busy';
export async function stopRenewalsAtProvider(db: Db, subId: string): Promise<StopResult> {
  const cur0 = await db.one<any>('select renewal_stop_requested_at, renewal_stop_confirmed_at, renewal_stop_blocked from membership_subscriptions where id = $1', [subId]);
  if (!cur0?.renewal_stop_requested_at) return 'not_requested';
  if (cur0.renewal_stop_confirmed_at) return 'already';
  if (cur0.renewal_stop_blocked) return 'blocked';
  // One attempt at a time (webhook, scheduled job, administrator): a short claim on the row. A crashed holder's claim expires.
  const s = await db.one<any>(`update membership_subscriptions set renewal_stop_claimed_until = now() + interval '5 minutes' where id = $1
      and renewal_stop_requested_at is not null and renewal_stop_confirmed_at is null and not renewal_stop_blocked
      and (renewal_stop_claimed_until is null or renewal_stop_claimed_until < now()) returning *`, [subId]);
  if (!s) return 'busy';
  try { return await attemptRenewalStop(db, s); }
  finally { await db.query('update membership_subscriptions set renewal_stop_claimed_until = null where id = $1', [subId]).catch(() => {}); }
}

async function attemptRenewalStop(db: Db, s: any): Promise<StopResult> {
  const subId = s.id as string;
  const fail = async (why: string, blocked = false): Promise<StopResult> => {
    // Never overwrites a confirmation recorded meanwhile.
    const row = await db.one<any>(`update membership_subscriptions set renewal_stop_attempts = renewal_stop_attempts + 1, renewal_stop_last_error = $2, renewal_stop_blocked = $3,
        renewal_stop_next_attempt_at = case when $3 then null else now() + ($4 || ' minutes')::interval end, updated_at = now() where id = $1 and renewal_stop_confirmed_at is null returning *`,
      [subId, why.slice(0, 300), blocked, String(STOP_BACKOFF_MIN[Math.min(s.renewal_stop_attempts, STOP_BACKOFF_MIN.length - 1)])]);
    if (!row) return 'already';
    await audit(db, null, 'membership.renewal_stop_failed', 'membership_subscription', subId, { attempt: row.renewal_stop_attempts, error: why.slice(0, 300), blocked });
    if (blocked || row.renewal_stop_attempts === 1 || row.renewal_stop_attempts === 5) {
      const u = await memberOf(db, s.user_id);
      await notifyAdmins(db, 'payment', `Could not stop membership renewals at Paystack — ${u.name ?? u.email}`,
        `${blocked ? 'Creston will not retry this automatically' : `Attempt ${row.renewal_stop_attempts}; Creston keeps retrying`}: ${why}. Until Paystack confirms, the member may still be charged — check the subscription in the Paystack dashboard.`, '/admin/members');
    }
    return blocked ? 'blocked' : 'retry';
  };
  try {
    s = await withProviderLink(db, s);
    if (!s.subscription_code) return await fail('the subscription is not linked to Paystack yet');
    const before = await fetchSubscription(s.subscription_code);
    // Both sides must be known and equal: a code that cannot be shown to belong to THIS member's customer and plan is never disabled.
    if (!before.customer_code || !s.paystack_customer_code || before.customer_code !== s.paystack_customer_code || !before.plan_code || before.plan_code !== s.plan_code)
      return await fail('Paystack does not report this subscription code under this member’s customer and plan, so nothing was disabled', true);
    if (!STOPPED.has(before.status)) {
      const token = s.email_token ?? before.email_token;
      if (!token) return await fail('no Paystack email token is stored for this subscription');
      await disableSubscription(s.subscription_code, token);
    }
    const after = await fetchSubscription(s.subscription_code);
    if (!STOPPED.has(after.status)) return await fail(`Paystack still reports the subscription as "${after.status}"`);
    await db.tx(async (q) => {
      await lockMembership(q, s.user_id);
      const cur = (await q.one<any>('select * from membership_subscriptions where id = $1 for update', [subId]))!;
      if (cur.renewal_stop_confirmed_at) return;
      const ahead = cur.paid_through && new Date(cur.paid_through) > new Date();
      const next = ['active', 'attention', 'non_renewing'].includes(cur.status) ? (ahead && cur.status !== 'attention' ? 'non_renewing' : 'cancelled') : cur.status;
      await q.query(`update membership_subscriptions set renewal_stop_confirmed_at = now(), renewal_stop_last_error = null, renewal_stop_next_attempt_at = null, provider_status = $3, status = $2,
          cancel_requested_at = coalesce(cancel_requested_at, now()), ended_at = case when $2 = 'cancelled' then coalesce(ended_at, now()) else ended_at end, updated_at = now() where id = $1`, [subId, next, after.status]);
      await audit(q, null, 'membership.renewals_stopped', 'membership_subscription', subId, { reason: cur.renewal_stop_reason, provider_status: after.status, status: next });
      const u = await memberOf(q, cur.user_id);
      await enqueueMail(q, { to: u.email, subject: `Your Creston ${tierName(cur.tier)} membership will not renew`, kind: 'client', dedupeKey: `membership-renewal-stopped:${subId}`,
        body: `Following the ${cur.renewal_stop_reason === 'refund' ? 'refund' : 'payment dispute'} on your ${tierName(cur.tier)} membership, automatic renewal is now off. Paystack has confirmed that your card will not be charged for this membership again.\n\n${ahead ? `Your benefits continue until ${day(cur.paid_through)}.` : 'Your membership has ended.'} You are welcome to join again at any time:\n${membershipUrl()}\n\n— Creston` });
    });
    return 'stopped';
  } catch (e: any) {
    return fail(e instanceof ProviderError ? (/^Paystack\b/.test(e.message) ? e.message : `Paystack: ${e.message}`) : String(e?.message ?? e));
  }
}

/**
 * A refund event. The payload (which has no refund id) only says WHICH transaction to look at: the refunds themselves are read from
 * Paystack's API. Only membership payments are handled; refunds of project deposits keep the existing behaviour (ignored here).
 * Provider errors throw (the webhook worker retries, alerts administrators after 3 failures and again when it gives up).
 */
async function processRefundEvent(db: Db, data: any): Promise<string> {
  const ref = strv(data?.transaction_reference) ?? strv(data?.transaction?.reference);
  if (!ref) return 'ignored_no_reference';
  const pay = await db.one<any>('select * from membership_payments where reference = $1', [ref]);
  if (!pay) return 'ignored_not_membership';
  const listed = await listRefunds(ref);
  if (!listed.length) throw new ProviderError('Paystack does not list a refund for this payment yet');
  // A refund is applied only when Paystack's own record POSITIVELY names this payment (its reference or its transaction id) and
  // nothing in it contradicts that. A refund with no identifiers, or with conflicting ones, is never guessed at.
  const payTx = pay.provider_transaction_id ? String(pay.provider_transaction_id) : null;
  const refunds = listed.filter((r) => {
    const refOk = r.transaction_reference ? r.transaction_reference === ref : null;
    const idOk = r.transaction_id && payTx ? r.transaction_id === payTx : null;
    return (refOk === true || idOk === true) && refOk !== false && idOk !== false;
  });
  if (!refunds.length) {
    if (!(await db.one(`select 1 from audit_logs where action = 'membership.refund_unattributed' and entity_id = $1`, [pay.id]))) {
      await audit(db, null, 'membership.refund_unattributed', 'membership_payment', pay.id, { listed: listed.length });
      const u = await memberOf(db, pay.user_id);
      await notifyAdmins(db, 'payment', `Membership refund could not be matched — ${u.name ?? u.email}`,
        `Paystack listed ${listed.length} refund(s) for ${ref}, but none of them positively names this payment's transaction. Nothing was changed. Check the refund in the Paystack dashboard; Creston keeps re-checking.`, '/admin/members');
    }
    throw new ReversalUnattributed(`Paystack listed ${listed.length} refund(s) for this reference, but none positively names this payment's transaction`);
  }
  const out: string[] = [];
  for (const r of refunds) out.push(await applyRefund(db, pay.id, r));
  await stopRenewalsAtProvider(db, pay.subscription_id).catch(() => {}); // recorded and retried on failure
  return `membership_refund_${out.join(',')}`;
}

async function applyRefund(db: Db, paymentId: string, r: ProviderRefund): Promise<string> {
  return db.tx(async (q) => {
    const userId = (await q.one<{ user_id: string }>('select user_id from membership_payments where id = $1', [paymentId]))!.user_id;
    await lockMembership(q, userId);
    const p = (await q.one<any>('select * from membership_payments where id = $1 for update', [paymentId]))!;
    const mapped = REFUND_STATUS[r.status] ?? null;
    const review: string[] = [];
    if (!mapped) review.push(`Paystack reports an unrecognised refund status "${r.status.slice(0, 40)}"`);
    if (r.currency && r.currency !== p.currency) review.push(`refund currency ${r.currency.slice(0, 8)} differs from the payment (${p.currency})`);
    let a = await q.one<any>(`select * from membership_payment_adjustments where kind = 'refund' and provider_ref = $1 for update`, [r.id]);
    if (a && a.payment_id !== p.id) {
      if (await flagAdjustment(q, a.id, [`Paystack now lists this refund against another payment (${p.reference})`]))
        await notifyAdmins(q, 'payment', 'Membership refund needs review', `Refund ${r.id} is listed against more than one payment. Nothing was changed.`, '/admin/members');
      return 'conflict';
    }
    const prev = a?.status ?? null;
    let st = mapped ?? prev ?? 'pending';
    if (prev === 'processed' && st !== 'processed') { review.push(`Paystack now reports this processed refund as "${r.status.slice(0, 40)}"`); st = 'processed'; }
    if (!a) {
      a = (await q.one<any>(`insert into membership_payment_adjustments (kind, provider_ref, payment_id, user_id, subscription_id, status, amount_kobo, currency, provider_status, outcome_source, resolved_at)
          values ('refund',$1,$2,$3,$4,$5,$6,$7,$8,'paystack', case when $5 in ('processed','failed') then now() end) returning *`,
        [r.id, p.id, p.user_id, p.subscription_id, st, Math.max(0, r.amount), r.currency || p.currency, r.status.slice(0, 40)]))!;
    } else if (prev === st && Number(a.amount_kobo) === r.amount && !review.length) {
      return 'unchanged';
    } else {
      await q.query(`update membership_payment_adjustments set status = $2, amount_kobo = $3, provider_status = $4, resolved_at = case when $2 in ('processed','failed') then coalesce(resolved_at, now()) else resolved_at end, updated_at = now() where id = $1`,
        [a.id, st, Math.max(0, r.amount), r.status.slice(0, 40)]);
    }
    await audit(q, null, 'membership.refund', 'membership_payment', p.id, { refund: r.id, from: prev, to: st, amount: r.amount });
    const u = await memberOf(q, p.user_id); const who = u.name ?? u.email; const name = tierName(p.tier);

    if (st === 'processed' && prev !== 'processed') {
      if (p.status !== 'paid') review.push('refund of a payment Creston never recorded as paid');
      const total = Number((await q.one<{ n: number }>(`select coalesce(sum(amount_kobo),0)::bigint as n from membership_payment_adjustments where payment_id = $1 and kind = 'refund' and status = 'processed'`, [p.id]))!.n);
      await q.query('update membership_payments set refunded_kobo = $2 where id = $1', [p.id, total]);
      if (total > Number(p.amount_kobo)) review.push(`refunds (${naira(total)}) exceed the payment (${naira(Number(p.amount_kobo))})`);
      let outcome = ''; let full = false;
      if (p.status === 'paid' && total >= Number(p.amount_kobo)) {
        full = true;
        const rv = await revokePeriod(q, p, a.id, 'refund');
        outcome = rv.already ? 'The period had already been revoked.' : `The period's benefits were revoked, ${rv.reversed} token(s) reversed${rv.shortfall ? ` (${rv.shortfall} already spent — needs review)` : ''}, and renewals are being stopped at Paystack.`;
      } else if (p.status === 'paid') {
        review.push(`partial refund (${naira(total)} of ${naira(Number(p.amount_kobo))}): membership benefits and tokens were not changed automatically`);
        outcome = 'Partial refund: benefits and tokens were not changed.';
      }
      await notifyAdmins(q, 'payment', `Membership refund processed — ${who}`, `${naira(r.amount)} refunded on ${p.reference}. ${outcome}`, '/admin/members');
      // Customer email: only for a refund Paystack itself reports as processed. No card or Paystack identifiers.
      if (p.status === 'paid') await enqueueMail(q, { to: u.email, subject: `Your Creston ${name} refund has been processed`, kind: 'client', dedupeKey: `membership-refund:${a.id}:processed`,
        body: `Paystack has processed a refund of ${naira(r.amount)} for your ${name} membership payment (receipt ${receiptOf(p)}). Depending on your bank, it can take a few working days to appear on your statement.\n\n${full
          ? `Because the payment was refunded in full, the membership period it paid for has ended, along with the change tokens it added that you had not used. We are also turning off automatic renewal; you will receive a separate confirmation once Paystack confirms it.`
          : 'This was a partial refund. Your membership is unchanged for now; Creston will contact you if anything else needs to change.'}\n\n${membershipUrl()}\n\n— Creston` });
    } else if (st === 'failed' && prev !== 'failed') {
      await notifyAdmins(q, 'payment', `Membership refund failed — ${who}`, `Paystack reports the refund of ${naira(r.amount)} on ${p.reference} as failed. Nothing was changed in Creston.`, '/admin/members');
    }
    if (await flagAdjustment(q, a.id, review)) await notifyAdmins(q, 'payment', `Membership refund needs review — ${who}`, `${p.reference}: ${review.join('; ')}.`, '/admin/members');
    await lockMembership(q, p.user_id); // applies the tier rule after any revocation
    return st;
  });
}

/**
 * A chargeback (dispute) event. The dispute is re-read from Paystack; the payload only says which dispute.
 *  - Paystack reports it as not resolved → open: the subscription's paid benefits (tier and token spending) are suspended.
 *  - Paystack reports it as resolved → unresolved: STILL suspended. Paystack's "resolution" records the merchant's response
 *    ("merchant-accepted" / "declined"), and a declined dispute can be reopened by the bank (pre-arbitration), so Creston does not
 *    infer the final outcome from it. An administrator records won / lost from the Paystack dashboard (recordDisputeOutcome).
 * A won or lost outcome is never changed by a later event. Disputes on project deposits keep the existing behaviour (ignored here).
 */
async function processDisputeEvent(db: Db, data: any): Promise<string> {
  const id = idv(data?.id);
  if (!id) {
    await notifyAdmins(db, 'payment', 'A chargeback event without a dispute id', 'Paystack sent a charge.dispute event that names no dispute, so Creston cannot look it up. Check recent disputes in the Paystack dashboard.', '/admin/members');
    return 'dispute_unidentified';
  }
  const hintRef = strv(data?.transaction?.reference); const hintTx = idv(data?.transaction?.id);
  const hinted = (hintRef && await db.one<any>('select id from membership_payments where reference = $1', [hintRef]))
    || (hintTx && await db.one<any>('select id from membership_payments where provider_transaction_id = $1', [hintTx]));
  const known = await db.one(`select 1 from membership_payment_adjustments where kind = 'dispute' and provider_ref = $1`, [id]);
  // A dispute that the payload itself ties to a project deposit keeps the existing behaviour (ignored here) without a lookup.
  if (!hinted && !known && hintRef && await db.one('select 1 from payments where reference = $1', [hintRef])) return 'ignored_not_membership';
  // Otherwise — including a payload that does not say which transaction it is about — Paystack's own record decides.
  const d = await fetchDispute(id); // authoritative; throws → retried
  const pay = (d.transaction_reference && await db.one<any>('select * from membership_payments where reference = $1', [d.transaction_reference]))
    || (d.transaction_id && await db.one<any>('select * from membership_payments where provider_transaction_id = $1', [d.transaction_id]));
  if (!pay) {
    if (d.transaction_reference && await db.one('select 1 from payments where reference = $1', [d.transaction_reference])) return 'ignored_not_membership';
    // Neither a membership payment nor a known deposit: flagged once per dispute, never ignored silently.
    if (!(await db.one(`select 1 from audit_logs where action = 'membership.dispute_unattributed' and entity_id = $1`, [id]))) {
      await audit(db, null, 'membership.dispute_unattributed', 'paystack_dispute', id, { status: d.status, has_reference: !!d.transaction_reference, has_transaction_id: !!d.transaction_id });
      await notifyAdmins(db, 'payment', 'A chargeback could not be matched to a payment',
        `Paystack dispute ${id} (${d.status}) does not identify a transaction Creston knows. Nothing was changed. Find it in the Paystack dashboard: if it concerns a membership, contact the member and record it by hand.`, '/admin/members');
    }
    return 'dispute_unattributed';
  }
  const resolved = d.status === 'resolved' || !!d.resolution;
  return db.tx(async (q) => {
    await lockMembership(q, pay.user_id);
    const p = (await q.one<any>('select * from membership_payments where id = $1 for update', [pay.id]))!;
    let a = await q.one<any>(`select * from membership_payment_adjustments where kind = 'dispute' and provider_ref = $1 for update`, [id]);
    const prev = a?.status ?? null;
    if (a && a.payment_id !== p.id) {
      if (await flagAdjustment(q, a.id, [`Paystack now links this dispute to another payment (${p.reference})`]))
        await notifyAdmins(q, 'payment', 'Membership dispute needs review', `Dispute ${id} is linked to more than one payment. Nothing was changed.`, '/admin/members');
      return 'membership_dispute_conflict';
    }
    const providerStatus = `${d.status}${d.resolution ? `/${d.resolution}` : ''}`.slice(0, 80);
    const review: string[] = [];
    let st = resolved ? 'unresolved' : 'open';
    let reopened = false;
    if (prev === 'won' && !resolved) { // the bank reopened a dispute Creston had won: benefits are suspended again
      st = 'open'; reopened = true;
    } else if (prev === 'won' || prev === 'lost') { // otherwise a recorded outcome is not changed by a later event
      if (providerStatus !== a.provider_status) review.push(`after the outcome was recorded as ${prev}, Paystack now reports "${providerStatus}"`);
      st = prev;
    } else if (prev === 'unresolved' && !resolved) st = 'unresolved'; // stays with the administrator once Paystack has reported a resolution
    if (st === 'unresolved') review.push(`Paystack reports the dispute as "${providerStatus}"${d.refund_amount != null ? ` (refund amount ${naira(d.refund_amount)} of ${naira(Number(p.amount_kobo))})` : ''}. Check the outcome in the Paystack dashboard and record it`);
    if (!a) {
      a = (await q.one<any>(`insert into membership_payment_adjustments (kind, provider_ref, payment_id, user_id, subscription_id, status, amount_kobo, currency, provider_status, resolution, suspended_at)
          values ('dispute',$1,$2,$3,$4,$5,$6,$7,$8,$9, now()) returning *`,
        [id, p.id, p.user_id, p.subscription_id, st, Math.max(0, d.refund_amount ?? Number(p.amount_kobo)), d.currency ?? p.currency, providerStatus, d.resolution]))!;
    } else if (prev === st && a.provider_status === providerStatus) {
      return `membership_dispute_unchanged`;
    } else if (reopened) {
      a = (await q.one<any>(`update membership_payment_adjustments set status = 'open', provider_status = $2, resolution = $3, suspended_at = now(), reopened_count = reopened_count + 1,
          resolved_at = null, needs_review = false, updated_at = now() where id = $1 returning *`, [a.id, providerStatus, d.resolution]))!;
    } else {
      await q.query(`update membership_payment_adjustments set status = $2, provider_status = $3, resolution = coalesce($4, resolution), updated_at = now() where id = $1`, [a.id, st, providerStatus, d.resolution]);
    }
    await audit(q, null, 'membership.dispute', 'membership_payment', p.id, { dispute: id, from: prev, to: st, provider_status: providerStatus });
    const u = await memberOf(q, p.user_id); const who = u.name ?? u.email; const name = tierName(p.tier);
    if (!prev) {
      await notifyAdmins(q, 'payment', `Chargeback opened on a membership payment — ${who}`, `${p.reference} (${naira(Number(p.amount_kobo))}). The member's paid benefits and token spending are suspended until the dispute is resolved. Respond in the Paystack dashboard, then record the outcome on the Members page.`, '/admin/members');
      await enqueueMail(q, { to: u.email, subject: `Your Creston ${name} membership benefits are paused`, kind: 'client', dedupeKey: `membership-dispute:${a.id}:open`,
        body: `Your bank has opened a dispute (chargeback) on your ${name} membership payment of ${naira(Number(p.amount_kobo))} (receipt ${receiptOf(p)}).\n\nWhile the dispute is open, your membership benefits — your plan and the use of change tokens — are paused. Your tokens are kept, and your projects and change quotations are not affected.\n\nWe will email you when the dispute has been decided. If you did not mean to dispute this payment, contact your bank or reply to this email.\n\n— Creston` });
    }
    if (reopened) {
      await notifyAdmins(q, 'payment', `Chargeback REOPENED on a membership payment — ${who}`, `${p.reference}: the dispute you recorded as won is open again at Paystack ("${providerStatus}"). The member's paid benefits are suspended again until you record the new outcome. Time already given back is kept; only the new suspension is counted if it is won again.`, '/admin/members');
      await enqueueMail(q, { to: u.email, subject: `Your Creston ${name} membership benefits are paused again`, kind: 'client', dedupeKey: `membership-dispute:${a.id}:reopen:${a.reopened_count}`,
        body: `The dispute about your ${name} membership payment (receipt ${receiptOf(p)}) has been reopened by your bank.\n\nWhile it is open, your membership benefits — your plan and the use of change tokens — are paused again. Your tokens are kept, and your projects and change quotations are not affected.\n\nWe will email you when it has been decided.\n\n— Creston` });
    }
    if (st === 'unresolved' && prev !== 'unresolved') await notifyAdmins(q, 'payment', `Membership dispute needs an outcome — ${who}`, `${p.reference}: Paystack reports "${providerStatus}". Benefits stay suspended until you record the outcome on the Members page.`, '/admin/members');
    if (await flagAdjustment(q, a.id, review) && st !== 'unresolved') await notifyAdmins(q, 'payment', `Membership dispute needs review — ${who}`, `${p.reference}: ${review.join('; ')}.`, '/admin/members');
    await lockMembership(q, p.user_id); // suspends the tier under the benefits rule
    return `membership_dispute_${reopened ? 'reopened' : st}`;
  });
}

/**
 * Administrator: records the final outcome of a chargeback, as shown in the Paystack dashboard.
 *  - won: Paystack is asked first that the payment still stands (successful, same amount). Benefits are restored, and the paid time
 *    lost while they were suspended is given back: exactly the overlap of the suspension with paid time, counted once even across
 *    several disputes. Creston's dates move; Paystack's billing schedule is not touched, so no extra charge can result.
 *  - lost: the period is revoked like a full refund and renewals are stopped at Paystack.
 * Emails the member once per outcome. Idempotent: a final outcome cannot be recorded twice or changed.
 */
export async function recordDisputeOutcome(db: Db, id: string, outcome: 'won' | 'lost', note: string, actor: AuthUser) {
  const a0 = await db.one<any>(`select a.*, p.reference, p.amount_kobo as pay_kobo from membership_payment_adjustments a join membership_payments p on p.id = a.payment_id where a.id = $1 and a.kind = 'dispute'`, [id]);
  if (!a0) throw new HttpError(404, 'Not found');
  if (a0.status === outcome) return { status: outcome, already: true };
  if (a0.status === 'won' || a0.status === 'lost') throw new HttpError(409, `This dispute is already recorded as ${a0.status}.`);
  if (outcome === 'won') {
    const v = await verifyTransaction(a0.reference);
    if (v.kind === 'error') throw new HttpError(503, 'The payment provider could not be reached. Nothing was changed; please try again shortly.');
    if (v.kind !== 'success' || v.tx.amount !== Number(a0.pay_kobo)) throw new HttpError(409, `Paystack reports this payment as ${v.kind === 'success' ? 'a different amount' : `"${v.kind}"`}, so it cannot be recorded as won.`);
  }
  const res = await db.tx(async (q) => {
    await lockMembership(q, a0.user_id);
    const a = (await q.one<any>('select * from membership_payment_adjustments where id = $1 for update', [id]))!;
    if (a.status === 'won' || a.status === 'lost') return { status: a.status, already: true };
    const p = (await q.one<any>('select * from membership_payments where id = $1 for update', [a.payment_id]))!;
    await q.query(`update membership_payment_adjustments set status = $2, outcome_source = 'admin', outcome_set_by = $3, outcome_note = $4, resolved_at = now(),
        needs_review = false, reviewed_at = now(), reviewed_by = $3, review_note = coalesce(review_note, $4), updated_at = now() where id = $1`, [id, outcome, actor.id, note]);
    const u = await memberOf(q, p.user_id); const name = tierName(p.tier);
    let comp = 0;
    if (outcome === 'won') {
      comp = await compensateSuspension(q, a, p);
      await q.query('update membership_payment_adjustments set restored_at = now(), compensation_seconds = compensation_seconds + $2 where id = $1', [id, comp]);
      await lockMembership(q, p.user_id); // restores the tier if paid time remains
      const sub = (await q.one<any>(`select s.*, ${BENEFIT_END_SQL} > now() and not ${DISPUTE_OPEN_SQL} as benefits from membership_subscriptions s where s.id = $1`, [p.subscription_id]))!;
      await enqueueMail(q, { to: u.email, subject: `Your Creston ${name} membership benefits are restored`, kind: 'client', dedupeKey: `membership-dispute:${id}:won:${a.reopened_count ?? 0}`,
        body: `The dispute on your ${name} membership payment (receipt ${receiptOf(p)}) has been closed, and the payment stands.\n\n${sub.benefits
          ? `Your membership benefits are active again${comp > 0 ? `, and the ${days(comp)} they were paused have been added back: your paid time now runs until ${day(sub.paid_through)}` : ''}.`
          : `Your paid period has ended, so there are no paid benefits to restore${comp > 0 ? `; the ${days(comp)} they were paused were added back but have also passed` : ''}.`} Your change tokens were kept throughout.\n\n${membershipUrl()}\n\n— Creston` });
    } else {
      const rv = await revokePeriod(q, p, id, 'dispute_lost');
      await enqueueMail(q, { to: u.email, subject: `Update on the dispute about your Creston ${name} payment`, kind: 'client', dedupeKey: `membership-dispute:${id}:lost`,
        body: `The dispute on your ${name} membership payment (receipt ${receiptOf(p)}) has been closed, and the payment has been returned to you through your bank.\n\nThe membership period it paid for has ended${rv.reversed ? ', along with the change tokens it added that you had not used' : ''}. We are also turning off automatic renewal; you will receive a separate confirmation once Paystack confirms it.\n\n${membershipUrl()}\n\n— Creston` });
    }
    await audit(q, actor, 'membership.dispute_outcome', 'membership_payment', p.id, { dispute: a.provider_ref, outcome, note, compensation_seconds: comp, paystack_status: a.provider_status });
    await notifyAdmins(q, 'payment', `Membership dispute recorded as ${outcome} — ${u.name ?? u.email}`, `${p.reference}${comp ? ` · ${days(comp)} of paid time given back` : ''} · by ${actor.email}`, '/admin/members');
    return { status: outcome, already: false, compensation_seconds: comp, subscription_id: p.subscription_id };
  });
  if (!res.already && outcome === 'lost') await stopRenewalsAtProvider(db, (res as any).subscription_id).catch(() => {});
  return res;
}

/**
 * Gives back paid time lost to a suspension that ended in the member's favour. Lost time = the part of the suspension that fell
 * inside paid time, and never time already given back for an overlapping dispute (suspension_compensated_to only moves forward).
 * The paid period is extended by exactly that; if the paid time ran out during the suspension, the remainder starts now.
 * Creston's periods then run ahead of Paystack's schedule by the same amount (compensation_seconds), which billing-date alignment
 * takes into account; Paystack is not called. Returns the seconds given back. Inside db.tx() after lockMembership().
 */
async function compensateSuspension(q: Q, a: any, p: any): Promise<number> {
  const sub = (await q.one<any>('select * from membership_subscriptions where id = $1 for update', [p.subscription_id]))!;
  if (!sub.paid_through || !a.suspended_at) return 0;
  const s1 = Date.now(); const pt = new Date(sub.paid_through).getTime();
  const s0 = Math.max(new Date(a.suspended_at).getTime(), sub.suspension_compensated_to ? new Date(sub.suspension_compensated_to).getTime() : 0);
  const lost = Math.max(0, Math.min(s1, pt) - s0);
  await q.query('update membership_subscriptions set suspension_compensated_to = greatest(coalesce(suspension_compensated_to, $2), $2), updated_at = now() where id = $1', [sub.id, new Date(s1)]);
  if (lost < 1000) return 0;
  const newEnd = Math.max(pt, s1) + lost; const shift = newEnd - pt;
  const status = sub.status === 'expired' ? 'cancelled' : sub.status; // a cancelled membership that lapsed during the suspension gets its time back
  await q.query(`update membership_subscriptions set paid_through = $2, status = $3,
      grace_until = case when grace_until is not null and grace_until <= paid_through then $2 else $2::timestamptz + interval '${MEMBERSHIP_GRACE_HOURS} hours' end,
      billing_anchor = case when billing_anchor is null then null else billing_anchor + ($4 || ' milliseconds')::interval end,
      compensation_seconds = compensation_seconds + $5, updated_at = now() where id = $1`,
    [sub.id, new Date(newEnd), status, String(shift), Math.round(shift / 1000)]);
  await audit(q, null, 'membership.dispute_compensated', 'membership_subscription', sub.id, { dispute: a.provider_ref, suspended_from: new Date(s0).toISOString(), suspended_to: new Date(s1).toISOString(),
    lost_seconds: Math.round(lost / 1000), paid_through_before: new Date(pt).toISOString(), paid_through_after: new Date(newEnd).toISOString() });
  return Math.round(lost / 1000);
}

export async function processReversalEvent(db: Db, event: string, data: any): Promise<string> {
  return event.startsWith('refund.') ? processRefundEvent(db, data) : processDisputeEvent(db, data);
}

/** Admin: ask Paystack again about one refund or dispute record (same checked path as the webhook). */
export async function recheckAdjustment(db: Db, id: string) {
  const a = await db.one<any>(`select a.*, p.reference from membership_payment_adjustments a join membership_payments p on p.id = a.payment_id where a.id = $1`, [id]);
  if (!a) throw new HttpError(404, 'Not found');
  try {
    return { outcome: a.kind === 'refund' ? await processRefundEvent(db, { transaction_reference: a.reference }) : await processDisputeEvent(db, { id: a.provider_ref, transaction: { reference: a.reference } }) };
  } catch (e) {
    if (e instanceof ReversalUnattributed) throw new HttpError(409, `${e.message}. Nothing was changed; check it in the Paystack dashboard.`);
    if (e instanceof ProviderError) throw new HttpError(503, 'The payment provider could not be reached. Nothing was changed; please try again shortly.');
    throw e;
  }
}

/** Admin: records that a flagged refund / dispute (for example a token shortfall) has been reviewed. Changes no benefits or tokens. */
export async function reviewAdjustment(db: Db, id: string, note: string, actor: AuthUser) {
  return db.tx(async (q) => {
    const cur = await q.one<any>('select kind, status from membership_payment_adjustments where id = $1', [id]);
    if (!cur) throw new HttpError(404, 'Not found');
    if (cur.kind === 'dispute' && ['open', 'unresolved'].includes(cur.status)) throw new HttpError(409, 'Record the dispute outcome instead: marking it reviewed would leave the member suspended.');
    const a = (await q.one<any>(`update membership_payment_adjustments set needs_review = false, reviewed_at = now(), reviewed_by = $2, review_note = $3, updated_at = now() where id = $1 returning id, kind, status`, [id, actor.id, note]))!;
    await audit(q, actor, 'membership.adjustment_reviewed', 'membership_adjustment', id, { note });
    return a;
  });
}

/** Admin: retry stopping renewals at Paystack now (also clears a block once the administrator has checked the subscription). */
export async function retryRenewalStop(db: Db, subId: string, actor: AuthUser) {
  const s = await db.one<any>('select id from membership_subscriptions where id = $1 and renewal_stop_requested_at is not null', [subId]);
  if (!s) throw new HttpError(404, 'Not found');
  await db.query('update membership_subscriptions set renewal_stop_blocked = false, renewal_stop_next_attempt_at = now() where id = $1 and renewal_stop_confirmed_at is null', [subId]);
  await audit(db, actor, 'membership.renewal_stop_retry', 'membership_subscription', subId, {});
  return { result: await stopRenewalsAtProvider(db, subId) };
}
