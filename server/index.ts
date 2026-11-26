import { assertPaymentConfig, assertProductionConfig, config } from './config';
import { openDb } from './lib/db';
import { seed } from './seed';
import { createApp } from './app';
import { startWebhookWorker } from './lib/webhooks';

assertProductionConfig();
assertPaymentConfig();
const db = await openDb();
await seed(db);
const app = createApp(db);
startWebhookWorker(db);
const server = app.listen(config.port, () => {
  console.log(`Creston API on :${config.port} (db: ${db.kind}, payments: ${config.paymentMode}, ai: ${config.anthropicKey ? 'on' : 'rules-only'}, mail: ${config.resendKey ? 'resend' : 'outbox-only'})`);
});
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => server.close(async () => { await db.close(); process.exit(0); }));
