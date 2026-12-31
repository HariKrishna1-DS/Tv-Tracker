import pg from 'pg';
import {createHash, randomBytes} from 'node:crypto';
import {readFileSync,writeFileSync,existsSync,renameSync,unlinkSync} from 'node:fs';
import {join} from 'node:path';

const endpoint={host:'tv-tracker-tv-tracker.f.aivencloud.com',port:16812,database:'tv_tracker_live',user:'tv_live_worker'};
const ca=readFileSync(new URL('./ca.pem',import.meta.url),'utf8');
export const destination='Aiven · '+endpoint.database;
const digest=value=>createHash('sha256').update(value).digest('hex');
// The original installation's profile filename. Reuse its protected identity without any network migration.
const identityFile='3e44a68dad0bd690b536f703c5100064ce3b03cd24a1ca0b3888770230a628a7.vault';
const failure=(message,status=400)=>Object.assign(new Error(message),{status});
const operations=new Set(['sync','confirm','add','rename','approve','invite','revoke','remove',
  'promote','demote','source','publish','review','merge','orders']);
const denied=new Set(['Approval required','Role change denied','Source PC required','Administrator required','Confirm approval first']);
const conflict=new Set(['Unknown profile','Refresh required','Older results rejected','Invalid review']);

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

function validated(action,input){
  if(!operations.has(action))throw failure('Unknown action');
  const json=JSON.stringify(input);
  if(!json||Buffer.byteLength(json)>(['publish','merge','orders'].includes(action)?16*1024*1024:16384))throw failure('Request too large');
  const args=JSON.parse(json);
  if(!args||typeof args!=='object'||Array.isArray(args))throw failure('Invalid input');
  if(action==='merge' && (args.automatic!==false || !valid(args,false)))throw failure('Invalid order snapshot');
  if(action==='orders' && (!fields(args,['snapshot','revision']) ||
     (args.revision!=null && !Number.isSafeInteger(args.revision)) ||
     (args.snapshot!=null && (args.snapshot.automatic!==false || !valid(args.snapshot,false)))))
    throw failure('Invalid order snapshot');
  if(['add','rename'].includes(action)){
    if(typeof args.label!=='string'||/[\p{Cc}\p{Cf}]/u.test(args.label))throw failure('Invalid employee name');
    args.label=args.label.trim().normalize('NFC');
    if(!args.label||args.label.length>80)throw failure('Invalid employee name');
  }
  if(action==='publish'&&(!fields(args,['queue','searchfix','revision'])||
     !('queue' in args||'searchfix' in args)||'queue' in args&&!valid(args.queue,false)||
     'searchfix' in args&&!valid(args.searchfix,true)))throw failure('Invalid order snapshot');
  if(action==='review'&&(typeof args.reason!=='string'||args.reason.length>2000))throw failure('Invalid review');

  return JSON.stringify(args);
}

export function sharedOrders(password,snapshot,revision){
  if(!password)throw failure('Enter the tv_live_worker database password.');
  const call=postgresClient(null,{...endpoint,password,ssl:{ca,rejectUnauthorized:true,servername:endpoint.host}});
  return call('orders',{snapshot,revision});
}

// One short connection per request. Idle viewers never reserve a database connection.
export function postgresClient(credential,options){
  if(credential!==null && !/^[a-f0-9]{64}$/.test(credential))throw failure('Invalid team profile');
  return async(action,input={})=>{
    if(credential===null && action!=='orders')throw failure('Invalid team profile');
    const payload=validated(action,input);
    const db=new pg.Client({...options,application_name:action==='orders'?'tv_tracker_215':'tv_tracker_218',connectionTimeoutMillis:10000,
      query_timeout:18000,statement_timeout:15000});
    db.on('error',()=>{}); // query/connect reject independently on a dropped socket
    try{
      await db.connect();
      if(action==='orders'){
        const {snapshot,revision}=JSON.parse(payload);
        const res=await db.query('select public.tv_shared_clarifications($1::jsonb,$2::bigint) as data',
          [snapshot??null,revision??null]);
        const data=res.rows[0]?.data;
        if(!Number.isSafeInteger(data?.revision) ||
           (data.queue!=null && !Array.isArray(data.queue.rows)) ||
           (!('queue' in data) && (snapshot || data.revision!==revision)))
          throw failure('Aiven returned an invalid order list.',502);
        return data;
      }
      const res=action==='merge'
        ? await db.query('select public.tv_merge_clarifications($1,$2::jsonb) as data',[credential,payload])
        : await db.query('select public.tv_live_api($1,$2,$3::jsonb) as data',[credential,action,payload]);
      const data=res.rows[0]?.data;
      if(action==='merge' && Array.isArray(data?.queue?.rows))return data;
      if(!data?.profile)throw Error('Missing profile');
      return data;
    }catch(e){
      if(e.status)throw e;
      if(e.code==='42883'&&action==='orders')throw failure('The Aiven 2.1.5 database update is required.',503);
      if(e.code==='42883'&&action==='merge')throw failure('Ask the administrator to install the Aiven 2.1.4 update.',503);
      if(e.message==='Invalid order snapshot')throw failure(e.message);
      if(denied.has(e.message))throw failure(e.message,403);
      if(conflict.has(e.message))throw failure(e.message,409);
      if(e.code==='23505')throw failure('Name or profile already registered',409);
      if(e.code==='28P01'||e.code==='28000')throw failure('Aiven rejected the restricted database login. Check the password.',401);
      if(e.code==='53300')throw failure('Aiven is busy. Try again shortly.',503);
      if(/^(22|23)/.test(e.code))throw failure('Invalid data or profile ID');
      if(/CERT|SSL|TLS|VERIFY/.test(e.code||''))throw failure('Could not verify the Aiven server certificate. Check the system clock and CA.',503);
      throw failure('Cannot reach the team database. Check your connection and access to port 16812.',503);
    }finally{await db.end().catch(()=>{});}
  };
}

export function databaseProfile(dir,safeStorage){
  const profile=join(dir,identityFile),login=join(dir,'aiven-login.vault');
  const check=()=>{if(!safeStorage.isEncryptionAvailable())throw failure('Windows credential storage required');};
  function identity(){
    check();
    if(!existsSync(profile))writeFileSync(profile,safeStorage.encryptString(randomBytes(32).toString('hex')),{flag:'wx'});
    try{return safeStorage.decryptString(readFileSync(profile));}
    catch{throw failure('Use the original Windows profile to open this team identity.');}
  }
  return {
    saved:()=>existsSync(login),
    publicID:()=>digest(identity()),
    forget(){if(existsSync(login))unlinkSync(login);},
    async connect({password='',remember=false,onSync}={}){
      const credential=identity();
      if(typeof password!=='string'||password.length>1024)throw failure('Invalid login');
      let value=password;
      if(!value&&existsSync(login)){
        try{value=safeStorage.decryptString(readFileSync(login));}
        catch{throw failure('Enter the Aiven service password again.');}
      }
      if(!value)throw failure('Enter the tv_live_worker database password.');
      const call=postgresClient(credential,{...endpoint,password:value,ssl:{ca,rejectUnauthorized:true,servername:endpoint.host}});
      const result=await call('sync');
      if(result.profile.id!==digest(credential))throw failure('Unexpected database profile.');
      onSync?.(result);
      if(password&&remember===true){
        const temp=login+'.'+randomBytes(8).toString('hex');
        writeFileSync(temp,safeStorage.encryptString(password),{flag:'wx'});
        renameSync(temp,login);
      }
      return call;
    }
  };
}
