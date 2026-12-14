-- 005: membership tiers (Dot / Arc / Crest), change tokens and the membership waitlist.
-- Additive only: new tables plus one nullable column on revision_requests. Nothing existing is changed or removed.
--
-- Billing is not live. A member's tier is set by an administrator (source = 'admin'); `source = 'subscription'` and
-- `provider_subscription_ref` are reserved so a payment provider can be added later without another schema change.

create table if not exists memberships (
  user_id uuid primary key references users(id),
  tier text not null default 'dot' check (tier in ('dot','arc','crest')),
  -- Cached balance. It can never go negative (the check), and every change to it is written to change_token_ledger
  -- in the same transaction, so the ledger always explains the balance.
  token_balance integer not null default 0 check (token_balance >= 0),
  started_at timestamptz,
  tokens_refreshed_at timestamptz,
  free_management_until timestamptz,
  source text not null default 'admin' check (source in ('admin','subscription')),
  provider_subscription_ref text,
  updated_at timestamptz not null default now()
);

-- Append-only record of every credit and debit. balance_after lets anyone audit the running balance row by row.
create table if not exists change_token_ledger (
  id bigserial primary key,
  user_id uuid not null references users(id),
  delta integer not null check (delta <> 0),
  balance_after integer not null check (balance_after >= 0),
  reason text not null check (reason in ('monthly_refill','admin_grant','admin_revoke','spend','refund')),
  revision_id uuid references revision_requests(id),
  actor_id uuid references users(id),
  note text,
  created_at timestamptz not null default now(),
  check ((reason in ('spend','refund')) = (revision_id is not null))
);
create index if not exists change_token_ledger_user_idx on change_token_ledger (user_id, created_at desc, id desc);
-- One spend and at most one refund per revision request, enforced by the database.
create unique index if not exists change_token_spend_once on change_token_ledger (revision_id) where reason = 'spend';
create unique index if not exists change_token_refund_once on change_token_ledger (revision_id) where reason = 'refund';

drop trigger if exists change_token_ledger_immutable on change_token_ledger;
create trigger change_token_ledger_immutable before update or delete on change_token_ledger for each row execute function forbid_change();

-- A revision request paid for with a change token: null = not used, 'spent' = token taken, 'refunded' = token returned
-- (the request turned out to be new work, or was declined).
alter table revision_requests add column if not exists change_token text check (change_token in ('spent','refunded'));

create table if not exists membership_waitlist (
  id uuid primary key default gen_random_uuid(),
  tier text not null check (tier in ('arc','crest')),
  email text not null,
  name text,
  user_id uuid references users(id),
  status text not null default 'waiting' check (status in ('waiting','contacted','joined','declined')),
  created_at timestamptz not null default now()
);
create unique index if not exists membership_waitlist_uq on membership_waitlist (lower(email), tier);
