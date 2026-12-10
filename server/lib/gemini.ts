import { config } from '../config';

/**
 * The ONE place Creston talks to the Google Gemini API (Generative Language API, `generateContent`). Server-side only: the key is read from
 * configuration per call, travels only in the `x-goog-api-key` request header (never in a URL, where it would end up in logs), and is never
 * placed in a response, a log line, an error message or the ledger.
 *
 * Responsibilities: build the request, enforce a hard timeout, classify every failure, retry only what can succeed (bounded, honouring the
 * provider's retry delay), validate the response shape, refuse truncated or blocked output, and report token usage so callers can account for cost.
 *
 * It does NOT know about databases or assessments: callers add accounting through `beforeAttempt`/`afterAttempt` and content validation through `validate`.
 *
 * Gemini differs from other providers in ways that matter here (all from Google's published API reference):
 *   • a response is a list of `candidates`; `finishReason` says why generation stopped (`STOP` is the only complete result, `MAX_TOKENS` is truncation);
 *   • a prompt can be refused outright (`promptFeedback.blockReason`) and a candidate can be cut off by a safety/recitation filter;
 *   • "thinking" tokens are billed as output and count against `maxOutputTokens`, and are reported separately (`thoughtsTokenCount`);
 *   • errors are `{ error: { code, message, status, details[] } }`, where `details` may carry the violated quota and a `retryDelay`.
 */

export type AiErrorClass =
  | 'disabled' | 'no_key'                                   // never reached the network
  | 'budget_exhausted' | 'user_limit'                       // refused by our own usage controls
  | 'invalid_request' | 'billing' | 'auth' | 'not_found' | 'request_too_large'   // permanent provider rejections
  | 'quota_exhausted'                                       // 429 for a daily quota / spending cap: retrying cannot help
  | 'rate_limit' | 'overloaded' | 'provider_error'          // transient provider conditions
  | 'network' | 'timeout'                                   // transport
  | 'invalid_json' | 'no_content' | 'invalid_schema'        // bad content
  | 'truncated' | 'content_blocked' | 'unexpected_stop';    // the model did not finish normally

export type TokenUsage = { inputTokens: number; outputTokens: number } | null;

/** Safe to log and to store: carries a class and numbers, never provider text, prompts or credentials. */
export class AiProviderError extends Error {
  readonly errorClass: AiErrorClass;
  readonly httpStatus: number | null;
  readonly retryable: boolean;
  /** Provider-requested wait (from `Retry-After` or the error's `retryDelay`), in ms, if it sent one. */
  readonly retryAfterMs: number | null;
  readonly usage: TokenUsage;
  readonly requestId: string | null;
  readonly model: string | null;
  /** The provider reported cached prompt tokens on this attempt. */
  readonly cached: boolean;
  constructor(errorClass: AiErrorClass, message: string, o: { httpStatus?: number | null; retryable?: boolean; retryAfterMs?: number | null; usage?: TokenUsage; requestId?: string | null; model?: string | null; cached?: boolean } = {}) {
    super(message); this.name = 'AiProviderError'; this.errorClass = errorClass;
    this.httpStatus = o.httpStatus ?? null; this.retryable = o.retryable ?? false; this.retryAfterMs = o.retryAfterMs ?? null;
    this.usage = o.usage ?? null; this.requestId = o.requestId ?? null; this.model = o.model ?? null; this.cached = o.cached ?? false;
  }
}

export type AiSuccess = {
  text: string; finishReason: string; model: string | null; requestId: string | null; usage: TokenUsage; cached: boolean; durationMs: number;
};
export type AttemptOutcome = {
  attempt: number; ok: boolean; errorClass: AiErrorClass | null; httpStatus: number | null; usage: TokenUsage; cached: boolean;
  model: string | null; requestId: string | null; durationMs: number;
};
export type CompleteOptions = {
  system: string; user: string; maxTokens: number;
  /** Ask for a JSON response (`responseMimeType: application/json`). The caller still validates the content; this only makes valid JSON likelier. Default true. */
  json?: boolean;
  model?: string; timeoutMs?: number; maxAttempts?: number; fetchImpl?: typeof fetch;
  /** Injectable for tests so retries do not really wait. */
  sleep?: (ms: number) => Promise<void>;
  /** Called BEFORE each network attempt. Throwing an AiProviderError here (usage limits) stops everything: no request is made. */
  beforeAttempt?: (attempt: number) => Promise<void>;
  /** Called AFTER each attempt, success or failure, with accounting data (tokens, status, duration). Must not throw. */
  afterAttempt?: (o: AttemptOutcome) => Promise<void>;
  /** Validates the content of a complete response. Throw an AiProviderError('invalid_json' | 'invalid_schema') to reject it (it counts as a failed attempt). */
  validate?: (r: AiSuccess) => void;
};

