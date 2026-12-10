import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PGlite } from '@electric-sql/pglite';

// Real-process test of the exact command Render is configured to run: `node --import tsx server/index.ts`.
// (Development mode + embedded database so it needs no external services; the shutdown code path is identical in production.)
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const freePort = () => new Promise<number>((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => res(p)); }); });
const up = (port: number) => fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1500) }).then((r) => r.status).catch(() => 0);

async function start(extraEnv: Record<string, string> = {}, preload: string[] = []) {
  const port = await freePort(); const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'creston-life-'));
  const child = spawn(process.execPath, ['--import', 'tsx', ...preload.flatMap((p) => ['--import', p]), 'server/index.ts'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'development', PORT: String(port), PGLITE_DIR: path.join(dir, 'pg'), UPLOAD_DIR: path.join(dir, 'up'), ...extraEnv } as NodeJS.ProcessEnv });
  let log = ''; child.stdout.on('data', (d) => (log += d)); child.stderr.on('data', (d) => (log += d));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; ms: number }>((res) => { let t = 0; child.on('exit', (code, signal) => res({ code, signal, ms: Date.now() - t })); (child as any).__mark = () => { t = Date.now(); }; });
  for (let i = 0; i < 120 && !/Creston API on/.test(log); i++) await new Promise((r) => setTimeout(r, 250));
  expect(log).toMatch(/Creston API on/);
  return { child, port, log: () => log, exited, dir, mark: () => (child as any).__mark() };
}

// POSIX only. Windows has no signals between processes: Node documents that child.kill('SIGTERM'/'SIGINT') there terminates the process
// unconditionally (it never runs a handler) and then reports it as killed "by signal SIGTERM" — so these tests cannot observe a graceful
// shutdown on Windows at all. Production (Linux) receives real SIGTERM, which is exactly what these tests exercise on Linux/macOS/CI.
describe.skipIf(process.platform === 'win32')('graceful shutdown (real process, real signals)', () => {
  it('SIGTERM: logs it, finishes cleanly with exit code 0, closes the port and the database — well inside a 30 s platform grace period', async () => {
    const s = await start();
    try {
      expect(await up(s.port)).toBe(200);
      s.mark(); s.child.kill('SIGTERM'); const r = await s.exited;
      expect(r).toMatchObject({ code: 0, signal: null }); expect(r.ms).toBeLessThan(5000);
      expect(s.log()).toContain('[shutdown] SIGTERM received'); expect(s.log()).toContain('[shutdown] complete');
      expect(await up(s.port)).toBe(0); // nothing is listening any more
    } finally { s.child.kill('SIGKILL'); fs.rmSync(s.dir, { recursive: true, force: true }); }
  }, 60_000);

  it('SIGINT behaves the same, and a second signal during shutdown does not restart or crash it', async () => {
    const s = await start();
    try {
      s.mark(); s.child.kill('SIGINT'); s.child.kill('SIGTERM'); const r = await s.exited;
      expect(r).toMatchObject({ code: 0 }); expect(s.log().match(/\[shutdown\] .* received/g)).toHaveLength(1); // the second signal was ignored, not handled twice
    } finally { s.child.kill('SIGKILL'); fs.rmSync(s.dir, { recursive: true, force: true }); }
  }, 60_000);

  it('an idle keep-alive connection does not delay shutdown', async () => { // (guards the behaviour; Node 22's close() already drops idle sockets, so this is a regression guard rather than proof of the explicit call)
    const s = await start();
    try {
      const sock = net.connect(s.port, '127.0.0.1'); await new Promise((r) => sock.once('connect', r));
      sock.write('GET /api/health HTTP/1.1\r\nHost: x\r\nConnection: keep-alive\r\n\r\n'); await new Promise((r) => setTimeout(r, 300)); // leaves the socket open and idle
      s.mark(); s.child.kill('SIGTERM'); const r = await s.exited; sock.destroy();
      expect(r.code).toBe(0); expect(r.ms).toBeLessThan(4000);
    } finally { s.child.kill('SIGKILL'); fs.rmSync(s.dir, { recursive: true, force: true }); }
  }, 60_000);
});

