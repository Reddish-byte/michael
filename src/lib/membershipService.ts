import { MEMBERSHIP, type TierId } from '../config/membership';
import { api } from './api';

/**
 * Joining a paid tier. The SERVER decides whether memberships are billed (MEMBERSHIP_BILLING=subscription with
 * Paystack plans configured) or still a waitlist; the page asks /membership/plans and never assumes.
 *  - waitlist: opens the waitlist dialog (nothing is charged);
 *  - subscription: a signed-in client is sent to Paystack's checkout for the monthly plan; anyone else signs in first.
 * Prices in naira come from the Paystack plans themselves, never from the browser.
 */
export type PlanInfo = { tier: 'arc' | 'crest'; amount_kobo: number; currency: 'NGN'; interval: 'monthly' };
/** `failed` = the plans could not be loaded (network, server error, rate limit). It is NOT the waitlist and must never be shown as "not open yet". */
export type Plans = { billing: 'waitlist' | 'subscription'; available: boolean; test_mode?: boolean; failed?: boolean; plans: PlanInfo[] };
let plansCache: Promise<Plans> | null = null;
const FAILED: Plans = { billing: 'waitlist', available: false, failed: true, plans: [] };
export function getPlans(force = false): Promise<Plans> {
  if (!plansCache || force) plansCache = api('/membership/plans').catch(() => { plansCache = null; return FAILED; });
  return plansCache!;
}
export const formatNaira = (kobo: number) => `₦${(kobo / 100).toLocaleString('en-NG', { maximumFractionDigits: 2 })}`;

export type CheckoutOutcome = { kind: 'waitlist'; tier: TierId } | { kind: 'signin'; tier: TierId } | { kind: 'redirect'; url: string } | { kind: 'unavailable'; tier: TierId };

export async function startCheckout(tier: TierId, signedIn: boolean): Promise<CheckoutOutcome> {
  const p = await getPlans(true); // ask again: a click must reflect the server's current state, not a cached failure
  if (p.failed) return { kind: 'unavailable', tier };
  if (p.billing !== 'subscription') {
    window.dispatchEvent(new CustomEvent('membership:waitlist', { detail: { tier } }));
    return { kind: 'waitlist', tier };
  }
  if (!p.available) return { kind: 'unavailable', tier };
  if (!signedIn) { location.assign(`/auth?next=${encodeURIComponent(`/app/membership?join=${tier}`)}`); return { kind: 'signin', tier }; }
  const r = await subscribe(tier as 'arc' | 'crest');
  location.assign(r.authorization_url);
  return { kind: 'redirect', url: r.authorization_url };
}

export const joinWaitlist = (tier: Exclude<TierId, 'dot'>, email?: string, name?: string) =>
  api('/membership/waitlist', { body: { tier, email: email || undefined, name: name || undefined } });

export type MyMembership = {
  tier: TierId; tier_name: string; token_balance: number; tokens_per_month: number; rollover_cap: number;
  started_at: string | null; next_refill_at: string | null; free_management_until: string | null; billing_source?: 'admin' | 'subscription';
  billing?: MemberBilling;
  ledger: { delta: number; balance_after: number; reason: string; revision_id: string | null; created_at: string }[];
};
export const getMyMembership = (): Promise<MyMembership> => api('/membership');

export type SubStatus = 'active' | 'non_renewing' | 'attention' | 'cancelled' | 'completed' | 'expired';
export type MemberBilling = {
  subscription: null | {
    tier: 'arc' | 'crest'; tier_name: string; status: SubStatus; amount_kobo: number; currency: string;
    current_period_start: string | null; paid_through: string | null; next_payment_date: string | null; benefits_active: boolean;
    in_grace?: boolean; grace_until?: string | null; suspended?: boolean; renewal_stop?: 'stopping' | 'stopped' | null; compensation_days?: number;
    card: { brand: string | null; last4: string; exp_month: string | null; exp_year: string | null } | null; card_expiring: boolean;
    last_failure_at: string | null; cancel_requested_at: string | null; ended_at: string | null;
    can_cancel: boolean; can_resume: boolean; can_update_card: boolean; can_restart: boolean;
  };
  pending_checkout: { tier: string; reference: string; started_at: string } | null;
  payments: { kind: 'initial' | 'renewal'; tier: string; amount_kobo: number; currency: string; status: string; reference: string; receipt_no: string | null; period_start: string | null; period_end: string | null; paid_at: string | null; created_at: string;
    refunded_kobo?: number; benefits_revoked_at?: string | null; dispute_status?: 'open' | 'won' | 'lost' | 'unresolved' | null; refund_in_progress?: boolean }[];
};
export const subscribe = (tier: 'arc' | 'crest', restart = false): Promise<{ reference: string; authorization_url: string }> =>
  api('/membership/subscribe', { body: { tier, ...(restart ? { restart: true } : {}) } });
export const verifyMembership = (reference: string): Promise<MyMembership & { result: string }> => api(`/membership/verify?reference=${encodeURIComponent(reference)}`);
export const cancelMembership = (): Promise<{ status: SubStatus }> => api('/membership/cancel', { method: 'POST' });
export const resumeMembership = () => api('/membership/resume', { method: 'POST' });
export const manageLink = (): Promise<{ link: string }> => api('/membership/manage-link', { method: 'POST' });
