-- Partnerships Events Calendar: database schema (Section V of the system documentation).
-- Run once in the Supabase SQL Editor, or with `supabase db push`.
-- Creates the 8 tables (D1 to D8), their types, checks, indexes and housekeeping triggers,
-- and loads the 13 acquisition teams. Access rules (Row Level Security) are in the next file.

begin;

-- ---------------------------------------------------------------- types
create type public.user_role        as enum ('admin', 'team_lead', 'viewer');
create type public.region           as enum ('Metro Manila', 'North Luzon', 'Central Luzon', 'South Luzon',
                                             'Western Visayas (Iloilo, Bacolod)', 'Cebu', 'Other Visayas', 'Mindanao', 'Online');
create type public.event_type       as enum ('Public', 'Member', 'Partner', 'Proposed by team');
create type public.event_status     as enum ('open', 'cancelled');
create type public.event_origin     as enum ('manual', 'proposal', 'seed');
create type public.gcal_target      as enum ('metro_manila', 'regional');
create type public.request_kind     as enum ('join', 'propose');
create type public.request_status   as enum ('pending', 'approved', 'partial', 'revise', 'declined', 'dropped', 'withdrawn');
create type public.decision_outcome as enum ('approved', 'partial', 'revise', 'declined', 'dropped');
create type public.audit_entity     as enum ('event', 'request', 'decision', 'profile', 'team', 'event_ops', 'calendar_sync');
create type public.audit_outcome    as enum ('success', 'failed');

