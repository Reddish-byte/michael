import path from 'node:path';

const env = process.env;
const num = (v: string | undefined, d: number) => (v && !Number.isNaN(Number(v)) ? Number(v) : d);

/**
 * FAIL CLOSED. Development behaviour (default secrets, localhost URLs, on-screen sign-in codes, mock payments, loosened
 * origin checks, relaxed cookies) is only ever available when NODE_ENV is explicitly "development" or "test".
 * A missing, misspelled or unknown NODE_ENV is treated as production — so the worst a forgotten variable can do is
 * stop the server from starting (see productionConfigProblems), never silently run a deployed server in dev mode.
 */
export const isStrictMode = (e: NodeJS.ProcessEnv = process.env): boolean => e.NODE_ENV !== 'development' && e.NODE_ENV !== 'test';

const DEV_SESSION_SECRET = 'dev-only-insecure-secret';
/** "true/1/yes/on" → true, "false/0/no/off" → false, unset/blank → fallback, anything else → false (fail safe). */
function parseSwitch(v: string | undefined, fallback: boolean): boolean {
  if (v === undefined || v.trim() === '') return fallback;
  const s = v.trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(s)) return true;
  return false;
}
const isSwitchValue = (v: string) => ['true', '1', 'yes', 'on', 'false', '0', 'no', 'off'].includes(v.trim().toLowerCase());
/** Creston uses Google Gemini only: the model id must be a Gemini id (it becomes part of the request path). Keep in sync with GEMINI_MODEL_RE in lib/gemini.ts. */
const AI_MODEL_RE = /^gemini-[A-Za-z0-9][A-Za-z0-9._-]{0,70}$/;

