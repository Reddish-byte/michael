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

### Known limitation to confirm
Paystack's docs site could not be fetched automatically while this was built. The `Paystack-Signature: t=…,v1=…` scheme
(HMAC-SHA512 over `timestamp.rawBody`, keyed with the `whsec_` secret, ±300 s) was implemented from the documentation excerpts available,
and each `v1` value is searched for a 128-hex-character signature so key-id prefixes don't matter. Step 3 above is the proof.

## 4. What is protected
Server-held amounts; provider verification of every settlement (reference, status, amount, currency); signed + timestamped webhooks
stored durably before acknowledgement and retried on failure; one open checkout per quotation+kind; failed/abandoned states; money for
a superseded/duplicate payment goes to `needs_review` (never silently applied); deposit locked at 70% with an audited override;
database triggers tying every payment to one accepted quotation and its exact `deposit_kobo`.
