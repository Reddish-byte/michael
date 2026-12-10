import crypto from 'node:crypto';
import type { Db, Q } from './db';
import { buildQuoteDraft, CatalogueItem, DEFAULT_RULES, PricingRules, STANDARD_DEPOSIT_PCT, totalsFromLines, naira } from '../../shared/pricing';
import { Answers, Category } from '../../shared/questionnaire';
import { latestAssessment, loadAnswers } from './assess';
import { audit } from './audit';
import type { AuthUser } from './security';

export async function loadCatalogue(q: Q): Promise<CatalogueItem[]> {
  return q.query<CatalogueItem>('select code, kind, label, description, unit_price_kobo, unit, effort_days, active from service_catalogue order by kind, label');
}
export async function loadRules(q: Q): Promise<PricingRules> {
  const rows = await q.query<{ key: string; value: any }>('select key, value from pricing_rules');
  const r: any = { ...DEFAULT_RULES };
  for (const x of rows) r[x.key] = x.value;
  r.deposit_pct = STANDARD_DEPOSIT_PCT; // locked: a stored value can never change the standard deposit
  return r;
}

/** Client-readable scope from CONFIRMED requirements only (inferred/missing never enter scope). */
export function buildScope(reqs: { key: string; label: string; status: string; detail?: string | null }[]): string[] {
  const conf = reqs.filter((r) => r.status === 'confirmed');
  const feats = conf.filter((r) => !/^(page:|custom|provider:)/.test(r.key)).map((r) => r.label);
  const pages = conf.filter((r) => r.key.startsWith('page:')).map((r) => r.label.replace(/^Page: /, ''));
  const providers = conf.filter((r) => r.key.startsWith('provider:')).map((r) => r.label.replace(/^Payment method: /, ''));
  const custom = conf.filter((r) => r.key.startsWith('custom')).map((r) => (r.key === 'custom_requirements' ? `Custom requirement: ${r.detail}` : `Your request: ${r.detail}`));
  return [...feats.sort(), ...(pages.length ? [`Pages: ${pages.join(', ')}`] : []), ...(providers.length ? [`Payment methods: ${providers.join(', ')}`] : []), ...custom];
}

export type LineInput = { code?: string | null; kind?: string; label: string; qty: number; unit_price_kobo: number; effort_days?: number; origin?: string };

function defaultMilestones(weeks: number) {
  const w = (f: number) => Math.max(1, Math.round(weeks * f));
  return [
    { title: 'Discovery & design direction', description: 'Confirm requirements, structure and visual direction.', offset_weeks: w(0.25) },
    { title: 'Core build', description: 'Build the main functionality and pages.', offset_weeks: w(0.6) },
    { title: 'Review & refinement', description: 'Client review, revisions within scope, testing.', offset_weeks: w(0.85) },
    { title: 'Launch & handover', description: 'Deployment, documentation and handover.', offset_weeks: w(1) },
  ];
}

/** Once the deposit on an accepted original quotation is paid (or being paid), that quotation is final: changes go through change quotations. */
export async function assertOriginalNotLocked(q: Q, enquiryId: string) {
  const locked = await q.one(`select 1 from payments p join quotations qt on qt.id = p.quotation_id where qt.enquiry_id = $1 and qt.kind = 'original' and qt.status = 'accepted' and p.kind = 'deposit' and p.status in ('paid','needs_review')`, [enquiryId]);
  if (locked) throw Object.assign(new Error('The deposit on the accepted quotation has been paid. Use a change quotation for any further work.'), { status: 409 });
}

async function nextVersion(q: Q, enquiryId: string) {
  return (await q.one<{ v: number }>('select coalesce(max(version),0)+1 as v from quotations where enquiry_id = $1', [enquiryId]))!.v;
}

