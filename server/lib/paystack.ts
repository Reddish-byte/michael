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
