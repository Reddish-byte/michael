# Creston Studio — immersive portfolio + client platform

One coherent system: a cinematic portfolio, passwordless client onboarding, an intelligent enquiry-assessment engine,
an admin command centre, immutable quotations + agreements, Paystack payments and a private client project portal.

```
npm install
npm run setup -- you@example.com   # creates .env (works on Windows/Mac/Linux); this email becomes the admin
npm run dev               # API :8787 + web :5173  → open http://localhost:5173  (use "localhost", not 127.0.0.1)
npm test                  # unit + full lifecycle + payments + production-hardening tests
npm run build && npm start   # production-style run (needs the production settings below); platforms start it with: node --import tsx server/index.ts
```

Local development needs **no external accounts**: the database is embedded Postgres (PGlite), sign-in codes are shown on screen
(only with `DEV_REVEAL=true`, outside production, to a loopback caller — `npm run dev` turns this on via `.env.development`; codes are never stored
or shown in Admin → Outbox), other emails queue in Admin → Outbox until a mail provider is configured, files go to `data/uploads`, and `PAYMENT_MODE=mock` adds a clearly-labelled fake checkout.
See **docs/WALKTHROUGH.md** for the complete admin + client tour.

## Stack
React 19 · TypeScript · Vite · Three.js / React Three Fiber / Drei · GSAP + ScrollTrigger · Motion · Lenis ·
Node/Express · Zod · PostgreSQL 13+ (embedded PGlite for dev; in production the cPanel account's PostgreSQL, or any managed Postgres, via `DATABASE_URL`) · Paystack · Google Gemini API (server-side).

## Layout
```
shared/    questionnaire, requirements engine, complexity/risk rules, pricing engine, status workflow (used by API + UI)
server/    Express API, schema.sql (idempotent, with immutability triggers), routes/, lib/ (auth, ai, assess, quote, payments, files…)
src/       portfolio, tracing-dot system, 3D showcase, client portal, admin
scripts/   build-glyphs.mjs  → real glyph outlines for the tracing headings (re-run if you change headings/font)
tests/     unit + end-to-end lifecycle + production-hardening tests (run green against PostgreSQL 16 via DATABASE_URL; db-lifecycle.test.ts needs it)
docs/      WALKTHROUGH, DEVELOPMENT_PROGRESS (status + decisions), PROJECT_INVESTIGATION, PRODUCTION_SETUP (R2, Resend, administrators),
           TRUEHOST_DEPLOYMENT (intended host), RENDER_DEPLOYMENT (alternative), AI, PAYSTACK_SANDBOX, LEGAL_PAGES (proposal)
app.cjs    startup file for cPanel "Setup Node.js App" (Passenger) hosting
```

## AI
**Launch decision: AI is off** (`AI_ENABLED=false`, no `GEMINI_API_KEY` on the server) — every enquiry is assessed by the rules engine and no request
is sent to Google. One AI feature exists: the **internal** enquiry assessment for administrators (advisory; always has a rules-based fallback; never sets prices or approves anything). It runs through a central Gemini
client with a persistent usage ledger, daily token and per-account limits, and kill switches (`AI_ENABLED`, `AI_DAILY_TOKEN_BUDGET`, `AI_USER_DAILY_ASSESSMENTS`). **A real Gemini request has not been verified yet** —
run `npm run ai:check -- --yes` yourself once you have a key (on a paid-tier Google project) and a spend cap set (see **docs/AI.md**). Customer-facing AI does not exist and is switched off.

## Production safety (fail-closed)
Development behaviour exists **only** when `NODE_ENV` is explicitly `development` or `test` (`npm run dev` sets it through `.env.development`,
which `npm start` and deployed servers never read). A missing, misspelled or unknown `NODE_ENV` is treated as production, and a production
server **refuses to start** unless: `NODE_ENV=production`; `SESSION_SECRET` is a strong random 32+ character value; `DATABASE_URL` is a PostgreSQL
URL (the embedded database is never used; a server on the same machine, as on cPanel, needs the explicit `DATABASE_ALLOW_LOCAL=true`, and the server must be
PostgreSQL 13+ with a user that owns Creston's tables — checked before any schema change); `APP_URL` is a bare `https://` domain (no localhost, IP, path or credentials);
`PAYMENT_MODE` is not `mock`; and the dev-only switches `DEV_REVEAL` and `AUTH_RATE_LIMIT_MULTIPLIER` are not set. Production also sends HSTS and a
strict Content-Security-Policy, uses a `__Host-` Secure cookie, and accepts state-changing requests only from the exact `APP_URL` origin.
`npm start` on your own machine therefore needs `NODE_ENV=production` plus all of the above — use `npm run dev` for local work.

## Hosting
**Intended host: Truehost.** The built site and the API run together as one Node 22 application that must stay running (it also delivers queued
email and retries payment webhooks). It needs PostgreSQL (production refuses the embedded database), a private Cloudflare R2 bucket and Resend.
Step-by-step setup, the questions to confirm with Truehost first, and the known limits of cPanel hosting: **docs/TRUEHOST_DEPLOYMENT.md**.
On cPanel the startup file is `app.cjs`; on a VPS or any host with a start command, use `node --import tsx server/index.ts` (not `npm start`,
which does not pass shutdown signals on). **docs/RENDER_DEPLOYMENT.md** remains as a tested alternative; third-party service setup: **docs/PRODUCTION_SETUP.md**.

## Going live checklist (what only you can provide)
| Need | Why |
|---|---|
| `NODE_ENV=production`, `SESSION_SECRET` (32+ random chars), `ADMIN_EMAILS` (real, valid addresses), `APP_URL` (`https://…`), `DATABASE_URL` | server refuses to boot in production without them |
| `RESEND_API_KEY` + `MAIL_FROM` on a **verified domain** | sign-in codes and every notification (queued, retried, honest status in Admin → Outbox) — see **docs/PRODUCTION_SETUP.md** |
| `DATABASE_URL` — PostgreSQL **13 or newer**: the Truehost cPanel database on the same server (with `DATABASE_ALLOW_LOCAL=true`), or a managed one (Neon/Supabase) | production database |
| `PAYSTACK_SECRET_KEY` + `PAYSTACK_WEBHOOK_SECRET` + webhook URL `https://<host>/api/payments/webhook` | Paystack payments and signed webhook verification (use TEST credentials first; live keys are refused unless `ALLOW_LIVE_PAYMENTS=true`) |
| `GEMINI_API_KEY` | optional AI second opinion on enquiries (rules engine works without it). Use a paid-tier Google AI Studio project with a spend cap; verify with `npm run ai:check -- --yes`; see **docs/AI.md** |
| `GOOGLE_CLIENT_ID` | Google sign-in |
| Cloudflare R2 bucket + token (`STORAGE_DRIVER=r2`, `R2_*`) | client files; production refuses local disk. Existing files: `npm run storage:migrate` (copy-only) — **docs/PRODUCTION_SETUP.md** |
| `CLAMAV_HOST=host:3310` | real malware scanning (otherwise files are honestly shown as “not scanned”) |
| Privacy policy, terms of service, refund policy | required before a public launch and for Paystack live activation — not written yet; see **docs/LEGAL_PAGES.md** |
| A qualified Nigerian commercial lawyer | the agreement template is a **draft**; the UI forces an explicit acknowledgement to issue it unreviewed |
| Your real rates | catalogue prices are **seed placeholders** (Admin → Pricing) |

## Backups
Postgres: daily `pg_dump` (or Supabase PITR) + test restores. Uploads: R2 bucket (consider versioning) — and keep local copies until `npm run storage:migrate` has been verified. Audit log and
acceptances are append-only by database trigger — never restore over them selectively.

## Paystack webhook secret rotation

`PAYSTACK_WEBHOOK_SECRET` contains the current Paystack webhook signing secret.

`PAYSTACK_WEBHOOK_SECRET_PREVIOUS` is optional and should only be populated temporarily when rotating webhook secrets. During rotation, both secrets are accepted for signature verification. Remove the previous secret once the transition is complete.

Never commit real Paystack credentials.
