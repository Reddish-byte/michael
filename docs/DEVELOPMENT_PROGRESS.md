# Development progress & decisions

## Verification status — read this first
| Area | Status |
|---|---|
| Questionnaire, conditional logic, autosave, edit-previous, custom answers | ✅ built, unit + browser-tested (desktop & 390px phone) |
| Requirements engine (confirmed / inferred / missing / not-required) | ✅ unit-tested |
| Complexity (8 dims, 1–5, reasoning) + rule risks/conflicts + clarification seeds | ✅ unit-tested |
| Pricing engine (catalogue, complexity adj., 70/30 integer-kobo split, unpriced flags, separate effort) | ✅ unit-tested |
| Quotation versions, **DB-enforced immutability**, agreement snapshot + hash, acceptance record | ✅ integration-tested (PGlite **and PostgreSQL 16 via `pg`**) |
| Payments: unique refs, server-computed amounts, signed webhook (HMAC-SHA512), amount/currency check, idempotency, receipts | ✅ tested **with simulated signed webhooks** and a mock gateway |
| Payments: hardened Paystack integration (verify-before-settle, new `Paystack-Signature` scheme, durable webhook inbox, 70% lock, DB-bound payments) | ✅ 38 dedicated tests against a local fake Paystack server; full suite 84/84 on PGlite **and PostgreSQL 16** |
| Payments against the **real Paystack sandbox** | ⚠️ **NOT yet performed** — follow `docs/PAYSTACK_SANDBOX.md` §3. The new webhook signature scheme especially must be confirmed with a real test event |
| AI analysis (Google Gemini): schema validation, prompt-injection defences, no price fields, ±1 clamp | ✅ validation/safety unit-tested · ⚠️ **live model call never executed** (no verified key/run). Rules engine is the working default |
| Google sign-in | ⚠️ implemented (ID-token verification), **not tested** (needs `GOOGLE_CLIENT_ID`) |
| Email OTP + magic link | ✅ tested; delivery via Resend ⚠️ untested (needs key) — emails always recorded in Admin → Outbox |
| Uploads: type allow-list, magic-byte check, SVG script block, size cap, private storage, attachment-only downloads | ✅ tested |
| Malware scanning | ⚠️ ClamAV INSTREAM client written, **untested against a real scanner**; without `CLAMAV_HOST` files are labelled "not scanned" everywhere; a configured scanner that errors now **rejects** the upload |
| Role/ownership isolation, CSRF origin guard, rate limits, audit log (append-only) | ✅ tested |
| Phase 2 — file storage: `local` + Cloudflare R2 drivers, per-file `storage` column, private bucket, authorised streaming downloads, copy-only `npm run storage:migrate` | ✅ `tests/storage.test.ts` (20): local driver + **R2 at protocol level only** (real AWS client ↔ local fake S3 verifying SigV4). ❌ **Not run against a real R2 bucket** |
| Phase 2 — email: durable outbox queue + worker, retries/backoff, 10 s timeout, `Idempotency-Key`, honest status, admin Retry, notifications queued inside settlement | ✅ `tests/mail.test.ts` (17) + paystack tests, against a **local fake of Resend**. ❌ **Not run against real Resend** |
| Phase 2 — sign-in codes hash-only + never stored in outbox/logs, one live code, cross-code attempt cap, no enumeration, welcome email | ✅ `tests/auth-security.test.ts` (14) |
| Phase 2 — administrator provisioning from `ADMIN_EMAILS` (audited), demotion revokes sessions, alerts independent of login | ✅ `tests/admins.test.ts` (11) |
| Phase 2 — Paystack sandbox evidence report (`/api/admin/payments/sandbox-report`) + procedure | ✅ tested against the local fake. ❌ **No real Paystack sandbox transaction yet** — `PAYSTACK_SANDBOX.md` §3b |
| AI hardening, phase 0: central **Google Gemini** client (error classification, `Retry-After`/`retryDelay`, `finishReason`, `usageMetadata` token accounting incl. thinking tokens), persistent `ai_usage` ledger, daily token budget + per-account limits (race-free), kill switches, `npm run ai:check` | ✅ `tests/gemini.test.ts`, `tests/ai-usage.test.ts` (28) — against a stand-in provider. ❌ **No real Gemini request has ever been made or verified** (`docs/AI.md` §6) |
| Customer-data exposures fixed: revision analysis allow-list; quotation `notes` internal-only + explicit customer-visible `client_notes` | ✅ `tests/customer-data.test.ts` (11): canary values planted in every internal field, swept across all customer endpoints |
| Render deployment preparation (Option B: one web service for site + API): pinned Node 22, `tsx` as a production dependency, `.npmrc include=dev`, start command that receives SIGTERM, graceful shutdown with logs | ✅ `tests/lifecycle.test.ts` (real process + real SIGTERM), `tests/deploy-config.test.ts`; install behaviour checked in scratch directories. ❌ **Not run on a real Render service** |
| Email retry correctness: 7 attempts inside Resend's 24 h idempotency window, 23 h hard cut-off, retry rounds with distinct keys, 409 handled by meaning, admin retry needs acknowledgement when delivery is ambiguous | ✅ `tests/mail.test.ts` (26) against a local fake of Resend. ❌ **Not run against real Resend** |
| Upload memory guards: multer `fields`/`parts`/`fieldSize` limits + `Content-Length` refusal before the body is read; the 25 MB per-file cap preserved | ✅ `tests/uploads.test.ts` (13) |
| AI call timeout (`AI_TIMEOUT_MS`, default 45 s) with rules-based fallback | ✅ `tests/ai-timeout.test.ts` |
| Strict `ADMIN_EMAILS` validation in production | ✅ `tests/production.test.ts` |
| Production hardening, phase 1 (fail-closed mode, required `DATABASE_URL`/`APP_URL`/strong secret, no dev OTP/mock payments/rate-limit overrides in production, HSTS + CSP, exact-origin CSRF, `__Host-` cookie, generic 500s, DB-checking health, migration advisory lock, pool error handling, mail timeout) | ✅ `tests/production.test.ts` (46) + `tests/db-lifecycle.test.ts` (3, PostgreSQL only). CSP browser-checked on the built app. **Not yet exercised on a real deployed host** |
| Client portal: milestones, messaging, assets, payments, agreements, revisions + scope-change detection | ✅ browser-tested |
| Scope-change detection | ✅ keyword-rule engine (transparent, always admin-reviewed). Not AI-based |
| Admin: dashboard, enquiry workspace, clarifications approval, pricing, quotation editor, catalogue, agreement editor, BI | ✅ browser-tested |
| Tracing-dot system (single / dual / slow / rapid, cursor trail, section divider, reduced-motion) | ✅ browser-inspected |
| 3D showcase (R3F glass slabs, tilt, parallax layers, adaptive dpr, swipe/keys) | ✅ inspected desktop + phone, software-GL only — **check on a real GPU/phone** |
| Lighthouse / real-device performance, cross-browser (Safari/Firefox) | ❌ not done |
| Agreement legal review | ❌ **requires your lawyer** |

