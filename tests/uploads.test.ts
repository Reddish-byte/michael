import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

// Integration tests through the real HTTP API (database: PGlite, or PostgreSQL when DATABASE_URL is set; storage: local disk in a temp folder).
// They prove the multipart limits and that the existing 25 MB per-file capability is preserved.
process.env.NODE_ENV = 'test';
process.env.DEV_REVEAL = 'true';
process.env.ADMIN_EMAILS = 'admin@test.dev';
process.env.PAYMENT_MODE = 'mock';
process.env.GEMINI_API_KEY = '';
process.env.AUTH_RATE_LIMIT_MULTIPLIER = '100';
process.env.UPLOAD_DIR = path.join(os.tmpdir(), 'creston-uploads-test-' + process.pid);
delete process.env.RESEND_API_KEY; delete process.env.STORAGE_DRIVER; delete process.env.MAX_UPLOAD_MB;

let base = ''; let port = 0; let server: http.Server; let db: any; let cookie = ''; let enq = ''; let cfg: any;
const png = (bytes: number) => Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(Math.max(0, bytes - 8), 0x61)]);

/**
 * A raw multipart request that behaves like a careful client when the server refuses early and closes the connection:
 *  - it sends with backpressure and STOPS sending once an answer has arrived (instead of queueing the whole body up front);
 *  - a reset/closed connection after the answer arrived is expected and resolves with that answer;
 *  - a reset BEFORE any answer fails the test with a clear message instead of hanging until the test timeout
 *    (the old helper ignored ECONNRESET without settling, which is how Windows — where a reset can arrive first — hung for 30 s);
 *  - errors on the response stream are handled too, so an early close is never an unhandled ECONNRESET.
 */
function raw(opts: { path?: string; headers?: Record<string, string>; chunks: (Buffer | string)[]; contentLength?: number | 'none' }) {
  return new Promise<{ status: number; text: string; ms: number; sentBytes: number }>((resolve, reject) => {
    const t0 = Date.now(); const body = opts.chunks.map((c) => (typeof c === 'string' ? Buffer.from(c) : c));
    const total = body.reduce((a, b) => a + b.length, 0);
    const len = opts.contentLength === 'none' ? undefined : opts.contentLength ?? total;
    let status = 0; let text = ''; let sentBytes = 0; let settled = false;
    const done = (err?: Error) => {
      if (settled) return; settled = true; clearTimeout(guard); r.destroy();
      if (err) reject(err); else resolve({ status, text, ms: Date.now() - t0, sentBytes });
    };
    const guard = setTimeout(() => done(new Error(`no complete answer within 20 s (status so far: ${status || 'none'})`)), 20_000);
    const r = http.request({ host: '127.0.0.1', port, path: opts.path ?? `/api/enquiries/${enq}/assets`, method: 'POST',
      headers: { cookie, ...opts.headers, ...(len === undefined ? { 'transfer-encoding': 'chunked' } : { 'content-length': String(len) }) } }, (res) => {
      status = res.statusCode ?? 0;
      res.on('data', (c) => (text += c)); res.on('end', () => done());
      res.on('error', () => done()); res.on('close', () => done()); // closed straight after an early refusal: what arrived is the answer
    });
    r.on('error', (e: any) => {
      if (status) return done(); // the server answered, then closed while we were still sending: expected for an early refusal
      done(new Error(`connection ${e?.code ?? 'error'} before any answer from the server`));
    });
    (async () => {
      for (const b of body) {
        if (status || settled) return; // answered already: stop sending (the rest of the body is unwanted)
        sentBytes += b.length;
        if (!r.write(b)) await new Promise<void>((ok) => { // wait for room to send, an answer, or the end of the connection — whichever comes first
          const go = () => { r.off('drain', go); r.off('response', go); r.off('close', go); ok(); };
          r.on('drain', go); r.on('response', go); r.on('close', go);
        });
      }
      if (!status && !settled && (typeof len !== 'number' || len <= total)) r.end(); // a deliberately short body (declared length > sent) is left open
    })();
  });
}
const multipart = (parts: { name: string; value?: string; file?: { name: string; data: Buffer } }[]) => {
  const b = '----t' + crypto.randomBytes(8).toString('hex'); const out: (Buffer | string)[] = [];
  for (const p of parts) {
    if (p.file) { out.push(`--${b}\r\nContent-Disposition: form-data; name="${p.name}"; filename="${p.file.name}"\r\nContent-Type: application/octet-stream\r\n\r\n`, p.file.data, '\r\n'); }
    else out.push(`--${b}\r\nContent-Disposition: form-data; name="${p.name}"\r\n\r\n${p.value ?? ''}\r\n`);
  }
  out.push(`--${b}--\r\n`); return { chunks: out, headers: { 'content-type': `multipart/form-data; boundary=${b}` } };
};

