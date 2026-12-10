import { Router } from 'express';
import type { NextFunction, Request, Response } from 'express';
import multer from 'multer';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream';
import { z } from 'zod';
import { config } from '../config';
import type { Db } from '../lib/db';
import { audit, makeRef, notifyAdmins, notify } from '../lib/audit';
import { HttpError, ownedEnquiry, parse, uuidParam } from '../lib/http';
import { rateLimit, requireAuth, sha256 } from '../lib/security';
import { BUDGET_BANDS, CATEGORIES, Category, QUESTIONS, TIMELINES, validateAnswer, visibleQuestions, isAnswered } from '../../shared/questionnaire';
import { CLIENT_EDITABLE, canTransition, Status } from '../../shared/workflow';
import { CATEGORIES as ASSET_CATEGORIES, safeName, scanBuffer, validateUpload } from '../lib/files';
import { latestAssessment, loadAnswers, runAssessment } from '../lib/assess';
import { trackBackground } from '../lib/background';
import { activeStore, storeFor, StorageError, type StorageKind } from '../lib/storage';
import { applyProviderStatus, initPayment, settleMock, settleVerified } from '../lib/payments';
import { verifyTransaction } from '../lib/paystack';
import { config as cfg } from '../config';

/**
 * Upload parsing is held in memory, so every dimension of a multipart request is bounded (not just the file):
 *  - fileSize: the 25 MB (MAX_UPLOAD_MB) per-file cap;  files/parts/fields: a legitimate upload is 1 file + at most 3 short text fields;
 *  - fieldSize: a text field (description/category/kind) is at most 4 KB.  Without these, a signed-in user could send thousands of fields and exhaust memory.
 */
export const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: config.maxUploadBytes, files: 1, fields: 6, parts: 8, fieldSize: 4096, fieldNameSize: 50, headerPairs: 50 },
});

/** Multipart framing + the few short fields: anything declared larger than the file cap plus this is refused before a byte is read. */
const UPLOAD_OVERHEAD_BYTES = 256 * 1024;
/** How long a refused upload's connection stays open (not read from) so the client can receive the 413 before the connection is closed. */
const REFUSAL_LINGER_MS = 1000;
/**
 * Answer 413 to an upload WITHOUT reading any more of its body, then close the connection shortly afterwards ("lingering close").
 * Closing at once is what `Connection: close` does, but closing a socket that still holds unread request data makes the OS send a reset,
 * and a reset can destroy the 413 before the client reads it (the client then sees only ECONNRESET — observed on Windows, and on Linux under timing changes).
 * While lingering nothing is read: the request is paused, so the kernel buffers fill and the sender is throttled; the socket is then destroyed regardless.
 */
function refuseUploadBody(req: Request, res: Response) {
  req.unpipe(); req.removeAllListeners('data'); req.removeAllListeners('readable'); // detach every consumer (multer's parser and its drain)
  req.read(0); req.pause(); // mark the body as handled so Node does not "dump" (read and discard) it after the response, and stop reading
  const sock = req.socket as (typeof req.socket & { destroySoon?: () => void }) | undefined;
  const close = setTimeout(() => sock?.destroy(), REFUSAL_LINGER_MS); close.unref();
  sock?.once('close', () => clearTimeout(close));
  // If the client itself asked for `Connection: close`, Node would destroy the socket the moment the 413 is flushed (same reset race).
  // For this refused connection only, let that step send our FIN (no more data from us) and leave the teardown to the timer above.
  if (sock && typeof sock.destroySoon === 'function') sock.destroySoon = () => { sock.end(); };
  res.status(413).json({ error: 'File too large' });
}

export function rejectOversizedUpload(req: Request, res: Response, next: NextFunction) {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > config.maxUploadBytes + UPLOAD_OVERHEAD_BYTES) return refuseUploadBody(req, res); // refused on its headers; the body is never read
  next(); // chunked uploads (no Content-Length) are still stopped by the multer limits above, and their total size by boundedUpload below
}

/**
 * multer.single(field) with a cap on the TOTAL body of a chunked upload (no Content-Length), at the same limit rejectOversizedUpload applies to a declared size.
 * Why: when multer hits a limit (e.g. an oversized text field) it drains — reads and discards — the rest of the body before answering. Memory stays flat, but a
 * chunked body never ends until the client stops, so one request could hold a connection and keep the server reading indefinitely (measured: 787 MB in 8 s, no answer).
 * Requests with a Content-Length are already bounded (Node enforces the declared length, and anything over the limit is refused on its headers), so this never fires for them.
 */
