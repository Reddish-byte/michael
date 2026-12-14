import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The deployment-critical project files must agree with each other and with the documented Render configuration.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f: string) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const pkg = JSON.parse(read('package.json')); const lock = JSON.parse(read('package-lock.json'));
const RENDER_BUILD = 'npm ci && npm run build'; const RENDER_START = 'node --import tsx server/index.ts';

describe('Render deployment configuration (Option B: one web service)', () => {
  it('pins Node 22 in every place Render reads', () => {
    expect(pkg.engines.node).toBe('22.x'); expect(read('.node-version').trim()).toBe('22'); expect(lock.packages[''].engines.node).toBe('22.x');
  });
  it('tsx — what the start command runs — is a PRODUCTION dependency, in the manifest and the lockfile', () => {
    expect(pkg.dependencies.tsx).toBeTruthy(); expect(pkg.devDependencies?.tsx).toBeUndefined();
    expect(lock.packages[''].dependencies.tsx).toBeTruthy(); expect(lock.packages['node_modules/tsx'].dev).not.toBe(true);
  });
  it('the AWS S3 client used for R2 is also a production dependency', () => { expect(pkg.dependencies['@aws-sdk/client-s3']).toBeTruthy(); });
  it('the build tools stay installable even when NODE_ENV=production is set during the build', () => {
    expect(read('.npmrc')).toMatch(/^include=dev$/m); expect(pkg.devDependencies.vite).toBeTruthy(); expect(pkg.devDependencies.typescript).toBeTruthy();
  });
  it('`npm start` launches node directly (no tsx launcher wrapper), and has no stray secrets', () => {
    expect(pkg.scripts.start).toMatch(/^node (--env-file-if-exists=\.env )?--import tsx server\/index\.ts$/);
    expect(pkg.scripts.build).toBe('tsc -b && vite build');
  });
  it('the documented Render commands match the project exactly', () => {
    const doc = read('docs/RENDER_DEPLOYMENT.md');
    expect(doc).toContain('`' + RENDER_BUILD + '`'); expect(doc).toContain('`' + RENDER_START + '`'); expect(doc).toContain('`/api/health`');
    expect(doc).toMatch(/always-on/i); expect(doc).toMatch(/persistent PostgreSQL/i); expect(doc).toMatch(/private/i); expect(doc).toMatch(/pg_dump/); expect(doc).toMatch(/pg_restore/); expect(doc).toMatch(/rolling back|rollback/i);
    expect(pkg.scripts.start).toContain('--import tsx server/index.ts'); // the documented start command is the same program the project's own script starts
  });
  it('the documentation names every required production variable and contains no real-looking secrets', () => {
    const doc = read('docs/RENDER_DEPLOYMENT.md');
    for (const v of ['NODE_ENV', 'SESSION_SECRET', 'APP_URL', 'DATABASE_URL', 'ADMIN_EMAILS', 'RESEND_API_KEY', 'MAIL_FROM', 'STORAGE_DRIVER', 'R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET', 'PAYMENT_MODE', 'PAYSTACK_SECRET_KEY', 'PAYSTACK_WEBHOOK_SECRET']) expect(doc, v).toContain('`' + v + '`');
    for (const f of ['docs/RENDER_DEPLOYMENT.md', 'docs/PRODUCTION_SETUP.md', '.env.example', 'README.md']) expect(read(f), f).not.toMatch(/sk_(live|test)_[A-Za-z0-9]{12,}|whsec_[A-Za-z0-9]{12,}|re_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{12,}|postgres(ql)?:\/\/[^\s'"`<>]+:[^\s'"`<>@]{6,}@/);
  });
  it('no Netlify or serverless configuration exists (the application stays a single always-on server)', () => {
    for (const f of ['netlify.toml', 'public/_redirects', '_redirects', 'vercel.json', 'netlify']) expect(fs.existsSync(path.join(ROOT, f)), f).toBe(false);
    expect(fs.existsSync(path.join(ROOT, 'netlify', 'functions'))).toBe(false);
  });
  it('the server serves the built site itself, with the SPA fallback after the /api routes (one origin)', () => {
    const app = read('server/app.ts'); expect(app).toContain("path.resolve('dist')"); expect(app).toContain('express.static(dist');
    expect(app.indexOf("app.use('/api', (_req")).toBeLessThan(app.indexOf('express.static(dist')); // unknown /api paths answer as JSON (401 when signed out, 404 when signed in), never as the SPA page
  });
  it('production-only guards stay wired into startup', () => {
    const idx = read('server/index.ts'); expect(idx).toContain('assertProductionConfig()'); expect(idx).toContain('[shutdown]'); expect(idx).toContain('closeIdleConnections');
    expect(idx).toMatch(/if \(config\.storageDriver !== 'r2'\) console\.warn/); // the local-disk warning only appears when local disk is actually in use
  });
});

describe('local development configuration (fresh checkout)', () => {
  it('`npm run dev` loads the committed .env.development BEFORE the personal .env (scripts/dev-env.mjs), so a fresh checkout starts in development mode', () => {
    expect(pkg.scripts['dev:server']).toBe('tsx watch --import ./scripts/dev-env.mjs server/index.ts');
    expect(read('scripts/dev-env.mjs')).toMatch(/name: '\.env\.development', required: true \}, \{ name: '\.env', required: false/);
    expect(fs.existsSync(path.join(ROOT, '.env.development'))).toBe(true);
    expect(read('.gitignore')).not.toMatch(/^\.env\.development$|^\.env\.\*$/m); // it must stay tracked
  });
  it('.env.development holds only the two non-secret development switches', () => {
    const vars = read('.env.development').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    expect(vars.sort()).toEqual(['DEV_REVEAL=true', 'NODE_ENV=development']);
  });
  it('production never reads it: `npm start` loads only .env, and production refuses DEV_REVEAL', () => {
    expect(pkg.scripts.start).not.toContain('.env.development');
    expect(read('server/config.ts')).toContain('DEV_REVEAL must not be set in production');
  });
});

describe('source file encoding', () => {
  it('text sources are clean UTF-8: no byte-order mark and no mis-decoded (mojibake) characters', () => {
    const exts = /\.(ts|tsx|mjs|cjs|js|json|md|sql|css|html)$/;
    const skip = new Set(['node_modules', 'dist', 'data', '.git']);
    const bad: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
        const rel = path.join(dir, e.name);
        if (e.isDirectory()) { if (!skip.has(e.name)) walk(rel); continue; }
        if (!exts.test(e.name) || rel === 'package-lock.json') continue;
        const buf = fs.readFileSync(path.join(ROOT, rel));
        const text = buf.toString('utf8');
        if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) bad.push(`${rel}: byte-order mark`);
        if (/\u00e2\u20ac|\u00e2\u2020|\u00c3[\u0080-\u00bf]/.test(text)) bad.push(`${rel}: mis-decoded characters`);
      }
    };
    walk('.');
    expect(bad).toEqual([]);
  });
});

