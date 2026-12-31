import pg from 'pg';

const operations=new Set(['sync','confirm','add','rename','approve','invite','revoke','remove',
  'promote','demote','source','publish','review']);
const denied=new Set(['Approval required','Role change denied','Source PC required','Administrator required','Confirm approval first']);
const conflict=new Set(['Unknown profile','Refresh required','Older results rejected','Invalid review']);
const reply=(value,status=200)=>Response.json(value,{status,headers:{'Cache-Control':'private, no-store'}});
const fail=(error,status)=>reply({error},status);
const fields=(value,allowed)=>value&&typeof value==='object'&&!Array.isArray(value)&&
  Object.keys(value).every(k=>allowed.includes(k));
const comments=['firstComment','replyComment'];
const cl='number product cycleId arrival out received sla completed reason issue runGroup active cancelled receiptStatus completionStatus remainingMs waiting missed completedWithin'.split(' ').concat(comments);
const sf='number runId index id status original ready category finding reviewCount reviewed presence firstSeen'.split(' ');
function valid(snapshot,isSF){
  if(!fields(snapshot,['rows','last','duration','automatic'])||!Array.isArray(snapshot.rows)||
    !Number.isSafeInteger(snapshot.last)||snapshot.last<=0||snapshot.last>Date.now()+300000)return false;
  for(const r of snapshot.rows){
    if(!fields(r,isSF?sf:cl)||typeof r.number!=='string'||!r.number.trim()||r.number.length>300)return false;
    if(isSF){
      if(typeof r.runId!=='string'||!Number.isSafeInteger(r.index)||typeof r.ready!=='boolean')return false;
    }else{
      if(r.replyComment && (!r.out || !r.received || r.received<r.out))return false;
      for(const key of comments){
        const note=r[key];
        if(note!=null && (!fields(note,['timestamp','user','text']) ||
          Object.values(note).some(v=>v!=null && typeof v==='object')))return false;
      }
    }
    if(Object.entries(r).some(([key,v])=>!comments.includes(key)&&v!=null&&typeof v==='object'))return false;
  }
  return true;
}
export default {
  async fetch(request,env,ctx){
    const action=new URL(request.url).pathname.match(/^\/live\/([a-z]+)$/)?.[1];
    if(!operations.has(action))return fail('Unknown endpoint',404);
    if(request.method!=='POST'||request.headers.get('content-type')!=='application/json')return fail('JSON POST required',400);
    const credential=request.headers.get('Authorization')?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
    if(!credential)return fail('Invalid credential',401);
    const size=Number(request.headers.get('content-length'));
    if(!size||size>(action==='publish'?16*1024*1024:16384))return fail('Invalid upload size',413);
    const args=await request.json().catch(()=>null);
    if(!args||typeof args!=='object'||Array.isArray(args))return fail('Invalid input',400);
    if(['add','rename'].includes(action)){
      if(typeof args.label!=='string'||/[\p{Cc}\p{Cf}]/u.test(args.label))return fail('Invalid employee name',400);
      args.label=args.label.trim().normalize('NFC');
      if(!args.label||args.label.length>80)return fail('Invalid employee name',400);
    }
    if(action==='publish'&&(!fields(args,['queue','searchfix','revision'])||
       !('queue' in args||'searchfix' in args)||'queue' in args&&!valid(args.queue,false)||
       'searchfix' in args&&!valid(args.searchfix,true)))return fail('Invalid order snapshot',400);
    if(action==='review'&&(typeof args.reason!=='string'||args.reason.length>2000))return fail('Invalid review',400);
    const db=new pg.Client({connectionString:env.HYPERDRIVE.connectionString,connectionTimeoutMillis:8000});
    try{
      await db.connect();
      const result=await db.query('select public.tv_live_api($1,$2,$3::jsonb) as data',[credential,action,JSON.stringify(args)]);
      return reply(result.rows[0].data);
    }catch(e){
      if(denied.has(e.message))return fail(e.message,403);
      if(conflict.has(e.message))return fail(e.message,409);
      if(e.code==='23505')return fail('Name or profile already registered',409);
      if(/^22|^23/.test(e.code))return fail('Invalid data or profile ID',400);
      return fail('Team database unavailable',503);
    }finally{ctx.waitUntil(db.end().catch(()=>{}));}
  }
};