## Architecture decisions
- **Own auth, not Supabase Auth**: passwordless (OTP/link/Google) with HMAC-hashed single-use codes, 14-day revocable sessions in httpOnly cookies. Postgres is plain SQL so Supabase can host it via `DATABASE_URL`; RLS is not used because every query goes through the API which enforces ownership.
- **Paystack over Flutterwave**: NGN-native, simple HMAC webhook, verify endpoint, widely used for Nigerian cards/transfer. Chosen from prior knowledge; I did not re-read either provider's current docs in this session — confirm fees/availability before going live.
- **Money = integer kobo** everywhere; deposit is rounded down, balance carries the remainder (always sums exactly).
- **AI cannot decide**: output schema has no price/approval/status fields (extra keys are discarded); effective complexity = rules score ±1 from AI; recommendations live in `opportunities`, never scope; confirmed vs inferred is deterministic.
- **Immutability in the database**, not just the API: triggers block edits to issued quotations/line items, acceptances, agreement versions, assessments and the audit log.
- **Project is auto-created on verified deposit** so the post-payment welcome has a project reference; "Commence project" (admin) is the explicit start and is gated on accepted agreement + verified deposit.
- **Assessment runs in-process in the background** after submission (no queue). Move to a job queue if you scale beyond one instance.
- **Rate limiter is in-memory** — single instance only. Use Redis if you scale out.
- Display font **Manrope ExtraBold** (traced, geometric) + **Geist** body/mono. Headings are real glyph outlines (generated by `scripts/build-glyphs.mjs`) so the dot traces actual letterforms.

