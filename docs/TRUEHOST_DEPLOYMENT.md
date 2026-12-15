# Deploying Creston on Truehost (cPanel shared hosting)

Creston is **one Node.js application**: the same process serves the built React site (`dist/`), the API, and two background workers
(the email queue and payment-webhook retries). On Truehost it runs through cPanel **Setup Node.js App**, uses the hosting account's own
**PostgreSQL** database on the same server, stores client files in a private **Cloudflare R2** bucket and sends email through **Resend**.

**Status.** Nothing here has been run on the real Truehost account yet. What *has* been verified, locally, on real PostgreSQL servers:
the production startup through `app.cjs` against a database on the same machine (TCP `localhost` and a Unix socket), schema and
migrations 001–004 on **PostgreSQL 13.23 and 16.15**, a clean refusal on **PostgreSQL 10.23**, and the database-privilege checks
(`tests/postgres-hosting.test.ts`). Passenger/LiteSpeed, Truehost's limits and the live services are **not** verified. Do the first
deployment on a staging subdomain with Paystack in **test mode** only.

---

## 1. Confirm these with Truehost (or in cPanel) first

| Check | How | Why |
|---|---|---|
| **PostgreSQL version is 13 or newer** | cPanel → *phpPgAdmin* → your database → SQL: `select version();` | Creston needs 13+. cPanel installs the operating system's PostgreSQL: version 10 on EL8-based servers, 13 on EL9. On 10 the app refuses to start (tested). If it is older than 13, ask Truehost for a newer server — or tell me, and I will assess a compatibility change. |
| **Node.js 22** in *Setup Node.js App* | the version list when creating the app | The app is built and tested on Node 22. |
| **SSH access** | cPanel → *Terminal* or *SSH Access* | Useful for logs, `pg_dump` backups and `npm run storage:migrate`. Not strictly required. |
| **Web server: Apache or LiteSpeed** | ask Truehost | Decides how the app is launched (Passenger or LiteSpeed's Node.js handler) and where upload limits are set. |
| **Request body limit ≥ 26 MB** | ask Truehost (ModSecurity `SecRequestBodyLimit`, Apache `LimitRequestBody`, LiteSpeed "Max Request Body Size") | Client uploads are up to 25 MB. ModSecurity set-ups often cap bodies near 12.5 MB. If Truehost cannot raise it, set `MAX_UPLOAD_MB` below their limit. |
| **ModSecurity rules** | ask Truehost, then test (section 7) | Rules can block JSON API calls or Paystack webhooks. |
| **Idle stop** | ask Truehost | Whether, and after how long, an app with no traffic is stopped (section 6). |
| **Process, memory and connection limits** | ask Truehost | Several processes multiply rate limits and database connections. |
| **Outbound HTTPS** to `api.paystack.co`, `api.resend.com`, `<account>.r2.cloudflarestorage.com` (and optionally `open.er-api.com` for membership currency display) | ask Truehost, then test (section 7) | Some shared hosts restrict outgoing connections. Without the rates host, membership prices show in USD only. |
| **Cron jobs** | cPanel → *Cron Jobs* | Keeps the background work running (section 6). |
| **Backups include PostgreSQL** | cPanel → *Backup* | You need a restorable database backup before real clients use the site. |

## 2. The database (cPanel PostgreSQL on the same server)

**Connection.** The application and the database are on the same server, so connect privately through `localhost`. Leave cPanel's
*Remote PostgreSQL* access **off**: nothing outside the server needs to reach the database. TLS is not needed for a connection that never
leaves the machine. Set:

```
DATABASE_URL=postgresql://<user>:<password>@localhost:5432/<database>
DATABASE_ALLOW_LOCAL=true
DATABASE_POOL_MAX=4
```

- `<user>` and `<database>` are the full cPanel names, which usually include your cPanel username as a prefix (e.g. `acct_creston`).
- If the password contains characters such as `@ : / # ? % &` or spaces, they must be URL-encoded. The easiest way is to choose a long
  password of letters and digits only. (Startup reports an invalid URL without ever printing it.)
- If Truehost says to use a Unix socket instead of TCP, use
  `postgresql://<user>:<password>@localhost/<database>?host=/var/run/postgresql` with the socket directory **they** give you.
- `DATABASE_ALLOW_LOCAL=true` is required: production refuses a database on the same machine unless this is set explicitly, because on
  most other platforms a local database is a copied development URL or data that disappears on redeploy. It allows nothing else: the
  database must still be PostgreSQL, remote databases still require TLS, and the embedded development database is still refused.

**Which database user.** Creston creates and updates its own tables, triggers and functions at every start, so it must connect as a
user that is allowed to create tables and that **owns** them afterwards. Startup checks this before changing anything and, if something
is wrong, stops with one line that says exactly what to do:

- *"PostgreSQL X is too old"* — see section 1.
- *"cannot create tables in schema public … GRANT CREATE ON SCHEMA public TO …"* — on PostgreSQL 15+ a cPanel database user added with
  *Add User To Database* may not be allowed to create tables. Ask Truehost to run the `GRANT` shown (or to tell you which user owns the
  database, and connect as that one).
- *"tables belong to the database user X, but the app connected as Y"* — always connect with the same user that first created the tables.

**Migrations** run automatically at every start, under a lock, before the server accepts requests. The first start creates everything.

**Connections.** Each app process opens up to `DATABASE_POOL_MAX` connections. Keep *(number of processes × DATABASE_POOL_MAX)* below
the account's PostgreSQL connection limit — ask Truehost for it. 4 is a sensible start for a small studio.

**Backups.** Use cPanel → *Backup* → download the PostgreSQL database, or with SSH:
`pg_dump --format=custom --no-owner --no-privileges --file=creston-$(date +%F).dump "$DATABASE_URL"`.
Keep copies off the server. Restore only into a **new, empty** database (the audit log and signed acceptances are append-only).

## 3. Build on your computer, then upload

Shared plans usually cannot run the build within their memory limits, so build locally:

```bash
npm ci
npm run build          # creates dist/
```

Upload the project to a folder **outside `public_html`** (e.g. `/home/<cpanel-user>/creston`) so the source code is never served as
files. Include `dist/`. Do **not** upload `node_modules`, `.env`, `.env.development`, `data/` or `.git`.

**Smaller install (recommended):** also leave out `.npmrc`. It only exists to keep the build tools installed on platforms that build on the
server. Without it, *Run NPM Install* installs production packages only — about 286 MB / 14.5k files instead of 463 MB / 19.3k (tested:
the server runs normally from a production-only install, using the uploaded `dist/`). This matters on plans with disk or file-count (inode) limits.

## 4. cPanel → Setup Node.js App

1. *Create application*:
   - **Node.js version:** 22.x
   - **Application mode:** Production
   - **Application root:** the uploaded folder (e.g. `creston`)
   - **Application URL:** your domain or a staging subdomain
   - **Application startup file:** **`app.cjs`**
2. **Environment variables:** add every variable from section 5 in this panel. Never put them in a file inside `public_html`.
3. Click **Run NPM Install**, then **Start App** (or **Restart**).
4. Open `https://<your domain>/api/health`. It must answer `{"ok":true,"db":"pg"}`. If the app does not start, open the log file shown on
   the application page: a configuration or database problem appears as one line beginning `[startup] REFUSING TO START:` — values of
   secrets are never printed.
5. **After each update:** upload the changed files (and the new `dist/`), *Run NPM Install* if `package.json` changed, then **Restart**.
   Migrations run on the restart.

## 5. Environment variables (names only — never put values in Git, chat or documentation)

**Required:** `NODE_ENV=production`, `SESSION_SECRET` (32+ random characters), `APP_URL` (`https://` + your domain, no path),
`DATABASE_URL`, `DATABASE_ALLOW_LOCAL=true`, `ADMIN_EMAILS`, `RESEND_API_KEY`, `MAIL_FROM` (address on your verified domain),
`STORAGE_DRIVER=r2`, `R2_ACCOUNT_ID` (or `R2_ENDPOINT`), `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`,
`PAYSTACK_SECRET_KEY` (**`sk_test_…`**), `PAYSTACK_WEBHOOK_SECRET`.

**Launch decisions:** `AI_ENABLED=false` and **no** `GEMINI_API_KEY`. Do **not** set `ALLOW_LIVE_PAYMENTS` until you deliberately go live (section 10).

**Memberships (optional, section 10):** `MEMBERSHIP_BILLING`, `PAYSTACK_PLAN_ARC`, `PAYSTACK_PLAN_CREST`, and on staging only `MEMBERSHIP_ALLOW_TEST_KEY`.

**Recommended:** `DATABASE_POOL_MAX=4`; `TRUST_PROXY_HOPS` once you have checked it (section 7).

**Optional:** `MAX_UPLOAD_MB` (if Truehost's body limit is below 26 MB), `R2_PREFIX`, `CLAMAV_HOST`, `GOOGLE_CLIENT_ID`,
`PAYSTACK_WEBHOOK_SECRET_PREVIOUS` (only during a rotation). Do not set `PORT`: the host assigns it.

**Never set in production:** `DEV_REVEAL`, `AUTH_RATE_LIMIT_MULTIPLIER`, `RESEND_API_URL`, `PAYMENT_MODE=mock`, `CUSTOMER_AI_ENABLED`.
The server refuses to start if it finds them.

## 6. Keeping background work running

Queued emails are sent every 15 seconds and failed webhook processing is retried every 30 seconds **while the app process is running**.
If the host stops an idle app, that work waits until the next request starts the app again. Nothing is lost (it is all in the database), and
payments still complete when the customer returns to the site, but emails can be late.

Add a cron job (cPanel → *Cron Jobs*) that calls the health check every 5 minutes. It wakes the app and keeps it from idling:

```
*/5 * * * * curl -fsS -o /dev/null --max-time 30 https://<your domain>/api/health
```

This reduces the problem; it cannot guarantee the host never stops the process.

### The scheduled membership job (required when `MEMBERSHIP_BILLING=subscription`)

Some membership work must happen even when nobody is using the site: a member whose renewal failed drops to Dot when the 72-hour
grace period ends, a member under a chargeback is suspended, and turning off renewals at Paystack after a full refund or lost
chargeback is retried until Paystack confirms it. The app runs this job every 15 minutes **while it is running**, and a cron job
makes sure it also runs when the host has stopped the idle app. Existing code alone does not mean the job is active: check the
Members page (below).

1. Create a random secret of at least 32 characters (for example with a password manager). Never put it in Git, chat or documents.
2. cPanel → *Setup Node.js App* → Creston → *Environment variables*: add `CRON_SECRET` with that value, save, and restart the app.
   Without it, the cron URL answers 404 and only the in-app timer runs.
3. cPanel → *File Manager*: in your home folder (**not** under `public_html`), create `.creston-cron-header` containing one line:
   `Authorization: Bearer <the same secret>`, then set its permissions to **600**. (Cron jobs do not see the Node app's
   environment variables, and keeping the secret in a file keeps it out of the cron command and the process list.)
4. cPanel → *Cron Jobs*: add, hourly (pick a minute other than :00, e.g. 17):
   ```
   17 * * * * curl -fsS -o /dev/null --max-time 120 -X POST --data '' -H @/home/uqzgiwfi/.creston-cron-header https://creston.com.ng/api/ops/jobs/membership
   ```
   `-H @file` needs curl 7.55 or newer (check with `curl --version` in cPanel's Terminal, if available). Replace the path and
   domain for a staging site, which needs its own secret. `--data ''` sends an empty body with `Content-Length: 0`; some
   proxies refuse a POST without it.
5. Check it: after the next hour, Admin → *Members* must no longer show "No call from the hosting cron job has been seen yet".
   That page warns whenever the job has not run for 2 hours or its last run reported errors, and has a *Run now* button.

The job takes a database lease, so the in-app timer, the cron call and *Run now* never run it twice at the same time; running it
more often than needed is harmless; a run that loses its lease (for example, a stalled process) stops before its next step, so
two runs never overlap. The endpoint accepts no cookies. Calls with the right secret are limited to 30 an hour in total; calls
with a wrong or missing secret are limited separately (20 per address per 10 minutes, then 429), so they can never use up the
allowance of the real cron call. Both limits are held in the app's memory and reset when it restarts.

## 7. After the first start (staging, Paystack test mode)

1. `/api/health` answers `{"ok":true,"db":"pg"}`.
2. **Sign in** with an `ADMIN_EMAILS` address: the code arrives by email (Resend), never on screen. If it does not arrive, check
   Admin → Outbox and the app log (outbound HTTPS may be blocked).
3. **Client IP:** signed in as the administrator, open `/api/admin/hosting/request-info`. `ip` must be your real public address and
   `ok` must be `true`. If `ip` is empty or an internal address (127.x, 10.x, 192.168.x…), compare it with `forwarded_for` and change
   `TRUST_PROXY_HOPS` (the number of proxies in front of the app), restart and check again. This matters: rate limits, sessions and
   signed agreements record this address, and if it is empty, all visitors share one rate limit.
4. **Uploads:** as a test client, upload a small file, then one of about 20 MB; download both; delete them. A failure only on the large file
   means the host's body limit is lower (section 1).
5. **Paystack (test mode):** set the webhook URL `https://<your domain>/api/payments/webhook` in the Paystack dashboard, pay a test quotation
   with a test card, then open `/api/admin/payments/diagnostics`: the webhook must be listed as accepted. A rejected delivery shows the reason
   (only header names are recorded, never values). Full checklist: `docs/PAYSTACK_SANDBOX.md`.
6. **Outbox:** Admin → Outbox — emails move from *queued* to *sent*.
7. **Backups:** make and download a database backup, and test restoring it into a new, empty database.

## 8. Known limits of shared hosting

- **Several processes:** rate limits are held in each process's memory, so N processes allow N times the configured attempts. The workers
  are safe with several processes (rows are claimed atomically). Ask Truehost whether the app can be limited to one process.
- **Shutdown and restarts:** how Passenger or LiteSpeed stops the process, and whether it waits, is unverified. Graceful shutdown works
  when the process receives SIGTERM (tested through `app.cjs`). An interrupted background assessment can be re-run by an administrator;
  payments and emails are idempotent.
- **First request after an idle stop** takes a few seconds: TypeScript is compiled in memory at startup.
- **No separate staging database:** create a second cPanel PostgreSQL database for staging rather than testing against production data.

## 9. `app.cjs` — what is tested and what is not

`app.cjs` changes to its own folder, registers `tsx` and loads `server/index.ts`. **Tested locally** (`tests/app-cjs.test.ts`, and by hand
in production mode against PostgreSQL 13): starts from a different working directory; health check; built site served; unsafe production
configuration exits with code 1 before anything is opened; SIGTERM runs the graceful shutdown (exit 0); runs from a production-only install.
**Not tested:** Phusion Passenger or LiteSpeed's Node.js handler themselves, and Truehost's limits.

---

## 10. Monthly memberships (Paystack Subscriptions)

Off by default: without `MEMBERSHIP_BILLING=subscription` the site keeps the Arc/Crest waitlist and nothing below applies.

**How it works**
- The member presses *Subscribe* (signed in), and Creston opens Paystack's checkout for the monthly **plan**. Paystack takes the first month and then charges the same card every month by itself; Creston runs no billing scheduler.
- Nothing is granted when the browser comes back. Creston asks Paystack (`GET /transaction/verify`) and checks the amount, currency, plan, reference and member before activating. Anything that does not match is held as *needs review* and the admins are notified.
- Renewals arrive as `charge.success` webhooks. Creston verifies each one with Paystack, records it once (by transaction id and reference) and then extends the paid period by a month and adds that month's change tokens, up to the tier's limit. A repeated webhook changes nothing.
- `subscription.create`, `subscription.not_renew`, `subscription.disable`, `invoice.create`, `invoice.update` and `invoice.payment_failed` make Creston re-read the subscription from Paystack (`GET /subscription/:code`) instead of trusting the webhook body. `subscription.expiring_cards` emails the member to update their card.
- **Failed renewal:** Paystack does not retry. The membership is marked *payment needed*, the member is emailed, and no tokens are added. Benefits continue only until the end of the month already paid for; after that the member drops to Dot (tokens they already have are kept). They can update their card on Paystack's own page (Creston asks Paystack for the link) or start a new subscription, which stops the failed one first.
- **Cancel:** from *Portal → Membership*, after a confirmation. Creston turns renewal off at Paystack (`POST /subscription/disable`) first; if Paystack cannot be reached nothing changes. The member keeps everything until the end of the paid month, can turn renewal back on until then, and then drops to Dot. No refunds are made by the system.
- **Changing tier** (Arc ↔ Crest) is not automatic: the member cancels and subscribes again once the paid month ends. Admins cannot override the tier of a paying member.
- Admin → **Members** shows members, status, recurring revenue (from recorded payments), failed renewals, cancellations, payments and token credits. No card numbers or Paystack tokens are shown.

**Paystack dashboard (do this first in TEST mode, then again in LIVE mode)**
1. *Plans → Create plan* twice: "Arc" and "Crest", interval **Monthly**, currency **NGN**, with the prices you choose. Creston reads the price from the plan; it is not written anywhere in the code. Leave "invoice limit" empty (renew until cancelled).
2. Copy each plan code (`PLN_…`) into `PAYSTACK_PLAN_ARC` and `PAYSTACK_PLAN_CREST`. Test-mode and live-mode plans have **different** codes.
3. The webhook URL is the same one deposits use: `https://<your domain>/api/payments/webhook`. Paystack sends every event there; Creston ignores the ones it does not need.
4. In the Paystack dashboard settings, decide whether Paystack should also email members about their subscription (Creston sends its own emails either way).

**Turning it on**
- Staging, test mode: `MEMBERSHIP_BILLING=subscription`, the two test plan codes, the `sk_test_` key, and `MEMBERSHIP_ALLOW_TEST_KEY=true` (production refuses to sell memberships on a test key without it, so a live site can never silently take test payments). Walk through `docs/PAYSTACK_SANDBOX.md` plus: subscribe, cancel, turn renewal back on, and a failed-card subscription (Paystack test cards).
- Live: the live plan codes, the `sk_live_` key and its webhook secret, `ALLOW_LIVE_PAYMENTS=true`, and **remove** `MEMBERSHIP_ALLOW_TEST_KEY`. Note that Paystack has one secret key per account, so switching to the live key also makes **project deposits** live.
- The server refuses to start if membership billing is on but a plan code is missing or malformed, the payment mode is not Paystack, a test key is used without the explicit staging flag, or a live key is used without `ALLOW_LIVE_PAYMENTS=true`. If a plan is wrong (not monthly, not NGN), checkout stays closed and Admin → Members says why.

**Not verified yet:** no request has been made to the real Paystack API. The tests run against a local imitation of the documented endpoints, so the exact webhook bodies and the subscription lookup by customer and plan must be confirmed in Paystack test mode before going live.

## 11. Membership billing: known limitations (read before going live)

- **Paystack Test Mode has not been verified.** Every Paystack behaviour in the automated tests (refunds, disputes, subscription
  lookups, disabling renewals) runs against a fake Paystack server written from Paystack's public docs. Before live payments,
  run the checks in the staging procedure with a test key, including `scripts/paystack-reversal-probe.mjs`, and confirm:
  the real `refund.*` and `charge.dispute.*` webhook contents; what `GET /refund?reference=` and `GET /dispute/:id` return;
  that `GET /subscription/:code` includes the customer and plan; whether disabling a subscription cancels an invoice Paystack
  has already raised; and how Paystack moves the next payment date after a late or recovered renewal.
- **Refunds and disputes are applied only on a positive match.** A refund is applied only when Paystack lists it against the
  payment's reference or transaction ID with nothing contradicting; a dispute only when Paystack's dispute record names the
  payment. Anything else is left unresolved, retried, and shown to admins; nothing is guessed.
- **Dispute outcomes are recorded by an admin.** Creston does not infer won or lost from Paystack's status words.
- **A charge made before Paystack confirms a renewal stop** is honoured as a paid month (and can be refunded by an admin).
- **Token reversals** take back only tokens from the refunded month that are still unused (tokens are treated as spent oldest
  first); any shortfall is flagged for an admin, never taken from later months.
- **The tier drops to Dot** when the hourly job or the next page load processes an expired grace period, not to the minute.

## Appendix: if you later move to a VPS

The same application runs on a VPS with a normal start command instead of `app.cjs`:

- Node 22, then `npm ci && npm run build` on the server.
- systemd service: `ExecStart=/usr/bin/node --env-file=/srv/creston/.env --import tsx server/index.ts`, `KillSignal=SIGTERM`,
  `TimeoutStopSec=30`, `Restart=always`. Start node directly (not `npm start`) so SIGTERM reaches it.
- nginx in front with TLS (certbot), `client_max_body_size 30m;`, `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`,
  `TRUST_PROXY_HOPS=1`. Firewall: only 22, 80, 443.
- PostgreSQL 13+ on the same VPS also needs `DATABASE_ALLOW_LOCAL=true`.
