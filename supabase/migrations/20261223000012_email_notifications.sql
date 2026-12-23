-- Partnerships Events Calendar: email notifications (change request CR-07; Test Build Version 1.13.0).
-- Run after 20261223000011_backups.sql.
--
-- When a request, a decision or a cancellation is saved, triggers queue one email for each person to be told
-- (FR-65, FR-66, UC 19). A Google Apps Script (apps-script-email) takes the queued emails every 5 minutes, sends them
-- and reports back through the functions below, with its own email token (NFR-07). A problem with an email never stops
-- the request or decision (NFR-42).
--
-- After running this file, create the token once with:   select public.new_email_token();
-- and paste the result into the Apps Script's Script Properties as EMAIL_TOKEN (see apps-script-email/README.md).
-- No emails are sent until turnOn is run in that script; what happened before then is skipped.

alter type public.audit_entity add value if not exists 'email_notification';

begin;

-- =============================================================== 1. D13 email_notifications
create type public.notification_kind as enum ('new_request', 'new_proposal', 'resubmitted', 'drop_asked', 'withdrawn',
  'approved', 'approved_changes', 'declined', 'sent_back', 'team_dropped', 'event_cancelled');
create type public.notification_status as enum ('queued', 'sending', 'sent', 'failed', 'skipped');

create table public.email_notifications (
  notification_id uuid primary key default gen_random_uuid(),
  kind         public.notification_kind not null,
  request_id   uuid not null references public.requests (request_id) on delete cascade,
  recipient_id uuid not null references public.profiles (user_id) on delete cascade,
  actor_id     uuid references public.profiles (user_id) on delete set null,
  details      jsonb not null,                    -- what the email says, as it was when the action was saved
  status       public.notification_status not null default 'queued',
  attempts     smallint not null default 0 check (attempts between 0 and 5),
  error        varchar(300),
  created_at   timestamptz not null default now(),
  claimed_at   timestamptz,
  sent_at      timestamptz
);
create index email_notifications_open_idx on public.email_notifications (created_at) where status in ('queued', 'sending');
create index email_notifications_request_idx on public.email_notifications (request_id);
-- No one opens this table from the web app: Row Level Security is on, with no policy that lets anyone in.
alter table public.email_notifications enable row level security;
revoke all on public.email_notifications from anon, authenticated;

-- =============================================================== 2. queue the emails
-- One row per person. p_decision is set for an admin's decision or drop.
create or replace function public.queue_emails(p_kind public.notification_kind, p_req public.requests, p_decision public.decisions default null)
returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_event public.events;
  v_actor public.profiles;
  v_to    uuid[];
  v_join  boolean;
begin
  select * into v_event from public.events where event_id = p_req.event_id;
  v_join := found;
  if p_req.is_test or coalesce(v_event.is_test, false) then return; end if;   -- test entries never send emails (FR-68)

  if p_kind in ('new_request', 'new_proposal', 'resubmitted', 'drop_asked', 'withdrawn') then
    select array_agg(user_id) into v_to from public.profiles where role = 'admin';   -- the real role, also during a preview
  else
    -- The team lead who submitted it, or the team's current team leads if that person is not one of them.
    select array_agg(user_id) into v_to from public.profiles
     where user_id = p_req.submitted_by and role = 'team_lead' and team_id = p_req.team_id;
    if v_to is null then
      select array_agg(user_id) into v_to from public.profiles where role = 'team_lead' and team_id = p_req.team_id;
    end if;
  end if;
  if v_to is null then return; end if;

  select * into v_actor from public.profiles where user_id = auth.uid();
  insert into public.email_notifications (kind, request_id, recipient_id, actor_id, details)
  select p_kind, p_req.request_id, u, v_actor.user_id, jsonb_strip_nulls(jsonb_build_object(
      'proposal', p_req.kind = 'propose',
      'event_id', p_req.event_id,
      'title',    case when v_join then v_event.title      else p_req.proposed_title end,
      'start',    case when v_join then v_event.start_date else p_req.proposed_start end,
      'end',      case when v_join then v_event.end_date   else p_req.proposed_end   end,
      'time',     case when v_join then v_event.time_text  else p_req.proposed_time  end,
      'venue',    case when v_join then v_event.venue      else p_req.proposed_venue end,
      'city',     case when v_join then v_event.city       else p_req.proposed_city  end,
      'region',   case when v_join then v_event.region     else p_req.proposed_region end,
      'team',     (select name from public.teams where team_id = p_req.team_id),
      'by',       coalesce(v_actor.full_name, v_actor.email),
      'asks',     jsonb_build_object('attend', p_req.ask_attend, 'booth', p_req.ask_booth, 'speaking', p_req.ask_speaking,
                    'collaterals', p_req.ask_collaterals, 'sponsorship', p_req.ask_sponsorship, 'amount', p_req.sponsorship_amount),
      'sponsorship_note', p_req.sponsorship_note, 'headcount', p_req.headcount, 'people', p_req.people, 'team_note', p_req.note,
      'approved', case when p_decision.outcome in ('approved', 'partial') then jsonb_build_object('attend', p_decision.ok_attend,
                    'booth', p_decision.ok_booth, 'speaking', p_decision.ok_speaking, 'collaterals', p_decision.ok_collaterals,
                    'sponsorship', p_decision.ok_sponsorship, 'amount', p_decision.ok_sponsorship_amount) end,
      'admin_note', p_decision.note))
    from unnest(v_to) u;
