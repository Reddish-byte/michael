-- Creston Studio platform schema (PostgreSQL). Idempotent: safe to run on every boot.
-- Money is stored as integer kobo (1 NGN = 100 kobo). Never floats.

create table if not exists users (
  id uuid primary key default gen_random_uuid(),
  email text not null,
  name text,
  role text not null default 'client' check (role in ('client','admin')),
  google_sub text,
  created_at timestamptz not null default now(),
  last_login_at timestamptz
);
create unique index if not exists users_email_uq on users (lower(email));
create unique index if not exists users_google_uq on users (google_sub) where google_sub is not null;

create table if not exists client_profiles (
  user_id uuid primary key references users(id) on delete cascade,
  business text, phone text, country text default 'Nigeria',
  welcome_seen_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  token_hash text not null unique,
  expires_at timestamptz not null,
  ip text, user_agent text,
  created_at timestamptz not null default now()
);
create index if not exists sessions_user_idx on sessions (user_id);

create table if not exists auth_codes (
  id uuid primary key default gen_random_uuid(),
  email text not null,
  code_hash text not null,
  link_hash text not null unique,
  expires_at timestamptz not null,
  attempts int not null default 0,
  consumed_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists auth_codes_email_idx on auth_codes (lower(email), created_at desc);

create table if not exists outbox (            -- every email the system sends (also the dev mail viewer)
  id bigserial primary key,
  to_email text not null, subject text not null, body text not null,
  delivered boolean not null default false, provider_note text,
  created_at timestamptz not null default now()
);

create table if not exists service_catalogue (
  id uuid primary key default gen_random_uuid(),
  code text not null unique,
  kind text not null check (kind in ('base','page','feature','integration','service','maintenance')),
  label text not null, description text,
  unit_price_kobo bigint not null check (unit_price_kobo >= 0),
  unit text not null default 'each',
  effort_days double precision not null default 0 check (effort_days >= 0),
  active boolean not null default true,
  updated_at timestamptz not null default now()
);

create table if not exists pricing_rules (
  key text primary key, value jsonb not null, description text, updated_at timestamptz not null default now()
);

create table if not exists enquiries (
  id uuid primary key default gen_random_uuid(),
  ref text not null unique,
  user_id uuid not null references users(id) on delete restrict,
  category text not null,
  status text not null default 'draft',
  title text,
  custom_requirements text not null default '',
  current_step int not null default 0,
  cancel_reason text,
  submitted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists enquiries_user_idx on enquiries (user_id);
create index if not exists enquiries_status_idx on enquiries (status);

create table if not exists questionnaire_responses (
  enquiry_id uuid not null references enquiries(id) on delete cascade,
  question_id text not null,
  answer jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (enquiry_id, question_id)
);
create table if not exists questionnaire_response_history (   -- preserves superseded answers
  id bigserial primary key,
  enquiry_id uuid not null references enquiries(id) on delete cascade,
  question_id text not null, answer jsonb not null, replaced_at timestamptz not null default now()
);

create table if not exists ai_assessments (
  id uuid primary key default gen_random_uuid(),
  enquiry_id uuid not null references enquiries(id) on delete cascade,
  version int not null,
  source text not null check (source in ('ai','heuristic','admin')),
  model text,
  summary text not null,
  technical_brief jsonb not null,
  risks jsonb not null default '[]',
  missing jsonb not null default '[]',
  recommendations jsonb not null default '[]',   -- optional opportunities; never scope
  architecture jsonb not null default '{}',
  suggested_questions jsonb not null default '[]',
  overall_complexity int not null check (overall_complexity between 1 and 5),
  notes text,
  created_by uuid references users(id),
  created_at timestamptz not null default now(),
  unique (enquiry_id, version)
);

create table if not exists requirements (
  id uuid primary key default gen_random_uuid(),
  enquiry_id uuid not null references enquiries(id) on delete cascade,
  assessment_id uuid not null references ai_assessments(id) on delete cascade,
  key text not null, label text not null,
  status text not null check (status in ('confirmed','inferred','missing','not_required')),
  source text not null, detail text
);
create index if not exists requirements_assessment_idx on requirements (assessment_id);

create table if not exists complexity_scores (
  id uuid primary key default gen_random_uuid(),
  assessment_id uuid not null references ai_assessments(id) on delete cascade,
  dimension text not null,
  score int not null check (score between 1 and 5),
  rules_score int not null check (rules_score between 1 and 5),
  reasoning text not null
);

create table if not exists clarification_requests (
  id uuid primary key default gen_random_uuid(),
  enquiry_id uuid not null references enquiries(id) on delete cascade,
  assessment_id uuid references ai_assessments(id),
  question text not null, reason text,
  status text not null default 'draft' check (status in ('draft','approved','sent','answered','dismissed')),
  approved_by uuid references users(id), sent_at timestamptz,
  created_at timestamptz not null default now()
);
create table if not exists clarification_responses (          -- every answer is kept
  id uuid primary key default gen_random_uuid(),
  clarification_id uuid not null references clarification_requests(id) on delete cascade,
  user_id uuid not null references users(id),
  answer text not null, created_at timestamptz not null default now()
);

create table if not exists projects (
  id uuid primary key default gen_random_uuid(),
  ref text not null unique,
  enquiry_id uuid not null unique references enquiries(id) on delete restrict,
  user_id uuid not null references users(id) on delete restrict,
  name text not null, description text,
  status text not null default 'awaiting_commencement' check (status in ('awaiting_commencement','in_progress','awaiting_client_feedback','completed','cancelled')),
  estimated_effort_days double precision, actual_effort_days double precision,
  commenced_at timestamptz, completed_at timestamptz,
  welcome_seen_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists uploaded_assets (
  id uuid primary key default gen_random_uuid(),
  enquiry_id uuid references enquiries(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  user_id uuid not null references users(id),
  kind text not null default 'client' check (kind in ('client','deliverable','message')),
  category text not null default 'other',
  description text,
  original_name text not null, stored_name text not null unique,
  mime text not null, size bigint not null, sha256 text not null,
  scan_status text not null default 'unscanned' check (scan_status in ('clean','infected','unscanned','error')),
  created_at timestamptz not null default now()
);
create index if not exists assets_enquiry_idx on uploaded_assets (enquiry_id);
create index if not exists assets_project_idx on uploaded_assets (project_id);

create table if not exists quotations (
  id uuid primary key default gen_random_uuid(),
  enquiry_id uuid not null references enquiries(id) on delete restrict,
  assessment_id uuid references ai_assessments(id),
  version int not null,
  kind text not null default 'original' check (kind in ('original','change')),
  parent_quotation_id uuid references quotations(id),
  status text not null default 'draft' check (status in ('draft','approved','issued','accepted','superseded','rejected')),
  currency text not null default 'NGN',
  subtotal_kobo bigint not null, discount_kobo bigint not null default 0, total_kobo bigint not null,
  deposit_pct int not null, deposit_kobo bigint not null, balance_kobo bigint not null,
  title text not null,
  description text not null default '',
  scope jsonb not null default '[]', deliverables jsonb not null default '[]', milestones jsonb not null default '[]',
  timeline_weeks int not null default 4,
  effort_days double precision not null default 0,
  notes text,
  created_by uuid references users(id), approved_by uuid references users(id),
  approved_at timestamptz, issued_at timestamptz, accepted_at timestamptz,
  created_at timestamptz not null default now(),
  unique (enquiry_id, version)
);
create table if not exists quotation_line_items (
  id uuid primary key default gen_random_uuid(),
  quotation_id uuid not null references quotations(id) on delete cascade,
  code text, kind text not null, label text not null,
  qty double precision not null default 1,
  unit_price_kobo bigint not null, total_kobo bigint not null,
  effort_days double precision not null default 0,
  origin text not null default 'catalogue',
  sort int not null default 0
);
create index if not exists qli_quote_idx on quotation_line_items (quotation_id);

create table if not exists agreement_templates (
  id uuid primary key default gen_random_uuid(),
  key text not null, version int not null,
  title text not null, legal_review_status text not null default 'not_reviewed',
  clauses jsonb not null,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  unique (key, version)
);
create table if not exists agreement_versions (
  id uuid primary key default gen_random_uuid(),
  quotation_id uuid not null references quotations(id) on delete restrict,
  template_id uuid not null references agreement_templates(id),
  template_version int not null,
  rendered jsonb not null,
  content_hash text not null,
  created_at timestamptz not null default now()
);
create table if not exists acceptances (
  id uuid primary key default gen_random_uuid(),
  quotation_id uuid not null unique references quotations(id) on delete restrict,
  agreement_version_id uuid not null references agreement_versions(id),
  user_id uuid not null references users(id),
  typed_name text not null,
  statement text not null,
  quotation_version int not null,
  content_hash text not null,
  ip text, user_agent text,
  accepted_at timestamptz not null default now()
);

create table if not exists payments (
  id uuid primary key default gen_random_uuid(),
  quotation_id uuid not null references quotations(id),
  enquiry_id uuid not null references enquiries(id),
  kind text not null check (kind in ('deposit','balance','change')),
  amount_kobo bigint not null check (amount_kobo > 0),
  currency text not null default 'NGN',
  status text not null default 'pending' check (status in ('pending','paid','failed','abandoned')),
  reference text not null unique,
  provider text not null,
  authorization_url text,
  paid_at timestamptz, receipt_no text unique,
  created_at timestamptz not null default now()
);
create unique index if not exists payments_one_paid_per_kind on payments (quotation_id, kind) where status = 'paid';
create table if not exists payment_transactions (            -- raw provider events; unique event id = idempotency
  id uuid primary key default gen_random_uuid(),
  payment_id uuid references payments(id),
  provider text not null, provider_event_id text not null,
  event text not null, amount_kobo bigint, verified boolean not null default false,
  raw jsonb not null, created_at timestamptz not null default now(),
  unique (provider, provider_event_id)
);

create table if not exists milestones (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  title text not null, description text,
  status text not null default 'pending' check (status in ('pending','in_progress','review','completed')),
  due_date date, progress_note text, sort int not null default 0,
  completed_at timestamptz, created_at timestamptz not null default now()
);
create table if not exists messages (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  sender_id uuid not null references users(id),
  body text not null, attachment_id uuid references uploaded_assets(id),
  read_at timestamptz, created_at timestamptz not null default now()
);
create index if not exists messages_project_idx on messages (project_id, created_at);
create table if not exists notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  kind text not null, title text not null, body text, link text,
  read_at timestamptz, created_at timestamptz not null default now()
);
create index if not exists notifications_user_idx on notifications (user_id, created_at desc);

create table if not exists revision_requests (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  user_id uuid not null references users(id),
  description text not null,
  classification text not null default 'unclassified' check (classification in ('unclassified','within_scope','scope_change','unclear')),
  analysis jsonb not null default '{}',
  status text not null default 'open' check (status in ('open','accepted','declined','quoted','done')),
  change_quotation_id uuid references quotations(id),
  attachment_id uuid references uploaded_assets(id),
  created_at timestamptz not null default now()
);

create table if not exists audit_logs (
  id bigserial primary key,
  actor_id uuid, actor_role text,
  action text not null, entity text not null, entity_id text,
  meta jsonb not null default '{}', created_at timestamptz not null default now()
);
create index if not exists audit_entity_idx on audit_logs (entity, entity_id);

-- ───────────── Immutability guards (defence in depth: the app also never issues these writes)
create or replace function forbid_change() returns trigger as $$
begin raise exception '% on % is not permitted (immutable record)', tg_op, tg_table_name; end $$ language plpgsql;

drop trigger if exists audit_immutable on audit_logs;
create trigger audit_immutable before update or delete on audit_logs for each row execute function forbid_change();
drop trigger if exists acceptances_immutable on acceptances;
create trigger acceptances_immutable before update or delete on acceptances for each row execute function forbid_change();
drop trigger if exists agreement_versions_immutable on agreement_versions;
create trigger agreement_versions_immutable before update or delete on agreement_versions for each row execute function forbid_change();
drop trigger if exists assessments_immutable on ai_assessments;
create trigger assessments_immutable before update on ai_assessments for each row execute function forbid_change();

create or replace function guard_quotation() returns trigger as $$
begin
  if tg_op = 'DELETE' then
    if old.status <> 'draft' then raise exception 'Issued quotations cannot be deleted'; end if;
    return old;
  end if;
  if old.status <> 'draft' and (
       new.enquiry_id is distinct from old.enquiry_id or new.version is distinct from old.version or new.kind is distinct from old.kind
    or new.subtotal_kobo is distinct from old.subtotal_kobo or new.discount_kobo is distinct from old.discount_kobo
    or new.total_kobo is distinct from old.total_kobo or new.deposit_pct is distinct from old.deposit_pct
    or new.deposit_kobo is distinct from old.deposit_kobo or new.balance_kobo is distinct from old.balance_kobo
    or new.scope is distinct from old.scope or new.deliverables is distinct from old.deliverables
    or new.milestones is distinct from old.milestones or new.timeline_weeks is distinct from old.timeline_weeks
    or new.title is distinct from old.title or new.description is distinct from old.description
    or new.notes is distinct from old.notes or new.currency is distinct from old.currency) then
    raise exception 'Quotation content is immutable once approved/issued; create a new version';
  end if;
  return new;
end $$ language plpgsql;
drop trigger if exists quotations_guard on quotations;
create trigger quotations_guard before update or delete on quotations for each row execute function guard_quotation();

create or replace function guard_line_items() returns trigger as $$
declare st text; qid uuid;
begin
  qid := case when tg_op = 'DELETE' then old.quotation_id else new.quotation_id end;
  select status into st from quotations where id = qid;
  if st is not null and st <> 'draft' then raise exception 'Line items of a non-draft quotation are immutable'; end if;
  return case when tg_op = 'DELETE' then old else new end;
end $$ language plpgsql;
drop trigger if exists qli_guard on quotation_line_items;
create trigger qli_guard before insert or update or delete on quotation_line_items for each row execute function guard_line_items();