export const config = {
  port: num(env.PORT, 8787),
  get nodeEnv() { return process.env.NODE_ENV ?? ''; },
  /** True for production AND for any unrecognised/missing NODE_ENV (fail closed). */
  get isProd() { return isStrictMode(); },
  /** Public origin used for every link we generate (sign-in links, payment callbacks). Never derived from request headers. No localhost default outside dev. */
  get appUrl() { return (process.env.APP_URL ?? (isStrictMode() ? '' : 'http://localhost:5173')).replace(/\/$/, ''); },
  /** No development fallback in production: an unset secret stays empty and is refused at startup (and by hmac()). */
  get sessionSecret() { return process.env.SESSION_SECRET || (isStrictMode() ? '' : DEV_SESSION_SECRET); },
  /** On-screen sign-in codes: explicit opt-in (DEV_REVEAL=true) AND non-production. Can never be true in production. */
  get devReveal() { return process.env.DEV_REVEAL === 'true' && !isStrictMode(); },
  /** The fake checkout exists only when explicitly selected AND outside production. */
  get mockPaymentsAllowed() { return process.env.PAYMENT_MODE === 'mock' && !isStrictMode(); },
  /** Test harnesses may scale auth rate limits. Production always returns 1, whatever the environment says. */
  get rateLimitMultiplier() { return isStrictMode() ? 1 : Math.min(1000, Math.max(1, Number(process.env.AUTH_RATE_LIMIT_MULTIPLIER ?? 1) || 1)); },
  /** How many reverse-proxy hops to trust for X-Forwarded-For (client IP). Default 1 = a single platform load balancer. */
  get trustProxyHops() { const n = Number(process.env.TRUST_PROXY_HOPS ?? 1); return Number.isInteger(n) && n >= 0 && n <= 5 ? n : 1; },
  adminEmails: (env.ADMIN_EMAILS ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
  get databaseUrl() { return process.env.DATABASE_URL ?? ''; },
  /** Connections each app process may hold open. Shared hosting often limits connections per account: keep processes × this below that limit. */
  get databasePoolMax() { const n = Number(process.env.DATABASE_POOL_MAX); return Number.isInteger(n) && n >= 1 && n <= 50 ? n : 10; },
  pgliteDir: env.PGLITE_DIR ?? path.resolve('data/pgdata'),
  resendKey: env.RESEND_API_KEY ?? '',
  /** Sender. Development default is Resend's sandbox address, which can only reach the Resend account owner — production must set a verified domain. */
  get mailFrom() { return process.env.MAIL_FROM || 'Creston Studio <onboarding@resend.dev>'; },
  /** Resend endpoint. Overridable ONLY outside production (lets tests talk to a local fake of the provider). */
  get resendApiUrl() { const o = process.env.RESEND_API_URL; return o && !isStrictMode() ? o : 'https://api.resend.com/emails'; },
  /** Hard ceiling for one provider call. Shorter values are accepted only outside production (tests). */
  get mailTimeoutMs() { const n = Number(process.env.MAIL_TIMEOUT_MS); return !isStrictMode() && Number.isFinite(n) && n >= 50 ? n : 10_000; },
  /** Where uploaded files are stored: "local" (development) or "r2" (Cloudflare R2 / any S3-compatible bucket). Production requires "r2". */
  get storageDriver() { return (process.env.STORAGE_DRIVER ?? 'local') as 'local' | 'r2'; },
  get r2() {
    const e = process.env;
    return {
      endpoint: (e.R2_ENDPOINT || (e.R2_ACCOUNT_ID ? `https://${e.R2_ACCOUNT_ID}.r2.cloudflarestorage.com` : '')).replace(/\/$/, ''),
      accessKeyId: e.R2_ACCESS_KEY_ID ?? '', secretAccessKey: e.R2_SECRET_ACCESS_KEY ?? '', bucket: e.R2_BUCKET ?? '',
      prefix: (e.R2_PREFIX ?? 'uploads/').replace(/^\/+/, ''),
    };
  },
  googleClientId: env.GOOGLE_CLIENT_ID ?? '',
  /** Google Gemini API key (server-side only; sent in the x-goog-api-key header, never in a URL). Only GEMINI_API_KEY is read — a stray GOOGLE_API_KEY is deliberately ignored. */
  geminiKey: env.GEMINI_API_KEY ?? '',
  /** Gemini model id. Default: the cheapest stable text model (see docs/AI.md for the reasoning and the higher-quality alternative). */
  aiModel: env.AI_MODEL || 'gemini-3.5-flash-lite',
  /**
   * Master AI switch. Unset = enabled whenever a key is configured (the behaviour before this setting existed). AI_ENABLED=false turns every
   * Gemini call off — the rules-based assessment keeps working. An unrecognised value is treated as OFF (fail safe).
   */
  get aiEnabled() { return parseSwitch(process.env.AI_ENABLED, true); },
  /** Customer-facing AI is NOT built or approved. This is deliberately a constant: no environment setting can turn it on (production refuses to start if one tries). */
  get customerAiEnabled() { return false as boolean; },
  /** Tokens (input + output, across ALL AI calls) allowed per UTC day. 0 = no AI calls at all. Default is a modest safety ceiling, not a target. */
  get aiDailyTokenBudget() { const n = Number(process.env.AI_DAILY_TOKEN_BUDGET); return process.env.AI_DAILY_TOKEN_BUDGET && Number.isInteger(n) && n >= 0 && n <= 1_000_000_000 ? n : 300_000; },
  /** Automatic AI assessments one customer account can trigger per UTC day (submit / clarification re-runs). Administrator re-runs are exempt (they still count against the daily budget). */
  get aiUserDailyAssessments() { const n = Number(process.env.AI_USER_DAILY_ASSESSMENTS); return process.env.AI_USER_DAILY_ASSESSMENTS && Number.isInteger(n) && n >= 0 && n <= 10_000 ? n : 5; },
  /** Hard ceiling for ONE call to the AI provider. A stalled provider is abandoned after this and the rules-based assessment is used instead. */
  get aiTimeoutMs() { const n = Number(process.env.AI_TIMEOUT_MS); return Number.isFinite(n) && n >= 100 && n <= 300_000 ? n : 45_000; },
  // Payment settings are getters so they are read at use time (tests and operators can change the environment safely).
  get paystackSecret() { return process.env.PAYSTACK_SECRET_KEY ?? ''; },
  get paystackWebhookSecret() { return process.env.PAYSTACK_WEBHOOK_SECRET ?? ''; },
  get paystackPreviousWebhookSecret() {
    return process.env.PAYSTACK_WEBHOOK_SECRET_PREVIOUS ?? '';
  },
  get paymentMode() { return (process.env.PAYMENT_MODE ?? 'paystack') as 'paystack' | 'mock'; },
  /** Legacy x-paystack-signature support. OFF unless explicitly enabled; never a silent fallback. */
  get acceptLegacySignature() { return process.env.PAYSTACK_ACCEPT_LEGACY_SIGNATURE === 'true'; },
  get webhookToleranceSeconds() { return num(process.env.PAYSTACK_WEBHOOK_TOLERANCE_SECONDS, 300); },
  /** A LIVE key (sk_live_) is refused unless this is deliberately set. This build is sandbox-only. */
  get allowLivePayments() { return process.env.ALLOW_LIVE_PAYMENTS === 'true'; },
  get allowDepositOverride() { return process.env.ALLOW_DEPOSIT_OVERRIDE === 'true'; },
  /** Minutes an open checkout link is reused before it is reconciled with Paystack and retired. */
  get pendingReuseMinutes() { return num(process.env.PAYMENT_PENDING_REUSE_MINUTES, 30); },
  /** Only overridable outside production (lets tests point at a local fake of the Paystack API). */
  get paystackBaseUrl() { const o = process.env.PAYSTACK_BASE_URL; return o && !isStrictMode() ? o.replace(/\/$/, '') : 'https://api.paystack.co'; },
  /** Shared secret for the scheduled-job URL (cPanel cron). Unset or shorter than 32 characters: the URL is disabled (404). */
  get cronSecret() { const v = process.env.CRON_SECRET ?? ''; return v.length >= 32 ? v : ''; },
  /**
   * Membership billing. "waitlist" (default): Arc/Crest only collect waitlist sign-ups and nothing is charged.
   * "subscription": Arc/Crest are sold as monthly Paystack subscriptions using the plan codes below. Read at use time.
   */
  get membershipBilling(): 'waitlist' | 'subscription' { return process.env.MEMBERSHIP_BILLING === 'subscription' ? 'subscription' : 'waitlist'; },
  /** Paystack plan codes (PLN_…) for the paid tiers. Prices live in the Paystack plans, not in this code. */
  get membershipPlanCodes(): { arc: string; crest: string } { return { arc: (process.env.PAYSTACK_PLAN_ARC ?? '').trim(), crest: (process.env.PAYSTACK_PLAN_CREST ?? '').trim() }; },
  /** True when the configured Paystack key is a test key (no real money moves). */
  get paystackTestMode() { return (process.env.PAYSTACK_SECRET_KEY ?? '').startsWith('sk_test_'); },
  uploadDir: path.resolve(env.UPLOAD_DIR ?? 'data/uploads'),
  maxUploadBytes: num(env.MAX_UPLOAD_MB, 25) * 1024 * 1024,
  clamavHost: env.CLAMAV_HOST ?? '',
};

/** Validates payment credentials without ever echoing them. */
export function paystackKeyProblem(key = config.paystackSecret): string | null {
  if (!key) return null;
  if (!/^sk_(test|live)_[A-Za-z0-9]+$/.test(key)) return 'PAYSTACK_SECRET_KEY is not a valid Paystack secret key (expected sk_test_… or sk_live_…).';
  if (key.startsWith('sk_live_') && !config.allowLivePayments) return 'Refusing to use a LIVE Paystack key (sk_live_…). This build is sandbox-only; set ALLOW_LIVE_PAYMENTS=true only when you deliberately go live.';
  return null;
}
export function assertPaymentConfig() {
  if (config.paymentMode !== 'paystack') return;
  const problem = paystackKeyProblem();
  if (problem) throw new Error(problem);
  if (config.paystackWebhookSecret && !config.paystackWebhookSecret.startsWith('whsec_')) console.warn('[payments] PAYSTACK_WEBHOOK_SECRET does not start with whsec_ — check you copied the webhook signing secret, not the API key.');
}

// ───────────────────────── production configuration guard
// Every function below returns a problem DESCRIPTION only. Secret values (session secret, database URL, keys) are never echoed.

/** A session secret must be long, non-placeholder and not trivially repetitive. */
export function sessionSecretProblem(v: string | undefined): string | null {
  if (!v) return 'SESSION_SECRET is not set (generate one: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))")';
  if (v === DEV_SESSION_SECRET || /change[-_ ]?me|dev-only|insecure|placeholder|your[-_ ]?secret|example/i.test(v)) return 'SESSION_SECRET is a development/placeholder value';
  if (v.length < 32) return 'SESSION_SECRET is too short (32+ characters required)';
  if (new Set(v).size < 10) return 'SESSION_SECRET is too repetitive to be random';
  return null;
}

/** APP_URL must be the bare public HTTPS origin of a real domain: no localhost, no IP, no credentials, no path. */
export function appUrlProblem(raw: string | undefined): string | null {
  if (!raw) return 'APP_URL is not set (the public https:// address of the site)';
  let u: URL;
  try { u = new URL(raw); } catch { return 'APP_URL is not a valid URL'; }
  if (u.protocol !== 'https:') return 'APP_URL must use https://';
  if (u.username || u.password) return 'APP_URL must not contain credentials';
  if (u.search || u.hash || (u.pathname !== '/' && u.pathname !== '')) return 'APP_URL must be the bare origin only (no path, query or fragment)';
  const h = u.hostname.toLowerCase();
  if (h === 'localhost' || /\.(localhost|local|test|invalid|example|lan|internal)$/.test(h)) return 'APP_URL must not be a localhost or development/reserved address';
  if (h.includes(':') || /^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return 'APP_URL must be a domain name, not an IP address';
  if (!h.includes('.')) return 'APP_URL must be a fully-qualified domain name';
  return null;
}

/**
 * DATABASE_URL must point at a real PostgreSQL server. The embedded development database (PGlite) is refused separately: it is used
 * only when DATABASE_URL is empty, which production never allows, and openDb() refuses it outside development/test as well.
 *
 * A server on THIS machine (localhost, 127.x, ::1 or a Unix socket) is accepted only with the explicit DATABASE_ALLOW_LOCAL=true. That is
 * the normal set-up on cPanel hosting, where the account's PostgreSQL runs on the same server; elsewhere (containers, platforms with
 * throw-away disks) a local database is usually a copied development URL or data that disappears on redeploy, so it stays refused by default.
 * The host checked is the one the driver will actually use: a `?host=` parameter overrides the host in the URL.
 */
export function databaseUrlProblem(raw: string | undefined, allowLocal = false): string | null {
  if (!raw) return 'DATABASE_URL is not set (production never uses the embedded development database)';
  let u: URL;
  try { u = new URL(raw); } catch { return 'DATABASE_URL is not a valid connection URL (special characters in the password must be URL-encoded)'; }
  if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:') return 'DATABASE_URL must start with postgres:// or postgresql://';
  const hostParam = u.searchParams.get('host');
  const h = (hostParam ?? u.hostname).toLowerCase();
  if (!h) return 'DATABASE_URL has no host';
  if (h === '0.0.0.0' || h === '[::]' || h === '::') return 'DATABASE_URL host 0.0.0.0/:: is a listening address, not a server to connect to';
  const socket = h.startsWith('/');
  const local = socket || h === 'localhost' || h === '[::1]' || h === '::1' || /^127\./.test(h);
  if (hostParam !== null && !socket && !local) return 'DATABASE_URL: the ?host= parameter may only name a local Unix socket directory or localhost';
  if (local && !allowLocal) return 'DATABASE_URL points at this machine (localhost or a local socket). If PostgreSQL really runs on this server (e.g. cPanel hosting), set DATABASE_ALLOW_LOCAL=true';
  // TLS protects traffic between machines; a connection that never leaves this server may run without it.
  if (!local && (u.searchParams.get('sslmode') ?? '').toLowerCase() === 'disable') return 'DATABASE_URL disables TLS (sslmode=disable) for a remote database';
  return null;
}

/**
 * ADMIN_EMAILS is the ONLY source of administrator authority, so it is validated strictly in production:
 * at least one entry, every entry a syntactically valid address, and no placeholder/reserved values copied from documentation.
 * Offending entries are named (they are mailbox addresses, not secrets) so the operator can fix them.
 */
const EMAIL_RE = /^[a-z0-9._%+-]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.[a-z]{2,}$/i;
const PLACEHOLDER_LOCALS = new Set(['you', 'youremail', 'your-email', 'your.email', 'yourname', 'your-name', 'changeme', 'change-me', 'placeholder', 'example', 'someone']);
const PLACEHOLDER_DOMAINS = new Set(['example.com', 'example.org', 'example.net', 'domain.com', 'mydomain.com', 'email.com', 'sample.com', 'test.com', 'localhost.com']);
const RESERVED_SUFFIXES = ['.test', '.invalid', '.local', '.localhost', '.example', '.localdomain', '.internal'];
export function isPlaceholderEmail(addr: string): boolean {
  const [local, domain] = addr.toLowerCase().split('@');
  if (!local || !domain) return false;
  return PLACEHOLDER_LOCALS.has(local) || PLACEHOLDER_DOMAINS.has(domain) || RESERVED_SUFFIXES.some((s) => domain.endsWith(s))
    || /^(your-?domain|your-?company|yourbusiness|your-?site)\./.test(domain);
}
export function adminEmailsProblems(raw: string | undefined): string[] {
  const entries = (raw ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!entries.length) return ['ADMIN_EMAILS must list at least one administrator email address'];
  const p: string[] = [];
  for (const e of entries) {
    const shown = e.length > 60 ? e.slice(0, 57) + '…' : e;
    if (e.length > 254 || !EMAIL_RE.test(e)) p.push(`ADMIN_EMAILS contains an invalid address: "${shown}" (separate addresses with commas only)`);
    else if (isPlaceholderEmail(e)) p.push(`ADMIN_EMAILS contains a placeholder address: "${shown}" — use the real administrator mailbox`);
  }
  return p;
}

/** The sender must be an address at a domain you have verified with Resend — never Resend's sandbox domain. */
export function mailFromProblem(raw: string | undefined): string | null {
  if (!raw) return 'MAIL_FROM is not set (use an address at your verified sending domain, e.g. "Creston <hello@yourdomain.com>")';
  const m = /<([^<>\s]+)>\s*$/.exec(raw.trim())?.[1] ?? raw.trim();
  if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(m)) return 'MAIL_FROM is not a valid sender address';
  if (/@(.+\.)?resend\.dev$/i.test(m)) return 'MAIL_FROM uses Resend\'s sandbox domain (resend.dev), which cannot deliver to clients — verify your own domain';
  return null;
}

/** Production uploads must go to object storage: deployed disks are ephemeral. */
export function storageProblems(e: NodeJS.ProcessEnv): string[] {
  const p: string[] = [];
  if (e.STORAGE_DRIVER !== 'r2') return ['STORAGE_DRIVER must be "r2" in production (local disk is lost on redeploy)'];
  if (!e.R2_ACCOUNT_ID && !e.R2_ENDPOINT) p.push('R2_ACCOUNT_ID is required (or R2_ENDPOINT for another S3-compatible service)');
  if (e.R2_ENDPOINT && !/^https:\/\//i.test(e.R2_ENDPOINT)) p.push('R2_ENDPOINT must use https://');
  if (!e.R2_ACCESS_KEY_ID) p.push('R2_ACCESS_KEY_ID is required');
  if (!e.R2_SECRET_ACCESS_KEY) p.push('R2_SECRET_ACCESS_KEY is required');
  if (!e.R2_BUCKET) p.push('R2_BUCKET is required');
  return p;
}

const DEV_ONLY_TRUE = (v: string | undefined) => v !== undefined && v !== '' && v.toLowerCase() !== 'false';

/**
 * Everything that must be true before a non-development server may start. Pure: takes the environment as an argument so it can
 * be tested exhaustively. Returns [] in explicit development/test mode.
 */
export function productionConfigProblems(e: NodeJS.ProcessEnv = process.env): string[] {
  if (!isStrictMode(e)) return [];
  const p: string[] = [];
  const add = (x: string | null) => { if (x) p.push(x); };
  if (e.NODE_ENV !== 'production') p.push(`NODE_ENV must be exactly "production" on a deployed server (it is ${e.NODE_ENV ? `"${e.NODE_ENV}"` : 'not set'}); use NODE_ENV=development only for local work`);
  add(sessionSecretProblem(e.SESSION_SECRET));
  if (e.DATABASE_ALLOW_LOCAL && e.DATABASE_ALLOW_LOCAL.trim() && !isSwitchValue(e.DATABASE_ALLOW_LOCAL)) p.push('DATABASE_ALLOW_LOCAL must be true or false');
  add(databaseUrlProblem(e.DATABASE_URL, parseSwitch(e.DATABASE_ALLOW_LOCAL, false)));
  if (e.DATABASE_POOL_MAX !== undefined && e.DATABASE_POOL_MAX !== '' && !(Number.isInteger(Number(e.DATABASE_POOL_MAX)) && Number(e.DATABASE_POOL_MAX) >= 1 && Number(e.DATABASE_POOL_MAX) <= 50)) p.push('DATABASE_POOL_MAX must be a whole number from 1 to 50');
  add(appUrlProblem(e.APP_URL));
  const mode = e.PAYMENT_MODE ?? 'paystack';
  if (mode === 'mock') p.push('PAYMENT_MODE=mock is forbidden in production');
  else if (mode !== 'paystack') p.push('PAYMENT_MODE must be "paystack" in production');
  if (mode === 'paystack' && !e.PAYSTACK_SECRET_KEY) p.push('PAYSTACK_SECRET_KEY is required');
  if (mode === 'paystack' && !e.PAYSTACK_WEBHOOK_SECRET) p.push('PAYSTACK_WEBHOOK_SECRET is required');
  p.push(...membershipBillingProblems(e));
  if (!e.RESEND_API_KEY) p.push('RESEND_API_KEY is required to deliver sign-in codes');
  add(mailFromProblem(e.MAIL_FROM));
  p.push(...storageProblems(e));
  p.push(...adminEmailsProblems(e.ADMIN_EMAILS));
  // Development-only switches must not even be PRESENT in production: their presence means a dev .env was copied to a server.
  if (DEV_ONLY_TRUE(e.DEV_REVEAL)) p.push('DEV_REVEAL must not be set in production (it exposes sign-in codes)');
  if (e.AUTH_RATE_LIMIT_MULTIPLIER !== undefined && e.AUTH_RATE_LIMIT_MULTIPLIER !== '' && e.AUTH_RATE_LIMIT_MULTIPLIER !== '1') p.push('AUTH_RATE_LIMIT_MULTIPLIER must not be set in production (it weakens login rate limits)');
  if (e.RESEND_API_URL) p.push('RESEND_API_URL must not be set in production (it redirects all email)');
  // AI controls. A missing key or missing AI settings are fine (the rules-based assessment is used); WRONG settings are not.
  if (e.CUSTOMER_AI_ENABLED && parseSwitch(e.CUSTOMER_AI_ENABLED, false)) p.push('CUSTOMER_AI_ENABLED must not be enabled: customer-facing AI is not implemented or approved');
  if (e.AI_ENABLED && e.AI_ENABLED.trim() && !isSwitchValue(e.AI_ENABLED)) p.push('AI_ENABLED must be true or false');
  if (e.AI_MODEL && !AI_MODEL_RE.test(e.AI_MODEL)) p.push('AI_MODEL must be a Gemini model identifier such as gemini-3.5-flash-lite');
  if (e.AI_DAILY_TOKEN_BUDGET && !(Number.isInteger(Number(e.AI_DAILY_TOKEN_BUDGET)) && Number(e.AI_DAILY_TOKEN_BUDGET) >= 0)) p.push('AI_DAILY_TOKEN_BUDGET must be a whole number of tokens (0 disables AI)');
  if (e.AI_USER_DAILY_ASSESSMENTS && !(Number.isInteger(Number(e.AI_USER_DAILY_ASSESSMENTS)) && Number(e.AI_USER_DAILY_ASSESSMENTS) >= 0)) p.push('AI_USER_DAILY_ASSESSMENTS must be a whole number (0 = customers trigger no AI assessments)');
  if (e.TRUST_PROXY_HOPS !== undefined && e.TRUST_PROXY_HOPS !== '' && !(Number.isInteger(Number(e.TRUST_PROXY_HOPS)) && Number(e.TRUST_PROXY_HOPS) >= 0 && Number(e.TRUST_PROXY_HOPS) <= 5)) p.push('TRUST_PROXY_HOPS must be a whole number from 0 to 5');
  return p;
}

const PLAN_CODE_RE = /^PLN_[A-Za-z0-9]{4,40}$/;
/**
 * Membership subscriptions in production. Nothing is required while MEMBERSHIP_BILLING is unset/"waitlist" (the default), so
 * deploying this code changes nothing until billing is switched on deliberately. When it is on: both plan codes must be set,
 * payments must be real Paystack, and the key must be LIVE (sk_live_ + ALLOW_LIVE_PAYMENTS=true). A test key is accepted only
 * with the explicit MEMBERSHIP_ALLOW_TEST_KEY=true (for a test-mode rehearsal on the real server) — never silently.
 */
export function membershipBillingProblems(e: NodeJS.ProcessEnv): string[] {
  const mode = e.MEMBERSHIP_BILLING;
  if (mode === undefined || mode === '' || mode === 'waitlist') return [];
  if (mode !== 'subscription') return ['MEMBERSHIP_BILLING must be "waitlist" or "subscription"'];
  const p: string[] = [];
  if ((e.PAYMENT_MODE ?? 'paystack') !== 'paystack') p.push('MEMBERSHIP_BILLING=subscription requires PAYMENT_MODE=paystack');
  for (const [k, label] of [['PAYSTACK_PLAN_ARC', 'Arc'], ['PAYSTACK_PLAN_CREST', 'Crest']] as const) {
    const v = (e[k] ?? '').trim();
    if (!v) p.push(`${k} is required when MEMBERSHIP_BILLING=subscription (the Paystack plan code for ${label}, PLN_…)`);
    else if (!PLAN_CODE_RE.test(v)) p.push(`${k} is not a Paystack plan code (expected PLN_…)`);
  }
  if ((e.PAYSTACK_PLAN_ARC ?? '').trim() && (e.PAYSTACK_PLAN_ARC ?? '').trim() === (e.PAYSTACK_PLAN_CREST ?? '').trim()) p.push('PAYSTACK_PLAN_ARC and PAYSTACK_PLAN_CREST must be different plans');
  const key = e.PAYSTACK_SECRET_KEY ?? '';
  const testAllowed = e.MEMBERSHIP_ALLOW_TEST_KEY === 'true';
  if (key.startsWith('sk_test_') && !testAllowed) p.push('MEMBERSHIP_BILLING=subscription with a TEST Paystack key: memberships would not take real payments. Use the live key (sk_live_ with ALLOW_LIVE_PAYMENTS=true), or set MEMBERSHIP_ALLOW_TEST_KEY=true only for a deliberate test-mode rehearsal');
  if (key.startsWith('sk_live_') && e.ALLOW_LIVE_PAYMENTS !== 'true') p.push('MEMBERSHIP_BILLING=subscription with a live key needs ALLOW_LIVE_PAYMENTS=true');
  if (e.MEMBERSHIP_ALLOW_TEST_KEY && e.MEMBERSHIP_ALLOW_TEST_KEY !== 'true' && e.MEMBERSHIP_ALLOW_TEST_KEY !== 'false') p.push('MEMBERSHIP_ALLOW_TEST_KEY must be true or false');
  return p;
}

export function assertProductionConfig(e: NodeJS.ProcessEnv = process.env) {
  const problems = productionConfigProblems(e);
  if (problems.length) throw new Error('Unsafe production config: ' + problems.join('; '));
}