export const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
/** Only Gemini model ids are accepted (the id becomes part of the request path). */
export const GEMINI_MODEL_RE = /^gemini-[A-Za-z0-9][A-Za-z0-9._-]{0,70}$/;
/** We never sit in a request waiting longer than this for a provider-requested retry; the caller falls back to rules instead. */
export const MAX_RETRY_WAIT_MS = 20_000;
export const DEFAULT_MAX_ATTEMPTS = 2;

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const safeToken = (v: unknown): string | null => (typeof v === 'string' && /^[A-Za-z_]{3,60}$/.test(v) ? v : null);
const safeId = (v: unknown): string | null => (typeof v === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(v) ? v : null);
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null);

/** Rough, deliberately generous token estimate for budget reservation (~3 characters per token). Real usage replaces it once the response arrives. */
export const estimateTokens = (s: string) => Math.ceil(s.length / 3);

/** Why AI cannot run at all right now (before any network or ledger activity), or null if it can. */
export function aiUnavailableReason(): 'disabled' | 'no_key' | null {
  if (!config.aiEnabled) return 'disabled';
  if (!config.geminiKey) return 'no_key';
  return null;
}

/** `Retry-After` is delta-seconds or an HTTP date. */
export function parseRetryAfter(v: string | null | undefined, now = Date.now()): number | null {
  if (!v) return null;
  const s = Number(v.trim());
  if (Number.isFinite(s) && s >= 0) return Math.round(s * 1000);
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.max(0, t - now) : null;
}

/** Google's `RetryInfo.retryDelay` is a protobuf duration string such as "34s" or "0.5s". */
export function parseDuration(v: unknown): number | null {
  if (typeof v !== 'string') return null;
  const m = /^(\d+(?:\.\d+)?)s$/.exec(v.trim());
  return m ? Math.round(Number(m[1]) * 1000) : null;
}

const detailOf = (body: any, kind: string): any => (Array.isArray(body?.error?.details) ? body.error.details.find((d: any) => typeof d?.['@type'] === 'string' && d['@type'].endsWith(kind)) : undefined);

function classifyHttp(status: number, body: any, headerRetryAfterMs: number | null, requestId: string | null): AiProviderError {
  const gstatus = safeToken(body?.error?.status);                                    // e.g. RESOURCE_EXHAUSTED
  const reason = safeToken(detailOf(body, 'ErrorInfo')?.reason);                    // e.g. API_KEY_INVALID
  const retryAfterMs = headerRetryAfterMs ?? parseDuration(detailOf(body, 'RetryInfo')?.retryDelay);
  const text = typeof body?.error?.message === 'string' ? body.error.message : '';  // used ONLY to classify; never stored or logged
  const quotaIds: string[] = (detailOf(body, 'QuotaFailure')?.violations ?? []).map((v: any) => String(v?.quotaId ?? '')).filter(Boolean);
  const base = { httpStatus: status, retryAfterMs, requestId };
  const label = `Gemini API ${status}${gstatus ? ` ${gstatus}` : ''}`;
  if (status === 429) {
    // A violated PER-DAY quota cannot recover within this request: permanent. Per-minute limits (and anything unlabelled) are retried, once, after the provider's delay.
    if (quotaIds.some((q) => /PerDay/i.test(q)) || /per day|daily/i.test(text) && /quota/i.test(text))
      return new AiProviderError('quota_exhausted', `${label} (daily quota or spending cap reached)`, { ...base, retryable: false });
    return new AiProviderError('rate_limit', `${label} (rate limited)`, { ...base, retryable: true });
  }
  if (status === 402) return new AiProviderError('billing', `${label} (prepaid credit balance depleted)`, { ...base, retryable: false });
  if (status === 401) return new AiProviderError('auth', `${label} (credentials rejected)`, { ...base, retryable: false });
  // Google reports a bad API key as HTTP 400 with reason API_KEY_INVALID — treat it as the credentials problem it is.
  if (reason === 'API_KEY_INVALID' || reason === 'API_KEY_EXPIRED' || /api key (not valid|expired)/i.test(text) || gstatus === 'UNAUTHENTICATED')
    return new AiProviderError('auth', `${label} (credentials rejected)`, { ...base, retryable: false });
  if (status === 403) return new AiProviderError('auth', `${label} (credentials not permitted, or the project is restricted)`, { ...base, retryable: false });
  if (status === 404) return new AiProviderError('not_found', `${label} (model or endpoint not found)`, { ...base, retryable: false });
  if (status === 413) return new AiProviderError('request_too_large', `${label} (request too large)`, { ...base, retryable: false });
  if (status === 400) {
    if (gstatus === 'FAILED_PRECONDITION' || /billing|free tier is not available/i.test(text)) return new AiProviderError('billing', `${label} (billing or account precondition not met)`, { ...base, retryable: false });
    return new AiProviderError('invalid_request', `${label} (invalid request)`, { ...base, retryable: false });
  }
  if (status === 408 || status === 504) return new AiProviderError('timeout', `${label} (provider deadline exceeded)`, { ...base, retryable: true });
  if (status === 503) return new AiProviderError('overloaded', `${label} (provider overloaded or unavailable)`, { ...base, retryable: true });
  if (status >= 500) return new AiProviderError('provider_error', `${label} (provider error)`, { ...base, retryable: true });
  return new AiProviderError('invalid_request', `${label} (unexpected status)`, { ...base, retryable: false });
}

