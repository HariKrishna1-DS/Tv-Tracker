import { session } from '../eta/session.js';
session.ensureLogin = async () => {};
session.previewPages = async () => null;
session.page = async () => { throw Error('Unexpected browser access'); };
import test from 'node:test';
import assert from 'node:assert/strict';
import { Site } from '../eta/lib/site.js';
import { Engine } from '../eta/lib/engine.js';
import { dateText } from '../eta/lib/rules.js';
import { fixture, FakeJournal, NOW } from './fixtures.mjs';

// Exercise the actual queue parser and Site write/verification gates. Only the
// browser transport is replaced; no browser tab or live order is touched.
async function statusFlow(mode, status) {
  const source = await fixture(mode), site = new Site(), journal = new FakeJournal(), calls = [], events = [];
  source.order.task_status = status;
  source.snapshot.workflows[0].suspended = '09/22/2026 03:00 PM';
  site.generation = session.generation;
  site.previewReaders = () => null;
  site.slaQueue = 'https://tv.datatracetitle.com/Queues.aspx?qid=123';
  site.tab = async kind => { site[kind] = kind === 'queueTab' ? 1 : 2; return site[kind]; };
  const fields = [
    ['Order Number', 'number'], ['Product', 'product'], ['Arrival Time', 'arrival'], ['ETA Comments', 'eta_comment'],
    ['Online/ Ground', 'mode'], ['St', 'state'], ['County', 'county'], ['Client', 'client'],
    ['Task Status', 'task_status'], ['SLA Expiration', 'sla_expiration'], ['ETA', 'eta_due']
  ];
  site.call = async (id, command, args = {}) => {
    calls.push(command);
    if (command === 'queue') return {
      account: source.account, total: 1, headers: fields.map(([header]) => header),
      rows: [{ cells: fields.map(([, field]) => source.order[field]), href: source.order.url, sla_red: source.order.sla_red, eta_red: source.order.eta_red }]
    };
    if (command === 'inspect') return structuredClone(source.snapshot);
    if (command === 'prepare') { if (site.onPrepare) await site.onPrepare(); return true; }
    if (command === 'submit') {
      source.snapshot.reminders.push({ due: dateText(args.plan.target) + ' 05:00 PM', description: '(ETA) ' + args.plan.comment, related: args.plan.related });
      source.order.eta_due = dateText(args.plan.target) + ' 05:00 PM'; source.order.eta_comment = args.plan.comment;
      return { clicked: true };
    }
    if (command === 'save-state') return { reminders: structuredClone(source.snapshot.reminders), validation: '' };
    if (command === 'cancel') return true;
    throw new Error('Unexpected page command: ' + command);
  };
  const engine = new Engine(site, journal, async event => events.push(structuredClone(event)), () => NOW);
  return { source, site, journal, calls, events, engine };
}

test('Task Suspended passes Online queue parsing, preview, preparation, submit and saved verification', async () => {
  const { engine, journal, calls, source, events } = await statusFlow('sla', 'Task Suspended');
  const prior = structuredClone(source.snapshot.reminders), rows = await engine.preview('sla');
  assert.equal(rows[0].order.task_status, 'Task Suspended'); assert.equal(rows[0].task_status_group, 'task_suspended');
  assert.equal(rows[0].status, 'Proposed'); assert.equal(rows[0].status_count_only, false);
  assert.equal(events.at(-1).stats.statusBreakdown.taskSuspended, 1);
  await engine.apply(rows, [{ id: rows[0].id }]);
  assert.equal(calls.filter(command => command === 'prepare').length, 1);
  assert.equal(calls.filter(command => command === 'submit').length, 1);
  assert.equal(journal.records[0].status, 'saved');
  assert.deepEqual(source.snapshot.reminders.slice(0, prior.length), prior);
  assert.deepEqual(events.at(-1).runSummary, { filled: 1, skipped: 0, failed: 0, total: 1, pending: 0, uncertain: 0, confirmation: 0 });
  assert.equal((await engine.preview('sla'))[0].status, 'Already updated');
  assert.equal(calls.filter(command => command === 'submit').length, 1);
});

test('Ground Task Suspended blanks still receive the initial ETA through the actual Site guards', async () => {
  const { engine, journal, calls, source } = await statusFlow('ground', 'Task Suspended');
  await engine.fillGround();
  assert.equal(calls.filter(command => command === 'submit').length, 1);
  assert.equal(journal.records[0].status, 'saved');
  assert.match(source.order.eta_comment, /assigned to the abstractor/);
});

test('Workflow Suspended is counted without inspection, drafting or a write in either workflow', async () => {
  for (const mode of ['sla', 'ground']) {
    const { engine, journal, calls, events } = await statusFlow(mode, 'Workflow Suspended');
    const rows = await engine.preview(mode);
    assert.equal(rows[0].status_count_only, true); assert.equal(rows[0].plan, null); assert.equal(rows[0].candidate, false);
    assert.equal(events.at(-1).stats.statusBreakdown.workflowSuspended, 1);
    assert.deepEqual(calls, ['queue']); assert.equal(journal.records.length, 0);
  }
});

test('Task Suspended becoming Workflow Suspended while the form opens is cancelled and its unused reservation released', async () => {
  const { engine, site, journal, calls, source, events } = await statusFlow('sla', 'Task Suspended');
  const rows = await engine.preview('sla');
  site.onPrepare = () => { source.order.task_status = 'Workflow Suspended'; };
  await engine.apply(rows, [{ id: rows[0].id }]);
  assert.equal(calls.filter(command => command === 'prepare').length, 1);
  assert.ok(calls.includes('cancel')); assert.ok(!calls.includes('submit')); assert.equal(journal.records.length, 1); assert.equal(journal.records[0].status, 'not_submitted');
  assert.deepEqual(events.at(-1).runSummary, { filled: 0, skipped: 1, failed: 0, total: 1, pending: 0, uncertain: 0, confirmation: 0 });
  assert.match(events.find(event => event.result).result.detail, /Workflow Suspended/);
});

test('Task Suspended retains the existing timer window and does not overwrite a healthy current ETA', async () => {
  const { engine, source, calls } = await statusFlow('sla', 'Task Suspended');
  source.order.eta_due = '09/29/2026 05:00 PM';
  source.order.eta_red = false;
  const rows = await engine.preview('sla');
  assert.equal(rows[0].status, 'Already updated'); assert.equal(rows[0].plan, null); assert.deepEqual(calls, ['queue']);
});
