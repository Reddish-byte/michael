// Development-only environment loader, preloaded by `npm run dev:server` (package.json). `npm start`, app.cjs and any deployed
// server never use it. It replaces `node --env-file=.env.development --env-file-if-exists=.env`, which had two silent traps:
//   1. an EMPTY line in .env (e.g. `RESEND_API_KEY=` copied from .env.example) overwrote the value set in .env.development;
//   2. a file saved as "UTF-8 with BOM" (common on Windows) hid its FIRST variable (the name became "﻿NAME").
// Rules: .env.development, then .env (optional), parsed with Node's own parser. Variables already set in the real environment
// always win. A later NON-EMPTY value wins; a later EMPTY value never erases an earlier non-empty one (use `false` to switch a
// flag off). Messages name variables and files only: values are never printed.
import fs from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';

const cwd = process.cwd();
const FILES = [{ name: '.env.development', required: true }, { name: '.env', required: false }];
const fromRealEnv = new Set(Object.keys(process.env));
const merged = new Map(); const origin = new Map(); const notes = []; const loaded = [];

for (const f of FILES) {
  const file = path.join(cwd, f.name);
  if (!fs.existsSync(file)) {
    if (f.required) {
      console.error(`[dev-env] ${f.name} is missing in ${cwd}. Create it with these two lines, then run npm run dev again:\n  NODE_ENV=development\n  DEV_REVEAL=true`);
      process.exit(1);
    }
    continue;
  }
  let text = fs.readFileSync(file, 'utf8');
  if (text.charCodeAt(0) === 0xfeff) { text = text.slice(1); notes.push(`${f.name} was saved with a byte-order mark (UTF-8 with BOM); it was ignored. Saving the file as plain UTF-8 avoids this.`); }
  const vars = parseEnv(text); loaded.push(f.name);
  for (const [key, value] of Object.entries(vars)) {
    if (fromRealEnv.has(key)) continue;
    if (value === '' && merged.get(key)) { notes.push(`${key} is empty in ${f.name}, so the value from ${origin.get(key)} is used. Delete the empty line from ${f.name} or fill it in.`); continue; }
    merged.set(key, value); origin.set(key, f.name);
  }
}
for (const [k, v] of merged) process.env[k] = v;

console.log(`[dev-env] loaded ${loaded.join(', ')}`);
for (const n of notes) console.warn(`[dev-env] ${n}`);
