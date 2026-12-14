import { Router } from 'express';
import { z } from 'zod';
import type { Db } from '../lib/db';
import { audit, notifyAdmins } from '../lib/audit';
import { HttpError, parse, uuidParam } from '../lib/http';
import { rateLimit, requireAdmin, requireAuth } from '../lib/security';
import { adjustTokens, lockMembership, membershipView, setTier } from '../lib/membership';
import { getRates } from '../lib/rates';
import { TIER_IDS } from '../../shared/membership';
import { adminBillingOverview, cancelSubscription, confirmInitialPayment, manageLink, memberBillingView, membershipPlans, resumeSubscription, startSubscription } from '../lib/subscriptions';

/** Public + member endpoints: /api/rates and /api/membership/* */
export function membershipRoutes(db: Db) {
  const r = Router();

  // Display-only exchange rates (see server/lib/rates.ts). 503 = show USD.
  r.get('/rates', rateLimit('rates', 120, 3_600_000), async (_req, res) => {
    const s = await getRates();
    if (!s) return res.status(503).json({ error: 'Exchange rates are unavailable right now.' });
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.json({ base: 'USD', rates: s.rates, fetched_at: new Date(s.fetchedAt).toISOString(), source_updated_at: s.sourceUpdatedAt ? new Date(s.sourceUpdatedAt).toISOString() : null, stale: s.stale });
  });

  // The signed-in member's tier and token balance (monthly refills that have fallen due are applied first).
  r.get('/membership', requireAuth, async (req, res) => {
    if (req.user!.role === 'admin') throw new HttpError(403, 'Memberships belong to client accounts.');
    res.json(await db.tx(async (q) => ({ ...(await membershipView(q, await lockMembership(q, req.user!.id))), billing: await memberBillingView(q, req.user!.id) })));
  });

  // How Arc/Crest are sold right now, and their Paystack prices (from the configured plans). Public; no configuration details.
  r.get('/membership/plans', rateLimit('membership-plans', 300, 3_600_000), async (_req, res) => {
    const s = await membershipPlans();
    res.json({ billing: s.billing, available: s.available, test_mode: s.available ? s.test_mode : false, plans: s.plans.map((p) => ({ tier: p.tier, amount_kobo: p.amount_kobo, currency: p.currency, interval: p.interval })) });
  });

  // Monthly subscription: open the first-payment checkout (Paystack hosted). `restart` replaces a membership whose renewal failed.
  r.post('/membership/subscribe', requireAuth, rateLimit('membership-subscribe', 20, 3_600_000), async (req, res) => {
    const b = parse(z.object({ tier: z.enum(['arc', 'crest']), restart: z.boolean().optional() }), req.body);
    res.json(await startSubscription(db, req.user!, b.tier, { replaceAttention: !!b.restart }));
  });

  // Return from Paystack: the payment is confirmed with Paystack here, server-side. Reaching this page grants nothing by itself.
  r.get('/membership/verify', requireAuth, rateLimit('membership-verify', 60, 600_000), async (req, res) => {
    const ref = parse(z.object({ reference: z.string().trim().regex(/^MEM-[A-Z0-9-]{6,40}$/) }), req.query).reference;
    const own = await db.one('select 1 from membership_payments where reference = $1 and user_id = $2', [ref, req.user!.id]);
    if (!own) throw new HttpError(404, 'Not found');
    const result = await confirmInitialPayment(db, ref);
    res.json({ result, ...(await db.tx(async (q) => ({ ...(await membershipView(q, await lockMembership(q, req.user!.id))), billing: await memberBillingView(q, req.user!.id) }))) });
  });

  r.post('/membership/cancel', requireAuth, rateLimit('membership-change', 20, 3_600_000), async (req, res) => { res.json(await cancelSubscription(db, req.user!)); });
  r.post('/membership/resume', requireAuth, rateLimit('membership-change', 20, 3_600_000), async (req, res) => { res.json(await resumeSubscription(db, req.user!)); });
  r.post('/membership/manage-link', requireAuth, rateLimit('membership-change', 20, 3_600_000), async (req, res) => { res.json(await manageLink(db, req.user!)); });

  // Arc / Crest waitlist: no payment is taken. The answer is the same whether or not the email was already listed.
  r.post('/membership/waitlist', rateLimit('waitlist', 10, 3_600_000), async (req, res) => {
    const b = parse(z.object({ tier: z.enum(['arc', 'crest']), email: z.string().trim().toLowerCase().email().max(254).optional(), name: z.string().trim().max(120).optional() }), req.body);
    const email = req.user?.email ?? b.email;
    if (!email) throw new HttpError(400, 'Enter your email address.');
    const row = await db.one<{ id: string }>('insert into membership_waitlist (tier, email, name, user_id) values ($1,$2,$3,$4) on conflict (lower(email), tier) do nothing returning id',
      [b.tier, email, b.name || null, req.user?.id ?? null]);
    if (row) {
      await audit(db, req.user ?? null, 'membership.waitlist', 'membership_waitlist', row.id, { tier: b.tier });
      await notifyAdmins(db, 'membership', `New ${b.tier === 'arc' ? 'Arc' : 'Crest'} waitlist sign-up`, email, '/admin');
    }
    res.status(201).json({ ok: true });
  });
  return r;
}

