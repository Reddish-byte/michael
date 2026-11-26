import type { Q } from './db';
import type { AuthUser } from './security';

export async function audit(q: Q, actor: AuthUser | null | undefined, action: string, entity: string, entityId: string | null, meta: Record<string, unknown> = {}) {
  await q.query('insert into audit_logs (actor_id, actor_role, action, entity, entity_id, meta) values ($1,$2,$3,$4,$5,$6::jsonb)',
    [actor?.id ?? null, actor?.role ?? 'system', action, entity, entityId, JSON.stringify(meta)]);
}

export async function notify(q: Q, userId: string, kind: string, title: string, body?: string, link?: string) {
  await q.query('insert into notifications (user_id, kind, title, body, link) values ($1,$2,$3,$4,$5)', [userId, kind, title, body ?? null, link ?? null]);
}

export async function notifyAdmins(q: Q, kind: string, title: string, body?: string, link?: string) {
  const admins = await q.query<{ id: string }>(`select id from users where role = 'admin'`);
  for (const a of admins) await notify(q, a.id, kind, title, body, link);
}

export const makeRef = (prefix: string) => `${prefix}-${new Date().getFullYear().toString().slice(2)}${String(new Date().getMonth() + 1).padStart(2, '0')}-${Math.random().toString(36).slice(2, 6).toUpperCase()}${Math.floor(Math.random() * 90 + 10)}`;