end $$;
revoke all on function public.queue_emails(public.notification_kind, public.requests, public.decisions) from public, anon, authenticated;

-- Each trigger catches its own errors, so an email problem never undoes the action (NFR-42).
create or replace function public.requests_queue_emails() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  begin
    if tg_op = 'INSERT' then
      perform public.queue_emails(case when new.kind = 'propose' then 'new_proposal' else 'new_request' end::public.notification_kind, new);
    elsif old.status = 'revise' and new.status = 'pending' then
      perform public.queue_emails('resubmitted', new);
    elsif new.status = 'withdrawn' and old.status <> 'withdrawn' then
      perform public.queue_emails('withdrawn', new);
    elsif new.drop_asked and not old.drop_asked then
      perform public.queue_emails('drop_asked', new);
    end if;
  exception when others then
    raise warning 'Email not queued for request %: %', new.request_id, sqlerrm;
  end;
  return null;
end $$;
drop trigger if exists requests_emails on public.requests;
create trigger requests_emails after insert or update of status, drop_asked on public.requests
  for each row execute function public.requests_queue_emails();

create or replace function public.decisions_queue_emails() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_req public.requests;
begin
  begin
    select * into v_req from public.requests where request_id = new.request_id;
    perform public.queue_emails(case new.outcome when 'approved' then 'approved' when 'partial' then 'approved_changes'
      when 'revise' then 'sent_back' when 'declined' then 'declined' else 'team_dropped' end::public.notification_kind, v_req, new);
  exception when others then
    raise warning 'Email not queued for decision %: %', new.decision_id, sqlerrm;
  end;
  return null;
end $$;
drop trigger if exists decisions_emails on public.decisions;
create trigger decisions_emails after insert on public.decisions
  for each row execute function public.decisions_queue_emails();

create or replace function public.events_queue_emails() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_req public.requests;
begin
  begin
    for v_req in select * from public.requests
                  where event_id = new.event_id and status in ('pending', 'revise', 'approved', 'partial') loop
      perform public.queue_emails('event_cancelled', v_req);
    end loop;
  exception when others then
    raise warning 'Emails not queued for cancelled event %: %', new.event_id, sqlerrm;
  end;
  return null;
end $$;
drop trigger if exists events_emails on public.events;
create trigger events_emails after update of status on public.events
  for each row when (new.status = 'cancelled' and old.status <> 'cancelled') execute function public.events_queue_emails();

revoke all on function public.requests_queue_emails(), public.decisions_queue_emails(), public.events_queue_emails() from public, anon, authenticated;

-- =============================================================== 3. email token (NFR-07)
create or replace function public.new_email_token() returns text
language plpgsql security definer set search_path = '' as $$
declare
  v_token text := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
  v_hash  text := encode(sha256(convert_to(v_token, 'UTF8')), 'hex');
  v_id    uuid;
begin
  select id into v_id from vault.secrets where name = 'email_token_hash';
  if v_id is null then
    perform vault.create_secret(v_hash, 'email_token_hash', 'Fingerprint of the Apps Script email token (CR-07)');
  else
    perform vault.update_secret(v_id, v_hash);
  end if;
  return v_token;
end $$;
revoke all on function public.new_email_token() from public, anon, authenticated;

create or replace function public.email_check(p_token text) returns void
language plpgsql stable security definer set search_path = '' as $$
begin
  if p_token is null or length(p_token) < 32 or not exists (
       select 1 from vault.decrypted_secrets
        where name = 'email_token_hash'
          and decrypted_secret = encode(sha256(convert_to(p_token, 'UTF8')), 'hex')) then
    raise exception 'Not allowed.' using errcode = '42501';
  end if;
end $$;
revoke all on function public.email_check(text) from public, anon, authenticated;

