import { config } from '../config';
import type { Q } from './db';

/** Every email is recorded in `outbox`. It is delivered via Resend when configured; otherwise it stays in the outbox (dev). */
export async function sendMail(db: Q, to: string, subject: string, body: string): Promise<{ delivered: boolean }> {
  let delivered = false, note: string | null = null;
  if (config.resendKey) {
    try {
      const r = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${config.resendKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: config.mailFrom, to: [to], subject, text: body }),
      });
      delivered = r.ok; if (!r.ok) note = `Resend ${r.status}`;
    } catch (e: any) { note = String(e?.message ?? e).slice(0, 200); }
  } else note = 'RESEND_API_KEY not set — stored in outbox only';
  await db.query('insert into outbox (to_email, subject, body, delivered, provider_note) values ($1,$2,$3,$4,$5)', [to, subject, body, delivered, note]);
  return { delivered };
}
