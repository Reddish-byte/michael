-- 002: durable mail queue, per-file storage location, and redaction of stored sign-in codes.
-- Additive and non-destructive: no table or row is dropped. The only existing data touched is the body of historical
-- "Your sign-in code" outbox rows, which are overwritten with a placeholder (they held single-use codes/links).

-- ── outbox becomes the durable queue (one system; the existing table is extended, not replaced)
alter table outbox add column if not exists kind            text        not null default 'general';
alter table outbox add column if not exists status          text        not null default 'queued';
alter table outbox add column if not exists attempts        int         not null default 0;
alter table outbox add column if not exists next_attempt_at timestamptz not null default now();
alter table outbox add column if not exists locked_at       timestamptz;
alter table outbox add column if not exists sent_at         timestamptz;
alter table outbox add column if not exists last_error      text;
alter table outbox add column if not exists provider_id     text;
alter table outbox add column if not exists dedupe_key      text;
-- Retry rounds: every automatic attempt within a round shares one provider idempotency key; an administrator's manual retry starts a NEW round
-- (a new key). `first_attempt_at` marks when the current round began, so no attempt is ever started after the provider's 24 h idempotency memory could have expired.
-- `ambiguous` = the provider may have accepted the message even though we recorded a failure (timeout, dropped connection, 5xx): a manual retry could duplicate it.
alter table outbox add column if not exists retry_round      int         not null default 0;
alter table outbox add column if not exists first_attempt_at timestamptz;
alter table outbox add column if not exists ambiguous        boolean     not null default false;

-- Rows that existed before this migration were sent (or failed) inline. Classify them from the old `delivered` flag.
update outbox set
  kind   = case when subject = 'Your sign-in code' then 'auth' else kind end,
  status = case when delivered then 'sent' else 'failed' end,
  sent_at = case when delivered then created_at else null end
where status = 'queued' and attempts = 0 and created_at < now();

-- Sign-in codes and links must never sit in the database in plaintext.
update outbox set body = '[sign-in code redacted]' where subject = 'Your sign-in code' and body <> '[sign-in code redacted]';

alter table outbox drop constraint if exists outbox_status_check;
alter table outbox add constraint outbox_status_check check (status in ('queued','sending','sent','failed'));
create unique index if not exists outbox_dedupe_uq on outbox (dedupe_key) where dedupe_key is not null;
create index if not exists outbox_queue_idx on outbox (next_attempt_at) where status in ('queued','sending');

-- ── where each uploaded file physically lives. Every existing row stays 'local', so no file becomes unreachable.
alter table uploaded_assets add column if not exists storage text not null default 'local';
alter table uploaded_assets drop constraint if exists uploaded_assets_storage_check;
alter table uploaded_assets add constraint uploaded_assets_storage_check check (storage in ('local','r2'));