/**
 * Token usage from `usageMetadata`. ONLY numbers the provider reported are used:
 *   input  = promptTokenCount (already includes any cached content, so cachedContentTokenCount is NOT added again)
 *   output = candidatesTokenCount + thoughtsTokenCount (thinking tokens are billed as output)
 * Gemini omits zero-valued fields, so a missing candidates/thoughts count is 0 — but a missing promptTokenCount means usage is UNKNOWN (null).
 * If the provider's own total is larger than the parts we recognise, the difference is attributed to output (never less than what was reported).
 */
export function extractUsage(u: any): { usage: TokenUsage; cached: boolean } {
  if (!u || typeof u !== 'object') return { usage: null, cached: false };
  const prompt = num(u.promptTokenCount);
  if (prompt === null) return { usage: null, cached: false };
  const toolUse = num(u.toolUsePromptTokenCount) ?? 0; // prompts injected by tools; none are enabled, but if present they are billed as input
  const cand = num(u.candidatesTokenCount) ?? 0; const thoughts = num(u.thoughtsTokenCount) ?? 0; const total = num(u.totalTokenCount);
  const input = prompt + toolUse; let output = cand + thoughts;
  if (total !== null && total - input > output) output = total - input;
  return { usage: { inputTokens: input, outputTokens: output }, cached: (num(u.cachedContentTokenCount) ?? 0) > 0 };
}

