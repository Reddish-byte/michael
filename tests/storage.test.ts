import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

// STATUS OF THESE TESTS (be precise about what they prove):
//  • local driver ........................ unit + integration tested (real disk).
//  • R2 driver ........................... PROTOCOL-LEVEL ONLY: the real AWS S3 client talks to a local fake S3 server that independently
//                                         verifies the SigV4 signature. It has NOT been run against a real Cloudflare R2 bucket.
//  • app wiring (upload/download/delete) . integration tested through the real HTTP API.
process.env.NODE_ENV = 'test';
process.env.DEV_REVEAL = 'true';
process.env.ADMIN_EMAILS = 'admin@test.dev';
process.env.PAYMENT_MODE = 'mock';
process.env.GEMINI_API_KEY = '';
process.env.AUTH_RATE_LIMIT_MULTIPLIER = '100';
process.env.UPLOAD_DIR = path.join(os.tmpdir(), 'creston-storage-test-' + process.pid);
delete process.env.RESEND_API_KEY; // these tests use DATABASE_URL when set (real PostgreSQL), otherwise embedded PGlite

// ───────────────────────── fake S3 server (path-style) that VERIFIES AWS Signature V4
const SECRET = crypto.randomBytes(20).toString('hex'); const KEY_ID = 'AKIDFAKEFORTESTS00001'; const BUCKET = 'creston-test';
const fake = {
  server: null as http.Server | null, port: 0, objects: new Map<string, Buffer>(), mode: 'ok' as 'ok' | 'fail500',
  seen: [] as { method: string; path: string; headers: http.IncomingHttpHeaders; sigOk: boolean }[],
  reset() { this.objects.clear(); this.mode = 'ok'; this.seen = []; },
};
const hmac = (k: Buffer | string, d: string) => crypto.createHmac('sha256', k).update(d).digest();
const sha = (d: Buffer | string) => crypto.createHash('sha256').update(d).digest('hex');
function verifySigV4(req: http.IncomingMessage, body: Buffer): boolean {
  const m = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(String(req.headers.authorization ?? ''));
  if (!m) return false;
  const [, keyId, date, region, service, signedHeaders, signature] = m;
  if (keyId !== KEY_ID || region !== 'auto' || service !== 's3') return false;
  const url = new URL(req.url!, 'http://x');
  const query = url.search.slice(1).split('&').filter(Boolean).sort().join('&');
  const names = signedHeaders.split(';');
  const canonHeaders = names.map((n) => `${n}:${String(req.headers[n] ?? '').trim()}\n`).join('');
  const payloadHash = String(req.headers['x-amz-content-sha256'] ?? '');
  if (payloadHash !== 'UNSIGNED-PAYLOAD' && !payloadHash.startsWith('STREAMING') && payloadHash !== sha(body)) return false; // the signed body hash must be the real body
  const canonical = [req.method, url.pathname, query, canonHeaders, signedHeaders, payloadHash].join('\n');
  const amzDate = String(req.headers['x-amz-date']);
  const toSign = ['AWS4-HMAC-SHA256', amzDate, `${date}/${region}/${service}/aws4_request`, sha(canonical)].join('\n');
  const key = hmac(hmac(hmac(hmac('AWS4' + SECRET, date), region), service), 'aws4_request');
  return crypto.createHmac('sha256', key).update(toSign).digest('hex') === signature;
}
function startFake(): Promise<void> {
  return new Promise((resolve) => {
    fake.server = http.createServer((req, res) => {
      const chunks: Buffer[] = []; req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks); const sigOk = verifySigV4(req, body);
        fake.seen.push({ method: req.method!, path: new URL(req.url!, 'http://x').pathname, headers: req.headers, sigOk });
        const xml = (status: number, code: string) => { res.writeHead(status, { 'content-type': 'application/xml' }); res.end(`<?xml version="1.0"?><Error><Code>${code}</Code><Message>${code}</Message></Error>`); };
        if (!sigOk) return xml(403, 'SignatureDoesNotMatch');
        if (fake.mode === 'fail500') return xml(500, 'InternalError');
        const p = decodeURIComponent(new URL(req.url!, 'http://x').pathname);
        if (!p.startsWith(`/${BUCKET}/`)) return xml(404, 'NoSuchBucket');
        const key = p.slice(BUCKET.length + 2);
        if (req.method === 'PUT') { fake.objects.set(key, body); res.writeHead(200, { etag: `"${sha(body).slice(0, 32)}"` }); return res.end(); }
        if (req.method === 'GET') { const o = fake.objects.get(key); if (!o) return xml(404, 'NoSuchKey'); res.writeHead(200, { 'content-length': o.length, 'content-type': 'application/octet-stream' }); return res.end(o); }
        if (req.method === 'DELETE') { fake.objects.delete(key); res.writeHead(204); return res.end(); }
        xml(405, 'MethodNotAllowed');
      });
    });
    fake.server.listen(0, '127.0.0.1', () => { fake.port = (fake.server!.address() as AddressInfo).port; resolve(); });
  });
}
const useFakeR2 = () => Object.assign(process.env, { R2_ENDPOINT: `http://127.0.0.1:${fake.port}`, R2_ACCESS_KEY_ID: KEY_ID, R2_SECRET_ACCESS_KEY: SECRET, R2_BUCKET: BUCKET, R2_PREFIX: 'uploads/' });