beforeAll(async () => {
  cfg = (await import('../server/config')).config;
  const { openDb } = await import('../server/lib/db'); const { seed } = await import('../server/seed'); const { createApp } = await import('../server/app');
  db = await openDb({ memory: true }); await seed(db); server = createApp(db).listen(0) as unknown as http.Server; port = (server.address() as AddressInfo).port; base = `http://127.0.0.1:${port}`;
  const j = async (p: string, body: any) => { const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) }); const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0]; return r.json(); };
  const code = (await j('/api/auth/request', { email: 'up@test.dev' })).dev.code; await j('/api/auth/verify', { email: 'up@test.dev', code });
  enq = (await j('/api/enquiries', { category: 'ecommerce' })).id;
});
afterAll(async () => { server?.close(); await db?.close(); fs.rmSync(process.env.UPLOAD_DIR!, { recursive: true, force: true }); });

describe('the existing 25 MB per-file capability is preserved', () => {
  it('the configured cap is 25 MB', () => { expect(cfg.maxUploadBytes).toBe(25 * 1024 * 1024); });
  it('accepts a normal upload with its usual text fields (category, description, kind)', async () => {
    const m = multipart([{ name: 'file', file: { name: 'logo.png', data: png(2000) } }, { name: 'category', value: 'logo' }, { name: 'description', value: 'Our new logo, final version.' }, { name: 'kind', value: 'client' }]);
    const r = await raw(m); expect(r.status).toBe(201); expect(JSON.parse(r.text)).toMatchObject({ original_name: 'logo.png', category: 'logo' });
  });
  it('accepts a normal chunked upload (no Content-Length) byte-for-byte — the body-size counter never disturbs the parser', async () => {
    const data = png(3 * 1024 * 1024); const m = multipart([{ name: 'file', file: { name: 'chunked.png', data } }, { name: 'category', value: 'logo' }]);
    const r = await raw({ ...m, contentLength: 'none' }); expect(r.status).toBe(201);
    const row = await db.one(`select size, sha256 from uploaded_assets where original_name = 'chunked.png'`);
    expect(row.size).toBe(data.length); expect(row.sha256).toBe(crypto.createHash('sha256').update(data).digest('hex'));
  });
  it('accepts a file just under the limit (24.5 MB)', async () => {
    const r = await raw(multipart([{ name: 'file', file: { name: 'big.png', data: png(24.5 * 1024 * 1024) } }])); expect(r.status).toBe(201);
    expect((await db.one(`select size from uploaded_assets where original_name = 'big.png'`)).size).toBe(Math.floor(24.5 * 1024 * 1024));
  });
});

describe('oversized uploads are refused without buffering them', () => {
  it('a declared Content-Length over the cap is refused with 413 BEFORE any of the body is read', async () => {
    // Declare 100 MB, send only the first few bytes, and never finish: the server must answer on the headers alone.
    const r = await raw({ headers: { 'content-type': 'multipart/form-data; boundary=x' }, chunks: ['--x\r\n'], contentLength: 100 * 1024 * 1024 });
    expect(r.status).toBe(413); expect(JSON.parse(r.text).error).toBe('File too large'); expect(r.ms).toBeLessThan(1500);
  });
  it('a chunked upload (no Content-Length) over the cap is refused once the body passes the same limit as a declared size', async () => {
    const m = multipart([{ name: 'file', file: { name: 'huge.png', data: png(26 * 1024 * 1024) } }]);
    const r = await raw({ ...m, contentLength: 'none' }); expect(r.status).toBe(413); expect(JSON.parse(r.text).error).toBe('File too large'); // was 400 from multer after draining the whole body; same message, now the same status as the declared-size refusal
    expect(await db.one(`select 1 from uploaded_assets where original_name = 'huge.png'`)).toBeNull();
  });
});

