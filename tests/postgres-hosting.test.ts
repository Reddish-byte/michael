import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';

// Real-PostgreSQL tests of a cPanel-style database: the account's PostgreSQL runs on the same server, the database is owned by one role,
// and cPanel "database users" may be separate roles that were only granted CONNECT, CREATE and TEMPORARY on the database.
// They need a DISPOSABLE server and a superuser URL (they create and drop roles and databases), e.g.:
//   PG_ADMIN_URL=postgres://postgres@localhost:54313/postgres npx vitest run tests/postgres-hosting.test.ts
// Verified against PostgreSQL 10, 13 and 16 (see docs/TRUEHOST_DEPLOYMENT.md).
process.env.NODE_ENV = 'test';
const ADMIN = process.env.PG_ADMIN_URL;

describe.skipIf(!ADMIN)('PostgreSQL on the same server (cPanel-style database and users)', () => {
  const tag = 'ct' + crypto.randomBytes(3).toString('hex');
  const owner = `${tag}_owner`, app = `${tag}_app`, dbName = `${tag}_creston`, pw = crypto.randomBytes(12).toString('hex');
  let versionNum = 0;
  const admin = async () => { const m = (await import('pg')).default; const c = new m.Client({ connectionString: ADMIN }); await c.connect(); return c; };
  const urlFor = (user: string) => { const u = new URL(ADMIN!); u.username = user; u.password = pw; u.pathname = '/' + dbName; return u.toString(); };
  const open = async (user: string) => { process.env.DATABASE_URL = urlFor(user); const { openDb } = await import('../server/lib/db'); return openDb(); };

  beforeAll(async () => {
    const c = await admin();
    try {
      versionNum = Number((await c.query(`select current_setting('server_version_num') as n`)).rows[0].n);
      await c.query(`create role ${owner} login password '${pw}'`);
      await c.query(`create role ${app} login password '${pw}'`);
      await c.query(`create database ${dbName} owner ${owner}`);
      await c.query(`grant connect, create, temporary on database ${dbName} to ${app}`); // what cPanel grants a database user
    } finally { await c.end(); }
  });
  afterAll(async () => {
    delete process.env.DATABASE_URL;
    const c = await admin();
    try {
      await c.query(`select pg_terminate_backend(pid) from pg_stat_activity where datname = $1 and pid <> pg_backend_pid()`, [dbName]);
      await c.query(`drop database if exists ${dbName}`); await c.query(`drop role if exists ${app}`); await c.query(`drop role if exists ${owner}`);
    } finally { await c.end(); }
  });

  it('PostgreSQL older than 13 is refused BEFORE any schema change, with a clear message', async () => {
    if (versionNum >= 130000) return; // only meaningful on an old server
    await expect(open(owner)).rejects.toThrow(/too old: Creston needs PostgreSQL 13 or newer/);
    const c = await admin();
    try { // nothing was created: the half-applied schema that used to result is gone
      const m = (await import('pg')).default; const d = new m.Client({ connectionString: urlFor(owner) }); await d.connect();
      try { expect((await d.query(`select count(*)::int as n from information_schema.tables where table_schema = 'public'`)).rows[0].n).toBe(0); } finally { await d.end(); }
    } finally { await c.end(); }
  }, 60_000);

  it('a database user that may not create tables is refused before any schema change (PostgreSQL 15+ no longer lets every user create in "public")', async () => {
    if (versionNum < 130000) return;
    if (versionNum >= 150000) {
      await expect(open(app)).rejects.toThrow(new RegExp(`cannot create tables in schema "public".*GRANT CREATE ON SCHEMA public TO "${app}"`));
    } else {
      const db = await open(app); await db.close(); // PostgreSQL 13/14: "public" is still writable by every user, so this works
      const c = await admin(); try { await c.query(`drop database ${dbName}`); await c.query(`create database ${dbName} owner ${owner}`); await c.query(`grant connect, create, temporary on database ${dbName} to ${app}`); } finally { await c.end(); }
    }
  }, 60_000);

  it('as the database owner over localhost: schema and migrations 001–004 apply; a restart is idempotent; the app works', async () => {
    if (versionNum < 130000) return;
    let db = await open(owner);
    try {
      expect(db.kind).toBe('pg');
      const names = (await db.query<{ name: string }>('select name from schema_migrations order by name')).map((r) => r.name);
      expect(names).toEqual(['001_paystack_hardening.sql', '002_mail_queue_and_storage.sql', '003_ai_usage_and_quote_notes.sql', '004_ai_provider_gemini.sql']);
      const u = (await db.one<any>(`insert into users (email) values ('owner-check@test.dev') returning id`))!.id;
      expect(typeof u).toBe('string');
      const tables = (await db.one<any>(`select count(*)::int as n from information_schema.tables where table_schema = 'public'`))!.n;
      await db.close();
      db = await open(owner); // second start: nothing re-applied, data kept
      expect((await db.one<any>('select count(*)::int as n from schema_migrations'))!.n).toBe(4);
      expect((await db.one<any>(`select count(*)::int as n from information_schema.tables where table_schema = 'public'`))!.n).toBe(tables);
      expect((await db.one<any>(`select count(*)::int as n from users where email = 'owner-check@test.dev'`))!.n).toBe(1);
      // the audit log stays append-only on this server too (trigger installed by the schema)
      await db.query(`insert into audit_logs (action, entity) values ('test.check', 'test')`);
      await expect(db.query(`update audit_logs set action = 'tampered'`)).rejects.toThrow();
    } finally { await db.close(); }
  }, 60_000);

  it('a different database user than the one that created the tables is refused with the user to connect as', async () => {
    if (versionNum < 150000) return;
    const m = (await import('pg')).default; const d = new m.Client({ connectionString: urlFor(owner) }); await d.connect();
    try { await d.query(`grant create on schema public to ${app}`); } finally { await d.end(); }
    // Creating tables is now allowed, but Creston's tables already belong to the owner: the app user is refused with the user to connect as.
    await expect(open(app)).rejects.toThrow(new RegExp(`belong to the database user "${owner}", but the app connected as "${app}"`));
  }, 60_000);
});
