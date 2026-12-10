import type { Request, Response, NextFunction } from 'express';
import { z, ZodError } from 'zod';
import type { Db } from './db';

export class HttpError extends Error { constructor(public status: number, message: string) { super(message); } }
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const uuidParam = (v: unknown): string => { if (typeof v !== 'string' || !UUID.test(v)) throw new HttpError(404, 'Not found'); return v; };
export const parse = <T extends z.ZodType>(schema: T, data: unknown): z.infer<T> => schema.parse(data);

export function errorHandler(err: any, _req: Request, res: Response, _next: NextFunction) {
  if (err instanceof ZodError) return res.status(400).json({ error: 'Invalid input', issues: err.issues.slice(0, 5).map((i) => `${i.path.join('.')}: ${i.message}`) });
  if (err?.name === 'MulterError') return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'File too large' : ['LIMIT_PART_COUNT', 'LIMIT_FIELD_COUNT', 'LIMIT_FIELD_VALUE', 'LIMIT_FIELD_KEY'].includes(err.code) ? 'Malformed upload request' : 'Upload error' });
  if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'Payload too large' });
  const status = err?.status && err.status >= 400 && err.status < 600 ? err.status : 500;
  if (status === 500) console.error('[error]', err);
  // Internal error codes (database, network, filesystem) are never sent to clients on a 500; they stay in the server log above.
  res.status(status).json(status === 500 ? { error: 'Internal error' } : { error: err.message, code: err.code && typeof err.code === 'string' ? err.code : undefined });
}

/** Load an enquiry the caller may access (owner or admin). Others get a 404 — existence is never revealed. */
export async function ownedEnquiry(db: Db, id: unknown, user: { id: string; role: string }) {
  const e = await db.one<any>('select * from enquiries where id = $1', [uuidParam(id)]);
  if (!e || (user.role !== 'admin' && e.user_id !== user.id)) throw new HttpError(404, 'Not found');
  return e;
}
export async function ownedProject(db: Db, id: unknown, user: { id: string; role: string }) {
  const p = await db.one<any>('select * from projects where id = $1', [uuidParam(id)]);
  if (!p || (user.role !== 'admin' && p.user_id !== user.id)) throw new HttpError(404, 'Not found');
  return p;
}
