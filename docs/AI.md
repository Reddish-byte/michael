# AI in Creston — internal assessment, controls and verification

**Status in one paragraph.** Creston has one AI feature: the **internal enquiry assessment** that helps *you* (the administrator) review new enquiries. It is advisory, always has a rules-based fallback, and is protected by a central Google Gemini client, a persistent usage ledger, daily token and per-account limits, and kill switches. **The provider is Google Gemini; no real Gemini request has been made or verified yet** — every automated test uses a stand-in for the provider. Customer-facing AI is **not built and is switched off**. (An earlier version of this phase targeted Anthropic; that code has been removed and there is no Anthropic fallback.)

## 1. What the AI does (and does not do)
- When a customer submits an enquiry, answers their clarifications, or an administrator presses **Re-run**, the server builds a *rules-based* assessment (always) and, if AI is available and within limits, asks the model for a second opinion.
- The model returns a strict JSON assessment: summary, technical brief, risks, optional opportunities, recommended architecture, up to 6 *suggested* clarification questions (drafts the administrator must approve), and complexity scores.
- **It never sets a price, approves scope, or changes a status.** Its complexity scores may move the rules score by at most ±1 per dimension; the administrator sees both, can override, and approves every quotation. Because complexity feeds the pricing engine's complexity adjustment, AI can nudge a price *indirectly* — this is by design, visible and overridable.
- Assessments are versioned and immutable (database triggers). A re-run creates a new version.

Where it lives: `server/lib/ai.ts` (prompt, schema, `callModel`), `server/lib/gemini.ts` (the Gemini client), `server/lib/aiUsage.ts` (ledger and limits), `server/lib/assess.ts` (the workflow), `shared/analysis.ts` + `shared/requirements.ts` (the rules engine), and the Analysis tab in `src/pages/admin/Workspace.tsx`.

## 2. Provider, endpoint and model (from Google's published documentation, read 2026-11-30)
| Item | Value |
|---|---|
| Endpoint | `POST https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent` (the model id is validated as `gemini-…` before it is placed in the path) |
| Authentication | `x-goog-api-key: <key>` request header. The key is **never** put in a URL (URLs get logged) |
| Request | `systemInstruction`, `contents` (one user turn), `generationConfig.maxOutputTokens` = 6000, `generationConfig.responseMimeType = application/json`. No temperature/top-p (Google says to keep Gemini 3 defaults and the newest models ignore them) |
| Success | `candidates[0].finishReason = STOP`, text in `candidates[0].content.parts[].text` (parts flagged `thought` are ignored), `usageMetadata`, `modelVersion`, `responseId` |
| Errors | `{ "error": { "code", "message", "status", "details": [...] } }`; `details` may include `ErrorInfo.reason`, `QuotaFailure.violations[].quotaId` and `RetryInfo.retryDelay` |

**Why `generateContent` and not the newer Interactions API.** Google's documentation recommends the Interactions API for new projects but states that `generateContent` "remains fully supported". Creston makes one stateless call and needs a stable, documented response shape (`finishReason`, `usageMetadata`); `generateContent` provides exactly that, while the Interactions API needs a pinned revision header I cannot check without a live call. Revisit this when you do the first real verification; it is a contained change inside `server/lib/gemini.ts`.

