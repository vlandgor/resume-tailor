-- Resume Tailor: database schema.
-- Run once in Supabase → SQL Editor → New query → paste → Run. Safe to re-run.
--
-- Every row belongs to one user (user_id). Row-level security makes sure a signed-in user
-- can only ever read or write their own rows; signed-out visitors (anon) get nothing.

-- One row per user: settings (without API keys), base resume, and the encrypted key vault.
create table if not exists public.user_state (
  user_id    uuid primary key default auth.uid() references auth.users (id) on delete cascade,
  settings   jsonb not null default '{}'::jsonb,
  resume     jsonb not null default '{}'::jsonb,
  key_vault  jsonb,          -- { v, salt, iv, ct }: encrypted in the browser, the server can't read it
  updated_at timestamptz not null default now()
);

-- One row per job application. The whole application object lives in `data`.
create table if not exists public.applications (
  id         uuid primary key,
  user_id    uuid not null default auth.uid() references auth.users (id) on delete cascade,
  data       jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists applications_user_id_idx on public.applications (user_id);

-- Uploaded DOCX style templates (base64), stored once per content hash.
create table if not exists public.templates (
  user_id    uuid not null default auth.uid() references auth.users (id) on delete cascade,
  id         text not null,
  b64        text not null,
  created_at timestamptz not null default now(),
  primary key (user_id, id)
);

-- Row-level security: only your own rows.
alter table public.user_state   enable row level security;
alter table public.applications enable row level security;
alter table public.templates    enable row level security;

drop policy if exists "own rows" on public.user_state;
drop policy if exists "own rows" on public.applications;
drop policy if exists "own rows" on public.templates;

create policy "own rows" on public.user_state   for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "own rows" on public.applications for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "own rows" on public.templates    for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

-- Explicit grants (new Supabase projects no longer expose tables to the API automatically).
-- Signed-in users only; anonymous visitors get no access at all.
revoke all on public.user_state, public.applications, public.templates from anon;
grant select, insert, update, delete on public.user_state, public.applications, public.templates to authenticated;

-- ---------- Company watchlist (the "agent" part) ----------
-- Companies you follow. Their public job boards (Greenhouse / Lever / Ashby) are checked by the
-- scan-watchlist Edge Function, daily via pg_cron and on demand from the app.
create table if not exists public.watch_companies (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null default auth.uid() references auth.users (id) on delete cascade,
  name            text not null,
  ats             text not null check (ats in ('greenhouse', 'lever', 'ashby')),
  slug            text not null,
  careers_url     text not null default '',
  notes           text not null default '',
  last_checked_at timestamptz,
  last_error      text,
  open_jobs       int,
  created_at      timestamptz not null default now(),
  unique (user_id, ats, slug)
);
create index if not exists watch_companies_user_id_idx on public.watch_companies (user_id);

-- Job postings found on those boards. Written only by the Edge Function (service role);
-- you can read your own and change their status.
create table if not exists public.job_leads (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid not null references auth.users (id) on delete cascade,
  company_id     uuid not null references public.watch_companies (id) on delete cascade,
  external_id    text not null,
  title          text not null,
  location       text not null default '',
  url            text not null default '',
  description    text not null default '',
  posted_at      timestamptz,
  first_seen_at  timestamptz not null default now(),
  closed_at      timestamptz,   -- set when the posting disappears from the board
  status         text not null default 'new' check (status in ('new', 'saved', 'started', 'dismissed')),
  application_id uuid,          -- the application created from this lead
  unique (company_id, external_id)
);
create index if not exists job_leads_user_id_idx on public.job_leads (user_id, first_seen_at desc);

alter table public.watch_companies enable row level security;
alter table public.job_leads       enable row level security;
drop policy if exists "own rows" on public.watch_companies;
drop policy if exists "own rows" on public.job_leads;
create policy "own rows" on public.watch_companies for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "own rows" on public.job_leads for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

revoke all on public.watch_companies, public.job_leads from anon, authenticated;
grant select, insert, delete on public.watch_companies to authenticated;
grant update (name, careers_url, notes) on public.watch_companies to authenticated;
-- Leads: read, delete, and change only the status / linked application. New leads come from the scanner.
grant select, delete on public.job_leads to authenticated;
grant update (status, application_id) on public.job_leads to authenticated;
grant all on public.watch_companies, public.job_leads to service_role; -- the scan-watchlist function

-- ---------- Job search (Himalayas / Adzuna) + AI match scores ----------
-- Search results live in job_leads too (company_id null, company_name set). The job-search function
-- scores new leads (watchlist ones as well) against your resume and search profile.
alter table public.job_leads alter column company_id drop not null;
alter table public.job_leads add column if not exists source       text not null default 'watchlist'; -- greenhouse | lever | ashby | himalayas | adzuna
alter table public.job_leads add column if not exists company_name text not null default '';
alter table public.job_leads add column if not exists salary       text not null default '';
alter table public.job_leads add column if not exists expires_at   timestamptz;
alter table public.job_leads add column if not exists score        int check (score between 0 and 100);
alter table public.job_leads add column if not exists score_reason text;
alter table public.job_leads add column if not exists scored_at    timestamptz;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'job_leads_user_source_external_key') then
    alter table public.job_leads add constraint job_leads_user_source_external_key unique (user_id, source, external_id);
  end if;
end $$;
create index if not exists job_leads_unscored_idx on public.job_leads (user_id, first_seen_at desc) where score is null;
-- The function reads your resume and search profile to search and score (read-only).
grant select on public.user_state to service_role;