// ───────────────────────── app harness
let base = ''; let server: http.Server; let db: any; let cfg: any;
const png = () => Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), crypto.randomBytes(200)]);
function agent() {
  let cookie = '';
  return async (method: string, p: string, body?: any) => {
    const isForm = body instanceof FormData;
    const res = await fetch(base + p, { method, headers: { ...(body && !isForm ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) }, body: isForm ? body : body !== undefined ? JSON.stringify(body) : undefined });
    const sc = res.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    const buf = Buffer.from(await res.arrayBuffer()); let json: any = null; try { json = JSON.parse(buf.toString('utf8')); } catch { /* binary */ }
    return { status: res.status, json, buf, headers: res.headers };
  };
}
async function signIn(a: ReturnType<typeof agent>, email: string) {
  const r = await a('POST', '/api/auth/request', { email }); expect(r.json.dev.code).toMatch(/^\d{6}$/);
  expect((await a('POST', '/api/auth/verify', { email, code: r.json.dev.code })).status).toBe(200);
}
const form = (buf: Buffer, name = 'logo.png', category = 'logo') => { const f = new FormData(); f.append('file', new Blob([new Uint8Array(buf)]), name); f.append('category', category); return f; };
const U1 = agent(), U2 = agent(), ADMIN = agent(), ANON = agent();
let enq1 = '';
const upload = async (who: ReturnType<typeof agent>, enq: string, buf: Buffer, name?: string) => who('POST', `/api/enquiries/${enq}/assets`, form(buf, name));
const assetRow = (id: string) => db.one('select storage, stored_name, size, sha256 from uploaded_assets where id = $1', [id]);

beforeAll(async () => {
  await startFake(); useFakeR2();
  cfg = (await import('../server/config')).config;
  const { openDb } = await import('../server/lib/db'); const { seed } = await import('../server/seed'); const { createApp } = await import('../server/app');
  db = await openDb({ memory: true }); await seed(db);
  server = createApp(db).listen(0) as unknown as http.Server; base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await signIn(U1, 'owner@test.dev'); await signIn(U2, 'other@test.dev'); await signIn(ADMIN, 'admin@test.dev');
  enq1 = (await U1('POST', '/api/enquiries', { category: 'ecommerce' })).json.id;
});
afterAll(async () => { server?.close(); fake.server?.close(); await db?.close(); fs.rmSync(process.env.UPLOAD_DIR!, { recursive: true, force: true }); });

