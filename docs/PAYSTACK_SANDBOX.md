# Paystack sandbox — setup and genuine test procedure

Status: the integration is **implemented and fully tested against a local fake of the Paystack API**. It has **not yet completed a real
Paystack sandbox transaction.** Do not treat it as proven until the checklist in §3 passes.

## 1. Configure (credentials stay on your machine)
1. Paystack dashboard → switch to **Test mode**.
2. Copy your **test secret key** (`sk_test_…`) and the **webhook signing secret** (`whsec_…`; dashboard menu names change — look under
   *Settings / Developers → API keys & webhooks*).
3. Edit your local **`.env`** (git-ignored; open it in your editor — never paste keys into chat, issues or commits):
   ```
   PAYMENT_MODE=paystack
   PAYSTACK_SECRET_KEY=<your sk_test_… key>
   PAYSTACK_WEBHOOK_SECRET=<your whsec_… secret>
   ```
   Leave `PAYSTACK_ACCEPT_LEGACY_SIGNATURE`, `ALLOW_LIVE_PAYMENTS` and `ALLOW_DEPOSIT_OVERRIDE` **unset**.
4. Run `npm run paystack:check`. It validates the settings and makes one harmless read-only call. It never prints a secret.
5. `git check-ignore -v .env` must print a rule. Before every commit: `git diff --cached | grep -E "sk_(test|live)_|whsec_"` must print nothing.
6. If a key is ever pasted anywhere by accident, roll it in the dashboard immediately.

To go back to the fake checkout at any time: `PAYMENT_MODE=mock` (development only).

## 2. Webhook URL (needed only for webhook testing)
Paystack must reach your server over public HTTPS. Use a tunnel (e.g. cloudflared/ngrok) to your local API port and set the **test**
webhook URL to `https://<tunnel-host>/api/payments/webhook`. Without a webhook, the checkout return page still settles payments
(server-side verify); the webhook is the safety net for a closed browser tab.

## 3. Genuine sandbox checklist (tick each before trusting it)
Use only Paystack's official *test payment* cards/banks (see the Test Payments page in Paystack's docs).
- [ ] `npm run paystack:check` is all ✓.
- [ ] Client accepts a quotation → **Pay deposit** → hosted Paystack checkout opens; amount equals the 70% deposit.
- [ ] Complete a test payment → return page shows "Confirmed" → project welcome unlocks. In Paystack's dashboard the transaction shows
      metadata (quotation id, payment kind, enquiry ref).
- [ ] Admin → open `/api/admin/payments/diagnostics` (while signed in as admin). **Recent events** lists the webhook with
      `signature_scheme: v1` and `outcome: paid`.
- [ ] If instead **recent_rejected_deliveries** shows reason `legacy_signature_only_and_disabled`, Paystack is still sending only the old
      header: do **not** guess — read Paystack's current webhook page and tell me what the delivered headers are.
- [ ] If rejected with `mismatch`: the signing-secret value or the v1 format differs from what is implemented — see the note below.
- [ ] Abandon a checkout (close the page) → nothing is marked paid; retry reuses/refreshes the link.
- [ ] Use a failing test card → payment shows *failed*, no project.
- [ ] Only after `v1` deliveries are confirmed: leave legacy disabled (it already is). Never enable legacy "just in case".

### Which header is checked
Paystack signs each webhook twice while your account still has an API secret key: `Paystack-Signature` (keyed with the `whsec_` signing
secret, with a timestamp) and the older `X-Paystack-Signature` (keyed with the API secret key). Creston uses `Paystack-Signature` whenever it
is present; a valid old header can never rescue an invalid new one. The old header is used only when the new one is absent **and**
`PAYSTACK_ACCEPT_LEGACY_SIGNATURE=true`. If deliveries are rejected with `legacy_signature_only_and_disabled`, generate a signing secret in the
dashboard instead of turning that on. Any key ID Paystack names in `v1=key_id:signature` is accepted, and an unreadable `v1` entry is skipped
as long as a readable one remains; the signature must still match.