const UPLOAD_BODY_LIMIT = config.maxUploadBytes + UPLOAD_OVERHEAD_BYTES;
export function boundedUpload(field: string) {
  const parseUpload = upload.single(field);
  return (req: Request, res: Response, next: NextFunction) => {
    let received = 0; let stopped = false;
    parseUpload(req, res, (err?: unknown) => { if (!stopped) next(err); });
    if (!req.readableFlowing) return; // multer did not take the body (not multipart): nothing to count, and a listener would start a flow nobody consumes
    req.on('data', (chunk: Buffer) => { // multer piped the body synchronously above, so this listener sees every chunk alongside it
      received += chunk.length;
      if (stopped || received <= UPLOAD_BODY_LIMIT) return;
      stopped = true; // from here multer's own callback is ignored: this request has its answer
      if (res.headersSent) { req.socket?.destroy(); return; }
      refuseUploadBody(req, res);
    });
  };
}

/** Validate, scan and store an uploaded file. Returns the asset row. */
export async function storeAsset(db: Db, userId: string, file: Express.Multer.File | undefined, meta: { enquiryId?: string | null; projectId?: string | null; kind: 'client' | 'deliverable' | 'message'; category?: string; description?: string }) {
  if (!file) throw new HttpError(400, 'No file received');
  const v = validateUpload(file.originalname, file.buffer);
  if (!v.ok) throw new HttpError(415, v.error);
  const scan = await scanBuffer(file.buffer);
  if (scan === 'infected') throw new HttpError(422, 'The file was rejected by the malware scanner.');
  // A scanner IS configured but could not give an answer: fail closed rather than store an unchecked file.
  if (scan === 'error') throw new HttpError(503, 'We could not safely check this file right now. Please try again shortly.');
  const store = activeStore();
  const stored = crypto.randomBytes(24).toString('hex') + '.' + v.ext; // random, never derived from the client's file name
  try { await store.put(stored, file.buffer, { contentType: v.mime }); }
  catch (e) { console.error('[storage] upload failed:', e instanceof StorageError ? e.message : 'unexpected error'); throw new HttpError(503, 'File storage is temporarily unavailable. Please try again shortly.'); }
  const cat = (ASSET_CATEGORIES as readonly string[]).includes(meta.category ?? '') ? meta.category! : 'other';
  try {
    return await db.one<any>(
      `insert into uploaded_assets (enquiry_id, project_id, user_id, kind, category, description, original_name, stored_name, mime, size, sha256, scan_status, storage)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) returning id, original_name, category, description, mime, size, scan_status, kind, created_at`,
      [meta.enquiryId ?? null, meta.projectId ?? null, userId, meta.kind, cat, (meta.description ?? '').slice(0, 500) || null, safeName(file.originalname), stored, v.mime, file.size, sha256(file.buffer), scan, store.kind]);
  } catch (e) {
    await store.delete(stored).catch(() => {}); // do not leave an orphaned object behind a failed insert
    throw e;
  }
}

const answerSchema = z.object({
  values: z.array(z.string().max(80)).max(30).optional(), text: z.string().max(4000).optional(), other: z.string().max(2000).optional(),
  unsure: z.boolean().optional(), skipped: z.boolean().optional(), note: z.string().max(2000).optional(),
});

/** The ONLY quotation columns a customer receives. `notes` (internal pricing assumptions, generated analysis) is deliberately absent; `client_notes` is the customer-visible note. */
const CLIENT_QUOTATION_FIELDS = ['id', 'enquiry_id', 'version', 'kind', 'parent_quotation_id', 'status', 'currency', 'subtotal_kobo', 'discount_kobo', 'total_kobo', 'deposit_pct', 'deposit_kobo', 'balance_kobo',
  'title', 'description', 'scope', 'deliverables', 'milestones', 'timeline_weeks', 'client_notes', 'issued_at', 'accepted_at', 'created_at'] as const;