export async function createDraftFromAssessment(db: Db, enquiryId: string, actor: AuthUser) {
  await assertOriginalNotLocked(db, enquiryId);
  const enq = await db.one<any>('select * from enquiries where id = $1', [enquiryId]);
  const asmt = await latestAssessment(db, enquiryId);
  if (!enq || !asmt) throw new Error('Run an assessment first');
  const answers: Answers = await loadAnswers(db, enquiryId);
  const draft = buildQuoteDraft({
    category: enq.category as Category, answers, requirements: asmt.requirements, complexity: asmt.overall_complexity,
    catalogue: await loadCatalogue(db), rules: await loadRules(db),
  });
  const weeks = Math.max(2, Math.ceil(draft.effort_days / 5));
  const brief = asmt.technical_brief ?? {};
  const scope = buildScope(asmt.requirements);
  const title = enq.title || `${String(enq.category).replace('_', ' ')} project`;
  // Client-facing description (never the internal assessment text). Editable by the admin before approval.
  const headline = asmt.requirements.filter((r: any) => r.status === 'confirmed' && !/^(page:|custom|provider:)/.test(r.key)).map((r: any) => r.label).slice(0, 5);
  const catLabel = ({ business_website: 'business website', ecommerce: 'e-commerce', real_estate: 'real-estate', portfolio: 'portfolio', booking: 'booking-system', web_app: 'web application', custom_software: 'custom software', other: 'bespoke' } as Record<string, string>)[enq.category] ?? 'digital';
  const description = `${/^[aeiou]/i.test(catLabel) ? 'An' : 'A'} ${catLabel} project designed and built to your requirements${headline.length ? `, including ${headline.join(', ')}` : ''}.`;
  return db.tx(async (q) => {
    const version = await nextVersion(q, enquiryId);
    const qt = await q.one<{ id: string }>(
      `insert into quotations (enquiry_id, assessment_id, version, title, description, subtotal_kobo, discount_kobo, total_kobo, deposit_pct, deposit_kobo, balance_kobo,
         scope, deliverables, milestones, timeline_weeks, effort_days, notes, created_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14::jsonb,$15,$16,$17,$18) returning id`,
      [enquiryId, asmt.id, version, title, description, draft.subtotal_kobo, draft.discount_kobo, draft.total_kobo, draft.deposit_pct, draft.deposit_kobo, draft.balance_kobo,
        JSON.stringify(scope), JSON.stringify(brief.deliverables ?? []), JSON.stringify(defaultMilestones(weeks)), weeks, draft.effort_days,
        [draft.unpriced.length ? `UNPRICED (add custom lines): ${draft.unpriced.map((u) => u.label).join('; ')}` : '', ...draft.assumptions].filter(Boolean).join('\n') || null, actor.id]);
    let i = 0;
    for (const l of draft.lines)
      await q.query('insert into quotation_line_items (quotation_id, code, kind, label, qty, unit_price_kobo, total_kobo, effort_days, origin, sort) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
        [qt!.id, l.code, l.kind, l.label, l.qty, l.unit_price_kobo, l.total_kobo, l.effort_days, l.origin, i++]);
    await audit(q, actor, 'quotation.draft', 'quotation', qt!.id, { enquiryId, version, unpriced: draft.unpriced.length });
    return { id: qt!.id, unpriced: draft.unpriced, assumptions: draft.assumptions };
  });
}

