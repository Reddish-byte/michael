/**
 * Creston membership: Dot / Arc / Crest. THE single source of truth for every price, token number and perk.
 * Both the website (src/config/membership.ts re-exports this) and the server (token refills, caps) read it,
 * so changing a number here changes it everywhere. The perks are PROPOSALS for the owner to confirm.
 *
 * Billing is NOT live: Arc and Crest are waitlist-only until subscriptions are introduced (see `billing`).
 */
export type TierId = 'dot' | 'arc' | 'crest';

export type Tier = {
  id: TierId;
  name: string;
  tagline: string;
  priceUSD: number;
  changeTokensPerMonth: number;
  /** Unused tokens roll over, but the balance never refills past this total. */
  tokenRolloverCap: number;
  buildDiscountPct: number;
  freeManagementMonths?: number;
  featured?: boolean;
  perks: string[];
};

export const MEMBERSHIP = {
  baseCurrency: 'USD' as const,
  /**
   * How joining works today. 'waitlist' = no payment is taken; visitors register interest and Creston contacts them.
   * A future 'subscription' mode will plug a payment provider into startCheckout() without changing the tiers.
   */
  billing: 'waitlist' as 'waitlist' | 'subscription',
  tiers: [
    {
      id: 'dot',
      name: 'Dot',
      tagline: 'Where every Creston site starts.',
      priceUSD: 0,
      changeTokensPerMonth: 0,
      tokenRolloverCap: 0,
      buildDiscountPct: 0,
      perks: [
        'Get a website built at standard Creston prices',
        'Full ordering flow: guided brief, custom quote, client portal',
        'Changes after launch are quoted per request',
        'Email support',
      ],
    },
    {
      id: 'arc',
      name: 'Arc',
      tagline: 'For sites that keep moving.',
      priceUSD: 15,
      changeTokensPerMonth: 2,
      tokenRolloverCap: 4,
      buildDiscountPct: 10,
      perks: [
        '2 change tokens every month',
        'Unused tokens roll over (hold up to 4)',
        '10% off new Creston builds',
        'Priority queue: your changes start before standard requests',
        'Monthly site health check: speed, uptime, broken links',
        // 'Direct WhatsApp support line' is withheld until Creston has an official WhatsApp business contact (see src/config/social.ts).
      ],
    },
    {
      id: 'crest',
      name: 'Crest',
      tagline: 'Creston runs it with you.',
      priceUSD: 50,
      changeTokensPerMonth: 5,
      tokenRolloverCap: 10,
      buildDiscountPct: 20,
      freeManagementMonths: 1,
      featured: true,
      perks: [
        '5 change tokens every month',
        'Your first month of full website management, free',
        'Unused tokens roll over (hold up to 10)',
        '20% off new Creston builds',
        'Fastest turnaround: front of the queue',
        'Monthly analytics report in plain English',
        'Quarterly strategy call with Creston',
        'Early access to new Creston features (3D, animations)',
        'Optional removal of the "Built by Creston" footer credit',
      ],
    },
  ] as Tier[],
  changeToken: {
    definition:
      'One change token covers one change request: for example updating text or images, changing colours or fonts, or adding or editing one section on an existing page.',
    notCovered:
      'New pages, new features, integrations and redesigns are quoted separately or cost several tokens, agreed with Creston before work starts.',
  },
};

export const TIER_IDS: TierId[] = ['dot', 'arc', 'crest'];
export const tierById = (id: string): Tier | undefined => MEMBERSHIP.tiers.find((t) => t.id === id);

/** Monthly refill rule: add this month's tokens but never exceed the rollover cap (a balance already above it is kept). */
export function refilledBalance(balance: number, tier: Tier): number {
  if (tier.changeTokensPerMonth <= 0) return balance;
  return Math.max(balance, Math.min(balance + tier.changeTokensPerMonth, tier.tokenRolloverCap));
}

/** Same calendar day next month, clamped to the month's last day (31 Jan → 28/29 Feb). UTC. */
export function addMonths(d: Date, n: number): Date {
  const y = d.getUTCFullYear(), m = d.getUTCMonth() + n;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(d.getUTCDate(), last), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()));
}

// ───────────────────────── billing dates (all UTC; no local-time arithmetic anywhere)

/** How long a running subscription keeps its benefits after the paid period ends while a renewal is late or has failed. */
export const MEMBERSHIP_GRACE_HOURS = 72;
export const MEMBERSHIP_GRACE_MS = MEMBERSHIP_GRACE_HOURS * 3_600_000;
const MIN_PERIOD_MS = 7 * 86_400_000;

/**
 * The first billing date after `after` counted from the billing anchor (anchor + k months, clamped to each month's last day),
 * at least 7 days later. Counting from the anchor (not from the previous end) avoids month-end drift: an anchor of 31 Jan gives
 * 28/29 Feb, 31 Mar, 30 Apr — not 28 Feb, 28 Mar, 28 Apr.
 */
export function nextBillingDate(anchor: Date, after: Date): Date {
  for (let k = 1; k <= 1200; k++) {
    const d = addMonths(anchor, k);
    if (d.getTime() - after.getTime() > MIN_PERIOD_MS) return d;
  }
  return addMonths(after, 1);
}

/**
 * The period a verified renewal pays for.
 *  - Within the grace period (or early), the new period continues from paid_through, so there is no gap and no free time.
 *  - After the grace period has expired, the member had no access, so the new period starts at the payment and the anchor moves.
 */
export function renewalPeriod(o: { paidThrough: Date | null; anchor: Date | null; now: Date }): { start: Date; end: Date; anchor: Date; continuous: boolean } {
  const continuous = !!o.paidThrough && o.now.getTime() <= o.paidThrough.getTime() + MEMBERSHIP_GRACE_MS;
  const start = continuous ? o.paidThrough! : o.now;
  const anchor = continuous && o.anchor ? o.anchor : start;
  return { start, end: nextBillingDate(anchor, start), anchor, continuous };
}

/**
 * How Paystack's next_payment_date relates to our paid_through.
 *  - 'align': within 72 hours of paid_through — Paystack's date is the billing authority, so paid_through follows it.
 *  - 'not_advanced': it still points at the start of the current period (Paystack has not moved it on after a charge yet).
 *  - 'mismatch': further apart than that — kept as is and flagged for an administrator (never extends access).
 *  - 'same' / 'none': nothing to do.
 */
export function providerDateRelation(paidThrough: Date | null, periodStart: Date | null, providerNext: Date | null): 'none' | 'same' | 'align' | 'not_advanced' | 'mismatch' {
  if (!providerNext || !paidThrough || Number.isNaN(providerNext.getTime())) return 'none';
  const diff = Math.abs(providerNext.getTime() - paidThrough.getTime());
  if (diff < 1000) return 'same';
  if (diff <= MEMBERSHIP_GRACE_MS) return 'align';
  if (periodStart && Math.abs(providerNext.getTime() - periodStart.getTime()) <= MEMBERSHIP_GRACE_MS) return 'not_advanced';
  return 'mismatch';
}