-- =============================================================== 4. functions for the Apps Script
-- Marks emails as failed and shows them in the change history (FR-69).
create or replace function public.fail_emails(p_ids uuid[], p_error text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  with f as (
    update public.email_notifications set status = 'failed', error = left(p_error, 300)
     where notification_id = any (p_ids) returning *)
  insert into public.audit_log (actor_id, action, entity_type, entity_id, event_id, outcome, details)
  select null, 'email_notification.fail', 'email_notification', f.notification_id::text, r.event_id, 'failed',
         jsonb_build_object('kind', f.kind, 'email', p.email, 'title', f.details ->> 'title', 'error', left(p_error, 300))
    from f join public.requests r using (request_id) join public.profiles p on p.user_id = f.recipient_id;
end $$;
revoke all on function public.fail_emails(uuid[], text) from public, anon, authenticated;

-- Hands over the next email and marks it as being sent, so it can never be handed over twice at once. Returns null when
-- there is nothing to send. An email that failed waits for the next run.
create or replace function public.email_next(p_token text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_ids uuid[]; v_out jsonb;
begin
  perform public.email_check(p_token);
  -- A run that stopped while sending: the email may have gone out, so it is not sent again (NFR-42).
  select array_agg(notification_id) into v_ids from public.email_notifications
   where status = 'sending' and claimed_at < now() - interval '15 minutes';
  if v_ids is not null then
    perform public.fail_emails(v_ids, 'The email sender stopped while sending. The email may or may not have arrived.');
  end if;
  select array_agg(notification_id) into v_ids from public.email_notifications
   where status = 'queued' and created_at < now() - interval '24 hours';
  if v_ids is not null then perform public.fail_emails(v_ids, 'Not sent within 24 hours.'); end if;

  update public.email_notifications n set status = 'sending', claimed_at = now(), attempts = attempts + 1
    from public.profiles p
   where p.user_id = n.recipient_id
     and n.notification_id = (select q.notification_id from public.email_notifications q
           where q.status = 'queued' and (q.claimed_at is null or q.claimed_at < now() - interval '4 minutes')
           order by q.created_at, q.notification_id limit 1 for update skip locked)
  returning jsonb_build_object('id', n.notification_id, 'kind', n.kind, 'to', p.email, 'name', p.full_name, 'details', n.details) into v_out;
  return v_out;
end $$;
revoke all on function public.email_next(text) from public, authenticated;
grant execute on function public.email_next(text) to anon;

-- Records the result of one email. A failed one goes back in the queue, up to 5 tries.
create or replace function public.email_report(p_token text, p_id uuid, p_ok boolean, p_error text default null) returns void
language plpgsql security definer set search_path = '' as $$
declare v_row public.email_notifications;
begin
  perform public.email_check(p_token);
  select * into v_row from public.email_notifications where notification_id = p_id and status = 'sending' for update;
  if not found then return; end if;
  if p_ok then
    update public.email_notifications set status = 'sent', sent_at = now(), error = null where notification_id = p_id;
  elsif v_row.attempts >= 5 then
    perform public.fail_emails(array[p_id], coalesce(nullif(p_error, ''), 'Unknown error'));
  else
    update public.email_notifications set status = 'queued', error = left(coalesce(nullif(p_error, ''), 'Unknown error'), 300)
     where notification_id = p_id;
  end if;
end $$;
revoke all on function public.email_report(text, uuid, boolean, text) from public, authenticated;
grant execute on function public.email_report(text, uuid, boolean, text) to anon;

-- Switching the emails on skips everything that is still waiting from before (FR-68).
create or replace function public.email_start(p_token text) returns integer
language plpgsql security definer set search_path = '' as $$
declare v_n integer;
begin
  perform public.email_check(p_token);
  update public.email_notifications set status = 'skipped' where status = 'queued';
  get diagnostics v_n = row_count;
  return v_n;
end $$;
revoke all on function public.email_start(text) from public, authenticated;
grant execute on function public.email_start(text) to anon;

-- How many emails are in each status. Changes nothing; the script uses it to check the token.
create or replace function public.email_status(p_token text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.email_check(p_token);
  return (select coalesce(jsonb_object_agg(status, n), '{}') from (select status, count(*) n from public.email_notifications group by status) s);
end $$;
revoke all on function public.email_status(text) from public, authenticated;
grant execute on function public.email_status(text) to anon;

commit;

-- Check: expect 3 rows, one trigger each on decisions, events and requests.
select event_object_table as table_name, trigger_name from information_schema.triggers
 where trigger_schema = 'public' and trigger_name in ('requests_emails', 'decisions_emails', 'events_emails')
 group by 1, 2 order by 1;
