import {latestOrders} from './latest.mjs';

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

export async function publishQueue(call,state,queue){
  for(let attempt=0; ; attempt++){
    if(state.profile?.state!=='approved' || !state.publisher || state.publisher!==state.profile.id)
      throw Error('This Windows profile must be the approved Aiven source PC.');
    if(!queue)return {last:state.queue?.last,count:state.queue?.rows?.length};
    if(state.queue?.last>queue.last)throw Error('Aiven has a newer check. Run Check now again.');
    if(state.queue?.last!==queue.last){
      try{
        state=await call('publish',{revision:state.revision,queue});
      }catch(error){
        // A simultaneous team review increments the revision. Recheck ownership and freshness.
        if(attempt || error.message!=='Refresh required')throw error;
        state=await call('sync');
        continue;
      }
    }
    const {isDeepStrictEqual}=await import('node:util');
    if(!isDeepStrictEqual(state.queue,queue))throw Error('Aiven did not confirm the full queue. Run Check now again.');
    return {last:queue.last,count:queue.rows.length};
  }
}
