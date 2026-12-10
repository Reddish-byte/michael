import crypto from 'node:crypto';
import { config } from '../config';
import type { Db, Q } from './db';
import { audit, notify, notifyAdmins, makeRef } from './audit';
import { enqueueMail } from './mail';
import { canTransition } from '../../shared/workflow';
import { HttpError } from './http';
import { initializeTransaction, verifyTransaction, ProviderTx, VerifyOutcome } from './paystack';

export { verifyLegacyPaystackSignature as verifyPaystackSignature } from './paystackSignature'; // kept for backwards compatibility

export type PayKind = 'deposit' | 'balance' | 'change';
type Settlement = 'paid' | 'already_paid' | 'mismatch' | 'unknown_reference' | 'needs_review';

const isUniqueViolation = (e: any) => e?.code === '23505';

/**
 * Open a hosted checkout for ONE quotation + kind. The amount is supplied by the server (never the client).
 * At most one open (pending) checkout exists per quotation+kind (enforced by a partial unique index), so repeated
 * or concurrent clicks reuse the same link instead of stacking duplicate pending payments.
 */
export async function initPayment(db: Db, opts: { quotationId: string; kind: PayKind; email: string; enquiryId: string; enquiryRef: string; amountKobo: number }) {
  if (!Number.isInteger(opts.amountKobo) || opts.amountKobo <= 0) throw new HttpError(422, 'Nothing to pay');
  const mode = config.paymentMode;
  if (mode === 'mock' && config.isProd) throw new Error('Mock payments disabled in production');
  const reuseMs = config.pendingReuseMinutes * 60_000;

  // 1) existing open checkout: reuse if fresh, otherwise reconcile it with the provider first (it may actually have been paid).
  const open = await db.query<any>(`select * from payments where quotation_id = $1 and kind = $2 and status = 'pending' order by created_at desc`, [opts.quotationId, opts.kind]);
  for (const p of open) {
    const young = p.provider === mode && Date.now() - new Date(p.created_at).getTime() < reuseMs;
    if (young && p.authorization_url) return { reference: p.reference as string, authorization_url: p.authorization_url as string, reused: true };
    // A young row without a URL is another request mid-initialisation: never treat it as stale (that would spawn a second checkout).
    if (young) throw new HttpError(409, 'Your checkout is being prepared — please try again in a moment.');
    await retireStale(db, p);
  }

  // 2) create exactly one pending row (unique index guards against a concurrent twin).
  const reference = makeRef('PAY') + crypto.randomBytes(3).toString('hex').toUpperCase();
  const metadata = { quotation_id: opts.quotationId, payment_kind: opts.kind, enquiry_ref: opts.enquiryRef, enquiry_id: opts.enquiryId, app: 'creston',
    custom_fields: [{ display_name: 'Project reference', variable_name: 'enquiry_ref', value: opts.enquiryRef }, { display_name: 'Payment', variable_name: 'payment_kind', value: opts.kind }] };
  let row: any;
  try {
    row = await db.one<any>(`insert into payments (quotation_id, enquiry_id, kind, amount_kobo, reference, provider, metadata) values ($1,$2,$3,$4,$5,$6,$7::jsonb) returning id`,
      [opts.quotationId, opts.enquiryId, opts.kind, opts.amountKobo, reference, mode, JSON.stringify(metadata)]);
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
    const twin = await db.one<any>(`select reference, authorization_url from payments where quotation_id = $1 and kind = $2 and status = 'pending'`, [opts.quotationId, opts.kind]);
    if (twin?.authorization_url) return { reference: twin.reference as string, authorization_url: twin.authorization_url as string, reused: true };
    throw new HttpError(409, 'Your checkout is being prepared — please try again in a moment.');
  }

  // 3) provider initialisation (hosted checkout preserved). On failure the row is closed, never left dangling.
  try {
    if (mode === 'mock') {
      const url = `${config.appUrl}/app/pay/mock?reference=${reference}`;
      await db.query('update payments set authorization_url = $2 where id = $1', [row.id, url]);
      return { reference, authorization_url: url, reused: false };
    }
    const init = await initializeTransaction({ email: opts.email, amountKobo: opts.amountKobo, reference, callbackUrl: `${config.appUrl}/app/pay/return`, metadata });
    await db.query('update payments set authorization_url = $2, access_code = $3 where id = $1', [row.id, init.authorization_url, init.access_code]);
    return { reference, authorization_url: init.authorization_url, reused: false };
  } catch (e) {
    await db.query(`update payments set status = 'failed', failure_reason = 'checkout initialisation failed' where id = $1 and status = 'pending'`, [row.id]);
    throw e;
  }
}

