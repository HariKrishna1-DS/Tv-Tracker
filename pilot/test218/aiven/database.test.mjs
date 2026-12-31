import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {startLocal} from '../../worker/runtime.mjs';
import {postgresClient} from './database.mjs';
import {teamSession} from '../team.mjs';
import {manualQueue,publishQueue,manageTeam} from '../../../desktop/aiven/queue.mjs';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createSync} from '../../../desktop/aiven/sync.cjs';

test('Check now replaces multiple cycles with the latest per order and preserves SearchFix and reviews',async t=>{
  const secret=randomBytes(32).toString('hex');
  const {stop,options}=await startLocal(undefined,hash(secret),{direct:true});
  t.after(stop);
  const call=postgresClient(secret,options);
  const last=Date.now();
  const rows=Array.from({length:83},(_,i)=>({number:'ORDER-'+(i%72),product:'Title',out:last-100+i,
    active:i%72<24,completed:i%72>=38?last:null,issue:'',url:'private',firstComment:{timestamp:'now',user:'Test',text:'Waiting'}}));
  const reply={user:'Reviewer',timestamp:'2026-12-30 10:20',text:'Continue – approved'};
  Object.assign(rows[0],{received:last-90,replyComment:{...reply,text:'Previous request'}});
  Object.assign(rows[42],{received:last-50,replyComment:{...reply,internal:'private'}});
  const data={last,duration:300,automatic:false,rows};
  const queue=manualQueue(data,last);
  const searchfix={last,rows:[{number:'ORDER-0',runId:'77',index:0,id:'review-1',ready:true}]};
  const seed=await call('publish',{revision:0,queue:{...queue,last:last-1,rows:queue.rows.slice(0,19)},searchfix});
  const reviewed=await call('review',{id:'77',index:0,orderId:'review-1',status:'ACCEPTED',reason:'test',revision:seed.revision});
  assert.equal(reviewed.queue.rows.length,19);
  assert.deepEqual(await publishQueue(call,seed,queue),{last,count:72});
  const saved=await call('sync');
  assert.equal(saved.queue.rows.length,72);
  assert.equal(saved.queue.rows.find(row=>row.number==='ORDER-0').out,rows[72].out);
  assert.equal(saved.queue.rows.find(row=>row.number==='ORDER-0').replyComment,undefined);
  const answered=saved.queue.rows.find(row=>row.number==='ORDER-42');
  assert.deepEqual(answered.replyComment,reply);
  assert.deepEqual(answered.firstComment,rows[42].firstComment);
  for(const invalid of [{received:null},{replyComment:{...reply,url:'private'}},{replyComment:{text:{hidden:true}}}]){
    const rows=[{...answered,...invalid}];
    await assert.rejects(call('publish',{revision:saved.revision,queue:{...queue,rows}}),/Invalid order snapshot/);
  }
  assert.equal(new Set(saved.queue.rows.map(row=>row.number)).size,72);
  assert.equal(saved.queue.rows.filter(row=>row.active).length,24);
  assert.equal(saved.queue.rows.filter(row=>row.completed).length,34);
  assert.equal(saved.revision,reviewed.revision+1);
  assert.deepEqual(saved.searchfix,reviewed.searchfix);
  assert.deepEqual(saved.reviews,reviewed.reviews);
  assert.equal(saved.reviews.length,1);
  assert.doesNotMatch(JSON.stringify(saved.queue),/private/);
  await publishQueue(call,saved,queue);
  assert.equal((await call('sync')).revision,saved.revision);
});