- **Fail closed**: development behaviour needs `NODE_ENV=development|test` *explicitly*; anything else counts as production and must pass `productionConfigProblems()` or the server will not start (`server/config.ts`). `npm run dev` gets its dev settings from `.env.development` (secret-free, committed); `npm start` never reads it.
- **Production origin check** trusts only the exact `APP_URL` origin (never Host / X-Forwarded-Host). Development keeps the permissive same-host/loopback check.
- **Schema + migrations run under a PostgreSQL advisory lock** so overlapping instances (zero-downtime deploys) cannot race on DDL — without it, simultaneous boots fail on a real PostgreSQL 16 (verified by test).
- Database lifecycle tests need a real server: `DATABASE_URL=postgres://… npx vitest run tests/db-lifecycle.test.ts`. Run the other test files against PostgreSQL one at a time on a fresh database (`flow.test.ts` asserts exact counts).

- **One outbox, two paths**: sign-in emails are sent inline and never persisted (a retryable queue would have to store the code); everything else is queued in the same transaction as its cause and sent by a worker. Notification failures are contained by a savepoint so they can never roll back a payment.
- **Admins come from configuration only** (`ADMIN_EMAILS`), provisioned at startup; removal revokes sessions. No passwords exist anywhere.
- **AI is advisory and metered**: the model can only advise; every call goes through one client and is charged to a database ledger with a daily budget and a per-account limit enforced under a lock. Customer-facing AI is deliberately NOT built (`CUSTOMER_AI_ENABLED` is inert and refused in production).
- **Hosting target: Truehost cPanel shared hosting** with the account's own PostgreSQL on the same server (`DATABASE_ALLOW_LOCAL=true`, PostgreSQL 13+ enforced before any schema change) — see `docs/TRUEHOST_DEPLOYMENT.md`. The single-application design below is unchanged; the Render notes remain as an alternative.
- **Hosting = Option B (decided):** one Render web service serves the built site and the API (same origin: simple cookies and CSRF, security headers from the app). Netlify/serverless were evaluated and rejected: a proxy would add a 26 s timeout, a reported 8 MB upload ceiling and uncertain client-IP handling. Details: `docs/RENDER_DEPLOYMENT.md`.
- **Downloads stay proxied through the app** (not presigned R2 URLs) so authorisation, audit and headers stay in one place and the bucket stays private.

## Outstanding / next
1. Run the Paystack sandbox end-to-end; register the webhook URL.
2. Lawyer review → paste final clauses in Admin → Agreement → mark "approved".
3. Replace seed prices in Admin → Pricing.
4. Provide the Twin Estate folder; confirm which domain each Netlify build maps to; custom domains for the Posh sites and Aurelia.
5. Real-device performance pass; split the 760 KB main chunk (trace-path JSON is ~190 KB).
6. ~~Object storage for uploads~~ — built (Cloudflare R2 driver + migration tool); needs **your R2 credentials** and a real-bucket test. Production now refuses local-disk uploads.
7. Project-level risk panel (incomplete assets, deadline slippage) — enquiry-level risks exist; project-phase warnings are not built.
8. Optional: AI-assisted scope-change analysis; Flutterwave as a second provider; invoice PDFs.