export async function updateDraft(db: Db, quoteId: string, patch: { title?: string; description?: string; scope?: string[]; deliverables?: string[]; milestones?: any[]; timeline_weeks?: number; notes?: string; client_notes?: string; discount_kobo?: number; deposit_pct?: number; lines?: LineInput[] }, actor: AuthUser) {
  return db.tx(async (q) => {
    const cur = await q.one<any>('select * from quotations where id = $1 for update', [quoteId]);
    if (!cur) throw Object.assign(new Error('Not found'), { status: 404 });
    if (cur.status !== 'draft') throw Object.assign(new Error('Only draft quotations can be edited. Create a new version.'), { status: 409 });
    let lines: any[];
    if (patch.lines) {
      await q.query('delete from quotation_line_items where quotation_id = $1', [quoteId]);
      lines = patch.lines;
      let i = 0;
      for (const l of lines)
        await q.query('insert into quotation_line_items (quotation_id, code, kind, label, qty, unit_price_kobo, total_kobo, effort_days, origin, sort) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
          [quoteId, l.code ?? null, l.kind ?? 'service', l.label, l.qty, l.unit_price_kobo, Math.round(l.qty * l.unit_price_kobo), l.effort_days ?? 0, l.origin ?? 'custom', i++]);
    } else lines = await q.query('select qty, unit_price_kobo, effort_days from quotation_line_items where quotation_id = $1', [quoteId]);
    const t = totalsFromLines(lines, patch.discount_kobo ?? Number(cur.discount_kobo), patch.deposit_pct ?? cur.deposit_pct);
    const effort = lines.reduce((a, l) => a + (l.effort_days ?? 0), 0);
    await q.query(
      `update quotations set title=$2, description=$3, scope=$4::jsonb, deliverables=$5::jsonb, milestones=$6::jsonb, timeline_weeks=$7, notes=$8,
         subtotal_kobo=$9, discount_kobo=$10, total_kobo=$11, deposit_pct=$12, deposit_kobo=$13, balance_kobo=$14, effort_days=$15, client_notes=$16 where id=$1`,
      [quoteId, patch.title ?? cur.title, patch.description ?? cur.description, JSON.stringify(patch.scope ?? cur.scope), JSON.stringify(patch.deliverables ?? cur.deliverables),
        JSON.stringify(patch.milestones ?? cur.milestones), patch.timeline_weeks ?? cur.timeline_weeks, patch.notes ?? cur.notes,
        t.subtotal_kobo, t.discount_kobo, t.total_kobo, t.deposit_pct, t.deposit_kobo, t.balance_kobo, patch.lines ? Math.round(effort * 10) / 10 : cur.effort_days,
        patch.client_notes !== undefined ? (patch.client_notes.trim() || null) : cur.client_notes]); // '' clears the customer-visible note
    await audit(q, actor, 'quotation.edit', 'quotation', quoteId, { total: t.total_kobo });
    return t;
  });
}

export function renderAgreement(clauses: { key: string; title: string; body: string }[], ctx: { client_name: string; business?: string | null; project_name: string; project_ref: string; quotation_version: number; scope: string[]; deliverables: string[]; total: number; deposit: number; balance: number; deposit_pct: number; timeline_weeks: number }) {
  const vars: Record<string, string> = {
    client_name: ctx.client_name, business_suffix: ctx.business ? ` (${ctx.business})` : '', project_name: ctx.project_name, project_ref: ctx.project_ref,
    quotation_version: String(ctx.quotation_version), scope: ctx.scope.map((s) => `• ${s}`).join('\n') || '• (see quotation)', deliverables: ctx.deliverables.map((s) => `• ${s}`).join('\n') || '• (see quotation)',
    total: naira(ctx.total), deposit: naira(ctx.deposit), balance: naira(ctx.balance), deposit_pct: String(ctx.deposit_pct), balance_pct: String(100 - ctx.deposit_pct), timeline_weeks: String(ctx.timeline_weeks),
  };
  return clauses.map((c) => ({ key: c.key, title: c.title, body: c.body.replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] ?? '') }));
}

export const contentHash = (obj: unknown) => crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex');

export async function approveQuote(db: Db, quoteId: string, actor: AuthUser) {
  return db.tx(async (q) => {
    const cur = await q.one<any>('select * from quotations where id = $1 for update', [quoteId]);
    if (!cur) throw Object.assign(new Error('Not found'), { status: 404 });
    if (cur.status !== 'draft') throw Object.assign(new Error('Only drafts can be approved'), { status: 409 });
    const n = await q.one<{ c: number }>('select count(*)::int as c from quotation_line_items where quotation_id = $1', [quoteId]);
    if (!n || n.c === 0 || cur.total_kobo <= 0) throw Object.assign(new Error('Quotation has no priced line items'), { status: 422 });
    await q.query(`update quotations set status='approved', approved_by=$2, approved_at=now() where id=$1`, [quoteId, actor.id]);
    await audit(q, actor, 'quotation.approve', 'quotation', quoteId);
  });
}

