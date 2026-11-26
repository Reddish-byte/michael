import crypto from 'node:crypto';

/**
 * Paystack webhook signature verification.
 *
 * CURRENT scheme ("v1"), as described by Paystack's webhook documentation:
 *   header   Paystack-Signature: t=<unix seconds>,v1=<signature>[,v1=<signature>…]
 *   signed   `${t}.${rawBody}`   (exact raw request bytes, never re-serialised JSON)
 *   algo     HMAC-SHA512, lowercase hex (128 chars), keyed with the webhook signing secret (whsec_…, prefix included)
 *   replay   reject if |now − t| exceeds the tolerance (default 300 s)
 *   rotation several v1 values may be present; the event is authentic if ANY matches
 *
 * ⚠ The exact way a v1 value pairs a key id with its signature could not be read from the official page when this was
 * written (the docs site refused automated fetches). Each v1 value is therefore searched for a 128-hex-char signature,
 * which is safe — the attacker would still have to produce a valid HMAC — and tolerant of key-id prefixes.
 * CONFIRM with a real sandbox test event (Admin → payments diagnostics) before relying on it operationally.
 *
 * LEGACY scheme: header `x-paystack-signature` = HMAC-SHA512(rawBody) keyed with the API SECRET KEY. Deprecated by
 * Paystack; accepted only when PAYSTACK_ACCEPT_LEGACY_SIGNATURE=true.
 */
export type SigFailure = 'missing' | 'malformed' | 'stale' | 'mismatch' | 'no_secret';
export type SigResult = { ok: true } | { ok: false; reason: SigFailure };

export function parseSignatureHeader(header: string): { t: number; v1: string[] } | null {
  let t: number | null = null; const v1: string[] = [];
  for (const part of header.split(',')) {
    const i = part.indexOf('='); if (i < 0) continue;
    const k = part.slice(0, i).trim(); const v = part.slice(i + 1).trim();
    if (k === 't') { if (!/^\d{1,12}$/.test(v)) return null; t = Number(v); }
    else if (k === 'v1' && v) v1.push(v);
  }
  return t !== null && v1.length ? { t, v1 } : null;
}

export const computeV1 = (secret: string, t: number | string, raw: Buffer) =>
  crypto.createHmac('sha512', secret).update(Buffer.concat([Buffer.from(`${t}.`), raw])).digest('hex');

/** Constant-time compare of every candidate (no early exit) so timing doesn't reveal which one matched. */
function anyEqual(expected: string, candidates: string[]): boolean {
  const e = Buffer.from(expected); let ok = false;
  for (const c of candidates) { const b = Buffer.from(c); const same = b.length === e.length && crypto.timingSafeEqual(b, e); ok = ok || same; }
  return ok;
}

export function verifyPaystackV1(raw: Buffer, header: string | undefined, secret: string, opts: { toleranceSeconds: number; nowMs?: number }): SigResult {
  if (!secret) return { ok: false, reason: 'no_secret' };
  if (!header) return { ok: false, reason: 'missing' };
  const parsed = parseSignatureHeader(header); if (!parsed) return { ok: false, reason: 'malformed' };
  const nowS = Math.floor((opts.nowMs ?? Date.now()) / 1000);
  if (Math.abs(nowS - parsed.t) > opts.toleranceSeconds) return { ok: false, reason: 'stale' };
  const candidates = parsed.v1.flatMap((v) => v.toLowerCase().match(/[0-9a-f]{128}/g) ?? []);
  if (!candidates.length) return { ok: false, reason: 'malformed' };
  return anyEqual(computeV1(secret, parsed.t, raw), candidates) ? { ok: true } : { ok: false, reason: 'mismatch' };
}

export function verifyLegacyPaystackSignature(raw: Buffer, signature: string | undefined, secretKey: string): boolean {
  if (!secretKey || !signature) return false;
  return anyEqual(crypto.createHmac('sha512', secretKey).update(raw).digest('hex'), [signature.toLowerCase()]);
}
