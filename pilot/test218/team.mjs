import {searchRows} from './live.mjs';

export function teamURL(value){
  if(!/^https:\/\/tv-tracker-live\.[a-z0-9-]{1,63}\.workers\.dev$/.test(value))
    throw Error('Use https://tv-tracker-live.YOUR-SUBDOMAIN.workers.dev from your administrator.');
  return value;
}
export function teamClient(origin,credential,transport=fetch){
  teamURL(origin);
  if(!/^[a-f0-9]{64}$/.test(credential))throw Error('Invalid profile');
  return async(action,input={})=>{
    const res=await transport(origin+'/live/'+action,{method:'POST',redirect:'error',
      headers:{Authorization:'Bearer '+credential,'Content-Type':'application/json'},
      body:JSON.stringify(input),signal:AbortSignal.timeout(20000)});
    const data=await res.json().catch(()=>null);
    if(!res.ok||!data?.profile)throw Object.assign(Error(data?.error||'Check your live Worker URL.'),{status:res.status});
    return data;
  };
}

const fields='number product cycleId arrival out received sla completed reason issue runGroup active cancelled receiptStatus completionStatus remainingMs waiting missed completedWithin'.split(' ');
function cycle(row){
  const result={};
  for(const k of fields)if(row[k]==null||typeof row[k]!=='object')result[k]=row[k];
  if(row.firstComment){
    const {timestamp,user,text}=row.firstComment;
    result.firstComment={timestamp,user,text};
  }
  return result;
}
const defaults={mode:'off',headless:true,times:[],minutes:10};
const commands=new Set(['add','rename','approve','invite','confirm','revoke','remove','promote','demote','source']);
const key=r=>JSON.stringify([r.runId,r.index,r.id,r.number]);

// A single source publishes completed checks. Other PCs never upload their local cache.
// Each authorization check includes the shared revision to avoid re-downloading unchanged history.
export function teamSession(source,call,send,origin){
  const account=source.account();
  let active=true,sharing=false,timer,work=Promise.resolve(),state={},local={},warning='';
  function valid(){
    if(!active||source.account()!==account)throw Error('Reopen the team workspace after changing accounts.');
  }
  function render(){
    if(!active)return;
    const {profile,queue,searchfix,reviews,publisher,sourceName,synced,revision}=state;
    if(profile?.state!=='approved'){
      send({live:true,queue:{profile,error:warning},searchfix:{}});
      return;
    }
    const sourcePC=profile.id===publisher;
    const edits=new Map((reviews||[]).map(r=>[JSON.stringify(r.key),r]));
    const rows=(searchfix?.rows||[]).map(row=>{
      const edit=edits.get(key(row));
      return edit?{...row,status:edit.status,reviewed:edit.reviewed,reviewCount:edit.count}:row;
    });
    const q=sharing?local.q:null,s=sharing?local.sf:null;
    const team={origin,sourcePC,sourceName,sharing,synced,revision,publisher,warning};
    send({live:true,queue:{rows:[],...queue,profile,role:profile.role,team,
      config:q?.config||defaults,available:!!q?.available,running:!!q?.running,
      automatic:q?.running?q.automatic:queue?.automatic,due:q?.due,started:q?.started},
      searchfix:{last:searchfix?.last,rows,available:!!s?.connected,hasKey:!!s?.hasKey,running:!!s?.active}});
  }
  async function request(op='sync',args={}){
    valid();
    const next=await call(op,{...args,revision:state.revision});
    valid();
    if(next.profile.state!=='approved'||next.publisher!==next.profile.id){
      sharing=false;local={};
    }
    state=next.profile.state==='approved'?{...state,...next}:{profile:next.profile};
  }
  async function publish(){
    valid();
    const batch={},errors=[];
    try{
      const q=await source.clarifications();
      local.q=q;
      if(!q.running&&q.last&&q.last>(state.queue?.last||0)){
        batch.queue={last:q.last,rows:q.rows.map(cycle),duration:q.duration,automatic:q.automatic};
      }
      if(q.error)errors.push('The last clarification check failed. Check the main workspace.');
      if(q.last&&q.last<state.queue?.last)errors.push('The team queue is newer. Run a fresh check.');
    }catch{local.q=null;errors.push('Clarification Orders is unavailable.');}
    valid();
    try{
      const s=source.searchFix('state',{});
      local.sf={connected:s.connected,hasKey:s.hasKey,active:s.active};
      if(!s.active&&Array.isArray(s.history)){
        const rows=searchRows(s);
        const last=s.lastQueueAt||s.lastCheck?.at||rows.reduce((n,r)=>Math.max(n,r.firstSeen||0),0);
        if(last&&last>=(state.searchfix?.last||0)&&
          (last!==state.searchfix?.last||!sameRows(rows,state.searchfix.rows)))batch.searchfix={rows,last};
        if(last&&last<state.searchfix?.last)errors.push('Team SearchFix results are newer. Run a fresh check.');
      }
      if(s.warning)errors.push('Check SearchFix in the main workspace.');
    }catch{local.sf=null;errors.push('SearchFix is unavailable.');}
    valid();
    if(Object.keys(batch).length)await request('publish',batch);
    warning=errors.join(' ');
  }
  async function run(action,args={}){
    clearTimeout(timer);
    valid();
    warning='';
    try{
      if(commands.has(action)){
        const {id,label,approved,checked,word}=args;
        await request(action,{id,label,approved,checked,word});
      }else if(action==='sf:review'){
        if(args.revision!==state.revision)throw Error('Reopen the latest assessment to review it.');
        const {id,index,orderId,status,reason}=args;
        await request('review',{id,index,orderId,status,reason});
      }else{
        await request();
        if(action==='startSharing'){
          if(state.profile.state!=='approved'||state.profile.id!==state.publisher)throw Error('Source PC required');
          sharing=true;
        }else if(action==='stopSharing'){sharing=false;local={};}
        else if(!['register','refresh'].includes(action)){
          if(!sharing)throw Error('Start sharing on the source PC first.');
          if(action==='check')await source.clarifications({action:'check'});
          else if(state.profile.role==='employee')throw Error('Administrator required');
          else if(action==='configure'){
            const {mode,minutes,times,headless}=args.config;
            await source.clarifications({mode,minutes,times,headless});
          }else if(action==='sf:start')await source.startSearchFix(account);
          else throw Error('Invalid team action');
        }
      }
      if(sharing)await publish();
      render();
      return true;
    }catch(error){
      if(!active)return;
      if(error.status===403||error.status===401||error.status===409){
        if(error.status!==409){state={};sharing=false;local={};}
        try{await request();}catch{state={};sharing=false;local={};}
      }
      if(!error.status||error.status>=500){
        warning='Sync interrupted. Retrying automatically. '+error.message;
        if(state.profile?.state!=='approved')state={};
      }
      render();
      throw error;
    }finally{
      if(active)timer=setTimeout(()=>command('refresh').catch(()=>{}),
        sharing?10000:state.profile?.state==='approved'?30000:15000);
    }
  }
  function command(action,args){
    const job=work.then(()=>run(action,args));
    work=job.catch(()=>{});
    return job;
  }
  return {command,close(){active=false;clearTimeout(timer);sharing=false;state={};local={};}};
}

// jsonb can reorder object keys. Compare the actual scalar values instead.
function sameRows(a,b){
  return a.length===b.length&&a.every((row,i)=>Object.keys(row).every(k=>row[k]===b[i][k]));
}
