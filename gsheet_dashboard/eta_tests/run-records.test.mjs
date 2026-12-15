import { Site } from '../eta/lib/site.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Engine } from '../eta/lib/engine.js';
import { createRun, runCounts, acceptAttempt } from '../eta/lib/run-records.js';
import { fixture, FakeSite, FakeJournal, NOW } from './fixtures.mjs';
import { makePlan, dateText, parts, orderKey } from '../eta/lib/rules.js';
test('A and C save, B remains uncertain: identities and summaries remain exact; late A response ignored', async () => {
  const f = await fixture('ground'), site = new FakeSite(f), snapshots = new Map();
  site.orders = [];
  for (const [i, name] of ['A','B','C'].entries()) { const order = { ...f.order, number: 'TPS-' + name, url: f.order.url.replace('11111111-', `${i+2}${i+2}${i+2}${i+2}${i+2}${i+2}${i+2}${i+2}-`) }; order.key = await orderKey(order); site.orders.push(order); snapshots.set(order.key, structuredClone(f.snapshot)); }
  site.inspect = async order => structuredClone(snapshots.get(order.key));
  const prepare = site.prepare.bind(site); site.prepare = async (plan, snap) => { site.snapshot = snapshots.get(plan.order.key); await prepare(plan, snap); };
  site.verify = async plan => plan.order.number !== 'TPS-B';
  const journal = new FakeJournal(), engine = new Engine(site, journal, async () => {}, () => NOW), rows = await engine.preview('ground');
  await engine.apply(rows, rows.map(r => ({id:r.id})));
  assert.deepEqual(engine.runLog.records.map(r => [r.orderNo,r.status]), [['TPS-A','Updated'],['TPS-B','Failed'],['TPS-C','Updated']]);
  assert.equal(runCounts(engine.runLog).filled, 2); assert.equal(runCounts(engine.runLog).failed,0); assert.equal(runCounts(engine.runLog).uncertain,1);
  assert.equal(acceptAttempt(engine.runLog.records[1], {orderNo:'TPS-A',productKey:rows[0].id,attemptId:engine.runLog.records[0].attemptId}),false);
  assert.equal(site.clicks,3); assert.equal(journal.records[1].status,'uncertain');
});
test('Stop leaves unprocessed products Pending, never Skipped', async () => {
 const run=createRun([{order:{key:'a',number:'A'},workflow:{product:'Title'}},{order:{key:'b',number:'B'},workflow:{product:'Title'}}]); run.records[0].status='Updated'; assert.deepEqual(runCounts(run),{total:2,filled:1,skipped:0,failed:0,pending:1,uncertain:0,confirmation:0});
});

test('Previously updated records needing a read-only follow-up count confirmation without duplicating outcomes', () => {
  const run = createRun([{ order: { key: 'a', number: 'A' }, workflow: { product: 'Title' } }, { order: { key: 'b', number: 'B' }, workflow: { product: 'Title' } }]);
  Object.assign(run.records[0], { status: 'Updated', verificationPending: true, queuePending: false, mayHaveSubmitted: false });
  Object.assign(run.records[1], { status: 'Updated', verificationPending: true, queuePending: true });
  assert.deepEqual(runCounts(run), { total: 2, filled: 0, skipped: 0, failed: 0, pending: 0, uncertain: 2, confirmation: 2 });
  run.records[0].verificationPending = false;
  assert.equal(runCounts(run).confirmation, 1);
});


test('Pause holds the next product; Stop preserves it as Pending without submitting', async () => {
  const f = await fixture('ground'), site = new FakeSite(f), engine = new Engine(site, new FakeJournal(), async () => {}, () => NOW);
  const rows = await engine.preview('ground'); engine.paused = true;
  const running = engine.apply(rows, rows.map(r => ({id:r.id})));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(site.clicks, 0); assert.equal(engine.runLog.records[0].status, 'Pending');
  engine.stopping = true; await assert.rejects(running, /Stopped/);
  assert.equal(runCounts(engine.runLog).pending, 1); assert.equal(runCounts(engine.runLog).skipped, 0);
});

test('Resume completes the approved product exactly once', async () => {
  const f = await fixture('ground'), site = new FakeSite(f), engine = new Engine(site, new FakeJournal(), async () => {}, () => NOW);
  const rows = await engine.preview('ground'); engine.paused = true;
  const running = engine.apply(rows, rows.map(r => ({id:r.id})));
  await new Promise(resolve => setTimeout(resolve, 20)); assert.equal(site.clicks, 0);
  engine.paused = false; await running;
  assert.equal(site.clicks, 1); assert.equal(runCounts(engine.runLog).filled, 1);
});


test('Friday keeps Ground client dates while Online blank and filled red NJ defaults retain five/two weekdays', async () => {
  const now = Date.parse('2026-09-25T12:00:00-04:00');
  for (const [mode, blank, expected] of [['sla',false,'09/29/2026'],['sla',true,'10/02/2026'],['ground',true,'09/29/2026'],['ground',false,'09/29/2026']]) {
    const f = await fixture(blank ? 'ground' : 'sla'); f.order.mode = mode === 'ground' ? 'Ground' : 'Online';
    const plan = await makePlan(mode,f.order,f.snapshot,f.account,now);
    assert.equal(dateText(plan.target),expected); assert.equal(parts(plan.target).hour,17);
  }
});

test('Preparation retries transient readiness up to three times only after cancellation, never Add', async () => {
  const f = await fixture('ground'), plan = await makePlan('ground',f.order,f.snapshot,f.account,NOW), site = new Site(); let prepares=0, cancels=0;
  site.detailTab=1; site.inspect=async()=>structuredClone(f.snapshot);
  site.call=async (_tab,command)=> { if(command==='cancel') {cancels++;return true;} assert.equal(command,'prepare'); if(++prepares<3) throw new Error('The form did not open'); return true; };
  assert.equal(await site.prepare(plan,f.snapshot),true); assert.equal(prepares,3); assert.equal(cancels,2);
  site.call=async()=>{throw new Error('Wrong order page');}; await assert.rejects(site.prepare(plan,f.snapshot),/Wrong order/);
});