// ═════════════════════════════════════════════ local driver
describe('local storage driver (unit)', () => {
  const dir = path.join(os.tmpdir(), 'creston-local-driver-' + process.pid);
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  const key = () => crypto.randomBytes(24).toString('hex') + '.png';
  it('stores, reads back and deletes a file, privately (mode 0600)', async () => {
    const { localStore } = await import('../server/lib/storage'); const s = localStore(dir); const k = key(); const data = png();
    await s.put(k, data, { contentType: 'image/png' });
    // POSIX permission bits exist only on Linux/macOS (production is Linux). Windows has no owner/group/other modes: Node can only toggle
    // read-only there and stat always reports 0o666 for a writable file, so the 0600 check is meaningful — and enforced — only off Windows.
    if (process.platform !== 'win32') expect((fs.statSync(path.join(dir, k)).mode & 0o777)).toBe(0o600);
    const o = (await s.get(k))!; expect(o.size).toBe(data.length);
    const chunks: Buffer[] = []; for await (const c of o.body) chunks.push(c as Buffer); expect(Buffer.concat(chunks).equals(data)).toBe(true);
    await s.delete(k); expect(await s.get(k)).toBeNull(); await s.delete(k); // deleting twice is fine
  });
  it('refuses unsafe keys (path traversal, wrong shape) before touching the filesystem', async () => {
    const { localStore, StorageError } = await import('../server/lib/storage'); const s = localStore(dir);
    for (const bad of ['../etc/passwd', '..%2fx.png', '/etc/passwd', 'a/b.png', 'abc.png', 'A'.repeat(48) + '.png', key().replace('.png', ''), key() + '/../x', key().replace('.png', '.exe123456')])
      await expect(s.get(bad), bad).rejects.toBeInstanceOf(StorageError);
    await expect(s.put('../escape.png', png(), { contentType: 'image/png' })).rejects.toBeInstanceOf(StorageError);
    expect(fs.existsSync(path.join(dir, '..', 'escape.png'))).toBe(false);
  });
  it('never overwrites an existing object', async () => {
    const { localStore } = await import('../server/lib/storage'); const s = localStore(dir); const k = key();
    await s.put(k, Buffer.from('first'), { contentType: 'x' }); await expect(s.put(k, Buffer.from('second'), { contentType: 'x' })).rejects.toThrow();
    const chunks: Buffer[] = []; for await (const c of (await s.get(k))!.body) chunks.push(c as Buffer); expect(Buffer.concat(chunks).toString()).toBe('first');
  });
});

// ═════════════════════════════════════════════ R2 driver — protocol level
describe('R2 driver (protocol-level against a local fake S3 — NOT real Cloudflare)', () => {
  const key = () => crypto.randomBytes(24).toString('hex') + '.pdf';
  it('sends correctly SigV4-signed requests (put / get / delete) and gets the bytes back', async () => {
    fake.reset(); const { r2Store } = await import('../server/lib/storage'); const s = r2Store(cfg.r2); const k = key(); const data = crypto.randomBytes(5000);
    await s.put(k, data, { contentType: 'application/pdf' });
    expect(fake.objects.get('uploads/' + k)!.equals(data)).toBe(true); // stored under the prefix, by the random key — not by any client file name
    const o = (await s.get(k))!; expect(o.size).toBe(5000);
    const chunks: Buffer[] = []; for await (const c of o.body) chunks.push(c as Buffer); expect(Buffer.concat(chunks).equals(data)).toBe(true);
    await s.delete(k); expect(fake.objects.has('uploads/' + k)).toBe(false); expect(await s.get(k)).toBeNull();
    expect(fake.seen.length).toBeGreaterThanOrEqual(4); expect(fake.seen.every((r) => r.sigOk)).toBe(true); // every request carried a valid signature
    expect(fake.seen.some((r) => r.method === 'PUT' && r.path === `/${BUCKET}/uploads/${k}`)).toBe(true); // path-style, bucket + prefix + key
  });
  it('does not send the checksum headers Cloudflare documents as unsupported (SDK >= 3.729 default)', async () => {
    fake.reset(); const { r2Store } = await import('../server/lib/storage'); await r2Store(cfg.r2).put(key(), Buffer.from('hello'), { contentType: 'text/plain' });
    const names = Object.keys(fake.seen.find((r) => r.method === 'PUT')!.headers);
    expect(names.filter((n) => /^x-amz-(checksum|sdk-checksum|trailer)/.test(n))).toEqual([]);
  });
  it('is refused with a bad secret (so the signature genuinely matters) and the error carries no credentials', async () => {
    fake.reset(); const { r2Store, StorageError } = await import('../server/lib/storage'); const bad = r2Store({ ...cfg.r2, secretAccessKey: 'definitely-the-wrong-secret' });
    const err: any = await bad.put(key(), Buffer.from('x'), { contentType: 'x' }).catch((e) => e);
    expect(err).toBeInstanceOf(StorageError); expect(err.message).toMatch(/403|SignatureDoesNotMatch/);
    for (const secret of [SECRET, 'definitely-the-wrong-secret', KEY_ID]) expect(err.message).not.toContain(secret);
  });
  it('treats a missing object as "not found" and a provider failure as an error', async () => {
    fake.reset(); const { r2Store, StorageError } = await import('../server/lib/storage'); const s = r2Store(cfg.r2);
    expect(await s.get(key())).toBeNull();
    fake.mode = 'fail500'; await expect(s.get(key())).rejects.toBeInstanceOf(StorageError);
  });
  it('refuses unsafe keys before any network call', async () => {
    fake.reset(); const { r2Store, StorageError } = await import('../server/lib/storage'); const s = r2Store(cfg.r2);
    await expect(s.get('../../secret')).rejects.toBeInstanceOf(StorageError); await expect(s.delete('a/b')).rejects.toBeInstanceOf(StorageError);
    expect(fake.seen).toEqual([]);
  });
});

