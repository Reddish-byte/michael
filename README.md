# Creston Studio — immersive portfolio + client platform

One coherent system: a cinematic portfolio, passwordless client onboarding, an intelligent enquiry-assessment engine,
an admin command centre, immutable quotations + agreements, Paystack payments and a private client project portal.

```
npm install
npm run setup -- you@example.com   # creates .env (works on Windows/Mac/Linux); this email becomes the admin
npm run dev               # API :8787 + web :5173  → open http://localhost:5173  (use "localhost", not 127.0.0.1)
npm test                  # 45 tests (unit + full lifecycle integration)
npm run build && npm start   # production bundle served by the API
```

Local development needs **no external accounts**: the database is embedded Postgres (PGlite), sign-in codes are shown on screen
(loopback only) and also stored in Admin → Outbox, and `PAYMENT_MODE=mock` adds a clearly-labelled fake checkout.
See **docs/WALKTHROUGH.md** for the complete admin + client tour.

## Stack
React 19 · TypeScript · Vite · Three.js / React Three Fiber / Drei · GSAP + ScrollTrigger · Motion · Lenis ·
Node/Express · Zod · PostgreSQL (embedded PGlite for dev, any Postgres via `DATABASE_URL` — Supabase works) · Paystack · Anthropic API (server-side).

## Layout
```
shared/    questionnaire, requirements engine, complexity/risk rules, pricing engine, status workflow (used by API + UI)
server/    Express API, schema.sql (idempotent, with immutability triggers), routes/, lib/ (auth, ai, assess, quote, payments, files…)
src/       portfolio, tracing-dot system, 3D showcase, client portal, admin
scripts/   build-glyphs.mjs  → real glyph outlines for the tracing headings (re-run if you change headings/font)
tests/     unit + end-to-end lifecycle tests (also run green against PostgreSQL 16 via DATABASE_URL)
docs/      WALKTHROUGH, DEVELOPMENT_PROGRESS (status + decisions), PROJECT_INVESTIGATION
```

## Going live checklist (what only you can provide)
| Need | Why |
|---|---|
| `SESSION_SECRET` (32+ chars), `ADMIN_EMAILS`, `APP_URL` | server refuses to boot in production without them |
| `RESEND_API_KEY` + verified sender domain | sign-in codes/links and notifications (without it, they only land in the outbox) |
| `DATABASE_URL` (Supabase/Neon/RDS Postgres) | production database |
| `PAYSTACK_SECRET_KEY` + `PAYSTACK_WEBHOOK_SECRET` + webhook URL `https://<host>/api/payments/webhook` | Paystack payments and signed webhook verification (use TEST credentials first) |
| `ANTHROPIC_API_KEY` | AI analysis layer (rules engine works without it) |
| `GOOGLE_CLIENT_ID` | Google sign-in |
| Persistent disk or S3-style storage for `UPLOAD_DIR` | client files are stored on local disk today |
| `CLAMAV_HOST=host:3310` | real malware scanning (otherwise files are honestly shown as “not scanned”) |
| A qualified Nigerian commercial lawyer | the agreement template is a **draft**; the UI forces an explicit acknowledgement to issue it unreviewed |
| Your real rates | catalogue prices are **seed placeholders** (Admin → Pricing) |

## Backups
Postgres: daily `pg_dump` (or Supabase PITR) + test restores. Uploads: back up `UPLOAD_DIR` (or use bucket versioning). Audit log and
acceptances are append-only by database trigger — never restore over them selectively.
### Paystack webhook secret rotation

`PAYSTACK_WEBHOOK_SECRET` contains the current Paystack webhook signing secret.

`PAYSTACK_WEBHOOK_SECRET_PREVIOUS` is optional and should only be populated temporarily when rotating webhook secrets. During rotation, both secrets are accepted for signature verification. Remove the previous secret once the transition is complete.

Never commit real Paystack credentials.
