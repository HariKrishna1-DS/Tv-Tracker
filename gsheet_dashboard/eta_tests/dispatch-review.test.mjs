import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Site } from '../eta/lib/site.js';
import { watchSave } from '../eta/lib/save-watch.js';
import { Journal, blocked, validateRecord } from '../eta/lib/journal.js';
import { Engine } from '../eta/lib/engine.js';
import { makePlan, parseTime, commentFor, reviewETA } from '../eta/lib/rules.js';
import { retimeDraft, staleDeadlineText, exceededSLA } from '../eta/lib/presentation.js';
import { fixture, FakeSite, NOW } from './fixtures.mjs';
import { etaFields } from '../eta/lib/eta.js';

async function example(mode='ground') {
  const f = await fixture(mode);
  f.order.state = 'MD';
  const plan = await makePlan(mode, f.order, f.snapshot, f.account, NOW);
  return { f, plan };
}

function transport(plan) {
  const page = new EventEmitter();
  page.mainFrame = () => page;
  page.close = async () => { page.closed = true; page.emit('close'); };
  const post = { method: () => 'POST', resourceType: () => 'xhr', frame: () => page,
    url: () => plan.order.url, response: () => ({status: () => 200}) };
  const site = new Site();
  site.detailTab = page;
  site.saveWatch = watchSave(page, plan.order.url);
  return { site, page, post };
}

test('The verification read never replaces a pending POST or releases the writer to a second order', async () => {
  const {plan} = await example();
  const {site,page,post} = transport(plan);
  site.commandTimeout = 1;
  page.emit('request',post);
  site.tab = async kind => {
    assert.equal(site[kind],null);
    assert.ok(!page.closed);
    return site[kind] = {};
  };
  site.call = async (tab,cmd) => {
    assert.equal(cmd,'save-state');
    return {reminders:[],validation:tab === page ? 'Form still open' : ''};
  };
  const result = await site.verify(plan);
  assert.equal(result.verified,false);
  assert.match(result.detail,/response still pending/);
  assert.ok(!page.closed);
  await site.cancel();
  assert.ok(!page.closed);
  page.emit('requestfinished',post);
  assert.equal(page.closed,true);
  assert.equal(page.eventNames().length,0);
});

test('A delayed browser callback cannot cause a reload at the old 12-second cutoff', async t => {
  const {plan}=await example();
  const {site,page}=transport(plan);
  let elapsed=0, reads=0, queueReads=0;
  t.mock.method(Date,'now',()=>NOW+elapsed);
  site.call=async (tab,command)=>{
    assert.equal(tab,page);
    assert.equal(command,'save-state');
    if (++reads===1) {
      elapsed=12500;
      return {reminders:[]};
    }
    elapsed=14500;
    return {reminders:[{due:etaFields(plan.target).input,description:'(ETA) '+plan.comment,related:plan.related}]};
  };
  site.tab=async()=>assert.fail('Do not navigate away from a delayed submission');
  site.verifyQueueETA=async()=>{queueReads++;return true;};
  const result=await site.verify(plan);
  assert.equal(result.eta_state,'queue_confirmed');
  assert.equal(queueReads,1);
  assert.equal(reads,2);
  assert.equal(page.eventNames().length,0);
});

test('A slow first response settles before a fresh read, then only exact server evidence qualifies', async () => {
  const {plan} = await example();
  const {site,page,post} = transport(plan);
  page.emit('request',post);
  let done = false;
  setTimeout(()=>{done=true;page.emit('requestfinished',post);},30);
  site.tab = async kind => {
    assert.equal(done,true);
    assert.equal(site[kind],null);
    return site[kind] = {};
  };
  site.call = async tab => tab === page ? { reminders:[], validation:'Loading' } :
    { reminders:[{due:etaFields(plan.target).input,description:'(ETA) '+plan.comment,related:plan.related}] };
  let queueReads=0;
  site.verifyQueueETA = async () => {queueReads++;return true;};
  const result=await site.verify(plan);
  assert.equal(result.eta_state,'queue_confirmed');
  assert.equal(queueReads,1);
  assert.equal(page.closed,true);
  assert.equal(page.eventNames().length,0);
});

