# Deploying Creston on Truehost

Creston is **one Node.js 22 application**: the same process serves the built React site (`dist/`), the API, and two background
workers (the email queue and payment-webhook retries). It needs three outside services: **PostgreSQL**, a **private Cloudflare R2
bucket** and **Resend**. Production refuses to start if any of them is missing (see *Production safety* in the README).

**Status:** nothing here has been run on a real Truehost account yet. `app.cjs` has been tested locally (see section 7). Treat the
first deployment as a trial on a staging subdomain, with Paystack in **test mode** only.

---

## 1. Confirm these with Truehost before you buy or deploy

| Question | Why it matters |
|---|---|
| Is the plan **cPanel shared/reseller hosting** or a **VPS**? | Decides which section below applies. A VPS is strongly recommended (section 3). |
| Is **Node.js 22.x** available (cPanel → *Setup Node.js App*, or installable on the VPS)? | The app requires Node 22 (`engines`, `.node-version`). Older versions are not supported. |
| Does the plan have **SSH access**? | Needed to build, run `npm ci`, run `npm run storage:migrate` and read logs comfortably. |
| cPanel only: does an idle Node.js app get **stopped**, and after how long? Can it be kept always running? | When the process is stopped, queued emails and webhook retries wait until the next visitor wakes it. |
| cPanel only: how many **processes** may the app run, and what are the **memory/CPU limits**? | Rate limits are kept per process; the build needs about 1–2 GB of memory. |
| cPanel only: the **maximum request body size** in front of the app (Apache/LiteSpeed). | Client uploads are up to 25 MB. A lower proxy limit breaks uploads with an unhelpful error. |
| Free **SSL certificate** (AutoSSL / Let's Encrypt) for the domain? | `APP_URL` must be `https://`. |

## 2. Services you need regardless of plan

- **PostgreSQL — a managed database outside the Truehost server** (Neon, Supabase, or another hosted Postgres). Production
  deliberately refuses a `DATABASE_URL` that points at `localhost`, so a database installed on the same cPanel account or VPS is
  rejected at startup. (Changing that rule is possible, but it is a deliberate security decision: ask before relaxing it.)
  Choose a region close to the Truehost server, and keep TLS on (do not add `sslmode=disable`).
- **Cloudflare R2** private bucket + API token — `docs/PRODUCTION_SETUP.md` §1.
- **Resend** with your own verified sending domain (SPF/DKIM records added in your DNS) — `docs/PRODUCTION_SETUP.md` §2.
- **Paystack test** secret key and webhook secret — `docs/PAYSTACK_SANDBOX.md`.

## 3. Recommended: Truehost VPS

1. **Server:** Ubuntu LTS. Install Node 22 (NodeSource packages or `nvm`), `git`, `nginx`, `certbot`.
2. **Code:** `git clone` the repository into e.g. `/srv/creston`, check out the release branch, then:
   ```bash
   npm ci
   npm run build
   ```
3. **Environment:** put the production variables in `/srv/creston/.env` (owner-only: `chmod 600 .env`), or in the systemd unit.
   The full list is in section 5. `npm start` and the systemd command below read `.env`; they never read `.env.development`.
4. **Service** — `/etc/systemd/system/creston.service`:
   ```ini
   [Unit]
   Description=Creston
   After=network-online.target

   [Service]
   WorkingDirectory=/srv/creston
   ExecStart=/usr/bin/node --env-file=/srv/creston/.env --import tsx server/index.ts
   User=creston
   Restart=always
   KillSignal=SIGTERM
   TimeoutStopSec=30
   Environment=PORT=8787

   [Install]
   WantedBy=multi-user.target
   ```
   Start the node process directly (as above) so `SIGTERM` reaches it and the graceful shutdown runs (finishes requests and
   background assessments, max 10 s). `systemctl enable --now creston`.
5. **nginx** in front, with TLS from `certbot --nginx`:
   ```nginx
   server {
     server_name creston.example;          # your domain
     client_max_body_size 30m;             # uploads are up to 25 MB
     location / {
       proxy_pass http://127.0.0.1:8787;
       proxy_set_header Host $host;
       proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
       proxy_set_header X-Forwarded-Proto $scheme;
       proxy_read_timeout 120s;
     }
   }
   ```
   With exactly one proxy (nginx) in front, keep `TRUST_PROXY_HOPS=1` (the default). If Cloudflare's proxy is also in front, that is 2.
   Either way, confirm afterwards that `sessions.ip` holds real client addresses.
6. **Firewall:** allow only 22, 80, 443. Port 8787 must not be reachable from outside.
7. **Updates:** `git pull && npm ci && npm run build && sudo systemctl restart creston`. Migrations run automatically at start.

## 4. cPanel "Setup Node.js App" (shared hosting) — possible, with limits

1. **Build elsewhere.** Shared plans often cannot run the build within their memory limits. Run `npm ci && npm run build` on your own
   computer (or CI) and upload the project **including `dist/`**, excluding `node_modules`, `.env`, `.env.development` and `data/`.
2. cPanel → **Setup Node.js App** → *Create application*:
   - Node.js version: **22.x**
   - Application mode: **Production**
   - Application root: the folder you uploaded (e.g. `creston`)
   - Application URL: your domain or a subdomain
   - Application startup file: **`app.cjs`**
3. Add every variable from section 5 in the **Environment variables** panel (not in a file inside the public web root).
4. Click **Run NPM Install**, then **Start/Restart**. Open `https://<your domain>/api/health` — it must answer `{"ok":true,"db":"pg"}`.
5. After each update: upload the new files, *Run NPM Install* if dependencies changed, then **Restart**.

**Known limits of cPanel hosting (why a VPS is recommended):**
- **Idle stop.** If Passenger stops the app when there is no traffic, the email queue and webhook retries pause until the next
  request. Payments still complete (the customer's return to the site confirms them with Paystack), and nothing is lost — work
  resumes on wake-up — but emails can be late. An uptime monitor calling `/api/health` every few minutes reduces this; it does not
  guarantee it.
- **Several processes.** Rate limits are held in each process's memory, so N processes allow N times the configured attempts.
  The workers themselves are safe with several processes (rows are claimed atomically). Ask Truehost to limit the app to one process if possible.
- **Shutdown signals.** How Passenger stops the process (and whether it waits) is unverified. An interrupted background
  assessment can be re-run by an administrator; payments and emails are idempotent.
- **Upload size** may be capped by the web server in front of the app (section 1).
- **Client IP.** Behind Apache/LiteSpeed + Passenger the number of proxy hops is unknown. After the first sign-in, check that
  `sessions.ip` in the database holds your real public address; if it shows an internal address, adjust `TRUST_PROXY_HOPS` (0–5).
  Rate limits and the IP recorded with a signed agreement depend on this.

## 5. Environment variables (names only — never put values in Git, chat or documentation)

**Required:** `NODE_ENV=production`, `SESSION_SECRET` (32+ random characters), `APP_URL` (`https://` + your domain, no path),
`DATABASE_URL` (the managed Postgres URL), `ADMIN_EMAILS`, `RESEND_API_KEY`, `MAIL_FROM` (address on your verified domain),
`STORAGE_DRIVER=r2`, `R2_ACCOUNT_ID` (or `R2_ENDPOINT`), `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`,
`PAYSTACK_SECRET_KEY` (**`sk_test_…`**), `PAYSTACK_WEBHOOK_SECRET`.

**Launch decisions:** `AI_ENABLED=false` and **no** `GEMINI_API_KEY`. Do **not** set `ALLOW_LIVE_PAYMENTS`.

**Optional:** `PORT` (VPS only; cPanel assigns it), `TRUST_PROXY_HOPS`, `R2_PREFIX`, `CLAMAV_HOST`, `GOOGLE_CLIENT_ID`,
`PAYSTACK_WEBHOOK_SECRET_PREVIOUS` (only during a rotation), `MAX_UPLOAD_MB`.

**Never set in production:** `DEV_REVEAL`, `AUTH_RATE_LIMIT_MULTIPLIER`, `RESEND_API_URL`, `PAYMENT_MODE=mock`, `CUSTOMER_AI_ENABLED`.
The server refuses to start if it finds them, and prints which setting is wrong (never its value).

## 6. After the first start

1. `/api/health` answers `{"ok":true,"db":"pg"}`.
2. Sign in with an `ADMIN_EMAILS` address — the code arrives by email (Resend), never on screen.
3. Upload a small file as a test client, download it, delete it (R2).
4. Paystack dashboard (test mode) → webhook URL `https://<your domain>/api/payments/webhook`. Pay a test quotation with a Paystack
   test card. While signed in as an administrator, open `/api/admin/payments/diagnostics`: the webhook must be listed as accepted.
   If it shows a rejected delivery, stop and report the reason shown there (only header names are recorded, never values). The full
   checklist is in `docs/PAYSTACK_SANDBOX.md`.
5. Check Admin → Outbox: emails move from *queued* to *sent*.
6. Back up the database (provider snapshot or `pg_dump`) and test a restore before real clients use the site.

## 7. `app.cjs` — what is tested and what is not

`app.cjs` registers `tsx` and loads `server/index.ts`, so no separate compile step is needed. It first changes to its own folder, so
`dist/` and any local paths are found whatever directory the host starts it from.

**Tested locally (tests/app-cjs.test.ts):** starts the real server from a different working directory; health check answers; the built
site is served; an unsafe production configuration makes it exit with code 1 before anything is opened; `SIGTERM` runs the graceful
shutdown and exits with code 0.

**Not tested:** Phusion Passenger itself (how it starts, wakes, signals and limits the process), the time `tsx` takes to start on a
shared plan (TypeScript is transpiled at startup — expect a few seconds on the first request after an idle stop), and Truehost's limits.
