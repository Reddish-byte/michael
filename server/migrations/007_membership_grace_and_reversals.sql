-- 007: membership renewal grace period, billing-date alignment, and refund / chargeback (dispute) records.
-- Additive only: new columns (nullable or with defaults), four new tables (membership_payment_adjustments, webhook_event_attempts,
-- job_leases, job_runs), new indexes, one widened CHECK and one new CHECK on the token ledger. No existing row is changed or
-- deleted; payment and ledger history is never rewritten. Project deposits (the `payments` table) are untouched.
-- Safe on PostgreSQL 13+ (no generated columns, no MERGE, gen_random_uuid() is core since 13).

-- Grace period: a running (active / attention) subscription keeps its benefits until grace_until, at most 72 hours after
-- paid_through. Set only when a paid period is recorded or aligned; set back to paid_through (no grace) when a period is
-- revoked by a refund or a lost chargeback. NULL on older rows means paid_through + 72 hours (computed, never stored).
alter table membership_subscriptions add column if not exists grace_until timestamptz;
-- The billing day the monthly periods are counted from (follows Paystack's own date once it is known).
alter table membership_subscriptions add column if not exists billing_anchor timestamptz;
-- Paid time given back after a chargeback was decided in Creston's favour (the suspended days). Creston's periods then run this
-- far ahead of Paystack's billing dates; Paystack's own schedule is never changed. Only ever increases.
alter table membership_subscriptions add column if not exists compensation_seconds bigint not null default 0;
alter table membership_subscriptions add column if not exists suspension_compensated_to timestamptz;
-- Stopping renewals at Paystack after a full refund or a lost chargeback. "requested" is Creston's decision; "confirmed" is set
-- only after Paystack itself reports the subscription as no longer renewing. Failures are retried by the membership job.
alter table membership_subscriptions add column if not exists renewal_stop_requested_at timestamptz;
alter table membership_subscriptions add column if not exists renewal_stop_reason text;
alter table membership_subscriptions add column if not exists renewal_stop_confirmed_at timestamptz;
alter table membership_subscriptions add column if not exists renewal_stop_attempts integer not null default 0;
alter table membership_subscriptions add column if not exists renewal_stop_last_error text;
alter table membership_subscriptions add column if not exists renewal_stop_next_attempt_at timestamptz;
alter table membership_subscriptions add column if not exists renewal_stop_blocked boolean not null default false;  -- needs an administrator (never retried)
-- Short claim taken by whichever process (webhook, job, administrator) is talking to Paystack about this stop right now, so two
-- attempts never run at once and a late failure can never overwrite a confirmation.
alter table membership_subscriptions add column if not exists renewal_stop_claimed_until timestamptz;
create index if not exists membership_subscriptions_stop_idx on membership_subscriptions (renewal_stop_next_attempt_at)
  where renewal_stop_requested_at is not null and renewal_stop_confirmed_at is null;

-- Per payment: how much Paystack has refunded (processed refunds only), and when that period's benefits were revoked
-- (a full refund or a lost chargeback). A payment's status stays 'paid': the original record is history and is kept.
alter table membership_payments add column if not exists refunded_kobo bigint not null default 0;
alter table membership_payments add column if not exists benefits_revoked_at timestamptz;
alter table membership_payments add column if not exists benefits_revoked_reason text;
alter table membership_payments drop constraint if exists membership_payments_refunded_check;
alter table membership_payments add constraint membership_payments_refunded_check check (refunded_kobo >= 0);

-- One row per Paystack refund or dispute of a membership payment. Refunds and disputes are modelled separately:
--   refund:  pending → processing → processed (money returned) | failed (refund did not happen)
--   dispute: open (benefits suspended) → unresolved (Paystack reports it resolved: still suspended until an administrator records
--            the outcome from the Paystack dashboard) → won (payment stands, benefits restored with the suspended days given back)
--            | lost (the payment went back to the customer, period revoked). Creston never infers won / lost from Paystack's
--            "resolution" field by itself.
create table if not exists membership_payment_adjustments (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('refund','dispute')),
  provider_ref text not null,                       -- Paystack refund id or dispute id
  payment_id uuid not null references membership_payments(id),
  user_id uuid not null references users(id),
  subscription_id uuid not null references membership_subscriptions(id),
  status text not null,
  amount_kobo bigint not null default 0 check (amount_kobo >= 0),
  currency text not null default 'NGN',
  provider_status text,                             -- Paystack's own status / resolution strings, for diagnostics
  resolution text,
  tokens_reversed integer not null default 0 check (tokens_reversed >= 0),
  token_shortfall integer not null default 0 check (token_shortfall >= 0),  -- tokens from the period already spent (never taken below zero)
  needs_review boolean not null default false,
  review_reason text,
  reviewed_at timestamptz, reviewed_by uuid references users(id), review_note text,
  resolved_at timestamptz,
  suspended_at timestamptz,                         -- disputes: when paid benefits were suspended
  restored_at timestamptz,                          -- disputes won: when they were restored
  compensation_seconds bigint not null default 0 check (compensation_seconds >= 0),
  outcome_source text check (outcome_source in ('paystack','admin')),
  outcome_set_by uuid references users(id), outcome_note text,
  reopened_count integer not null default 0 check (reopened_count >= 0),  -- disputes: times Paystack reported it open again after it was recorded as won
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint membership_adjustment_status_check check (
    (kind = 'refund' and status in ('pending','processing','processed','failed')) or
    (kind = 'dispute' and status in ('open','won','lost','unresolved')))
);
-- A redelivered or repeated refund / dispute event can never create a second record.
create unique index if not exists membership_adjustments_once on membership_payment_adjustments (kind, provider_ref);
create index if not exists membership_adjustments_payment_idx on membership_payment_adjustments (payment_id);
create index if not exists membership_adjustments_sub_idx on membership_payment_adjustments (subscription_id, kind, status);

