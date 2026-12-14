import crypto from 'node:crypto';
import { config } from '../config';
import type { Db, Q } from './db';
import { HttpError } from './http';
import { audit, notify, notifyAdmins } from './audit';
import { enqueueMail } from './mail';
import type { AuthUser } from './security';
import { grantSubscriptionPeriod, lockMembership } from './membership';
import {
  disableSubscription, enableSubscription, fetchPlan, fetchSubscription, initializeSubscriptionCheckout, listSubscriptions, ProviderError,
  type ProviderSubscription, type ProviderTx, subscriptionManageLink, txSubscriptionInfo, verifyTransaction,
} from './paystack';
import { addMonths, tierById } from '../../shared/membership';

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
 * Access rule: benefits last until `paid_through`, the end of the last paid month. Cancelling stops renewals but keeps paid time.
 * A failed renewal grants nothing; benefits end at paid_through until a payment succeeds. Tokens already credited stay with the
 * member (as when an administrator moves someone back to Dot).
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
        next_payment_date = coalesce(next_payment_date, $4), card_brand = coalesce($5, card_brand), card_last4 = coalesce($6, card_last4), card_exp_month = coalesce($7, card_exp_month),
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
    const start = s.paid_through && new Date(s.paid_through) > now ? new Date(s.paid_through) : now;
    const end = addMonths(start, 1);
    const receipt = 'RCPT-M' + pay.id.replace(/-/g, '').slice(0, 12).toUpperCase();
    await q.query(`update membership_payments set status = 'paid', paid_at = $2, period_start = $3, period_end = $4, receipt_no = $5 where id = $1`, [pay.id, now, start, end, receipt]);
    await q.query(`update membership_subscriptions set status = 'active', current_period_start = $2, paid_through = $3, last_failure_at = null, last_failure_reason = null,
        card_brand = coalesce($4, card_brand), card_last4 = coalesce($5, card_last4), card_exp_month = coalesce($6, card_exp_month), card_exp_year = coalesce($7, card_exp_year), updated_at = now() where id = $1`,
      [s.id, start, end, info.card?.brand ?? null, info.card?.last4 ?? null, info.card?.exp_month ?? null, info.card?.exp_year ?? null]);
    const tokens = await grantSubscriptionPeriod(q, s.user_id, s.tier, pay.id, { first: false });
    await audit(q, null, 'membership.paid', 'membership_payment', pay.id, { reference: tx.reference, kind: 'renewal', tier: s.tier, amount: tx.amount, tokens, recovered: s.status === 'attention' });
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
  try { return { link: await subscriptionManageLink(s.subscription_code) }; }
  catch { throw new HttpError(503, 'The payment provider could not be reached. Please try again shortly.'); }
}

// ───────────────────────── views

/** What the member sees. Never includes email_token, customer codes or authorization data. */
export async function memberBillingView(q: Q, userId: string) {
  const s = await q.one<any>(`select * from membership_subscriptions where user_id = $1 and status <> 'pending' order by (status in ('active','non_renewing','attention')) desc, created_at desc limit 1`, [userId]);
  const pending = await q.one<any>(`select s.tier, p.reference, p.created_at from membership_subscriptions s join membership_payments p on p.subscription_id = s.id
      where s.user_id = $1 and s.status = 'pending' and p.status = 'pending' order by p.created_at desc limit 1`, [userId]);
  const payments = await q.query<any>(`select kind, tier, amount_kobo, currency, status, reference, receipt_no, period_start, period_end, paid_at, created_at from membership_payments
      where user_id = $1 and status in ('paid','needs_review','failed') order by created_at desc limit 50`, [userId]);
  return {
    subscription: s ? {
      tier: s.tier, tier_name: tierName(s.tier), status: s.status, amount_kobo: Number(s.amount_kobo), currency: s.currency,
      current_period_start: s.current_period_start, paid_through: s.paid_through, next_payment_date: s.status === 'active' ? s.next_payment_date : null,
      benefits_active: !!s.paid_through && new Date(s.paid_through) > new Date(),
      card: s.card_last4 ? { brand: s.card_brand, last4: s.card_last4, exp_month: s.card_exp_month, exp_year: s.card_exp_year } : null,
      card_expiring: !!s.card_expiring_at, last_failure_at: s.last_failure_at, cancel_requested_at: s.cancel_requested_at, ended_at: s.ended_at,
      can_cancel: ['active', 'attention'].includes(s.status), can_resume: s.status === 'non_renewing' && !!s.paid_through && new Date(s.paid_through) > new Date(),
      can_update_card: ['active', 'attention', 'non_renewing'].includes(s.status) && !!s.subscription_code,
      can_restart: s.status === 'attention' || !(s.paid_through && new Date(s.paid_through) > new Date()) && !['active'].includes(s.status),
    } : null,
    pending_checkout: pending ? { tier: pending.tier, reference: pending.reference, started_at: pending.created_at } : null,
    payments: payments.map((p) => ({ ...p, amount_kobo: Number(p.amount_kobo) })),
  };
}

