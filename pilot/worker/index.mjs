import pg from 'pg';
import {assessments} from './fixtures.mjs';

const actions=new Set(['register','identity','list','approve','reject','revoke','promote','demote',
  'issue','activate','configure','manual','automatic','status','heartbeat','publish','fail','rows','review']);
const denied=new Set(['Administrator required','Approval required','Role change denied','Registration is not pending']);
const conflict=new Set(['Assignment expired','Refresh version','Check in progress','Request changed']);
const invalid=new Set(['Invalid schedule','Invalid review','Unknown order','Incomplete sample result','Code invalid, expired or used']);
const respond=(value,status=200)=>Response.json(value,{status,headers:{'cache-control':'no-store'}});
const fail=(error,status)=>respond({error},status);

function sampleBatch(module,rows){
  if(!Array.isArray(rows))return false;
  if(module==='searchfix')return rows.length===3 && assessments.every(a=>rows.some(r=>
    r?.number===a.number && r?.finding===a.finding && r?.category===a.category && r?.status===a.status &&
    Object.keys(r).length===4));
  // Allow only the local example's event fields. PostgreSQL checks identities, timestamps
  // and comments, then calculates the actual SLA outcomes before publication.
  const fields=new Set(['number','cycleId','product','workflowId','reason','arrival','workflowArrival',
    'sla','out','received','completed','active','closedCycle','replyPending','issue','cancelled','firstComment']);
  if(rows.length!==4)return false;
  for(const [i,r] of rows.entries()){
    if(!r || typeof r!=='object' || !/^PILOT-\d{4}-\d{2}-\d{2}$/.test(r.number) ||
      !['Task Suspended - Cannot Complete Order','Workflow Suspended'].includes(r.reason) ||
      r.issue!=='' || r.cancelled!==false || r.active!==false || r.replyPending!==false ||
      typeof r.closedCycle!=='boolean'|| !Number.isSafeInteger(r.arrival)||!Number.isSafeInteger(r.workflowArrival)||
      Object.keys(r.firstComment||{}).sort().join(',')!=='text,timestamp,user')return false;
    rows[i]=Object.fromEntries(Object.entries(r).filter(([k])=>fields.has(k)));
    rows[i].waiting=false;
  }
  return true;
}

export default {
  async fetch(request,env,ctx){
    const match=new URL(request.url).pathname.match(/^\/v1\/(clarifications|searchfix)\/([a-z]+)$/);
    if(!match || !actions.has(match[2]))return fail('Unknown endpoint',404);
    if(request.method!=='POST')return fail('POST required',405);
    if(!env.PILOT_KEY || request.headers.get('X-Pilot-Key')!==env.PILOT_KEY)return fail('Invalid session',401);
    const credential=request.headers.get('Authorization')?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
    if(!credential)return fail('Invalid profile',401);
    if(request.headers.get('content-type')!=='application/json')return fail('JSON required',415);
    const length=Number(request.headers.get('content-length'));
    if(!length || length>32768)return fail('Invalid request size',413);
    const [,module,action]=match;
    const payload=await request.json().catch(()=>null);
    if(!payload || typeof payload!=='object'||Array.isArray(payload)||Object.hasOwn(payload,'module'))
      return fail('Invalid request',400);
    if(action==='publish' && !sampleBatch(module,payload.rows))return fail('Incomplete sample result',400);
    if(action==='review' && module!=='searchfix')return fail('Invalid review',400);
    if(['automatic','manual','review'].includes(action) && !Number.isSafeInteger(payload.version))
      return fail('Version required',400);
    const db=new pg.Client({connectionString:env.HYPERDRIVE.connectionString,connectionTimeoutMillis:5000});
    try{
      await db.connect();
      const result=await db.query('select public.tv_sample($1,$2,$3::jsonb) as result',
        [credential,action,JSON.stringify({...payload,module})]);
      return respond(result.rows[0].result);
    }catch(e){
      if(denied.has(e.message))return fail(e.message,403);
      if(conflict.has(e.message))return fail(e.message,409);
      if(invalid.has(e.message))return fail(e.message,400);
      if(e.message==='Authentication required'||e.message==='Register this profile first')return fail(e.message,401);
      if(e.code?.startsWith('22'))return fail('Invalid request fields',400);
      return fail('Database unavailable',503);
    }finally{ctx.waitUntil(db.end().catch(()=>{}));}
  }
};