const BLOCKING_FINISH = new Set(['SAFETY', 'RECITATION', 'LANGUAGE', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY', 'IMAGE_PROHIBITED_CONTENT', 'IMAGE_OTHER', 'IMAGE_RECITATION', 'PUP_LIMITED_DISABLED']);

async function attemptOnce(o: CompleteOptions, model: string, timeoutMs: number, fetchImpl: typeof fetch): Promise<AiSuccess> {
  const t0 = Date.now();
  const timeoutErr = () => new AiProviderError('timeout', `Gemini request timed out (timeout after ${timeoutMs} ms)`, { retryable: true });
  let res: Response; let raw: string;
  try {
    res = await fetchImpl(`${GEMINI_BASE_URL}/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: { 'x-goog-api-key': config.geminiKey, 'content-type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: o.system }] },
        contents: [{ role: 'user', parts: [{ text: o.user }] }],
        generationConfig: { maxOutputTokens: o.maxTokens, ...(o.json === false ? {} : { responseMimeType: 'application/json' }) },
      }),
      signal: AbortSignal.timeout(timeoutMs), // covers connecting AND reading the body
    });
    raw = await res.text();
  } catch (e: any) {
    if (e instanceof AiProviderError) throw e;
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') throw timeoutErr();
    throw new AiProviderError('network', 'Could not reach the Gemini API (network error)', { retryable: true });
  }
  let body: any = null; try { body = JSON.parse(raw); } catch { /* handled below */ }
  const requestId = safeId(body?.responseId) ?? safeId(res.headers.get('x-request-id'));

  if (!res.ok) throw classifyHttp(res.status, body, parseRetryAfter(res.headers.get('retry-after')), requestId);

  if (!body || typeof body !== 'object') throw new AiProviderError('invalid_json', 'The Gemini API returned a body that is not valid JSON', { httpStatus: res.status, retryable: true, requestId });
  const { usage, cached } = extractUsage(body.usageMetadata);
  const model_ = typeof body.modelVersion === 'string' ? body.modelVersion.slice(0, 100) : null;
  const meta = { httpStatus: res.status, usage, requestId, model: model_, cached };

  const candidate = Array.isArray(body.candidates) ? body.candidates[0] : undefined;
  // The whole prompt was refused (nothing generated). Not retryable: the same input would be refused again.
  if (!candidate && typeof body.promptFeedback?.blockReason === 'string')
    throw new AiProviderError('content_blocked', `The prompt was blocked by the provider (${safeToken(body.promptFeedback.blockReason) ?? 'unspecified'})`, { ...meta, retryable: false });
  if (!candidate || typeof candidate !== 'object') throw new AiProviderError('no_content', 'The Gemini API response had no candidates', { ...meta, retryable: true });

  const finish = typeof candidate.finishReason === 'string' ? candidate.finishReason : '';
  // Anything other than a natural STOP is NOT a complete result — even if what came back happens to parse as JSON.
  if (finish === 'MAX_TOKENS' || finish === 'CONTINUATION') throw new AiProviderError('truncated', `The model output was cut off at the token limit (finishReason=${finish})`, { ...meta, retryable: false });
  if (BLOCKING_FINISH.has(finish)) throw new AiProviderError('content_blocked', `The model output was withheld by the provider (finishReason=${finish})`, { ...meta, retryable: false });
  if (finish !== 'STOP') throw new AiProviderError('unexpected_stop', `Unexpected finishReason (${safeToken(finish) ?? 'missing'})`, { ...meta, retryable: false });

  const parts: any[] = Array.isArray(candidate.content?.parts) ? candidate.content.parts : [];
  const text = parts.filter((p) => p && typeof p.text === 'string' && p.thought !== true).map((p) => p.text).join(''); // thought summaries are not the answer
  if (!text.trim()) throw new AiProviderError('no_content', 'The Gemini API response contained no text', { ...meta, retryable: true });
  return { text, finishReason: finish, model: model_, requestId, usage, cached, durationMs: Date.now() - t0 };
}

/** How long to wait before the next attempt. A provider-requested wait wins; otherwise a short class-based pause. */
function pauseFor(e: AiProviderError): number {
  if (e.retryAfterMs !== null) return e.retryAfterMs;
  switch (e.errorClass) {
    case 'overloaded': return 3000;
    case 'rate_limit': return 2000;
    case 'provider_error': case 'network': return 1500;
    default: return 0; // timeout (already waited long enough), bad content (a fresh sample may differ)
  }
}

/**
 * Send one logical request with bounded retries (default 2 attempts total). Retries only transient conditions; never retries credentials,
 * invalid requests, exhausted quotas, truncation or blocked content. If the provider asks for a wait longer than MAX_RETRY_WAIT_MS we do not
 * wait — we fail (with `retryAfterMs` set) so the caller can fall back immediately.
 */
export async function geminiComplete(o: CompleteOptions): Promise<AiSuccess> {
  const reason = aiUnavailableReason();
  if (reason === 'disabled') throw new AiProviderError('disabled', 'AI is switched off (AI_ENABLED=false)');
  if (reason === 'no_key') throw new AiProviderError('no_key', 'GEMINI_API_KEY is not configured');
  const model = o.model ?? config.aiModel;
  if (!GEMINI_MODEL_RE.test(model)) throw new AiProviderError('invalid_request', 'AI_MODEL is not a valid Gemini model identifier'); // nothing is sent
  const fetchImpl = o.fetchImpl ?? fetch; const sleep = o.sleep ?? realSleep;
  const maxAttempts = Math.max(1, Math.min(o.maxAttempts ?? DEFAULT_MAX_ATTEMPTS, 4));
  const timeoutMs = o.timeoutMs ?? config.aiTimeoutMs;
  let last: AiProviderError | null = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (o.beforeAttempt) await o.beforeAttempt(attempt); // may throw: usage limit reached → nothing is sent
    const t0 = Date.now();
    try {
      const r = await attemptOnce(o, model, timeoutMs, fetchImpl);
      if (o.validate) o.validate(r);
      if (o.afterAttempt) await o.afterAttempt({ attempt, ok: true, errorClass: null, httpStatus: 200, usage: r.usage, cached: r.cached, model: r.model, requestId: r.requestId, durationMs: Date.now() - t0 });
      return r;
    } catch (e: any) {
      const err = e instanceof AiProviderError ? e : new AiProviderError('provider_error', 'Unexpected error while calling the Gemini API', { retryable: false });
      if (o.afterAttempt) await o.afterAttempt({ attempt, ok: false, errorClass: err.errorClass, httpStatus: err.httpStatus, usage: err.usage, cached: err.cached, model: err.model, requestId: err.requestId, durationMs: Date.now() - t0 });
      last = err;
      if (!err.retryable || attempt === maxAttempts) throw err;
      const wait = pauseFor(err);
      if (wait > MAX_RETRY_WAIT_MS) throw err; // not worth holding this request open: fall back now
      if (wait > 0) await sleep(wait);
    }
  }
  throw last ?? new AiProviderError('provider_error', 'Gemini request failed');
}
