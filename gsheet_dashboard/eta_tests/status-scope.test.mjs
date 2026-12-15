import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyTaskStatus, canProcessTaskStatus } from '../eta/lib/status.js';
import { Engine } from '../eta/lib/engine.js';
import { Site } from '../eta/lib/site.js';
import { makePlan, queueEligibility, dateText } from '../eta/lib/rules.js';
import { fixture, FakeJournal, FakeSite, NOW } from './fixtures.mjs';

async function setup(mode = 'sla') {
  const site = new FakeSite(await fixture(mode)), journal = new FakeJournal(), events = [];
  const engine = new Engine(site, journal, async event => events.push(structuredClone(event)), () => NOW);
  return { site, journal, events, engine };
}

test('Online status allowlist distinguishes Task Suspended from Workflow Suspended exactly', () => {
  for (const status of ['In Progress', 'Available', 'Online / Available', 'online/available', ' Task   Suspended ']) assert.equal(classifyTaskStatus(status).process, true, status);
  for (const status of ['', 'Active', 'Suspended', 'Completed', 'Cancelled', 'Workflow Suspended', 'In Progress - Pending']) assert.equal(classifyTaskStatus(status).process, false, status);
  assert.equal(classifyTaskStatus(' workflow suspended ').countOnly, true);
  assert.equal(classifyTaskStatus('Task Suspended').countOnly, false);
  assert.equal(canProcessTaskStatus('Active', 'ground', false), true);
  assert.equal(canProcessTaskStatus('Unknown legacy status', 'ground', true), true);
  assert.equal(canProcessTaskStatus('Workflow Suspended', 'ground', true), false);
});

test('Online red-status counters deduplicate product rows and never inspect ignored or Workflow Suspended orders', async () => {
  const { site, events, engine } = await setup();
  site.orders = ['In Progress', 'Online / Available', 'Task Suspended', 'Workflow Suspended', 'Active', 'Completed'].map((task_status, index) => ({ ...site.order, key: String(index), number: `TPS-TEST-${index}`, url: site.order.url + '&test=' + index, task_status }));
  site.orders.push(structuredClone(site.orders[0]));
  const rows = await engine.preview('sla'), stats = events.at(-1).stats;
  assert.equal(site.opens, 3); assert.equal(site.clicks, 0);
  assert.equal(rows.length, 6); assert.equal(rows.filter(row => row.plan).length, 3);
  assert.deepEqual(stats.statusBreakdown, { redTotal: 6, inProgress: 1, available: 1, taskSuspended: 1, workflowSuspended: 1, redWorkflowSuspended: 1, ignored: 2, willUpdate: 3 });
  assert.equal(rows[3].candidate, false); assert.equal(rows[3].status_count_only, true); assert.equal(rows[3].plan, null);
});

test('Workflow Suspended is count-only even with a blank Ground comment, pending history or qualifying two-hour deadline', async () => {
  for (const mode of ['ground', 'sla']) {
    const { site, events, journal, engine } = await setup(mode);
    Object.assign(site.orders[0], { task_status: 'Workflow Suspended', sla_red: false, eta_red: false, sla_expiration: mode === 'ground' ? '6d 0m' : '1h 0m' });
    journal.records.push({ key: 'old', order_key: site.order.key, account: site.account, status: 'uncertain' });
    const rows = await engine.preview(mode);
    assert.equal(rows[0].status_count_only, true); assert.equal(rows[0].pending_key, undefined);
    assert.equal(rows[0].candidate, false); assert.equal(site.opens, 0); assert.equal(site.clicks, 0);
    assert.equal(events.at(-1).stats.statusBreakdown.workflowSuspended, 1);
    assert.equal(events.at(-1).stats.statusBreakdown.redWorkflowSuspended, 0);
    await assert.rejects(() => makePlan(mode, site.order, site.snapshot, site.account, NOW), /Workflow Suspended/);
  }
});

test('Both workspaces exclude other modes and unknown modes before any detail navigation', async () => {
  for (const mode of ['ground', 'sla']) {
    const { site, events, engine } = await setup(mode);
    site.orders.push({ ...site.order, key: 'other', mode: mode === 'ground' ? 'Online' : 'Ground' }, { ...site.order, key: 'unknown', mode: 'Unknown' });
    const rows = await engine.preview(mode);
    assert.equal(rows.length, 1); assert.equal(site.opens, 1);
    assert.equal(events.at(-1).stats.rawTotal, 3); assert.equal(events.at(-1).stats.scopeTotal, 1); assert.equal(events.at(-1).stats.otherModeTotal, 2);
    assert.equal(queueEligibility(mode, site.orders[1], NOW).candidate, false);
    assert.equal(queueEligibility(mode, site.orders[2], NOW).candidate, false);
  }
});

test('Workflow Suspended appearing in a duplicate always blocks the entire product without inspection', async () => {
  const { site, engine, events } = await setup();
  site.orders.push({ ...site.order, task_status: 'Workflow Suspended' });
  const rows = await engine.preview('sla');
  assert.equal(rows.length, 1); assert.equal(rows[0].task_status_group, 'workflow_suspended');
  assert.equal(site.opens, 0); assert.equal(rows[0].plan, null);
  assert.equal(events.at(-1).stats.statusBreakdown.workflowSuspended, 1);
});

