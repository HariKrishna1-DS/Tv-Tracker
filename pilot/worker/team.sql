-- Install once as the database owner. The restricted Hyperdrive login is tv_live_worker.
begin;
create schema tv_live;
revoke all on schema tv_live from public;
create table tv_live.people (
  id text primary key check(id ~ '^[0-9a-f]{64}$'),
  label text not null check(length(trim(label)) between 1 and 80),
  role text not null default 'employee' check(role in ('owner','admin','employee')),
  state text not null default 'pending' check(state in ('pending','approved','invited','revoked')),
  requested boolean not null default false,
  check(role='employee' or state='approved')
);
create unique index single_owner on tv_live.people(role) where role='owner';
create unique index employee_name on tv_live.people(lower(label));

create table tv_live.workspace(
  singleton boolean primary key default true check(singleton),
  publisher text references tv_live.people(id) on delete set null,
  revision bigint not null default 0,
  queue jsonb, searchfix jsonb,
  synced timestamptz
);
insert into tv_live.workspace default values;
create table tv_live.reviews (
  assessment jsonb primary key,
  decision text not null, note text not null, reviewed bigint not null,
  reviewer text references tv_live.people(id) on delete set null, edits int not null
);

-- The public profile ID alone is insufficient. Prove possession of the OS-protected secret.
create function public.tv_live_api(secret text, op text, args jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog,pg_temp as $body$
declare
  uid text:=encode(sha256(convert_to(secret,'UTF8')),'hex');
  actor tv_live.people;
  target tv_live.people;
  team tv_live.workspace;
  tid text:=args->>'id';
  person jsonb;
  result jsonb;
  assessment_key jsonb;
  next_queue jsonb;
  next_sf jsonb;
  now_ms bigint:=(extract(epoch from clock_timestamp())*1000)::bigint;
begin
  if secret is null or secret !~ '^[a-f0-9]{64}$' then raise exception 'Invalid credential'; end if;
  if op='sync' then
    perform 1 from tv_live.workspace for share;
  else
    perform 1 from tv_live.workspace for update;
  end if;
  select * into actor from tv_live.people where id=uid;
  if not found then
    if op='sync' then return jsonb_build_object('profile',jsonb_build_object('state','unknown','id',uid)); end if;
    raise exception 'Approval required';
  end if;
  if op='confirm' and actor.state<>'approved' then
    if args->>'word' is distinct from 'ADMIN' or args->'checked' is distinct from 'true'::jsonb then
      raise exception 'Confirm approval first';
    end if;
    update tv_live.people set requested=state<>'invited',
      state=case when state='invited' then 'approved' else state end where id=uid;
  elsif op<>'sync' then
    if actor.state<>'approved' then raise exception 'Approval required'; end if;
    select * into team from tv_live.workspace;
    if op in ('publish','review') then
      if (args->>'revision')::bigint is distinct from team.revision then raise exception 'Refresh required'; end if;
      if op='publish' then
        if uid is distinct from team.publisher then raise exception 'Source PC required'; end if;
        next_queue:=coalesce(args->'queue',team.queue);
        next_sf:=coalesce(args->'searchfix',team.searchfix);
        if (next_queue->>'last')::bigint < (team.queue->>'last')::bigint or
           (next_sf->>'last')::bigint < (team.searchfix->>'last')::bigint then
          raise exception 'Older results rejected';
        end if;
        if args ? 'searchfix' then
          delete from tv_live.reviews r where not exists (
            select from jsonb_array_elements(next_sf->'rows') x
            where r.assessment=jsonb_build_array(x->'runId',x->'index',x->'id',x->'number'));
        end if;
        update tv_live.workspace set revision=revision+1,queue=next_queue,searchfix=next_sf,synced=now();
      else
        select jsonb_build_array(x->'runId',x->'index',x->'id',x->'number') into assessment_key
          from jsonb_array_elements(team.searchfix->'rows') x
          where x->'runId'=args->'id' and x->'index'=args->'index' and x->'id'=args->'orderId'
            and x->'ready'='true'::jsonb;
        if assessment_key is null or coalesce(args->>'status','') not in ('ACCEPTED','DISPUTED')
          or length(args->>'reason')>2000 then raise exception 'Invalid review'; end if;
        insert into tv_live.reviews values (assessment_key,args->>'status',args->>'reason',now_ms,uid,1)
        on conflict(assessment) do update set decision=excluded.decision,note=excluded.note,
          reviewed=excluded.reviewed,reviewer=uid,edits=tv_live.reviews.edits+1;
        update tv_live.workspace set revision=revision+1;
      end if;
    else
      if actor.role='employee' then raise exception 'Administrator required'; end if;
      if op='add' then
        insert into tv_live.people(id,label,state) values(tid,args->>'label',
          case when args->'approved'='true'::jsonb then 'approved' else 'pending' end);
      else
        select * into target from tv_live.people where id=tid;
        if not found then raise exception 'Unknown profile'; end if;
        if op='source' and actor.role='owner' and target.state='approved' then
          update tv_live.workspace set publisher=tid,revision=revision+1;
        elsif op='rename' and (tid=uid or actor.role='owner' or target.role='employee') then
          update tv_live.people set label=args->>'label' where id=tid;
        elsif tid=uid or target.role='owner' or (target.role='admin' and actor.role<>'owner') then
          raise exception 'Role change denied';
        elsif op='remove' and target.state='revoked' then
          delete from tv_live.people where id=tid;
        elsif op='revoke' then
          update tv_live.workspace set publisher=null where publisher=tid;
          update tv_live.people set state='revoked',requested=false,role='employee' where id=tid;
        elsif op in ('invite','approve') and target.state<>'approved' then
          update tv_live.people set state=case when op='invite' then 'invited' else 'approved' end,
            requested=false where id=tid;
        elsif op in ('promote','demote') and actor.role='owner' and target.state='approved' then
          update tv_live.people set role=case when op='promote' then 'admin' else 'employee' end where id=tid;
        else raise exception 'Role change denied';
        end if;
      end if;
    end if;
  end if;
  select * into actor from tv_live.people where id=uid;
  person:=to_jsonb(actor);
  if actor.state is distinct from 'approved' then return jsonb_build_object('profile',person); end if;
  if actor.role in ('owner','admin') then
    person:=person||jsonb_build_object('members',(select jsonb_agg(p order by role='owner' desc,label) from tv_live.people p));
  end if;
  select * into team from tv_live.workspace;
  result:=jsonb_build_object('profile',person,'publisher',team.publisher,'revision',team.revision,'synced',team.synced,
    'sourceName',(select label from tv_live.people where id=team.publisher));
  if (args->>'revision')::bigint is distinct from team.revision then
    result:=result||jsonb_build_object('queue',team.queue,'searchfix',team.searchfix,
      'reviews',(select coalesce(jsonb_agg(jsonb_build_object('key',assessment,'status',decision,
        'reviewed',reviewed,'count',edits)),'[]'::jsonb) from tv_live.reviews));
  end if;
  return result;
end
$body$;
revoke all on function public.tv_live_api(text,text,jsonb) from public;
grant usage on schema public to tv_live_worker;
grant execute on function public.tv_live_api(text,text,jsonb) to tv_live_worker;
do $verify$
begin
  if exists(select from pg_roles where rolname='tv_live_worker' and
      (rolsuper or rolcreaterole or rolcreatedb or rolbypassrls or rolreplication or not rolcanlogin))
    or has_schema_privilege('tv_live_worker','tv_live','usage')
    or has_table_privilege('tv_live_worker','tv_live.workspace','select,insert,update,delete')
  then raise exception 'Restricted Hyperdrive login required'; end if;
end
$verify$;
commit;