/** A pending checkout that is too old to reuse: ask the provider what happened before retiring it. Never retires on a network error. */
async function retireStale(db: Db, p: any) {
  if (p.provider === 'mock' || config.paymentMode === 'mock') { await markUnpaid(db, p.reference, 'abandoned', 'abandoned', 'checkout expired'); return; }
  const v = await verifyTransaction(p.reference);
  if (v.kind === 'error') throw new HttpError(503, 'Could not confirm the status of your earlier checkout with the payment provider. Please try again shortly.');
  if (v.kind === 'success') { const r = await settleVerified(db, p.reference, { source: 'verify', tx: v.tx }); if (r.status === 'paid' || r.status === 'already_paid') throw new HttpError(409, 'This payment has already been completed.'); throw new HttpError(409, 'This payment needs review by the studio.'); }
  if (v.kind === 'pending') throw new HttpError(409, 'A payment for this quotation is still in progress.');
  await applyProviderStatus(db, p.reference, v);
}

/** Record a non-success provider answer. Never moves a payment to paid. */
export async function applyProviderStatus(db: Db, reference: string, v: VerifyOutcome) {
  if (v.kind === 'failed') return markUnpaid(db, reference, 'failed', v.status, 'payment failed at the provider');
  if (v.kind === 'abandoned') return markUnpaid(db, reference, 'abandoned', v.status, 'checkout abandoned');
  if (v.kind === 'not_found') return markUnpaid(db, reference, 'abandoned', 'not_found', 'checkout never started');
  if (v.kind === 'reversed') return markUnpaid(db, reference, 'failed', v.status, 'payment reversed');
  if (v.kind === 'pending') await db.query(`update payments set provider_status = $2, last_checked_at = now() where reference = $1 and status = 'pending'`, [reference, v.status]);
}

async function markUnpaid(db: Q, reference: string, status: 'failed' | 'abandoned', providerStatus: string, reason: string) {
  await db.query(`update payments set status = $2, provider_status = $3, failure_reason = $4, last_checked_at = now() where reference = $1 and status = 'pending'`, [reference, status, providerStatus, reason]);
}

/**
 * Idempotent settlement. Callable from verify, webhook-processing and mock-confirm, any number of times, in any order.
 * Money is accepted ONLY if the provider-confirmed transaction matches our record on reference, status, amount and
 * currency (and metadata quotation if present). Everything else leaves the payment unpaid.
 */
