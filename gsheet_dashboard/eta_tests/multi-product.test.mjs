import test from 'node:test';
import assert from 'node:assert/strict';
import { Engine } from '../eta/lib/engine.js';
import { orderKey, related } from '../eta/lib/rules.js';
import { fixture, FakeJournal, FakeSite, NOW } from './fixtures.mjs';

async function setup(mode = 'ground') {
  const site = new FakeSite(await fixture(mode)), journal = new FakeJournal(), events = [];
  for (let i = 2; i <= 3; i++) {
    const product = 'Product ' + i, order = { ...site.order, product };
    order.key = await orderKey(order); site.orders.push(order);
    const workflow = { ...site.snapshot.workflows[0], product, external_id: 'P-' + i, alarm_id: 'alarm' + i, alarm_action: `openReminder('wf${i}')`, public_id: 'wf' + i };
    site.snapshot.workflows.push(workflow);
    if (mode === 'sla') site.snapshot.reminders.push({ ...site.snapshot.reminders[0], related: related(workflow), edit_id: 'edit' + i });
  }
  const engine = new Engine(site, journal, async e => events.push(structuredClone(e)), () => NOW);
  return { site, journal, events, engine };
}

test('Ground fills every blank product on one order in one run, preserving earlier saves', async () => {
  const { engine, site, journal, events } = await setup();
  await engine.fillGround();
  assert.equal(site.clicks, 3); assert.equal(site.opens, 4);
  assert.equal(journal.records.filter(r => r.status === 'saved').length, 3);
  assert.equal(new Set(journal.records.map(r => r.before.related)).size, 3);
  assert.deepEqual(journal.records.map(r => r.before.reminders_before.length), [0, 1, 2]);
  assert.ok(site.orders.every(o => o.eta_comment && o.eta_due));
  assert.equal(events.filter(e => e.result?.status === 'Saved').length, 3);
  await engine.fillGround(); assert.equal(site.clicks, 3);
});

test('All Orders revises every due product on a shared order exactly once', async () => {
  const { engine, site, journal } = await setup('sla');
  const baseline = structuredClone(site.snapshot.reminders);
  await engine.updateDue('sla');
  assert.equal(site.clicks, 3); assert.equal(site.snapshot.reminders.length, 6);
  assert.deepEqual(site.snapshot.reminders.slice(0, 3), baseline);
  assert.deepEqual(journal.records.map(r => r.before.reminders_before.length), [3, 4, 5]);
  await engine.updateDue('sla'); assert.equal(site.clicks, 3);
});

test('an external reminder added between sibling saves invalidates remaining approvals', async () => {
  const { engine, site, events } = await setup();
  site.inspectHook = () => { if (site.opens === 3) site.snapshot.reminders.push({ due: '10/01/2026 05:00 PM', description: '(ETA) A different operator changed this order', related: related(site.snapshot.workflows[2]) }); };
  await engine.fillGround();
  assert.equal(site.clicks, 1);
  assert.equal(events.filter(e => e.result?.status === 'Needs review').length, 2);
});

test('changed sibling product or notes cannot be rebased after the first verified save', async () => {
  for (const mutate of [
    s => { s.snapshot.workflows[1].alarm_action = 'changed()'; },
    s => { s.snapshot.reminders[1].description = '(ETA) Revised by another operator'; },
    s => { s.snapshot.notes.push({ timestamp: '2026-09-23 09:00', text: 'Search issue resolved.' }); }
  ]) {
    const { engine, site, events } = await setup('sla');
    site.inspectHook = () => { if (site.opens === 3) mutate(site); };
    await engine.updateDue('sla');
    assert.ok(events.some(e => e.result?.id === site.orders[1].key && e.result.status === 'Needs review'));
    assert.ok(!site.orders[1].eta_due);
  }
});

test('Shared-order uncertainty is reconciled without duplicate saves; sibling baselines still require review', async () => {
  const { engine, site, journal } = await setup(); site.verify = async () => false;
  await engine.fillGround();
  assert.equal(site.clicks, 1); assert.equal(journal.records[0].status, 'saved');
  assert.equal(engine.runLog.records[0].status, 'Updated');
  const rows = await engine.preview('ground');
  assert.equal(rows.filter(r => r.plan).length, 2); assert.equal(site.clicks, 1);
});

test('single-order refresh permits other products but blocks aliases of the same destination', async () => {
  const { engine } = await setup(), rows = await engine.preview('ground');
  const refreshed = await engine.refreshOrder('ground', rows[1], 'Tester', rows);
  assert.equal(refreshed.status, 'Proposed');
  const duplicate = { ...rows[2], plan: rows[1].plan };
  const blocked = await engine.refreshOrder('ground', rows[1], 'Tester', [rows[0], rows[1], duplicate]);
  assert.equal(blocked.status, 'Needs review'); assert.match(blocked.detail, /same product/);
});

test('countdown ticks between duplicate queue rows do not hide an otherwise valid blank', async () => {
  const site = new FakeSite(await fixture('ground')), journal = new FakeJournal();
  site.orders.push({ ...site.order, sla_expiration: '-1d 1m' });
  const engine = new Engine(site, journal, async () => {}, () => NOW), rows = await engine.preview('ground');
  assert.equal(rows.length, 1); assert.equal(rows[0].status, 'Proposed');
  await engine.apply(rows, [{ id: rows[0].id }]); assert.equal(site.clicks, 1);
});

test('conflicting queue aliases of one product both require review before any write', async () => {
  const { engine, site, events } = await setup();
  site.orders = [site.orders[0], { ...site.orders[0], product: 'Full Tit..', client: 'OTHER' }];
  site.orders[1].key = await orderKey(site.orders[1]);
  await engine.fillGround(); assert.equal(site.clicks, 0);
  const rows = await engine.preview('ground');
  assert.ok(rows.every(r => r.status === 'Needs review' && !r.plan));
  assert.ok(events.some(e => e.row?.id === rows[0].id && !e.row.plan && e.row.status === 'Needs review'));
  const refreshed = await engine.refreshOrder('ground', rows[0], 'Tester', rows);
  assert.equal(refreshed.status, 'Needs review'); assert.equal(refreshed.plan, null);
});

test('confirming an earlier Ground save releases other blank products in the same run without replaying it', async () => {
  const { engine, site, journal } = await setup();
  const verify = site.verify.bind(site); site.verify = async () => false;
  await engine.fillGround();
  assert.equal(site.clicks, 1);
  site.verify = verify;
  await engine.fillGround();
  assert.equal(site.clicks, 3); assert.equal(journal.records.length, 3);
  assert.ok(journal.records.every(r => r.status === 'saved'));
  assert.ok(site.orders.every(o => o.eta_comment));
});
