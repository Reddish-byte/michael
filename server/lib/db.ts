import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config';

export type Row = Record<string, any>;
export interface Q {
  query<T = Row>(sql: string, params?: unknown[]): Promise<T[]>;
  one<T = Row>(sql: string, params?: unknown[]): Promise<T | null>;
}
export interface Db extends Q {
  tx<T>(fn: (q: Q) => Promise<T>): Promise<T>;
  close(): Promise<void>;
  kind: 'pglite' | 'pg';
}

// Normalise driver differences: bigint/BigInt → number, so money (kobo) stays an integer number.
function norm(v: any): any {
  if (typeof v === 'bigint') return Number(v);
  if (Array.isArray(v)) return v.map(norm);
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    const o: Row = {};
    for (const k of Object.keys(v)) o[k] = norm(v[k]);
    return o;
  }
  return v;
}
const wrap = (run: (sql: string, params?: unknown[]) => Promise<any[]>): Q => ({
  async query(sql, params) { return norm(await run(sql, params)); },
  async one(sql, params) { const r = norm(await run(sql, params)); return r[0] ?? null; },
});

const schemaSql = () => fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'schema.sql'), 'utf8');

export async function openDb(opts: { memory?: boolean } = {}): Promise<Db> {
  let db: Db;
  if (config.databaseUrl) {
    const pg = (await import('pg')).default;
    pg.types.setTypeParser(20, (v: string) => Number(v)); // int8
    const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });
    const base = wrap(async (sql, params) => (await pool.query(sql, params as any[])).rows);
    db = {
      kind: 'pg', ...base,
      async tx(fn) {
        const c = await pool.connect();
        try {
          await c.query('begin');
          const r = await fn(wrap(async (s, p) => (await c.query(s, p as any[])).rows));
          await c.query('commit'); return r;
        } catch (e) { await c.query('rollback'); throw e; } finally { c.release(); }
      },
      close: () => pool.end(),
    };
    await pool.query(schemaSql());
  } else {
    const { PGlite } = await import('@electric-sql/pglite');
    if (!opts.memory) fs.mkdirSync(config.pgliteDir, { recursive: true });
    const lite = opts.memory ? new PGlite() : new PGlite(config.pgliteDir);
    await lite.waitReady;
    const base = wrap(async (sql, params) => (await lite.query(sql, params as any[])).rows as any[]);
    db = {
      kind: 'pglite', ...base,
      tx: (fn) => lite.transaction((t) => fn(wrap(async (s, p) => (await t.query(s, p as any[])).rows as any[]))),
      close: () => lite.close(),
    };
    await lite.exec(schemaSql());
  }
  return db;
}
