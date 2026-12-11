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

/** Oldest PostgreSQL the schema supports: gen_random_uuid() is built in from 13 (older servers need the pgcrypto extension, which a hosting account usually cannot install). */
export const MIN_POSTGRES_VERSION_NUM = 130000;

export type DbServerInfo = { versionNum: number; version: string; schema: string | null; canCreate: boolean; user: string; tablesOwner?: string | null; ownsTables?: boolean };
/**
 * Checked before any schema change, so an unsuitable database stops startup with a clear instruction instead of failing halfway through the schema.
 * Returns a description of the problem (no credentials), or null.
 */
export function databaseServerProblem(i: DbServerInfo): string | null {
  if (!(i.versionNum >= MIN_POSTGRES_VERSION_NUM))
    return `PostgreSQL ${i.version} is too old: Creston needs PostgreSQL 13 or newer. Ask the host for a newer PostgreSQL server, or use another PostgreSQL provider.`;
  if (!i.schema) return `The database user "${i.user}" has no usable schema (search_path is empty or names a schema it cannot use).`;
  if (!i.canCreate)
    return `The database user "${i.user}" cannot create tables in schema "${i.schema}". Connect as the database's owner, or have the owner run: GRANT CREATE ON SCHEMA ${i.schema} TO "${i.user}";`;
  // Creston updates its tables, triggers and functions at every start, which only their owner may do.
  if (i.tablesOwner && i.ownsTables === false)
    return `Creston's tables in schema "${i.schema}" belong to the database user "${i.tablesOwner}", but the app connected as "${i.user}". Always connect with the same user that created them (set DATABASE_URL to "${i.tablesOwner}").`;
  return null;
}

/** Arbitrary constant identifying "Creston schema migration" for pg advisory locks. */
const MIGRATION_LOCK_ID = 727_274_001;

export async function openDb(opts: { memory?: boolean } = {}): Promise<Db> {
  let db: Db;
  if (config.databaseUrl) {
    const pg = (await import('pg')).default;
    pg.types.setTypeParser(20, (v: string) => Number(v)); // int8
    const pool = new pg.Pool({ connectionString: config.databaseUrl, max: config.databasePoolMax, connectionTimeoutMillis: 15_000 });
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
    let lock: any;
    try { lock = await pool.connect(); }
    catch (e: any) { await pool.end().catch(() => {}); throw new Error(`Could not connect to PostgreSQL: ${String(e?.message ?? e).slice(0, 200)}`); }
    try { // anything failing from here on closes the pool, so a caller (a script, a test) is never left with open connections
    try {
      const info = (await lock.query(`select current_setting('server_version_num')::int as "versionNum", current_setting('server_version') as version,
          current_schema() as schema, coalesce(has_schema_privilege(current_schema(), 'CREATE'), false) as "canCreate", current_user as "user",
          t.tableowner as "tablesOwner", coalesce(pg_has_role(current_user, t.tableowner, 'MEMBER'), true) as "ownsTables"
        from (select 1) one left join pg_tables t on t.schemaname = current_schema() and t.tablename = 'users'`)).rows[0] as DbServerInfo;
      const problem = databaseServerProblem(info);
      if (problem) throw new Error(problem);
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
    } catch (e) { await pool.end().catch(() => {}); throw e; }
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
