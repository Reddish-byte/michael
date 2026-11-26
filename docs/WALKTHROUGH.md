# Walkthrough — Creston from the inside out

## 0. Start it
```
npm install
cp .env.example .env
#   ADMIN_EMAILS=you@example.com   ← the email you will use as admin
#   PAYMENT_MODE=mock              ← fake checkout, local only
npm run dev
```
Open **http://localhost:5173** (use `localhost`, not `127.0.0.1` — the origin guard blocks the latter on writes).
No mail provider is configured locally, so every **sign-in code appears in a yellow “Development mode” box** on the sign-in screen
(and in Admin → Outbox). Use two browser profiles (or one normal + one private window) — one for the **client**, one for the **admin**.

## A. As a CLIENT
1. **Portfolio** `/` — watch the opening: darkness → light → the dot traces MICHAEL → tagline → buttons → nav. Move the mouse (light trail). Scroll: *What I build* (pinned horizontal on desktop, swipe on phone) → *Selected work*: drag/swipe or ←/→ the 3D slabs, hover to tilt, **Open project** for the expanded view → *Built to be trusted* → *The lab* (tracing variants; **Replay**).
2. Press **Start a project** → pick a type (e.g. **E-commerce**).
3. **Sign in** — type any email (e.g. `client@test.com`) → *Email me a code* → type the 6 digits shown in the yellow box (or click the magic link there).
4. **Private welcome** (shown once, right after registration) — explains the 4-step process. Press **Begin an enquiry**.
5. **Questionnaire** (one question per screen, autosaves — watch “Saved ✓”):
   - Intro: name, business, working title.
   - Buttons for answers; single-choice auto-advances. Every question also has **Other — I’ll describe it**, **I’m not sure**, **＋ Add a note**; optional ones have **Skip**.
   - Conditional: choose *Payments → Yes* and a “Which payment methods?” question appears; e-commerce gets inventory/shipping questions, real estate gets listings/agents, custom software gets roles/permissions.
   - **＋ Custom requirements** (bottom right) is always available.
   - **Back** or tap any answer on the review screen to edit earlier answers.
6. **Files** step — drag/drop or Choose files; pick a category chip first; watch progress. (Try a `.exe` or a renamed text file → rejected.)
7. **Review** → **Submit enquiry**. You land on the status page (timeline). You can still add files.
8. *(after admin steps B1–B5)* **Notification bell** → “A few questions about…”. Open the enquiry → answer → **Send answer**.
9. *(after admin issues the quote)* **Review quotation**: scope, line items, discount, total, **deposit 70% / balance 30%**, milestones, agreement text. Tick the box, **type your full name**, **Accept & continue**.
10. **Pay deposit** → (mock) “Simulate successful payment”. With real Paystack you’d be on Paystack’s page. The return page **verifies on the server** before unlocking anything.
11. **“It begins now.”** — personalised post-payment welcome (name, project, reference, receipt). **Enter your project**.
12. **Project portal** tabs: *Overview* (progress, money) · *Milestones* · *Messages* (two-way, attachments) · *Assets* (deliverables to download; upload more) · *Payments* (receipts, balance) · *Agreements* (signed record) · *Revisions* — type “Please add WhatsApp integration and 2 new pages” → **Send request**.
13. **Account** — profile, payment history, **Sign out of all devices**.

## B. As the ADMIN
Sign in at `/auth` with the email in `ADMIN_EMAILS` → you land in the **Command centre**.
1. **Dashboard** — counters (new, under review, clarifications, pending/issued quotes, awaiting payment, deposits, active projects, unread messages), revenue, outstanding balances, latest enquiries.
2. **Enquiries** — search by ref/client/business; filter by status/type. Open the new one.
3. **Workspace → Client & answers** — client details, every original answer, custom requirements, files (note the “NOT malware-scanned” label unless ClamAV is configured). Press **Start review**.
4. **Analysis** — summary, overall complexity, **Requirements split into Confirmed / Inferred / Missing / Not required**, 8 complexity dimensions each with reasoning (override a score → **Save override as new version**; history is kept), risks & conflicts, optional opportunities (clearly *not scope*), architecture, the **technical brief** (**Copy as Markdown**), assessment history, **Re-run**. Banner tells you if AI is off (rules-only).
5. **Clarifications** — suggested questions are *drafts*. Edit wording, **Approve**, **Dismiss**, or add your own → **Send approved questions to client** (status → Awaiting clarification). When the client answers, status returns to Under review and a **new assessment version** is created automatically.
6. **Pricing** — engine preview from **confirmed** requirements + your catalogue: lines, complexity adjustment, deposit/balance, **effort estimate (separate from price)**, **“No catalogue price for…”** warnings, assumptions (inferred items are never priced). **Create draft quotation**.
7. **Quotation** — edit title/description/scope/deliverables/milestones, line items (qty, unit ₦, effort), custom lines, discount, deposit %, timeline. **Save & approve** (freezes it) → read the **amber warning that the agreement isn’t legally reviewed**, tick the acknowledgement → **Issue to client** (snapshots the agreement + hash, emails the client). Issued quotations can’t be edited — use **Create new version**.
8. After the client accepts you’ll see **Accepted by … (time, IP)**. After payment: **Payments & project** tab shows the verified deposit and receipt; the project already exists.
9. **Commence project** (top of workspace) — only enabled when the agreement is accepted **and** the deposit is verified. Milestones get dates.
10. **Open project space** — **Studio controls** (commence, awaiting feedback, completed, actual effort), milestone status + progress notes (clients are notified), add milestones, upload **deliverables**, reply in **Messages**, handle **Revisions**: the detected scope change shows new features/pages with an estimate → **Draft change quotation** → edit/approve/issue like any quotation; the client accepts and pays it separately.
11. **Pricing** (left nav) — set *your real rates* (everything is seed placeholder), rules (deposit %, included pages, complexity %, effort multipliers). **Agreement** — edit clauses (`[COUNSEL TO CONFIRM]` items), choose review status, **Save as new version**. **Insights** — conversion, acceptance, average value, categories, budgets, estimated-vs-actual effort, common scope changes. **Outbox** — every email sent.

## C. Things to try that should be refused
- Open a client enquiry URL while signed in as a different client → *Not found*.
- As a client, open `/admin` → redirected; call any `/api/admin/*` → 403.
- Edit an issued quotation → blocked (API and database).
- Hit the payment return URL without paying → stays pending.
- Upload a renamed `.exe`/`.png` mismatch → rejected.
- Enable *reduce motion* in your OS → the portfolio renders instantly with no tracing animation.

## D. Using real services
`PAYMENT_MODE=paystack` + `PAYSTACK_SECRET_KEY=sk_test_…`; expose the API (e.g. a tunnel) and set Paystack’s webhook to `https://<host>/api/payments/webhook`. Add `RESEND_API_KEY`, `ANTHROPIC_API_KEY`, `GOOGLE_CLIENT_ID` as needed (see README).
