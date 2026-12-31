-- Run as the existing tv_live owner in tv_tracker_live. Safe to reapply.
begin;
set local lock_timeout = '5s';
alter table tv_live.workspace add column if not exists order_checks jsonb not null default '{}';

-- Keep the union even when an older source PC still publishes a full snapshot.
create or replace function tv_live.merge_order_rows() returns trigger
language plpgsql set search_path=pg_catalog,pg_temp as $body$
declare
  incoming jsonb := new.queue;
  latest bigint := greatest((old.queue->>'last')::bigint,(incoming->>'last')::bigint);
begin
  if incoming is not distinct from old.queue then return new; end if;
  if jsonb_typeof(incoming->'rows') is distinct from 'array'
    or jsonb_typeof(incoming->'last') is distinct from 'number'
    or (incoming->>'last')::bigint <= 0
    or (incoming->>'last')::bigint > extract(epoch from clock_timestamp())*1000+300000
  then raise exception 'Invalid order snapshot'; end if;
  if exists (
    select from jsonb_array_elements(incoming->'rows') r
    where jsonb_typeof(r->'number') is distinct from 'string'
      or r-array['number','product','cycleId','arrival','out','received','sla','completed','reason','issue',
           'runGroup','active','cancelled','receiptStatus','completionStatus','remainingMs','waiting','missed',
           'completedWithin','firstComment','replyComment'] <> '{}'::jsonb
      or length(btrim(r->>'number',E' \t\r\n')) not between 1 and 300
      or (r->>'received' is not null and (r->>'out' is null or (r->>'received')::bigint < (r->>'out')::bigint))
      or (r->>'replyComment' is not null and r->>'received' is null)
      or exists (select from unnest(array['out','received','completed','arrival','sla']) k
                 where r->>k is not null and (jsonb_typeof(r->k)<>'number' or r->>k !~ '^[0-9]{1,15}$'))
      or exists (select from unnest(array['firstComment','replyComment']) k
                 where r->>k is not null and (jsonb_typeof(r->k)<>'object'
                   or (r->k)-array['text','timestamp','user'] <> '{}'::jsonb
                   or jsonb_typeof(r->k->'text') is distinct from 'string'))
  ) then raise exception 'Invalid order snapshot'; end if;

  with observations as (
    select value as r, false as fresh, pos from jsonb_array_elements(old.queue->'rows') with ordinality e(value,pos)
    union all
    select value, true, pos from jsonb_array_elements(incoming->'rows') with ordinality e(value,pos)
  ), keyed as (
    select *, upper(btrim(r->>'number',E' \t\r\n')) as num,
           (r->>'out')::bigint as sent, (r->>'received')::bigint as received,
           (r->>'completed')::bigint as completed from observations
  ), dated as (
    select *, case when fresh then (incoming->>'last')::bigint
                   else coalesce((old.order_checks->>num)::bigint,(old.queue->>'last')::bigint) end as checked
    from keyed
  ), ranked as (
    select *, row_number() over (partition by num order by sent desc nulls last, received desc nulls last,
             completed desc nulls last, checked desc, fresh desc, pos desc) as priority,
      first_value(r->'firstComment') over (partition by num,sent,r->>'cycleId' order by
        (nullif(r#>>'{firstComment,text}','') is not null) desc, checked desc, fresh desc, pos desc) as question,
      first_value(r->'replyComment') over (partition by num,sent,received,r->>'cycleId' order by
        (nullif(r#>>'{replyComment,text}','') is not null) desc, checked desc, fresh desc, pos desc) as reply
    from dated
  ), winners as (
    select num,checked,(r-'firstComment'-'replyComment')
      || case when question->>'text' is not null then jsonb_build_object('firstComment',question) else '{}' end
      || case when received is not null and sent is not null and received>=sent and reply->>'text' is not null
              then jsonb_build_object('replyComment',reply) else '{}' end as item
    from ranked where priority=1
  )
  select (case when latest>(incoming->>'last')::bigint then old.queue else incoming end)
          || jsonb_build_object('rows',coalesce(jsonb_agg(item order by num),'[]')),
         coalesce(jsonb_object_agg(num,checked),'{}')
    into new.queue,new.order_checks from winners;
  -- 2.1.3 compares array order as well as content when verifying a full upload.
  if jsonb_array_length(new.queue->'rows')=jsonb_array_length(incoming->'rows')
    and (new.queue->'rows') @> (incoming->'rows') and (incoming->'rows') @> (new.queue->'rows')
  then new.queue:=jsonb_set(new.queue,'{rows}',incoming->'rows'); end if;
  if new.queue is not distinct from old.queue and new.searchfix is not distinct from old.searchfix then
    new.revision:=old.revision;
    new.synced:=old.synced;
  end if;
  return new;
end
$body$;
revoke all on function tv_live.merge_order_rows() from public;
create or replace trigger merge_order_rows before update of queue on tv_live.workspace
for each row execute function tv_live.merge_order_rows();

-- This endpoint accepts manual clarifications only. Team roles, reviews and
-- SearchFix still go through the original API with its original permissions.
create or replace function public.tv_merge_clarifications(secret text, snapshot jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog,pg_temp as $body$
declare
  team tv_live.workspace;
  uid text := encode(sha256(convert_to(secret,'UTF8')),'hex');
begin
  select * into strict team from tv_live.workspace for update;
  if secret is null or secret !~ '^[a-f0-9]{64}$' or not exists
    (select from tv_live.people where id=uid and state='approved')
  then raise exception 'Approval required'; end if;
  if snapshot is not null then
    if snapshot->'automatic' is distinct from 'false'::jsonb
      or snapshot-array['last','rows','duration','automatic'] <> '{}'::jsonb
      or octet_length(snapshot::text)>20000000
    then raise exception 'Invalid order snapshot'; end if;
    if snapshot is distinct from team.queue then
      update tv_live.workspace set queue=snapshot,revision=revision+1,synced=clock_timestamp()
        returning * into team;
    end if;
  end if;
  return jsonb_build_object('queue',team.queue,'revision',team.revision);
end
$body$;
revoke all on function public.tv_merge_clarifications(text,jsonb) from public;
grant execute on function public.tv_merge_clarifications(text,jsonb) to tv_live_worker;
commit;
