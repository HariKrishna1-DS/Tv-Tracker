import test from 'node:test';
import assert from 'node:assert/strict';
import { Engine, Stopped } from '../eta/lib/engine.js';
import { fixture, FakeSite, FakeJournal, NOW } from './fixtures.mjs';
import { reviewETA, orderKey } from '../eta/lib/rules.js';
import { etaFields } from '../eta/lib/eta.js';

// Deterministic repeated fault injection, using the real rules/engine/journal
// interface with synthetic site data. This is not a live-site load test.
test('480 approval cycles: exact edited values, forbidden status changes, save uncertainty and duplicate protection', async () => {
  const faults = ['none', 'lost-ack', 'lost-verification', 'prepare', 'workflow-suspended', 'another-operator', 'reserve', 'stop'];
  let cycles = 0, expectedSaves = 0;
  for (const mode of ['ground', 'sla']) for (const status of ['Available', 'In Progress', 'Task Suspended']) for (const fault of faults) for (let iteration = 0; iteration < 10; iteration++) {
    const input = await fixture(mode); input.order.task_status = status;
    const site = new FakeSite(input), journal = new FakeJournal(), engine = new Engine(site, journal, async () => {}, () => NOW);
    const rows = await engine.preview(mode); assert.equal(rows[0].status, 'Proposed', `${mode}/${status}/${fault}`);
    const row = rows[0], time = iteration % 2 ? '14:30' : '17:00';
    row.plan = reviewETA(row.plan, { date: etaFields(row.plan.target).date, time, comment: `Approved ${mode} comment ${iteration}. Exact wording.` }, { reviewer: input.account, now: NOW, source: iteration % 2 ? 'excel' : 'manual' });
    const expected = row.plan;
    if (fault === 'lost-ack') site.submitHook = () => { throw new Error('Synthetic lost acknowledgement'); };
    if (fault === 'lost-verification') site.verify = async () => { throw new Error('Synthetic read failure'); };
    if (fault === 'prepare') site.prepareHook = () => { throw new Error('Synthetic unready form'); };
    if (fault === 'workflow-suspended') site.prepareHook = () => { site.order.task_status = 'Workflow Suspended'; };
    if (fault === 'another-operator') site.prepareHook = () => { site.order.eta_comment = 'Changed by another operator'; };
    if (fault === 'reserve') journal.reserve = async () => { throw new Error('Synthetic disk failure'); };
    if (fault === 'stop') site.prepareHook = () => { engine.stopping = true; };
    const approved = [{ id: row.id }];
    try { await engine.apply(rows, approved); assert(!['reserve', 'stop'].includes(fault)); }
    catch (error) { assert(fault === 'reserve' || fault === 'stop' && error instanceof Stopped, error.stack); }
    const saved = ['none', 'lost-ack', 'lost-verification'].includes(fault);
    assert.equal(site.clicks, Number(saved));
    if (saved) {
      expectedSaves++;
      assert.equal(site.order.eta_comment, expected.comment);
      assert.equal(site.order.eta_due, etaFields(expected.target).input.replace(/ (\d):/, ' 0$1:'));
      assert.equal(journal.records[0].status, fault === 'lost-verification' ? 'uncertain' : 'saved');
      await engine.apply(rows, approved); assert.equal(site.clicks, 1, 'Replayed approval must not submit again');
    } else assert.equal(site.cancelled, true);
    assert.equal(site.snapshot.workflows[0].arrival, input.snapshot.workflows[0].arrival);
    assert.equal(site.snapshot.workflows[0].sla, input.snapshot.workflows[0].sla);
    assert.deepEqual(site.snapshot.reminders.slice(0, input.snapshot.reminders.length), input.snapshot.reminders);
    cycles++;
  }
  assert.equal(cycles, 480); assert.equal(expectedSaves, 180);
});

test('A 1200-product preview never opens Workflow Suspended products or healthy Online deadlines', async () => {
  const f = await fixture('sla'), site = new FakeSite(f), journal = new FakeJournal(), snapshots = new Map(), opened = [];
  site.orders = [];
  for (let i = 0; i < 1200; i++) {
    const order = { ...f.order, number: `TPS-STRESS-${i}`, url: `https://tv.datatracetitle.com/OrderOverview.aspx?PublicOrderId=00000000-0000-0000-0000-${String(i).padStart(12, '0')}` };
    if (i % 4 === 0) order.task_status = 'Workflow Suspended';
    if (i % 4 === 1) Object.assign(order, { sla_red: false, eta_red: false, sla_expiration: '4h 0m', eta_due: '' });
    if (i % 4 === 2) order.task_status = 'Task Suspended';
    order.key = await orderKey(order); site.orders.push(order); snapshots.set(order.key, structuredClone(f.snapshot));
  }
  site.inspect = async order => { assert.notEqual(order.task_status, 'Workflow Suspended'); assert(order.sla_red); opened.push(order.key); return structuredClone(snapshots.get(order.key)); };
  const engine = new Engine(site, journal, async () => {}, () => NOW);
  const rows = await engine.preview('sla');
  assert.equal(rows.length, 1200); assert.equal(opened.length, 600); assert.equal(new Set(opened).size, 600);
  assert.equal(rows.filter(row => row.status === 'Proposed').length, 600);
  assert.equal(site.clicks, 0);
});
