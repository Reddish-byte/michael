-- 003: AI usage ledger (cost control) and an explicit split between INTERNAL and CLIENT-VISIBLE quotation notes.
-- Additive and non-destructive: nothing is dropped, rewritten or deleted. Safe to apply to an existing installation.

-- ── AI usage ledger. One row per Anthropic request ATTEMPT (plus rows for requests we refused to make). It holds accounting
-- metadata only: never the API key, never a prompt, never a response body, never customer documents.
create table if not exists ai_usage (
  id              uuid primary key default gen_random_uuid(),
  feature         text        not null,                         -- e.g. 'assessment' (the only feature in this phase)
  trigger         text        not null default 'system',        -- 'submit' | 'clarification' | 'admin_rerun' | 'ai_check'
  user_id         uuid        references users(id) on delete set null,       -- the account this usage is charged to
  enquiry_id      uuid        references enquiries(id) on delete set null,
  assessment_id   uuid        references ai_assessments(id) on delete set null,
  provider        text        not null default 'anthropic',
  model           text,                                         -- model we asked for
  provider_model  text,                                         -- model the provider says answered
  prompt_version  text,                                         -- fingerprint of the system prompt in use
  attempt         int         not null default 1,
  status          text        not null check (status in ('reserved','ok','error','timeout','rate_limited','overloaded','blocked')),
  error_class     text,                                         -- machine-readable reason (see server/lib/anthropic.ts)
  http_status     int,
  input_tokens    int,
  output_tokens   int,
  reserved_tokens int         not null default 0,               -- worst-case tokens set aside before the call (budget protection)
  counted_tokens  int         not null default 0,               -- what this row counts against the daily budget
  cached          boolean     not null default false,
  fallback_used   boolean     not null default false,           -- the assessment fell back to rules because of this outcome
  duration_ms     int,
  request_id      text,                                         -- provider request id, for support tickets
  created_at      timestamptz not null default now(),
  finished_at     timestamptz
);
create index if not exists ai_usage_created_idx on ai_usage (created_at);
create index if not exists ai_usage_user_day_idx on ai_usage (user_id, created_at);
create index if not exists ai_usage_enquiry_idx on ai_usage (enquiry_id);

-- ── Quotation notes: `notes` is INTERNAL ONLY from now on (pricing assumptions, "UNPRICED" markers, auto-generated revision analysis).
-- `client_notes` is the only free-text note a customer ever sees. Existing rows keep their internal notes and get no client note
-- (previously the single `notes` field was shown to customers, including generated analysis text).
alter table quotations add column if not exists client_notes text;

-- A client note, like the rest of the quotation content, is frozen once the quotation leaves draft.
create or replace function guard_quotation_client_notes() returns trigger as $$
begin
  if old.status <> 'draft' and new.client_notes is distinct from old.client_notes then
    raise exception 'Quotation content is immutable once approved/issued; create a new version';
  end if;
  return new;
end $$ language plpgsql;
drop trigger if exists quotations_guard_client_notes on quotations;
create trigger quotations_guard_client_notes before update on quotations for each row execute function guard_quotation_client_notes();
