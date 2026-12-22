-- Partnerships Events Calendar: shared calendar sync with Google Apps Script (change request CR-04).
-- Run after 20261221000005_pre_assignments.sql.
--
-- A Google Apps Script, run every 5 minutes by an admin's First Circle account, writes published events to the
-- Metro Manila and Regional Google Calendars (FR-43 to FR-46, UC 15). It talks to the database only through the
-- functions below, with its own sync token (NFR-07): gcal_feed returns the events to write, gcal_report records
-- the results. The token is never stored: Supabase Vault keeps only its fingerprint (SHA-256).
--
-- After running this file, create the token once with:   select public.new_sync_token();
-- and paste the result into the Apps Script's Script Properties as SYNC_TOKEN (see apps-script/README.md).
-- Running it again makes a new token and the old one stops working.

begin;

-- =============================================================== 1. events: sync bookkeeping is not an edit
-- updated_at is the version of the event. The sync stores the version it wrote in gcal_synced_at, so an event
-- needs a sync when updated_at > gcal_synced_at, or when gcal_synced_at is empty (new event, or Retry sync).
create or replace function public.events_set_updated_at() returns trigger
language plpgsql set search_path = '' as $$
declare v_skip text[] := array['gcal_calendar', 'gcal_event_id', 'gcal_synced_at', 'updated_at'];
begin
  if (to_jsonb(new) - v_skip) is distinct from (to_jsonb(old) - v_skip) then
    new.updated_at := now();
  else
    new.updated_at := old.updated_at;
  end if;
  return new;
end $$;
drop trigger if exists events_updated_at on public.events;
create trigger events_updated_at before update on public.events
  for each row execute function public.events_set_updated_at();

-- =============================================================== 2. audit: skip sync-only event changes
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

create index if not exists audit_log_sync_idx on public.audit_log (entity_type, entity_id, created_at desc);

-- =============================================================== 3. sync token (NFR-07)
-- Creates a new token, keeps only its fingerprint in Vault and returns the token once. Only the database owner
-- can run it (the SQL Editor); the web app and the Apps Script cannot.
create or replace function public.new_sync_token() returns text
language plpgsql security definer set search_path = '' as $$
declare
  v_token text := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
  v_hash  text := encode(sha256(convert_to(v_token, 'UTF8')), 'hex');
  v_id    uuid;
begin
  select id into v_id from vault.secrets where name = 'gcal_sync_token_hash';
  if v_id is null then
    perform vault.create_secret(v_hash, 'gcal_sync_token_hash', 'Fingerprint of the Apps Script calendar sync token (CR-04)');
  else
    perform vault.update_secret(v_id, v_hash);
  end if;
  return v_token;
end $$;
revoke all on function public.new_sync_token() from public, anon, authenticated;

create or replace function public.gcal_check(p_token text) returns void
language plpgsql stable security definer set search_path = '' as $$
begin
  if p_token is null or length(p_token) < 32 or not exists (
       select 1 from vault.decrypted_secrets
        where name = 'gcal_sync_token_hash'
          and decrypted_secret = encode(sha256(convert_to(p_token, 'UTF8')), 'hex')) then
    raise exception 'Not allowed.' using errcode = '42501';
  end if;
end $$;
revoke all on function public.gcal_check(text) from public, anon, authenticated;

