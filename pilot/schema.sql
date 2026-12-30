-- Single-team sample only. Install once on an empty PostgreSQL database.
begin;
create schema tv_pilot;
revoke all on schema tv_pilot from public;
set local search_path = tv_pilot, pg_catalog;

-- One random bearer credential per Windows profile and installation. Never return the digest.
create table registrations (
  digest bytea primary key, profile_id uuid not null unique default gen_random_uuid()
);
alter table registrations enable row level security;
create table devices (
  id uuid primary key references registrations(profile_id), label text not null, state text not null default 'pending'
    check(state in ('pending','approved','rejected','revoked')),
  role text not null default 'employee' check(role in ('owner','admin','employee')),
  registered timestamptz not null default now()
);
create unique index one_owner on devices(role) where role='owner';
create table codes (
  digest bytea primary key, issuer uuid not null references devices,
  expires timestamptz not null, redeemed_by uuid references devices
);
create table audit_events (
  happened timestamptz default now(), actor uuid not null, action text not null, target uuid
);
create table schedule (
  module text primary key check(module in ('clarifications','searchfix')),
  config jsonb not null default '{"mode":"interval","minutes":10,"headless":true,"times":[]}',
  due timestamptz default now(), last_success timestamptz, revision bigint not null default 0,
  duration bigint, automatic boolean, warning text
);
insert into schedule(module) values('clarifications'),('searchfix');
create table check_runs (
  module text not null references schedule,
  id uuid primary key default gen_random_uuid(), worker uuid references devices not null,
  started timestamptz not null, expires timestamptz not null, automatic boolean not null,
  state text not null check(state in ('running','expired','failed','complete')),
  revision bigint, progress integer not null default 0
);
create unique index single_running_check on check_runs(module) where state='running';
create table searchfix_results (
  number text primary key, first_seen timestamptz not null, revision bigint not null, body jsonb not null
);
create table searchfix_reviews (
  number text references searchfix_results, reviewer uuid references devices not null,
  revision bigint not null, decision text not null, reviewed_at timestamptz not null,
  primary key(number,revision)
);
alter table searchfix_results enable row level security;
alter table searchfix_reviews enable row level security;
create table orders (
  number text primary key check(number ~ '^PILOT-[A-Z0-9-]{1,32}$'),
  last_active bigint not null default 0
);
create table clarification_cycles (
  number text references orders, workflow text not null, cycle text not null,
  revision bigint not null, body jsonb not null, completed_at timestamptz,
  primary key(number, workflow, cycle)
);
create index changes on clarification_cycles(revision,number,workflow,cycle);
alter table devices enable row level security;
alter table audit_events enable row level security;
alter table codes enable row level security;
alter table schedule enable row level security;
alter table check_runs enable row level security;
alter table orders enable row level security;
alter table clarification_cycles enable row level security;
revoke all on all tables in schema tv_pilot from public;

create function next_due(config jsonb, t timestamptz) returns timestamptz
language sql stable set search_path = pg_catalog as $$
 select case config->>'mode'
 when 'interval' then t + make_interval(mins => (config->>'minutes')::int)
 when 'daily' then (
   select min(candidate) from (
    select ((t at time zone 'Asia/Kolkata')::date + d + v::time) at time zone 'Asia/Kolkata' as candidate
    from jsonb_array_elements_text(config->'times') as a(v) cross join generate_series(0,1) d
   ) dates where candidate > t
 ) end
$$;

-- Keep privileged logic outside the Data API schema. Authorize each call from
-- the profile credential, never a client-supplied actor, role or clock.
create function tv_pilot.authorized_action(credential text, action text, payload jsonb default '{}') returns jsonb
language plpgsql security definer set search_path = pg_catalog,tv_pilot,pg_temp as $$
declare
  lane text := coalesce(payload->>'module','clarifications');
  actor_id uuid;
  fingerprint bytea;
  me devices;
  dest devices;
  cfg schedule;
  job check_runs;
  t timestamptz := clock_timestamp();
  busy boolean;
  automatic_run boolean;
  assignment uuid;
  token text;
  new_cfg jsonb;
  result jsonb;
  batch jsonb;
  rev bigint;
