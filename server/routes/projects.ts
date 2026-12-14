import { Router } from 'express';
import { z } from 'zod';
import type { Db } from '../lib/db';
import { audit, notify, notifyAdmins } from '../lib/audit';
import { HttpError, ownedProject, parse, uuidParam } from '../lib/http';
import { rateLimit, requireAdmin, requireAuth } from '../lib/security';
import { storeAsset, rejectOversizedUpload, boundedUpload } from './client';
import { analyseScopeChange, customerRevision, customerRevisionAnalysis } from '../lib/scope';
import { loadCatalogue } from '../lib/quote';
import { totalsFromLines } from '../../shared/pricing';
import { refundTokenForRevision, spendToken } from '../lib/membership';

export function projectRoutes(db: Db) {
  const r = Router();
  r.use(requireAuth);

  r.get('/', async (req, res) => {
    const admin = req.user!.role === 'admin';
    // "unread" = messages not sent by the viewer and not yet read.
    res.json(await db.query(`select p.id, p.ref, p.name, p.status, p.created_at, u.name as client_name, u.email,
        (select count(*)::int from messages m where m.project_id = p.id and m.read_at is null and m.sender_id <> $1) as unread
      from projects p join users u on u.id = p.user_id ${admin ? '' : 'where p.user_id = $1'} order by p.created_at desc`, [req.user!.id]));
  });

  r.get('/:id', async (req, res) => {
    const p = await ownedProject(db, req.params.id, req.user!);
    const admin = req.user!.role === 'admin';
    const [enq, milestones, quotes, payments, assets, revisions, client] = await Promise.all([
      db.one<any>('select ref, category, status from enquiries where id = $1', [p.enquiry_id]),
      db.query('select id, title, description, status, due_date, progress_note, sort, completed_at from milestones where project_id = $1 order by sort, created_at', [p.id]),
      db.query<any>(`select q.id, q.version, q.kind, q.status, q.title, q.total_kobo, q.deposit_kobo, q.balance_kobo, q.deposit_pct, q.scope, q.deliverables, q.timeline_weeks, q.accepted_at from quotations q where q.enquiry_id = $1 and q.status = 'accepted' order by q.version`, [p.enquiry_id]),
      db.query('select id, kind, amount_kobo, status, reference, paid_at, receipt_no, quotation_id from payments where enquiry_id = $1 order by created_at', [p.enquiry_id]),
      db.query('select id, original_name, category, description, mime, size, scan_status, kind, created_at, user_id from uploaded_assets where (project_id = $1 or enquiry_id = $2) and kind <> $3 order by created_at desc', [p.id, p.enquiry_id, 'message']),
      db.query('select id, description, classification, analysis, status, change_quotation_id, change_token, created_at from revision_requests where project_id = $1 order by created_at desc', [p.id]),
      db.one('select name, email from users where id = $1', [p.user_id]),
    ]);
    const agreements: any[] = [];
    for (const q of quotes) {
      const [ag, acc] = await Promise.all([
        db.one('select rendered, content_hash, template_version from agreement_versions where quotation_id = $1 order by created_at desc limit 1', [q.id]),
        db.one('select typed_name, accepted_at, quotation_version from acceptances where quotation_id = $1', [q.id]),
      ]);
      agreements.push({ quotation_id: q.id, version: q.version, kind: q.kind, agreement: ag, acceptance: acc });
    }
    const total = quotes.reduce((a, q) => a + q.total_kobo, 0);
    const paid = payments.filter((x: any) => x.status === 'paid').reduce((a: number, x: any) => a + x.amount_kobo, 0);
    const { estimated_effort_days, actual_effort_days, ...pub } = p;
    res.json({ project: admin ? p : pub, enquiry: enq, client, milestones, quotations: quotes, payments, assets, revisions: admin ? revisions : revisions.map(customerRevision), agreements, money: { total_kobo: total, paid_kobo: paid, balance_kobo: Math.max(0, total - paid) } });
  });

  r.post('/:id/welcome-seen', async (req, res) => {
    const p = await ownedProject(db, req.params.id, req.user!);
    await db.query('update projects set welcome_seen_at = coalesce(welcome_seen_at, now()) where id = $1', [p.id]); res.json({ ok: true });
  });

  // ── Messaging
  r.get('/:id/messages', async (req, res) => {
    const p = await ownedProject(db, req.params.id, req.user!);
    await db.query(`update messages m set read_at = now() from users s where s.id = m.sender_id and m.project_id = $1 and m.read_at is null and m.sender_id <> $2`, [p.id, req.user!.id]);
    res.json(await db.query(`select m.id, m.body, m.created_at, m.sender_id, u.name as sender_name, u.role as sender_role, m.attachment_id, a.original_name as attachment_name
      from messages m join users u on u.id = m.sender_id left join uploaded_assets a on a.id = m.attachment_id where m.project_id = $1 order by m.created_at`, [p.id]));
  });
  r.post('/:id/messages', rateLimit('msg', 60, 3_600_000, (q) => q.user!.id), async (req, res) => {
    const p = await ownedProject(db, req.params.id, req.user!);
    const b = parse(z.object({ body: z.string().trim().min(1).max(5000), attachment_id: z.string().uuid().optional() }), req.body);
    if (b.attachment_id) {
      const a = await db.one<any>('select user_id, project_id from uploaded_assets where id = $1', [b.attachment_id]);
      if (!a || a.user_id !== req.user!.id || a.project_id !== p.id) throw new HttpError(400, 'Invalid attachment');
    }
    const m = await db.one<any>('insert into messages (project_id, sender_id, body, attachment_id) values ($1,$2,$3,$4) returning id, body, created_at', [p.id, req.user!.id, b.body, b.attachment_id ?? null]);
    if (req.user!.role === 'admin') await notify(db, p.user_id, 'message', `New message on ${p.ref}`, b.body.slice(0, 120), `/app/projects/${p.id}`, { email: true, dedupeKey: `msg:${p.user_id}:${p.id}:${new Date().toISOString().slice(0, 13)}` }); // at most one email per project per hour
    else await notifyAdmins(db, 'message', `New message on ${p.ref}`, b.body.slice(0, 120), `/admin/projects/${p.id}`);
    res.status(201).json(m);
  });

  // ── Assets (client uploads, admin deliverables)
  r.post('/:id/assets', rateLimit('upload', 60, 3_600_000, (q) => q.user!.id), rejectOversizedUpload, boundedUpload('file'), async (req, res) => {
    const p = await ownedProject(db, req.params.id, req.user!);
    const kind = req.user!.role === 'admin' && req.body.kind === 'deliverable' ? 'deliverable' : req.body.kind === 'message' ? 'message' : 'client';
    const a = await storeAsset(db, req.user!.id, req.file, { projectId: p.id, enquiryId: p.enquiry_id, kind, category: String(req.body.category ?? ''), description: String(req.body.description ?? '') });
    if (kind === 'deliverable') await notify(db, p.user_id, 'deliverable', `New deliverable on ${p.ref}`, a.original_name, `/app/projects/${p.id}`, { email: true });
    await audit(db, req.user, 'asset.upload', 'project', p.id, { asset: a.id, kind });
    res.status(201).json(a);
  });

  // ── Revision requests + scope-change detection
  r.post('/:id/revisions', rateLimit('rev', 30, 3_600_000, (q) => q.user!.id), async (req, res) => {
    const p = await ownedProject(db, req.params.id, req.user!);
    if (req.user!.role === 'admin') throw new HttpError(403, 'Revision requests come from the client.');
    // use_token: the client explicitly chose to pay for this change with one change token. Never assumed.
    const b = parse(z.object({ description: z.string().trim().min(10).max(5000), attachment_id: z.string().uuid().optional(), use_token: z.boolean().optional() }), req.body);
    const acc = await db.one<any>(`select assessment_id from quotations where enquiry_id = $1 and kind='original' and status='accepted'`, [p.enquiry_id]);
    const confirmed = new Set((await db.query<any>(`select key from requirements where assessment_id = $1 and status = 'confirmed'`, [acc?.assessment_id ?? null])).map((x: any) => x.key));
    const analysis = analyseScopeChange(b.description, confirmed, await loadCatalogue(db));
    // The request and the token deduction commit together or not at all: no token is taken for a request that was not saved,
    // and a request marked as token-paid always has its ledger entry.
    const { rv, tokenBalance } = await db.tx(async (q) => {
      const rv = (await q.one<any>('insert into revision_requests (project_id, user_id, description, classification, analysis, attachment_id, change_token) values ($1,$2,$3,$4,$5::jsonb,$6,$7) returning id, classification, analysis, change_token',
        [p.id, req.user!.id, b.description, analysis.classification, JSON.stringify(analysis), b.attachment_id ?? null, b.use_token ? 'spent' : null]))!;
      const tokenBalance = b.use_token ? await spendToken(q, req.user!.id, rv.id) : undefined;
      if (b.use_token) await audit(q, req.user, 'change_token.spend', 'revision', rv.id, { project: p.id });
      return { rv, tokenBalance };
    });
    await notifyAdmins(db, 'revision', `Revision request on ${p.ref}${rv.change_token ? ' (change token used)' : ''}`, `${analysis.classification.replace('_', ' ')}`, `/admin/projects/${p.id}`);
    // The creator is the customer: they get the same allow-listed view as everywhere else, never the internal analysis.
    res.status(201).json({ id: rv.id, classification: rv.classification, change_token: rv.change_token ?? null, ...(tokenBalance !== undefined ? { token_balance: tokenBalance } : {}), analysis: customerRevisionAnalysis(rv.analysis) });
  });

  // ── Admin-only project control
  const admin = Router(); admin.use(requireAdmin);
  admin.patch('/:id', async (req, res) => {
    const b = parse(z.object({ actual_effort_days: z.number().min(0).max(10000).optional(), name: z.string().min(1).max(200).optional() }), req.body);
    const p = await ownedProject(db, req.params.id, req.user!);
    await db.query('update projects set actual_effort_days = coalesce($2, actual_effort_days), name = coalesce($3, name) where id = $1', [p.id, b.actual_effort_days ?? null, b.name ?? null]);
    await audit(db, req.user, 'project.update', 'project', p.id, b); res.json({ ok: true });
  });
  admin.post('/:id/milestones', async (req, res) => {
    const p = await ownedProject(db, req.params.id, req.user!);
    const b = parse(z.object({ title: z.string().min(1).max(200), description: z.string().max(600).optional(), due_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }), req.body);
    const n = await db.one<any>('select coalesce(max(sort),-1)+1 as n from milestones where project_id = $1', [p.id]);
    res.status(201).json(await db.one('insert into milestones (project_id, title, description, due_date, sort) values ($1,$2,$3,$4,$5) returning *', [p.id, b.title, b.description ?? null, b.due_date ?? null, n.n]));
  });
  admin.patch('/milestones/:mid', async (req, res) => {
    const b = parse(z.object({ status: z.enum(['pending', 'in_progress', 'review', 'completed']).optional(), progress_note: z.string().max(1000).optional(), due_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(), title: z.string().min(1).max(200).optional() }), req.body);
    const m = await db.one<any>('select m.*, p.user_id, p.ref, p.id as pid from milestones m join projects p on p.id = m.project_id where m.id = $1', [uuidParam(req.params.mid)]);
    if (!m) throw new HttpError(404, 'Not found');
    await db.query(`update milestones set status = coalesce($2,status), progress_note = coalesce($3,progress_note), due_date = case when $4::boolean then $5::date else due_date end, title = coalesce($6,title),
      completed_at = case when $2 = 'completed' then now() when $2 is not null then null else completed_at end where id = $1`, [m.id, b.status ?? null, b.progress_note ?? null, b.due_date !== undefined, b.due_date ?? null, b.title ?? null]);
    await audit(db, req.user, 'milestone.update', 'project', m.pid, { milestone: m.id, ...b });
    if (b.status || b.progress_note) await notify(db, m.user_id, 'milestone', `Progress on ${m.ref}`, `${m.title}${b.status ? ` — ${b.status.replace('_', ' ')}` : ''}`, `/app/projects/${m.pid}`, { email: true });
    res.json({ ok: true });
  });
  admin.patch('/revisions/:rid', async (req, res) => {
    const b = parse(z.object({ status: z.enum(['accepted', 'declined', 'done']).optional(), classification: z.enum(['within_scope', 'scope_change', 'unclear']).optional() }), req.body);
    const rv = await db.one<any>('select rv.*, p.user_id, p.ref, p.id as pid from revision_requests rv join projects p on p.id = rv.project_id where rv.id = $1', [uuidParam(req.params.rid)]);
    if (!rv) throw new HttpError(404, 'Not found');
    await db.tx(async (q) => {
      await q.query('update revision_requests set status = coalesce($2,status), classification = coalesce($3,classification) where id = $1', [rv.id, b.status ?? null, b.classification ?? null]);
      await audit(q, req.user, 'revision.update', 'project', rv.pid, { revision: rv.id, ...b });
      // A declined request does not use up the client's change token.
      if (b.status === 'declined') await refundTokenForRevision(q, rv.id, req.user!, 'Request declined');
    });
    if (b.status) await notify(db, rv.user_id, 'revision', `Revision request ${b.status}`, rv.ref, `/app/projects/${rv.pid}`, { email: true });
    res.json({ ok: true });
  });
  /** Turns the detected scope change into a DRAFT change quotation. The admin still prices, approves and issues it. */
  admin.post('/revisions/:rid/change-quote', async (req, res) => {
    const rv = await db.one<any>('select rv.*, p.enquiry_id from revision_requests rv join projects p on p.id = rv.project_id where rv.id = $1', [uuidParam(req.params.rid)]);
    if (!rv) throw new HttpError(404, 'Not found');
    if (rv.change_quotation_id) throw new HttpError(409, 'A change quotation already exists for this request.');
    const a = rv.analysis as ReturnType<typeof analyseScopeChange>;
    const cat = await loadCatalogue(db);
    const lines: any[] = a.new_features.map((f) => { const it = cat.find((c) => c.code === `feat.${f.key}`); return { code: it?.code ?? null, kind: it?.kind ?? 'service', label: f.label + (it ? '' : ' (PRICE TO BE SET)'), qty: 1, unit_price_kobo: it?.unit_price_kobo ?? 0, effort_days: it?.effort_days ?? 0, origin: it ? 'catalogue' : 'custom' }; });
    const pg = cat.find((c) => c.code === 'page.extra');
    if (a.extra_pages && pg) lines.push({ code: pg.code, kind: 'page', label: `Additional pages (${a.extra_pages})`, qty: a.extra_pages, unit_price_kobo: pg.unit_price_kobo, effort_days: a.extra_pages * pg.effort_days, origin: 'catalogue' });
    if (!lines.length) lines.push({ code: null, kind: 'service', label: 'Change request (scope and price to be set)', qty: 1, unit_price_kobo: 0, effort_days: 0, origin: 'custom' });
    const parent = await db.one<any>(`select id from quotations where enquiry_id = $1 and kind='original' and status='accepted'`, [rv.enquiry_id]);
    const t = totalsFromLines(lines, 0, 100);
    const id = await db.tx(async (q) => {
      const v = await q.one<{ v: number }>('select coalesce(max(version),0)+1 as v from quotations where enquiry_id = $1', [rv.enquiry_id]);
      const n = await q.one<{ id: string }>(`insert into quotations (enquiry_id, version, kind, parent_quotation_id, title, description, subtotal_kobo, discount_kobo, total_kobo, deposit_pct, deposit_kobo, balance_kobo, scope, deliverables, milestones, timeline_weeks, effort_days, notes, created_by)
        values ($1,$2,'change',$3,$4,$5,$6,0,$7,100,$7,0,$8::jsonb,'[]'::jsonb,'[]'::jsonb,1,$9,$10,$11) returning id`,
        [rv.enquiry_id, v!.v, parent?.id ?? null, 'Change request', rv.description.slice(0, 1000), t.subtotal_kobo, t.total_kobo, JSON.stringify([...a.new_features.map((f) => `Add: ${f.label}`), ...a.removed.map((f) => `Remove: ${f.label}`)]), a.estimated_additional_effort_days, `Generated from revision request. Detection method: ${a.method}. ${a.notes.join(' ')}`, req.user!.id]);
      let i = 0; for (const l of lines) await q.query('insert into quotation_line_items (quotation_id, code, kind, label, qty, unit_price_kobo, total_kobo, effort_days, origin, sort) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)', [n!.id, l.code, l.kind, l.label, l.qty, l.unit_price_kobo, Math.round(l.qty * l.unit_price_kobo), l.effort_days, l.origin, i++]);
      await q.query(`update revision_requests set change_quotation_id = $2, status = 'quoted' where id = $1`, [rv.id, n!.id]);
      // New work is paid for by the change quotation, so a token spent on this request goes back to the client.
      await refundTokenForRevision(q, rv.id, req.user!, 'Quoted as new work instead');
      await audit(q, req.user, 'quotation.change_draft', 'quotation', n!.id, { revision: rv.id });
      return n!.id;
    });
    res.status(201).json({ id, enquiry_id: rv.enquiry_id });
  });
  r.use(admin);
  return r;
}