// ═════════════════════════════════════════════ app wiring (integration)
describe('uploads and downloads through the API with R2 active', () => {
  beforeAll(() => { process.env.STORAGE_DRIVER = 'r2'; useFakeR2(); fake.reset(); });
  afterAll(() => { delete process.env.STORAGE_DRIVER; });

  it('stores a validated upload in the bucket under a random key and serves it back as an attachment', async () => {
    const data = png(); const r = await upload(U1, enq1, data, 'My Logo (final).png');
    expect(r.status).toBe(201);
    const row = await assetRow(r.json.id); expect(row.storage).toBe('r2'); expect(row.stored_name).toMatch(/^[a-f0-9]{48}\.png$/);
    expect(fake.objects.get('uploads/' + row.stored_name)!.equals(data)).toBe(true);
    expect([...fake.objects.keys()].some((k) => /logo|final/i.test(k))).toBe(false); // client file name never reaches the object key
    expect(fs.existsSync(path.join(process.env.UPLOAD_DIR!, row.stored_name))).toBe(false); // and nothing was written to local disk
    const d = await U1('GET', `/api/assets/${r.json.id}/download`);
    expect(d.status).toBe(200); expect(d.buf.equals(data)).toBe(true);
    expect(d.headers.get('content-type')).toBe('application/octet-stream'); expect(d.headers.get('content-disposition')).toMatch(/^attachment; filename="My Logo \(final\)\.png"$/);
    expect(d.headers.get('x-content-type-options')).toBe('nosniff'); expect(d.headers.get('cache-control')).toBe('private, no-store');
    expect(d.headers.get('content-length')).toBe(String(data.length));
  });

  it('checks authorisation BEFORE touching the bucket: strangers get 404, anonymous 401, the studio (admin) is allowed', async () => {
    const r = await upload(U1, enq1, png()); fake.seen = [];
    expect((await U2('GET', `/api/assets/${r.json.id}/download`)).status).toBe(404);
    expect((await ANON('GET', `/api/assets/${r.json.id}/download`)).status).toBe(401);
    expect((await U2('DELETE', `/api/assets/${r.json.id}`)).status).toBe(404);
    expect(fake.seen).toEqual([]); // the bucket was never contacted for the unauthorised requests
    expect((await ADMIN('GET', `/api/assets/${r.json.id}/download`)).status).toBe(200);
  });

  it('keeps existing validation: bad type, content/extension mismatch and empty files are rejected and never stored', async () => {
    const before = fake.objects.size;
    expect((await upload(U1, enq1, Buffer.from('MZ binary'), 'virus.exe')).status).toBe(415);
    expect((await upload(U1, enq1, Buffer.from('not really a png at all'), 'fake.png')).status).toBe(415);
    expect((await upload(U1, enq1, Buffer.alloc(0), 'empty.png')).status).toBe(415);
    expect(fake.objects.size).toBe(before);
  });

  it('fails safely when the bucket is unavailable: 503, a generic message, no database row, no leaked details', async () => {
    const before = (await db.one('select count(*)::int as n from uploaded_assets'))!.n; fake.mode = 'fail500';
    const quiet = console.error; console.error = () => {};
    try {
      const r = await upload(U1, enq1, png()); expect(r.status).toBe(503);
      expect(JSON.stringify(r.json)).not.toMatch(/InternalError|500|r2|bucket|amazon|aws|127\.0\.0\.1/i);
      expect((await db.one('select count(*)::int as n from uploaded_assets'))!.n).toBe(before);
      const ok = await (async () => { fake.mode = 'ok'; return upload(U1, enq1, png()); })(); fake.mode = 'fail500';
      expect((await U1('GET', `/api/assets/${ok.json.id}/download`)).status).toBe(503); // reads fail the same safe way
    } finally { console.error = quiet; fake.mode = 'ok'; }
  });

  it('answers 404 with a helpful message when an object has gone missing from the bucket', async () => {
    const r = await upload(U1, enq1, png()); const row = await assetRow(r.json.id); fake.objects.delete('uploads/' + row.stored_name);
    const quiet = console.error; console.error = () => {};
    try { const d = await U1('GET', `/api/assets/${r.json.id}/download`); expect(d.status).toBe(404); expect(d.json.error).toMatch(/not available/i); } finally { console.error = quiet; }
  });

  it('deletes the object from the bucket when the owner removes the file', async () => {
    const r = await upload(U1, enq1, png()); const row = await assetRow(r.json.id); expect(fake.objects.has('uploads/' + row.stored_name)).toBe(true);
    expect((await U1('DELETE', `/api/assets/${r.json.id}`)).status).toBe(200);
    expect(fake.objects.has('uploads/' + row.stored_name)).toBe(false); expect(await assetRow(r.json.id)).toBeNull();
  });

  it('fails closed when a configured virus scanner cannot answer (the file is not stored)', async () => {
    const before = fake.objects.size; cfg.clamavHost = '127.0.0.1:1';
    const quiet = console.error; console.error = () => {};
    try { const r = await upload(U1, enq1, png()); expect(r.status).toBe(503); expect(fake.objects.size).toBe(before); } finally { cfg.clamavHost = ''; console.error = quiet; }
  });
});

