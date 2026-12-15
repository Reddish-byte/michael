import { assertPaymentConfig, assertProductionConfig, config } from './config';
import { openDb } from './lib/db';
import { seed } from './seed';
import { createApp } from './app';
import { startWebhookWorker } from './lib/webhooks';
import { startMailWorker } from './lib/mail';
import { startMembershipJobWorker } from './lib/membershipJobs';
import { notifyAdmins } from './lib/audit';
import { provisionAdmins } from './lib/admins';
import { drainBackground, pendingBackground } from './lib/background';

// Validate the environment BEFORE touching the database, the disk or the network. A bad production config exits here.
try {
  assertProductionConfig();
  assertPaymentConfig();
} catch (e: any) {
  console.error(`\n[startup] REFUSING TO START: ${e?.message ?? e}\n`);
  process.exit(1);
}
// A database that cannot be reached or is unsuitable (too old, missing privileges) stops startup with one clear line — never a half-applied schema.
const db = await openDb().catch((e: any) => {
  console.error(`\n[startup] REFUSING TO START: database: ${String(e?.message ?? e).slice(0, 300)}\n`);
  process.exit(1);
});
await seed(db);
const admins = await provisionAdmins(db); // ADMIN_EMAILS → real admin accounts (audited); removed admins are demoted and signed out
if (admins.created.length || admins.promoted.length || admins.demoted.length || admins.invalid.length)
  console.log(`[startup] administrators: ${admins.created.length} created, ${admins.promoted.length} promoted, ${admins.demoted.length} demoted${admins.invalid.length ? `, ${admins.invalid.length} INVALID address(es) ignored` : ''}`);
const app = createApp(db);
const stopWebhooks = startWebhookWorker(db);
// A message that finally fails (bad key, unverified domain, invalid address) must not go unnoticed. In-app only: emailing about an email failure could loop.
const stopMail = startMailWorker(db, 15_000, async (row) => { await notifyAdmins(db, 'system', 'An email could not be delivered', `"${row.subject}" to ${row.to_email} failed (${row.note}). Retry it from Admin → Outbox once the cause is fixed.`, '/admin/outbox'); });
// Membership reconciliation (grace expiry, dispute suspension, renewal stops). Also callable from a cPanel cron: POST /api/ops/jobs/membership.
const stopMembershipJobs = startMembershipJobWorker(db);
const stopWorker = () => { stopWebhooks(); stopMail(); stopMembershipJobs(); };
if (config.isProd) {
  // Only warn about local disk when local disk is actually in use (production normally refuses it: STORAGE_DRIVER must be r2).
  if (config.storageDriver !== 'r2') console.warn(`[startup] WARNING: client uploads are stored on this server's local disk (${config.uploadDir}). They are LOST on redeploy unless that path is a persistent volume.`);
  if (!config.clamavHost) console.warn('[startup] WARNING: no CLAMAV_HOST configured — uploaded files are stored as "unscanned".');
}
const server = app.listen(config.port, () => {
  console.log(`Creston API on :${config.port} (mode: ${config.isProd ? 'production' : config.nodeEnv}, db: ${db.kind}, payments: ${config.paymentMode}, ai: ${config.aiEnabled && config.geminiKey ? 'on' : 'rules-only'}, mail: ${config.resendKey ? 'resend' : 'queue-only (no provider)'}, storage: ${config.storageDriver})`);
});
/**
 * Graceful shutdown. The platform sends SIGTERM and waits (Render: 30 s by default) before killing the process.
 * IMPORTANT: this only runs if the signal reaches THIS node process. Start it directly — `node --import tsx server/index.ts` —
 * not through `npm start`, `npx` or a shell wrapper, which swallow the signal (verified; see docs/PRODUCTION_SETUP.md).
 */
let shuttingDown = false;
const SHUTDOWN_LIMIT_MS = 10_000; // the whole shutdown, hard limit (the platform's own grace period is longer: Render 30 s)
const DB_CLOSE_RESERVE_MS = 1_000; // kept back from the background wait so closing the database still fits inside the limit
function shutdown(signal: string) {
  if (shuttingDown) return; shuttingDown = true;
  const started = Date.now();
  console.log(`[shutdown] ${signal} received — no new work will be accepted; finishing in-flight requests`);
  stopWorker(); // stop the mail and webhook timers; work in flight is safe to repeat (idempotent) or is reclaimed after a crash
  const force = setTimeout(() => { console.error('[shutdown] did not finish within 10 s — forcing exit'); process.exit(1); }, SHUTDOWN_LIMIT_MS);
  force.unref(); // a stuck connection must not block a deploy forever
  server.close(async () => {
    // Background assessments (started by requests that have finished) store their result before the database closes. Bounded by the limit above.
    if (pendingBackground()) {
      console.log(`[shutdown] waiting for ${pendingBackground()} background assessment(s) to finish`);
      const r = await drainBackground(SHUTDOWN_LIMIT_MS - DB_CLOSE_RESERVE_MS - (Date.now() - started));
      if (!r.finished) console.error(`[shutdown] ${r.stillRunning} background assessment(s) still running at the time limit — closing anyway (an administrator can re-run them)`);
    }
    try { await db.close(); } catch (e: any) { console.error('[shutdown] database pool did not close cleanly:', String(e?.message ?? e).slice(0, 120)); }
    console.log('[shutdown] complete');
    process.exit(0);
  });
  server.closeIdleConnections(); // idle keep-alive sockets must not hold server.close() open (Node >= 19 already does this inside close(); kept explicit for clarity and older runtimes)
}
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => shutdown(sig));
