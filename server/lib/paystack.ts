import { config, paystackKeyProblem } from '../config';
import { HttpError } from './http';

/** The provider could not be reached or answered unusably. This is NEVER evidence of payment or non-payment. */
export class ProviderUnavailable extends Error {}

const TIMEOUT_MS = 15_000;

async function call(method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ httpStatus: number; json: any }> {
  const key = config.paystackSecret;
  if (!key) throw new HttpError(503, 'Payments are not configured yet (PAYSTACK_SECRET_KEY is missing).');
  const problem = paystackKeyProblem(key); if (problem) throw new HttpError(503, problem); // never echoes the key
  const ctrl = new AbortController(); const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(config.paystackBaseUrl + path, {
      method, signal: ctrl.signal,
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text(); let json: any = null; try { json = JSON.parse(text); } catch { /* non-JSON body */ }
    return { httpStatus: r.status, json };
  } catch (e: any) {
    throw new ProviderUnavailable(e?.name === 'AbortError' ? 'Paystack request timed out' : 'Paystack request failed'); // no URL/headers in message
  } finally { clearTimeout(timer); }
}

export type InitResult = { authorization_url: string; access_code: string | null; reference: string };

export async function initializeTransaction(o: { email: string; amountKobo: number; reference: string; callbackUrl: string; metadata: Record<string, unknown> }): Promise<InitResult> {
  let res; try { res = await call('POST', '/transaction/initialize', { email: o.email, amount: o.amountKobo, currency: 'NGN', reference: o.reference, callback_url: o.callbackUrl, metadata: o.metadata }); }
  catch (e) { if (e instanceof ProviderUnavailable) throw new HttpError(503, 'The payment provider is unreachable. Please try again shortly.'); throw e; }
  const d = res.json?.data;
  if (res.httpStatus >= 500) throw new HttpError(503, 'The payment provider is temporarily unavailable. Please try again shortly.');
  if (res.httpStatus >= 400 || res.json?.status !== true || !d) throw new HttpError(502, 'The payment provider rejected the checkout request.');
  if (d.reference !== o.reference) throw new HttpError(502, 'The payment provider returned an unexpected reference.');
  const url = d.authorization_url;
  const safeUrl = typeof url === 'string' && (/^https:\/\//.test(url) || (!config.isProd && /^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(url))); // http only for a local fake in dev/test
  if (!safeUrl) throw new HttpError(502, 'The payment provider returned an invalid checkout URL.');
  return { authorization_url: d.authorization_url, access_code: typeof d.access_code === 'string' ? d.access_code : null, reference: d.reference };
}

export type ProviderTx = { reference: string; amount: number; currency: string; id: string; status: string; metadata: any; raw: any };
export type VerifyOutcome =
  | { kind: 'success'; tx: ProviderTx }
  | { kind: 'failed' | 'abandoned' | 'pending' | 'reversed'; status: string; tx: ProviderTx }
  | { kind: 'not_found' }
  | { kind: 'error'; message: string };

/** Server-to-server verification. Anything that isn't a clean, parseable answer is 'error' (never 'success'). */
export async function verifyTransaction(reference: string): Promise<VerifyOutcome> {
  let res;
  try { res = await call('GET', `/transaction/verify/${encodeURIComponent(reference)}`); }
  catch (e) { return { kind: 'error', message: e instanceof ProviderUnavailable ? e.message : 'Paystack request failed' }; }
  if (res.httpStatus === 404) return { kind: 'not_found' };
  if (res.httpStatus >= 500 || res.httpStatus === 429) return { kind: 'error', message: `Paystack answered ${res.httpStatus}` };
  if (res.httpStatus >= 400) return { kind: 'error', message: `Paystack rejected the verification request (${res.httpStatus})` };
  const d = res.json?.data;
  if (res.json?.status !== true || !d || typeof d !== 'object') return { kind: 'error', message: 'Unreadable Paystack response' };
  const tx: ProviderTx = { reference: String(d.reference ?? ''), amount: Number(d.amount), currency: String(d.currency ?? ''), id: String(d.id ?? ''), status: String(d.status ?? ''), metadata: d.metadata ?? null, raw: res.json };
  if (tx.status === 'success') return { kind: 'success', tx };
  if (tx.status === 'failed') return { kind: 'failed', status: tx.status, tx };
  if (tx.status === 'abandoned') return { kind: 'abandoned', status: tx.status, tx };
  if (tx.status === 'reversed') return { kind: 'reversed', status: tx.status, tx };
  return { kind: 'pending', status: tx.status, tx }; // ongoing / pending / processing / queued / unknown: not paid, not final
}

// ───────────────────────── Subscriptions (membership billing)
// Endpoints and request fields follow Paystack's official API (Plans, Subscriptions, Transaction initialize with `plan`).
// Every response is checked for shape before use, and none of these helpers ever returns or logs the secret key.

export type ProviderPlan = { plan_code: string; name: string; amount: number; interval: string; currency: string };
export type ProviderSubscription = {
  subscription_code: string; status: string; email_token: string | null; next_payment_date: string | null;
  amount: number | null; plan_code: string | null; customer_code: string | null; customer_email: string | null;
  card: { brand: string | null; last4: string | null; exp_month: string | null; exp_year: string | null } | null;
  created_at: string | null;
};

/** A request that could not be answered cleanly. Callers decide whether to retry; it is never evidence of anything. */
export class ProviderError extends Error { constructor(message: string, readonly httpStatus: number | null = null) { super(message); } }

async function callJson(method: 'GET' | 'POST', path: string, body?: unknown): Promise<any> {
  let res;
  try { res = await call(method, path, body); }
  catch (e) { if (e instanceof ProviderUnavailable) throw new ProviderError(e.message); throw e; }
  if (res.httpStatus >= 400 || res.json?.status !== true) throw new ProviderError(`Paystack answered ${res.httpStatus}${res.json?.message ? `: ${String(res.json.message).slice(0, 120)}` : ''}`, res.httpStatus);
  return res.json.data;
}

const str = (v: unknown) => (typeof v === 'string' && v ? v : null);

export async function fetchPlan(code: string): Promise<ProviderPlan> {
  const d = await callJson('GET', `/plan/${encodeURIComponent(code)}`);
  if (!d || typeof d !== 'object' || typeof d.plan_code !== 'string') throw new ProviderError('Unreadable plan response');
  return { plan_code: d.plan_code, name: String(d.name ?? ''), amount: Number(d.amount), interval: String(d.interval ?? ''), currency: String(d.currency ?? '') };
}

export function parseSubscription(d: any): ProviderSubscription | null {
  if (!d || typeof d !== 'object' || typeof d.subscription_code !== 'string') return null;
  const plan = d.plan && typeof d.plan === 'object' ? d.plan : null; const customer = d.customer && typeof d.customer === 'object' ? d.customer : null;
  const a = d.authorization && typeof d.authorization === 'object' ? d.authorization : null;
  return {
    subscription_code: d.subscription_code, status: String(d.status ?? ''), email_token: str(d.email_token), next_payment_date: str(d.next_payment_date),
    amount: Number.isFinite(Number(d.amount)) ? Number(d.amount) : null,
    plan_code: str(plan?.plan_code) ?? (typeof d.plan === 'string' ? d.plan : null),
    customer_code: str(customer?.customer_code) ?? (typeof d.customer === 'string' ? d.customer : null), customer_email: str(customer?.email),
    card: a ? { brand: str(a.brand) ?? str(a.card_type), last4: str(a.last4), exp_month: str(a.exp_month), exp_year: str(a.exp_year) } : null,
    created_at: str(d.createdAt) ?? str(d.created_at),
  };
}

export async function fetchSubscription(code: string): Promise<ProviderSubscription> {
  const s = parseSubscription(await callJson('GET', `/subscription/${encodeURIComponent(code)}`));
  if (!s) throw new ProviderError('Unreadable subscription response');
  return s;
}

/** Subscriptions for one customer on one plan (used to find the subscription Paystack created after a first payment). */
export async function listSubscriptions(o: { customer?: string; plan?: string }): Promise<ProviderSubscription[]> {
  const qs = new URLSearchParams({ perPage: '50' }); if (o.customer) qs.set('customer', o.customer); if (o.plan) qs.set('plan', o.plan);
  const d = await callJson('GET', `/subscription?${qs}`);
  return Array.isArray(d) ? d.map(parseSubscription).filter((x): x is ProviderSubscription => !!x) : [];
}

/** Stops future renewals. Already-paid time is unaffected (Creston keeps benefits until the end of the paid period). */
export async function disableSubscription(code: string, token: string): Promise<void> { await callJson('POST', '/subscription/disable', { code, token }); }
/** Turns renewals back on for a subscription that was disabled. */
export async function enableSubscription(code: string, token: string): Promise<void> { await callJson('POST', '/subscription/enable', { code, token }); }

/** A short-lived Paystack-hosted page where the member can update the card used for renewals. */
export async function subscriptionManageLink(code: string): Promise<string> {
  const d = await callJson('GET', `/subscription/${encodeURIComponent(code)}/manage/link`);
  const link = d?.link;
  if (typeof link !== 'string' || !(/^https:\/\//.test(link) || (!config.isProd && /^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(link)))) throw new ProviderError('Unreadable manage-link response');
  return link;
}

/**
 * Opens the first payment of a subscription: Transaction initialize with `plan`. Paystack charges the plan's amount and,
 * once that charge succeeds, creates the subscription on the card used. The plan amount is also sent as `amount`.
 */
export async function initializeSubscriptionCheckout(o: { email: string; planCode: string; amountKobo: number; reference: string; callbackUrl: string; metadata: Record<string, unknown> }): Promise<InitResult> {
  let res;
  try { res = await call('POST', '/transaction/initialize', { email: o.email, amount: o.amountKobo, currency: 'NGN', plan: o.planCode, reference: o.reference, callback_url: o.callbackUrl, metadata: o.metadata }); }
  catch (e) { if (e instanceof ProviderUnavailable) throw new HttpError(503, 'The payment provider is unreachable. Please try again shortly.'); throw e; }
  const d = res.json?.data;
  if (res.httpStatus >= 500) throw new HttpError(503, 'The payment provider is temporarily unavailable. Please try again shortly.');
  if (res.httpStatus >= 400 || res.json?.status !== true || !d) throw new HttpError(502, 'The payment provider rejected the checkout request.');
  if (d.reference !== o.reference) throw new HttpError(502, 'The payment provider returned an unexpected reference.');
  const url = d.authorization_url;
  const safeUrl = typeof url === 'string' && (/^https:\/\//.test(url) || (!config.isProd && /^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(url)));
  if (!safeUrl) throw new HttpError(502, 'The payment provider returned an invalid checkout URL.');
  return { authorization_url: url, access_code: typeof d.access_code === 'string' ? d.access_code : null, reference: d.reference };
}

/** Plan and customer of a verified transaction, read from Paystack's verify response (shape-checked; absent fields are null). */
export function txSubscriptionInfo(tx: ProviderTx): { plan_code: string | null; customer_code: string | null; customer_email: string | null; paid_at: string | null; card: ProviderSubscription['card'] } {
  const d = tx.raw?.data ?? {};
  const plan = d.plan && typeof d.plan === 'object' ? str(d.plan.plan_code) : str(d.plan);
  const planObj = d.plan_object && typeof d.plan_object === 'object' ? str(d.plan_object.plan_code) : null;
  const c = d.customer && typeof d.customer === 'object' ? d.customer : null; const a = d.authorization && typeof d.authorization === 'object' ? d.authorization : null;
  return { plan_code: plan ?? planObj, customer_code: str(c?.customer_code), customer_email: str(c?.email), paid_at: str(d.paid_at) ?? str(d.paidAt),
    card: a ? { brand: str(a.brand) ?? str(a.card_type), last4: str(a.last4), exp_month: str(a.exp_month), exp_year: str(a.exp_year) } : null };
}

// ───────────────────────── refunds and disputes (read-only: Creston never creates refunds or answers disputes here)

export type ProviderRefund = { id: string; transaction_id: string | null; transaction_reference: string | null; amount: number; currency: string; status: string };
export type ProviderDispute = { id: string; status: string; resolution: string | null; refund_amount: number | null; currency: string | null; transaction_id: string | null; transaction_reference: string | null };

const intOrNull = (v: unknown) => { const n = Number(v); return v !== null && v !== '' && Number.isFinite(n) ? Math.round(n) : null; };
const idStr = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? String(v) : typeof v === 'string' && v ? v : null);

/**
 * Refunds Paystack holds for one transaction (List Refunds filtered by the transaction reference). The webhook payload of a
 * refund event has no refund id and is never trusted on its own: this is what Creston acts on.
 */
export async function listRefunds(transactionReference: string): Promise<ProviderRefund[]> {
  const d = await callJson('GET', `/refund?${new URLSearchParams({ reference: transactionReference, perPage: '50' })}`);
  if (!Array.isArray(d)) throw new ProviderError('Unreadable refund list response');
  const out: ProviderRefund[] = [];
  for (const r of d) {
    if (!r || typeof r !== 'object') continue;
    const id = idStr(r.id); const amount = intOrNull(r.amount);
    if (!id || amount === null) continue;
    const t = r.transaction && typeof r.transaction === 'object' ? r.transaction : null;
    out.push({ id, amount, currency: String(r.currency ?? ''), status: String(r.status ?? ''),
      transaction_id: idStr(t ? t.id : r.transaction), transaction_reference: str(t?.reference) ?? str(r.transaction_reference) });
  }
  return out;
}

/** One dispute (chargeback), as Paystack currently holds it. */
export async function fetchDispute(id: string): Promise<ProviderDispute> {
  const d = await callJson('GET', `/dispute/${encodeURIComponent(id)}`);
  if (!d || typeof d !== 'object' || idStr(d.id) === null) throw new ProviderError('Unreadable dispute response');
  const t = d.transaction && typeof d.transaction === 'object' ? d.transaction : null;
  return { id: idStr(d.id)!, status: String(d.status ?? ''), resolution: str(d.resolution), refund_amount: intOrNull(d.refund_amount), currency: str(d.currency) ?? str(t?.currency),
    transaction_id: idStr(t ? t.id : d.transaction), transaction_reference: str(t?.reference) };
}