**Default model: `gemini-3.5-flash-lite`.** Reasons (all from Google's models and pricing pages):
- **Stable** (not preview) and listed for text generation with structured/JSON output.
- **Cheapest of the stable text models:** $0.30 per million input tokens and $2.50 per million output tokens on the paid tier (thinking tokens are billed as output).
- **Thinking is on at the "minimal" level by default**, so reasoning does not consume the 6,000-token output cap. `maxOutputTokens` covers thinking *and* the answer; a model that thinks heavily can run out of room and return a truncated (rejected) answer.
- Low latency, 1M-token context (our prompts are a few thousand tokens).

**Higher-quality alternative: `gemini-3.8-flash`** (Stable, "most intelligent Flash model"). Set `AI_MODEL=gemini-3.8-flash` if Flash-Lite's assessments are not good enough. Costs more ($0.75 in / $3.75 out per million tokens until 2026-12-31; **$1.50 / $7.50 from 2027-01-01**), cannot use `minimal` thinking, and may think longer, so watch for `truncated` failures in the ledger. At the default 300,000-token daily budget even the dearer model costs a few dollars per day at most; I have not set any pricing assumptions in code — **check Google's pricing page yourself**. The first real check (`npm run ai:check`) uses whatever `AI_MODEL` is set to.

## 3. Configuration (names only — values go in your environment, never in Git or chat)
| Variable | Default | Meaning |
|---|---|---|
| `GEMINI_API_KEY` | none | Server-side only. Without it the rules engine produces every assessment; the app starts and works normally. Only this name is read (a stray `GOOGLE_API_KEY` is ignored). |
| `AI_ENABLED` | on when a key exists | Master switch. `false`/`0`/`no`/`off` turns every Gemini call off. An unrecognised value is treated as **off**. |
| `AI_MODEL` | `gemini-3.5-flash-lite` | Must be a `gemini-…` id (production refuses to start otherwise, so a leftover non-Gemini id cannot be sent). |
| `AI_TIMEOUT_MS` | `45000` | Hard timeout per request attempt (100–300000). |
| `AI_DAILY_TOKEN_BUDGET` | `300000` | Input + output (including thinking) tokens allowed per **UTC day across all AI calls**. `0` = no AI calls at all. A modest safety ceiling, not a target. |
| `AI_USER_DAILY_ASSESSMENTS` | `5` | Automatic AI assessments one customer account can trigger per UTC day (submit and clarification re-runs). Administrator re-runs are exempt from this (but not from the budget). |
| `CUSTOMER_AI_ENABLED` | — | **Has no effect.** Customer-facing AI does not exist; the code ignores this setting and a production server **refuses to start** if it is set to true. |

Production refuses to start on *wrong* AI settings (invalid `AI_ENABLED`, a non-Gemini `AI_MODEL`, bad budget or limit values) but never on a *missing* key or missing AI settings.

## 4. Behaviour and error handling
The client (`server/lib/gemini.ts`) classifies every failure, retries only what can succeed (at most 2 attempts), and never includes the key or the provider's message text in an error, log or the ledger.

| Situation | What happens |
|---|---|
| 200, `finishReason = STOP`, valid JSON | Used. Tokens recorded. |
| `finishReason = MAX_TOKENS` or `CONTINUATION` (truncated) | **Failure** — never treated as a complete assessment, not retried. Falls back to rules. |
| `SAFETY` / `RECITATION` / `BLOCKLIST` / `PROHIBITED_CONTENT` / `SPII` / `LANGUAGE`, or the prompt refused (`promptFeedback.blockReason`) | `content_blocked`, permanent, not retried. Partial text is never used. |
| `OTHER`, `MALFORMED_RESPONSE`, missing or unknown `finishReason` | `unexpected_stop`, not retried. |
| No candidates / empty text / not JSON / schema violation | Failed attempt (billed if usage was reported, so those tokens are counted), one retry, then fall back. The schema is **not** loosened. |
| 400 invalid request, 404 model, 413 | Permanent, not retried. 400 `FAILED_PRECONDITION`, billing wording, and 402 are `billing`. |
| 401 / 403, and Google's HTTP 400 with `API_KEY_INVALID` | `auth` — permanent, not retried. 403 can also mean the project is restricted or needs verification. |
| 429 for a **per-day** quota (`quotaId` containing `PerDay`, or daily-quota wording) | `quota_exhausted` — permanent, not retried. |
| 429 per-minute / spend-rate limit (and any unlabelled 429) | Waits `Retry-After` or the error's `retryDelay` (if ≤ 20 s) then retries once; if it asks for longer we do **not** hold the request open — fall back to rules at once. |
| 503 overloaded / 500 / 502 | One retry after a short pause (or the provider's delay). 504 / 408 are retryable timeouts. |
| Timeout / network failure | One retry. A timed-out attempt may still have been billed, so its reserved tokens stay counted. |
| Daily budget or per-account limit reached | **No request is made.** Rules-based assessment, a `blocked` ledger row, and a clear note. |
| AI off or no key | No request. Rules-based assessment with an explanatory note. |

Google's retry guidance (exponential backoff with jitter, retry only 429/408/5xx, never 400/402/403, bounded attempts) is followed except that there is no jitter: with a single retry per request and a small, single-server workload it adds nothing. In every fallback the stored assessment is labelled **Rules-based**, the note explains why, and the ledger row is flagged `fallback_used`. An assessment is never labelled AI unless a validated model answer was merged.

## 5. The usage ledger (`ai_usage`) and token accounting
One row per request **attempt**, plus a row for every request refused by a limit. Columns: feature, trigger (`submit` / `clarification` / `admin_rerun` / `ai_check`), user id the usage is charged to, enquiry id, assessment id, provider (`gemini`), requested and served model (`modelVersion`), prompt version (a fingerprint of the system prompt), attempt, status (`ok`, `error`, `timeout`, `rate_limited`, `overloaded`, `blocked`), error class, HTTP status, input/output tokens, tokens counted against the budget, `cached`, `fallback_used`, duration and the provider's `responseId`.
**Never stored:** the API key, prompts, responses, or customer documents. It is administrator-only: `GET /api/admin/ai/status` and `GET /api/admin/ai/usage` (customers get 403; no customer route returns any AI or ledger field — this is tested).

**What is counted.** Only numbers Gemini reported in `usageMetadata`:
- input = `promptTokenCount` (it already includes cached content, so `cachedContentTokenCount` is *not* added again; it only sets the `cached` flag);
- output = `candidatesTokenCount` + `thoughtsTokenCount` (thinking tokens are billed as output). Gemini omits zero-valued fields, so a missing output count is 0; if its own `totalTokenCount` is larger than the parts, the difference is attributed to output, never less than reported;
- a missing `promptTokenCount` means usage is **unknown**: the columns are stored NULL (nothing is invented).

**Reservation and reconciliation.** Before a call, a generous worst-case estimate (prompt length ÷ 3 plus the 6,000-token output cap) is *reserved* against the budget; when the response arrives it is replaced by the real count. Plain HTTP rejections (401, 429, 5xx…) were not processed and count nothing. A *failed but billed* answer (invalid JSON, schema violation, truncation, content block) counts the tokens Google reported. Timeouts and dropped connections keep the reservation (cost unknown), and so does an HTTP 200 that carries no usage data.

**Limits are persistent and race-free.** They are computed from the database for the current UTC day (so they survive restarts and apply across instances), and each reservation happens inside a transaction holding a PostgreSQL advisory lock, so parallel requests cannot all pass the check and overspend. Tested with 20 simultaneous reservations against a budget that fits 3 (exactly 3 succeed).
Also set a **spend cap** on the Google project that owns the key (Google AI Studio → billing / spend settings; check the current options on Google's billing page) — it is the hard backstop that does not depend on this application. Google also applies its own per-project rate limits and usage-tier spend limits (`429 RESOURCE_EXHAUSTED`).

## 6. What is sent to Google — and the free-tier warning
For each assessment: the project category, the question text with the customer's selected answers, free-text answers and notes, their custom requirements, the derived requirement labels, the rule-based scores, and the **names, categories and descriptions of uploaded files** (not their contents). **Not sent:** name, email, phone, business name, account ids, payment details, file contents. Free text and file names can still contain personal data the customer typed. **There is currently no privacy notice or consent step telling customers this** — add one before real clients use the AI path (get legal advice on your obligations, including cross-border transfer rules).

> **Important — use a paid-tier project.** Google's pricing page states that on the **free tier, prompts and responses are "used to improve our products"**, and that on the paid tier they are not. Customer enquiries are confidential. **Only put a key from a paid-tier (billing-enabled) Google AI Studio project into a server that handles real customer enquiries.** A free-tier key is acceptable only for the synthetic check below. Confirm the data-use terms for your own project on Google's terms page before real use.

## 7. How to verify the integration yourself (one real request)
1. In Google AI Studio, create a key in a project you are comfortable spending from; prefer a **paid-tier project with a spend cap**. (The synthetic check sends no customer data, so a free-tier key would work for it, but the real server must use a paid-tier key — see the warning above.)
2. Put the key in your local `.env` as `GEMINI_API_KEY=…` (never in chat or Git).
3. Run `npm run ai:check` — it explains what it will do and exits without any request.
4. Run `npm run ai:check -- --yes`. It makes **one** request (two at most if the first fails transiently; a request on a paid project may incur a small charge) on an invented "Example Bakery" enquiry, using a throw-away in-memory database — never `DATABASE_URL` or real data. Output is capped at 6,000 tokens per request. It checks that the model answered, the JSON passed the strict schema, the assessment was stored with `source = ai`, token usage was captured, and the ledger row is linked and carries the prompt version. It prints the model, tokens, duration and Google's response id, never the key.
5. Exit code 0 = verified for that model and key. This proves the happy path; it does not exercise rate-limit, overload or quota errors (those are covered by protocol-level tests only).
Until you have done this, treat the AI path as **unverified**: the application is safe without it. Specifically unverified: that the request/response shapes above match what the live API returns for your chosen model, that JSON mode plus our prompt reliably produces schema-valid output, and that 6,000 output tokens (thinking included) are enough.

## 8. What remains unimplemented / unverified
- **Real Gemini verification** (above). Never performed by anyone.
- **Customer-facing AI** (Project Insights, quote explainer, chat, enquiry coach): not built, not approved, `CUSTOMER_AI_ENABLED` is inert.
- **Privacy notice / consent** for the internal assessment; a retention and erasure policy (`ai_assessments` is immutable by design).
- An administrator **usage dashboard** in the UI (the data and API exist: `/api/admin/ai/usage`).
- AI analysis of uploaded file contents, project messages or revision requests (the revision scope analysis is keyword rules, not AI).
- Gemini's `responseSchema`/structured output and context caching are not used; the model is asked for JSON (`responseMimeType`) and the reply is validated strictly with Zod.
- Cost conversion: tokens are tracked; money is not (prices change — compute from Google's pricing page).
- The abuse path "anyone can sign up and submit enquiries" is bounded by the per-account and daily limits, but account creation itself is still open.
