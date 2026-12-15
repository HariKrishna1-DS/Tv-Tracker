import test from 'node:test';
import assert from 'node:assert/strict';
import { session, PortalSession, pageUsable } from '../eta/session.js';
import { Site } from '../eta/lib/site.js';

const detached = () => Error("Attempted to use detached Frame 'OLD-FRAME'.");
const dead = () => ({ isClosed:()=>false, mainFrame:()=>({ detached:true }), close:async()=>{} });

test('disconnect invalidates login, capture and approvals without clearing a replacement', () => {
  const manager = new PortalSession();
  const old = manager.opening = Promise.resolve();
  manager.connected = true;
  manager.loginPage = manager.scanPage = dead();
  manager.disconnected(old);
  assert.equal(manager.loginPage,null);
  assert.equal(manager.scanPage,null);
  assert.equal(manager.connected,false);
  const fresh = manager.opening = Promise.resolve();
  manager.connected = true;
  manager.disconnected(old);
  assert.equal(manager.opening,fresh);
  assert.equal(manager.connected,true);
  assert.equal(manager.generation,1);
});

test('an apparently open but detached page is replaced before navigation', async t => {
  const site = new Site();
  site.queueTab = dead();
  assert.equal(pageUsable(site.queueTab),false);
  assert.equal(pageUsable({browser:()=>({connected:false})}),false);
  const fresh = {goto:async()=>{},url:()=> 'https://example.invalid/'};
  const page = session.page;
  t.after(()=>{session.page=page;});
  session.page = async()=>fresh;
  assert.equal(await site.tab('queueTab',fresh.url()),fresh);
});

test('restart interrupted previews from page one once, never replay pre-submit checks',async()=>{
  const site = new Site();
  const expected = {orders:[]};
  let calls=0;
  site.readQueue=async()=>{if(++calls===1)throw detached();return expected;};
  assert.equal(await site.queue('sla',false,true),expected);
  assert.equal(calls,2);
  site.readQueue=async()=>{calls++; throw detached();};
  await assert.rejects(site.queue('ground',false,true),/Reconnect/);
  assert.equal(calls,4);
  await assert.rejects(site.queue('ground'),/Reconnect/);
  assert.equal(calls,5);
  site.readQueue=async()=>{calls++;throw Error('Account changed');};
  await assert.rejects(site.queue('ground',false,true),/Account changed/);
  assert.equal(calls,6);
});

test('a detail-page loss gets one fresh inspection and never a form operation',async()=>{
  const site = new Site();
  const order = {url:'https://example.invalid/',task_status:'Available',eta_comment:''};
  let calls=0;
  site.tab=async()=>dead();
  site.call=async(_,cmd)=>{assert.equal(cmd,'inspect');if(++calls===1)throw detached();return {workflows:[],reminders:[]};};
  await site.inspect(order,'fixture','ground');
  assert.equal(calls,2);
});
