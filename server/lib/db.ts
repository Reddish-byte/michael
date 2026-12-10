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

const migrationFiles = () => {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'migrations');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort().map((f) => ({ name: f, sql: fs.readFileSync(path.join(dir, f), 'utf8') })) : [];
};

const schemaSql = () => fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'schema.sql'), 'utf8');

/** Arbitrary constant identifying "Creston schema migration" for pg advisory locks. */
const MIGRATION_LOCK_ID = 727_274_001;

export async function openDb(opts: { memory?: boolean } = {}): Promise<Db> {
  let db: Db;
  if (config.databaseUrl) {
    const pg = (await import('pg')).default;
    pg.types.setTypeParser(20, (v: string) => Number(v)); // int8
    const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10, connectionTimeoutMillis: 15_000 });
    // Managed Postgres closes idle connections (maintenance, scale-to-zero). Without a listener, that 'error' event on an idle client
    // is unhandled and crashes the whole process. Log it; the pool discards the dead client and opens a new one on demand.
    pool.on('error', (e: Error) => console.error('[db] idle client error (connection will be replaced):', e.message));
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
    // Schema + migrations run under a session-level advisory lock so two instances booting at once (a zero-downtime deploy overlaps
    // the old and new server) cannot race on DDL. The lock is held on ONE connection for the whole run and released afterwards
    // (or automatically if that connection dies). Waits up to 60 s, then fails startup instead of hanging.
    const lock = await pool.connect();
    try {
      for (let waited = 0; !(await lock.query('select pg_try_advisory_lock($1) as ok', [MIGRATION_LOCK_ID])).rows[0].ok; waited += 1000) {
        if (waited >= 60_000) throw new Error('Timed out waiting for another instance to finish database migrations.');
        await new Promise((r) => setTimeout(r, 1000));
      }
      await lock.query(schemaSql());
      await lock.query('create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())');
      for (const m of migrationFiles()) {
        if ((await lock.query('select 1 from schema_migrations where name = $1', [m.name])).rowCount) continue;
        try { await lock.query('begin'); await lock.query(m.sql); await lock.query('insert into schema_migrations (name) values ($1)', [m.name]); await lock.query('commit'); }
        catch (e) { await lock.query('rollback'); throw e; }
      }
    } finally {
      await lock.query('select pg_advisory_unlock($1)', [MIGRATION_LOCK_ID]).catch(() => {});
      lock.release();
    }
  } else {
    // The embedded development database lives on local, ephemeral disk. It must never serve a deployed server.
    if (config.isProd) throw new Error('Refusing to start the embedded development database outside development/test: set DATABASE_URL.');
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
    await lite.exec('create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())');
    for (const m of migrationFiles()) {
      const done = await lite.query('select 1 from schema_migrations where name = $1', [m.name]);
      if (done.rows.length) continue;
      await lite.transaction(async (t) => { await t.exec(m.sql); await t.query('insert into schema_migrations (name) values ($1)', [m.name]); });
    }
  }
  return db;
}
