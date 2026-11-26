import { Router } from 'express';
import { z } from 'zod';
import type { Db } from '../lib/db';
import { audit, notify } from '../lib/audit';
import { HttpError, parse, uuidParam } from '../lib/http';
import { requireAdmin } from '../lib/security';
import { canTransition, Status, STATUS_LABEL } from '../../shared/workflow';
import { DIMENSIONS } from '../../shared/analysis';
import { latestAssessment, loadAnswers, runAssessment } from '../lib/assess';
import { approveQuote, assertOriginalNotLocked, createDraftFromAssessment, issueQuote, loadCatalogue, loadRules, updateDraft } from '../lib/quote';
import { rejectedDeliveries } from '../lib/webhooks';
import { sendMail } from '../lib/mail';
import { buildQuoteDraft, splitPayment, STANDARD_DEPOSIT_PCT } from '../../shared/pricing';
import { config } from '../config';

/** Statuses an admin may move an enquiry to directly. Payment/acceptance states are system-driven only. */
const ADMIN_TARGETS: Status[] = ['under_review', 'quotation_in_preparation', 'cancelled', 'in_progress', 'awaiting_client_feedback', 'completed'];

/**
 * Commencement requires BOTH, for the SAME single accepted original quotation:
 *  1. a recorded agreement acceptance, and
 *  2. a provider-verified paid deposit that equals that quotation's deposit_kobo, in NGN,
 *     where the deposit is exactly 70% (or carries an authorised, immutable override record).
 * A deposit on any other quotation can never satisfy this, and two accepted originals block commencement entirely.
 */
export async function canCommence(q: { one: Db['one'] }, enquiryId: string) {
  const ok = await q.one(`
    select 1 from quotations qt
      join acceptances a on a.quotation_id = qt.id
      join payments p on p.quotation_id = qt.id and p.kind = 'deposit' and p.status = 'paid'
     where qt.enquiry_id = $1 and qt.kind = 'original' and qt.status = 'accepted'
       and p.amount_kobo = qt.deposit_kobo and p.currency = 'NGN' and p.paid_at is not null
       and qt.deposit_kobo = floor(qt.total_kobo * qt.deposit_pct / 100.0)
       and (qt.deposit_pct = ${STANDARD_DEPOSIT_PCT} or exists (select 1 from deposit_overrides o where o.quotation_id = qt.id and o.deposit_pct = qt.deposit_pct))
       and (select count(*) from quotations x where x.enquiry_id = qt.enquiry_id and x.kind = 'original' and x.status = 'accepted') = 1`, [enquiryId]);
  return !!ok;
}