const hash=v=>createHash('sha256').update(v).digest('hex');
const origin='Test PostgreSQL';
test('two enabled desktops publish saved Check now results, including a reply from the other PC',async t=>{
  const [a,b]=[1,2].map(()=>randomBytes(32).toString('hex'));
  const {stop,options}=await startLocal(undefined,hash(a),{direct:true});
  t.after(stop);
  const owner=postgresClient(a,options), staff=postgresClient(b,options);
  await manageTeam(owner,await owner('sync'),'approve',{id:hash(b),label:'Second PC'});
  const directory=mkdtempSync(join(tmpdir(),'tv-check-now-'));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const safeStorage={isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s),decryptString:b=>b.toString()};
  async function desktop(account,client){
    let data;
    const sync=createSync({directory,safeStorage,account:()=>account,snapshot:async()=>data,
      send:async(password,queue)=>publishQueue(client,await client('sync'),queue)});
    assert.equal((await sync.run({action:'connect',password:'example'})).enabled,true);
    return async(last,rows)=>{
      data={automatic:false,rows,last};
      const status=await sync.run({action:'publish',last});
      assert.equal(status.error,undefined);
      assert.equal(status.last,last);
      return status.count;
    };
  }
  const first=await desktop('first',owner), second=await desktop('second',staff), now=Date.now();
  const sent={number:'ORDER',cycleId:'new',out:20,firstComment:{text:'Question'}};
  const reply={number:'order',cycleId:'new',out:20,received:30,replyComment:{text:'Answer'}};
  const previous={number:'ORDER',out:5,received:10,replyComment:{text:'Previous answer'}};
  assert.equal(await first(now,[sent,previous]),1);
  assert.equal(await second(now+1,[reply,{number:'SECOND',out:10}]),2);
  assert.equal(await first(now+2,[previous]),2);
  assert.deepEqual((await owner('sync')).queue.rows,[{...reply,firstComment:sent.firstComment},{number:'SECOND',out:10}]);
});
test('concurrent approved PCs merge by event time, preserve comments and block revoked writers',async t=>{
  const [a,b]=[1,2].map(()=>randomBytes(32).toString('hex'));
  const {db,stop,options}=await startLocal(undefined,hash(a),{direct:true});
  t.after(stop);
  const owner=postgresClient(a,options), staff=postgresClient(b,options);
  const id=hash(b), now=Date.now();
  const q=(offset,...rows)=>({automatic:false,last:now+offset,rows});
  const row={number:'ABC',out:10,received:15,firstComment:{text:'Old question'},replyComment:{text:'Old answer'}};
  const sent={number:' abc ',out:30,firstComment:{text:'New question'}};
  const answered={number:'ABC',out:30,received:40,replyComment:{text:'New answer'}};
  const write=async(client,queue)=>publishQueue(client,await client('sync'),queue);
  await assert.rejects(staff('merge',q(1,row)),/Approval/);
  await manageTeam(owner,await owner('sync'),'approve',{id,label:'Second PC'});
  const initial=await owner('sync');
  await Promise.all([
    publishQueue(owner,initial,q(5,row,{number:'ONE',out:8},sent)),
    write(staff,q(3,answered,{number:'TWO',out:9}))
  ]);
  const expected={...answered,firstComment:sent.firstComment};
  const saved=async()=> (await owner('sync')).queue.rows;
  assert.deepEqual(await saved(),[expected,{number:'ONE',out:8},{number:'TWO',out:9}]);
  await write(staff,q(8,{...row,completed:100}));
  await write(owner,q(9));
  await write(staff,q(10,{...answered,replyComment:null,completed:44}));
  assert.deepEqual((await saved())[0],{...expected,completed:44});
  await write(owner,q(4,{...answered,received:42,replyComment:{text:'Updated reply'}}));
  assert.deepEqual((await saved())[0],{...expected,received:42,replyComment:{text:'Updated reply'}});
  await write(staff,q(11,{number:'ABC',out:50}));
  assert.deepEqual((await saved())[0],{number:'ABC',out:50});
  const before=await owner('sync');
  await owner('publish',{revision:before.revision,queue:q(12,row)});
  assert.deepEqual(await saved(),before.queue.rows);
  await db.query(readFileSync(new URL('../../worker/clarifications-2.1.4.sql',import.meta.url),'utf8'));
  assert.deepEqual(await saved(),before.queue.rows);
  await assert.rejects(staff('merge',q(13,{number:'BAD',out:'oops'})),/Invalid/);
  await assert.rejects(staff('merge',{...q(14,row),automatic:true}),/Invalid/);
  await assert.rejects(staff('publish',{revision:(await staff('sync')).revision,searchfix:{last:now,rows:[]}}),/Source PC/);
  const stale=await staff('sync');
  await manageTeam(owner,await owner('sync'),'revoke',{id});
  await assert.rejects(publishQueue(staff,stale,q(15,row)),/Approval/);
  assert.deepEqual(await saved(),before.queue.rows);
});
test('direct PostgreSQL, isolated team devices, publishing, approvals, reviews, offboarding and stale updates',async t=>{
  const [a,b,c]=Array.from({length:3},()=>randomBytes(32).toString('hex'));
  const {db,stop,options}=await startLocal(undefined,hash(a),{direct:true});
  t.after(stop);
  const connect=secret=>postgresClient(secret,options);
  const admin=connect(a),staff=connect(b);
  const id=hash(b);
  assert.equal((await connect(hash(a))('sync')).profile.state,'unknown');
  assert.equal((await staff('sync')).queue,undefined);
  await assert.rejects(staff('approve',{id}),/Approval/);
  await admin('add',{label:'Casey',id});
  assert.equal((await staff('sync')).profile.state,'pending');
  await staff('confirm',{word:'ADMIN',checked:true});
  assert.equal((await staff('sync')).profile.state,'pending');
  await admin('invite',{id});
  await staff('confirm',{word:'ADMIN',checked:true});
  assert.equal((await staff('sync')).profile.state,'approved');
  await assert.rejects(staff('add',{id:hash(c),label:'Fake'}),/Administrator/);
  await assert.rejects(staff('source',{id}),/Administrator/);
  await assert.rejects(admin('remove',{id}),/denied/);
  const now=Date.now();
  const queue={last:now,rows:Array.from({length:11},(_,i)=>({number:'ORDER-'+i,cycleId:'1',active:true,waiting:true,
    firstComment:{timestamp:now,text:'Waiting',user:'Test',secret:'private'},url:'private'}))};
  const s={lastQueueAt:now,history:[{orderNumber:'ORDER-0',runId:'77',index:0,id:'review-1',ready:true,
    reason:'Check',status:'REVIEW_REQUIRED',record:'private',url:'private'}],config:{key:'private'}};
  const source={account:()=>'test',clarifications:async()=>queue,searchFix:()=>s};
  let left,right;
  const first=teamSession(source,admin,x=>left=x,origin);
  const second=teamSession({account:()=>''},staff,x=>right=x,origin);
  t.after(()=>{first.close();second.close();});
  await first.command('register');
  assert.equal((await staff('sync')).queue,null);
  await first.command('startSharing');
  await second.command('register');
  assert.deepEqual(left.queue.rows,right.queue.rows);
  assert.equal(right.queue.rows.length,11);
  assert.equal(right.searchfix.rows[0].finding,'Check');
  assert.equal(JSON.stringify(right).includes('private'),false);
  await assert.rejects(staff('publish',{revision:1,queue:{rows:[],last:now+1}}),/Source PC/);
  await assert.rejects(admin('publish',{revision:1,queue:{rows:[],last:now-1}}),/Older/);
  const review={id:'77',index:0,orderId:'review-1',status:'ACCEPTED',reason:'test',revision:1};
  await second.command('sf:review',review);
  await assert.rejects(admin('review',review),/Refresh required/);
  await first.command('refresh');
  assert.equal(left.searchfix.rows[0].status,'ACCEPTED');
  assert.equal((await staff('sync',{revision:2})).queue,undefined);
  queue.rows=[];queue.running=true;queue.last++;
  await first.command('refresh');
  assert.equal(left.queue.rows.length,11);
  queue.running=false;
  await first.command('refresh');
  await second.command('refresh');
  assert.equal(right.queue.rows.length,11); // Empty checks cannot remove other users’ orders.
  assert.equal(right.searchfix.rows[0].status,'ACCEPTED');
  await admin('source',{id});
  await first.command('refresh');
  assert.equal(left.queue.team.sharing,false);
  await admin('revoke',{id});
  await second.command('refresh');
  assert.equal(right.queue.rows,undefined);
  assert.deepEqual(right.searchfix,{});
  await assert.rejects(staff('review',review),/Approval/);
  await admin('remove',{id});
  assert.equal((await staff('sync')).profile.state,'unknown');
  assert.equal((await admin('sync')).profile.members.length,1);
  assert.equal((await db.query("select has_table_privilege('tv_live_worker','tv_live.workspace','SELECT') as allowed")).rows[0].allowed,false);
});
