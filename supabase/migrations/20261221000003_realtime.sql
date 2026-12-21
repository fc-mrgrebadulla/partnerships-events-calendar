-- Partnerships Events Calendar: live updates (NFR-19).
-- Adds the tables the app watches to Supabase Realtime. Row Level Security still
-- applies, so each person only hears about rows they are allowed to see.
do $$
declare t text;
begin
  foreach t in array array['events','requests','decisions','event_ops','profiles','teams'] loop
    if not exists (select 1 from pg_publication_tables
                   where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;

-- Check: expect 6 rows.
select tablename from pg_publication_tables
where pubname = 'supabase_realtime' and schemaname = 'public' order by tablename;
