-- Partnerships Events Calendar: admin role preview (change request CR-01).
-- Run after 20261221000003_realtime.sql.
--
-- An admin can preview the app as a team lead (of a chosen team) or as a viewer, and act as that role
-- (FR-47 to FR-50). The preview is stored on the admin's own profile, and the role helpers below follow it,
-- so every Row Level Security policy, action function and storage rule treats the admin exactly like that
-- role and team (NFR-32). The admin's stored role never changes. Every change made in preview is logged
-- under the admin, with the role and team previewed (NFR-33).

begin;

-- =============================================================== 1. preview fields on profiles
alter table public.profiles
  add column preview_role    public.user_role,
  add column preview_team_id smallint references public.teams (team_id),
  add constraint preview_role_allowed check (preview_role is null or preview_role in ('team_lead', 'viewer')),
  add constraint preview_team_pairs  check ((preview_role = 'team_lead') = (preview_team_id is not null));

comment on column public.profiles.preview_role    is 'CR-01: role an admin is previewing; empty when no preview is on.';
comment on column public.profiles.preview_team_id is 'CR-01: team an admin is previewing as team lead.';

-- =============================================================== 2. role helpers follow the preview
-- The role the database applies: an admin in preview gets the previewed role.
create or replace function public.app_role() returns public.user_role
language sql stable security definer set search_path = '' as $$
  select case when role = 'admin' and preview_role is not null then preview_role else role end
  from public.profiles where user_id = auth.uid()
$$;

-- Admin rights apply only when the admin is not previewing another role.
create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((select role = 'admin' and preview_role is null from public.profiles where user_id = auth.uid()), false)
$$;

-- The stored role, whatever is being previewed. Used only to start a preview.
create or replace function public.is_real_admin() returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((select role = 'admin' from public.profiles where user_id = auth.uid()), false)
$$;

-- The team the caller acts for: a team lead's own team, or the team an admin is previewing.
create or replace function public.my_team() returns smallint
language sql stable security definer set search_path = '' as $$
  select case when role = 'team_lead' then team_id
              when role = 'admin' and preview_role = 'team_lead' then preview_team_id end
  from public.profiles where user_id = auth.uid()
$$;

-- =============================================================== 3. start and end a preview
create or replace function public.start_preview(p_role public.user_role, p_team_id integer default null)
returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_real_admin() then raise exception 'Only admins can preview other roles.'; end if;
  if p_role not in ('team_lead', 'viewer') then raise exception 'You can preview as a team lead or a viewer.'; end if;
  if p_role = 'team_lead' and p_team_id is null then raise exception 'Pick a team to preview.'; end if;
  if p_role = 'team_lead' and not exists (select 1 from public.teams where team_id = p_team_id) then
    raise exception 'Team not found.';
  end if;
  update public.profiles
     set preview_role = p_role,
         preview_team_id = case when p_role = 'team_lead' then p_team_id end
   where user_id = auth.uid();
  return jsonb_build_object('preview_role', p_role, 'preview_team_id', case when p_role = 'team_lead' then p_team_id end);
end $$;

create or replace function public.end_preview() returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  update public.profiles set preview_role = null, preview_team_id = null
   where user_id = auth.uid() and preview_role is not null;
  return jsonb_build_object('preview_role', null);
end $$;

-- =============================================================== 4. audit log notes the preview (NFR-33)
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

  insert into public.audit_log (actor_id, action, entity_type, entity_id, event_id, details)
  values (v_actor.user_id, v_entity::text || '.' || lower(tg_op), v_entity, v_id, v_event, v_diff);
  return null;
end $$;

revoke execute on function public.is_real_admin(), public.start_preview(public.user_role, integer), public.end_preview()
  from public, anon;
grant execute on function public.is_real_admin(), public.start_preview(public.user_role, integer), public.end_preview()
  to authenticated;

commit;

-- Check: expect 2 rows (preview_role, preview_team_id).
select column_name from information_schema.columns
where table_schema = 'public' and table_name = 'profiles' and column_name like 'preview%' order by 1;