describe('multipart requests are bounded in every dimension (memory-exhaustion guard)', () => {
  const malformed = (r: { status: number; text: string }) => { expect(r.status).toBe(400); expect(JSON.parse(r.text).error).toBe('Malformed upload request'); };
  it('too many form fields → refused', async () => {
    const parts = [{ name: 'file', file: { name: 'a.png', data: png(100) } }, ...Array.from({ length: 40 }, (_, i) => ({ name: `f${i}`, value: 'x' }))]; malformed(await raw(multipart(parts)));
  });
  it('too many parts, including repeated file parts → refused', async () => {
    const parts = Array.from({ length: 12 }, (_, i) => ({ name: 'file', file: { name: `a${i}.png`, data: png(50) } })); const r = await raw(multipart(parts)); expect(r.status).toBe(400);
  });
  it('an oversized text field → refused (a description is at most a few KB)', async () => {
    malformed(await raw(multipart([{ name: 'file', file: { name: 'a.png', data: png(100) } }, { name: 'description', value: 'y'.repeat(5000) }])));
  });
  it('a very long field name → refused', async () => {
    malformed(await raw(multipart([{ name: 'file', file: { name: 'a.png', data: png(100) } }, { name: 'n'.repeat(200), value: 'x' }])));
  });
  it('a request made of many 900 KB text fields (the attack that previously cost ~0.7 MB of server memory per MB sent) is refused either way', async () => {
    const big = 'z'.repeat(900_000); const m = multipart(Array.from({ length: 60 }, (_, i) => ({ name: `f${i}`, value: big })));
    const honest = await raw(m); expect(honest.status).toBe(413); // honest Content-Length: refused on its declared size, body never read
    expect(honest.sentBytes).toBeLessThan(m.chunks.reduce((a, c) => a + c.length, 0)); // the client could stop: the answer came before the body was sent
    const chunked = await raw({ ...m, contentLength: 'none' }); // hides its size: multer's 4 KB field limit rejects the first field; the body cap then ends the request
    expect(chunked.status).toBe(413); expect(JSON.parse(chunked.text).error).toBe('File too large');
  });
  it('an endless chunked body after an invalid field is cut off at the upload limit (the server does not keep reading)', async () => {
    // Before the fix the server drained (read and discarded) for as long as the client kept sending: 787 MB in 8 s with no answer.
    const head = `--x\r\nContent-Disposition: form-data; name="f"\r\n\r\n${'z'.repeat(10_000)}`; const junk = Buffer.alloc(256 * 1024, 0x7a);
    const r = await raw({ headers: { 'content-type': 'multipart/form-data; boundary=x' }, chunks: [head, ...Array.from({ length: 400 }, () => junk)], contentLength: 'none' }); // up to 100 MB offered
    expect(r.status).toBe(413); expect(JSON.parse(r.text).error).toBe('File too large');
    expect(r.sentBytes).toBeLessThan(40 * 1024 * 1024); // stopped near the 25.25 MB limit (plus socket buffers), far short of the 100 MB offered
  });
  it('nothing from a refused upload is stored', async () => {
    const files = fs.existsSync(process.env.UPLOAD_DIR!) ? fs.readdirSync(process.env.UPLOAD_DIR!).length : 0;
    const rows = (await db.one(`select count(*)::int as n from uploaded_assets`)).n; expect(files).toBe(rows); // every stored file has exactly one record, and vice versa
  });
});

describe('authorisation and ordering are unchanged', () => {
  it('an anonymous upload is refused before the body is parsed', async () => {
    const c = cookie; cookie = ''; try { const r = await raw({ chunks: ['x'], headers: { 'content-type': 'multipart/form-data; boundary=x' } }); expect(r.status).toBe(401); } finally { cookie = c; }
  });
  it('wrong extension / content mismatch are still rejected (415)', async () => {
    expect((await raw(multipart([{ name: 'file', file: { name: 'x.exe', data: Buffer.from('MZ') } }]))).status).toBe(415);
    expect((await raw(multipart([{ name: 'file', file: { name: 'x.png', data: Buffer.from('not a png') } }]))).status).toBe(415);
  });
});
