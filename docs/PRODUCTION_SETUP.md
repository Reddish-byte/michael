# Production setup — storage, email and administrators

> Hosting: the whole application runs as **one Node.js application** (site + API + workers). The intended host is **Truehost** — setup, the questions to confirm with Truehost, and cPanel limits are in **`docs/TRUEHOST_DEPLOYMENT.md`**. `docs/RENDER_DEPLOYMENT.md` remains as an alternative. This page covers the third-party services.

Everything here is configuration **you** do in each provider's dashboard. Secrets go straight into your hosting provider's environment
settings — never into chat, Git, or `.env.example`. A production server **refuses to start** until the required settings below are present.

## What is verified, and what is not
| Area | Unit-tested | Integration-tested (real DB, local fakes) | Tested against the REAL provider |
|---|---|---|---|
| Local file storage | ✅ | ✅ | n/a |
| R2 object storage | ✅ (key safety) | ✅ **protocol-level**: the real AWS client against a local fake S3 that verifies SigV4 signatures | ❌ **not yet** — needs your R2 credentials |
| Email queue, retries, timeouts, idempotency, safe errors | ✅ | ✅ against a local fake of the Resend API | ❌ **not yet** — needs your Resend key + verified domain |
| Sign-in code security, rate limits, enumeration | ✅ | ✅ | n/a (real email delivery ❌ not yet) |
| Admin provisioning, revocation, alerts | ✅ | ✅ (also on PostgreSQL 16) | n/a |
| Paystack sandbox flow | ✅ | ✅ against a local fake of Paystack | ❌ **not yet** — see `PAYSTACK_SANDBOX.md` §3b |

