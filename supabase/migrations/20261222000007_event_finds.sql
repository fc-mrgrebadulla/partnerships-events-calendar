-- Partnerships Events Calendar: New finds from the shared calendars (change request CR-05).
-- Run after 20261222000006_calendar_sync.sql.
--
-- The Apps Script from CR-04 also reads the upcoming entries in the Metro Manila and Regional Google Calendars
-- that it did not create, and sends them here with the sync token (gcal_import). Each becomes a find (D12) that
-- admins publish as an event, which takes over the calendar entry, or dismiss (FR-58 to FR-61, UC 18).

-- New kinds of values. Added outside the transaction below so they can be used straight away.
alter type public.audit_entity add value if not exists 'event_find';
alter type public.event_origin add value if not exists 'calendar';

begin;

-- =============================================================== 1. table (D12)
create type public.find_status as enum ('new', 'published', 'dismissed');

create table public.event_finds (
  find_id         uuid primary key default gen_random_uuid(),
  gcal_calendar   public.gcal_target not null,
  gcal_event_id   varchar(1024) not null,
  title           varchar(200) not null check (length(trim(title)) > 0),
  start_date      date not null,
  end_date        date,
  time_text       varchar(60),
  venue           varchar(150),
  city            varchar(80),
  region          public.region,
  event_type      public.event_type not null default 'Public',
  url             varchar(500) check (url is null or url ~* '^https://'),
  notes           text check (notes is null or length(notes) <= 2000),
  status          public.find_status not null default 'new',
  event_id        uuid references public.events (event_id) on delete set null,
  gcal_updated_at timestamptz not null,
  found_at        timestamptz not null default now(),
  decided_by      uuid references public.profiles (user_id) on delete set null,
  decided_at      timestamptz,
  updated_at      timestamptz not null default now(),
  constraint find_entry_unique unique (gcal_calendar, gcal_event_id),
  constraint find_end_after_start check (end_date is null or end_date >= start_date)
);
comment on table public.event_finds is 'CR-05: shared-calendar entries the web app did not create, for admins to publish or dismiss.';
create index event_finds_status_idx on public.event_finds (status, start_date);

create trigger event_finds_updated_at before update on public.event_finds
  for each row execute function public.set_updated_at();

-- Admin-only (NFR-38). Every change goes through the functions below.
alter table public.event_finds enable row level security;
create policy event_finds_admin_read on public.event_finds for select to authenticated using (public.is_admin());
revoke insert, update, delete, truncate on public.event_finds from authenticated, anon;

-- =============================================================== 2. audit
create or replace function public.audit_row() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_entity public.audit_entity := tg_argv[0]::public.audit_entity;
  v_old jsonb := case when tg_op <> 'INSERT' then to_jsonb(old) end;
  v_new jsonb := case when tg_op <> 'DELETE' then to_jsonb(new) end;
  v_row jsonb := coalesce(v_new, v_old);
  v_diff jsonb;
  v_id text;
  v_event uuid;
  v_actor public.profiles;
begin
  if tg_op = 'UPDATE' then
    select jsonb_object_agg(key, jsonb_build_object('old', v_old -> key, 'new', value)) into v_diff
      from jsonb_each(v_new) where key <> 'updated_at' and v_old -> key is distinct from value;
    if v_diff is null then return null; end if;   -- nothing that matters changed
    -- Sync bookkeeping (CR-04) is logged by gcal_report as calendar_sync entries, not as event changes.
    if v_entity = 'event' and not exists (select 1 from jsonb_object_keys(v_diff) k
                                         where k not in ('gcal_calendar', 'gcal_event_id', 'gcal_synced_at')) then
      return null;
    end if;
    if v_entity = 'profile' and not (v_diff ? 'role' or v_diff ? 'team_id' or v_diff ? 'preview_role' or v_diff ? 'preview_team_id') then
      return null;
    end if;
  else
    v_diff := v_row;
  end if;

  v_id := coalesce(v_row ->> 'event_id', v_row ->> 'request_id', v_row ->> 'decision_id', v_row ->> 'user_id', v_row ->> 'team_id');
  if v_entity = 'request' then v_id := v_row ->> 'request_id'; end if;
  if v_entity = 'pre_assignment' then v_id := v_row ->> 'pre_assignment_id'; end if;
  if v_entity = 'event_find' then v_id := v_row ->> 'find_id'; v_event := nullif(v_row ->> 'event_id', '')::uuid; end if;
  if v_entity = 'decision' then
    v_id := v_row ->> 'decision_id';
    select event_id into v_event from public.requests where request_id = (v_row ->> 'request_id')::uuid;
  elsif v_entity in ('event', 'request', 'event_ops') then
    v_event := (v_row ->> 'event_id')::uuid;
  end if;

  -- An event being deleted (with its requests and ops) can no longer be linked.
  if v_event is not null and not exists (select 1 from public.events where event_id = v_event) then
    v_event := null;
  end if;

  -- A change made while an admin previews another role is marked with the role and team previewed.
  select * into v_actor from public.profiles where user_id = auth.uid();
  if v_actor.role = 'admin' and v_actor.preview_role is not null then
    v_diff := v_diff || jsonb_build_object('preview', jsonb_build_object('role', v_actor.preview_role, 'team_id', v_actor.preview_team_id));
  end if;
  -- An email in a pre-assignment change keeps the history readable even after the entry is gone.
  if v_entity = 'pre_assignment' and tg_op = 'UPDATE' then
    v_diff := v_diff || jsonb_build_object('email', v_row ->> 'email');
  end if;

  insert into public.audit_log (actor_id, action, entity_type, entity_id, event_id, details)
  values (v_actor.user_id, v_entity::text || '.' || lower(tg_op), v_entity, v_id, v_event, v_diff);
  return null;
