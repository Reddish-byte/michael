
import crypto from 'node:crypto';

export type SigFailure =
  | 'missing'
  | 'malformed'
  | 'stale'
  | 'mismatch'
  | 'no_secret';

/** Non-secret facts about a rejected header, for operator diagnostics (key IDs identify a secret; they are not the secret). */
export type SigDetail = { keyIds?: string[]; skewSeconds?: number; skippedEntries?: number };

export type SigResult =
  | { ok: true }
  | { ok: false; reason: SigFailure; detail?: SigDetail };

export type ParsedSignature = {
  t: number;
  v1: Array<{
    keyId: string;
    signature: string;
  }>;
  /** v1 entries that could not be read (ignored, as long as at least one readable entry remains). */
  skipped: number;
};

/** Paystack names the signing secret in each v1 entry ("v1=key_id:signature"). Its exact form is not part of the security check, so any
 *  plain token is accepted (Creston has seen whk_…); the signature itself must still be a SHA-512 hex digest that matches. */
const KEY_ID = /^[^\s,:=]{1,128}$/;
const SIGNATURE = /^[0-9a-f]{128}$/i;

/**
 * Parses Paystack's current webhook signature header.
 *
 * Expected format:
 * t=unix_timestamp,v1=key_id:128_character_hex_signature
 *
 * Multiple v1 entries are supported during key rotation. An unreadable v1 entry is skipped rather than failing the whole header, so one
 * unexpected entry cannot block a delivery that also carries a valid signature. A missing or repeated timestamp, or no readable v1 entry
 * at all, still makes the header malformed. Other keys (e.g. a future v2) are ignored.
 */
export function parseSignatureHeader(
  header: string,
): ParsedSignature | null {
  let t: number | null = null;

  const v1: ParsedSignature['v1'] = [];
  let skipped = 0;

  for (const part of header.split(',')) {
    const i = part.indexOf('=');

    if (i < 0) continue;

    const key = part.slice(0, i).trim();
    const value = part.slice(i + 1).trim();

    if (key === 't') {
      if (t !== null || !/^\d{1,12}$/.test(value)) {
        return null;
      }

      t = Number(value);
      continue;
    }

    if (key === 'v1') {
      const separator = value.indexOf(':');
      const keyId = separator < 0 ? '' : value.slice(0, separator);
      const signature = separator < 0 ? '' : value.slice(separator + 1);

      if (!KEY_ID.test(keyId) || !SIGNATURE.test(signature)) {
        skipped += 1;
        continue;
      }

      v1.push({
        keyId,
        signature: signature.toLowerCase(),
      });
    }
  }

  if (t === null || v1.length === 0) {
    return null;
  }

  return { t, v1, skipped };
}

/**
 * Calculates the current Paystack HMAC-SHA512 signature.
 * The timestamp and exact raw request bytes are signed together.
 */
export const computeV1 = (
  secret: string,
  t: number | string,
  raw: Buffer,
) =>
  crypto
    .createHmac('sha512', secret)
    .update(Buffer.concat([Buffer.from(`${t}.`), raw]))
    .digest('hex');

/**
 * Constant-time comparison of every candidate.
 */
function anyEqual(expected: string, candidates: string[]): boolean {
  const expectedBuffer = Buffer.from(expected, 'hex');

  let matched = false;

  for (const candidate of candidates) {
    const candidateBuffer = Buffer.from(candidate, 'hex');

    const same =
      candidateBuffer.length === expectedBuffer.length &&
      crypto.timingSafeEqual(expectedBuffer, candidateBuffer);

    matched = matched || same;
  }

  return matched;
}

/**
 * Supports one or multiple webhook secrets.
 * Multiple secrets allow safe verification during Paystack key rotation.
 */
export function verifyPaystackV1(
  raw: Buffer,
  header: string | undefined,
  secrets: string | readonly string[],
  opts: {
    toleranceSeconds: number;
    nowMs?: number;
  },
): SigResult {
  const secretList = (
    Array.isArray(secrets) ? secrets : [secrets]
  ).filter((secret) => typeof secret === 'string' && secret.length > 0);

  if (secretList.length === 0) {
    return { ok: false, reason: 'no_secret' };
  }

  if (!header) {
    return { ok: false, reason: 'missing' };
  }

  const parsed = parseSignatureHeader(header);

  if (!parsed) {
    return { ok: false, reason: 'malformed' };
  }

  const nowS = Math.floor((opts.nowMs ?? Date.now()) / 1000);

  const keyIds = [...new Set(parsed.v1.map((e) => e.keyId))].slice(0, 5);

  if (Math.abs(nowS - parsed.t) > opts.toleranceSeconds) {
    return { ok: false, reason: 'stale', detail: { keyIds, skewSeconds: nowS - parsed.t, skippedEntries: parsed.skipped } };
  }

  let matched = false;

  for (const entry of parsed.v1) {
    for (const secret of secretList) {
      const expected = computeV1(secret, parsed.t, raw);

      if (anyEqual(expected, [entry.signature])) {
        matched = true;
      }
    }
  }

  return matched
    ? { ok: true }
    : { ok: false, reason: 'mismatch', detail: { keyIds, skippedEntries: parsed.skipped } };
}

/**
 * Deprecated Paystack legacy signature scheme.
 * Uses the API secret key and signs only the raw body.
 */
export function verifyLegacyPaystackSignature(
  raw: Buffer,
  signature: string | undefined,
  secretKey: string,
): boolean {
  if (!secretKey || !signature || !/^[0-9a-f]{128}$/i.test(signature)) {
    return false;
  }

  const expected = crypto
    .createHmac('sha512', secretKey)
    .update(raw)
    .digest('hex');

  return anyEqual(expected, [signature.toLowerCase()]);
}