export function clientRoutes(db: Db) {
  const r = Router();
  r.get('/questionnaire', (_req, res) => res.json({ categories: CATEGORIES, questions: QUESTIONS, budgetBands: BUDGET_BANDS, timelines: TIMELINES, assetCategories: ASSET_CATEGORIES }));

  // Fake-checkout confirmation: a hard 404 for EVERY caller (signed in or not) unless mock mode is explicitly on outside production.
  r.all('/payments/mock-confirm', (_req, _res, next) => (config.mockPaymentsAllowed ? next() : next(new HttpError(404, 'Not found'))));

  r.use(requireAuth);

  r.post('/enquiries', rateLimit('enq-create', 20, 3_600_000, (q) => q.user!.id), async (req, res) => {
    const { category } = parse(z.object({ category: z.enum(CATEGORIES.map((c) => c.value) as [Category, ...Category[]]) }), req.body);
    const e = await db.one<any>('insert into enquiries (ref, user_id, category) values ($1,$2,$3) returning *', [makeRef('CRS'), req.user!.id, category]);
    await audit(db, req.user, 'enquiry.create', 'enquiry', e.id, { category });
    res.status(201).json(e);
  });

  r.get('/enquiries', async (req, res) => {
    res.json(await db.query(`select e.id, e.ref, e.category, e.status, e.title, e.created_at, e.updated_at, p.id as project_id from enquiries e left join projects p on p.enquiry_id = e.id where e.user_id = $1 order by e.updated_at desc`, [req.user!.id]));
  });

  r.get('/enquiries/:id', async (req, res) => {
    const e = await ownedEnquiry(db, req.params.id, req.user!);
    const [answers, assets, clar, project] = await Promise.all([
      loadAnswers(db, e.id),
      db.query('select id, original_name, category, description, mime, size, scan_status, created_at from uploaded_assets where enquiry_id = $1 and kind = $2 order by created_at', [e.id, 'client']),
      // Clients only ever see clarifications the admin approved and sent.
      db.query(`select c.id, c.question, c.status, c.sent_at, (select r.answer from clarification_responses r where r.clarification_id = c.id order by r.created_at desc limit 1) as answer
                from clarification_requests c where c.enquiry_id = $1 and c.status in ('sent','answered') order by c.created_at`, [e.id]),
      db.one('select id from projects where enquiry_id = $1', [e.id]),
    ]);
    res.json({ enquiry: e, answers, assets, clarifications: clar, project_id: project?.id ?? null, editable: CLIENT_EDITABLE.includes(e.status) });
  });

  r.put('/enquiries/:id/answers', async (req, res) => {
    const e = await ownedEnquiry(db, req.params.id, req.user!);
    if (!CLIENT_EDITABLE.includes(e.status)) throw new HttpError(409, 'This enquiry can no longer be edited.');
    const b = parse(z.object({ answers: z.record(z.string(), answerSchema).default({}), title: z.string().trim().max(160).optional(), custom_requirements: z.string().max(6000).optional(), current_step: z.number().int().min(0).max(200).optional() }), req.body);
    const merged = { ...(await loadAnswers(db, e.id)), ...b.answers };
    const visible = new Set(visibleQuestions(e.category, merged).map((q) => q.id));
    await db.tx(async (q) => {
      for (const [qid, a] of Object.entries(b.answers)) {
        const qd = QUESTIONS.find((x) => x.id === qid);
        if (!qd || !visible.has(qid)) throw new HttpError(400, `Unknown or hidden question: ${qid}`);
        const bad = validateAnswer(qd, a); if (bad) throw new HttpError(400, `${qid}: ${bad}`);
        const prev = await q.one('select answer from questionnaire_responses where enquiry_id = $1 and question_id = $2', [e.id, qid]);
        if (prev) await q.query('insert into questionnaire_response_history (enquiry_id, question_id, answer) values ($1,$2,$3::jsonb)', [e.id, qid, JSON.stringify(prev.answer)]);
        if (!isAnswered(a)) await q.query('delete from questionnaire_responses where enquiry_id = $1 and question_id = $2', [e.id, qid]);
        else await q.query(`insert into questionnaire_responses (enquiry_id, question_id, answer) values ($1,$2,$3::jsonb)
                            on conflict (enquiry_id, question_id) do update set answer = excluded.answer, updated_at = now()`, [e.id, qid, JSON.stringify(a)]);
      }
      await q.query(`update enquiries set title = coalesce($2, title), custom_requirements = coalesce($3, custom_requirements), current_step = coalesce($4, current_step), updated_at = now() where id = $1`,
        [e.id, b.title ?? null, b.custom_requirements ?? null, b.current_step ?? null]);
    });
    res.json({ ok: true, savedAt: new Date().toISOString() });
  });

  r.post('/enquiries/:id/submit', async (req, res) => {
    const e = await ownedEnquiry(db, req.params.id, req.user!);
    if (e.status !== 'draft') throw new HttpError(409, 'Already submitted');
    const answers = await loadAnswers(db, e.id);
    if (Object.keys(answers).length < 2 && !e.custom_requirements.trim()) throw new HttpError(422, 'Please answer a few questions or describe your project first.');
    await db.tx(async (q) => {
      await q.query(`update enquiries set status='submitted', submitted_at=now(), updated_at=now() where id=$1`, [e.id]);
      await audit(q, req.user, 'enquiry.submit', 'enquiry', e.id);
      await notifyAdmins(q, 'enquiry', `New enquiry ${e.ref}`, `${e.category.replace('_', ' ')} — ${req.user!.email}`, `/admin/enquiries/${e.id}`);
    });
    // Assessment runs in the background so the client is never kept waiting on the AI call.
    trackBackground(runAssessment(db, e.id, null, { trigger: 'submit' }).catch(async (err) => { console.error('[assessment]', err); await notifyAdmins(db, 'ops', `Automatic assessment failed — ${e.ref}`, 'Open the enquiry and use "Re-run assessment".', `/admin/enquiries/${e.id}`).catch(() => {}); })); // tracked: a graceful shutdown waits for it (bounded) before closing the database
    res.json({ ok: true });
  });

  r.post('/enquiries/:id/cancel', async (req, res) => {
    const e = await ownedEnquiry(db, req.params.id, req.user!);
    if (!['draft', 'submitted'].includes(e.status)) throw new HttpError(409, 'Contact the studio to cancel at this stage.');
    await db.query(`update enquiries set status='cancelled', updated_at=now() where id=$1`, [e.id]);
    await audit(db, req.user, 'enquiry.cancel', 'enquiry', e.id); res.json({ ok: true });
  });

  // ── Assets
  r.post('/enquiries/:id/assets', rateLimit('upload', 60, 3_600_000, (q) => q.user!.id), rejectOversizedUpload, boundedUpload('file'), async (req, res) => {
    const e = await ownedEnquiry(db, req.params.id, req.user!);
    if (['completed', 'cancelled'].includes(e.status)) throw new HttpError(409, 'Enquiry is closed.');
    const a = await storeAsset(db, req.user!.id, req.file, { enquiryId: e.id, kind: 'client', category: String(req.body.category ?? ''), description: String(req.body.description ?? '') });
    await audit(db, req.user, 'asset.upload', 'enquiry', e.id, { asset: a.id });
    res.status(201).json(a);
  });
  r.delete('/assets/:id', async (req, res) => {
    const a = await db.one<any>('select a.*, e.status as enq_status from uploaded_assets a left join enquiries e on e.id = a.enquiry_id where a.id = $1', [uuidParam(req.params.id)]);
    if (!a || a.user_id !== req.user!.id || a.kind !== 'client' || (a.enq_status && !CLIENT_EDITABLE.includes(a.enq_status))) throw new HttpError(404, 'Not found');
    await db.query('delete from uploaded_assets where id = $1', [a.id]);
    // The record is gone; remove the bytes too. A storage hiccup must not resurrect the record, so it is only logged.
    try { await storeFor(a.storage as StorageKind).delete(a.stored_name); } catch (e) { console.error('[storage] could not delete object for removed asset', a.id, e instanceof StorageError ? e.message : ''); }
    await audit(db, req.user, 'asset.delete', 'asset', a.id); res.json({ ok: true });
  });
  r.get('/assets/:id/download', async (req, res) => {
    const a = await db.one<any>('select a.*, e.user_id as enq_owner, p.user_id as proj_owner from uploaded_assets a left join enquiries e on e.id = a.enquiry_id left join projects p on p.id = a.project_id where a.id = $1', [uuidParam(req.params.id)]);
    const owner = a?.enq_owner ?? a?.proj_owner ?? a?.user_id;
    if (!a || (req.user!.role !== 'admin' && owner !== req.user!.id)) throw new HttpError(404, 'Not found');
    if (a.scan_status === 'infected') throw new HttpError(403, 'Blocked');
    // Authorisation has passed. Fetch the bytes from wherever THIS file actually lives (a legacy local file stays reachable after the switch to R2).
    let obj;
    try { obj = await storeFor(a.storage as StorageKind).get(a.stored_name); }
    catch (e) { console.error('[storage] download failed for asset', a.id, e instanceof StorageError ? e.message : ''); throw new HttpError(503, 'File storage is temporarily unavailable. Please try again shortly.'); }
    if (!obj) { console.error('[storage] object missing for asset', a.id, `(storage=${a.storage})`); throw new HttpError(404, 'This file is not available. Please contact the studio.'); }
    res.setHeader('Content-Type', 'application/octet-stream'); // never let the browser render user uploads inline
    res.setHeader('Content-Disposition', `attachment; filename="${a.original_name.replace(/["\r\n]/g, '')}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Cache-Control', 'private, no-store');
    if (obj.size !== null) res.setHeader('Content-Length', String(obj.size));
    pipeline(obj.body, res, (err) => { if (err) { console.error('[storage] stream interrupted for asset', a.id); res.destroy(); } });
  });

  // ── Clarifications
  r.post('/clarifications/:id/answer', async (req, res) => {
    const { answer } = parse(z.object({ answer: z.string().trim().min(1).max(4000) }), req.body);
    const c = await db.one<any>('select c.*, e.user_id, e.status as enq_status, e.ref from clarification_requests c join enquiries e on e.id = c.enquiry_id where c.id = $1', [uuidParam(req.params.id)]);
    if (!c || c.user_id !== req.user!.id) throw new HttpError(404, 'Not found');
    if (!['sent', 'answered'].includes(c.status)) throw new HttpError(409, 'Not open for answers');
    let allDone = false;
    await db.tx(async (q) => {
      await q.query('insert into clarification_responses (clarification_id, user_id, answer) values ($1,$2,$3)', [c.id, req.user!.id, answer]);
      await q.query(`update clarification_requests set status='answered' where id=$1`, [c.id]);
      const open = await q.one<{ n: number }>(`select count(*)::int as n from clarification_requests where enquiry_id = $1 and status = 'sent'`, [c.enquiry_id]);
      allDone = open!.n === 0;
      if (allDone && c.enq_status === 'awaiting_clarification') await q.query(`update enquiries set status='under_review', updated_at=now() where id=$1`, [c.enquiry_id]);
      await audit(q, req.user, 'clarification.answer', 'enquiry', c.enquiry_id, { clarification: c.id });
      if (allDone) await notifyAdmins(q, 'clarification', `Clarifications answered — ${c.ref}`, undefined, `/admin/enquiries/${c.enquiry_id}`);
    });
    // Reassess once all open questions are answered. Historical assessments are preserved (new version).
    if (allDone) trackBackground(runAssessment(db, c.enquiry_id, null, { trigger: 'clarification' }).catch(async (err) => { console.error('[reassess]', err); await notifyAdmins(db, 'ops', `Automatic re-assessment failed — ${c.ref}`, 'Open the enquiry and use "Re-run assessment".', `/admin/enquiries/${c.enquiry_id}`).catch(() => {}); }));
    res.json({ ok: true, allAnswered: allDone });
  });

  // ── Quotation, agreement, payment
  r.get('/enquiries/:id/quotation', async (req, res) => {
    const e = await ownedEnquiry(db, req.params.id, req.user!);
    const qs = await db.query<any>(`select * from quotations where enquiry_id = $1 and status in ('issued','accepted') order by version desc`, [e.id]);
    const out: any[] = [];
    for (const q of qs) {
      const [lines, agreement, acceptance, payments] = await Promise.all([
        db.query('select label, qty, unit_price_kobo, total_kobo, kind from quotation_line_items where quotation_id = $1 order by sort', [q.id]),
        db.one('select id, rendered, content_hash, template_version from agreement_versions where quotation_id = $1 order by created_at desc limit 1', [q.id]),
        db.one('select accepted_at, typed_name, quotation_version, content_hash from acceptances where quotation_id = $1', [q.id]),
        db.query('select id, kind, amount_kobo, status, reference, paid_at, receipt_no from payments where quotation_id = $1 order by created_at', [q.id]),
      ]);
      // Explicit allow-list: internal columns (assessment link, effort, internal `notes`, authorship) can never reach a customer, including columns added later.
      const pub = Object.fromEntries(CLIENT_QUOTATION_FIELDS.map((k) => [k, q[k] ?? null]));
      out.push({ ...pub, lines, agreement, acceptance, payments });
    }
    // First view moves the enquiry to "awaiting acceptance".
    if (e.status === 'quotation_issued' && req.user!.role !== 'admin') await db.query(`update enquiries set status='awaiting_acceptance', updated_at=now() where id=$1 and status='quotation_issued'`, [e.id]);
    res.json({ quotations: out, enquiry_status: e.status });
  });

  r.post('/quotations/:id/accept', async (req, res) => {
    const b = parse(z.object({ typed_name: z.string().trim().min(3).max(160), agree: z.literal(true), content_hash: z.string().length(64) }), req.body);
    const qt = await db.one<any>('select q.*, e.user_id, e.status as enq_status, e.ref from quotations q join enquiries e on e.id = q.enquiry_id where q.id = $1', [uuidParam(req.params.id)]);
    if (!qt || qt.user_id !== req.user!.id) throw new HttpError(404, 'Not found');
    if (qt.status !== 'issued') throw new HttpError(409, qt.status === 'accepted' ? 'Already accepted' : 'This quotation is not open for acceptance (it may have been replaced by a newer version).');
    const av = await db.one<any>('select * from agreement_versions where quotation_id = $1 order by created_at desc limit 1', [qt.id]);
    if (!av || av.content_hash !== b.content_hash) throw new HttpError(409, 'The agreement changed since you opened it. Please reload and review it again.');
    await db.tx(async (q) => {
      await q.query(`insert into acceptances (quotation_id, agreement_version_id, user_id, typed_name, statement, quotation_version, content_hash, ip, user_agent)
                     values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [qt.id, av.id, req.user!.id, b.typed_name, `I, ${b.typed_name}, have read and accept quotation v${qt.version} and the attached agreement (v${av.template_version}).`, qt.version, av.content_hash, req.ip ?? null, (req.headers['user-agent'] ?? '').toString().slice(0, 300)]);
      await q.query(`update quotations set status='accepted', accepted_at=now() where id=$1`, [qt.id]);
      if (qt.kind === 'original' && canTransition(qt.enq_status as Status, 'awaiting_payment')) await q.query(`update enquiries set status='awaiting_payment', updated_at=now() where id=$1`, [qt.enquiry_id]);
      await audit(q, req.user, 'quotation.accept', 'quotation', qt.id, { version: qt.version, hash: av.content_hash });
      await notifyAdmins(q, 'quotation', `Quotation accepted — ${qt.ref}`, `v${qt.version}`, `/admin/enquiries/${qt.enquiry_id}`);
    });
    res.json({ ok: true });
  });

  r.post('/quotations/:id/pay', rateLimit('pay-init', 20, 3_600_000, (q) => q.user!.id), async (req, res) => {
    const { kind } = parse(z.object({ kind: z.enum(['deposit', 'balance', 'change']) }), req.body);
    const qt = await db.one<any>('select q.*, e.user_id, e.status as enq_status, e.ref as enq_ref from quotations q join enquiries e on e.id = q.enquiry_id where q.id = $1', [uuidParam(req.params.id)]);
    if (!qt || qt.user_id !== req.user!.id) throw new HttpError(404, 'Not found');
    if (qt.status !== 'accepted') throw new HttpError(409, 'Accept the quotation and agreement first.');
    const paid = await db.query<any>(`select kind from payments where quotation_id = $1 and status = 'paid'`, [qt.id]);
    if (paid.some((p) => p.kind === kind)) throw new HttpError(409, 'Already paid');
    let amount: number;
    if (kind === 'deposit') { if (qt.kind !== 'original') throw new HttpError(400, 'Use the change payment'); if (qt.enq_status !== 'awaiting_payment') throw new HttpError(409, 'Deposit is not due.'); amount = qt.deposit_kobo; }
    else if (kind === 'balance') { if (qt.kind !== 'original' || !paid.some((p) => p.kind === 'deposit')) throw new HttpError(409, 'Deposit must be paid first.'); amount = qt.balance_kobo; }
    else { if (qt.kind !== 'change') throw new HttpError(400, 'Not a change quotation'); amount = qt.total_kobo; }
    // The amount is ALWAYS the server-held figure for this exact accepted quotation. An open checkout is reused, never duplicated.
    res.json(await initPayment(db, { quotationId: qt.id, kind, email: req.user!.email, enquiryId: qt.enquiry_id, enquiryRef: qt.enq_ref, amountKobo: amount }));
  });

  /**
   * Called by the checkout return page. The redirect proves nothing: we ask Paystack from the server and validate the
   * answer. A network failure or unreadable answer leaves the payment unpaid and tells the client to keep waiting.
   */
  r.get('/payments/verify', rateLimit('pay-verify', 40, 60_000, (q) => `${q.user!.id}:${String(q.query.reference ?? '').slice(0, 80)}`), async (req, res) => {
    const ref = String(req.query.reference ?? '').slice(0, 120);
    const p = await db.one<any>('select p.*, e.user_id from payments p join enquiries e on e.id = p.enquiry_id where p.reference = $1', [ref]);
    if (!p || (p.user_id !== req.user!.id && req.user!.role !== 'admin')) throw new HttpError(404, 'Not found');
    let providerUnreachable = false;
    if (p.status === 'pending' && p.provider === 'paystack') {
      let v;
      try { v = await verifyTransaction(ref); } catch { v = { kind: 'error' as const, message: 'unavailable' }; }
      if (v.kind === 'error') providerUnreachable = true;
      else if (v.kind === 'success') await settleVerified(db, ref, { source: 'verify', tx: v.tx });
      else await applyProviderStatus(db, ref, v);
    }
    const fresh = await db.one<any>('select id, kind, amount_kobo, status, provider_status, failure_reason, reference, paid_at, receipt_no, quotation_id from payments where reference = $1', [ref]);
    const proj = fresh.status === 'paid' ? await db.one('select id from projects where enquiry_id = $1', [p.enquiry_id]) : null;
    res.json({ payment: fresh, project_id: proj?.id ?? null, provider_unreachable: providerUnreachable });
  });

  // Development-only stand-in for the provider. Disabled unless PAYMENT_MODE=mock AND not production.
  r.post('/payments/mock-confirm', async (req, res) => {
    if (!cfg.mockPaymentsAllowed) throw new HttpError(404, 'Not found');
    const { reference } = parse(z.object({ reference: z.string().max(100) }), req.body);
    const p = await db.one<any>('select p.*, e.user_id from payments p join enquiries e on e.id = p.enquiry_id where p.reference = $1', [reference]);
    if (!p || p.user_id !== req.user!.id) throw new HttpError(404, 'Not found');
    res.json(await settleMock(db, reference));
  });

  r.get('/payments', async (req, res) => {
    res.json(await db.query(`select p.id, p.kind, p.amount_kobo, p.status, p.reference, p.paid_at, p.receipt_no, e.ref from payments p join enquiries e on e.id = p.enquiry_id where e.user_id = $1 order by p.created_at desc`, [req.user!.id]));
  });
  r.get('/payments/:id/receipt', async (req, res) => {
    const p = await db.one<any>(`select p.*, e.ref, e.user_id, u.name, u.email, q.title, q.version from payments p join enquiries e on e.id = p.enquiry_id join users u on u.id = e.user_id join quotations q on q.id = p.quotation_id where p.id = $1`, [uuidParam(req.params.id)]);
    if (!p || (p.user_id !== req.user!.id && req.user!.role !== 'admin') || p.status !== 'paid') throw new HttpError(404, 'Not found');
    res.json({ receipt_no: p.receipt_no, paid_at: p.paid_at, amount_kobo: p.amount_kobo, currency: p.currency, kind: p.kind, reference: p.reference, project_ref: p.ref, project: p.title, quotation_version: p.version, client: p.name ?? p.email, email: p.email, provider: p.provider });
  });

  r.get('/notifications', async (req, res) => {
    const items = await db.query('select id, kind, title, body, link, read_at, created_at from notifications where user_id = $1 order by created_at desc limit 40', [req.user!.id]);
    res.json({ items, unread: items.filter((i: any) => !i.read_at).length });
  });
  r.post('/notifications/read', async (req, res) => { await db.query('update notifications set read_at = now() where user_id = $1 and read_at is null', [req.user!.id]); res.json({ ok: true }); });

  void notify; void latestAssessment;
  return r;
}
