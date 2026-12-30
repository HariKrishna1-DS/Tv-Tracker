import {sampleApi} from '../cloud.mjs';
import {randomBytes} from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import {localDatabase,localID} from '../local.mjs';
import {fetchRows,runCheck} from '../client.mjs';
import {sampleRows,example,bounds,previousDay} from '../sample.mjs';

test('pilot memberships, coordination, interrupted checks, and usage',async t=>{
  const {db,client}=await localDatabase();
  t.after(()=>db.close());
  const owner=client(1),admin=client(2),employee=client(3);
  const clients=Array.from({length:25},(_,i)=>client(i+1));
  const get=async q=>(await db.query(q)).rows[0];
  const read=day=>sampleRows(example(day));
  await t.test('only the unprivileged entry point is exposed to the client role',async()=>{
    const grants=await get(`select has_schema_privilege('anon','tv_pilot','USAGE') as private_access,
      has_table_privilege('anon','tv_pilot.devices','SELECT') as can_read,
      has_function_privilege('authenticated','public.tv_sample(text,text,jsonb)','EXECUTE') as other_role,
      (select prosecdef from pg_proc where oid='public.tv_sample(text,text,jsonb)'::regprocedure) as privileged`);
    assert.deepEqual(grants,{private_access:false,can_read:false,other_role:false,privileged:false});
    await assert.rejects(db.transaction(async tx=>{
      await tx.exec("set local role anon;select * from tv_pilot.devices");
    }),/permission denied/);
    await assert.rejects(client(99)('status'),/Authentication required/);
  });
  await t.test('independent per-profile approval, one-use activation and revocation',async()=>{
    await Promise.all(clients.map(c=>c('register')));
    await assert.rejects(employee('status'),/Approval required/);
    await assert.rejects(employee('approve',{id:localID(3)}),/Approval required/);
    const expired=await owner('issue');
    await db.exec("update tv_pilot.codes set expires=now()-interval '1 minute'");
    await assert.rejects(employee('activate',{code:expired}),/expired/);
    await owner('approve',{id:localID(2)});
    await owner('promote',{id:localID(2)});
    const code=await admin('issue');
    await employee('activate',{code});
    await assert.rejects(client(4)('activate',{code}),/invalid/);
    await assert.rejects(employee('configure',{}),/Administrator/);
    await assert.rejects(admin('promote',{id:localID(3)}),/denied/);
    await assert.rejects(admin('revoke',{id:localID(1)}),/denied/);
    await admin('revoke',{id:localID(3)});
    await assert.rejects(employee('rows'),/Approval required/);
    await admin('reject',{id:localID(4)});
    for(let i=3;i<=25;i++)await admin('approve',{id:localID(i)});
    assert.equal((await admin('list')).length,25);
    await assert.rejects(db.transaction(async tx=>{
      await tx.exec('set local role authenticated;select * from tv_pilot.devices');
    }),/permission denied/);
  });
  await t.test('Supabase client passes a profile credential in the POST body and the RPC gates access',async()=>{
    const key='sb_publishable_mock';
    const mock=async(url,options)=>{
      assert.equal(String(url),'https://fictional.supabase.co/rest/v1/rpc/tv_sample');
      assert.equal(options.method,'POST');
      const {credential,action,payload}=JSON.parse(options.body);
      try{
        const result=await db.transaction(async tx=>{
          await tx.exec('set local role anon');
          return tx.query('select public.tv_sample($1,$2,$3::jsonb) as response',[credential,action,JSON.stringify(payload)]);
        });
        return Response.json(result.rows[0].response);
      }catch(e){
        return Response.json({message:e.message},{status:400});
      }
    };
    const profile=randomBytes(32).toString('hex');
    const user=sampleApi('fictional',key,profile,mock);
    const {id,state}=await user('register');
    assert.equal(state,'pending');
    await assert.rejects(user('status'),/Approval required/);
    await owner('approve',{id});
    const reopened=sampleApi('fictional',key,profile,mock);
    assert.equal((await reopened('status')).role,'employee');
    await owner('revoke',{id});
    await assert.rejects(reopened('status'),/Approval required/);
  });
  let first,last;
  await t.test('25 manual and scheduled clients see one assignment and one shared result',async()=>{
    const claims=await Promise.all(clients.map((call,i)=>call(i%2?'manual':'automatic')));
    assert.equal(claims.filter(Boolean).length,1);
    first=claims[0];
    assert(first);
    const checks=await Promise.all(clients.map(call=>call('status')));
    assert(checks.every(r=>r.running && r.started===checks[0].started));
    await assert.rejects(employee('heartbeat',{run:first.run,percent:75}),/expired/);
    await assert.rejects(owner('publish',{run:first.run,complete:false,rows:[]}),/Incomplete/);
    assert.equal((await admin('status')).version,0);
    const duplicate=read(previousDay(first.at));
    duplicate[3]=duplicate[0];
    await assert.rejects(owner('publish',{run:first.run,complete:true,expected:4,rows:duplicate}),/Incomplete/);
    await runCheck(owner,first,day=>read(day).map(row=>({...row,receiptStatus:'invalid',missed:false})));
    await assert.rejects(owner('publish',{run:first.run}),/expired/);
    assert.equal(await employee('manual',{version:0}),null);
    last=await owner('status');
    assert.equal(last.version,1);
    const reports=await Promise.all(clients.map(c=>fetchRows(c,1,0,{from:0,to:Date.now()})));
    assert.equal(reports[0].length,4);
    assert.equal(reports[0].filter(r=>r.receiptStatus==='SLA Positive' && r.missed).length,1);
    for(const report of reports)assert.deepEqual(report,reports[0]);
    console.log('Bytes per status / initial four cycles',JSON.stringify(last).length,JSON.stringify(reports[0]).length);
    assert.equal(await owner('automatic'),null);
  });
  await t.test('recovery preserves history and rejects late or failed publication',async()=>{
    const lost=await employee('manual');
    await db.exec("update tv_pilot.check_runs set expires=now()-interval '1 minute' where state='running'");
    assert((await owner('status')).warning);
    const takeover=await admin('automatic');
    await runCheck(admin,takeover,async(day,mode,prior)=>{
      assert.equal(prior.length,4);return sampleRows(example(day),prior);
    });
    await assert.rejects(employee('publish',{run:lost.run}),/expired/);
    assert.equal((await get('select count(*)::int n from tv_pilot.clarification_cycles')).n,4);
    assert.equal((await fetchRows(owner,2,1,{from:0,to:Date.now()})).length,0);
    const valid=await admin('status');
    await assert.rejects(runCheck(employee,await employee('manual'),async()=>[]),/Incomplete/);
    const failed=await owner('status');
    assert.equal(failed.last,valid.last);assert.equal(failed.version,valid.version);assert(failed.warning);
  });
  await t.test('custom intervals, daily times, pause, overdue and manual checks',async()=>{
    const config={mode:'daily',minutes:12,times:['08:30','17:45'],headless:true};
    await admin('configure',{config});
    const ist=new Date((await employee('status')).due+19800000).toISOString().slice(11,16);
    assert(['08:30','17:45'].includes(ist));
    await admin('configure',{config:{...config,mode:'interval'}});
    const state=await employee('status');
    assert(Math.abs(state.due-state.serverTime-720000)<2000);
    await db.exec("update tv_pilot.schedule set due=now()-interval '1 minute',warning=null");
    assert.match((await admin('status')).warning,/overdue/);
    await runCheck(admin,await admin('automatic'),read);
    assert.equal((await admin('status')).warning,null);
    await admin('configure',{config:{...config,mode:'off'}});
    assert.equal(await owner('automatic'),null);
    await runCheck(employee,await employee('manual'),read);
  });
  await t.test('one synthetic year, on-demand history and retention',async()=>{
    const {body}=await get('select body from tv_pilot.clarification_cycles limit 1');
    await db.query(`insert into tv_pilot.orders(number) select 'PILOT-Y-'||i from generate_series(1,13202) i`);
    await db.query(`insert into tv_pilot.clarification_cycles
      select 'PILOT-Y-'||i,'history','1',1,$1::jsonb || jsonb_build_object('number','PILOT-Y-'||i,
        'out',floor(extract(epoch from d)*1000),'active',i=13202,'completed',case when i<>13202 then floor(extract(epoch from d)*1000) end,
        'firstComment',jsonb_build_object('user','Tester','text',repeat('Fictional request for sample item '||i||'. ',12))),
        case when i<>13202 then d end
      from (select i,now()-case when i>13200 then 370 else i%364 end *interval '1 day' d from generate_series(1,13202) i) x`,[JSON.stringify(body)]);
    const size=await get("select sum(pg_total_relation_size(oid))::int bytes from pg_class where relnamespace='tv_pilot'::regnamespace and relkind='r'");
    const {version}=await owner('status');
    const page=await owner('rows',{version,since:0,from:0,to:Date.now()});
    assert.equal(page.length,250);
    const open=await owner('rows',{version,since:0,from:0,to:1});
    assert.deepEqual(open.map(r=>r.number),['PILOT-Y-13202']);
    const old=await owner('rows',{version,since:0,from:0,to:Date.now()-366*86400000});
    assert.equal(old.length,1);
    const period=await fetchRows(owner,version,0,bounds(previousDay(first.at),previousDay(first.at)));
    assert(period.length<60);
    console.log('Fixture storage bytes',size.bytes,'one day bytes including open',JSON.stringify(period).length);
    assert(size.bytes<500000000);
  });
});
