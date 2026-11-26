import path from 'node:path';

const env = process.env;
const num = (v: string | undefined, d: number) => (v && !Number.isNaN(Number(v)) ? Number(v) : d);

export const config = {
  port: num(env.PORT, 8787),
  nodeEnv: env.NODE_ENV ?? 'development',
  get isProd() { return (process.env.NODE_ENV ?? 'development') === 'production'; },
  appUrl: (env.APP_URL ?? 'http://localhost:5173').replace(/\/$/, ''),
  sessionSecret: env.SESSION_SECRET ?? 'dev-only-insecure-secret',
  adminEmails: (env.ADMIN_EMAILS ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
  databaseUrl: env.DATABASE_URL ?? '',
  pgliteDir: env.PGLITE_DIR ?? path.resolve('data/pgdata'),
  resendKey: env.RESEND_API_KEY ?? '',
  mailFrom: env.MAIL_FROM ?? 'Creston Studio <onboarding@resend.dev>',
  googleClientId: env.GOOGLE_CLIENT_ID ?? '',
  anthropicKey: env.ANTHROPIC_API_KEY ?? '',
  aiModel: env.AI_MODEL ?? 'claude-sonnet-5-5',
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
  get paystackBaseUrl() { const o = process.env.PAYSTACK_BASE_URL; return o && (process.env.NODE_ENV ?? 'development') !== 'production' ? o.replace(/\/$/, '') : 'https://api.paystack.co'; },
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

export function assertProductionConfig() {
  if (!config.isProd) return;
  const problems: string[] = [];
  if (config.sessionSecret === 'dev-only-insecure-secret' || config.sessionSecret.length < 32) problems.push('SESSION_SECRET must be set (32+ chars)');
  if (config.paymentMode === 'mock') problems.push('PAYMENT_MODE=mock is forbidden in production');
  if (config.paymentMode === 'paystack' && !config.paystackSecret) problems.push('PAYSTACK_SECRET_KEY is required');
  if (config.paymentMode === 'paystack' && !config.paystackWebhookSecret) problems.push('PAYSTACK_WEBHOOK_SECRET is required');
  if (!config.resendKey) problems.push('RESEND_API_KEY is required to deliver sign-in codes');
  if (!config.adminEmails.length) problems.push('ADMIN_EMAILS must be set');
  if (problems.length) throw new Error('Unsafe production config: ' + problems.join('; '));
}