-- =============================================================== 4. feed for the Apps Script (6.1, 6.2)
-- Events that changed since their last sync and are either publishable or still have an entry to remove,
-- plus entries of deleted events (read from the audit log) that were never removed.
create or replace function public.gcal_feed(p_token text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_events jsonb; v_removals jsonb;
begin
  perform public.gcal_check(p_token);
  select coalesce(jsonb_agg(x order by x.start_date), '[]') into v_events from (
    select e.event_id, e.title, e.start_date, e.end_date, e.time_text, e.venue, e.city, e.region, e.url,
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
revoke all on function public.gcal_feed(text) from public;
grant execute on function public.gcal_feed(text) to anon;

-- =============================================================== 5. results from the Apps Script (6.4)
-- p_results: [{kind: 'event'|'removal', event_id, seen (the updated_at that was written), action
-- ('create'|'update'|'remove'), ok, calendar, gcal_event_id, error, title}]
-- A failed sync is not tried again until an admin clicks Retry sync (FR-46).
create or replace function public.gcal_report(p_token text, p_results jsonb) returns integer
language plpgsql security definer set search_path = '' as $$
declare r jsonb; v_ok boolean; v_action text; v_n integer := 0; v_event uuid; v_cal text;
begin
  perform public.gcal_check(p_token);
  if jsonb_typeof(p_results) <> 'array' then raise exception 'Results must be a list.'; end if;
  for r in select * from jsonb_array_elements(p_results) loop
    v_ok := coalesce((r ->> 'ok')::boolean, false);
    v_action := coalesce(nullif(r ->> 'action', ''), 'update');
    if v_action not in ('create', 'update', 'remove') then v_action := 'update'; end if;
    v_cal := nullif(r ->> 'calendar', '');
    select event_id into v_event from public.events where event_id = (r ->> 'event_id')::uuid;
    if coalesce(r ->> 'kind', 'event') = 'event' then
      if v_event is null then continue; end if;   -- deleted meanwhile: its entry is picked up as a removal
      if v_ok then
        update public.events set
          gcal_calendar  = case when v_action = 'remove' then null else v_cal::public.gcal_target end,
          gcal_event_id  = case when v_action = 'remove' then null else nullif(r ->> 'gcal_event_id', '') end,
          gcal_synced_at = (r ->> 'seen')::timestamptz
         where event_id = v_event;
      else
        update public.events set gcal_synced_at = (r ->> 'seen')::timestamptz where event_id = v_event;
      end if;
    end if;
    insert into public.audit_log (actor_id, action, entity_type, entity_id, event_id, outcome, details)
    values (null, 'calendar_sync.' || v_action, 'calendar_sync', r ->> 'event_id', v_event,
            case when v_ok then 'success' else 'failed' end::public.audit_outcome,
            jsonb_strip_nulls(jsonb_build_object('calendar', v_cal, 'gcal_event_id', nullif(r ->> 'gcal_event_id', ''),
              'title', left(r ->> 'title', 200), 'error', left(r ->> 'error', 500))));
    v_n := v_n + 1;
  end loop;
  return v_n;
end $$;
revoke all on function public.gcal_report(text, jsonb) from public;
grant execute on function public.gcal_report(text, jsonb) to anon;

-- =============================================================== 6. Retry sync (admins, FR-46)
-- One event, or with no event every event whose latest sync failed. Returns how many will be retried.
create or replace function public.retry_calendar_sync(p_event_id uuid default null) returns integer
language plpgsql security definer set search_path = '' as $$
declare v_n integer;
begin
  if not public.is_admin() then raise exception 'Only admins can retry a calendar sync.' using errcode = '42501'; end if;
  update public.events e set gcal_synced_at = null
   where (p_event_id is null or e.event_id = p_event_id)
     and (p_event_id is not null or (select a.outcome from public.audit_log a
            where a.entity_type = 'calendar_sync' and a.entity_id = e.event_id::text and a.action <> 'calendar_sync.retry'
            order by a.created_at desc limit 1) = 'failed');
  get diagnostics v_n = row_count;
  if v_n > 0 then
    insert into public.audit_log (actor_id, action, entity_type, entity_id, event_id, details)
    values (auth.uid(), 'calendar_sync.retry', 'calendar_sync', coalesce(p_event_id::text, 'all'), p_event_id,
            jsonb_build_object('events', v_n));
  end if;
  return v_n;
end $$;
revoke all on function public.retry_calendar_sync(uuid) from public;
grant execute on function public.retry_calendar_sync(uuid) to authenticated;

commit;

-- Check: expect three rows.
select proname from pg_proc where proname in ('gcal_feed', 'gcal_report', 'retry_calendar_sync') order by 1;
