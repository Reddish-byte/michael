import { Router } from 'express';
import { z } from 'zod';
import type { Db } from '../lib/db';
import { audit, notifyAdmins } from '../lib/audit';
import { HttpError, parse, uuidParam } from '../lib/http';
import { rateLimit, requireAdmin, requireAuth } from '../lib/security';
import { adjustTokens, lockMembership, membershipView, setTier } from '../lib/membership';
import { getRates } from '../lib/rates';
import { TIER_IDS } from '../../shared/membership';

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
    res.json(await db.tx(async (q) => membershipView(q, await lockMembership(q, req.user!.id))));
  });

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

  r.get('/waitlist', async (_req, res) => {
    res.json(await db.query('select id, tier, email, name, user_id, status, created_at from membership_waitlist order by created_at desc limit 500'));
  });

  r.get('/:userId', async (req, res) => {
    const id = await clientUser(req.params.userId);
    res.json(await db.tx(async (q) => {
      const m = await lockMembership(q, id);
      const view = await membershipView(q, m);
      const ledger = await q.query('select l.delta, l.balance_after, l.reason, l.revision_id, l.note, l.created_at, u.email as actor_email from change_token_ledger l left join users u on u.id = l.actor_id where l.user_id = $1 order by l.created_at desc, l.id desc limit 100', [id]);
      return { ...view, source: m.source, ledger };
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
