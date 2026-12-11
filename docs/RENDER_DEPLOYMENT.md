# Deploying Creston on Render (single web service)

**Architecture:** one Render *web service* runs the whole application — it serves the built React site from `dist` **and** the Express API under `/api`, plus the in-process mail worker, webhook worker and housekeeping.
One origin means simple cookies, no CORS, and the security headers (CSP, HSTS) come from the app itself. There is no Netlify, no serverless split.

Required companions (the production server refuses to start without them): a **persistent PostgreSQL database** (e.g. Neon) and a **private Cloudflare R2 bucket**.
Nothing here has been run on a real Render account yet — see *What is verified* at the end.

## 1. Render dashboard configuration

| Setting | Value |
|---|---|
| Service type | **Web Service** |
| Runtime / Language | **Node** |
| Instance type | **A paid, always-on instance.** A free/sleeping instance stops the background workers (email queue, payment-webhook retries, housekeeping) and cold-starts for visitors. Check Render's current pricing page for the smallest paid size; the idle server uses roughly 80 MB of memory. |
| Region | The same region as your Neon database (lower latency) |
| **Build Command** | `npm ci && npm run build` |
| **Start Command** | `node --import tsx server/index.ts` |
| **Health Check Path** | `/api/health` |
| Node version | **22** (already pinned in the repo: `.node-version` = `22`, `engines.node` = `22.x`). You may also set `NODE_VERSION=22` in the dashboard, which takes precedence. |
| Pre-Deploy Command | leave empty (database migrations run automatically at startup, under a lock) |
| Max Shutdown Delay | leave the default (30 s; the app finishes within 10 s) |
| Custom domain | add your domain in the Render dashboard and create the DNS record Render shows. Set `APP_URL` to that exact `https://` origin |

**Why this exact start command:** Render signals the process it starts (SIGTERM on every deploy). Launching through `npm start`, `npx` or a shell wrapper puts another process in front, and the signal does **not** reach the server — verified by test: with a wrapper the old server kept running instead of shutting down; started directly with `node` it logs `[shutdown] SIGTERM received` and exits cleanly in about 0.1 s. After your first deploy, trigger a second one and confirm the log shows `[shutdown] SIGTERM received` then `[shutdown] complete`. If it does not, Render is wrapping the command: tell the developer (the fix is a Docker-based service where `node` is the main process).

**Why `npm ci && npm run build`:** the build needs `vite` and `typescript`. The repository's `.npmrc` (`include=dev`) guarantees they are installed even if `NODE_ENV=production` is set in the dashboard. `tsx` (what runs the server) is a normal dependency, so it survives a production-only install too. The build produces `dist/`, which the server serves.

## 2. Environment variables (names only — enter the values in the Render dashboard, never in Git or chat)

**Always required in production** (the server refuses to start if any is missing or unsafe, and says which):

| Name | What it is |
|---|---|
| `NODE_ENV` | exactly `production` (set it explicitly) |
| `SESSION_SECRET` | 32+ random characters: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` |
| `APP_URL` | the public site, `https://your-domain` (no path, no trailing slash, not localhost/IP) |
| `DATABASE_URL` | the Postgres connection string (PostgreSQL 13+; a remote database on Render — localhost is refused unless `DATABASE_ALLOW_LOCAL=true`, and `sslmode=disable` is refused for remote servers) |
| `ADMIN_EMAILS` | comma-separated real administrator mailboxes (placeholders such as `you@example.com` are refused) |
| `RESEND_API_KEY`, `MAIL_FROM` | Resend key; sender on your **verified** domain (never `resend.dev`) |
| `STORAGE_DRIVER` | `r2` |
| `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET` | Cloudflare R2 (token limited to one **private** bucket) |
| `PAYMENT_MODE` | `paystack` |
| `PAYSTACK_SECRET_KEY` | the **test** secret key (`sk_test_…`). A live key is refused unless a separate, deliberate setting is added — do not add it |
| `PAYSTACK_WEBHOOK_SECRET` | the test-mode webhook signing secret (`whsec_…`) |

