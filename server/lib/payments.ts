import crypto from 'node:crypto';
import { config } from '../config';
import type { Db } from './db';
import { audit, notify, notifyAdmins, makeRef } from './audit';
import { sendMail } from './mail';
import { canTransition } from '../../shared/workflow';
import { safeEqual } from './security';

export type PayKind = 'deposit' | 'balance' | 'change';

export function verifyPaystackSignature(rawBody: Buffer, signature: string | undefined, secret = config.paystackSecret): boolean {
  if (!secret || !signature) return false;
  const expected = crypto.createHmac('sha512', secret).update(rawBody).digest('hex');
  return safeEqual(expected, signature);
}

export async function initPayment(db: Db, opts: { quotationId: string; kind: PayKind; email: string; enquiryId: string; amountKobo: number }) {
  if (opts.amountKobo <= 0) throw Object.assign(new Error('Nothing to pay'), { status: 422 });
  const reference = makeRef('PAY') + crypto.randomBytes(3).toString('hex').toUpperCase();
  let authUrl: string | null = null;
  if (config.paymentMode === 'mock') {
    if (config.isProd) throw new Error('Mock payments disabled in production');
    authUrl = `${config.appUrl}/app/pay/mock?reference=${reference}`;
  } else {
    if (!config.paystackSecret) throw Object.assign(new Error('Payments are not configured yet (PAYSTACK_SECRET_KEY missing).'), { status: 503 });
    const r = await fetch('https://api.paystack.co/transaction/initialize', {
      method: 'POST', headers: { Authorization: `Bearer ${config.paystackSecret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: opts.email, amount: opts.amountKobo, currency: 'NGN', reference, callback_url: `${config.appUrl}/app/pay/return` }),
    });
    const j: any = await r.json().catch(() => ({}));
    if (!r.ok || !j.status) throw Object.assign(new Error('Payment provider rejected the request'), { status: 502 });
    authUrl = j.data.authorization_url;
  }
  await db.query(`insert into payments (quotation_id, enquiry_id, kind, amount_kobo, reference, provider, authorization_url) values ($1,$2,$3,$4,$5,$6,$7)`,
    [opts.quotationId, opts.enquiryId, opts.kind, opts.amountKobo, reference, config.paymentMode, authUrl]);
  return { reference, authorization_url: authUrl };
}

/** Server-to-server verification with Paystack. A browser redirect alone never marks anything paid. */
export async function verifyWithProvider(reference: string): Promise<{ ok: boolean; amount?: number; currency?: string; id?: string; raw?: any }> {
  const r = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, { headers: { Authorization: `Bearer ${config.paystackSecret}` } });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok || !j.status) return { ok: false, raw: j };
  return { ok: j.data?.status === 'success', amount: j.data?.amount, currency: j.data?.currency, id: String(j.data?.id ?? ''), raw: j };
}

/**
 * Idempotent settlement. Safe to call from webhook, verify endpoint, or both, any number of times.
 * Amount and currency must match what we asked the provider to charge.
 */
export async function settlePayment(db: Db, reference: string, evidence: { providerEventId: string; event: string; amount: number; currency: string; raw: unknown }) {
  return db.tx(async (q) => {
    const p = await q.one<any>('select * from payments where reference = $1 for update', [reference]);
    if (!p) return { status: 'unknown_reference' as const };
    const dup = await q.one('select 1 from payment_transactions where provider = $1 and provider_event_id = $2', [p.provider, evidence.providerEventId]);
    if (!dup) await q.query('insert into payment_transactions (payment_id, provider, provider_event_id, event, amount_kobo, verified, raw) values ($1,$2,$3,$4,$5,$6,$7::jsonb) on conflict do nothing',
      [p.id, p.provider, evidence.providerEventId, evidence.event, evidence.amount, true, JSON.stringify(evidence.raw)]);
    if (p.status === 'paid') return { status: 'already_paid' as const, payment: p };
    if (Number(evidence.amount) !== Number(p.amount_kobo) || evidence.currency !== p.currency) {
      await audit(q, null, 'payment.mismatch', 'payment', p.id, { expected: p.amount_kobo, got: evidence.amount, currency: evidence.currency });
      return { status: 'mismatch' as const };
    }
    const receipt = 'RCPT-' + p.reference.replace(/^PAY-/, '');
    await q.query(`update payments set status='paid', paid_at=now(), receipt_no=$2 where id=$1`, [p.id, receipt]);
    await audit(q, null, 'payment.paid', 'payment', p.id, { reference, kind: p.kind, amount: p.amount_kobo });

    const enq = await q.one<any>('select e.*, u.email, u.name from enquiries e join users u on u.id = e.user_id where e.id = $1', [p.enquiry_id]);
    const qt = await q.one<any>('select * from quotations where id = $1', [p.quotation_id]);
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
      await sendMail(q, enq.email, `Payment received — ${enq.ref}`, `Thank you. Your deposit has been verified and your project is unlocked. Receipt: ${receipt}.`);
    } else {
      await notify(q, enq.user_id, 'payment', 'Payment confirmed', `${p.kind} payment received. Receipt ${receipt}.`);
      await notifyAdmins(q, 'payment', `${p.kind} payment received — ${enq.ref}`, undefined, `/admin/enquiries/${enq.id}`);
    }
    return { status: 'paid' as const };
  });
}
