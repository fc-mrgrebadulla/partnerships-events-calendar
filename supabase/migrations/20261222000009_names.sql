-- Partnerships Events Calendar: optional names for team leads and admins (Test Build Version 1.10.0).
-- Run after 20261222000008_account_manager_invites.sql.
--
-- People who sign in with an email link have no name until someone sets one. Admins can now give a name when they
-- pre-assign a team lead or admin, and set or change anyone's name on the Teams page.

begin;

-- =============================================================== 1. a name on a pre-assignment (D9)
alter table public.pre_assignments add column if not exists full_name varchar(100)
  check (full_name is null or length(trim(full_name)) > 0);
grant update (role, team_id, added_by, full_name) on public.pre_assignments to authenticated;

-- =============================================================== 2. pre-assign with an optional name
drop function if exists public.preassign_role(text, public.user_role, integer);
create or replace function public.preassign_role(p_email text, p_role public.user_role, p_team_id integer default null,
                                                 p_name text default null)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_email text := lower(trim(coalesce(p_email, '')));
  v_name text := left(nullif(trim(coalesce(p_name, '')), ''), 100);
  v_user uuid;
begin
  if not public.is_admin() then raise exception 'Only admins can pre-assign roles.'; end if;
  if v_email !~ '^[a-z0-9._%+-]+@firstcircle\.com$' then raise exception 'Enter a @firstcircle.com email address.'; end if;
  if p_role not in ('team_lead', 'admin') then raise exception 'Pre-assign a team lead or an admin.'; end if;
  if p_role = 'team_lead' and p_team_id is null then raise exception 'Pick a team for the team lead.'; end if;
  if p_role = 'team_lead' and not exists (select 1 from public.teams where team_id = p_team_id) then
    raise exception 'Team not found.';
  end if;

  select user_id into v_user from public.profiles where email = v_email;
  if found then
    -- The person has already signed in: apply the role now, with the usual checks, and the name if one was given.
    perform public.admin_set_user(v_user, p_role, p_team_id);
    if v_name is not null then update public.profiles set full_name = v_name where user_id = v_user; end if;
    return jsonb_build_object('applied', true, 'user_id', v_user);
  end if;

  if exists (select 1 from public.pre_assignments where email = v_email) then
    raise exception 'This email is already pre-assigned. Change it in the pending list.';
  end if;
  insert into public.pre_assignments (email, role, team_id, added_by, full_name)
  values (v_email, p_role, case when p_role = 'team_lead' then p_team_id end, auth.uid(), v_name);
  return jsonb_build_object('applied', false, 'email', v_email);
end $$;
revoke execute on function public.preassign_role(text, public.user_role, integer, text) from public, anon;
grant execute on function public.preassign_role(text, public.user_role, integer, text) to authenticated;

-- =============================================================== 3. first sign-in takes the pre-assigned name
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_pre public.pre_assignments;
begin
  if new.email is null or lower(new.email) not like '%@firstcircle.com' then
    raise exception 'Sign in with your First Circle Google account.';
  end if;
  select * into v_pre from public.pre_assignments where email = lower(new.email);
  insert into public.profiles (user_id, email, full_name, role, team_id)
  values (new.id, lower(new.email),
          left(coalesce(v_pre.full_name, new.raw_user_meta_data ->> 'full_name', new.raw_user_meta_data ->> 'name'), 100),
          coalesce(v_pre.role, 'viewer'), v_pre.team_id);
  if v_pre.pre_assignment_id is not null then
    delete from public.pre_assignments where pre_assignment_id = v_pre.pre_assignment_id;
  end if;
  return new;
end $$;

-- =============================================================== 4. admins set or clear anyone's name
create or replace function public.admin_set_name(p_user_id uuid, p_name text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_admin() then raise exception 'Only admins can change names.' using errcode = '42501'; end if;
  update public.profiles set full_name = left(nullif(trim(coalesce(p_name, '')), ''), 100) where user_id = p_user_id;
  if not found then raise exception 'User not found.'; end if;
end $$;
revoke all on function public.admin_set_name(uuid, text) from public, anon;
grant execute on function public.admin_set_name(uuid, text) to authenticated;

-- =============================================================== 5. name changes appear in the change history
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
    if v_entity = 'profile' and not (v_diff ? 'role' or v_diff ? 'team_id' or v_diff ? 'preview_role' or v_diff ? 'preview_team_id' or v_diff ? 'full_name') then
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

commit;

-- Check: expect the new column and function.
select 'column' as kind, column_name::text as name from information_schema.columns
 where table_schema = 'public' and table_name = 'pre_assignments' and column_name = 'full_name'
union all select 'function', proname::text from pg_proc where proname = 'admin_set_name';