**Optional:** `R2_PREFIX` (default `uploads/`), `GEMINI_API_KEY`, `AI_MODEL` (a `gemini-…` id), `AI_ENABLED`, `AI_DAILY_TOKEN_BUDGET` (default 300000 tokens/day), `AI_USER_DAILY_ASSESSMENTS` (default 5), `AI_TIMEOUT_MS` (default 45000) — see `docs/AI.md`; `GOOGLE_CLIENT_ID`, `CLAMAV_HOST`, `MAX_UPLOAD_MB` (default 25), `TRUST_PROXY_HOPS` (default 1 — correct for Render's single load balancer; use 2 only if you put another proxy such as Cloudflare in front), `NODE_VERSION`.

**Must NOT be set in production** (the server refuses to start with the first four): `DEV_REVEAL`, `AUTH_RATE_LIMIT_MULTIPLIER`, `RESEND_API_URL`, `MAIL_TIMEOUT_MS`, `CUSTOMER_AI_ENABLED` (must not be true; customer AI does not exist), `PAYSTACK_BASE_URL`, `ALLOW_LIVE_PAYMENTS`, `ALLOW_DEPOSIT_OVERRIDE`, `PAYSTACK_ACCEPT_LEGACY_SIGNATURE`.

**Paystack sandbox:** webhook URL is `https://<your APP_URL host>/api/payments/webhook`. Keep test mode until you deliberately go live (separate approval, separate change). Procedure: `docs/PAYSTACK_SANDBOX.md` §3b.

## 3. Databases and files must be persistent
- **PostgreSQL:** production refuses to start without `DATABASE_URL` and never falls back to the embedded development database. All business data (accounts, enquiries, quotations, signed agreements, payments, the audit log) lives there.
- **Files:** production refuses local-disk uploads (`STORAGE_DRIVER` must be `r2`). Render's disk is wiped on every deploy and restart, so anything written locally would be lost. Files go to a **private** R2 bucket and are served only through the app after an ownership check. Never enable the bucket's public (`r2.dev`) URL or attach a custom domain to it.

## 4. Recommended first-deploy order (staging first, then production)
1. Create (separately for staging and production): Neon database, private R2 bucket + token, Resend domain + key. Replace the seeded placeholder prices (Admin → Pricing) and have the agreement template reviewed before any real client.
2. Create the Render service with the settings above, set the environment variables, deploy.
3. Check the log: `[startup] administrators: 1 created…`, then `Creston API on :10000 (mode: production, db: pg, … storage: r2)`. There must be no "local disk" warning. `https://<service>/api/health` returns `{"ok":true,"db":"pg"}`.
4. Sign in as the administrator: open `/auth`, enter an address from `ADMIN_EMAILS`, type the emailed code → `/admin`. (Requires Resend working: until your domain is verified Resend only delivers to its account owner.)
5. Upload and download a file as a client; confirm the object appears in the bucket and that the bucket cannot be read without credentials.
6. Run the Paystack sandbox procedure and read `/api/admin/payments/sandbox-report`.
7. Trigger a redeploy; confirm the graceful-shutdown log lines (section 1).
8. Add two free uptime checks on `https://<your domain>/api/health` (it returns 503 if the database is unreachable). Rehearse a backup and restore (section 5).
9. Only then repeat for production and point your domain at it.

Client IPs (rate limits, audit trail, the IP stored with a signed agreement) rely on `TRUST_PROXY_HOPS=1`. After your first real sign-in, check that `sessions.ip` holds your real address; if it shows a Render/internal address, the hop count is wrong.

## 5. Backups and restore

**Take a backup** (from a trusted computer with `pg_dump` 16 or newer; the connection string stays in an environment variable, not on the command line):
```
pg_dump --format=custom --no-owner --no-privileges --file="creston-$(date +%F).dump" "$DATABASE_URL"
pg_restore --list "creston-$(date +%F).dump" | head      # sanity check: lists tables, triggers, data
```
Do this daily and **before every deploy that contains a migration**. Store copies off Render and off the database provider, encrypted. The provider's own point-in-time restore is a bonus, not a substitute — its window on a free plan is short; check the current plan limits.

**Rehearse a restore** (do this before you have real clients, and after any schema change): create an *empty* scratch database, then
```
pg_restore --no-owner --no-privileges --dbname="$SCRATCH_DATABASE_URL" creston-YYYY-MM-DD.dump
```
point a staging service at it, and check that sign-in works, `select name from schema_migrations order by name` lists every migration, and the row counts of `users`, `enquiries`, `quotations`, `payments` look right.

**Restore for real:** always into a **new, empty** database, never on top of a populated one — the audit log, acceptances and signed agreements are protected by database triggers that refuse updates and deletes, so a "clean and overwrite" restore will fail or be dangerous. Restore into the new database, change `DATABASE_URL` on the service, redeploy. Anything created after the backup is lost.

**Files are not in the database dump.** R2 holds the uploads. Keep the bucket itself safe (restricted token, no public access) and consider an occasional copy to a second bucket. Before moving off local-disk uploads, see `docs/PRODUCTION_SETUP.md` for the copy-only `npm run storage:migrate`.

## 6. Migrations: automatic, forward-only, and rollback limits
- Migrations (`server/migrations/*.sql`, tracked in `schema_migrations`) run automatically at every start, before the server accepts traffic, under a database lock so overlapping instances cannot collide. Each runs in a transaction: a failure rolls back and the start fails, so Render keeps serving the previous version.
- They are **additive and forward-only**: there are no "down" migrations.
- **Rolling back the code is not always safe after a migration:**
  - Files saved to R2 after the Phase 2 migration are invisible to the previous code version (it only reads local disk).
  - The previous version's email inserts would be marked `queued` by the new column defaults, and the new worker could then send them again.
  - So: if a rollback is needed and nothing has been uploaded or emailed since the deploy, redeploying the old commit works. Otherwise **restore the pre-deploy backup into a new database** (section 5) and deploy the old commit against it, accepting that newer data is lost.
- Never run a migration by hand against production without a fresh backup.

## 7. What is verified, and what is not
- **Verified by automated tests (local):** the shutdown sequence with a real SIGTERM; production start validation; the install behaviour above; upload limits; the email retry rules (against a local fake of Resend); R2 requests (against a local fake S3, signature checked); the whole suite on PostgreSQL 16.
- **Verified by hand locally:** the production boot path, `/api/health`, signal delivery for each way of launching the process.
- **NOT verified (needs your accounts):** Render itself (build, port scan, health checks, how it launches the start command, zero-downtime deploys); real R2; real Resend (domain, idempotency behaviour, delivery); real Paystack sandbox (including the webhook signature format).
