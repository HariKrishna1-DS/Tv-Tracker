-- Run after ../schema.sql as the setup role on a dedicated sample database.
-- Read-only checks, also exercised by the local PostgreSQL launcher.
do $verify$
begin
  if not exists (select from pg_roles where rolname='tv_worker' and rolcanlogin
      and not (rolsuper or rolcreaterole or rolcreatedb or rolbypassrls or rolreplication)) then
    raise exception 'Expected a restricted login role named tv_worker';
  end if;
  if not has_database_privilege('tv_worker',current_database(),'CONNECT')
    or not has_schema_privilege('tv_worker','public','USAGE')
    or not has_function_privilege('tv_worker','public.tv_sample(text,text,jsonb)','EXECUTE')
    or not has_function_privilege('tv_worker','tv_pilot.authorized_action(text,text,jsonb)','EXECUTE')
    or has_schema_privilege('tv_worker','tv_pilot','USAGE')
    or has_schema_privilege('tv_worker','tv_pilot','CREATE')
    or exists (select from pg_tables where schemaname='tv_pilot'
      and has_table_privilege('tv_worker',format('%I.%I',schemaname,tablename),'SELECT,INSERT,UPDATE,DELETE,TRUNCATE'))
  then
    raise exception 'Check the Worker role grants before starting the sample';
  end if;
  if (select count(*) from tv_pilot.schedule where module in ('searchfix','clarifications'))<>2 then
    raise exception 'Both TV Tracker schedules must be installed';
  end if;
end
$verify$;