/** Administrator overview. Excludes email tokens and any authorization data. */
export async function adminBillingOverview(db: Db) {
  const subs = await db.query<any>(`select s.id, s.user_id, u.email, u.name, s.tier, s.status, s.amount_kobo, s.currency, s.paid_through, s.next_payment_date, s.current_period_start,
      s.card_brand, s.card_last4, s.card_expiring_at, s.last_failure_at, s.last_failure_reason, s.cancel_requested_at, s.ended_at, s.subscription_code is not null as linked, s.created_at,
      m.token_balance
    from membership_subscriptions s join users u on u.id = s.user_id left join memberships m on m.user_id = s.user_id
    where s.status <> 'pending' or s.created_at > now() - interval '1 day' order by s.created_at desc limit 500`);
  const payments = await db.query<any>(`select p.id, u.email, p.kind, p.tier, p.amount_kobo, p.currency, p.status, p.reference, p.receipt_no, p.period_start, p.period_end, p.paid_at, p.failure_reason, p.created_at
    from membership_payments p join users u on u.id = p.user_id where p.status <> 'pending' or p.created_at > now() - interval '1 day' order by p.created_at desc limit 300`);
  const tokens = await db.query<any>(`select l.delta, l.balance_after, l.created_at, l.note, u.email from change_token_ledger l join users u on u.id = l.user_id
    where l.reason = 'subscription_payment' order by l.created_at desc, l.id desc limit 200`);
  // MRR: what renewing members pay per month, taken from each running subscription's last PAID charge (recorded money, not list prices).
  const mrr = await db.one<{ kobo: number; n: number }>(`select coalesce(sum(last.amount_kobo),0)::bigint as kobo, count(*)::int as n from membership_subscriptions s
    join lateral (select amount_kobo from membership_payments p where p.subscription_id = s.id and p.status = 'paid' order by p.paid_at desc limit 1) last on true
    where s.status = 'active'`);
  const last30 = await db.one<{ kobo: number; n: number }>(`select coalesce(sum(amount_kobo),0)::bigint as kobo, count(*)::int as n from membership_payments where status = 'paid' and paid_at > now() - interval '30 days'`);
  const plans = await membershipPlans();
  return {
    billing: { mode: plans.billing, available: plans.available, test_mode: plans.test_mode, problems: plans.problems, plans: plans.plans },
    mrr_kobo: Number(mrr?.kobo ?? 0), renewing_members: mrr?.n ?? 0, collected_30d_kobo: Number(last30?.kobo ?? 0), payments_30d: last30?.n ?? 0,
    subscriptions: subs.map((s) => ({ ...s, amount_kobo: Number(s.amount_kobo) })),
    failed: subs.filter((s) => s.status === 'attention'),
    cancellations: subs.filter((s) => ['non_renewing', 'cancelled', 'completed'].includes(s.status)),
    payments: payments.map((p) => ({ ...p, amount_kobo: Number(p.amount_kobo) })),
    token_allocations: tokens,
  };
}
