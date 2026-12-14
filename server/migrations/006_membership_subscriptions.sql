-- 006: monthly membership subscriptions billed by Paystack (Arc / Crest), on top of migration 005.
-- Additive only: two new tables, one new nullable column, and one widened CHECK on the token ledger. No existing row is
-- changed or deleted, and project deposits (the payments table) are untouched. Safe on PostgreSQL 13+.

-- One row per Paystack subscription (or per checkout that may become one). The member's tier and token balance stay in
-- `memberships` (005); this table records how the paid tier is billed.
create table if not exists membership_subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id),
  tier text not null check (tier in ('arc','crest')),
  -- pending: checkout started, not paid yet · active: renewing · non_renewing: cancelled, benefits until paid_through
  -- attention: a renewal charge failed · cancelled / completed: ended at Paystack · expired: never paid, or ended and lapsed
  status text not null default 'pending' check (status in ('pending','active','non_renewing','attention','cancelled','completed','expired')),
  plan_code text not null,
  amount_kobo bigint not null check (amount_kobo > 0),
  currency text not null default 'NGN',
  paystack_customer_code text,
  subscription_code text unique,
  -- Paystack's per-subscription token for enable/disable. Server-side only: never sent to a browser or shown to an admin.
  email_token text,
  current_period_start timestamptz,
  paid_through timestamptz,          -- benefits last until here (end of the last PAID period)
  next_payment_date timestamptz,     -- as reported by Paystack
  card_brand text, card_last4 text, card_exp_month text, card_exp_year text,  -- display only (no card numbers or authorization codes)
  card_expiring_at timestamptz,      -- set by subscription.expiring_cards
  last_failure_at timestamptz, last_failure_reason text,
  cancel_requested_at timestamptz,
  ended_at timestamptz,
  provider_status text,              -- Paystack's own status string, for diagnostics
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists membership_subscriptions_user_idx on membership_subscriptions (user_id, created_at desc);
create index if not exists membership_subscriptions_customer_idx on membership_subscriptions (paystack_customer_code, plan_code);
-- A member can have at most one subscription that is open or running at a time.
create unique index if not exists membership_subscriptions_one_live on membership_subscriptions (user_id)
  where status in ('pending','active','non_renewing','attention');

-- Every membership charge: the first payment and each monthly renewal. Money is recorded here, never in `payments`.
create table if not exists membership_payments (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id),
  subscription_id uuid not null references membership_subscriptions(id),
  kind text not null check (kind in ('initial','renewal')),
  tier text not null check (tier in ('arc','crest')),
  plan_code text not null,
  amount_kobo bigint not null check (amount_kobo > 0),
  currency text not null default 'NGN',
  status text not null default 'pending' check (status in ('pending','paid','failed','abandoned','needs_review')),
  reference text not null unique,
  provider_transaction_id text unique,   -- one row per Paystack transaction: a redelivered webhook can never record it twice
  authorization_url text,
  period_start timestamptz, period_end timestamptz,
  paid_at timestamptz,
  receipt_no text unique,
  failure_reason text,
  created_at timestamptz not null default now()
);
create index if not exists membership_payments_user_idx on membership_payments (user_id, created_at desc);
create index if not exists membership_payments_sub_idx on membership_payments (subscription_id, created_at desc);

-- Token ledger: a paid membership period credits tokens with reason 'subscription_payment', linked to the payment.
-- The 005 CHECK on `reason` is widened to allow it; every other rule of the ledger is unchanged.
alter table change_token_ledger add column if not exists membership_payment_id uuid references membership_payments(id);
alter table change_token_ledger drop constraint if exists change_token_ledger_reason_check;
alter table change_token_ledger add constraint change_token_ledger_reason_check
  check (reason in ('monthly_refill','admin_grant','admin_revoke','spend','refund','subscription_payment'));
alter table change_token_ledger drop constraint if exists change_token_ledger_payment_link_check;
alter table change_token_ledger add constraint change_token_ledger_payment_link_check
  check ((reason = 'subscription_payment') = (membership_payment_id is not null));
-- At most one token credit per paid membership payment, enforced by the database (duplicate webhooks cannot double-grant).
create unique index if not exists change_token_subscription_once on change_token_ledger (membership_payment_id) where reason = 'subscription_payment';
