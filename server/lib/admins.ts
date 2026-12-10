import { z } from 'zod';
import { config } from '../config';
import type { Db } from './db';
import { audit } from './audit';

/**
 * Administrator provisioning — the ONLY way an admin account comes into existence.
 *
 *  • The authority is the operator-set ADMIN_EMAILS list (an environment variable on the server). Nothing a web visitor sends can
 *    create or promote an administrator: there is no registration endpoint for admins and no request-derived input here.
 *  • There are NO passwords and no default credentials. A provisioned admin has no way in except the normal emailed one-time code,
 *    which only the owner of that mailbox can receive. That sign-in is the "first login".
 *  • Each address listed gets an admin account at startup (so alerts reach them before they have ever signed in), with an audit entry.
 *  • Anyone who is an admin but is NOT on the list is demoted to client and ALL their sessions are revoked. (Previously a removed admin
 *    kept access until they happened to sign in again.)
 *  • Idempotent: running it again changes nothing.
 */
export type ProvisionReport = { created: string[]; promoted: string[]; demoted: string[]; invalid: string[] };

const emailSchema = z.string().trim().toLowerCase().email().max(200);

export async function provisionAdmins(db: Db, listed: string[] = config.adminEmails): Promise<ProvisionReport> {
  const rep: ProvisionReport = { created: [], promoted: [], demoted: [], invalid: [] };
  const emails = [...new Set(listed.map((e) => e.trim()).filter(Boolean).map((e) => { const r = emailSchema.safeParse(e); if (!r.success) { rep.invalid.push(e.slice(0, 60)); return ''; } return r.data; }).filter(Boolean))];
  await db.tx(async (q) => {
    for (const email of emails) {
      const u = await q.one<any>('select id, role from users where lower(email) = $1 for update', [email]);
      if (!u) {
        const n = await q.one<any>(`insert into users (email, role) values ($1, 'admin') returning id`, [email]);
        await q.query('insert into client_profiles (user_id) values ($1) on conflict do nothing', [n.id]);
        await audit(q, null, 'admin.provisioned', 'user', n.id, { email, source: 'ADMIN_EMAILS' });
        rep.created.push(email);
      } else if (u.role !== 'admin') {
        await q.query(`update users set role = 'admin' where id = $1`, [u.id]);
        await audit(q, null, 'admin.promoted', 'user', u.id, { email, source: 'ADMIN_EMAILS' });
        rep.promoted.push(email);
      }
    }
    // An EMPTY list never demotes anyone (it would lock the studio out); production refuses to start with an empty list anyway.
    if (emails.length) {
      const gone = await q.query<{ id: string; email: string }>(`update users set role = 'client' where role = 'admin' and lower(email) <> all($1::text[]) returning id, email`, [emails]);
      for (const g of gone) {
        await q.query('delete from sessions where user_id = $1', [g.id]);
        await audit(q, null, 'admin.demoted', 'user', g.id, { email: g.email.toLowerCase(), source: 'ADMIN_EMAILS', sessions_revoked: true });
        rep.demoted.push(g.email.toLowerCase());
      }
    }
  });
  return rep;
}
