-- Partnerships Events Calendar: weekly backups and the keep-awake check (NFR-04, NFR-16, D-21; Test Build Version 1.12.0).
-- Run after 20261223000010_end_unused_sign_ins.sql.
--
-- Once a week, a Google Apps Script (apps-script-backup) calls backup_export with its own backup token, saves the
-- result to a private Google Drive folder, then calls backup_report. The export is one SQL file with every row of every
-- table. Together with the files in supabase/migrations it rebuilds the database (see apps-script-backup/README.md).
--
-- After running this file, create the token once with:   select public.new_backup_token();
-- The token can read the whole database, so treat it like a password. Only its fingerprint is kept, in Vault.

alter type public.audit_entity add value if not exists 'backup';

begin;

-- =============================================================== 1. backup token (NFR-07)
create or replace function public.new_backup_token() returns text
language plpgsql security definer set search_path = '' as $$
declare
  v_token text := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
  v_hash  text := encode(sha256(convert_to(v_token, 'UTF8')), 'hex');
  v_id    uuid;
begin
  select id into v_id from vault.secrets where name = 'backup_token_hash';
  if v_id is null then
    perform vault.create_secret(v_hash, 'backup_token_hash', 'Fingerprint of the Apps Script backup token (NFR-16)');
  else
    perform vault.update_secret(v_id, v_hash);
  end if;
  return v_token;
end $$;
revoke all on function public.new_backup_token() from public, anon, authenticated;

create or replace function public.backup_check(p_token text) returns void
language plpgsql stable security definer set search_path = '' as $$
begin
  if p_token is null or length(p_token) < 32 or not exists (
       select 1 from vault.decrypted_secrets
        where name = 'backup_token_hash'
          and decrypted_secret = encode(sha256(convert_to(p_token, 'UTF8')), 'hex')) then
    raise exception 'Not allowed.' using errcode = '42501';
  end if;
end $$;
revoke all on function public.backup_check(text) from public, anon, authenticated;

-- =============================================================== 2. the backup file
-- Stable: every table is read as it was at the same moment. New tables and columns are included on their own.
create or replace function public.backup_export(p_token text) returns jsonb
language plpgsql stable security definer set search_path = '' set statement_timeout = '60s' as $$
declare
  r        record;
  v_cols   text;
  v_rows   text;
  v_n      bigint;
  v_data   text := '';
  v_after  text := '';
  v_check  text := '';
  v_tables text;
  v_counts jsonb := '{}';
  v_blank  jsonb;
  v_made   text := to_char(now() at time zone 'Asia/Manila', 'YYYY-MM-DD HH24:MI');
