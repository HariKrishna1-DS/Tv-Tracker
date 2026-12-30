// The main workspace owns the only TitleVision scheduler and SearchFix store.
// Local window membership lives in the desktop process. No live records enter a sample API.
export function searchRows(state){
  return (state.history||[]).map(row=>({
    number:row.orderNumber,runId:row.runId,index:row.index,id:row.id,
    status:row.status,original:row.analysisStatus||row.status,ready:!!row.ready,
    category:row.categories?.join(', ').replaceAll('_',' '),finding:row.reason,
    reviewCount:row.reviewCount||0,reviewed:row.review?.at,presence:row.presence,
    firstSeen:row.firstSeen
  }));
}
export function createLiveRoom(source,access){
  const sessions=new Map();
  let timer,closed=false,work=Promise.resolve(),last,checking=false;
  const account=source.account();
  function valid(){
    if(closed || source.account()!==account)throw Error('Account changed. Reopen local sharing.');
  }
  function enqueue(task){
    const result=work.then(()=>{valid();return task();});
    work=result.catch(()=>{});
    return result;
  }
  function schedule(){
    clearTimeout(timer);
    if(!closed && sessions.size)timer=setTimeout(()=>enqueue(()=>update()).catch(()=>schedule()),last?.running?1000:2500);
  }
  async function membership(){
    for(const item of sessions.values()){
      item.profile=await item.call('identity');
      if(item.profile.state!=='approved')item.send({live:true,queue:{profile:item.profile},searchfix:{}});
    }
  }
  function publish(queue,searchfix){
    for(const {profile,send} of sessions.values()){
      if(profile?.state==='approved')send({live:true,queue:{...queue,profile,role:profile.role},searchfix});
    }
  }
  async function update(body){
    clearTimeout(timer);
    if(![...sessions.values()].some(s=>s.profile?.state==='approved'))return;
    let queue;
    try{
      queue=await source.clarifications(body);
      valid();
      last=queue;
    }catch(error){
      valid();
      if(body)throw error;
      queue={...last,rows:last?.rows||[],available:false,offline:true,running:false,
        error:'Tracker is reconnecting. Showing the last available queue.',
        config:last?.config||{mode:'off',minutes:10,times:[],headless:true}};
    }finally{schedule();}
    let searchfix;
    try{
      const state=source.searchFix('state',{});
      const rows=searchRows(state);
      searchfix={rows,running:!!state.active,available:state.connected,hasKey:state.hasKey,
        last:state.lastQueueAt||state.lastCheck?.at,next:state.watch?.nextCheck,error:state.warning};
    }catch{
      searchfix={rows:[],error:'SearchFix is unavailable. Check the main Tracker workspace.'};
    }
    valid();
    publish(queue,searchfix);
  }
  async function command(item,action,args={}){
    const call=item.call;
    if(action==='register'||action==='refresh'){await membership();return update();}
    if(action==='list')return call(action);
    if(['confirm','add','rename','invite','approve','revoke','promote','demote','remove'].includes(action)){
      const result=await call(action,args);
      if(action==='remove')sessions.delete(args.id);
      // Gate every subsequent snapshot on the new server-side role.
      for(const s of sessions.values())s.profile=null;
      try{await membership();}
      catch(e){
        for(const s of sessions.values())s.send({live:true,queue:{},searchfix:{}});
        throw e;
      }
      await update();
      return result;
    }
    const profile=await call('identity');
    valid();
    if(profile.state!=='approved')throw Error('Approval required');
    if(action==='check'){
      if(!last?.available || last.running)return;
      return update({action:'check'});
    }
    if(action==='configure'){
      if(profile.role==='employee')throw Error('Administrator required');
      const {mode,minutes,headless,times}=args.config;
      return update({mode,minutes,headless,times});
    }
    if(action==='sf:review'){
      const {id,index,orderId,reviewCount,status,reason}=args;
      source.searchFix('review',{id,index,orderId,reviewCount,status,reason});
    }else if(action==='sf:start'){
      if(profile.role==='employee')throw Error('Administrator required');
      if(!source.searchFix('state',{}).active)await source.startSearchFix(account);
    }else throw Error('Invalid live command');
    valid();
    return update();
  }
  return {
    attach(id,send){
      const item={call:access(id),send};
      sessions.set(id,item);
      return {
        command(action,args){
          if(action==='check'||action==='sf:start'){
            if(checking)return;
            checking=true;
            return enqueue(()=>command(item,action,args)).finally(()=>{checking=false;});
          }
          return enqueue(()=>command(item,action,args));
        },
        close(){sessions.delete(id);}
      };
    },
    close(){closed=true;clearTimeout(timer);sessions.clear();last=null;}
  };
}
