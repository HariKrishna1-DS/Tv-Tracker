import {scan,scanSearchFix,bounds,previousDay} from './sample.mjs';

export async function fetchRows(call,version,since,range) {
  const rows=[];
  while (true) {
    const page=await call('rows',{version,since,...range,offset:rows.length});
    rows.push(...page);
    if(page.length<250) return rows;
  }
}

async function publishCheck(call,job,expected,collect) {
  const {run}=job;
  const heartbeat=percent=>call('heartbeat',{run,percent});
  const timer=setInterval(()=>heartbeat(5).catch(()=>{}),12000);
  try {
    const rows=await collect(heartbeat);
    if(rows.length!==expected)throw Error('Incomplete sample result');
    await heartbeat(95);
    return await call('publish',{run,rows,expected,complete:true});
  } catch (e) {
    await call('fail',{run}).catch(()=>{});
    throw e;
  } finally {clearInterval(timer);}
}

export function runCheck(call,job,read=scan) {
  return publishCheck(call,job,4,async heartbeat=>{
    const day=previousDay(job.at);
    const first=new Date(Date.parse(day)-6*86400000).toISOString().slice(0,10);
    const history=await fetchRows(call,job.version,0,bounds(first,day));
    const previous=history.filter(r=>r.number==='PILOT-'+day);
    const rows=await read(day,job.config.headless,previous,heartbeat);
    if(rows.some(r=>r.issue || !r.firstComment || !r.received || r.number!=='PILOT-'+day))
      throw Error('Incomplete sample result');
    return rows;
  });
}

function runSearchFix(call,job){
  return publishCheck(call,job,3,heartbeat=>scanSearchFix(job.config.headless,heartbeat));
}

// One controller per test client. The renderer has no direct database or network access.
export function controller(call,changed,searchfix=false,pollMs=45000) {
  let snapshot={},timer,closed=false,working=false,serial=Promise.resolve();
  let range=searchfix?{}:undefined,cache=new Map(),version=-1,dirty=true;
  function emit(value) {snapshot=value; if(!closed) changed(value);}
  function schedule(delay) {
    clearTimeout(timer);
    if(!closed) timer=setTimeout(()=>refresh(),delay);
  }
  function run(job) {
    if(!job || working || closed) return;
    working=true;
    const check=searchfix?runSearchFix:runCheck;
    check(call,job).catch(()=>{}).finally(()=>{working=false;refresh();});
  }
  async function sync(manual) {
    if(closed) return;
    try {
      const profile=snapshot.profile?.state==='approved'?snapshot.profile:await call('identity');
      if(profile.state!=='approved'){
        cache.clear();version=-1;dirty=true;
        emit({profile});schedule(10000);return;
      }
      let state=await call('status');
      const due=state.retry || (state.due && state.due<=state.serverTime);
      if(!state.running && !working && (manual||due)){
        const job=await call(manual?'manual':'automatic',{version:manual?snapshot.version:state.version});
        run(job);
        state=await call('status');
      }
      if(range && (dirty || version!==state.version)){
        const requested=range;
        const rows=await fetchRows(call,state.version,dirty?0:version,requested);
        if(requested!==range) return;
        if(dirty) cache.clear();
        for(const row of rows) cache.set(JSON.stringify([row.number,row.workflowId,row.cycleId]),row);
        version=state.version;
        dirty=false;
      }
      const cutoff=new Date(state.serverTime);
      const month=cutoff.getUTCMonth();
      cutoff.setUTCFullYear(cutoff.getUTCFullYear()-1);
      if(month!==cutoff.getUTCMonth())cutoff.setUTCDate(0);
      for(const [key,row] of cache)if(row.completed && row.completed<cutoff.getTime()) cache.delete(key);
      const clockOffset=Date.now()-state.serverTime;
      emit({profile:{...profile,role:state.role},...state,available:true,started:state.running?state.started+clockOffset:null,
        rows:Array.from(cache.values()),error:state.warning||''});
      schedule(state.running?1500:Math.min(pollMs,Math.max(1000,(state.due??Infinity)-state.serverTime)));
    } catch(error) {
      if(/Refresh version/.test(error.message)){schedule(100);return;}
      if(/Approval required|Register this profile/.test(error.message)){
        cache.clear();dirty=true;version=-1;emit({});schedule(1000);return;
      }
      emit({...snapshot,available:false,offline:true,running:false,error:'Connection interrupted. Showing the last available results. Retrying…'});
      schedule(5000);
    }
  }
  function refresh(manual=false){serial=serial.then(()=>sync(manual));return serial;}
  let wake;
  const stop=call.listen?.(()=>{
    if(!closed && !wake)wake=setTimeout(()=>{refresh().finally(()=>{wake=null;});},200);
  });
  return {
    close(){closed=true;stop?.();clearTimeout(wake);clearTimeout(timer);},
    async command(action,payload={}) {
      if(action==='range'){
        range=bounds(payload.from,payload.to);
        dirty=true;
      } else if(action==='check') {
        // Requests made while a run is visible must never become a delayed second run.
        if(!working && !snapshot.running && snapshot.available) await refresh(true);
        return;
      } else if(action==='list' || action==='issue') return call(action);
      else if(action==='review' && searchfix){
        try {await call(action,payload);} finally {await refresh();}
        return;
      } else if(['activate','configure','approve','reject','promote','demote','revoke'].includes(action)){
        await call(action,payload);
      } else if(action!=='refresh') throw Error('Invalid action');
      await refresh();
    }
  };
}