begin
  perform public.backup_check(p_token);

  -- Passwords and one-time codes of sign-in accounts are left out: people sign in again with Google or an email link.
  v_blank := '{"encrypted_password":"","confirmation_token":"","recovery_token":"","email_change_token_new":"",
               "email_change_token_current":"","email_change":"","phone_change":"","phone_change_token":"","reauthentication_token":""}';

  for r in
    select n.nspname as s, c.relname as t, c.oid as id
      from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
     where c.relkind = 'r' and (n.nspname = 'public' or (n.nspname = 'auth' and c.relname in ('users', 'identities')))
     order by n.nspname, c.relname = 'identities', c.relname
  loop
    select string_agg(quote_ident(a.attname), ', ' order by a.attnum) into v_cols
      from pg_catalog.pg_attribute a
     where a.attrelid = r.id and a.attnum > 0 and not a.attisdropped and a.attgenerated = '';

    if r.s = 'auth' and r.t = 'users' then
      execute 'select count(*), string_agg((to_jsonb(x) || $1)::text, E'',\n'' order by x.created_at) from auth.users x' into v_n, v_rows using v_blank;
    else
      execute format('select count(*), string_agg(to_jsonb(x)::text, E'',\n'') from %I.%I x', r.s, r.t) into v_n, v_rows;
    end if;
    v_counts := v_counts || jsonb_build_object(case when r.s = 'auth' then 'auth.' else '' end || r.t, v_n);

    if v_n > 0 then
      v_data := v_data || format(E'-- %s.%s: %s row(s)\ninsert into %I.%I (%s)%s\nselect %s from jsonb_populate_recordset(null::%I.%I, %L::jsonb)%s;\n\n',
        r.s, r.t, v_n, r.s, r.t, v_cols, case when r.s = 'public' then ' overriding system value' else '' end,
        v_cols, r.s, r.t, E'[\n' || v_rows || E'\n]', case when r.s = 'auth' then ' on conflict do nothing' else '' end);
    end if;
    if r.s = 'public' then v_tables := concat_ws(', ', v_tables, format('public.%I', r.t)); end if;
    v_check := v_check || case when v_check = '' then '' else E'\nunion all ' end
      || format('select %L as table_name, %s as in_backup, (select count(*) from %I.%I) as now_in_project', r.s || '.' || r.t, v_n, r.s, r.t);
  end loop;

  -- Numbered IDs continue after the highest one restored.
  for r in
    select c.relname as t, a.attname as col
      from pg_catalog.pg_attribute a join pg_catalog.pg_class c on c.oid = a.attrelid
     where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' and a.attidentity <> '' and not a.attisdropped
     order by 1
  loop
    v_after := v_after || format(E'select setval(pg_get_serial_sequence(%L, %L), (select coalesce(max(%I), 0) + 1 from public.%I), false);\n',
      'public.' || quote_ident(r.t), r.col, r.col, r.t);
  end loop;

  return jsonb_build_object('made_at', v_made, 'counts', v_counts, 'file',
    '-- Partnerships Events Calendar: database backup made ' || v_made || E', Philippine time.\n'
    || E'-- It holds names, work emails and event records. Keep it only where admins can read it (NFR-16).\n--\n'
    || E'-- To restore into a new Supabase project: run every file in supabase/migrations first, then run this whole file.\n'
    || E'-- It stops without changing anything if the project already has people in it. See apps-script-backup/README.md.\n\n'
    || E'begin;\n'
    || E'-- set local backup.replace = ''yes'';  -- DANGER: remove the first two dashes only to replace ALL data in a project that is in use\n'
    || E'do $guard$ begin\n  if coalesce(current_setting(''backup.replace'', true), '''') <> ''yes'' and exists (select 1 from public.profiles) then\n'
    || E'    raise exception ''This project already has people in it, so nothing was restored. Restore into a new project.'';\n  end if;\nend $guard$;\n'
    || E'set local session_replication_role = replica;  -- no triggers while the rows go in\n'
    || 'truncate table ' || v_tables || E';\n\n' || v_data
    || E'-- Anyone who signed in after this backup was made starts again as a viewer.\n'
    || E'insert into public.profiles (user_id, email, role)\nselect u.id, lower(u.email), ''viewer'' from auth.users u\n'
    || E' where u.email like ''%@firstcircle.com'' and not exists (select 1 from public.profiles p where p.user_id = u.id or p.email = lower(u.email));\n\n'
    || v_after || E'commit;\n\n-- Check: the two numbers should match on every row. After replacing a project in use, users and profiles can be higher.\n' || v_check || E'\norder by 1;\n');
end $$;
revoke all on function public.backup_export(text) from public, authenticated;
grant execute on function public.backup_export(text) to anon;

-- =============================================================== 3. each backup is in the change history
create or replace function public.backup_report(p_token text, p_ok boolean, p_details jsonb) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public.backup_check(p_token);
  insert into public.audit_log (actor_id, action, entity_type, entity_id, event_id, outcome, details)
  values (null, case when p_ok then 'backup.save' else 'backup.fail' end, 'backup',
          left(coalesce(p_details ->> 'file', 'backup'), 100), null,
          (case when p_ok then 'success' else 'failed' end)::public.audit_outcome,
          jsonb_strip_nulls(jsonb_build_object('file', left(p_details ->> 'file', 100), 'bytes', p_details -> 'bytes',
            'events', p_details -> 'events', 'requests', p_details -> 'requests', 'error', left(p_details ->> 'error', 300))));
end $$;
revoke all on function public.backup_report(text, boolean, jsonb) from public, authenticated;
grant execute on function public.backup_report(text, boolean, jsonb) to anon;

-- =============================================================== 4. keep-awake check (NFR-04)
-- GitHub calls this twice a week. Reading the tables counts as activity, so Supabase does not pause the project.
-- It gives away nothing but whether the weekly backup is on time.
create or replace function public.keep_awake() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('awake', (select count(*) >= 0 from public.teams), 'backup',
    case when b.last is null then 'none' when b.last < now() - interval '9 days' then 'late' else 'ok' end)
    from (select max(created_at) as last from public.audit_log where entity_type::text = 'backup' and action = 'backup.save') b;
$$;
revoke all on function public.keep_awake() from public, authenticated;
grant execute on function public.keep_awake() to anon;

commit;

-- Check: expect {"awake": true, "backup": "none"} until the first backup is saved.
select public.keep_awake();
