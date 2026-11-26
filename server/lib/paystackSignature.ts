
import crypto from 'node:crypto';

export type SigFailure =
  | 'missing'
  | 'malformed'
  | 'stale'
  | 'mismatch'
  | 'no_secret';

export type SigResult =
  | { ok: true }
  | { ok: false; reason: SigFailure };

export type ParsedSignature = {
  t: number;
  v1: Array<{
    keyId: string;
    signature: string;
  }>;
};

/**
 * Parses Paystack's current webhook signature header.
 *
 * Expected format:
 * t=unix_timestamp,v1=whk_key_id:128_character_hex_signature
 *
 * Multiple v1 entries are supported during key rotation.
 */
export function parseSignatureHeader(
  header: string,
): ParsedSignature | null {
  let t: number | null = null;

  const v1: ParsedSignature['v1'] = [];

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

      if (separator < 0) return null;

      const keyId = value.slice(0, separator);
      const signature = value.slice(separator + 1);

      if (
        !/^whk_[^\s,:]+$/.test(keyId) ||
        !/^[0-9a-f]{128}$/i.test(signature)
      ) {
        return null;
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

  return { t, v1 };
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

  if (Math.abs(nowS - parsed.t) > opts.toleranceSeconds) {
    return { ok: false, reason: 'stale' };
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
    : { ok: false, reason: 'mismatch' };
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