/** Issue = freeze + snapshot the agreement. The agreement version binds template version, quotation version and content hash. */
export async function issueQuote(db: Db, quoteId: string, actor: AuthUser, opts: { ackUnreviewed?: boolean } = {}) {
  return db.tx(async (q) => {
    const cur = await q.one<any>('select * from quotations where id = $1 for update', [quoteId]);
    if (!cur) throw Object.assign(new Error('Not found'), { status: 404 });
    if (cur.status !== 'approved') throw Object.assign(new Error('Approve the quotation before issuing it'), { status: 409 });
    const enq = await q.one<any>('select e.*, u.name as client_name, u.email, p.business from enquiries e join users u on u.id = e.user_id left join client_profiles p on p.user_id = u.id where e.id = $1', [cur.enquiry_id]);
    const tpl = await q.one<any>(`select * from agreement_templates where key = 'studio-services' and active order by version desc limit 1`);
    if (!tpl) throw Object.assign(new Error('No active agreement template'), { status: 500 });
    if (tpl.legal_review_status !== 'approved' && !opts.ackUnreviewed)
      throw Object.assign(new Error('The agreement template has not been marked as legally reviewed. Have a qualified Nigerian commercial lawyer review it, or explicitly acknowledge the risk to issue anyway.'), { status: 409, code: 'unreviewed_agreement' });
    if (tpl.legal_review_status !== 'approved') await audit(q, actor, 'quotation.issue_unreviewed_agreement', 'quotation', quoteId, { template_version: tpl.version, review_status: tpl.legal_review_status });
    const rendered = renderAgreement(tpl.clauses, {
      client_name: enq.client_name || enq.email, business: enq.business, project_name: cur.title, project_ref: enq.ref, quotation_version: cur.version,
      scope: cur.scope, deliverables: cur.deliverables, total: cur.total_kobo, deposit: cur.deposit_kobo, balance: cur.balance_kobo, deposit_pct: cur.deposit_pct, timeline_weeks: cur.timeline_weeks,
    });
    const lines = await q.query('select code, label, qty, unit_price_kobo, total_kobo from quotation_line_items where quotation_id = $1 order by sort', [quoteId]);
    const hash = contentHash({ rendered, total: cur.total_kobo, deposit: cur.deposit_kobo, balance: cur.balance_kobo, lines, version: cur.version, template_version: tpl.version });
    await q.query('insert into agreement_versions (quotation_id, template_id, template_version, rendered, content_hash) values ($1,$2,$3,$4::jsonb,$5)', [quoteId, tpl.id, tpl.version, JSON.stringify(rendered), hash]);
    if (cur.kind === 'original') await assertOriginalNotLocked(q, cur.enquiry_id);
    // An earlier ACCEPTED original with no paid deposit is replaced too (its open checkout is closed); the client must accept the new one.
    await q.query(`update payments set status = 'abandoned', failure_reason = 'quotation superseded' where status = 'pending' and quotation_id in (select id from quotations where enquiry_id = $1 and id <> $2 and kind = $3 and status in ('approved','issued','accepted'))`, [cur.enquiry_id, quoteId, cur.kind]);
    await q.query(`update quotations set status='superseded' where enquiry_id=$1 and id<>$2 and kind=$3 and (status in ('approved','issued') or (status = 'accepted' and kind = 'original'))`, [cur.enquiry_id, quoteId, cur.kind]);
    await q.query(`update quotations set status='issued', issued_at=now() where id=$1`, [quoteId]);
    await audit(q, actor, 'quotation.issue', 'quotation', quoteId, { version: cur.version, hash });
    return { hash, enquiry: enq, quote: cur };
  });
}
