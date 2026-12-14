import { MEMBERSHIP, type TierId } from '../config/membership';
import { api } from './api';

/**
 * Joining a paid tier. Today Creston takes no membership payments (MEMBERSHIP.billing === 'waitlist'), so
 * startCheckout() opens the waitlist dialog. When subscriptions are introduced, only this function (and a
 * server endpoint) change: the tiers, the cards and the portal stay as they are.
 */
export type CheckoutOutcome = { kind: 'waitlist'; tier: TierId };

export function startCheckout(tier: TierId): CheckoutOutcome {
  if (MEMBERSHIP.billing === 'waitlist') {
    window.dispatchEvent(new CustomEvent('membership:waitlist', { detail: { tier } }));
    return { kind: 'waitlist', tier };
  }
  // Future: create a provider checkout on the server and redirect to it. Deliberately not implemented yet.
  throw new Error('Membership billing is not available yet.');
}

export const joinWaitlist = (tier: Exclude<TierId, 'dot'>, email?: string, name?: string) =>
  api('/membership/waitlist', { body: { tier, email: email || undefined, name: name || undefined } });

export type MyMembership = {
  tier: TierId; tier_name: string; token_balance: number; tokens_per_month: number; rollover_cap: number;
  started_at: string | null; next_refill_at: string | null; free_management_until: string | null;
  ledger: { delta: number; balance_after: number; reason: string; revision_id: string | null; created_at: string }[];
};
export const getMyMembership = (): Promise<MyMembership> => api('/membership');