/** Admin endpoints: /api/admin/memberships/* */
export function membershipAdminRoutes(db: Db) {
  const r = Router();
  r.use(requireAdmin);

  const clientUser = async (id: unknown) => {
    const u = await db.one<{ id: string; role: string }>('select id, role from users where id = $1', [uuidParam(id)]);
    if (!u || u.role !== 'client') throw new HttpError(404, 'Not found');
    return u.id;
  };

  // Subscriptions, recorded membership payments, MRR, failed renewals, cancellations and token credits. No tokens or card data.
  r.get('/billing', async (_req, res) => { res.json(await adminBillingOverview(db)); });

  r.get('/waitlist', async (_req, res) => {
    res.json(await db.query('select id, tier, email, name, user_id, status, created_at from membership_waitlist order by created_at desc limit 500'));
  });

  r.get('/:userId', async (req, res) => {
    const id = await clientUser(req.params.userId);
    res.json(await db.tx(async (q) => {
      const m = await lockMembership(q, id);
      const view = await membershipView(q, m);
      const ledger = await q.query('select l.delta, l.balance_after, l.reason, l.revision_id, l.note, l.created_at, u.email as actor_email from change_token_ledger l left join users u on u.id = l.actor_id where l.user_id = $1 order by l.created_at desc, l.id desc limit 100', [id]);
      const sub = await q.one<any>(`select tier, status, amount_kobo, paid_through, next_payment_date, last_failure_at, cancel_requested_at from membership_subscriptions
          where user_id = $1 and status <> 'pending' order by created_at desc limit 1`, [id]);
      // Same rule as setTier(): while a subscription is running (or paid ahead), the tier follows Paystack, not the admin.
      const locks = sub && (['active', 'attention'].includes(sub.status) || (sub.status === 'non_renewing' && sub.paid_through && new Date(sub.paid_through) > new Date()));
      return { ...view, source: m.source, ledger, subscription: sub ? { ...sub, amount_kobo: Number(sub.amount_kobo), locks_tier: !!locks } : null };
    }));
  });

  r.put('/:userId/tier', async (req, res) => {
    const id = await clientUser(req.params.userId);
    const b = parse(z.object({ tier: z.enum(TIER_IDS as [string, ...string[]]) }), req.body);
    await db.tx((q) => setTier(q, id, b.tier as any, req.user!));
    res.json({ ok: true });
  });

  r.post('/:userId/tokens', async (req, res) => {
    const id = await clientUser(req.params.userId);
    const b = parse(z.object({ delta: z.number().int().min(-50).max(50).refine((n) => n !== 0, 'must not be zero'), note: z.string().trim().min(3).max(300) }), req.body);
    const balance = await db.tx((q) => adjustTokens(q, id, b.delta, b.note, req.user!));
    res.json({ token_balance: balance });
  });
  return r;
}