test('An order becoming Workflow Suspended after preview is skipped before inspection, preparation or reservation', async () => {
  const { site, journal, engine, events } = await setup(), rows = await engine.preview('sla'), opens = site.opens;
  site.orders[0].task_status = 'Workflow Suspended';
  await engine.apply(rows, [{ id: rows[0].id }]);
  assert.equal(site.opens, opens); assert.equal(site.plan, undefined); assert.equal(site.clicks, 0); assert.equal(journal.records.length, 0);
  assert.deepEqual(events.at(-1).runSummary, { filled: 0, skipped: 1, failed: 0, total: 1, pending: 0, uncertain: 0, confirmation: 0 });
  assert.equal(events.findLast(e => e.result).result.status, 'Skipped');
});

test('A status change while the form is preparing cancels it and releases the reservation without submission in both modes', async () => {
  for (const mode of ['ground', 'sla']) {
    const { site, journal, engine, events } = await setup(mode), rows = await engine.preview(mode);
    site.prepareHook = () => { site.orders[0].task_status = 'Workflow Suspended'; };
    await engine.apply(rows, [{ id: rows[0].id }]);
    assert.equal(site.cancelled, true); assert.equal(site.clicks, 0); assert.equal(journal.records.length, 1); assert.equal(journal.records[0].status, 'not_submitted');
    assert.deepEqual(events.at(-1).runSummary, { filled: 0, skipped: 1, failed: 0, total: 1, pending: 0, uncertain: 0, confirmation: 0 });
  }
});

test('A changed allowed status still invalidates approval and later non-processable statuses cannot be submitted', async () => {
  for (const status of ['In Progress', 'Active', 'Completed']) {
    const { site, journal, engine } = await setup(), rows = await engine.preview('sla');
    site.prepareHook = () => { site.orders[0].task_status = status; };
    await engine.apply(rows, [{ id: rows[0].id }]);
    assert.equal(site.clicks, 0); assert.equal(journal.records.length, 1); assert.equal(journal.records[0].status, 'not_submitted');
  }
});

test('Run summaries report this run only, separating unconfirmed saves from known failures', async () => {
  for (const outcome of ['saved', 'failed']) {
    const { site, journal, engine, events } = await setup(), rows = await engine.preview('sla');
    if (outcome === 'failed') site.confirmSave = false;
    if (outcome === 'failed') await engine.apply(rows, [{ id: rows[0].id }]);
    else await engine.apply(rows, [{ id: rows[0].id }]);
    assert.deepEqual(events.at(-1).runSummary, { filled: outcome === 'saved' ? 1 : 0, skipped: 0, failed: 0, total: 1, pending: 0, uncertain: outcome === 'failed' ? 1 : 0, confirmation: outcome === 'failed' ? 1 : 0 });
    assert.equal(journal.records.length, 1);
  }
});

test('An audit storage failure counts as failed and never submits the prepared form', async () => {
  const { site, journal, engine, events } = await setup(), rows = await engine.preview('sla');
  journal.reserve = async () => { throw new Error('Storage unavailable'); };
  await assert.rejects(() => engine.apply(rows, [{ id: rows[0].id }]), /Storage unavailable/);
  assert.equal(site.clicks, 0); assert.equal(site.cancelled, true);
  assert.deepEqual(events.at(-1).runSummary, { filled: 0, skipped: 0, failed: 1, total: 1, pending: 0, uncertain: 0, confirmation: 0 });
});

test('Site refuses direct inspect, prepare and submit calls for Workflow Suspended before browser commands', async () => {
  const f = await fixture('ground'), site = new Site(); f.order.task_status = 'Workflow Suspended';
  site.call = async () => { throw new Error('Browser command must not run'); };
  site.tab = async () => { throw new Error('Browser navigation must not run'); };
  await assert.rejects(() => site.inspect(f.order, f.account, 'ground'), /Workflow Suspended/);
  await assert.rejects(() => site.prepare({ mode: 'ground', order: f.order }, f.snapshot), /Workflow Suspended/);
  site.prepared = { mode: 'ground', order: f.order };
  assert.equal((await site.submit()).not_submitted, true);
});

test('Read-only verification of legacy All Orders Ground saves uses the Ground queue', async () => {
  const f = await fixture('ground'), plan = await makePlan('ground', f.order, f.snapshot, f.account, NOW), site = new Site();
  plan.mode = 'sla'; const calls = [];
  site.queue = async (mode, finishSave) => { calls.push([mode, finishSave]); return { account: plan.account, orders: mode === 'ground' ? [{ ...plan.order, eta_comment: plan.comment, eta_due: dateText(plan.target) + ' 05:00 PM' }] : [] }; };
  assert.equal(await site.verifyQueueETA(plan), true);
  assert.deepEqual(calls, [['ground', true]]);
});