export async function settleVerified(db: Db, reference: string, evidence: { source: 'verify' | 'webhook' | 'mock'; tx: ProviderTx }): Promise<{ status: Settlement }> {
  // Mock evidence can never settle a payment in production — refused before any database access.
  if (evidence.source === 'mock' && config.isProd) throw new HttpError(404, 'Not found');
  return db.tx(async (q) => {
    const p = await q.one<any>('select * from payments where reference = $1 for update', [reference]);
    if (!p) return { status: 'unknown_reference' as const };
    const { tx } = evidence;
    const eventId = `${evidence.source}:${tx.id || reference}:${tx.status}`;
    const ledger = (verified: boolean, outcome: string) => q.query(
      'insert into payment_transactions (payment_id, provider, provider_event_id, event, amount_kobo, verified, outcome, raw) values ($1,$2,$3,$4,$5,$6,$7,$8::jsonb) on conflict do nothing',
      [p.id, p.provider, `${eventId}:${outcome}`, `provider.${tx.status || 'unknown'}`, Number.isFinite(tx.amount) ? tx.amount : null, verified, outcome, JSON.stringify(tx.raw ?? {})]);

    if (p.status === 'paid') { await ledger(true, 'already_paid'); return { status: 'already_paid' as const }; }

    const metaQuote = tx.metadata && typeof tx.metadata === 'object' ? tx.metadata.quotation_id : undefined;
    const problems: string[] = [];
    if (tx.status !== 'success') problems.push(`status:${tx.status}`);
    if (tx.reference !== p.reference) problems.push('reference');
    if (!Number.isInteger(tx.amount) || tx.amount !== Number(p.amount_kobo)) problems.push('amount');
    if (tx.currency !== p.currency) problems.push('currency');
    if (metaQuote !== undefined && metaQuote !== p.quotation_id) problems.push('metadata');
    if (problems.length) {
      await ledger(false, 'rejected:' + problems.join(','));
      await audit(q, null, 'payment.rejected', 'payment', p.id, { problems, expected_amount: p.amount_kobo, got_amount: tx.amount, expected_currency: p.currency, got_currency: tx.currency, source: evidence.source });
      return { status: 'mismatch' as const };
    }

    const enq = await q.one<any>('select e.*, u.email, u.name from enquiries e join users u on u.id = e.user_id where e.id = $1', [p.enquiry_id]);
    const qt = await q.one<any>('select * from quotations where id = $1', [p.quotation_id]);
    const accepted = qt.status === 'accepted' && !!(await q.one('select 1 from acceptances where quotation_id = $1', [qt.id]));
    const already = await q.one('select 1 from payments where quotation_id = $1 and kind = $2 and status = $3 and id <> $4', [p.quotation_id, p.kind, 'paid', p.id]);
    if (!accepted || already) {
      // Genuine money arrived but it cannot be applied (quotation superseded, or this kind is already paid → possible double charge).
      const why = !accepted ? 'quotation is no longer accepted' : 'this payment kind was already paid (possible double charge)';
      await q.query(`update payments set status = 'needs_review', provider_status = 'success', failure_reason = $2, last_checked_at = now() where id = $1`, [p.id, why]);
      await ledger(true, 'needs_review');
      await audit(q, null, 'payment.needs_review', 'payment', p.id, { reason: why, reference });
      await notifyAdmins(q, 'payment', `Payment needs review — ${enq.ref}`, `${why}. Reference ${reference}. Refund or reconcile manually.`, `/admin/enquiries/${enq.id}`);
      return { status: 'needs_review' as const };
    }

    const receipt = 'RCPT-' + p.reference.replace(/^PAY-/, '');
    await q.query(`update payments set status = 'paid', paid_at = now(), receipt_no = $2, provider_status = 'success', failure_reason = null, last_checked_at = now() where id = $1`, [p.id, receipt]);
    await ledger(true, 'accepted');
    await audit(q, null, 'payment.paid', 'payment', p.id, { reference, kind: p.kind, amount: p.amount_kobo, source: evidence.source });

    if (p.kind === 'deposit') {
      if (canTransition(enq.status, 'deposit_paid')) await q.query(`update enquiries set status='deposit_paid', updated_at=now() where id=$1`, [enq.id]);
      let proj = await q.one<any>('select * from projects where enquiry_id = $1', [enq.id]);
      if (!proj) {
        proj = await q.one<any>(`insert into projects (ref, enquiry_id, user_id, name, description, estimated_effort_days) values ($1,$2,$3,$4,$5,$6) returning *`,
          [enq.ref, enq.id, enq.user_id, qt.title, qt.description, qt.effort_days]);
        let i = 0;
        for (const m of qt.milestones ?? []) await q.query('insert into milestones (project_id, title, description, sort) values ($1,$2,$3,$4)', [proj.id, m.title, m.description ?? null, i++]);
      }
      await notify(q, enq.user_id, 'payment', 'Deposit confirmed', `Your project ${enq.ref} is unlocked.`, `/app/projects/${proj.id}/welcome`);
      await notifyAdmins(q, 'payment', `Deposit received — ${enq.ref}`, `${enq.name ?? enq.email}`, `/admin/enquiries/${enq.id}`);
      // Queued (a plain INSERT) inside this transaction: the payment is durable first, the email is sent later by the worker, and a mail outage cannot touch settlement.
      await enqueueMail(q, { to: enq.email, subject: `Payment received — ${enq.ref}`, body: `Thank you. Your deposit has been verified and your project is unlocked. Receipt: ${receipt}.\n\nOpen your project: ${config.appUrl}/app/projects/${proj.id}\n\n— Creston`, kind: 'client', dedupeKey: `pay-receipt:${p.id}` });
    } else {
      await notify(q, enq.user_id, 'payment', 'Payment confirmed', `${p.kind} payment received. Receipt ${receipt}.`, undefined, { email: true, dedupeKey: `pay-receipt:${p.id}` });
      await notifyAdmins(q, 'payment', `${p.kind} payment received — ${enq.ref}`, undefined, `/admin/enquiries/${enq.id}`);
    }
    return { status: 'paid' as const };
  });
}

/** Development stand-in for the provider (PAYMENT_MODE=mock). Runs through the SAME validation as a real settlement. */
export async function settleMock(db: Db, reference: string) {
  if (config.isProd) throw new HttpError(404, 'Not found'); // development stand-in: unreachable in production, checked before any database access
  const p = await db.one<any>('select * from payments where reference = $1', [reference]);
  if (!p) return { status: 'unknown_reference' as const };
  return settleVerified(db, reference, { source: 'mock', tx: { reference, amount: Number(p.amount_kobo), currency: p.currency, id: 'mock', status: 'success', metadata: null, raw: { mock: true } } });
}