// ═════════════════════════════════════════════ existing files must never become inaccessible
describe('transition from local storage to R2', () => {
  let legacyId = '', legacyData: Buffer;
  it('files uploaded while local storage was active stay downloadable after the driver is switched to R2', async () => {
    process.env.STORAGE_DRIVER = 'local'; legacyData = png();
    const r = await upload(U1, enq1, legacyData, 'legacy.png'); legacyId = r.json.id;
    const row = await assetRow(legacyId); expect(row.storage).toBe('local'); expect(fs.existsSync(path.join(process.env.UPLOAD_DIR!, row.stored_name))).toBe(true);
    process.env.STORAGE_DRIVER = 'r2'; useFakeR2(); fake.reset();
    const d = await U1('GET', `/api/assets/${legacyId}/download`); expect(d.status).toBe(200); expect(d.buf.equals(legacyData)).toBe(true);
    expect(fake.seen).toEqual([]); // served from local disk, bucket untouched
    delete process.env.STORAGE_DRIVER;
  });

  it('the migration dry run reports what it would do and changes nothing', async () => {
    process.env.STORAGE_DRIVER = 'r2'; useFakeR2(); fake.reset();
    const { migrateLocalToObjectStore } = await import('../server/lib/storageMigrate'); const { localStore, storeFor } = await import('../server/lib/storage');
    const rep = await migrateLocalToObjectStore(db, localStore(), storeFor('r2'), { apply: false });
    expect(rep.mode).toBe('dry-run'); expect(rep.candidates).toBeGreaterThanOrEqual(1); expect(rep.copied).toBe(0); expect(rep.problems).toEqual([]);
    expect((await assetRow(legacyId)).storage).toBe('local'); expect(fake.objects.size).toBe(0); expect(fake.seen).toEqual([]);
  });

  it('applying it copies, verifies from the bucket, switches the row — and keeps the local file', async () => {
    const { migrateLocalToObjectStore } = await import('../server/lib/storageMigrate'); const { localStore, storeFor } = await import('../server/lib/storage');
    const row = await assetRow(legacyId);
    const rep = await migrateLocalToObjectStore(db, localStore(), storeFor('r2'), { apply: true });
    expect(rep.copied).toBeGreaterThanOrEqual(1); expect(rep.problems).toEqual([]);
    expect((await assetRow(legacyId)).storage).toBe('r2'); expect(fake.objects.get('uploads/' + row.stored_name)!.equals(legacyData)).toBe(true);
    expect(fs.existsSync(path.join(process.env.UPLOAD_DIR!, row.stored_name))).toBe(true); // NEVER deleted
    expect((await db.one(`select count(*)::int as n from audit_logs where action = 'asset.storage_migrated' and entity_id = $1`, [legacyId]))!.n).toBe(1);
    const d = await U1('GET', `/api/assets/${legacyId}/download`); expect(d.status).toBe(200); expect(d.buf.equals(legacyData)).toBe(true); // now served from the bucket
    expect(fake.seen.some((r) => r.method === 'GET')).toBe(true);
    const again = await migrateLocalToObjectStore(db, localStore(), storeFor('r2'), { apply: true }); expect(again.candidates).toBe(0); // idempotent
  });

  it('a damaged or missing local file is reported and left exactly as it was (still local, never half-migrated)', async () => {
    process.env.STORAGE_DRIVER = 'local';
    const a = await upload(U1, enq1, png(), 'damaged.png'); const b = await upload(U1, enq1, png(), 'missing.png');
    process.env.STORAGE_DRIVER = 'r2'; useFakeR2();
    const ra = await assetRow(a.json.id), rb = await assetRow(b.json.id);
    fs.appendFileSync(path.join(process.env.UPLOAD_DIR!, ra.stored_name), 'tampered'); fs.rmSync(path.join(process.env.UPLOAD_DIR!, rb.stored_name));
    const { migrateLocalToObjectStore } = await import('../server/lib/storageMigrate'); const { localStore, storeFor } = await import('../server/lib/storage');
    const rep = await migrateLocalToObjectStore(db, localStore(), storeFor('r2'), { apply: true });
    expect(rep.problems.map((p) => p.id).sort()).toEqual([a.json.id, b.json.id].sort());
    expect((await assetRow(a.json.id)).storage).toBe('local'); expect((await assetRow(b.json.id)).storage).toBe('local');
    expect(fake.objects.has('uploads/' + ra.stored_name)).toBe(false);
    delete process.env.STORAGE_DRIVER;
  });
});

