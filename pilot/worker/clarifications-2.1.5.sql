-- Run once after 2.1.4 in tv_tracker_live. The existing restricted database
-- login grants order access. No enrollment, table grants or team role changes.
begin;
set local lock_timeout = '5s';
do $check$
begin
  if not exists (select from pg_trigger where tgrelid='tv_live.workspace'::regclass
    and tgname='merge_order_rows' and tgenabled in ('O','A'))
  then raise exception 'Install the 2.1.4 order merge trigger first'; end if;
  if to_regprocedure('public.tv_shared_clarifications(text,jsonb,bigint)') is not null then
    revoke execute on function public.tv_shared_clarifications(text,jsonb,bigint) from tv_live_worker;
  end if;
end
$check$;

create or replace function public.tv_shared_clarifications(
  snapshot jsonb, known_revision bigint
) returns jsonb language plpgsql security definer set search_path=pg_catalog,pg_temp as $body$
declare
  team tv_live.workspace;
  result jsonb;
begin
  if snapshot is null then
    select * into strict team from tv_live.workspace for share;
  else
    select * into strict team from tv_live.workspace for update;
  end if;

  if snapshot is not null then
    -- Only successful manual checks may feed the existing per-order merge.
    if snapshot->'automatic' is distinct from 'false'::jsonb
      or jsonb_typeof(snapshot->'rows') is distinct from 'array'
      or snapshot-array['last','rows','duration','automatic'] <> '{}'::jsonb
      or octet_length(snapshot::text)>20000000
    then raise exception 'Invalid order snapshot'; end if;
    if exists (select from jsonb_array_elements(snapshot->'rows') r where
      exists (select from unnest(array['product','reason','issue','runGroup','receiptStatus','completionStatus']) k
              where jsonb_typeof(r->k) not in ('null','string'))
      or exists (select from unnest(array['firstComment','replyComment']) k
              where jsonb_typeof(r->k->'user') not in ('null','string')
                 or jsonb_typeof(r->k->'timestamp') not in ('null','string','number'))
      or exists (select from unnest(array['active','waiting','missed','completedWithin','cancelled']) k
              where jsonb_typeof(r->k) not in ('null','boolean'))
      or jsonb_typeof(r->'remainingMs') not in ('null','number'))
    then raise exception 'Invalid order snapshot'; end if;
    if snapshot is distinct from team.queue then
      update tv_live.workspace set queue=snapshot,revision=revision+1,synced=clock_timestamp()
        returning * into team;
    end if;
  end if;
  result:=jsonb_build_object('revision',team.revision);
  if snapshot is not null or known_revision is distinct from team.revision then
    result:=result || jsonb_build_object('queue',team.queue);
  end if;
  return result;
end
$body$;
revoke all on function public.tv_shared_clarifications(jsonb,bigint) from public;
grant execute on function public.tv_shared_clarifications(jsonb,bigint) to tv_live_worker;
commit;
