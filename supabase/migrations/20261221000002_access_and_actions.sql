-- Partnerships Events Calendar: access rules, sign-in check, actions and audit log.
-- Run after 20261221000001_schema.sql.
--
-- How access works (NFR-06): every table has Row Level Security. The browser can read only what
-- the policies below allow, and can change data only through the functions in section 4, which
-- check the caller's role and run each action as one transaction (NFR-14).

begin;

-- =============================================================== 1. helpers
create or replace function public.app_role() returns public.user_role
language sql stable security definer set search_path = '' as $$
  select role from public.profiles where user_id = auth.uid()
$$;

create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((select role = 'admin' from public.profiles where user_id = auth.uid()), false)
$$;

create or replace function public.my_team() returns smallint
language sql stable security definer set search_path = '' as $$
  select team_id from public.profiles where user_id = auth.uid() and role = 'team_lead'
$$;

create or replace function public.manila_today() returns date
language sql stable set search_path = '' as $$
  select (now() at time zone 'Asia/Manila')::date
$$;

-- =============================================================== 2. sign-in: company accounts only, profile on first sign-in
-- FR-01, FR-03, NFR-08. Raising an error here stops the sign-up, so other accounts never get in.
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.email is null or lower(new.email) not like '%@firstcircle.com' then
    raise exception 'Sign in with your First Circle Google account.';
  end if;
  insert into public.profiles (user_id, email, full_name)
  values (new.id, lower(new.email),
          left(coalesce(new.raw_user_meta_data ->> 'full_name', new.raw_user_meta_data ->> 'name'), 100));
  return new;
end $$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- =============================================================== 3. row level security
alter table public.teams        enable row level security;
alter table public.profiles     enable row level security;
alter table public.events       enable row level security;
alter table public.requests     enable row level security;
alter table public.decisions    enable row level security;
alter table public.event_ops    enable row level security;
alter table public.event_photos enable row level security;
alter table public.audit_log    enable row level security;

-- Signed-out visitors get nothing.
revoke all on all tables in schema public from anon;

-- teams: everyone signed in reads; admins manage (FR-06).
create policy teams_read  on public.teams for select to authenticated using (true);
create policy teams_admin on public.teams for all    to authenticated using (public.is_admin()) with check (public.is_admin());

-- profiles: you read your own; admins read all. You may only mark your tutorial done;
-- roles and teams change through admin_set_user().
create policy profiles_read on public.profiles for select to authenticated
  using (user_id = auth.uid() or public.is_admin());
create policy profiles_tutorial on public.profiles for update to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());
revoke insert, update, delete on public.profiles from authenticated;
grant update (tutorial_completed, tutorial_completed_at) on public.profiles to authenticated;

-- events: Partnerships-only events are for admins only (FR-20, NFR-09). Admins edit directly (FR-16 to FR-19).
create policy events_read on public.events for select to authenticated
  using (public.is_admin() or not partnerships_only);
create policy events_admin_insert on public.events for insert to authenticated with check (public.is_admin());
create policy events_admin_update on public.events for update to authenticated using (public.is_admin()) with check (public.is_admin());
create policy events_admin_delete on public.events for delete to authenticated using (public.is_admin());

-- requests: admins read all; team leads read their own team's. Viewers read none (FR-15).
-- Other teams' queue places come from calendar_requests(), which leaves out asks and notes.
create policy requests_read on public.requests for select to authenticated
  using (public.is_admin() or team_id = public.my_team());
revoke insert, update, delete on public.requests from authenticated;

-- decisions: admins read all; team leads read decisions on their own team's requests.
create policy decisions_read on public.decisions for select to authenticated
  using (public.is_admin()
         or exists (select 1 from public.requests r where r.request_id = decisions.request_id and r.team_id = public.my_team()));
revoke insert, update, delete on public.decisions from authenticated;

