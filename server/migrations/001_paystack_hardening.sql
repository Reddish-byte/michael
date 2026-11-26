-- 001: Paystack sandbox hardening. Idempotent; applied once and recorded in schema_migrations.

-- ── payments: provider state + failure bookkeeping + a new terminal state for money that needs a human
alter table payments add column if not exists provider_status text;
alter table payments add column if not exists failure_reason text;
alter table payments add column if not exists access_code text;
alter table payments add column if not exists last_checked_at timestamptz;
alter table payments add column if not exists metadata jsonb not null default '{}';
alter table payments drop constraint if exists payments_status_check;
alter table payments add constraint payments_status_check check (status in ('pending','paid','failed','abandoned','needs_review'));

-- retire older duplicate pending rows so the "one open checkout" rule can be enforced
update payments p set status = 'abandoned', failure_reason = 'superseded by a newer checkout'
 where p.status = 'pending' and exists (select 1 from payments n where n.quotation_id = p.quotation_id and n.kind = p.kind and n.status = 'pending'
   and (n.created_at > p.created_at or (n.created_at = p.created_at and n.id > p.id)));
create unique index if not exists payments_one_open_per_kind on payments (quotation_id, kind) where status = 'pending';

-- ── payment_transactions: "verified" now means provider-confirmed AND validated (amount/currency/reference/status)
alter table payment_transactions add column if not exists outcome text;
update payment_transactions t set outcome = 'legacy_unclassified',
  verified = coalesce((select p.status = 'paid' and p.amount_kobo = t.amount_kobo from payments p where p.id = t.payment_id), false)
 where t.outcome is null;

-- ── durable webhook inbox: an event is stored (idempotently) BEFORE it is acknowledged, then processed with retries
create table if not exists webhook_events (
  id uuid primary key default gen_random_uuid(),
  provider text not null, provider_event_id text not null,
  event text not null, reference text,
  payload jsonb not null, signature_scheme text not null, raw_sha256 text not null,
  received_at timestamptz not null default now(),
  attempts int not null default 0,
  processing_started_at timestamptz,
  next_attempt_at timestamptz not null default now(),
  processed_at timestamptz,
  outcome text, last_error text,
  unique (provider, provider_event_id)
);
create index if not exists webhook_events_pending_idx on webhook_events (next_attempt_at) where processed_at is null;

-- ── deposit policy: 70% is the standard. Anything else needs an authorised, immutable override record.
update pricing_rules set value = '70'::jsonb where key = 'deposit_pct';
create table if not exists deposit_overrides (
  id uuid primary key default gen_random_uuid(),
  quotation_id uuid not null unique references quotations(id) on delete restrict,
  deposit_pct int not null check (deposit_pct between 1 and 100 and deposit_pct <> 70),
  reason text not null check (length(reason) >= 20),
  approved_by uuid not null references users(id),
  created_at timestamptz not null default now()
);
drop trigger if exists deposit_overrides_immutable on deposit_overrides;
create trigger deposit_overrides_immutable before update or delete on deposit_overrides for each row execute function forbid_change();

create or replace function guard_deposit_policy() returns trigger as $$
begin
  if new.kind = 'original' then
    if new.deposit_pct <> 70 and not exists (select 1 from deposit_overrides o where o.quotation_id = new.id and o.deposit_pct = new.deposit_pct) then
      raise exception 'Deposit must be the standard 70 percent unless an authorised, audited override exists';
    end if;
    if new.deposit_kobo <> floor(new.total_kobo * new.deposit_pct / 100.0) or new.balance_kobo <> new.total_kobo - new.deposit_kobo then
      raise exception 'deposit_kobo must equal floor(total x deposit_pct) and balance_kobo the remainder';
    end if;
  end if;
  return new;
end $$ language plpgsql;
drop trigger if exists quotations_deposit_policy on quotations;
drop trigger if exists quotations_policy_deposit on quotations;
-- named so it fires AFTER quotations_guard (immutability of issued quotations is reported first)
create trigger quotations_policy_deposit before insert or update of deposit_pct, deposit_kobo, balance_kobo, total_kobo on quotations for each row execute function guard_deposit_policy();

-- ── a payment is tied to ONE quotation and its exact amount; it can only become paid for an accepted quotation
create or replace function guard_payment() returns trigger as $$
declare q record;
begin
  select * into q from quotations where id = new.quotation_id;
  if q.id is null then raise exception 'A payment must reference a quotation'; end if;
  if tg_op = 'UPDATE' and (new.quotation_id <> old.quotation_id or new.kind <> old.kind or new.reference <> old.reference or new.amount_kobo <> old.amount_kobo or new.currency <> old.currency) then
    raise exception 'Payment identity (quotation, kind, reference, amount, currency) is immutable';
  end if;
  if tg_op = 'INSERT' then
    if new.currency <> 'NGN' then raise exception 'Only NGN payments are supported'; end if;
    if new.kind = 'deposit' then
      if q.kind <> 'original' then raise exception 'A deposit applies to an original quotation only'; end if;
      if new.amount_kobo <> q.deposit_kobo then raise exception 'Deposit amount must equal the quotation deposit_kobo'; end if;
      if q.deposit_pct <> 70 and not exists (select 1 from deposit_overrides o where o.quotation_id = q.id and o.deposit_pct = q.deposit_pct) then
        raise exception 'Deposit is not the standard 70 percent and has no authorised override';
      end if;
    elsif new.kind = 'balance' then
      if q.kind <> 'original' or new.amount_kobo <> q.balance_kobo then raise exception 'Balance amount must equal the quotation balance_kobo'; end if;
    elsif new.kind = 'change' then
      if q.kind <> 'change' or new.amount_kobo <> q.total_kobo then raise exception 'Change payment must equal the change quotation total'; end if;
    end if;
  end if;
  if new.status = 'paid' and (tg_op = 'INSERT' or old.status <> 'paid') then
    if q.status <> 'accepted' then raise exception 'Cannot mark paid: the quotation is not accepted'; end if;
    if not exists (select 1 from acceptances a where a.quotation_id = q.id) then raise exception 'Cannot mark paid: no recorded agreement acceptance for this quotation'; end if;
  end if;
  return new;
end $$ language plpgsql;
drop trigger if exists payments_guard on payments;
create trigger payments_guard before insert or update on payments for each row execute function guard_payment();