-- ---------------------------------------------------------------- D2 teams
create table public.teams (
  team_id    smallint generated always as identity primary key,
  name       varchar(40) not null unique,
  sort_order smallint    not null default 0 check (sort_order >= 0),
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------- D1 profiles
create table public.profiles (
  user_id               uuid primary key references auth.users (id) on delete cascade,
  email                 varchar(254) not null unique check (lower(email) like '%@firstcircle.com'),
  full_name             varchar(100),
  role                  public.user_role not null default 'viewer',
  team_id               smallint references public.teams (team_id) on delete set null,
  tutorial_completed    boolean not null default false,
  tutorial_completed_at timestamptz,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  constraint team_lead_has_team check (role <> 'team_lead' or team_id is not null)
);

-- ---------------------------------------------------------------- D3 events
create table public.events (
  event_id               uuid primary key default gen_random_uuid(),
  title                  varchar(200) not null check (length(trim(title)) > 0),
  start_date             date not null,
  end_date               date,
  time_text              varchar(60),
  venue                  varchar(150),
  city                   varchar(80),
  region                 public.region not null default 'Metro Manila',
  event_type             public.event_type not null default 'Public',
  organizer              varchar(150),
  url                    varchar(500) check (url is null or url ~* '^https://'),
  notes                  text,
  status                 public.event_status not null default 'open',
  origin                 public.event_origin not null default 'manual',
  proposed_by_team_id    smallint references public.teams (team_id) on delete set null,
  partnerships_only      boolean not null default false,
  partnerships_attending boolean not null default false,
  assigned_team_id       smallint references public.teams (team_id) on delete set null,
  assigned_request_id    uuid,              -- foreign key added after requests exists
  assigned_at            timestamptz,
  assign_by              date not null,     -- set by trigger: Monday of the week before start_date
  is_test                boolean not null default false,
  gcal_calendar          public.gcal_target,
  gcal_event_id          varchar(1024),
  gcal_synced_at         timestamptz,
  created_by             uuid references public.profiles (user_id) on delete set null,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now(),
  constraint end_after_start   check (end_date is null or end_date >= start_date),
  constraint ponly_attends     check (not partnerships_only or partnerships_attending),
  constraint ponly_no_team     check (not partnerships_only or assigned_team_id is null),
  constraint assignment_paired check ((assigned_team_id is null) = (assigned_request_id is null))
);

-- ---------------------------------------------------------------- D4 requests
create table public.requests (
  request_id         uuid primary key default gen_random_uuid(),
  kind               public.request_kind not null default 'join',
  event_id           uuid references public.events (event_id) on delete cascade,
  team_id            smallint not null references public.teams (team_id),
  submitted_by       uuid references public.profiles (user_id) on delete set null,
  ask_attend         boolean not null default true,
  ask_booth          boolean not null default false,
  ask_speaking       boolean not null default false,
  ask_collaterals    boolean not null default false,
  ask_sponsorship    boolean not null default false,
  sponsorship_amount numeric(12,2) not null default 0,
  sponsorship_note   varchar(300),
  headcount          smallint check (headcount between 1 and 999),
  people             varchar(500),
  note               text,
  proposed_title     varchar(200),
  proposed_start     date,
  proposed_end       date,
  proposed_time      varchar(60),
  proposed_venue     varchar(150),
  proposed_city      varchar(80),
  proposed_region    public.region,
  proposed_organizer varchar(150),
  proposed_url       varchar(500) check (proposed_url is null or proposed_url ~* '^https://'),
  status             public.request_status not null default 'pending',
  drop_asked         boolean not null default false,
  drop_asked_at      timestamptz,
  is_test            boolean not null default false,
  created_at         timestamptz not null default now(),   -- sets the place in the queue
  updated_at         timestamptz not null default now(),
  constraint at_least_one_ask   check (ask_attend or ask_booth or ask_speaking or ask_collaterals or ask_sponsorship),
  constraint sponsorship_amount check ((ask_sponsorship and sponsorship_amount > 0) or (not ask_sponsorship and sponsorship_amount = 0)),
  constraint join_has_event     check (kind <> 'join' or event_id is not null),
  constraint proposal_fields    check (kind <> 'propose' or (proposed_title is not null and proposed_start is not null and proposed_region is not null)),
  constraint proposal_dates     check (proposed_end is null or proposed_end >= proposed_start)
);

-- One active request per team per event.
create unique index requests_one_active_per_team
  on public.requests (event_id, team_id)
  where event_id is not null and status in ('pending', 'revise', 'approved', 'partial');

alter table public.events
  add constraint events_assigned_request_fk
  foreign key (assigned_request_id) references public.requests (request_id) on delete set null;

-- ---------------------------------------------------------------- D5 decisions
create table public.decisions (
  decision_id           uuid primary key default gen_random_uuid(),
  request_id            uuid not null references public.requests (request_id) on delete cascade,
  outcome               public.decision_outcome not null,
  ok_attend             boolean,
  ok_booth              boolean,
  ok_speaking           boolean,
  ok_collaterals        boolean,
  ok_sponsorship        boolean,
  ok_sponsorship_amount numeric(12,2) check (ok_sponsorship_amount is null or ok_sponsorship_amount >= 0),
  needs_spend_approval  boolean generated always as
                          (coalesce(ok_sponsorship, false) or coalesce(ok_booth, false) or coalesce(ok_collaterals, false)) stored,
  note                  text,
  decided_by            uuid references public.profiles (user_id) on delete set null,
  decided_at            timestamptz not null default now(),
  is_test               boolean not null default false,
  constraint asks_only_when_approved check (
    outcome in ('approved', 'partial')
    or (ok_attend is null and ok_booth is null and ok_speaking is null and ok_collaterals is null and ok_sponsorship is null))
);

-- ---------------------------------------------------------------- D6 event_ops
create table public.event_ops (
  event_id      uuid primary key references public.events (event_id) on delete cascade,
  chk_venue     boolean not null default false,
  chk_ingress   boolean not null default false,
  chk_materials boolean not null default false,
  chk_qr        boolean not null default false,
  chk_brief     boolean not null default false,
  chk_posting   boolean not null default false,
  chk_photos    boolean not null default false,
  chk_closed    boolean not null default false,
  qr_url        varchar(500) check (qr_url is null or qr_url ~* '^https://'),
  brief         text,
  updated_by    uuid references public.profiles (user_id) on delete set null,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

-- ---------------------------------------------------------------- D7 event_photos
create table public.event_photos (
  photo_id     uuid primary key default gen_random_uuid(),
  event_id     uuid not null references public.events (event_id) on delete cascade,
  uploaded_by  uuid not null references public.profiles (user_id),
  storage_path varchar(300) not null unique,
  file_name    varchar(255) not null,
  mime_type    varchar(20) not null check (mime_type in ('image/jpeg', 'image/png', 'image/webp', 'image/gif')),
  size_bytes   integer not null check (size_bytes between 1 and 10485760),
  uploaded_at  timestamptz not null default now()
);

-- ---------------------------------------------------------------- D8 audit_log
create table public.audit_log (
  audit_id    bigint generated always as identity primary key,
  actor_id    uuid references public.profiles (user_id) on delete set null,
  action      varchar(40) not null,
  entity_type public.audit_entity not null,
  entity_id   varchar(40) not null,
  event_id    uuid references public.events (event_id) on delete set null,
  outcome     public.audit_outcome not null default 'success',
  details     jsonb,
  created_at  timestamptz not null default now()
);

-- ---------------------------------------------------------------- indexes
create index events_start_date_idx     on public.events (start_date);
create index events_assigned_team_idx  on public.events (assigned_team_id);
create index requests_event_idx        on public.requests (event_id, created_at);
create index requests_team_idx         on public.requests (team_id);
create index requests_status_idx       on public.requests (status);
create index decisions_request_idx     on public.decisions (request_id, decided_at);
create index event_photos_event_idx    on public.event_photos (event_id);
create index audit_log_event_idx       on public.audit_log (event_id, created_at);
create index audit_log_actor_idx       on public.audit_log (actor_id, created_at);
create index profiles_team_idx         on public.profiles (team_id);

-- ---------------------------------------------------------------- housekeeping triggers
create or replace function public.set_updated_at() returns trigger
language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end $$;

create trigger profiles_updated_at  before update on public.profiles  for each row execute function public.set_updated_at();
create trigger events_updated_at    before update on public.events    for each row execute function public.set_updated_at();
create trigger requests_updated_at  before update on public.requests  for each row execute function public.set_updated_at();
create trigger event_ops_updated_at before update on public.event_ops for each row execute function public.set_updated_at();

-- assign_by = Monday of the week before the event starts (FR-17).
create or replace function public.set_assign_by() returns trigger
language plpgsql as $$
begin
  new.assign_by := new.start_date - (extract(isodow from new.start_date)::int - 1) - 7;
  return new;
end $$;

create trigger events_assign_by before insert or update of start_date on public.events
  for each row execute function public.set_assign_by();

-- ---------------------------------------------------------------- reference data: the 13 acquisition teams
insert into public.teams (name, sort_order) values
  ('CLO', 1),
  ('Emerging 1', 2), ('Emerging 2', 3), ('Emerging 3', 4),
  ('Expanding 1', 5), ('Expanding 2', 6), ('Expanding 3', 7), ('Expanding 4', 8),
  ('Expanding 5', 9), ('Expanding 6', 10), ('Expanding 7', 11),
  ('Established 1', 12), ('Established 2', 13);

commit;