**Diagnostics** (`/api/admin/payments/diagnostics`, admin only): `key_type` (test or LIVE), `webhook_secret_format` (`whsec`, `unexpected`
or `none`; never the value), `previous_webhook_secret_configured`, and for each rejected delivery the reason, the signature header names,
the key IDs it named, the clock difference for `stale`, and how many entries were unreadable. Rejections are kept in the app process's memory
(`rejected_deliveries_scope`): a restart empties the list, and each app process keeps its own.

### Known limitation to confirm
Paystack's docs site could not be fetched automatically while this was built. The `Paystack-Signature: t=…,v1=…` scheme
(HMAC-SHA512 over `timestamp.rawBody`, keyed with the `whsec_` secret, ±300 s) was implemented from the documentation excerpts available,
and each `v1` value is searched for a 128-hex-character signature so key-id prefixes don't matter. Step 3 above is the proof.

## 3b. Controlled end-to-end verification (the ten questions)
Nothing in this procedure can be done by the developer on your behalf: it needs your Paystack **test** keys, a **public HTTPS** staging
URL and your Paystack dashboard. The app records evidence as it happens; you read it back from one admin-only, read-only page:

`GET /api/admin/payments/sandbox-report` (signed in as admin; add `?reference=PAY-…` for one payment).
Each check is **true** (evidence recorded), **false** (evidence contradicts) or **null** (not demonstrated yet). It cannot create or change
anything, so it cannot fabricate a pass. A payment is only "complete" when all ten are true.

| # | Question | How you demonstrate it |
|---|---|---|
| 1 | A quotation can be accepted | Client accepts the issued quotation and agreement |
| 2 | The deposit is exactly 70% | The quotation shows deposit = floor(total × 70%); the report compares it with the payment |
| 3 | Checkout is initialised with Paystack | Click **Pay deposit**; the browser must land on `checkout.paystack.com` (the report refuses any other host) |
| 4 | A sandbox transaction completes | Pay with an official Paystack **test** card/bank |
| 5 | The server verifies it independently | Automatic: the app calls Paystack's verify API before marking anything paid |
| 6 | The webhook signature is valid on a real event | Set the webhook URL (§2). The report shows `schemes seen: v1`. If it shows rejections instead, see the checklist above — do not guess |
| 7 | Payment ↔ correct quotation and amount | Automatic; the report compares metadata, quotation and ledger amount |
| 8 | Duplicate delivery does not settle twice | In the Paystack dashboard open the transaction's webhook log and **resend** the event; the report then shows the duplicate absorbed |
| 9 | Payment, quotation and project update | Automatic: payment `paid` + receipt, enquiry `deposit_paid`, project created |
| 10 | Notifications are queued | Automatic: one client receipt + administrator alerts appear in Admin → Outbox (they are *queued*; they only become *delivered* once Resend accepts them) |

**What to configure (once):** in Paystack (Test mode) → Settings → API Keys & Webhooks: copy the **test** secret key and the webhook signing
secret into your server's environment as `PAYSTACK_SECRET_KEY` and `PAYSTACK_WEBHOOK_SECRET` (never in chat or Git), and set the webhook URL
to `https://<your-staging-domain>/api/payments/webhook`. Keep `PAYMENT_MODE=paystack`; live keys are refused.

**Status today:** the whole flow is integration-tested against a *local fake* of Paystack. A real sandbox transaction has **not** been run,
so steps 3, 4 and 6 are unproven against the real provider until you do this.

## 4. What is protected
Server-held amounts; provider verification of every settlement (reference, status, amount, currency); signed + timestamped webhooks
stored durably before acknowledgement and retried on failure; one open checkout per quotation+kind; failed/abandoned states; money for
a superseded/duplicate payment goes to `needs_review` (never silently applied); deposit locked at 70% with an audited override;
database triggers tying every payment to one accepted quotation and its exact `deposit_kobo`.
