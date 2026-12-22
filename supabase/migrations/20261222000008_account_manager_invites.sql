-- Partnerships Events Calendar: account manager lists and Google Calendar invites (change request CR-03).
-- Run after 20261222000007_event_finds.sql.
--
-- Each team keeps a list of account managers (D10). An admin sends Google Calendar invites for an event with an
-- assigned team to the team's account managers, its team lead or both (D11). The Apps Script calendar sync adds them
-- as guests to the event's entry, and Google emails the invites (FR-54 to FR-57, UC 17).

-- New kinds of audit entries. Added outside the transaction below so they can be used straight away.
alter type public.audit_entity add value if not exists 'team_contact';
alter type public.audit_entity add value if not exists 'event_invite';

begin;

-- =============================================================== 1. account managers (D10)
create table public.team_contacts (
  contact_id uuid primary key default gen_random_uuid(),
  team_id    smallint not null references public.teams (team_id) on delete cascade,
  name       varchar(80),
  email      varchar(254) not null check (email = lower(email) and email ~ '^[a-z0-9._%+-]+@firstcircle\.com$'),
  added_by   uuid references public.profiles (user_id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint team_contact_unique unique (team_id, email)
);
comment on table public.team_contacts is 'CR-03: each team''s account managers, who can get Google Calendar invites.';

-- Emails are stored trimmed and in lowercase; the person who saves is recorded.
create or replace function public.team_contacts_prepare() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  new.email := lower(trim(new.email));
  new.name := nullif(trim(new.name), '');
  new.added_by := coalesce(auth.uid(), new.added_by);
  if tg_op = 'UPDATE' then new.updated_at := now(); new.team_id := old.team_id; new.created_at := old.created_at; end if;
  return new;
end $$;
create trigger team_contacts_prepare before insert or update on public.team_contacts
  for each row execute function public.team_contacts_prepare();

-- Admins manage every team's list; team leads their own team's (NFR-36). Viewers see nothing.
alter table public.team_contacts enable row level security;
create policy team_contacts_read on public.team_contacts for select to authenticated
  using (public.is_admin() or team_id = public.my_team());
create policy team_contacts_insert on public.team_contacts for insert to authenticated
  with check (public.is_admin() or team_id = public.my_team());
create policy team_contacts_update on public.team_contacts for update to authenticated
  using (public.is_admin() or team_id = public.my_team()) with check (public.is_admin() or team_id = public.my_team());
create policy team_contacts_delete on public.team_contacts for delete to authenticated
  using (public.is_admin() or team_id = public.my_team());
revoke all on public.team_contacts from anon;

-- =============================================================== 2. invites (D11)
create type public.invite_recipient as enum ('account_manager', 'team_lead');
create type public.invite_status as enum ('queued', 'sent', 'failed', 'removing', 'removed');

create table public.event_invites (
  invite_id    uuid primary key default gen_random_uuid(),
  event_id     uuid not null references public.events (event_id) on delete cascade,
  team_id      smallint references public.teams (team_id) on delete set null,
  email        varchar(254) not null check (email = lower(email) and email ~ '^[a-z0-9._%+-]+@firstcircle\.com$'),
  name         varchar(80),
  recipient    public.invite_recipient not null,
  status       public.invite_status not null default 'queued',
  error        varchar(500),
  sent_by      uuid references public.profiles (user_id) on delete set null,
  requested_at timestamptz not null default now(),
  sent_at      timestamptz,
  updated_at   timestamptz not null default now(),
  constraint event_invite_unique unique (event_id, email)
);
comment on table public.event_invites is 'CR-03: people invited to an event through its shared-calendar entry.';
create trigger event_invites_updated_at before update on public.event_invites
  for each row execute function public.set_updated_at();

-- Admin-only (NFR-36). Every change goes through the functions below.
alter table public.event_invites enable row level security;
create policy event_invites_admin_read on public.event_invites for select to authenticated using (public.is_admin());
revoke insert, update, delete, truncate on public.event_invites from authenticated, anon;

-- =============================================================== 3. audit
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
  if v_entity = 'team_contact' then v_id := v_row ->> 'contact_id'; end if;
  if v_entity = 'event_invite' then v_id := v_row ->> 'invite_id'; v_event := (v_row ->> 'event_id')::uuid; end if;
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
  if v_entity in ('event_invite', 'team_contact') and tg_op = 'UPDATE' then
    v_diff := v_diff || jsonb_build_object('email', v_row ->> 'email');
  end if;
  if v_entity = 'pre_assignment' and tg_op = 'UPDATE' then
    v_diff := v_diff || jsonb_build_object('email', v_row ->> 'email');
  end if;

  insert into public.audit_log (actor_id, action, entity_type, entity_id, event_id, details)
  values (v_actor.user_id, v_entity::text || '.' || lower(tg_op), v_entity, v_id, v_event, v_diff);
  return null;
end $$;

create trigger audit_team_contacts after insert or update or delete on public.team_contacts
  for each row execute function public.audit_row('team_contact');
create trigger audit_event_invites after insert or update or delete on public.event_invites
  for each row execute function public.audit_row('event_invite');

-- =============================================================== 4. send invites (6.5, FR-55, FR-56)
-- p_emails: the people the admin ticked. Each must be on the assigned team's account manager list or be one of the
-- team's team leads. People already queued or sent are not invited twice. Returns how many were queued.
create or replace function public.send_invites(p_event_id uuid, p_emails text[]) returns integer
language plpgsql security definer set search_path = '' as $$
declare v_event public.events; v_email text; v_name text; v_rec public.invite_recipient; v_n integer := 0;
begin
  if not public.is_admin() then raise exception 'Only admins can send invites.' using errcode = '42501'; end if;
  select * into v_event from public.events where event_id = p_event_id for update;
  if v_event.event_id is null then raise exception 'Event not found.'; end if;
  if v_event.is_test then raise exception 'Test entries never send invites.'; end if;
  if v_event.partnerships_only then raise exception 'Partnerships-only events never send invites.'; end if;
  if v_event.status <> 'open' then raise exception 'This event is cancelled.'; end if;
  if v_event.assigned_team_id is null then raise exception 'Assign a team before sending invites.'; end if;
  if v_event.gcal_event_id is null then
    raise exception 'The event is not in the shared calendar yet. Try again after the next sync (every 5 minutes).';
  end if;
  foreach v_email in array coalesce(p_emails, '{}') loop
    v_email := lower(trim(v_email)); v_name := null; v_rec := null;
    select c.name, 'account_manager' into v_name, v_rec from public.team_contacts c
     where c.team_id = v_event.assigned_team_id and c.email = v_email;
    if v_rec is null then
      select p.full_name, 'team_lead' into v_name, v_rec from public.profiles p
       where p.role = 'team_lead' and p.team_id = v_event.assigned_team_id and lower(p.email) = v_email;
    end if;
    if v_rec is null then raise exception '% is not an account manager or team lead of %.', v_email,
      (select name from public.teams where team_id = v_event.assigned_team_id); end if;
    insert into public.event_invites (event_id, team_id, email, name, recipient, sent_by)
    values (p_event_id, v_event.assigned_team_id, v_email, left(v_name, 80), v_rec, auth.uid())
    on conflict (event_id, email) do update
      set status = 'queued', team_id = excluded.team_id, name = excluded.name, recipient = excluded.recipient,
          sent_by = excluded.sent_by, requested_at = now(), error = null
      where public.event_invites.status in ('failed', 'removing', 'removed');
    if found then v_n := v_n + 1; end if;
  end loop;
  return v_n;
end $$;
revoke all on function public.send_invites(uuid, text[]) from public, anon;
grant execute on function public.send_invites(uuid, text[]) to authenticated;

-- =============================================================== 5. keep invites current (FR-57)
-- When the team is dropped or changed, or the event is cancelled, made Partnerships-only or marked a test entry,
-- the guests are taken off. Google sends the cancellations when the sync removes them.
create or replace function public.events_invites_follow() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_keep boolean := new.status = 'open' and not new.partnerships_only and not new.is_test;
begin
  if new.assigned_team_id is distinct from old.assigned_team_id or not v_keep then
    update public.event_invites set
      status = case when status = 'sent' or (status = 'queued' and new.gcal_event_id is not null) then 'removing'
                    else 'removed' end::public.invite_status
     where event_id = new.event_id and status in ('queued', 'sent', 'failed')
       and (not v_keep or team_id is distinct from new.assigned_team_id);
  end if;
  return null;
end $$;
create trigger events_invites_follow after update of assigned_team_id, status, partnerships_only, is_test on public.events
  for each row execute function public.events_invites_follow();

-- =============================================================== 6. the calendar sync carries the guests
create or replace function public.gcal_feed(p_token text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_events jsonb; v_removals jsonb;
begin
  perform public.gcal_check(p_token);
  select coalesce(jsonb_agg(x order by x.start_date), '[]') into v_events from (
    select e.event_id, e.title, e.start_date, e.end_date, e.time_text, e.venue, e.city, e.region, e.url, e.notes,
           e.updated_at, e.gcal_calendar, e.gcal_event_id,
           (e.status = 'open' and not e.partnerships_only and not e.is_test) as publish,
           (select coalesce(jsonb_agg(jsonb_build_object('email', i.email, 'name', i.name, 'status', i.status) order by i.email), '[]')
              from public.event_invites i where i.event_id = e.event_id and i.status in ('queued', 'sent', 'removing')) as guests,
           case when e.region in ('Metro Manila', 'Online') then 'metro_manila' else 'regional' end as target
      from public.events e
     where (e.gcal_synced_at is null or e.updated_at > e.gcal_synced_at
            or exists (select 1 from public.event_invites i where i.event_id = e.event_id and i.status in ('queued', 'removing')))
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
    -- Guests (CR-03): each invite queued for this event is now sent, failed or removed.
    if v_event is not null and jsonb_typeof(r -> 'guests') = 'array' then
      update public.event_invites i set
        status = case when g ->> 'result' = 'added' then 'sent' when g ->> 'result' = 'removed' then 'removed' else 'failed' end::public.invite_status,
        sent_at = case when g ->> 'result' = 'added' then now() else i.sent_at end,
        error = case when g ->> 'result' in ('added', 'removed') then null else left(coalesce(g ->> 'error', r ->> 'error'), 500) end
        from jsonb_array_elements(r -> 'guests') g
       where i.event_id = v_event and i.email = lower(g ->> 'email') and i.status in ('queued', 'removing');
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

-- Live updates (NFR-19).
do $$ begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    alter publication supabase_realtime add table public.team_contacts, public.event_invites;
  end if;
end $$;

commit;

-- Check: expect two tables and the send function.
select 'table' as kind, to_regclass('public.team_contacts')::text as name
union all select 'table', to_regclass('public.event_invites')::text
union all select 'function', proname::text from pg_proc where proname = 'send_invites';
