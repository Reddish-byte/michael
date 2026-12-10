import { describe, expect, it } from 'vitest';

// PostgreSQL-only lifecycle tests (the embedded PGlite has no connection pool or advisory locks).
// They run when DATABASE_URL points at a disposable test database, e.g.:
//   DATABASE_URL=postgres://postgres@127.0.0.1:5544/creston_test npx vitest run --no-file-parallelism
process.env.NODE_ENV = 'test';
const URL_ = process.env.DATABASE_URL;

describe.skipIf(!URL_)('PostgreSQL connection lifecycle', () => {
  const pg = async () => { const m = (await import('pg')).default; const c = new m.Client({ connectionString: URL_ }); await c.connect(); return c; };

  it('simultaneous boots (overlapping deploys) migrate without racing and leave the lock released', async () => {
    const { openDb } = await import('../server/lib/db');
    const dbs = await Promise.all([openDb(), openDb(), openDb()]); // three instances starting at the same moment
    try {
      for (const d of dbs) expect((await d.one<any>('select count(*)::int as n from schema_migrations'))!.n).toBeGreaterThan(0);
      const c = await pg();
      try { expect((await c.query('select pg_try_advisory_lock(727274001) as ok')).rows[0].ok).toBe(true); await c.query('select pg_advisory_unlock(727274001)'); } finally { await c.end(); }
    } finally { await Promise.all(dbs.map((d) => d.close())); }
  });

  it('a second instance WAITS while another holds the migration lock, then proceeds', async () => {
    const { openDb } = await import('../server/lib/db');
    const holder = await pg(); await holder.query('select pg_advisory_lock(727274001)');
    const t0 = Date.now(); let done = false;
    const booting = openDb().then((d) => { done = true; return d; });
    await new Promise((r) => setTimeout(r, 1500));
    expect(done).toBe(false); // still waiting for the lock
    await holder.query('select pg_advisory_unlock(727274001)'); await holder.end();
    const db = await booting;
    try { expect(done).toBe(true); expect(Date.now() - t0).toBeGreaterThanOrEqual(1400); } finally { await db.close(); }
  });

  it('migration 003 upgrades an existing installation: data is preserved, the ledger and client notes appear, and re-running changes nothing', async () => {
    const { openDb } = await import('../server/lib/db'); let d = await openDb();
    try {
      const u = (await d.one<any>(`insert into users (email) values ('upgrade-' || gen_random_uuid() || '@test.dev') returning id`))!.id;
      const e = (await d.one<any>(`insert into enquiries (ref, user_id, category) values ('CRS-UP' || floor(random()*1e6)::int, $1, 'business_website') returning id`, [u]))!.id;
      const q = (await d.one<any>(`insert into quotations (enquiry_id, version, title, subtotal_kobo, total_kobo, deposit_pct, deposit_kobo, balance_kobo, notes) values ($1,1,'Upgrade test',100,100,70,70,30,'pre-existing internal note') returning id`, [e]))!.id;
      // put the database back into its pre-003 shape
      await d.query(`drop trigger if exists quotations_guard_client_notes on quotations`); await d.query(`alter table quotations drop column client_notes`); await d.query(`drop table ai_usage`);
      await d.query(`delete from schema_migrations where name = '003_ai_usage_and_quote_notes.sql'`); await d.close();
      d = await openDb(); // an ordinary start applies the migration
      expect((await d.one<any>(`select notes, client_notes from quotations where id = $1`, [q]))).toEqual({ notes: 'pre-existing internal note', client_notes: null }); // nothing lost, nothing invented
      await d.query(`insert into ai_usage (feature, status) values ('assessment','ok')`); expect((await d.one<any>(`select count(*)::int as n from ai_usage`))!.n).toBeGreaterThanOrEqual(1);
      expect((await d.query<any>(`select name from schema_migrations where name like '003%'`)).length).toBe(1);
      await d.close(); d = await openDb(); expect((await d.query<any>(`select name from schema_migrations where name like '003%'`)).length).toBe(1); // idempotent
    } finally { await d.close(); }
  });

  it('survives the database dropping its idle connections (no crash, next query reconnects)', async () => {
    const { openDb } = await import('../server/lib/db');
    const db = await openDb();
    const unhandled: unknown[] = []; const on = (e: unknown) => unhandled.push(e); process.on('uncaughtException', on); process.on('unhandledRejection', on);
    const quiet = console.error; const logged: string[] = []; console.error = (...a: unknown[]) => { logged.push(a.join(' ')); };
    try {
      await Promise.all([db.one('select 1'), db.one('select 1'), db.one('select 1')]); // open several pooled connections, leave them idle
      const killer = await pg();
      try { await killer.query(`select pg_terminate_backend(pid) from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid()`); } finally { await killer.end(); }
      await new Promise((r) => setTimeout(r, 500));
      expect(unhandled).toEqual([]); // an unhandled pool 'error' event would have been reported here
      expect((await db.one<any>('select 1 as ok'))!.ok).toBe(1); // and the pool recovered
      expect(logged.some((l) => l.includes('[db] idle client error'))).toBe(true); // the drop was logged, with no connection string
      expect(logged.join(' ')).not.toMatch(/postgres(ql)?:\/\//);
    } finally { console.error = quiet; process.off('uncaughtException', on); process.off('unhandledRejection', on); await db.close(); }
  });
});