-- event_ops: admins manage; a team lead reads the ops record of events assigned to their team (event pack, FR-41).
create policy event_ops_read on public.event_ops for select to authenticated
  using (public.is_admin()
         or exists (select 1 from public.events e where e.event_id = event_ops.event_id and e.assigned_team_id = public.my_team()));
create policy event_ops_admin_write on public.event_ops for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

-- event_photos: team leads add and see their own photos for their team's events; admins see all (FR-42).
create policy event_photos_read on public.event_photos for select to authenticated
  using (public.is_admin() or uploaded_by = auth.uid());
create policy event_photos_insert on public.event_photos for insert to authenticated
  with check (uploaded_by = auth.uid()
              and exists (select 1 from public.events e where e.event_id = event_photos.event_id and e.assigned_team_id = public.my_team()));
create policy event_photos_admin_delete on public.event_photos for delete to authenticated using (public.is_admin());

-- audit_log: admins read; nobody writes or edits it directly (NFR-15).
create policy audit_read on public.audit_log for select to authenticated using (public.is_admin());
revoke insert, update, delete, truncate on public.audit_log from authenticated;

-- =============================================================== 4. actions (one transaction each)
-- All return a short JSON result. Errors use plain messages that the page can show as they are.

-- Queue places and open proposals for the calendar, without asks, amounts or notes (FR-12, FR-25).
-- Team leads and admins only; viewers see no queues (FR-15).
create or replace function public.calendar_requests()
returns table (request_id uuid, kind public.request_kind, event_id uuid, team_id smallint, team_name varchar,
               status public.request_status, created_at timestamptz, proposed_title varchar, proposed_start date,
               proposed_end date, proposed_time varchar, proposed_venue varchar, proposed_city varchar,
               proposed_region public.region)
language sql stable security definer set search_path = '' as $$
  select r.request_id, r.kind, r.event_id, r.team_id, t.name, r.status, r.created_at,
         r.proposed_title, r.proposed_start, r.proposed_end, r.proposed_time, r.proposed_venue, r.proposed_city, r.proposed_region
  from public.requests r
  join public.teams t on t.team_id = r.team_id
  left join public.events e on e.event_id = r.event_id
  where public.app_role() in ('admin', 'team_lead')
    and r.status in ('pending', 'revise')
    and (e.event_id is null or public.is_admin() or not e.partnerships_only)
  order by r.created_at
$$;