## 1. Files — Cloudflare R2
Why: deployed servers have ephemeral disks, so files saved locally are lost on redeploy. R2 offers S3-compatible private storage.
(Pricing/limits: check Cloudflare's current R2 pricing page yourself before you rely on the free allowance; I have not confirmed whether a payment method is required to enable R2.)

1. Cloudflare dashboard → **R2** → **Create bucket** (any name, e.g. `creston-uploads`). Leave it **private**: do **not** enable the public `r2.dev` URL or attach a custom domain.
2. R2 → **Manage API tokens** → **Create API token** → permission **Object Read & Write**, scope it to **that one bucket**. Copy the *Access Key ID* and *Secret Access Key* (shown once).
3. R2 overview page → copy your **Account ID**.
4. Set these in your host's environment:

| Variable | Value |
|---|---|
| `STORAGE_DRIVER` | `r2` |
| `R2_ACCOUNT_ID` | your Cloudflare account id |
| `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` | from step 2 |
| `R2_BUCKET` | the bucket name |
| `R2_PREFIX` | optional, default `uploads/` |

How it behaves: files are validated (type allow-list, magic bytes, size cap, optional ClamAV), stored under a random 48-hex key (the client's file name never reaches the bucket),
and **downloaded only through the app after an ownership/admin check** — the bucket is never public. If the bucket is unreachable the app answers a generic 503 and stores nothing.
A configured virus scanner that cannot answer **rejects** the upload (fails closed).

### Existing files (uploaded before R2)
Every existing file keeps working: each record stores where its file lives (`storage = 'local'` for all existing rows), and downloads go to that place — even after you switch to R2.
To move old files into R2 **run this on the machine that still holds them**:

```
npm run storage:migrate            # DRY RUN — verifies every local file, copies nothing
npm run storage:migrate -- --apply # copies each file, reads it back from R2, checks size + SHA-256, then switches that record
```
It never deletes or modifies local files, skips anything that fails verification (reported, still served locally), and is safe to re-run. Delete local copies yourself once you are satisfied.
If you deploy to a fresh host *without* the old files and without migrating first, those old records will answer "This file is not available" — migrate first.

## 2. Email — Resend
1. Resend → **Domains** → add your domain (a sending subdomain such as `mail.yourdomain.com` is fine) and add the DNS records Resend shows. Wait until it says **Verified**.
   Until then Resend only delivers to your own account address (per [Resend's docs](https://resend.com/docs/knowledge-base/403-error-resend-dev-domain)), and the server refuses a `resend.dev` sender in production.
2. Resend → **API Keys** → create a key (sending access).
3. Set `RESEND_API_KEY` and `MAIL_FROM` (e.g. `Creston <hello@mail.yourdomain.com>` — an address on the verified domain).

How it behaves:
- **Sign-in emails** are sent immediately and **never stored** (only a delivery record without the body). If sending fails the user sees "couldn't send, try again".
- **All other emails** (welcome, clarification questions, quotation ready, deposit receipt, project updates, administrator alerts) go into the `outbox` queue **inside the same database
  transaction** as the event that caused them — a payment is recorded first, the email is sent afterwards by a background worker. A mail outage can never block or undo a payment.
- Failed sends retry with backoff: 7 attempts at +0, +1 min, +6 min, +36 min, +2.6 h, +8.6 h and +20.6 h (a 10-second limit per attempt). Every attempt in a round sends the same `Idempotency-Key`
  (`creston-outbox-<id>-r<round>`), so if Resend accepted a message but the reply was lost, the retry is answered with the original result, not a second email. **Resend remembers a key for 24 hours**, so the schedule finishes
  inside that window and the worker refuses to START any attempt more than 23 hours after the round began (the email is marked failed instead, and you are alerted).
  HTTP 409 is read by its meaning: `concurrent_idempotent_requests` is retried later; `invalid_idempotent_request` (same key, different content) and unknown 409s are permanent. Other permanent rejections
  (bad key, unverified domain, invalid address) stop immediately. **Admin → Outbox** shows honest status (`queued` / `sent` / `failed`), attempts and the safe error, with a **Retry** button.
  "Delivered" means Resend accepted it.
- **This is at-least-once delivery, not exactly-once.** A manual **Retry** starts a *new round* (new key). If the earlier failure was *ambiguous* (a timeout, dropped connection or provider error — the provider may
  have delivered it), the page warns that retrying could send a duplicate and requires confirmation, which is recorded in the audit log. Retrying after a clear rejection (e.g. unverified domain, now fixed) is safe.
- **Administrators are emailed** about new enquiries, answered clarifications, accepted quotations, confirmed/problem payments, revision requests, client messages (at most hourly per project) and operational
  failures (e.g. a payment webhook that cannot be processed) — whether or not they have ever signed in.

## 3. Administrators
- The **only** way to become an administrator is to be listed in the server's `ADMIN_EMAILS` environment variable (comma-separated). There is no admin registration, no default account, no password anywhere.
- At startup each listed address gets an admin account (audit entry `admin.provisioned`), so alerts reach them immediately. **First login** is the normal flow: open `/auth`, enter the address,
  type the one-time code from the email, and you land in `/admin`.
- Removing an address from `ADMIN_EMAILS` and restarting **demotes** that person to a normal client and **signs them out of every session** (audit entry `admin.demoted`).
- An empty list never demotes anyone. Production refuses to start with an empty list.

## 4. All new settings
| Variable | Needed in production | Notes |
|---|---|---|
| `DATABASE_ALLOW_LOCAL` | **yes on cPanel** | `true` allows a PostgreSQL server on the same machine (localhost or a Unix socket); refused otherwise. PostgreSQL 13+ required — see `docs/TRUEHOST_DEPLOYMENT.md` §2 |
| `DATABASE_POOL_MAX` | no | connections per app process, 1–50, default 10; use about 4 on shared hosting |
| `STORAGE_DRIVER` | **yes (`r2`)** | `local` only in development |
| `R2_ACCOUNT_ID` (or `R2_ENDPOINT`) | yes | `R2_ENDPOINT` must be `https://…`; only for other S3-compatible services |
| `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET` | yes | token limited to the one bucket |
| `R2_PREFIX` | no | default `uploads/` |
| `RESEND_API_KEY`, `MAIL_FROM` | **yes** | `MAIL_FROM` must be on a verified domain, never `resend.dev` |
| `ADMIN_EMAILS` | **yes** | the explicit administrator list |
| `RESEND_API_URL`, `MAIL_TIMEOUT_MS` | **must be unset** | test-only; production refuses to start if `RESEND_API_URL` is set |
| `AI_ENABLED`, `AI_DAILY_TOKEN_BUDGET`, `AI_USER_DAILY_ASSESSMENTS` | no | AI kill switch and daily limits — see `docs/AI.md`. **Launch decision: set `AI_ENABLED=false` and leave `GEMINI_API_KEY` unset** — set it explicitly, because when unset AI turns on as soon as a key exists. Rules-based assessment runs with no Gemini request. `CUSTOMER_AI_ENABLED` must not be set to true (the server refuses to start) |
| `AI_TIMEOUT_MS` | no | seconds-scale ceiling for one AI-provider call, default 45000 ms; a stalled provider is abandoned and the rules-based assessment is used |
| `ADMIN_EMAILS` | **yes** | every entry must be a valid address; placeholders like `you@example.com` are refused, and at least one is required |

## 5. Database changes
One additive migration, `server/migrations/002_mail_queue_and_storage.sql`, applied automatically (under a lock) at the next start. It adds queue columns to `outbox` (including `retry_round`, `first_attempt_at` and `ambiguous` for the retry rules), a `storage` column to
`uploaded_assets` (default `'local'`), classifies old outbox rows as sent/failed, and **overwrites the stored body of old "Your sign-in code" emails** with a placeholder (they held single-use codes).
Nothing is deleted. Back up the database first as you would before any deploy.

## 6. Migration 003 (AI ledger and quotation notes)
`server/migrations/003_ai_usage_and_quote_notes.sql` is additive: it creates `ai_usage` (accounting metadata only), adds `quotations.client_notes` (the only quotation note customers see) and a trigger that freezes it once a quotation is issued. The existing `quotations.notes` becomes **internal only** — customers previously received it, including generated analysis text. Existing quotations keep their internal notes and have no client note; if you relied on `notes` being shown to a client, re-state it in the new "Note shown to the client" field when you next create a version. Nothing is deleted.

`server/migrations/004_ai_provider_gemini.sql` (also additive) records the switch of AI provider to Google Gemini: it only changes the default of `ai_usage.provider` to `gemini` and adds column comments. No data is touched.

`server/migrations/005_membership_and_change_tokens.sql` (additive; nothing existing is changed or removed) adds membership tiers and change tokens:
- `memberships`: one row per client, created on first use (tier `dot` by default). `token_balance` has a database check that it can never be negative.
- `change_token_ledger`: an append-only record of every credit and debit (monthly refill, admin grant or removal, spend, refund), with the balance after each one. A trigger refuses any update or delete, and unique indexes allow at most one spend and one refund per revision request.
- `revision_requests.change_token`: a nullable column recording whether a token was spent on (or refunded for) that request.
- `membership_waitlist`: Arc and Crest sign-ups, one per email and tier.

Without `MEMBERSHIP_BILLING=subscription`, tiers are set by an administrator in the project portal and Arc/Crest only collect waitlist sign-ups. Verified on PostgreSQL 16 by `tests/membership.test.ts` (including concurrent spends).

`server/migrations/006_membership_subscriptions.sql` (additive; nothing existing is changed or removed) adds paid monthly memberships through Paystack Subscriptions:
- `membership_subscriptions`: one row per subscription (tier, status, Paystack plan, customer and subscription codes, the period paid for, the next payment date, the card's brand and last four digits). A unique index allows only one running subscription per client. The Paystack email token needed to cancel is kept here and never sent to any browser, including the admin's.
- `membership_payments`: every membership charge (first month and renewals) with its amount, status, Paystack reference and transaction id (both unique, so a payment can never be recorded twice) and the month it pays for.
- `change_token_ledger`: gains `membership_payment_id` and the reason `subscription_payment`. A unique index allows at most one token credit per paid month, so a repeated webhook can never add tokens twice. The existing reason check is replaced by the same list plus the new reason; existing rows are untouched.

Tested on PostgreSQL **13.23** (the Truehost version) as a non-superuser that only has `GRANT ALL` on its database, like a cPanel user, and on PostgreSQL 16: fresh installs, and an upgrade from 005 with existing members and token history (kept unchanged).

`server/migrations/007_membership_grace_and_reversals.sql` (additive; no existing row is changed or removed) adds the renewal grace period and refund / chargeback records:
- `membership_subscriptions`: gains `grace_until` (at most 72 hours after `paid_through`; NULL on older rows means exactly that) and `billing_anchor` (the billing day periods are counted from).
- `membership_payments`: gains `refunded_kobo` (processed refunds), `benefits_revoked_at` and `benefits_revoked_reason`. A payment's status stays `paid`; the record is history.
- `membership_payment_adjustments` (new): one row per Paystack refund or dispute of a membership payment, unique per (kind, Paystack id), with separate statuses for refunds (pending, processing, processed, failed) and disputes (open, won, lost, unresolved), tokens reversed, any token shortfall, and an administrator review flag.
- `change_token_ledger`: gains `membership_adjustment_id` and the reason `payment_reversal`, at most one per refund / dispute record. The append-only trigger is unchanged.
- `membership_subscriptions` also gains: `compensation_seconds` and `suspension_compensated_to` (paid time given back after a chargeback the member won, never counted twice), and the renewal-stop fields `renewal_stop_requested_at`, `renewal_stop_reason`, `renewal_stop_confirmed_at`, `renewal_stop_attempts`, `renewal_stop_last_error`, `renewal_stop_next_attempt_at`, `renewal_stop_blocked`, `renewal_stop_claimed_until` (a short claim so that a webhook, the job and an admin never stop the same subscription at once) (after a full refund or lost chargeback, renewals are turned off at Paystack; the subscription is only reported as stopped once Paystack confirms it).
- `membership_payment_adjustments` also records when benefits were suspended and restored, the days given back, and who recorded a dispute's outcome (`outcome_source` = `admin`; Creston never infers won / lost from Paystack's `resolution` field).
- `membership_payment_adjustments` also gains `reopened_count`: how often a dispute recorded as won was reopened by the bank (benefits are paused again each time; given-back time is never counted twice).
- `webhook_event_attempts` (new): one row per processing attempt of a webhook event (outcome and error), so retries are never overwritten.
- `job_leases` and `job_runs` (new): one run of the scheduled membership job at a time, and a record of every run (kept 90 days).

Tested on PostgreSQL **13.23** as an upgrade from 006 with an existing member, payment and token credit: every existing row is byte-for-byte unchanged afterwards (compared column by column), and a second start applies nothing. The full subscription test file also passes against PostgreSQL 13.23.

Paystack sends refund (`refund.*`) and dispute (`charge.dispute.*`) events to the same webhook URL; nothing extra needs to be configured in Paystack. The scheduled membership job does need a cPanel cron job — see `docs/TRUEHOST_DEPLOYMENT.md`, section 6. Refunds and disputes of project deposits are still ignored, as before.

How paid memberships work, and the Paystack setup: `docs/TRUEHOST_DEPLOYMENT.md`, section 10.

The membership section's currency selector uses `GET /api/rates`, which the server fetches from `open.er-api.com` at most every 12 hours (5-second timeout, cached, and the previous rates are kept if the source fails). If outbound HTTPS to that host is blocked, prices simply show in US dollars; nothing else is affected. The browser never contacts the rates source, so the Content Security Policy is unchanged.