begin
  if lane not in ('clarifications','searchfix') then raise exception 'Unknown module'; end if;
  if credential is null or credential !~ '^[0-9a-f]{64}$' then raise exception 'Invalid profile'; end if;
  fingerprint := sha256(convert_to(credential,'UTF8'));
  if action='register' then
    insert into registrations(digest) values(fingerprint) on conflict do nothing;
  end if;
  select profile_id into actor_id from registrations where digest=fingerprint;
  if actor_id is null then raise exception 'Authentication required'; end if;
  if action='register' then
    insert into devices(id,label) values(actor_id,'Test PC '||right(actor_id::text,8))
      on conflict do nothing;
  end if;
  select * into me from devices where id=actor_id for share;
  if not found then raise exception 'Register this profile first'; end if;
  if action in ('register','identity') then return to_jsonb(me); end if;

  if action='activate' then
    if me.state<>'pending' then raise exception 'Registration is not pending'; end if;
    update codes set redeemed_by=actor_id where digest=sha256(convert_to(payload->>'code','UTF8'))
      and redeemed_by is null and expires>t
      and exists(select from devices where id=issuer and state='approved' and role in ('owner','admin'));
    if not found then raise exception 'Code invalid, expired or used'; end if;
    update devices set state='approved',role='employee' where id=actor_id and state='pending';
    if not found then raise exception 'Request changed'; end if;
    insert into audit_events(actor,action,target) values(actor_id,'activate',actor_id);
    return 'true';
  end if;
  if me.state<>'approved' then raise exception 'Approval required'; end if;
  if action in ('list','issue','approve','reject','revoke','promote','demote','configure') and me.role='employee' then
    raise exception 'Administrator required';
  end if;
  if action='list' then
    return (select jsonb_agg(to_jsonb(d) order by registered) from devices d);
  elsif action='issue' then
    token := replace(gen_random_uuid()::text,'-','');
    insert into codes values(sha256(convert_to(token,'UTF8')),actor_id,t+interval '30 minutes',null);
    insert into audit_events(actor,action) values(actor_id,'issue');
    return to_jsonb(token);
  elsif action in ('approve','reject','revoke','promote','demote') then
    select * into dest from devices where id=(payload->>'id')::uuid for update;
    if not found or dest.id=actor_id or dest.role='owner' or
      (me.role<>'owner' and (dest.role='admin' or action in ('promote','demote'))) then
      raise exception 'Role change denied';
    end if;
    if action in ('promote','demote') then
      if dest.state<>'approved' then raise exception 'Approval required'; end if;
      update devices set role=case action when 'promote' then 'admin' else 'employee' end where id=dest.id;
    else
      update devices set state=case action when 'approve' then 'approved' when 'reject' then 'rejected' else 'revoked' end,
        role='employee' where id=dest.id;
    end if;
    if action in ('demote','reject','revoke') then
      delete from codes where issuer=dest.id and redeemed_by is null;
      update check_runs set expires=t where worker=dest.id and state='running';
    end if;
    insert into audit_events(actor,action,target) values(actor_id,action,dest.id);
    return 'true';
  end if;

  if action='rows' then
    -- Stable version check prevents mixed pages during publication.
    select * into cfg from schedule where module=lane for share;
    if (payload->>'version')::bigint is distinct from cfg.revision then raise exception 'Refresh version'; end if;
    if lane='searchfix' then
      select coalesce(jsonb_agg(body order by number),'[]') into result from searchfix_results
        where revision>coalesce((payload->>'since')::bigint,0);
      return result;
    end if;
    select coalesce(jsonb_agg(body),'[]') into result from (
      select body from clarification_cycles where revision>coalesce((payload->>'since')::bigint,0)
        and (completed_at is null or completed_at>=t-interval '1 year')
        and (body->>'active'='true' or body->>'out' is null or
          (body->>'out')::bigint between (payload->>'from')::bigint and (payload->>'to')::bigint)
      order by revision,number,workflow,cycle limit 250 offset coalesce((payload->>'offset')::int,0)
    ) page;
    return result;
  end if;

  if action='status' then
    select * into cfg from schedule where module=lane for share;
  else
    select * into cfg from schedule where module=lane for update;
  end if;
  t := clock_timestamp();
  select * into job from check_runs where module=lane and state='running';
  busy := found and job.expires>t;
  if action='status' then
    return jsonb_build_object('version',cfg.revision,'config',cfg.config,'due',extract(epoch from cfg.due)*1000,
      'last',extract(epoch from cfg.last_success)*1000,'duration',cfg.duration,'running',busy,
      'started',case when busy then extract(epoch from job.started)*1000 end,
      'automatic',case when busy then job.automatic else cfg.automatic end,
      'progress',case when busy then job.progress end,'serverTime',extract(epoch from t)*1000,
      'warning',coalesce(cfg.warning,case when not busy and job.id is not null then 'Check interrupted'
        when not busy and cfg.due<t-interval '20 seconds' then 'Scheduled check overdue' end),
      'retry',job.id is not null and not busy,'role',me.role);
  elsif action='review' and lane='searchfix' then
    if busy then raise exception 'Check in progress'; end if;
    if (payload->>'version')::bigint is distinct from cfg.revision then raise exception 'Refresh version'; end if;
    if coalesce(payload->>'decision','') not in ('ACCEPTED','DISPUTED','REVIEW_REQUIRED') then
      raise exception 'Invalid review';
    end if;
    rev:=cfg.revision+1;
    update searchfix_results set revision=rev,
      body=body || jsonb_build_object('review',jsonb_build_object('decision',payload->>'decision',
        'by',me.label,'at',t))
      where number=payload->>'number';
    if not found then raise exception 'Unknown order'; end if;
    insert into searchfix_reviews values(payload->>'number',actor_id,rev,payload->>'decision',t);
    update schedule set revision=rev where module=lane;
    return to_jsonb(rev);
  elsif action='configure' then
    if busy then raise exception 'Check in progress'; end if;
    new_cfg := payload->'config';
    if octet_length(new_cfg::text)>1024 or not coalesce(new_cfg->>'mode' in ('interval','daily','off')
      and jsonb_typeof(new_cfg->'headless')='boolean'
      and (new_cfg->>'minutes')::int between 1 and 1440
      and jsonb_typeof(new_cfg->'times')='array'
      and jsonb_array_length(new_cfg->'times') between (case when new_cfg->>'mode'='daily' then 1 else 0 end) and 24
      and not exists(select from jsonb_array_elements_text(new_cfg->'times') a(v)
        where v is null or v !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),false)
      then raise exception 'Invalid schedule'; end if;
    new_cfg:=jsonb_build_object('mode',new_cfg->>'mode','headless',new_cfg->'headless',
      'times',new_cfg->'times','minutes',(new_cfg->>'minutes')::int);
    update schedule set config=new_cfg,due=next_due(new_cfg,t) where module=lane;
    update check_runs set state='expired' where module=lane and state='running';
    insert into audit_events(actor,action) values(actor_id,'configure');
    return 'true';
  elsif action in ('manual','automatic') then
    if busy or (payload ? 'version' and (payload->>'version')::bigint is distinct from cfg.revision) then return 'null'; end if;
    automatic_run := action='automatic';
    if automatic_run and job.id is null and (cfg.due is null or cfg.due>t) then return 'null'; end if;
    update check_runs set state='expired' where module=lane and state='running';
    insert into check_runs(module,worker,started,expires,automatic,state)
      values(lane,actor_id,t,t+interval '45 seconds',automatic_run,'running') returning id into assignment;
    return jsonb_build_object('run',assignment,'version',cfg.revision,'config',cfg.config,'at',t);
  end if;
  if not busy or job.worker<>actor_id or job.id is distinct from (payload->>'run')::uuid then
    raise exception 'Assignment expired';
  end if;
  if action='heartbeat' then
    update check_runs set expires=t+interval '45 seconds',progress=greatest(progress,least(99,(payload->>'percent')::int)) where id=job.id;
    return 'true';
  elsif action='fail' then
    update check_runs set state='failed' where id=job.id;
    update schedule set warning='Last check failed',due=case when due<=t then t+interval '1 minute' else due end where module=lane;
    return 'true';
  elsif action is distinct from 'publish' then raise exception 'Unknown operation'; end if;
  rev:=cfg.revision+1;
  batch:=payload->'rows';
  if lane='searchfix' then
    -- Results are the fixed three demonstration findings. Manual reviews live separately.
    if payload->'complete' is distinct from 'true'::jsonb or payload->'expected' is distinct from '3'::jsonb
       or jsonb_typeof(batch) is distinct from 'array' or jsonb_array_length(batch)<>3
       or (select count(distinct v->>'number') from jsonb_array_elements(batch) a(v))<>3
       or exists(select from jsonb_array_elements(batch) a(v)
           where not coalesce((v->>'number',v->>'status') in
             (('SF-DEMO-101','ACCEPTED'),('SF-DEMO-102','DISPUTED'),('SF-DEMO-103','REVIEW_REQUIRED'))
             and length(v->>'finding') between 1 and 260 and length(v->>'category') between 1 and 64,false))
    then raise exception 'Incomplete sample result'; end if;
    insert into searchfix_results(number,first_seen,revision,body)
      select v->>'number',t,rev,jsonb_build_object('number',v->>'number','status',v->>'status',
        'category',v->>'category','finding',v->>'finding','firstSeen',t,'checked',t)
      from jsonb_array_elements(batch) a(v)
      on conflict(number) do update set revision=excluded.revision,
        body=excluded.body || jsonb_build_object('firstSeen',searchfix_results.first_seen,
          'review',searchfix_results.body->'review');
  else
  -- The pilot publishes only complete, bounded sets of fictional cycles.
  if payload->'complete' is distinct from 'true'::jsonb or jsonb_typeof(batch) is distinct from 'array'
    or jsonb_array_length(batch) <> 4
    or exists(select from jsonb_array_elements(batch) a(v) where not coalesce(
       (v->>'number') ~ '^PILOT-[0-9]{4}-[0-9]{2}-[0-9]{2}$'
       and v->>'workflowId'='sample-A' and v->>'product'='Sample title'
       and jsonb_typeof(v->'out')='number' and jsonb_typeof(v->'sla')='number'
       and jsonb_typeof(v->'received')='number' and jsonb_typeof(v->'completed')='number'
       and v->>'cycleId'=(v->>'out')||'/0' and jsonb_typeof(v->'arrival')='number'
       and (v->>'out')::bigint <= (v->>'received')::bigint and (v->>'received')::bigint <= (v->>'completed')::bigint
       and v->'firstComment'->>'user' ~ '^Reviewer [1-4]$'
       and v->'firstComment'->>'text' ~ '^Product \[Sample title\] \(WFID:10[12]\) Cannot Complete Order - Confirm sample item [1-4]$'
       and v->'firstComment'->>'timestamp'=to_char(to_timestamp((v->>'out')::bigint/1000) at time zone 'America/New_York','YYYY-MM-DD HH24:MI')
       and length(v::text)<10000,false))
    or jsonb_array_length(batch) is distinct from (payload->>'expected')::int then
    raise exception 'Incomplete sample result';
  end if;
  if (select count(distinct v->>'cycleId') from jsonb_array_elements(batch) a(v))<>4 or
     (select count(distinct v->>'number') from jsonb_array_elements(batch) a(v))<>1 then
    raise exception 'Incomplete sample result';
  end if;
  -- The client extracts the events. Recalculate outcomes here before sharing them.
  select jsonb_agg(v || jsonb_build_object('remainingMs',deadline-reply,
    'receiptStatus',case when reply<=deadline then 'SLA Positive' else 'SLA Negative' end,
    'completionStatus',case when finished<=deadline then 'SLA Positive' else 'SLA Negative' end,
    'missed',reply<=deadline and finished>deadline,'completedWithin',reply<=deadline and finished<=deadline))
  into batch from (select v,(v->>'received')::bigint reply,(v->>'sla')::bigint deadline,
    (v->>'completed')::bigint finished from jsonb_array_elements(batch) a(v)) events;
  insert into orders(number) select distinct v->>'number' from jsonb_array_elements(batch) a(v) on conflict do nothing;
  insert into clarification_cycles(number,workflow,cycle,revision,body,completed_at)
    select o.number,v->>'workflowId',v->>'cycleId',rev,
      v || jsonb_build_object('runGroup',case when (v->>'active')::boolean then
        case when cfg.revision>0 and o.last_active=cfg.revision then 'existing' else 'new' end end),
      to_timestamp((v->>'completed')::double precision/1000)
    from jsonb_array_elements(batch) a(v) join orders o on v->>'number'=o.number
    on conflict(number,workflow,cycle) do update set revision=excluded.revision,body=excluded.body,
      completed_at=excluded.completed_at where clarification_cycles.body is distinct from excluded.body;
  update orders set last_active=rev where number in (select v->>'number' from jsonb_array_elements(batch) a(v) where v->>'active'='true');
  end if;
  update check_runs set state='complete',revision=rev,progress=100 where id=job.id;
  update schedule set revision=rev, last_success=t, duration=floor(extract(epoch from t-job.started)*1000),
    automatic=job.automatic, warning=null,due=case when due<=t then next_due(config,t) else due end where module=lane;
  return to_jsonb(rev);
end
$$;
revoke all on all functions in schema tv_pilot from public;

-- Bind the function reference at definition time. The caller gets no USAGE
-- on the private schema and cannot query any of its tables.
create function public.tv_sample(credential text, action text, payload jsonb default '{}')
returns jsonb language sql security invoker set search_path = pg_catalog
begin atomic
  select tv_pilot.authorized_action(credential,action,payload);
end;
revoke all on function public.tv_sample(text,text,jsonb) from public;
-- Never grant client table access. Use the restricted service role on Aiven.
do $roles$
begin
  if to_regrole('tv_worker') is not null then
    grant usage on schema public to tv_worker;
    grant execute on function tv_pilot.authorized_action(text,text,jsonb), public.tv_sample(text,text,jsonb) to tv_worker;
  elsif to_regrole('anon') is not null and to_regrole('authenticated') is not null then
    revoke all on schema tv_pilot from anon,authenticated;
    revoke all on function public.tv_sample(text,text,jsonb) from anon,authenticated;
    grant execute on function tv_pilot.authorized_action(text,text,jsonb), public.tv_sample(text,text,jsonb) to anon;
  end if;
end
$roles$;
commit;