export function adminRoutes(db: Db) {
  const r = Router();
  r.use(requireAdmin);

  r.get('/dashboard', async (_req, res) => {
    const by = await db.query<{ status: string; n: number }>('select status, count(*)::int as n from enquiries group by status');
    const n = (s: string) => by.find((x) => x.status === s)?.n ?? 0;
    const money = await db.one<any>(`
      select coalesce((select sum(amount_kobo) from payments where status='paid'),0)::bigint as revenue,
             coalesce((select sum(q.total_kobo) from quotations q where q.status='accepted'),0)::bigint as accepted_total`);
    const out = await db.one<any>(`select coalesce(sum(q.total_kobo - coalesce((select sum(p.amount_kobo) from payments p where p.quotation_id=q.id and p.status='paid'),0)),0)::bigint as outstanding
      from quotations q join enquiries e on e.id = q.enquiry_id where q.status='accepted' and e.status <> 'cancelled'`);
    res.json({
      counts: { new: n('submitted'), under_review: n('under_review'), clarification: n('awaiting_clarification'), pending_quotations: n('quotation_in_preparation'), issued: n('quotation_issued') + n('awaiting_acceptance'), awaiting_payment: n('awaiting_payment'), deposits_received: n('deposit_paid'), active_projects: n('in_progress') + n('awaiting_client_feedback'), completed: n('completed'), accepted_quotations: (await db.one<any>(`select count(*)::int as c from quotations where status='accepted'`))!.c },
      revenue_kobo: money!.revenue, outstanding_kobo: out!.outstanding,
      unread_messages: (await db.one<any>(`select count(*)::int as c from messages m join users u on u.id = m.sender_id where u.role <> 'admin' and m.read_at is null`))!.c,
    });
  });

  r.get('/enquiries', async (req, res) => {
    const { status, q, category } = req.query as Record<string, string | undefined>;
    const params: unknown[] = []; const where: string[] = [`e.status <> 'draft'`];
    if (status) { params.push(status); where.push(`e.status = $${params.length}`); }
    if (category) { params.push(category); where.push(`e.category = $${params.length}`); }
    if (q) { params.push(`%${q.toLowerCase()}%`); where.push(`(lower(e.ref) like $${params.length} or lower(u.email) like $${params.length} or lower(coalesce(u.name,'')) like $${params.length} or lower(coalesce(e.title,'')) like $${params.length} or lower(coalesce(p.business,'')) like $${params.length})`); }
    res.json(await db.query(`
      select e.id, e.ref, e.category, e.status, e.title, e.submitted_at, e.updated_at, u.name, u.email, p.business,
             (select overall_complexity from ai_assessments a where a.enquiry_id = e.id order by version desc limit 1) as complexity,
             (select total_kobo from quotations x where x.enquiry_id = e.id order by version desc limit 1) as quote_total_kobo
      from enquiries e join users u on u.id = e.user_id left join client_profiles p on p.user_id = u.id
      where ${where.join(' and ')} order by e.updated_at desc limit 200`, params));
  });

  r.get('/enquiries/:id', async (req, res) => {
    const id = uuidParam(req.params.id);
    const e = await db.one<any>(`select e.*, u.name, u.email, u.created_at as registered_at, p.business, p.phone from enquiries e join users u on u.id = e.user_id left join client_profiles p on p.user_id = u.id where e.id = $1`, [id]);
    if (!e) throw new HttpError(404, 'Not found');
    const [answers, assets, assessment, history, clarifications, quotations, project, payments, audits, catalogue, rules] = await Promise.all([
      loadAnswers(db, id),
      db.query('select id, original_name, category, description, mime, size, scan_status, kind, created_at from uploaded_assets where enquiry_id = $1 order by created_at', [id]),
      latestAssessment(db, id),
      db.query('select id, version, source, overall_complexity, created_at, notes from ai_assessments where enquiry_id = $1 order by version desc', [id]),
      db.query(`select c.id, c.question, c.reason, c.status, c.sent_at, c.created_at, (select json_agg(json_build_object('answer', r.answer, 'at', r.created_at) order by r.created_at) from clarification_responses r where r.clarification_id = c.id) as responses from clarification_requests c where c.enquiry_id = $1 order by c.created_at`, [id]),
      db.query(`select * from quotations where enquiry_id = $1 order by version desc`, [id]),
      db.one('select * from projects where enquiry_id = $1', [id]),
      db.query('select id, kind, amount_kobo, status, reference, paid_at, receipt_no, provider, quotation_id from payments where enquiry_id = $1 order by created_at', [id]),
      db.query(`select id, actor_role, action, meta, created_at from audit_logs where entity = 'enquiry' and entity_id = $1 order by id desc limit 60`, [id]),
      loadCatalogue(db), loadRules(db),
    ]);
    for (const qt of quotations) {
      qt.lines = await db.query('select id, code, kind, label, qty, unit_price_kobo, total_kobo, effort_days, origin from quotation_line_items where quotation_id = $1 order by sort', [qt.id]);
      qt.agreement = await db.one('select id, template_version, content_hash, created_at from agreement_versions where quotation_id = $1 order by created_at desc limit 1', [qt.id]);
      qt.acceptance = await db.one('select accepted_at, typed_name, ip, content_hash from acceptances where quotation_id = $1', [qt.id]);
    }
    // Live preview of what the pricing engine would produce from the current assessment (not stored).
    const preview = assessment ? buildQuoteDraft({ category: e.category, answers, requirements: assessment.requirements, complexity: assessment.overall_complexity, catalogue, rules }) : null;
    res.json({ enquiry: e, answers, assets, assessment, assessment_history: history, clarifications, quotations, project, payments, audit: audits, preview, rules, can_commence: await canCommence(db, id), ai_configured: !!config.anthropicKey });
  });

  r.post('/enquiries/:id/status', async (req, res) => {
    const id = uuidParam(req.params.id);
    const b = parse(z.object({ to: z.enum(ADMIN_TARGETS as [Status, ...Status[]]), reason: z.string().max(1000).optional() }), req.body);
    const e = await db.one<any>('select * from enquiries where id = $1', [id]);
    if (!e) throw new HttpError(404, 'Not found');
    if (!canTransition(e.status, b.to)) throw new HttpError(409, `Cannot move from "${STATUS_LABEL[e.status as Status]}" to "${STATUS_LABEL[b.to]}".`);
    if (b.to === 'in_progress' && e.status !== 'awaiting_client_feedback' && !(await canCommence(db, id))) throw new HttpError(409, 'Cannot commence: the agreement must be accepted and the deposit verified.');
    if (b.to === 'cancelled' && !b.reason) throw new HttpError(422, 'A reason is required to reject/cancel.');
    await db.tx(async (q) => {
      await q.query('update enquiries set status=$2, cancel_reason = coalesce($3, cancel_reason), updated_at=now() where id=$1', [id, b.to, b.to === 'cancelled' ? b.reason : null]);
      if (['in_progress', 'awaiting_client_feedback', 'completed', 'cancelled'].includes(b.to)) {
        const ps = b.to === 'in_progress' ? 'in_progress' : b.to;
        await q.query(`update projects set status=$2, commenced_at = case when $2='in_progress' then coalesce(commenced_at, now()) else commenced_at end, completed_at = case when $2='completed' then now() else completed_at end where enquiry_id=$1`, [id, ps]);
        if (b.to === 'in_progress') {
          // Date the milestones from commencement using the accepted quotation's offsets.
          const qt = await q.one<any>(`select milestones from quotations where enquiry_id=$1 and kind='original' and status='accepted'`, [id]);
          const ms = await q.query<any>('select m.id, m.sort from milestones m join projects p on p.id = m.project_id where p.enquiry_id = $1 and m.due_date is null order by m.sort', [id]);
          for (const m of ms) { const off = qt?.milestones?.[m.sort]?.offset_weeks; if (off) await q.query(`update milestones set due_date = current_date + ($2 * 7) where id = $1`, [m.id, off]); }
        }
      }
      await audit(q, req.user, 'status.change', 'enquiry', id, { from: e.status, to: b.to, reason: b.reason });
      await notify(q, e.user_id, 'status', `Update on ${e.ref}`, `Status: ${STATUS_LABEL[b.to]}`, e.status === 'deposit_paid' || b.to === 'in_progress' ? undefined : `/app/enquiries/${id}`);
    });
    res.json({ ok: true });
  });

  r.post('/enquiries/:id/assess', async (req, res) => {
    const id = uuidParam(req.params.id);
    res.json(await runAssessment(db, id, req.user!, { forceHeuristic: req.body?.heuristic === true }));
  });

  r.post('/enquiries/:id/assessment/edit', async (req, res) => {
    const id = uuidParam(req.params.id);
    const b = parse(z.object({
      summary: z.string().max(1500).optional(), notes: z.string().max(2000).optional(),
      complexity: z.record(z.enum(DIMENSIONS), z.number().int().min(1).max(5)).optional(),
      technical_brief: z.record(z.string(), z.any()).optional(),
    }), req.body);
    const cur = await latestAssessment(db, id);
    if (!cur) throw new HttpError(404, 'No assessment yet');
    const scores = cur.complexity.map((c: any) => ({ ...c, score: b.complexity?.[c.dimension as keyof typeof b.complexity] ?? c.score }));
    const overall = Math.max(1, Math.min(5, Math.round(scores.reduce((a: number, s: any) => a + s.score, 0) / scores.length + 0.25)));
    const brief = b.technical_brief ? { ...cur.technical_brief, ...b.technical_brief } : cur.technical_brief;
    const newId = await db.tx(async (q) => {
      const v = await q.one<{ v: number }>('select coalesce(max(version),0)+1 as v from ai_assessments where enquiry_id = $1', [id]);
      const a = await q.one<{ id: string }>(
        `insert into ai_assessments (enquiry_id, version, source, summary, technical_brief, risks, missing, recommendations, architecture, suggested_questions, overall_complexity, notes, created_by)
         values ($1,$2,'admin',$3,$4::jsonb,$5::jsonb,$6::jsonb,$7::jsonb,$8::jsonb,$9::jsonb,$10,$11,$12) returning id`,
        [id, v!.v, b.summary ?? cur.summary, JSON.stringify(brief), JSON.stringify(cur.risks), JSON.stringify(cur.missing), JSON.stringify(cur.recommendations), JSON.stringify(cur.architecture), JSON.stringify(cur.suggested_questions), overall, b.notes ?? `Edited by admin from v${cur.version}`, req.user!.id]);
      for (const r2 of cur.requirements) await q.query('insert into requirements (enquiry_id, assessment_id, key, label, status, source, detail) values ($1,$2,$3,$4,$5,$6,$7)', [id, a!.id, r2.key, r2.label, r2.status, r2.source, r2.detail]);
      for (const s of scores) await q.query('insert into complexity_scores (assessment_id, dimension, score, rules_score, reasoning) values ($1,$2,$3,$4,$5)', [a!.id, s.dimension, s.score, s.rules_score, s.score !== cur.complexity.find((c: any) => c.dimension === s.dimension).score ? `${s.reasoning} (Admin override.)` : s.reasoning]);
      await audit(q, req.user, 'assessment.edit', 'enquiry', id, { version: v!.v });
      return a!.id;
    });
    res.json({ id: newId });
  });

  // ── Clarifications (admin approves before anything reaches the client)
  r.post('/enquiries/:id/clarifications', async (req, res) => {
    const id = uuidParam(req.params.id);
    const b = parse(z.object({ question: z.string().trim().min(5).max(500), reason: z.string().max(500).optional() }), req.body);
    const c = await db.one('insert into clarification_requests (enquiry_id, question, reason, status) values ($1,$2,$3,$4) returning id', [id, b.question, b.reason ?? 'Added by studio', 'approved']);
    await audit(db, req.user, 'clarification.create', 'enquiry', id); res.status(201).json(c);
  });
  r.patch('/clarifications/:id', async (req, res) => {
    const b = parse(z.object({ question: z.string().trim().min(5).max(500).optional(), status: z.enum(['draft', 'approved', 'dismissed']).optional() }), req.body);
    const c = await db.one<any>('select * from clarification_requests where id = $1', [uuidParam(req.params.id)]);
    if (!c) throw new HttpError(404, 'Not found');
    if (!['draft', 'approved', 'dismissed'].includes(c.status)) throw new HttpError(409, 'Already sent');
    await db.query('update clarification_requests set question = coalesce($2, question), status = coalesce($3, status), approved_by = case when $3 = \'approved\' then $4::uuid else approved_by end where id = $1', [c.id, b.question ?? null, b.status ?? null, req.user!.id]);
    await audit(db, req.user, 'clarification.update', 'enquiry', c.enquiry_id, { clarification: c.id, status: b.status }); res.json({ ok: true });
  });
  r.post('/enquiries/:id/clarifications/send', async (req, res) => {
    const id = uuidParam(req.params.id);
    const e = await db.one<any>('select e.*, u.email from enquiries e join users u on u.id = e.user_id where e.id = $1', [id]);
    if (!e) throw new HttpError(404, 'Not found');
    const approved = await db.query<any>(`select id from clarification_requests where enquiry_id = $1 and status = 'approved'`, [id]);
    if (!approved.length) throw new HttpError(422, 'Approve at least one question first.');
    if (!canTransition(e.status, 'awaiting_clarification')) throw new HttpError(409, `Cannot request clarification while "${STATUS_LABEL[e.status as Status]}".`);
    await db.tx(async (q) => {
      await q.query(`update clarification_requests set status='sent', sent_at=now() where enquiry_id=$1 and status='approved'`, [id]);
      await q.query(`update enquiries set status='awaiting_clarification', updated_at=now() where id=$1`, [id]);
      await notify(q, e.user_id, 'clarification', `A few questions about ${e.ref}`, `${approved.length} question(s) to answer.`, `/app/enquiries/${id}`);
      await audit(q, req.user, 'clarification.send', 'enquiry', id, { count: approved.length });
      await sendMail(q, e.email, `Questions about your project ${e.ref}`, `I have ${approved.length} short question(s) to refine your quotation. Please answer them in your private portal: ${config.appUrl}/app/enquiries/${id}`);
    });
    res.json({ sent: approved.length });
  });

  // ── Quotations
  r.post('/enquiries/:id/quotations', async (req, res) => {
    const id = uuidParam(req.params.id);
    const e = await db.one<any>('select * from enquiries where id = $1', [id]);
    if (!e) throw new HttpError(404, 'Not found');
    if (!['under_review', 'quotation_in_preparation', 'quotation_issued', 'awaiting_acceptance', 'awaiting_payment'].includes(e.status)) throw new HttpError(409, 'Move the enquiry to "Under review" before preparing a quotation.');
    const out = await createDraftFromAssessment(db, id, req.user!);
    if (e.status !== 'quotation_in_preparation') {
      await db.query(`update enquiries set status='quotation_in_preparation', updated_at=now() where id=$1`, [id]);
      await audit(db, req.user, 'status.change', 'enquiry', id, { from: e.status, to: 'quotation_in_preparation' });
    }
    res.status(201).json(out);
  });
  r.put('/quotations/:id', async (req, res) => {
    const b = parse(z.object({
      title: z.string().max(200).optional(), description: z.string().max(4000).optional(), notes: z.string().max(4000).nullable().optional(),
      scope: z.array(z.string().max(600)).max(80).optional(), deliverables: z.array(z.string().max(400)).max(60).optional(),
      milestones: z.array(z.object({ title: z.string().max(200), description: z.string().max(600).optional(), offset_weeks: z.number().int().min(1).max(104).optional() })).max(20).optional(),
      timeline_weeks: z.number().int().min(1).max(104).optional(), discount_kobo: z.number().int().min(0).optional(), deposit_pct: z.literal(STANDARD_DEPOSIT_PCT, { error: 'The standard deposit is locked at 70%' }).optional(),
      lines: z.array(z.object({ code: z.string().nullable().optional(), kind: z.string().max(30).optional(), label: z.string().min(1).max(300), qty: z.number().positive().max(10000), unit_price_kobo: z.number().int().min(0), effort_days: z.number().min(0).max(1000).optional(), origin: z.string().max(20).optional() })).max(100).optional(),
    }), req.body);
    res.json(await updateDraft(db, uuidParam(req.params.id), { ...b, notes: b.notes ?? undefined }, req.user!));
  });
  r.post('/quotations/:id/approve', async (req, res) => { await approveQuote(db, uuidParam(req.params.id), req.user!); res.json({ ok: true }); });
  r.post('/quotations/:id/issue', async (req, res) => {
    const ack = parse(z.object({ ack_unreviewed: z.boolean().optional() }), req.body ?? {});
    const { enquiry, quote } = await issueQuote(db, uuidParam(req.params.id), req.user!, { ackUnreviewed: ack.ack_unreviewed });
    if (quote.kind === 'original' && canTransition(enquiry.status, 'quotation_issued')) await db.query(`update enquiries set status='quotation_issued', updated_at=now() where id=$1`, [enquiry.id]);
    await notify(db, enquiry.user_id, 'quotation', `Your quotation is ready — ${enquiry.ref}`, `Version ${quote.version}`, quote.kind === 'change' ? undefined : `/app/enquiries/${enquiry.id}/quotation`);
    await sendMail(db, enquiry.email, `Your quotation ${enquiry.ref} v${quote.version}`, `Your personalised quotation is ready. Review it and the agreement in your private portal: ${config.appUrl}/app/enquiries/${enquiry.id}/quotation`);
    res.json({ ok: true });
  });
  r.post('/quotations/:id/new-version', async (req, res) => {
    const src = await db.one<any>('select * from quotations where id = $1', [uuidParam(req.params.id)]);
    if (!src) throw new HttpError(404, 'Not found');
    if (src.status === 'draft') throw new HttpError(409, 'Already a draft');
    if (src.kind === 'original') await assertOriginalNotLocked(db, src.enquiry_id);
    const nv = await db.tx(async (q) => {
      const v = await q.one<{ v: number }>('select coalesce(max(version),0)+1 as v from quotations where enquiry_id = $1', [src.enquiry_id]);
      const n = await q.one<{ id: string }>(
        `insert into quotations (enquiry_id, assessment_id, version, kind, parent_quotation_id, title, description, subtotal_kobo, discount_kobo, total_kobo, deposit_pct, deposit_kobo, balance_kobo, scope, deliverables, milestones, timeline_weeks, effort_days, notes, created_by)
         select enquiry_id, assessment_id, $2, kind, id, title, description, subtotal_kobo, discount_kobo, total_kobo,
           case when kind = 'original' then 70 else deposit_pct end,
           case when kind = 'original' then floor(total_kobo * 70 / 100.0)::bigint else deposit_kobo end,
           case when kind = 'original' then total_kobo - floor(total_kobo * 70 / 100.0)::bigint else balance_kobo end, scope, deliverables, milestones, timeline_weeks, effort_days, notes, $3 from quotations where id = $1 returning id`, [src.id, v!.v, req.user!.id]);
      await q.query(`insert into quotation_line_items (quotation_id, code, kind, label, qty, unit_price_kobo, total_kobo, effort_days, origin, sort) select $2, code, kind, label, qty, unit_price_kobo, total_kobo, effort_days, origin, sort from quotation_line_items where quotation_id = $1`, [src.id, n!.id]);
      await audit(q, req.user, 'quotation.new_version', 'quotation', n!.id, { from: src.id });
      return n!.id;
    });
    res.status(201).json({ id: nv });
  });

  /**
   * EXCEPTIONAL, audited deposit override. Disabled unless the operator sets ALLOW_DEPOSIT_OVERRIDE=true, and it still needs a
   * typed authorisation phrase and a written reason. It writes an immutable record; the database refuses any non-70% original
   * quotation (and any payment against it) without that record.
   */
  r.post('/quotations/:id/deposit-override', async (req, res) => {
    if (!config.allowDepositOverride) throw new HttpError(403, 'Deposit overrides are disabled on this server (ALLOW_DEPOSIT_OVERRIDE is not set).');
    const b = parse(z.object({ deposit_pct: z.number().int().min(1).max(100).refine((n) => n !== STANDARD_DEPOSIT_PCT, 'Use the standard 70% — no override needed'), reason: z.string().trim().min(20).max(1000), confirmation: z.literal('AUTHORISE NON-STANDARD DEPOSIT') }), req.body);
    const id = uuidParam(req.params.id);
    await db.tx(async (q) => {
      const cur = await q.one<any>('select * from quotations where id = $1 for update', [id]);
      if (!cur) throw new HttpError(404, 'Not found');
      if (cur.status !== 'draft' || cur.kind !== 'original') throw new HttpError(409, 'An override can only be applied to a draft original quotation.');
      if (await q.one('select 1 from deposit_overrides where quotation_id = $1', [id])) throw new HttpError(409, 'This quotation already has a deposit override.');
      await q.query('insert into deposit_overrides (quotation_id, deposit_pct, reason, approved_by) values ($1,$2,$3,$4)', [id, b.deposit_pct, b.reason, req.user!.id]);
      const sp = splitPayment(Number(cur.total_kobo), b.deposit_pct);
      await q.query('update quotations set deposit_pct = $2, deposit_kobo = $3, balance_kobo = $4 where id = $1', [id, b.deposit_pct, sp.deposit_kobo, sp.balance_kobo]);
      await audit(q, req.user, 'quotation.deposit_override', 'quotation', id, { deposit_pct: b.deposit_pct, reason: b.reason });
    });
    res.json({ ok: true });
  });

  /** Payment configuration + recent webhook activity (no secrets). Use to confirm Paystack-Signature is really being delivered. */
  r.get('/payments/diagnostics', async (_req, res) => {
    const k = config.paystackSecret;
    res.json({
      mode: config.paymentMode, key_type: !k ? 'none' : k.startsWith('sk_test_') ? 'test' : k.startsWith('sk_live_') ? 'LIVE' : 'invalid',
      webhook_secret_configured: !!config.paystackWebhookSecret, legacy_signature_accepted: config.acceptLegacySignature, tolerance_seconds: config.webhookToleranceSeconds,
      deposit_override_enabled: config.allowDepositOverride,
      recent_events: await db.query('select id, event, reference, signature_scheme, outcome, attempts, received_at, processed_at, last_error from webhook_events order by received_at desc limit 25'),
      recent_rejected_deliveries: rejectedDeliveries,
    });
  });

  // ── Catalogue, pricing rules, agreements
  r.get('/catalogue', async (_req, res) => res.json({ items: await loadCatalogue(db), rules: await loadRules(db) }));
  r.put('/catalogue/:code', async (req, res) => {
    const b = parse(z.object({ label: z.string().min(1).max(200), kind: z.enum(['base', 'page', 'feature', 'integration', 'service', 'maintenance']), unit_price_kobo: z.number().int().min(0), unit: z.string().max(30).default('each'), effort_days: z.number().min(0).max(1000), active: z.boolean(), description: z.string().max(500).optional() }), req.body);
    const code = String(req.params.code).slice(0, 80);
    await db.query(`insert into service_catalogue (code, kind, label, description, unit_price_kobo, unit, effort_days, active) values ($1,$2,$3,$4,$5,$6,$7,$8)
      on conflict (code) do update set kind=$2, label=$3, description=$4, unit_price_kobo=$5, unit=$6, effort_days=$7, active=$8, updated_at=now()`, [code, b.kind, b.label, b.description ?? null, b.unit_price_kobo, b.unit, b.effort_days, b.active]);
    await audit(db, req.user, 'catalogue.upsert', 'catalogue', code, { price: b.unit_price_kobo }); res.json({ ok: true });
  });
  r.put('/pricing-rules', async (req, res) => {
    const b = parse(z.object({ deposit_pct: z.literal(STANDARD_DEPOSIT_PCT, { error: 'The standard deposit is locked at 70%' }), included_pages: z.number().int().min(0).max(50), hours_per_day: z.number().min(1).max(24),
      complexity_adjustment_pct: z.record(z.string(), z.number().min(0).max(100)), effort_multiplier: z.record(z.string(), z.number().min(0.1).max(5)) }), req.body);
    for (const [k, v] of Object.entries(b)) await db.query('insert into pricing_rules (key, value) values ($1,$2::jsonb) on conflict (key) do update set value=$2::jsonb, updated_at=now()', [k, JSON.stringify(v)]);
    await audit(db, req.user, 'pricing_rules.update', 'catalogue', 'rules', b as any); res.json({ ok: true });
  });
  r.get('/agreements', async (_req, res) => res.json(await db.query('select id, key, version, title, legal_review_status, active, clauses, created_at from agreement_templates order by key, version desc')));
  r.post('/agreements', async (req, res) => {
    const b = parse(z.object({ title: z.string().min(3).max(200), legal_review_status: z.enum(['not_reviewed', 'in_review', 'approved']), clauses: z.array(z.object({ key: z.string().max(60), title: z.string().max(200), body: z.string().max(6000) })).min(1).max(60) }), req.body);
    const t = await db.tx(async (q) => {
      const v = await q.one<{ v: number }>(`select coalesce(max(version),0)+1 as v from agreement_templates where key='studio-services'`);
      await q.query(`update agreement_templates set active=false where key='studio-services'`);
      const n = await q.one<any>(`insert into agreement_templates (key, version, title, legal_review_status, clauses) values ('studio-services',$1,$2,$3,$4::jsonb) returning id, version`, [v!.v, b.title, b.legal_review_status, JSON.stringify(b.clauses)]);
      await audit(q, req.user, 'agreement_template.create', 'agreement', n!.id, { version: n!.version }); return n;
    });
    res.status(201).json(t);
  });

  r.get('/audit', async (req, res) => {
    const entity = String(req.query.entity ?? ''), id = String(req.query.id ?? '');
    res.json(await db.query(`select id, actor_role, action, entity, entity_id, meta, created_at from audit_logs ${entity ? 'where entity = $1' + (id ? ' and entity_id = $2' : '') : ''} order by id desc limit 100`, entity ? (id ? [entity, id] : [entity]) : []));
  });
  r.get('/outbox', async (_req, res) => res.json(await db.query('select id, to_email, subject, body, delivered, provider_note, created_at from outbox order by id desc limit 50')));

  r.get('/analytics', async (_req, res) => {
    const one = async (sql: string) => (await db.one<any>(sql))!;
    const submitted = (await one(`select count(*)::int as c from enquiries where status <> 'draft'`)).c;
    const converted = (await one(`select count(distinct enquiry_id)::int as c from payments where kind='deposit' and status='paid'`)).c;
    const issued = (await one(`select count(*)::int as c from quotations where status in ('issued','accepted') or (status = 'superseded' and issued_at is not null)`)).c;
    const accepted = (await one(`select count(*)::int as c from quotations where status='accepted'`)).c;
    const avg = (await one(`select coalesce(avg(total_kobo),0)::bigint as v from quotations where status='accepted' and kind='original'`)).v;
    const revenue = (await one(`select coalesce(sum(amount_kobo),0)::bigint as v from payments where status='paid'`)).v;
    const outstanding = (await one(`select coalesce(sum(q.total_kobo - coalesce((select sum(p.amount_kobo) from payments p where p.quotation_id=q.id and p.status='paid'),0)),0)::bigint as v from quotations q join enquiries e on e.id=q.enquiry_id where q.status='accepted' and e.status <> 'cancelled'`)).v;
    const categories = await db.query(`select category, count(*)::int as n from enquiries where status <> 'draft' group by category order by n desc`);
    const budgets = await db.query(`select answer->'values'->>0 as band, count(*)::int as n from questionnaire_responses r join enquiries e on e.id=r.enquiry_id where question_id='budget' and e.status <> 'draft' group by 1 order by n desc`);
    const effort = await db.query(`select ref, name, estimated_effort_days, actual_effort_days from projects where actual_effort_days is not null order by created_at desc limit 20`);
    const changes = await db.query(`select f_obj->>'label' as feature, count(*)::int as n from revision_requests, jsonb_array_elements(coalesce(analysis->'new_features','[]'::jsonb)) f_obj where classification = 'scope_change' group by 1 order by n desc limit 10`);
    res.json({ submitted, converted, conversion_rate: submitted ? converted / submitted : null, issued, accepted, acceptance_rate: issued ? accepted / issued : null, avg_project_value_kobo: avg, revenue_kobo: revenue, outstanding_kobo: outstanding, categories, budgets, effort, common_scope_changes: changes });
  });

  return r;
}