-- Send a join request or a proposal (FR-23, FR-24, FR-26, UC 04, UC 05).
-- p: {kind, event_id, team_id (admins only), ask_attend, ask_booth, ask_speaking, ask_collaterals, ask_sponsorship,
--     sponsorship_amount, sponsorship_note, headcount, people, note,
--     proposed_title, proposed_start, proposed_end, proposed_time, proposed_venue, proposed_city, proposed_region,
--     proposed_organizer, proposed_url}
create or replace function public.submit_request(p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_role public.user_role := public.app_role();
  v_team smallint;
  v_kind public.request_kind := coalesce((p ->> 'kind')::public.request_kind, 'join');
  v_event public.events;
  v_queue int;
  v_id uuid;
begin
  if v_role = 'admin' then
    v_team := (p ->> 'team_id')::smallint;
  elsif v_role = 'team_lead' then
    v_team := public.my_team();
  else
    raise exception 'Only team leads can send requests.';
  end if;
  if v_team is null then raise exception 'Pick a team first.'; end if;

  if v_kind = 'join' then
    -- Lock the event so requests sent at the same moment are handled one at a time (NFR-30).
    select * into v_event from public.events where event_id = (p ->> 'event_id')::uuid for update;
    if not found or (v_event.partnerships_only and v_role <> 'admin') then raise exception 'This event is not on the calendar.'; end if;
    if v_event.partnerships_only then raise exception 'This event is set to Partnerships only.'; end if;
    if v_event.status = 'cancelled' then raise exception 'This event is cancelled.'; end if;
    if coalesce(v_event.end_date, v_event.start_date) < public.manila_today() then raise exception 'This event is over.'; end if;
    if v_event.assigned_team_id is not null then raise exception 'Another team already has this event.'; end if;
    if exists (select 1 from public.requests where event_id = v_event.event_id and team_id = v_team
               and status in ('pending', 'revise', 'approved', 'partial')) then
      raise exception 'Your team already has a request for this event.';
    end if;
    select count(*) into v_queue from public.requests
      where event_id = v_event.event_id and kind = 'join' and status in ('pending', 'revise');
    if v_queue >= 3 then raise exception 'The queue is full (3 teams).'; end if;
  else
    if (p ->> 'proposed_start')::date < public.manila_today() then raise exception 'The start date is in the past.'; end if;
  end if;

  insert into public.requests (kind, event_id, team_id, submitted_by,
    ask_attend, ask_booth, ask_speaking, ask_collaterals, ask_sponsorship, sponsorship_amount, sponsorship_note,
    headcount, people, note,
    proposed_title, proposed_start, proposed_end, proposed_time, proposed_venue, proposed_city, proposed_region,
    proposed_organizer, proposed_url)
  values (v_kind, case when v_kind = 'join' then v_event.event_id end, v_team, auth.uid(),
    coalesce((p ->> 'ask_attend')::boolean, false), coalesce((p ->> 'ask_booth')::boolean, false),
    coalesce((p ->> 'ask_speaking')::boolean, false), coalesce((p ->> 'ask_collaterals')::boolean, false),
    coalesce((p ->> 'ask_sponsorship')::boolean, false), coalesce((p ->> 'sponsorship_amount')::numeric, 0),
    nullif(trim(p ->> 'sponsorship_note'), ''),
    (p ->> 'headcount')::smallint, nullif(trim(p ->> 'people'), ''), nullif(trim(p ->> 'note'), ''),
    case when v_kind = 'propose' then nullif(trim(p ->> 'proposed_title'), '') end,
    case when v_kind = 'propose' then (p ->> 'proposed_start')::date end,
    case when v_kind = 'propose' then (p ->> 'proposed_end')::date end,
    case when v_kind = 'propose' then nullif(trim(p ->> 'proposed_time'), '') end,
    case when v_kind = 'propose' then nullif(trim(p ->> 'proposed_venue'), '') end,
    case when v_kind = 'propose' then nullif(trim(p ->> 'proposed_city'), '') end,
    case when v_kind = 'propose' then (p ->> 'proposed_region')::public.region end,
    case when v_kind = 'propose' then nullif(trim(p ->> 'proposed_organizer'), '') end,
    case when v_kind = 'propose' then nullif(trim(p ->> 'proposed_url'), '') end)
  returning request_id into v_id;

  return jsonb_build_object('request_id', v_id,
    'position', case when v_kind = 'join' then v_queue + 1 end);
end $$;

-- Edit and resubmit a request that was sent back (FR-27, UC 06). It keeps its place in the queue.
create or replace function public.resubmit_request(p_request_id uuid, p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_req public.requests;
begin
  select * into v_req from public.requests where request_id = p_request_id for update;
  if not found or (v_req.team_id is distinct from public.my_team() and not public.is_admin()) then
    raise exception 'Request not found.';
  end if;
  if v_req.status <> 'revise' then raise exception 'Only requests sent back for changes can be resubmitted.'; end if;
  if v_req.kind = 'propose' and (p ->> 'proposed_start')::date < public.manila_today() then
    raise exception 'The start date is in the past.';
  end if;
  update public.requests set
    ask_attend = coalesce((p ->> 'ask_attend')::boolean, false), ask_booth = coalesce((p ->> 'ask_booth')::boolean, false),
    ask_speaking = coalesce((p ->> 'ask_speaking')::boolean, false), ask_collaterals = coalesce((p ->> 'ask_collaterals')::boolean, false),
    ask_sponsorship = coalesce((p ->> 'ask_sponsorship')::boolean, false),
    sponsorship_amount = coalesce((p ->> 'sponsorship_amount')::numeric, 0),
    sponsorship_note = nullif(trim(p ->> 'sponsorship_note'), ''),
    headcount = (p ->> 'headcount')::smallint, people = nullif(trim(p ->> 'people'), ''), note = nullif(trim(p ->> 'note'), ''),
    proposed_title = case when kind = 'propose' then nullif(trim(p ->> 'proposed_title'), '') end,
    proposed_start = case when kind = 'propose' then (p ->> 'proposed_start')::date end,
    proposed_end = case when kind = 'propose' then (p ->> 'proposed_end')::date end,
    proposed_time = case when kind = 'propose' then nullif(trim(p ->> 'proposed_time'), '') end,
    proposed_venue = case when kind = 'propose' then nullif(trim(p ->> 'proposed_venue'), '') end,
    proposed_city = case when kind = 'propose' then nullif(trim(p ->> 'proposed_city'), '') end,
    proposed_region = case when kind = 'propose' then (p ->> 'proposed_region')::public.region end,
    proposed_organizer = case when kind = 'propose' then nullif(trim(p ->> 'proposed_organizer'), '') end,
    proposed_url = case when kind = 'propose' then nullif(trim(p ->> 'proposed_url'), '') end,
    status = 'pending'
  where request_id = p_request_id;
  return jsonb_build_object('request_id', p_request_id, 'status', 'pending');
end $$;

-- Withdraw a pending or sent-back request (FR-28, UC 06).
create or replace function public.withdraw_request(p_request_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_req public.requests;
begin
  select * into v_req from public.requests where request_id = p_request_id for update;
  if not found or (v_req.team_id is distinct from public.my_team() and not public.is_admin()) then
    raise exception 'Request not found.';
  end if;
  if v_req.status not in ('pending', 'revise') then raise exception 'Only pending requests can be withdrawn.'; end if;
  update public.requests set status = 'withdrawn' where request_id = p_request_id;
  return jsonb_build_object('request_id', p_request_id, 'status', 'withdrawn');
end $$;

-- Ask to be dropped from an assigned event (FR-29, UC 07).
create or replace function public.ask_drop(p_request_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_req public.requests;
begin
  select * into v_req from public.requests where request_id = p_request_id for update;
  if not found or v_req.team_id is distinct from public.my_team() then raise exception 'Request not found.'; end if;
  if v_req.status not in ('approved', 'partial') then raise exception 'Your team is not assigned to this event.'; end if;
  update public.requests set drop_asked = true, drop_asked_at = now() where request_id = p_request_id;
  return jsonb_build_object('request_id', p_request_id, 'drop_asked', true);
end $$;

-- Decide on a request (FR-32 to FR-34, UC 08).
-- p_action: 'approve', 'revise' or 'decline'. p_asks (approve only): the approved asks,
-- {ok_attend, ok_booth, ok_speaking, ok_collaterals, ok_sponsorship, ok_sponsorship_amount}.
create or replace function public.decide_request(p_request_id uuid, p_action text, p_asks jsonb default null, p_note text default null)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_req public.requests;
  v_event public.events;
  v_outcome public.decision_outcome;
  a_attend boolean; a_booth boolean; a_speak boolean; a_coll boolean; a_spons boolean; a_amount numeric;
  v_event_id uuid;
begin
  if not public.is_admin() then raise exception 'Only admins can decide on requests.'; end if;
  select * into v_req from public.requests where request_id = p_request_id for update;
  if not found then raise exception 'Request not found.'; end if;
  if v_req.status <> 'pending' then raise exception 'This request has already been decided.'; end if;

  if p_action in ('revise', 'decline') then
    v_outcome := case p_action when 'revise' then 'revise' else 'declined' end;
    insert into public.decisions (request_id, outcome, note, decided_by, is_test)
      values (p_request_id, v_outcome, nullif(trim(p_note), ''), auth.uid(), v_req.is_test);
    update public.requests set status = v_outcome::text::public.request_status where request_id = p_request_id;
    return jsonb_build_object('request_id', p_request_id, 'status', v_outcome);
  elsif p_action <> 'approve' then
    raise exception 'Unknown decision.';
  end if;

  -- Approved asks can only be ones the team asked for, and never a higher amount.
  a_attend := v_req.ask_attend      and coalesce((p_asks ->> 'ok_attend')::boolean, false);
  a_booth  := v_req.ask_booth       and coalesce((p_asks ->> 'ok_booth')::boolean, false);
  a_speak  := v_req.ask_speaking    and coalesce((p_asks ->> 'ok_speaking')::boolean, false);
  a_coll   := v_req.ask_collaterals and coalesce((p_asks ->> 'ok_collaterals')::boolean, false);
  a_spons  := v_req.ask_sponsorship and coalesce((p_asks ->> 'ok_sponsorship')::boolean, false);
  a_amount := case when a_spons then coalesce((p_asks ->> 'ok_sponsorship_amount')::numeric, v_req.sponsorship_amount) else 0 end;
  if not (a_attend or a_booth or a_speak or a_coll or a_spons) then
    raise exception 'Tick at least one item to approve, or choose Decline.';
  end if;
  if a_spons and (a_amount <= 0 or a_amount > v_req.sponsorship_amount) then
    raise exception 'The approved amount must be more than 0 and no more than the amount asked for.';
  end if;
  v_outcome := case when (v_req.ask_attend and not a_attend) or (v_req.ask_booth and not a_booth)
                      or (v_req.ask_speaking and not a_speak) or (v_req.ask_collaterals and not a_coll)
                      or (v_req.ask_sponsorship and not a_spons) or (a_spons and a_amount < v_req.sponsorship_amount)
                    then 'partial' else 'approved' end;

  if v_req.kind = 'join' then
    select * into v_event from public.events where event_id = v_req.event_id for update;
    if v_event.partnerships_only then raise exception 'This event is set to Partnerships only. Open it to teams first.'; end if;
    if v_event.status = 'cancelled' then raise exception 'This event is cancelled.'; end if;
    if v_event.assigned_team_id is not null then raise exception 'Another team already has this event. Drop them first.'; end if;
    update public.events set assigned_team_id = v_req.team_id, assigned_request_id = v_req.request_id, assigned_at = now()
      where event_id = v_event.event_id;
    v_event_id := v_event.event_id;
  else
    -- An approved proposal becomes an event assigned to the proposing team (FR-33).
    insert into public.events (title, start_date, end_date, time_text, venue, city, region, event_type, organizer, url,
                               origin, proposed_by_team_id, assigned_team_id, assigned_request_id, assigned_at, is_test, created_by)
    values (v_req.proposed_title, v_req.proposed_start, v_req.proposed_end, v_req.proposed_time, v_req.proposed_venue,
            v_req.proposed_city, v_req.proposed_region, 'Proposed by team', v_req.proposed_organizer, v_req.proposed_url,
            'proposal', v_req.team_id, v_req.team_id, v_req.request_id, now(), v_req.is_test, auth.uid())
    returning event_id into v_event_id;
    update public.requests set event_id = v_event_id where request_id = p_request_id;
  end if;

  insert into public.decisions (request_id, outcome, ok_attend, ok_booth, ok_speaking, ok_collaterals, ok_sponsorship,
                                ok_sponsorship_amount, note, decided_by, is_test)
    values (p_request_id, v_outcome, a_attend, a_booth, a_speak, a_coll, a_spons,
            case when a_spons then a_amount end, nullif(trim(p_note), ''), auth.uid(), v_req.is_test);
  update public.requests set status = v_outcome::text::public.request_status where request_id = p_request_id;
  return jsonb_build_object('request_id', p_request_id, 'status', v_outcome, 'event_id', v_event_id);
end $$;

-- Drop the assigned team (FR-35, UC 11). The next team in the queue becomes first in line.
create or replace function public.drop_team(p_event_id uuid, p_note text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_event public.events; v_req public.requests;
begin
  if not public.is_admin() then raise exception 'Only admins can drop a team.'; end if;
  select * into v_event from public.events where event_id = p_event_id for update;
  if not found or v_event.assigned_request_id is null then raise exception 'No team is assigned to this event.'; end if;
  select * into v_req from public.requests where request_id = v_event.assigned_request_id for update;
  update public.events set assigned_team_id = null, assigned_request_id = null, assigned_at = null where event_id = p_event_id;
  update public.requests set status = 'dropped' where request_id = v_req.request_id;
  insert into public.decisions (request_id, outcome, note, decided_by, is_test)
    values (v_req.request_id, 'dropped',
            coalesce(nullif(trim(p_note), ''), case when v_req.drop_asked then 'Dropped at the team''s request.' else 'Dropped by an admin.' end),
            auth.uid(), v_req.is_test);
  return jsonb_build_object('event_id', p_event_id, 'dropped_team_id', v_req.team_id);
end $$;

-- Partnerships-only on or off (FR-20, UC 10). Turning it on drops the assigned team and declines open requests with a note.
create or replace function public.set_partnerships_only(p_event_id uuid, p_on boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_event public.events; v_note text := 'This event is now reserved for Partnerships.'; v_declined int := 0;
begin
  if not public.is_admin() then raise exception 'Only admins can change this.'; end if;
  select * into v_event from public.events where event_id = p_event_id for update;
  if not found then raise exception 'Event not found.'; end if;
  if p_on then
    if v_event.assigned_request_id is not null then
      perform public.drop_team(p_event_id, v_note);
    end if;
    insert into public.decisions (request_id, outcome, note, decided_by, is_test)
      select request_id, 'declined', v_note, auth.uid(), is_test from public.requests
      where event_id = p_event_id and status in ('pending', 'revise');
    get diagnostics v_declined = row_count;
    update public.requests set status = 'declined' where event_id = p_event_id and status in ('pending', 'revise');
    update public.events set partnerships_only = true, partnerships_attending = true where event_id = p_event_id;
  else
    update public.events set partnerships_only = false where event_id = p_event_id;
  end if;
  return jsonb_build_object('event_id', p_event_id, 'partnerships_only', p_on, 'declined', v_declined);
end $$;

-- Set a user's role and team (FR-05, UC 14). At least one admin must remain.
create or replace function public.admin_set_user(p_user_id uuid, p_role public.user_role, p_team_id integer default null)
returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_admin() then raise exception 'Only admins can change roles and teams.'; end if;
  if p_role <> 'admin' and exists (select 1 from public.profiles where user_id = p_user_id and role = 'admin')
     and (select count(*) from public.profiles where role = 'admin') <= 1 then
    raise exception 'At least one admin must remain.';
  end if;
  if p_role = 'team_lead' and p_team_id is null then raise exception 'Pick a team for the team lead.'; end if;
  update public.profiles set role = p_role, team_id = case when p_role = 'team_lead' then p_team_id end
    where user_id = p_user_id;
  if not found then raise exception 'User not found.'; end if;
  return jsonb_build_object('user_id', p_user_id, 'role', p_role, 'team_id', p_team_id);
end $$;

-- Delete all test entries and everything linked to them (FR-22).
create or replace function public.clear_test_entries() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_events int; v_requests int;
begin
  if not public.is_admin() then raise exception 'Only admins can clear test entries.'; end if;
  delete from public.requests where is_test and event_id is null;
  get diagnostics v_requests = row_count;
  delete from public.events where is_test;   -- requests, decisions, ops and photo rows follow by cascade
  get diagnostics v_events = row_count;
  return jsonb_build_object('events_deleted', v_events, 'proposals_deleted', v_requests);
end $$;

-- Only signed-in users may call these.
revoke execute on all functions in schema public from public, anon;
grant execute on function public.app_role(), public.is_admin(), public.my_team(), public.manila_today(),
  public.calendar_requests(), public.submit_request(jsonb), public.resubmit_request(uuid, jsonb),
  public.withdraw_request(uuid), public.ask_drop(uuid), public.decide_request(uuid, text, jsonb, text),
  public.drop_team(uuid, text), public.set_partnerships_only(uuid, boolean),
  public.admin_set_user(uuid, public.user_role, integer), public.clear_test_entries()
  to authenticated;

-- =============================================================== 5. automatic ops record (FR-21, FR-33)
-- An event gets an ops record as soon as a team is assigned or Partnerships attends.
create or replace function public.ensure_event_ops() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.assigned_team_id is not null or new.partnerships_attending then
    insert into public.event_ops (event_id) values (new.event_id) on conflict (event_id) do nothing;
  end if;
  return new;
end $$;

create trigger events_ensure_ops after insert or update of assigned_team_id, partnerships_attending on public.events
  for each row execute function public.ensure_event_ops();

-- =============================================================== 6. audit log (FR-07, NFR-15)
-- Written by triggers, so every change is logged whichever way it was made. Only changed fields are kept.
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
begin
  if tg_op = 'UPDATE' then
    select jsonb_object_agg(key, jsonb_build_object('old', v_old -> key, 'new', value)) into v_diff
      from jsonb_each(v_new) where key <> 'updated_at' and v_old -> key is distinct from value;
    if v_diff is null then return null; end if;   -- nothing that matters changed
    if v_entity = 'profile' and not (v_diff ? 'role' or v_diff ? 'team_id') then return null; end if;
  else
    v_diff := v_row;
  end if;

  v_id := coalesce(v_row ->> 'event_id', v_row ->> 'request_id', v_row ->> 'decision_id', v_row ->> 'user_id', v_row ->> 'team_id');
  if v_entity = 'request' then v_id := v_row ->> 'request_id'; end if;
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

  insert into public.audit_log (actor_id, action, entity_type, entity_id, event_id, details)
  values ((select user_id from public.profiles where user_id = auth.uid()),
          v_entity::text || '.' || lower(tg_op), v_entity, v_id, v_event, v_diff);
  return null;
end $$;

create trigger audit_teams     after insert or update or delete on public.teams     for each row execute function public.audit_row('team');
create trigger audit_profiles  after insert or update or delete on public.profiles  for each row execute function public.audit_row('profile');
create trigger audit_events    after insert or update or delete on public.events    for each row execute function public.audit_row('event');
create trigger audit_requests  after insert or update or delete on public.requests  for each row execute function public.audit_row('request');
create trigger audit_decisions after insert or delete           on public.decisions for each row execute function public.audit_row('decision');
create trigger audit_event_ops after insert or update or delete on public.event_ops for each row execute function public.audit_row('event_ops');

-- =============================================================== 7. photo storage (NFR-10, NFR-12)
-- Private bucket; files are stored as event-photos/{event_id}/{file}. Up to 10 MB, images only.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('event-photos', 'event-photos', false, 10485760, array['image/jpeg', 'image/png', 'image/webp', 'image/gif'])
on conflict (id) do nothing;

create policy event_photos_upload on storage.objects for insert to authenticated
  with check (bucket_id = 'event-photos'
              and exists (select 1 from public.events e
                          where e.event_id::text = (storage.foldername(name))[1]
                            and e.assigned_team_id = public.my_team()));
create policy event_photos_view on storage.objects for select to authenticated
  using (bucket_id = 'event-photos' and (public.is_admin() or owner_id = auth.uid()::text));
create policy event_photos_admin_delete on storage.objects for delete to authenticated
  using (bucket_id = 'event-photos' and public.is_admin());

commit;
