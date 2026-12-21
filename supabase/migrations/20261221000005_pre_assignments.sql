-- Partnerships Events Calendar: pre-assign team leads and admins by email (change request CR-02).
-- Run after 20261221000004_role_preview.sql.
--
-- An admin enters a @firstcircle.com email and a role (team lead with a team, or admin) before the person's
-- first sign-in (FR-51). Pending entries can be changed or removed (FR-52). At first sign-in the person's
-- profile is created with that role instead of viewer, and the entry is removed (FR-53). Only admins who are
-- not previewing another role can see or change entries (NFR-34), and every change is logged (NFR-35).

-- A new kind of audit entry. Added outside the transaction below so it can be used straight away.
alter type public.audit_entity add value if not exists 'pre_assignment';

begin;

-- =============================================================== 1. table (D9)
create table public.pre_assignments (
  pre_assignment_id uuid primary key default gen_random_uuid(),
  email             varchar(254) not null unique
                    check (email = lower(email) and email ~ '^[a-z0-9._%+-]+@firstcircle\.com$'),
  role              public.user_role not null check (role in ('team_lead', 'admin')),
  team_id           smallint references public.teams (team_id),
  added_by          uuid references public.profiles (user_id) on delete set null,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  constraint pre_assignment_team check ((role = 'team_lead') = (team_id is not null))
);
comment on table public.pre_assignments is 'CR-02: roles pre-assigned by email before a person''s first sign-in.';

create trigger pre_assignments_updated_at before update on public.pre_assignments
  for each row execute function public.set_updated_at();

-- =============================================================== 2. access: admins only (not while previewing)
alter table public.pre_assignments enable row level security;
revoke all on public.pre_assignments from anon, authenticated;
grant select, delete on public.pre_assignments to authenticated;
grant update (role, team_id, added_by) on public.pre_assignments to authenticated;   -- new entries go through preassign_role()
create policy pre_assignments_admin on public.pre_assignments for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

-- =============================================================== 3. add a pre-assignment, or apply it now if the person has an account
create or replace function public.preassign_role(p_email text, p_role public.user_role, p_team_id integer default null)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_email text := lower(trim(coalesce(p_email, '')));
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
    -- The person has already signed in: apply the role now, with the usual checks.
    perform public.admin_set_user(v_user, p_role, p_team_id);
    return jsonb_build_object('applied', true, 'user_id', v_user);
  end if;

  if exists (select 1 from public.pre_assignments where email = v_email) then
    raise exception 'This email is already pre-assigned. Change it in the pending list.';
  end if;
  insert into public.pre_assignments (email, role, team_id, added_by)
  values (v_email, p_role, case when p_role = 'team_lead' then p_team_id end, auth.uid());
  return jsonb_build_object('applied', false, 'email', v_email);
end $$;

revoke execute on function public.preassign_role(text, public.user_role, integer) from public, anon;
grant execute on function public.preassign_role(text, public.user_role, integer) to authenticated;

-- =============================================================== 4. first sign-in uses a matching pre-assignment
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
          left(coalesce(new.raw_user_meta_data ->> 'full_name', new.raw_user_meta_data ->> 'name'), 100),
          coalesce(v_pre.role, 'viewer'), v_pre.team_id);
  if v_pre.pre_assignment_id is not null then
    delete from public.pre_assignments where pre_assignment_id = v_pre.pre_assignment_id;
  end if;
  return new;
end $$;

-- =============================================================== 5. audit log (NFR-35)
-- Same as in 20261221000004, plus: pre-assignment entries are identified by their own ID.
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

create trigger audit_pre_assignments after insert or update or delete on public.pre_assignments
  for each row execute function public.audit_row('pre_assignment');

-- Live updates for the Teams page (NFR-19).
do $$ begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    alter publication supabase_realtime add table public.pre_assignments;
  end if;
end $$;

commit;

-- Check: expect the table and the function to be listed.
select 'table' as kind, to_regclass('public.pre_assignments')::text as name
union all
select 'function', 'preassign_role' where exists (select 1 from pg_proc where proname = 'preassign_role');
