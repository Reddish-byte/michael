import { config } from '../config';
import type { Q } from './db';
import { enqueueMail } from './mail';
import type { AuthUser } from './security';

export async function audit(q: Q, actor: AuthUser | null | undefined, action: string, entity: string, entityId: string | null, meta: Record<string, unknown> = {}) {
  await q.query('insert into audit_logs (actor_id, actor_role, action, entity, entity_id, meta) values ($1,$2,$3,$4,$5,$6::jsonb)',
    [actor?.id ?? null, actor?.role ?? 'system', action, entity, entityId, JSON.stringify(meta)]);
}

/** Event kinds an administrator is also EMAILED about (in-app alerts are always created). 'system' stays in-app only so a mail failure can never alert-loop. */
const ADMIN_EMAIL_KINDS = new Set(['enquiry', 'clarification', 'quotation', 'payment', 'revision', 'ops', 'message']);
const hourBucket = () => new Date().toISOString().slice(0, 13);
const portal = (link?: string) => (link ? `\n\nOpen it here: ${config.appUrl}${link}` : `\n\nOpen your portal: ${config.appUrl}`);

/**
 * In-app notification for one user, optionally also emailed. The email goes through the durable outbox (no network call here),
 * so this is safe inside a database transaction. `dedupeKey` makes it idempotent.
 */
export async function notify(q: Q, userId: string, kind: string, title: string, body?: string, link?: string, opts: { email?: boolean; dedupeKey?: string } = {}) {
  await q.query('insert into notifications (user_id, kind, title, body, link) values ($1,$2,$3,$4,$5)', [userId, kind, title, body ?? null, link ?? null]);
  if (!opts.email) return;
  const u = await q.one<{ email: string }>('select email from users where id = $1', [userId]);
  if (u) await enqueueMail(q, { to: u.email, subject: title, body: `${title}${body ? `\n\n${body}` : ''}${portal(link)}\n\n— Creston`, kind: 'client', dedupeKey: opts.dedupeKey });
}

/**
 * Alert every administrator. In-app alerts go to admin accounts; EMAIL goes to the union of admin accounts and the configured
 * ADMIN_EMAILS list, so an administrator who has never signed in still hears about new enquiries and payments.
 */
export async function notifyAdmins(q: Q, kind: string, title: string, body?: string, link?: string) {
  const admins = await q.query<{ id: string; email: string }>(`select id, email from users where role = 'admin'`);
  for (const a of admins) await notify(q, a.id, kind, title, body, link);
  if (!ADMIN_EMAIL_KINDS.has(kind)) return;
  const emails = [...new Set([...admins.map((a) => a.email.toLowerCase()), ...config.adminEmails])];
  for (const to of emails)
    await enqueueMail(q, { to, subject: `[Creston] ${title}`, body: `${title}${body ? `\n\n${body}` : ''}${link ? `\n\nOpen it: ${config.appUrl}${link}` : ''}`, kind: 'admin',
      // chat-style events are coalesced to one email per project per hour; everything else is one email per event
      dedupeKey: kind === 'message' ? `adm-msg:${to}:${link ?? ''}:${hourBucket()}` : undefined });
}

export const makeRef = (prefix: string) => `${prefix}-${new Date().getFullYear().toString().slice(2)}${String(new Date().getMonth() + 1).padStart(2, '0')}-${Math.random().toString(36).slice(2, 6).toUpperCase()}${Math.floor(Math.random() * 90 + 10)}`;
