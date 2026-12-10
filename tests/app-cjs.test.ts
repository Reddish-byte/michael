import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Real-process tests of app.cjs, the startup file used by cPanel "Setup Node.js App" (Passenger) hosting such as Truehost.
// Passenger itself is not available here: these prove the file starts the real server, from any working directory, refuses an
// unsafe production configuration, and shuts down gracefully when the process receives a signal.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP = path.join(ROOT, 'app.cjs');
const freePort = () => new Promise<number>((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => res(p)); }); });
const get = (port: number, p: string) => fetch(`http://127.0.0.1:${port}${p}`, { signal: AbortSignal.timeout(1500) }).catch(() => null);

function launch(env: Record<string, string>, cwd: string) {
  const child = spawn(process.execPath, [APP], { cwd, stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env } as NodeJS.ProcessEnv });
  let log = ''; child.stdout.on('data', (d) => (log += d)); child.stderr.on('data', (d) => (log += d));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((res) => child.on('exit', (code, signal) => res({ code, signal })));
  return { child, log: () => log, exited };
}

describe('app.cjs (cPanel / Passenger startup file)', () => {
  it('is plain CommonJS with no byte-order mark, registers tsx and loads the real server', () => {
    const src = fs.readFileSync(APP);
    expect(src[0]).not.toBe(0xef);
    const t = src.toString('utf8');
    expect(t).toContain("import('tsx/esm/api')"); expect(t).toContain("import('./server/index.ts')"); expect(t).toContain('process.chdir(__dirname)');
  });

  it('starts the server from a DIFFERENT working directory and answers the health check', async () => {
    const port = await freePort(); const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'creston-appcjs-'));
    const s = launch({ NODE_ENV: 'development', PORT: String(port), PGLITE_DIR: path.join(dir, 'pg'), UPLOAD_DIR: path.join(dir, 'up') }, dir);
    try {
      for (let i = 0; i < 120 && !/Creston API on/.test(s.log()); i++) await new Promise((r) => setTimeout(r, 250));
      expect(s.log()).toMatch(/Creston API on/);
      const h = await get(port, '/api/health'); expect(h?.status).toBe(200); expect(await h!.json()).toMatchObject({ ok: true });
      if (fs.existsSync(path.join(ROOT, 'dist', 'index.html'))) { // the built site is found relative to app.cjs, not the launch directory
        const page = await get(port, '/'); expect(page?.status).toBe(200); expect(await page!.text()).toMatch(/<div id="root">/);
      }
      expect(fs.existsSync(path.join(dir, 'data'))).toBe(false); // nothing was created in the launch directory
    } finally { s.child.kill('SIGKILL'); await s.exited; fs.rmSync(dir, { recursive: true, force: true }); }
  }, 60_000);

  it('refuses to start with an unsafe production configuration (exit code 1, before opening anything)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'creston-appcjs-'));
    const s = launch({ NODE_ENV: 'production' }, dir);
    try {
      const r = await s.exited;
      expect(r.code).toBe(1); expect(s.log()).toContain('REFUSING TO START');
    } finally { s.child.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); }
  }, 60_000);

  // POSIX only (Windows cannot deliver a signal a process can handle; see lifecycle.test.ts).
  it.skipIf(process.platform === 'win32')('SIGTERM reaches the server through app.cjs: graceful shutdown with exit code 0', async () => {
    const port = await freePort(); const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'creston-appcjs-'));
    const s = launch({ NODE_ENV: 'development', PORT: String(port), PGLITE_DIR: path.join(dir, 'pg'), UPLOAD_DIR: path.join(dir, 'up') }, dir);
    try {
      for (let i = 0; i < 120 && !/Creston API on/.test(s.log()); i++) await new Promise((r) => setTimeout(r, 250));
      expect((await get(port, '/api/health'))?.status).toBe(200);
      s.child.kill('SIGTERM'); const r = await s.exited;
      expect(r).toMatchObject({ code: 0, signal: null }); expect(s.log()).toContain('[shutdown] complete');
    } finally { s.child.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); }
  }, 60_000);
});
