# Privacy policy, terms of service and refund policy — proposal

**Status: not implemented.** The site has no privacy policy, terms of service or refund policy. This document records what the code
actually does with personal data (the facts the policies must describe), and proposes how to add the pages. The wording of the
policies themselves must be written or approved by a qualified Nigerian lawyer; nothing here is legal advice.

## Why they are needed before a public launch

- **Data protection.** Creston collects personal data from Nigerian clients (and possibly others). The Nigeria Data Protection Act 2023
  expects a clear privacy notice: what is collected, why, the lawful basis, who receives it, transfers outside Nigeria, retention, and
  how people exercise their rights. Counsel should also confirm whether registration with the data protection regulator applies.
- **Payments.** Paystack normally reviews a business website before activating live payments, and expects terms, a refund policy and
  contact details to be published. (Live payments stay disabled in this build; this is a prerequisite for enabling them later.)
- **Consistency.** The project agreement (`server/seed.ts`, clause 11) already says the deposit is non-refundable once work has commenced
  except where the Studio fails to deliver. The public refund policy must say the same thing.

## What the code collects and where it goes (facts for the privacy policy)

| Data | Where it comes from | Stored | Shared with |
|---|---|---|---|
| Email address, name, business, phone, country | sign-in and profile | `users`, `client_profiles` | Resend (email delivery) |
| Sign-in codes and links | sign-in | hashes only, deleted after 1 day | Resend (the email itself) |
| Session: IP address, browser user agent | every sign-in | `sessions`, removed 1 day after the 14-day expiry | — |
| Enquiry answers, clarifications, messages, revision requests | the client portal | database, kept with the project | Google Gemini **only if AI is enabled** (it is off for launch) |
| Uploaded files | the client portal | private Cloudflare R2 bucket | Cloudflare (storage); ClamAV scanner if configured |
| Quotation acceptance: typed name, IP, user agent, time | acceptance | `acceptances` — append-only, cannot be edited or deleted | — |
| Payments: amount, reference, status | checkout | `payments`, `payment_transactions` | Paystack (card details go to Paystack only; Creston never sees them) |
| Audit trail of actions | all significant actions | `audit_logs` — append-only | — |
| Google account email/name | only if Google sign-in is enabled | `users` | Google (verification) |

**Cookies:** one strictly necessary session cookie (`__Host-cs_session`, 14 days). No analytics, advertising or third-party scripts
(the content security policy blocks them), so no cookie-consent banner is needed for the current site — counsel to confirm.

**Transfers outside Nigeria:** Resend, Cloudflare R2 and the managed PostgreSQL provider (e.g. Neon or Supabase) store or process data
abroad. The policy must name these and the basis for the transfer.

**Gaps the policy must account for (or that need building):**
- There is no self-service account deletion or data export. Requests must be handled manually by the administrator, by email.
- Acceptances, payment records and the audit log are deliberately undeletable (they are the contractual and financial record). The
  policy should state this retention reason and period.
- No retention period is enforced for enquiries, messages or files after a project ends.

## Proposed implementation (small; no redesign)

1. **Three static pages** at `/privacy`, `/terms` and `/refunds`, using the existing page layout and typography (the same plain
   `page` style as the client portal). Content kept in one file (`src/pages/Legal.tsx`) with a version date at the top of each page.
2. **Links** in the existing portfolio footer, on the sign-in page, and on the quotation/checkout pages.
3. **Notice at sign-in:** one line under the sign-in button — "By continuing you agree to the Terms and acknowledge the Privacy Policy."
4. **At quotation acceptance:** add the terms and refund policy links next to the existing acceptance statement, and record the policy
   version in the acceptance statement text (no schema change needed, since the statement is already stored).
5. **Contact details** (business name, address, email, phone) on the terms page, as Paystack expects.
6. **Tests:** the pages render, the links exist on the sign-in and checkout pages, and the acceptance statement includes the policy version.

**What I need from you:** the business's legal name and address, a contact email for privacy requests, the refund terms you want
(confirmed with counsel), and the lawyer-approved text — or approval for me to draft plain-language placeholders, clearly marked
"DRAFT — NOT LEGAL ADVICE", for counsel to edit.