test('Only same-origin, main-frame POST metadata is retained and HTTP 200 alone proves nothing', async () => {
  const {plan} = await example();
  const {site,page,post} = transport(plan);
  for (const other of [{method:()=> 'GET'}, {frame:()=>({})}, {url:()=> 'https://unrelated.invalid/'}, {resourceType:()=> 'image'}]) {
    page.emit('request',{...post,...other});
  }
  assert.match(site.saveWatch.describe(),/No order page POST/);
  page.emit('request',post);
  page.emit('requestfinished',post);
  site.call = async () => ({reminders:[],validation:'Check the form'});
  site.tab = async () => ({});
  const result = await site.verify(plan);
  assert.equal(result.verified,false);
  assert.match(result.detail,/Check the form.*HTTP 200/);
  assert.ok(!result.detail.includes(plan.order.url));
});

test('Failed order request retains only a safe network error and detaches handlers', async () => {
  const {plan}=await example();
  const {site,page,post}=transport(plan);
  post.failure=()=>({errorText:'net::ERR_CONNECTION_RESET'});
  page.emit('request',post);
  page.emit('requestfailed',post);
  assert.match(site.saveWatch.describe(),/ERR_CONNECTION_RESET/);
  post.failure=()=>({errorText:'sensitive response'});
  page.emit('request',post);
  page.emit('requestfailed',post);
  assert.doesNotMatch(site.saveWatch.describe(),/sensitive/);
  site.saveWatch.stop();
  assert.deepEqual(page.eventNames(),[]);
});

test('Lost submit evidence survives repeated checks, blocks duplicate Add and survives a JSON backup', async t => {
  const {f}=await example(), site=new FakeSite(f), journal=new Journal(':memory:');
  t.after(()=>journal.db.close());
  site.confirmSave=false;
  site.submitHook=async()=>{throw Error('Lost response after Add');};
  site.verify=async()=>({verified:false,detail:'Missing reminder. Order page POST observed (HTTP 503).'});
  const engine=new Engine(site,journal,async()=>{},()=>NOW);
  const rows=await engine.preview('ground');
  await engine.apply(rows,[{id:rows[0].id}]);
  const first=journal.all()[0];
  assert.match(first.firstIssue,/Lost response after Add.*Missing reminder.*503/);
  await engine.recheck(first.key);
  await engine.recheck(first.key);
  const after=validateRecord(journal.read(first.key));
  assert.equal(after.firstIssue,first.detail);
  assert.notEqual(after.detail,first.detail);
  assert.ok(blocked([after],first.before));
  assert.equal(site.clicks,1);
});

test('Automatic Online drafts follow repeated date and time changes without rewriting manual or Excel wording', async () => {
  const {plan}=await example('sla');
  const target=parseTime('09/27/2026 04:15 PM');
  const updated=retimeDraft(plan,null,target);
  assert.equal(updated,commentFor({...plan,target}));
  assert.match(updated,/09\/27\/2026 at 4:15 PM Eastern/);
  assert.equal(retimeDraft(plan,{target,comment:updated,source:'manual'},plan.target),plan.comment);
  for (const source of ['manual','excel',undefined]) {
    assert.equal(retimeDraft(plan,{target:plan.target,comment:'Exact operator wording',source},target),'Exact operator wording');
  }
  assert.equal(retimeDraft(plan,{target:plan.target,comment:plan.comment,source:'excel'},target),plan.comment);
  assert.ok(staleDeadlineText(plan,target,plan.comment));
  assert.ok(!staleDeadlineText(plan,target,updated));
  assert.ok(!staleDeadlineText(plan,target,'Manual wording'));
});

test('SLA display does not move the Ground 5 PM default, change the approved 4 PM or replace its standard wording', async () => {
  const {plan,f}=await example();
  const sla=parseTime('09/29/2026 01:00 PM');
  const edited=reviewETA(plan,{date:'2026-09-29',time:'16:00',comment:plan.comment},{reviewer:f.account,source:'manual',now:NOW});
  assert.equal(exceededSLA(plan,plan.target),sla);
  assert.equal(exceededSLA(plan,edited.target),sla);
  assert.equal(exceededSLA(plan,sla),null);
  assert.equal(exceededSLA(plan,sla-60000),null);
  assert.equal(exceededSLA({workflow:{sla:'unknown'}},edited.target),null);
  assert.equal(retimeDraft(plan,null,edited.target),plan.comment);
  assert.equal(plan.target,sla+4*3600000);
  assert.equal(edited.target,sla+3*3600000);
});