end $$;

create trigger audit_event_finds after insert or update or delete on public.event_finds
  for each row execute function public.audit_row('event_find');

-- =============================================================== 3. feed: entries now carry the notes (FR-45)
create or replace function public.gcal_feed(p_token text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_events jsonb; v_removals jsonb;
begin
  perform public.gcal_check(p_token);
  select coalesce(jsonb_agg(x order by x.start_date), '[]') into v_events from (
    select e.event_id, e.title, e.start_date, e.end_date, e.time_text, e.venue, e.city, e.region, e.url, e.notes,
           e.updated_at, e.gcal_calendar, e.gcal_event_id,
           (e.status = 'open' and not e.partnerships_only and not e.is_test) as publish,
           case when e.region in ('Metro Manila', 'Online') then 'metro_manila' else 'regional' end as target
      from public.events e
     where (e.gcal_synced_at is null or e.updated_at > e.gcal_synced_at)
       and ((e.status = 'open' and not e.partnerships_only and not e.is_test) or e.gcal_event_id is not null)
     order by e.start_date
     limit 150) x;
  select coalesce(jsonb_agg(jsonb_build_object('event_id', a.entity_id, 'title', a.details ->> 'title',
           'gcal_calendar', a.details ->> 'gcal_calendar', 'gcal_event_id', a.details ->> 'gcal_event_id')), '[]')
    into v_removals
    from public.audit_log a
   where a.action = 'event.delete' and coalesce(a.details ->> 'gcal_event_id', '') <> ''
     and not exists (select 1 from public.audit_log b
                      where b.entity_type = 'calendar_sync' and b.entity_id = a.entity_id
                        and b.action = 'calendar_sync.remove' and b.created_at > a.created_at);
  return jsonb_build_object('events', v_events, 'removals', v_removals);
end $$;

-- =============================================================== 4. import from the Apps Script (6.7, FR-58, FR-61)
-- p_calendars: the calendars read in full this run ('metro_manila', 'regional').
-- p_entries:   [{calendar, gcal_event_id, title, start_date, end_date, time_text, venue, city, region, event_type,
--                url, notes, gcal_updated_at}]  upcoming entries the web app did not create.
create or replace function public.gcal_import(p_token text, p_calendars jsonb, p_entries jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare r jsonb; v_cal public.gcal_target; v_find public.event_finds; v_added int := 0; v_updated int := 0; v_removed int := 0;
        v_seen text[] := '{}';
begin
  perform public.gcal_check(p_token);
  if jsonb_typeof(p_entries) <> 'array' or jsonb_typeof(p_calendars) <> 'array' then raise exception 'Entries must be a list.'; end if;
  for r in select * from jsonb_array_elements(p_entries) loop
    v_cal := (r ->> 'calendar')::public.gcal_target;
    v_seen := v_seen || ((r ->> 'calendar') || '|' || (r ->> 'gcal_event_id'));
    -- An entry that an event already owns (taken over, or made by the sync) is never a find.
    continue when exists (select 1 from public.events e where e.gcal_calendar = v_cal and e.gcal_event_id = r ->> 'gcal_event_id');
    select * into v_find from public.event_finds where gcal_calendar = v_cal and gcal_event_id = r ->> 'gcal_event_id';
    if v_find.find_id is null then
      insert into public.event_finds (gcal_calendar, gcal_event_id, title, start_date, end_date, time_text, venue, city, region,
                                      event_type, url, notes, gcal_updated_at)
      values (v_cal, r ->> 'gcal_event_id', left(coalesce(nullif(trim(r ->> 'title'), ''), '(No title)'), 200),
              (r ->> 'start_date')::date, nullif(r ->> 'end_date', '')::date, left(nullif(r ->> 'time_text', ''), 60),
              left(nullif(r ->> 'venue', ''), 150), left(nullif(r ->> 'city', ''), 80), nullif(r ->> 'region', '')::public.region,
              coalesce(nullif(r ->> 'event_type', ''), 'Public')::public.event_type,
              case when r ->> 'url' ~* '^https://' then left(r ->> 'url', 500) end, left(nullif(r ->> 'notes', ''), 2000),
              (r ->> 'gcal_updated_at')::timestamptz);
      v_added := v_added + 1;
    elsif v_find.status = 'new' and v_find.gcal_updated_at is distinct from (r ->> 'gcal_updated_at')::timestamptz then
      update public.event_finds set
        title = left(coalesce(nullif(trim(r ->> 'title'), ''), '(No title)'), 200), start_date = (r ->> 'start_date')::date,
        end_date = nullif(r ->> 'end_date', '')::date, time_text = left(nullif(r ->> 'time_text', ''), 60),
        venue = left(nullif(r ->> 'venue', ''), 150), city = left(nullif(r ->> 'city', ''), 80),
        region = nullif(r ->> 'region', '')::public.region, event_type = coalesce(nullif(r ->> 'event_type', ''), 'Public')::public.event_type,
        url = case when r ->> 'url' ~* '^https://' then left(r ->> 'url', 500) end, notes = left(nullif(r ->> 'notes', ''), 2000),
        gcal_updated_at = (r ->> 'gcal_updated_at')::timestamptz
       where find_id = v_find.find_id;
      v_updated := v_updated + 1;
    end if;
  end loop;
  -- A new find whose upcoming entry is gone from a calendar read in full was deleted in Google Calendar.
  delete from public.event_finds f
   where f.status = 'new' and coalesce(f.end_date, f.start_date) >= public.manila_today()
     and f.gcal_calendar::text in (select jsonb_array_elements_text(p_calendars))
     and not ((f.gcal_calendar::text || '|' || f.gcal_event_id) = any (v_seen));
  get diagnostics v_removed = row_count;
  return jsonb_build_object('added', v_added, 'updated', v_updated, 'removed', v_removed);
end $$;
revoke all on function public.gcal_import(text, jsonb, jsonb) from public;
grant execute on function public.gcal_import(text, jsonb, jsonb) to anon;

-- =============================================================== 5. admin actions (2.6, FR-59, FR-60)
-- Publish: creates the event from the checked details and takes over the calendar entry. Returns the event ID.
create or replace function public.publish_find(p_find_id uuid, p jsonb) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_find public.event_finds; v_id uuid;
begin
  if not public.is_admin() then raise exception 'Only admins can publish finds.' using errcode = '42501'; end if;
  select * into v_find from public.event_finds where find_id = p_find_id for update;
  if v_find.find_id is null then raise exception 'This find is no longer listed.'; end if;
  if v_find.status <> 'new' then raise exception 'This find was already %.', v_find.status; end if;
  if nullif(trim(p ->> 'title'), '') is null or nullif(p ->> 'start_date', '') is null then raise exception 'Add the name and date.'; end if;
  if exists (select 1 from public.events where gcal_calendar = v_find.gcal_calendar and gcal_event_id = v_find.gcal_event_id) then
    raise exception 'An event already owns this calendar entry.';
  end if;
  insert into public.events (title, start_date, end_date, time_text, venue, city, region, event_type, organizer, url, notes,
                             origin, created_by, gcal_calendar, gcal_event_id)
  values (trim(p ->> 'title'), (p ->> 'start_date')::date, nullif(p ->> 'end_date', '')::date, nullif(trim(p ->> 'time_text'), ''),
          nullif(trim(p ->> 'venue'), ''), nullif(trim(p ->> 'city'), ''), coalesce(nullif(p ->> 'region', ''), 'Metro Manila')::public.region,
          coalesce(nullif(p ->> 'event_type', ''), 'Public')::public.event_type, nullif(trim(p ->> 'organizer'), ''),
          nullif(trim(p ->> 'url'), ''), nullif(p ->> 'notes', ''), 'calendar', auth.uid(), v_find.gcal_calendar, v_find.gcal_event_id)
  returning event_id into v_id;
  update public.event_finds set status = 'published', event_id = v_id, decided_by = auth.uid(), decided_at = now()
   where find_id = p_find_id;
  return v_id;
end $$;

create or replace function public.dismiss_find(p_find_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_admin() then raise exception 'Only admins can dismiss finds.' using errcode = '42501'; end if;
  update public.event_finds set status = 'dismissed', decided_by = auth.uid(), decided_at = now()
   where find_id = p_find_id and status = 'new';
  if not found then raise exception 'This find is no longer new.'; end if;
end $$;

create or replace function public.restore_find(p_find_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_admin() then raise exception 'Only admins can restore finds.' using errcode = '42501'; end if;
  update public.event_finds set status = 'new', decided_by = auth.uid(), decided_at = now()
   where find_id = p_find_id and status = 'dismissed';
  if not found then raise exception 'This find is not dismissed.'; end if;
end $$;
revoke all on function public.publish_find(uuid, jsonb), public.dismiss_find(uuid), public.restore_find(uuid) from public, anon;
grant execute on function public.publish_find(uuid, jsonb), public.dismiss_find(uuid), public.restore_find(uuid) to authenticated;

-- Live updates for the New finds page (NFR-19).
do $$ begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    alter publication supabase_realtime add table public.event_finds;
  end if;
end $$;

commit;

-- Check: expect the table and four functions.
select 'table' as kind, to_regclass('public.event_finds')::text as name
union all
select 'function', proname::text from pg_proc where proname in ('gcal_import', 'publish_find', 'dismiss_find', 'restore_find');