describe('Truehost deployment guide', () => {
  it('documents the cPanel startup file, the VPS start command, the health check and the launch decisions', () => {
    const doc = read('docs/TRUEHOST_DEPLOYMENT.md');
    expect(doc).toContain('**`app.cjs`**'); expect(doc).toContain('--import tsx server/index.ts'); expect(doc).toContain('/api/health');
    expect(doc).toContain('AI_ENABLED=false'); expect(doc).toMatch(/Do \*\*not\*\* set `ALLOW_LIVE_PAYMENTS`/); expect(doc).toContain('sk_test_');
    expect(fs.existsSync(path.join(ROOT, 'app.cjs'))).toBe(true);
  });
  it('documents the cPanel PostgreSQL requirements the server enforces: version 13+, private localhost connection, the explicit opt-in', () => {
    const doc = read('docs/TRUEHOST_DEPLOYMENT.md');
    expect(doc).toContain('DATABASE_ALLOW_LOCAL=true'); expect(doc).toMatch(/13 or newer/); expect(doc).toContain('select version();');
    expect(doc).toMatch(/Remote PostgreSQL\* access \*\*off\*\*/); expect(doc).toContain('/api/admin/hosting/request-info');
    expect(read('server/lib/db.ts')).toContain('MIN_POSTGRES_VERSION_NUM = 130000');
  });
  it('names every required production variable and contains no real-looking secrets', () => {
    const doc = read('docs/TRUEHOST_DEPLOYMENT.md');
    for (const v of ['NODE_ENV', 'SESSION_SECRET', 'APP_URL', 'DATABASE_URL', 'DATABASE_ALLOW_LOCAL', 'ADMIN_EMAILS', 'RESEND_API_KEY', 'MAIL_FROM', 'STORAGE_DRIVER', 'R2_ACCOUNT_ID',
      'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET', 'PAYSTACK_SECRET_KEY', 'PAYSTACK_WEBHOOK_SECRET']) expect(doc, v).toContain('`' + v);
    expect(doc).not.toMatch(/sk_(live|test)_[A-Za-z0-9]{12,}|whsec_[A-Za-z0-9]{12,}|re_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{20,}|postgres(ql)?:\/\/[^\s'"`<>]+:[^\s'"`<>@]{6,}@/);
  });
});
