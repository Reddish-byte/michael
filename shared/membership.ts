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
