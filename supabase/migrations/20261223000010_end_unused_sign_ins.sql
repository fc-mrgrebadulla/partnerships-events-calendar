-- Partnerships Events Calendar: end sign-ins not used for 30 days (CR-06, FR-63; Test Build Version 1.11.0).
-- Run after 20261222000009_names.sql.
--
-- The web app renews a device's sign-in each time it is used, and Supabase notes the time on the session.
-- Once a day this job deletes sessions that have not been renewed for 30 days. The device then shows the
-- sign-in page the next time it opens the web app. Nothing else about the user changes.

begin;

create extension if not exists pg_cron with schema pg_catalog;

create or replace function public.end_unused_sign_ins() returns integer
language plpgsql security definer set search_path = '' as $$
declare v_ended integer;
begin
  -- refreshed_at is stored in UTC without a time zone; it is empty until the first renewal.
  delete from auth.sessions
   where coalesce(refreshed_at at time zone 'UTC', created_at) < now() - interval '30 days';
  get diagnostics v_ended = row_count;
  return v_ended;
end $$;
-- Only the daily job runs it; no one can call it from the web app.
revoke all on function public.end_unused_sign_ins() from public, anon, authenticated;

-- Every day at 3:17 AM Philippine time (19:17 UTC). Running this again replaces the job.
select cron.schedule('end-unused-sign-ins', '17 19 * * *', 'select public.end_unused_sign_ins()');

commit;

-- Check: runs the job once and shows it in the schedule. Expect one row with active = true.
select public.end_unused_sign_ins() as sign_ins_ended_now, jobname, schedule, active
  from cron.job where jobname = 'end-unused-sign-ins';