// Background assessments and shutdown. The real server process gets a LOCAL Gemini stand-in (tests/fixtures/slow-gemini.mjs, preloaded)
// whose answer is deliberately slow, so an assessment is still running when SIGTERM arrives. No request leaves the machine.
const SLOW_GEMINI = pathToFileURL(path.join(ROOT, 'tests/fixtures/slow-gemini.mjs')).href;
const aiEnv = (delayMs: number) => ({ DEV_REVEAL: 'true', GEMINI_API_KEY: 'AIzaSy-lifecycle-test-placeholder', FAKE_GEMINI_DELAY_MS: String(delayMs) });
async function submitEnquiries(port: number, count: number) {
  let cookie = '';
  const call = async (method: string, p: string, body?: unknown) => {
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
    const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0]; return { status: r.status, json: await r.json().catch(() => null) };
  };
  const code = (await call('POST', '/api/auth/request', { email: 'shutdown@test.dev' })).json.dev.code; await call('POST', '/api/auth/verify', { email: 'shutdown@test.dev', code });
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const id = (await call('POST', '/api/enquiries', { category: 'business_website' })).json.id as string;
    await call('PUT', `/api/enquiries/${id}/answers`, { answers: {}, custom_requirements: 'A website for my bakery, please.' });
    expect((await call('POST', `/api/enquiries/${id}/submit`)).status).toBe(200); // answered at once; the assessment carries on in the background
    ids.push(id);
  }
  return ids;
}
async function storedAssessments(dir: string, ids: string[]) { // read the server's database AFTER the process has exited
  const pg = new PGlite(path.join(dir, 'pg'));
  try { return (await pg.query<{ enquiry_id: string; source: string }>(`select enquiry_id, source from ai_assessments where enquiry_id = any($1::uuid[])`, [ids])).rows; } finally { await pg.close(); }
}

describe.skipIf(process.platform === 'win32')('graceful shutdown waits for background assessments (real process)', () => {
  it('SIGTERM while an assessment is still running: shutdown waits, the assessment is stored, then it exits cleanly', async () => {
    const s = await start(aiEnv(2500), [SLOW_GEMINI]);
    try {
      const [id] = await submitEnquiries(s.port, 1);
      s.mark(); s.child.kill('SIGTERM'); const r = await s.exited;
      expect(r).toMatchObject({ code: 0, signal: null }); expect(r.ms).toBeGreaterThanOrEqual(1500); expect(r.ms).toBeLessThan(10_000);
      expect(s.log()).toContain('[shutdown] waiting for 1 background assessment(s) to finish'); expect(s.log()).toContain('[shutdown] complete');
      expect(s.log()).not.toMatch(/\[assessment\]|closed|still running at the time limit/);
      expect(await storedAssessments(s.dir, [id])).toEqual([{ enquiry_id: id, source: 'ai' }]);
    } finally { s.child.kill('SIGKILL'); fs.rmSync(s.dir, { recursive: true, force: true }); }
  }, 60_000);

  it('several pending assessments are ALL waited for and stored', async () => {
    const s = await start(aiEnv(2500), [SLOW_GEMINI]);
    try {
      const ids = await submitEnquiries(s.port, 3);
      s.mark(); s.child.kill('SIGTERM'); const r = await s.exited;
      expect(r).toMatchObject({ code: 0, signal: null }); expect(r.ms).toBeLessThan(10_000);
      expect(s.log()).toMatch(/\[shutdown\] waiting for [1-3] background assessment\(s\) to finish/);
      expect(s.log()).not.toMatch(/\[assessment\]|closed|still running at the time limit/);
      const rows = await storedAssessments(s.dir, ids);
      expect(rows.map((x) => x.enquiry_id).sort()).toEqual([...ids].sort()); expect(rows.every((x) => x.source === 'ai')).toBe(true);
    } finally { s.child.kill('SIGKILL'); fs.rmSync(s.dir, { recursive: true, force: true }); }
  }, 60_000);

  it('an assessment that would outlast the limit does not hold shutdown: it gives up inside the 10 s limit and still exits cleanly', async () => {
    const s = await start(aiEnv(60_000), [SLOW_GEMINI]);
    try {
      await submitEnquiries(s.port, 1);
      s.mark(); s.child.kill('SIGTERM'); const r = await s.exited;
      expect(r).toMatchObject({ code: 0, signal: null }); // finished by itself, not by the 10 s forced exit (which exits with code 1)
      expect(r.ms).toBeGreaterThanOrEqual(8000); expect(r.ms).toBeLessThan(10_000);
      expect(s.log()).toContain('[shutdown] 1 background assessment(s) still running at the time limit'); expect(s.log()).toContain('[shutdown] complete');
      expect(s.log()).not.toContain('forcing exit');
    } finally { s.child.kill('SIGKILL'); fs.rmSync(s.dir, { recursive: true, force: true }); }
  }, 60_000);
});
