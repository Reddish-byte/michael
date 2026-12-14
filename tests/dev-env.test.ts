// The development environment loader (scripts/dev-env.mjs), run exactly as `npm run dev:server` runs it: preloaded with --import
// in a project folder. Values are only ever reported as set/empty/missing here, as the loader itself never prints them.
import { describe, it, expect, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const LOADER = pathToFileURL(path.resolve(__dirname, '../scripts/dev-env.mjs')).href;
const dirs: string[] = [];
afterAll(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

const SECRET = 're_' + 'x'.repeat(30); // an invented value; the test asserts it never appears in the output
const KEYS = ['NODE_ENV', 'DEV_REVEAL', 'RESEND_API_KEY', 'MAIL_FROM', 'ADMIN_EMAILS'];

function run(files: Record<string, string | Buffer>, extraEnv: Record<string, string> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'creston-devenv-')); dirs.push(dir);
  for (const [n, c] of Object.entries(files)) fs.writeFileSync(path.join(dir, n), c);
  const env: Record<string, string> = { PATH: process.env.PATH ?? '', ...extraEnv };
  const probe = `const o={};for(const k of ${JSON.stringify(KEYS)}){const v=process.env[k];o[k]=v===undefined?'missing':v===''?'empty':(k==='RESEND_API_KEY'?(v===${JSON.stringify(SECRET)}?'set':'other'):v)}console.log('RESULT'+JSON.stringify(o))`;
  const r = spawnSync(process.execPath, ['--import', LOADER, '-e', probe], { cwd: dir, env, encoding: 'utf8' });
  const line = (r.stdout ?? '').split('\n').find((l) => l.startsWith('RESULT'));
  return { status: r.status, vars: line ? JSON.parse(line.slice(6)) : null, out: (r.stdout ?? '') + (r.stderr ?? '') };
}
const DEV = `# comments are fine\nNODE_ENV=development\nDEV_REVEAL=true\nRESEND_API_KEY=${SECRET}\nMAIL_FROM="Creston <hello@creston.test>"\n`;

describe('npm run dev environment loading (scripts/dev-env.mjs)', () => {
  it('loads .env.development on its own', () => {
    const r = run({ '.env.development': DEV });
    expect(r.status).toBe(0);
    expect(r.vars).toMatchObject({ NODE_ENV: 'development', DEV_REVEAL: 'true', RESEND_API_KEY: 'set', MAIL_FROM: 'Creston <hello@creston.test>' });
    expect(r.out).toContain('[dev-env] loaded .env.development');
  });

  it('REGRESSION: an empty RESEND_API_KEY= / MAIL_FROM= in .env (as copied from .env.example) no longer erases the values from .env.development', () => {
    const r = run({ '.env.development': DEV, '.env': 'ADMIN_EMAILS=me@creston.test\nRESEND_API_KEY=\nMAIL_FROM=\n' });
    expect(r.status).toBe(0);
    expect(r.vars).toMatchObject({ RESEND_API_KEY: 'set', MAIL_FROM: 'Creston <hello@creston.test>', ADMIN_EMAILS: 'me@creston.test' });
    expect(r.out).toContain('[dev-env] RESEND_API_KEY is empty in .env, so the value from .env.development is used');
    expect(r.out).not.toContain(SECRET);
  });

  it('REGRESSION: a file saved as UTF-8 with BOM no longer hides its first variable', () => {
    const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(`RESEND_API_KEY=${SECRET}\r\nNODE_ENV=development\r\nDEV_REVEAL=true\r\n`)]);
    const r = run({ '.env.development': bom });
    expect(r.vars).toMatchObject({ RESEND_API_KEY: 'set', NODE_ENV: 'development' });
    expect(r.out).toContain('byte-order mark');
    expect(r.out).not.toContain(SECRET);
  });

  it('a non-empty value in .env still overrides .env.development, and the real environment overrides both', () => {
    const r = run({ '.env.development': DEV, '.env': 'MAIL_FROM="Mine <me@creston.test>"\nDEV_REVEAL=false\n' }, { NODE_ENV: 'test' });
    expect(r.vars).toMatchObject({ MAIL_FROM: 'Mine <me@creston.test>', DEV_REVEAL: 'false', NODE_ENV: 'test' });
  });

  it('an empty value is kept when nothing earlier set the variable', () => {
    const r = run({ '.env.development': 'NODE_ENV=development\n', '.env': 'RESEND_API_KEY=\n' });
    expect(r.vars).toMatchObject({ RESEND_API_KEY: 'empty', NODE_ENV: 'development' });
  });

  it('stops with a clear message when .env.development is missing (rather than starting in production mode)', () => {
    const r = run({ '.env': 'ADMIN_EMAILS=me@creston.test\n' });
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/\.env\.development is missing.*\n\s+NODE_ENV=development\n\s+DEV_REVEAL=true/);
  });
});
