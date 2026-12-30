import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createLiveRoom} from './live.mjs';

function fixture(t){
  let ownerView,userView;
  const profiles=[null,{role:'owner',state:'approved'},{role:'employee',state:'pending'}];
  const received=[];
  const access=id=>async(action,payload)=>{
    received.push({action,payload});
    if(action==='identity')return {...profiles[id]};
    assert.equal(id,1);
    if(action==='approve')profiles[2].state='approved';
    if(action==='revoke')profiles[2].state='revoked';
  };
  const source={
    user:'first',checks:0,unavailable:false,starts:0,
    account(){return this.user;},
    queue:{available:true,running:false,rows:[{number:'A',active:true},{number:'B',active:true}]},
    async clarifications(body){
      if(this.unavailable)throw Error('down');
      if(body?.action==='check'){this.checks++;this.queue.running=true;}
      else if(body)this.queue.config=body;
      return structuredClone(this.queue);
    },
    history:[{orderNumber:'A',categories:['TITLE'],status:'DISPUTED',ready:true,url:'private',record:'secret'}],
    searchFix(action,args){
      if(action==='review')this.history[0].status=args.status;
      return {history:this.history,connected:true,config:{key:'private'}};
    },
    startSearchFix(){this.starts++;}
  };
  const room=createLiveRoom(source,access);
  t.after(()=>room.close());
  const a=room.attach(1,value=>ownerView=value);
  const b=room.attach(2,value=>userView=value);
  return {a,b,source,received,admin:()=>ownerView,user:()=>userView};
}

test('live queue, approval, shared review and revocation never publish real orders to the demo API',async t=>{
  const {a,b,source,received,admin,user}=fixture(t);
  await a.command('register');
  await b.command('register');
  assert.equal(user().queue.rows,undefined);
  await assert.rejects(b.command('check'),/Approval/);
  await a.command('approve',{id:'employee'});
  assert.deepEqual(admin().queue.rows,user().queue.rows);
  assert.equal(user().searchfix.rows[0].number,'A');
  assert.equal(JSON.stringify(user()).includes('private'),false);
  assert.equal(JSON.stringify(user()).includes('secret'),false);
  await b.command('sf:review',{status:'ACCEPTED'});
  assert.equal(admin().searchfix.rows[0].status,'ACCEPTED');
  assert.deepEqual(admin().searchfix,user().searchfix);
  await assert.rejects(b.command('sf:start'),/Administrator/);
  await a.command('sf:start');
  assert.equal(source.starts,1);
  await a.command('revoke',{id:'employee'});
  assert.equal(user().queue.rows,undefined);
  assert.deepEqual(user().searchfix,{});
  await assert.rejects(b.command('sf:review',{status:'DISPUTED'}),/Approval/);
  assert.ok(received.every(({action,payload})=>action==='identity'?!payload:
    ['approve','revoke'].includes(action)&&Object.keys(payload).join()==='id'));
});

test('one check for two windows, main queue changes, schedule and last successful data',async t=>{
  const {a,b,source,admin,user}=fixture(t);
  await a.command('register');
  await a.command('approve',{id:'employee'});
  const config={headless:false,mode:'interval',minutes:15,times:[]};
  await assert.rejects(b.command('configure',{config}),/Administrator/);
  await a.command('configure',{config});
  assert.deepEqual(user().queue.config,config);
  await Promise.all([a.command('check'),b.command('check')]);
  await b.command('check');
  assert.equal(source.checks,1);
  assert.ok(admin().queue.running&&user().queue.running);
  source.queue.running=false;
  source.queue.rows=[{number:'C',active:true}];
  await b.command('refresh');
  assert.deepEqual(admin().queue.rows,source.queue.rows);
  assert.deepEqual(user().queue.rows,source.queue.rows);
  source.unavailable=true;
  await a.command('refresh');
  assert.equal(user().queue.available,false);
  assert.deepEqual(user().queue.rows,source.queue.rows);
  source.user='other';
  await assert.rejects(a.command('refresh'),/Account changed/);
});