-- Token ledger: a revoked period is undone with a compensating 'payment_reversal' row linked to the refund / dispute record.
-- Original credits and spends are never edited or deleted (the 005 trigger still forbids it).
alter table change_token_ledger add column if not exists membership_adjustment_id uuid references membership_payment_adjustments(id);
alter table change_token_ledger drop constraint if exists change_token_ledger_reason_check;
alter table change_token_ledger add constraint change_token_ledger_reason_check
  check (reason in ('monthly_refill','admin_grant','admin_revoke','spend','refund','subscription_payment','payment_reversal'));
alter table change_token_ledger drop constraint if exists change_token_ledger_adjustment_link_check;
alter table change_token_ledger add constraint change_token_ledger_adjustment_link_check
  check ((reason = 'payment_reversal') = (membership_adjustment_id is not null));
-- At most one reversal per refund / dispute record.
create unique index if not exists change_token_reversal_once on change_token_ledger (membership_adjustment_id) where reason = 'payment_reversal';

-- Every processing attempt of a stored webhook (refunds, disputes, renewals, deposits): outcome or error. Kept as history.
create table if not exists webhook_event_attempts (
  id bigserial primary key,
  webhook_event_id uuid not null references webhook_events(id),
  attempt integer not null,
  outcome text, error text,
  at timestamptz not null default now()
);
create index if not exists webhook_event_attempts_event_idx on webhook_event_attempts (webhook_event_id, attempt);

-- Scheduled jobs (membership reconciliation). A lease row stops two runs overlapping (several app processes, or the cron URL and
-- the in-process timer at once); each run is recorded so the admin page can show whether the job is actually running.
create table if not exists job_leases (name text primary key, holder text, locked_until timestamptz);
create table if not exists job_runs (
  id bigserial primary key,
  name text not null,
  trigger text not null,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  outcome jsonb,
  error text
);
create index if not exists job_runs_name_idx on job_runs (name, started_at desc);
