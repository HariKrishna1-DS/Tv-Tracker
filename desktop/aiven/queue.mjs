import {compareEvents,latestOrders} from './latest.mjs';

const fields='number product cycleId arrival out received sla completed reason issue runGroup active cancelled receiptStatus completionStatus remainingMs waiting missed completedWithin'.split(' ');
export function cycle(row){
  const result={};
  for(const k of fields)if(row[k]==null||typeof row[k]!=='object')result[k]=row[k];
  for(const key of ['firstComment','replyComment']){
    if(!row[key])continue;
    if(key==='replyComment' && (!row.out || !row.received || row.received<row.out))continue;
    const {timestamp,user,text}=row[key];
    result[key]={timestamp,user,text};
  }
  return result;
}

export function manualQueue(data,last){
  if(!last || data.last!==last || data.running || data.error || data.automatic!==false || !Array.isArray(data.rows))
    throw Error('Run Check now again to sync a successful manual check.');
  // Compare exactly what the JSON transport sends, including omitted optional fields.
  return JSON.parse(JSON.stringify({last,rows:latestOrders(data.rows).map(cycle),duration:data.duration,automatic:false}));
}

// Never send the previous shared snapshot back as a user's own observation.
// Aiven serializes writers and returns the merged orders from that transaction.
export async function publishQueue(call,state,queue){
  if(state.profile?.state!=='approved')throw Error('Approval required');
  if(!queue)return {last:state.queue?.last,count:state.queue?.rows?.length};
  const {queue:saved}=await call('merge',queue);
  verifyMerge(saved,queue);
  return {last:queue.last,count:saved.rows.length};
}

function verifyMerge(saved,queue){
  if(!saved?.rows)throw Error('Aiven did not confirm the merged orders. Retry sync.');
  const key=r=>r.number.trim().toUpperCase();
  const byNumber=new Map(saved.rows.map(row=>[key(row),row]));
  if(byNumber.size!==saved.rows.length || saved.last<queue.last || queue.rows.some(row=>{
    const kept=byNumber.get(key(row));
    if(!kept || compareEvents(kept,row)<0)return true;
    if(row.out!==kept.out || (row.cycleId && kept.cycleId && row.cycleId!==kept.cycleId))return false;
    if(row.firstComment?.text && !kept.firstComment?.text)return true;
    return row.received===kept.received && row.replyComment?.text && !kept.replyComment?.text;
  }))throw Error('Aiven did not confirm the merged orders. Retry sync.');
}

// An unchanged revision omits rows. A new, empty workspace returns a null queue.
export function sharedResult(data,submitted){
  if(submitted)verifyMerge(data.queue,submitted);
  const result={revision:data.revision};
  if('queue' in data){
    const rows=data.queue?.rows??[];
    Object.assign(result,{rows,count:rows.length,last:data.queue?.last??null});
  }
  return result;
}

export async function manageTeam(call,state,action,member){
  const {profile}=state;
  if(action==='members' && profile?.state==='approved' && profile.role==='employee')return {members:null};
  if(profile?.state!=='approved' || !['owner','admin'].includes(profile.role))throw Error('Administrator required');
  if(action!=='members'){
    const id=member?.id?.trim().toLowerCase();
    if(!/^[a-f0-9]{64}$/.test(id) || id===profile.id)throw Error('Invalid team ID');
    const current=profile.members.find(person=>person.id===id);
    if(action==='approve'){
      state=current ? await call('approve',{id}) : await call('add',{id,label:member.label,approved:true});
    }else if(action==='revoke' && current?.role==='employee' && current.id!==state.publisher){
      state=await call('revoke',{id});
    }else throw Error('Role change denied');
  }
  return {members:state.profile.members.map(({id,label,role,state:access})=>({
    id,label,role,access,canRevoke:role==='employee' && id!==state.publisher && access==='approved'
  }))};
}
