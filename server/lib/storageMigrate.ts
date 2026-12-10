import crypto from 'node:crypto';
import type { Readable } from 'node:stream';
import type { Db } from './db';
import type { ObjectStore } from './storage';
import { audit } from './audit';

export type MigrateRow = { id: string; stored_name: string; size: number; sha256: string };
export type MigrateReport = {
  mode: 'dry-run' | 'apply';
  candidates: number; copied: number; alreadyThere: number;
  problems: { id: string; stored_name: string; reason: string }[];
};

const readAll = async (s: Readable) => { const chunks: Buffer[] = []; for await (const c of s) chunks.push(Buffer.from(c)); return Buffer.concat(chunks); };
const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');

/**
 * Copies files recorded as storage='local' into object storage, then flips the row to storage='r2'.
 *
 * Safety properties (each covered by a test):
 *  - COPY ONLY. The local file is never deleted or modified; delete it yourself after you have checked the result.
 *  - A file is only switched after it has been read back FROM THE BUCKET and its size and SHA-256 match the values recorded at upload.
 *  - A local file that is missing, the wrong size, or whose hash does not match is reported and left exactly as it was (still 'local').
 *  - Dry-run by default; nothing is written unless apply=true. Safe to re-run: finished rows are skipped.
 */
export async function migrateLocalToObjectStore(db: Db, local: ObjectStore, remote: ObjectStore, opts: { apply: boolean; log?: (m: string) => void }): Promise<MigrateReport> {
  const log = opts.log ?? (() => {});
  const rows = await db.query<MigrateRow>(`select id, stored_name, size, sha256 from uploaded_assets where storage = 'local' order by created_at`);
  const rep: MigrateReport = { mode: opts.apply ? 'apply' : 'dry-run', candidates: rows.length, copied: 0, alreadyThere: 0, problems: [] };
  for (const r of rows) {
    const problem = (reason: string) => { rep.problems.push({ id: r.id, stored_name: r.stored_name, reason }); log(`  ✗ ${r.id}: ${reason}`); };
    try {
      const src = await local.get(r.stored_name);
      if (!src) { problem('local file is missing'); continue; }
      const bytes = await readAll(src.body);
      if (bytes.length !== Number(r.size)) { problem(`local file size ${bytes.length} does not match recorded size ${r.size}`); continue; }
      if (sha(bytes) !== r.sha256) { problem('local file content does not match its recorded SHA-256'); continue; }
      if (!opts.apply) { log(`  • ${r.id}: verified locally, would copy ${bytes.length} bytes`); continue; }
      await remote.put(r.stored_name, bytes, { contentType: 'application/octet-stream' });
      const back = await remote.get(r.stored_name);
      if (!back) { problem('object not readable from the bucket after upload'); continue; }
      const check = await readAll(back.body);
      if (check.length !== bytes.length || sha(check) !== r.sha256) { problem('object read back from the bucket does not match'); continue; }
      await db.tx(async (q) => {
        await q.query(`update uploaded_assets set storage = 'r2' where id = $1 and storage = 'local'`, [r.id]);
        await audit(q, null, 'asset.storage_migrated', 'asset', r.id, { from: 'local', to: 'r2', bytes: bytes.length });
      });
      rep.copied++; log(`  ✓ ${r.id}: copied and verified (${bytes.length} bytes)`);
    } catch (e: any) { problem(`storage error: ${String(e?.message ?? e).slice(0, 120)}`); }
  }
  return rep;
}
