-- Partnerships Events Calendar: fixes from the simultaneous-action and edge-case tests (NFR-30, NFR-31; Test Build Version 1.13.1).
-- Run after 20261223000012_email_notifications.sql. No tables change, and no data changes.
--
-- 1. Requests that arrive in the same instant now show in the order they were accepted, so a team that is told it is
--    number 2 is number 2 on the calendar.
-- 2. A request or proposal that is sent again because the reply was lost is saved once.
-- 3. Two people working on the same event no longer block each other. Every action now locks the event first, then the request.

begin;

-- Send a join request or a proposal (FR-23 to FR-26, UC 04, UC 05).
create or replace function public.submit_request(p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_role public.user_role := public.app_role();
  v_team smallint;
  v_kind public.request_kind := coalesce((p ->> 'kind')::public.request_kind, 'join');
  v_event public.events;
  v_queue int;
  v_found boolean;
  v_id uuid := coalesce(nullif(p ->> 'request_id', '')::uuid, gen_random_uuid());   -- the form makes one ID, however often it is sent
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
    v_found := found;
  end if;

  -- Sent again because the first reply was lost: it is already saved, so answer as if it had just arrived (NFR-31).
  if exists (select 1 from public.requests where request_id = v_id and submitted_by = auth.uid()) then
    return jsonb_build_object('request_id', v_id, 'repeat', true, 'position', (
      select nullif(count(*), 0) from public.requests m join public.requests r on r.event_id = m.event_id and r.kind = 'join'
         and r.status in ('pending', 'revise') and r.created_at <= m.created_at
       where m.request_id = v_id and m.kind = 'join'));
  end if;

  if v_kind = 'join' then
    if not v_found or (v_event.partnerships_only and v_role <> 'admin') then raise exception 'This event is not on the calendar.'; end if;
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

  insert into public.requests (request_id, created_at, kind, event_id, team_id, submitted_by,
    ask_attend, ask_booth, ask_speaking, ask_collaterals, ask_sponsorship, sponsorship_amount, sponsorship_note,
    headcount, people, note,
    proposed_title, proposed_start, proposed_end, proposed_time, proposed_venue, proposed_city, proposed_region,
    proposed_organizer, proposed_url)
  -- The time is read now, after waiting for the event, so the place told to the team is the place the calendar shows (FR-25).
  values (v_id, clock_timestamp(), v_kind, case when v_kind = 'join' then v_event.event_id end, v_team, auth.uid(),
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
    case when v_kind = 'propose' then nullif(trim(p ->> 'proposed_url'), '') end);

  return jsonb_build_object('request_id', v_id,
    'position', case when v_kind = 'join' then v_queue + 1 end);
end $$;

-- Decide on a request (FR-32 to FR-34, UC 08).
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
  -- Always lock the event before its requests, like the other actions. In the other order, an admin approving a request and
  -- an admin setting the event to Partnerships only could wait for each other, and one got a technical error (NFR-14).
  perform 1 from public.events e join public.requests r on r.event_id = e.event_id where r.request_id = p_request_id for update of e;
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

-- Resubmit after changes were asked for. The event is locked first (see decide_request).
create or replace function public.resubmit_request(p_request_id uuid, p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_req public.requests;
begin
  perform 1 from public.events e join public.requests r on r.event_id = e.event_id where r.request_id = p_request_id for update of e;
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

-- Withdraw a pending request. The event is locked first (see decide_request).
create or replace function public.withdraw_request(p_request_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_req public.requests;
begin
  perform 1 from public.events e join public.requests r on r.event_id = e.event_id where r.request_id = p_request_id for update of e;
  select * into v_req from public.requests where request_id = p_request_id for update;
  if not found or (v_req.team_id is distinct from public.my_team() and not public.is_admin()) then
    raise exception 'Request not found.';
  end if;
  if v_req.status not in ('pending', 'revise') then raise exception 'Only pending requests can be withdrawn.'; end if;
  update public.requests set status = 'withdrawn' where request_id = p_request_id;
  return jsonb_build_object('request_id', p_request_id, 'status', 'withdrawn');
end $$;

-- Ask to be dropped. The event is locked first (see decide_request).
create or replace function public.ask_drop(p_request_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_req public.requests;
begin
  perform 1 from public.events e join public.requests r on r.event_id = e.event_id where r.request_id = p_request_id for update of e;
  select * into v_req from public.requests where request_id = p_request_id for update;
  if not found or v_req.team_id is distinct from public.my_team() then raise exception 'Request not found.'; end if;
  if v_req.status not in ('approved', 'partial') then raise exception 'Your team is not assigned to this event.'; end if;
  update public.requests set drop_asked = true, drop_asked_at = now() where request_id = p_request_id;
  return jsonb_build_object('request_id', p_request_id, 'drop_asked', true);
end $$;

commit;

-- Check: expect two rows that both say true.
select 'requests show in the order accepted' as fix, pg_get_functiondef('public.submit_request(jsonb)'::regprocedure) like '%clock_timestamp()%' as installed
union all
select 'people do not block each other', count(*) = 4 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'public' and p.prosrc like '%for update of e%';
