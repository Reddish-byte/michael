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
  paystackSecret: env.PAYSTACK_SECRET_KEY ?? '',
  paymentMode: (env.PAYMENT_MODE ?? 'paystack') as 'paystack' | 'mock',
  uploadDir: path.resolve(env.UPLOAD_DIR ?? 'data/uploads'),
  maxUploadBytes: num(env.MAX_UPLOAD_MB, 25) * 1024 * 1024,
  clamavHost: env.CLAMAV_HOST ?? '',
};

export function assertProductionConfig() {
  if (!config.isProd) return;
  const problems: string[] = [];
  if (config.sessionSecret === 'dev-only-insecure-secret' || config.sessionSecret.length < 32) problems.push('SESSION_SECRET must be set (32+ chars)');
  if (config.paymentMode === 'mock') problems.push('PAYMENT_MODE=mock is forbidden in production');
  if (!config.resendKey) problems.push('RESEND_API_KEY is required to deliver sign-in codes');
  if (!config.adminEmails.length) problems.push('ADMIN_EMAILS must be set');
  if (problems.length) throw new Error('Unsafe production config: ' + problems.join('; '));
}
