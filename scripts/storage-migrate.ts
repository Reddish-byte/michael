// Copy existing locally-stored client files into object storage (Cloudflare R2).
//   npm run storage:migrate            → DRY RUN: verifies every local file, copies nothing
//   npm run storage:migrate -- --apply → copy + verify + switch each file to R2 (local files are NEVER deleted)
// Run it on the machine that still holds the files. Needs STORAGE_DRIVER=r2 and the R2_* settings in the environment.
import { config } from '../server/config';
import { openDb } from '../server/lib/db';
import { localStore, storeFor } from '../server/lib/storage';
import { migrateLocalToObjectStore } from '../server/lib/storageMigrate';

const apply = process.argv.includes('--apply');
if (config.storageDriver !== 'r2') { console.error('Set STORAGE_DRIVER=r2 and the R2_* settings first (see .env.example).'); process.exit(1); }
const db = await openDb();
try {
  console.log(apply ? 'APPLYING: copying local files to R2 (local files are kept)…' : 'DRY RUN: nothing will be written. Add --apply to copy.');
  const r = await migrateLocalToObjectStore(db, localStore(), storeFor('r2'), { apply, log: console.log });
  console.log(`\n${r.mode}: ${r.candidates} local file(s) found, ${r.copied} copied, ${r.problems.length} problem(s).`);
  if (r.problems.length) { console.log('Problems were left untouched (still served from local disk). Review them above.'); process.exitCode = 2; }
} finally { await db.close(); }
