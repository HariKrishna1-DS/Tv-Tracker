const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {createSync}=require('../aiven/sync.cjs');
const loaded=import('../aiven/queue.mjs');

function check(){
  return {automatic:false,last:100,duration:15,rows:[
    {number:'One',active:true,out:60,url:'private',firstComment:{timestamp:'1',user:'a',text:'hello',id:'private'}},
    {number:'One',active:false,out:20,completed:50,replyComment:{text:'private'}},
    {number:'Two',active:false,out:15,completed:40}
  ]};
}
const source={profile:{id:'pc',state:'approved'},publisher:'pc',revision:1,queue:{last:5}};
test('manual check keeps the latest request for each order and excludes private fields',async()=>{
  const {manualQueue}=await loaded;
  const q=manualQueue(check(),100);
  assert.equal(q.rows.length,2);
  assert.equal(q.rows[0].out,60);
  assert.equal(q.rows[0].completed,undefined);
  assert.equal(q.rows[1].completed,40);
  assert.equal(q.rows[0].firstComment.text,'hello');
  assert.doesNotMatch(JSON.stringify(q),/private/);
  for(const bad of [{automatic:true},{running:true},{error:'failed'},{last:101},{rows:null}]){
    assert.throws(()=>manualQueue({...check(),...bad},100));
  }
});
test('an unanswered newer request replaces the earlier reply, then receives its own latest reply',async()=>{
  const {manualQueue}=await loaded;
  const old={number:' abc ',out:10,received:15,completed:18,receiptStatus:'SLA Positive',remainingMs:5};
  const open={number:'ABC',out:20,received:null,waiting:true,active:true};
  const reply={...open,received:30,waiting:false,remainingMs:-10,receiptStatus:'SLA Negative'};
  const final={...reply,completed:40};
  const pick=rows=>manualQueue({...check(),rows},100).rows;
  assert.deepEqual(pick([open,old]),[open]);
  assert.deepEqual(pick([old,open]),[open]);
  assert.deepEqual(pick([reply,open,{...reply,received:25},old]),[reply]);
  assert.deepEqual(pick([final,reply,open,old]),[final]);
  assert.deepEqual(pick([old,{...old,out:null,received:null}]),[old]);
});
test('only the selected request supplies the two comments and their public fields',async()=>{
  const {manualQueue}=await loaded;
  const pick=(...rows)=>manualQueue({...check(),rows},100).rows[0];
  const outgoing={user:'Sender',timestamp:'2026-12-30 10:00',text:'Need details'};
  const incoming={user:'Reviewer',timestamp:'2026-12-30 10:20',text:'Continue – approved'};
  const old={number:'ABC',out:10,received:15,replyComment:{text:'Earlier reply'}};
  const current={number:'ABC',out:20,firstComment:{...outgoing,id:'private'}};
  assert.deepEqual(pick(current,old),{number:'ABC',out:20,firstComment:outgoing});
  for(const received of [null,19]){
    assert.equal(pick({...current,received,replyComment:incoming}).replyComment,undefined);
  }
  const answered={...current,received:30,replyComment:{...incoming,internalKey:'private'}};
  assert.deepEqual(pick(old,answered,current),{
    number:'ABC',out:20,received:30,firstComment:outgoing,replyComment:incoming
  });
});
test('only an approved source can update and same check is idempotent',async()=>{
  const {publishQueue}=await loaded;
  const queue=check();
  const never=()=>assert.fail('unexpected upload');
  for(const change of [{publisher:'other'},{profile:{state:'pending'}},{queue:{last:110}}]){
    await assert.rejects(publishQueue(never,{...source,...change},queue),/approved|newer/);
  }
  assert.deepEqual(await publishQueue(never,{...source,queue},queue),{count:3,last:100});
  await assert.rejects(publishQueue(never,{...source,queue:{...queue,rows:[]}},queue),/confirm/);
});
test('concurrent edits refresh the revision once and preserve other workspace data',async()=>{
  const {publishQueue}=await loaded;
  const queue=check();
  const calls=[];
  const call=async(op,args)=>{
    calls.push(op);
    if(op==='sync')return {...source,revision:2};
    assert.deepEqual(Object.keys(args).sort(),['queue','revision']);
    if(args.revision===1)throw Error('Refresh required');
    assert.equal(args.revision,2);
    return {...source,queue:args.queue};
  };
  await publishQueue(call,source,queue);
  assert.deepEqual(calls,['publish','sync','publish']);
  await assert.rejects(publishQueue(async op=>{
    if(op==='sync')return {...source,publisher:'other'};
    throw Error('Refresh required');
  },source,queue),/approved/);
});
test('Windows login is saved after verification, isolated per account and reusable after restart',async t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'tv-sync-'));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const safeStorage={isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s,'utf16le'),decryptString:b=>b.toString('utf16le')};
  let login='first',fail=true;
  const calls=[];
  const make=()=>createSync({directory,safeStorage,account:()=>login,snapshot:async()=>check(),
    send:async(password,queue)=>{
      calls.push(queue);
      if(password!=='example')throw Error('Login rejected');
      if(queue && fail)throw Error('Offline');
      return {last:queue?.last||1,count:queue?.rows.length||0};
    }});
  let sync=make();
  assert.equal((await sync.run({action:'connect',password:'invalid'})).enabled,false);
  assert.equal((await sync.run({action:'connect',password:'example'})).enabled,true);
  sync=make();
  assert.equal(sync.status().enabled,true);
  login='second';
  await sync.run({action:'publish',last:100});
  assert.equal(calls.length,2);
  login='first';
  const result=await sync.run({action:'publish',last:100});
  assert.equal(result.error,'Offline');
  assert.equal(result.pending,100);
  fail=false;
  assert.deepEqual(await sync.run({action:'retry'}),{enabled:true,busy:false,last:100,count:2});
  assert.deepEqual(calls[2],calls[3]);
  assert.equal((await sync.run({action:'disconnect'})).enabled,false);
});
