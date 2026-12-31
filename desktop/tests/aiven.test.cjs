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
test('approved profiles submit their own snapshot even when another PC synced more recently',async()=>{
  const {publishQueue,manualQueue}=await loaded;
  const queue=manualQueue(check(),100);
  const state={...source,publisher:'other',queue:{last:110}};
  for(const access of ['pending','unknown','revoked','invited']){
    await assert.rejects(publishQueue(()=>assert.fail(),{...state,profile:{state:access}},queue),/Approval/);
  }
  const call=async(op,args)=>{
    assert.equal(op,'merge');
    assert.deepEqual(args,queue);
    return {queue:{last:110,rows:[...queue.rows,{number:'Other'}]}};
  };
  assert.deepEqual(await publishQueue(call,state,queue),{last:100,count:3});
  for(const rows of [[],[...queue.rows,{number:' One '}],[{number:'One',out:5},queue.rows[1]],
    [{number:'One',out:60},queue.rows[1]]]){
    await assert.rejects(publishQueue(async()=>({queue:{last:110,rows}}),state,queue),/confirm/);
  }
});
test('approval requires an administrator and a verified team ID',async()=>{
  const {manageTeam}=await loaded;
  const id='b'.repeat(64);
  const never=()=>assert.fail('unexpected call');
  await assert.rejects(manageTeam(never,source,'approve',{id}),/Administrator/);
  const owner={profile:{...source.profile,role:'owner',members:[]}};
  await assert.rejects(manageTeam(never,owner,'approve',{id:'bad'}),/Invalid/);
  await manageTeam(async(op,args)=>{
    assert.equal(op,'add');
    assert.deepEqual(args,{id,label:'Test',approved:true});
    return owner;
  },owner,'approve',{id,label:'Test'});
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