// ═════════════════════════════════════════════ production configuration
describe('production configuration for storage and sender', () => {
  it('requires object storage and a verified sender domain', async () => {
    const { productionConfigProblems, mailFromProblem, storageProblems } = await import('../server/config');
    const good: NodeJS.ProcessEnv = { NODE_ENV: 'production', SESSION_SECRET: crypto.randomBytes(32).toString('hex'), DATABASE_URL: 'postgres://u:p@ep-x.neon.tech/db?sslmode=require', APP_URL: 'https://app.creston-studio.com',
      ADMIN_EMAILS: 'o@creston-studio.com', PAYSTACK_SECRET_KEY: 'sk_' + 'test_abc123def456', PAYSTACK_WEBHOOK_SECRET: 'whsec_' + 'abc123', RESEND_API_KEY: 're_' + 'abc123def456',
      MAIL_FROM: 'Creston <hello@creston-studio.com>', STORAGE_DRIVER: 'r2', R2_ACCOUNT_ID: 'abc123', R2_ACCESS_KEY_ID: 'k', R2_SECRET_ACCESS_KEY: 's', R2_BUCKET: 'b' };
    expect(productionConfigProblems(good)).toEqual([]);
    expect(productionConfigProblems({ ...good, STORAGE_DRIVER: 'local' }).join()).toMatch(/STORAGE_DRIVER/);
    expect(productionConfigProblems({ ...good, STORAGE_DRIVER: undefined }).join()).toMatch(/STORAGE_DRIVER/);
    for (const k of ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET']) expect(productionConfigProblems({ ...good, [k]: undefined }).join(), k).toContain(k);
    expect(productionConfigProblems({ ...good, R2_ENDPOINT: 'http://insecure.example.com' }).join()).toMatch(/https/);
    expect(storageProblems({ ...good, R2_ACCOUNT_ID: undefined, R2_ENDPOINT: 'https://s3.example.com' })).toEqual([]);
    for (const bad of [undefined, '', 'Creston <onboarding@resend.dev>', 'hello@resend.dev', 'not an address', 'Creston <hello@sub.resend.dev>']) expect(mailFromProblem(bad), String(bad)).not.toBeNull();
    expect(mailFromProblem('Creston Studio <hello@creston-studio.com>')).toBeNull(); expect(mailFromProblem('hello@creston-studio.com')).toBeNull();
    expect(productionConfigProblems({ ...good, MAIL_FROM: undefined }).join()).toMatch(/MAIL_FROM/);
    expect(productionConfigProblems({ ...good, RESEND_API_URL: 'http://evil.example/emails' }).join()).toMatch(/RESEND_API_URL/);
    expect(productionConfigProblems({ ...good, R2_SECRET_ACCESS_KEY: 'topsecretvalue' }).join()).not.toContain('topsecretvalue');
  });
});
