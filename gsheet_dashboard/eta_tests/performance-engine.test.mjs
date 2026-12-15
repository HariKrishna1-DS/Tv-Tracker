import { session } from '../eta/session.js';
session.ensureLogin = async () => {};
session.previewPages = async () => null;
session.page = async () => { throw Error('Unexpected browser access'); };
import test from 'node:test';
import assert from 'node:assert/strict';
import { Engine, Stopped } from '../eta/lib/engine.js';
import { Site } from '../eta/lib/site.js';
import { blocked } from '../eta/lib/journal.js';
import { Review, makePlan, orderKey, related } from '../eta/lib/rules.js';
import { fixture, FakeJournal, FakeSite, NOW } from './fixtures.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(check) { for (let i = 0; i < 100; i++) { if (check()) return; await tick(); } throw new Error('Synthetic preview did not reach the expected boundary.'); }
async function sources(count = 5, mode = 'ground') {
  const base = await fixture(mode), values = [];
  for (let i = 0; i < count; i++) {
    const value = structuredClone(base);
    Object.assign(value.order, { number: 'TPS-PERF-' + i, url: `https://tv.datatracetitle.com/OrderOverview.aspx?PublicOrderId=00000000-0000-0000-0000-${String(i).padStart(12, '0')}` });
    value.order.key = await orderKey(value.order); values.push(value);
  }
  return values;
}
async function poolHarness(run, { count = 5, mode = 'ground', read = async (_value, _index) => {} } = {}) {
  const previous = session.page, values = await sources(count, mode), orders = values.map(value => value.order), events = [], reads = [], created = [], removed = [], tabs = new Map();
  const journal = new FakeJournal(); let nextId = 100, active = 0, peak = 0;
  const originalForm = { marker: 'untouched prepared form' }, site = new Site(); site.prepared = originalForm; site.detailTab = 77; site.queueTab = 78;
  tabs.set(77, { id: 77, url: values[0].order.url, status: 'complete' }); tabs.set(78, { id: 78, url: 'https://tv.datatracetitle.com/Queues.aspx?qid=24003', status: 'complete' });
  session.page = async () => {
    const id = nextId++;
    const tab = { id, isClosed:()=>!tabs.has(id), goto:async url=>{tab.target=url;},
      url:()=>tab.target, close:async()=>{removed.push(id); tabs.delete(id);} };
    created.push(tab); tabs.set(id,tab);
    return tab;
  };
  site.queue = async () => ({ account: values[0].account, orders: structuredClone(orders), rawTotal: orders.length });
  site.call = async ({id}, command, args) => {
    assert.equal(command, 'inspect', 'preview readers never prepare or submit');
    assert.equal(args.account, values[0].account); assert.equal(args.mode, mode); assert.equal(tabs.get(id).url(), args.order.url);
    const value = values.find(item => item.order.url === args.order.url); assert.ok(value);
    const index = values.indexOf(value); reads.push({ index, id, order: structuredClone(args.order) }); active++; peak = Math.max(peak, active);
    try { await read(value, index, reads.length); return structuredClone(value.snapshot); }
    finally { active--; }
  };
  const engine = new Engine(site, journal, async event => events.push(structuredClone(event)), () => NOW);
  try { return await run({ engine, site, journal, values, orders, events, reads, created, removed, tabs, originalForm, peak: () => peak }); }
  finally { session.page = previous; }
}

test('bounded preview reads overlap two orders while results retain queue order and only owned tabs close', async () => {
  const gates = new Map();
  await poolHarness(async h => {
    const running = h.engine.preview('ground'); await until(() => h.reads.length === 2);
    assert.equal(h.peak(), 2); assert.equal(h.created.length, 2); assert.ok(h.created.every(tab => tab.id >= 100));
    gates.get(1)(); await tick(); await tick();
    assert.equal(h.reads.length, 2, 'completed lookahead does not open an unbounded batch');
    assert.equal(h.events.filter(event => event.row).length, 0, 'later completion does not reorder results');
    gates.get(0)(); const rows = await running;
    assert.equal(rows.length, 5); assert.ok(rows.every(row => row.status === 'Proposed'));
    assert.deepEqual(h.events.filter(event => event.row).map(event => event.row.id), h.orders.map(order => order.key));
    assert.equal(h.reads.length, 5); assert.equal(new Set(h.reads.map(read => read.order.key)).size, 5);
    assert.equal(h.peak(), 2); assert.deepEqual(h.removed.sort(), h.created.map(tab => tab.id).sort());
    assert.equal(h.site.detailTab, 77); assert.equal(h.site.queueTab, 78); assert.equal(h.site.prepared, h.originalForm);
    assert.ok(h.tabs.has(77) && h.tabs.has(78));
  }, { read: async (_value, index) => { if (index < 2) await new Promise(resolve => gates.set(index, resolve)); } });
});

test('preview read scope excludes pending, forbidden, malformed and disagreeing rows and shares sibling snapshots', async () => {
  await poolHarness(async h => {
    const sibling = { ...h.orders[0], product: 'Current Owner' }; sibling.key = await orderKey(sibling);
    h.values[0].snapshot.workflows.push({ ...h.values[0].snapshot.workflows[0], product: sibling.product, external_id: 'P-002', alarm_id: 'alarm2' }); h.orders.push(sibling);
    Object.assign(h.orders[2], { task_status: 'Workflow Suspended' });
    h.orders[3].issue = 'Unreadable arrival';
    h.journal.records.push({ key: 'pending-product', account: h.values[0].account, order_key: h.orders[4].key, status: 'uncertain' });
    const conflicting = { ...h.orders[3], client: 'CHANGED', issue: undefined }; h.orders.push(conflicting);
    const rows = await h.engine.preview('ground');
    assert.deepEqual(h.reads.map(read => read.index), [0, 1]);
    assert.equal(rows.find(row => row.id === sibling.key).status, 'Proposed');
    assert.equal(rows.find(row => row.id === h.orders[4].key).pending_key, 'pending-product');
    assert.equal(rows.find(row => row.id === h.orders[2].key).status, 'Excluded');
    assert.equal(rows.find(row => row.id === h.orders[3].key).status, 'Needs review');
    assert.equal(h.events.at(-1).stats.opened, 2); assert.equal(h.events.at(-1).stats.statusBreakdown.willUpdate, 3);
    assert.equal(h.removed.length, 2);
  });
});

test('a failed read remains one product failure, independent reads finish and owned tabs close', async () => {
  await poolHarness(async h => {
    const rows = await h.engine.preview('ground');
    assert.equal(rows[0].status, 'Needs review'); assert.match(rows[0].detail, /synthetic account changed/);
    assert.ok(rows.slice(1).every(row => row.status === 'Proposed'));
    assert.equal(h.reads.filter(read => read.index === 0).length, 1, 'identity failure is not retried');
    assert.equal(h.reads.length, 5); assert.equal(h.removed.length, 2);
  }, { read: async (_value, index) => { if (!index) throw new Review('The synthetic account changed.'); } });
});

test('Stop settles in-flight read results, schedules no later orders and closes both preview tabs', async () => {
  const gates = [];
  await poolHarness(async h => {
    const running = h.engine.preview('ground'); await until(() => h.reads.length === 2);
    h.engine.stopping = true; for (const resolve of gates) resolve();
    await assert.rejects(running, Stopped);
    assert.equal(h.reads.length, 2); assert.equal(h.removed.length, 2); assert.equal(h.site.prepared, h.originalForm);
    assert.ok(h.tabs.has(77) && h.tabs.has(78));
  }, { read: async () => new Promise(resolve => gates.push(resolve)) });
});

test('unchanged Online previews reuse the existing bounded cache without creating new read tabs', async () => {
  await poolHarness(async h => {
    await h.engine.preview('sla'); const initialReads = h.reads.length, initialTabs = h.created.length;
    const repeated = await h.engine.preview('sla');
    assert.ok(repeated.every(row => row.status === 'Proposed')); assert.equal(h.reads.length, initialReads); assert.equal(h.created.length, initialTabs);
    assert.equal(h.events.at(-1).stats.reused, 5); assert.equal(h.events.at(-1).stats.opened, 0);
    h.orders[2].county = 'Changed'; await h.engine.preview('sla');
    assert.equal(h.reads.length, initialReads + 1, 'changed order evidence bypasses cache');
    await h.engine.preview('sla', true); assert.equal(h.reads.length, initialReads + 6, 'force refresh reloads every distinct qualified order');
  }, { mode: 'sla' });
});

test('indexed preview History lookup preserves saved, pending, legacy, unrelated and account conflict semantics', async () => {
  const f = await fixture('ground'), plan = await makePlan('ground', f.order, f.snapshot, f.account, NOW);
  const examples = [
    [{ key: 'unrelated', account: f.account, status: 'saved', order_key: 'unrelated', order_url: 'unrelated' }],
    [{ key: plan.operation_key, account: 'Other account', status: 'saved' }],
    [{ key: 'legacy', status: 'saved', legacy_identity: `${f.order.number}|${plan.workflow.product}|${f.order.arrival}` }],
    [{ key: 'wrong-product', status: 'saved', order_url: f.order.url, before: { related: related({ ...plan.workflow, product: 'Other product' }) } }],
    [{ key: 'unsent', status: 'not_submitted', order_key: f.order.key }],
    [{ key: 'earlier', status: 'saved', order_key: f.order.key }, { key: 'later', status: 'uncertain', order_key: f.order.key }],
    [{ key: 'unrelated-account', status: 'uncertain', order_key: f.order.key, account: 'Another account' }],
    [{ key: 'matching-alternate', status: 'uncertain', order_url: f.order.url, product: f.order.product, arrival: f.order.arrival }]
  ];
  for (const records of examples) {
    const site = new FakeSite(f), journal = new FakeJournal(); journal.records = structuredClone(records);
    const [row] = await new Engine(site, journal, async () => {}, () => NOW).preview('ground');
    const hasPending = records.find(record => (!record.account || record.account === f.account) && ['submitting', 'uncertain'].includes(record.status) && (record.order_key === f.order.key || record.order_url === f.order.url && record.product === f.order.product && record.arrival === f.order.arrival));
    assert.equal(row.status, blocked(records, plan) || hasPending ? 'Needs review' : 'Proposed', JSON.stringify(records));
    assert.equal(row.pending_key, hasPending?.key);
  }
});

test('queue hash groups preserve task order and stable unreadable identities across pages', async () => {
  const values = await sources(19), fields = [['Order Number', 'number'], ['Product', 'product'], ['Arrival Time', 'arrival'], ['ETA Comments', 'eta_comment'], ['Online/ Ground', 'mode'], ['St', 'state'], ['County', 'county'], ['Client', 'client'], ['Task Status', 'task_status'], ['SLA Expiration', 'sla_expiration'], ['ETA', 'eta_due']];
  values[8].order.arrival = 'broken'; values[17].order.arrival = 'broken';
  const pages = [values.slice(0, 10), values.slice(10)].map((items, index) => ({ account: 'Tester', total: 19, page_number: index + 1, headers: fields.map(([name]) => name), rows: items.map(item => ({ cells: fields.map(([, key]) => item.order[key]), href: item.order.url, sla_red: true })) }));
  const site = new Site(); site.tab = async () => 1; site.call = async () => pages.shift();
  const result = await site.queue('ground');
  assert.deepEqual(result.orders.map(order => order.number), values.map(value => value.order.number));
  assert.equal(result.orders[8].key, 'unreadable:8'); assert.equal(result.orders[17].key, 'unreadable:17');
  assert.ok(result.orders.filter((_, index) => ![8, 17].includes(index)).every((order) => /^[a-f0-9]{64}$/.test(order.key)));
});

test('parallel preview does not parallelize saves or remove any of the three fresh per-product queue checks', async () => {
  const values = await sources(6), site = new FakeSite(values[0]), journal = new FakeJournal(), snapshots = new Map(values.map(value => [value.order.url, value.snapshot]));
  site.orders = values.map(value => value.order); let queueReads = 0, activeWrites = 0, peakWrites = 0, closed = 0;
  const originalQueue = site.queue.bind(site), originalPrepare = site.prepare.bind(site), originalSubmit = site.submit.bind(site);
  site.queue = async (...args) => { queueReads++; return originalQueue(...args); };
  site.previewReaders = () => ({ concurrency: 2, inspect: async order => { await tick(); return structuredClone(snapshots.get(order.url)); }, close: async () => { closed++; } });
  site.inspect = async order => { assert.equal(activeWrites, 0); site.snapshot = snapshots.get(order.url); return structuredClone(site.snapshot); };
  site.prepare = async (...args) => { activeWrites++; peakWrites = Math.max(peakWrites, activeWrites); assert.equal(activeWrites, 1); await tick(); return originalPrepare(...args); };
  site.submit = async (...args) => { assert.equal(activeWrites, 1); await tick(); return originalSubmit(...args); };
  site.call = async (_id, command) => { assert.equal(command, 'save-state'); return { reminders: structuredClone(site.snapshot.reminders), validation: '' }; };
  site.verifyQueueETA = plan => Site.prototype.verifyQueueETA.call(site, plan);
  site.verify = async plan => { const result = await Site.prototype.verify.call(site, plan); activeWrites--; return result; };
  const engine = new Engine(site, journal, async () => {}, () => NOW), rows = await engine.preview('ground');
  await engine.apply(rows, rows.map(row => ({ id: row.id })));
  assert.equal(closed, 1); assert.equal(peakWrites, 1); assert.equal(activeWrites, 0);
  assert.equal(queueReads, 1 + 3 * rows.length); assert.equal(site.clicks, rows.length);
  assert.ok(site.orders.every(order => order.eta_comment && order.eta_due)); assert.ok(journal.records.every(record => record.status === 'saved'));
  assert.ok(engine.runLog.records.every(record => record.status === 'Updated' && !record.pendingKey));
  await engine.apply(rows, rows.map(row => ({ id: row.id })));
  assert.equal(site.clicks, rows.length, 'retained History prevents duplicate updates after an optimized preview');
});

test('parallel queue and History reads retain the preview boundary until both settle after either failure', async () => {
  for (const failing of ['history', 'queue']) {
    const f = await fixture('ground'), site = new FakeSite(f), journal = new FakeJournal(); let release, waiting = false, finished = false;
    const queue = site.queue.bind(site), history = journal.all.bind(journal);
    site.queue = async () => {
      if (failing === 'queue') throw new Review('Synthetic queue failure');
      waiting = true; await new Promise(resolve => release = resolve); return queue();
    };
    journal.all = async () => {
      if (failing === 'history') throw new Review('Synthetic history failure');
      waiting = true; await new Promise(resolve => release = resolve); return history();
    };
    const running = new Engine(site, journal, async () => {}, () => NOW).preview('ground');
    running.then(() => { finished = true; }, () => { finished = true; });
    await until(() => waiting); await tick(); await tick();
    assert.equal(finished, false, 'a rejected read does not release the lease while its parallel sibling is still active');
    release(); await assert.rejects(running, new RegExp('Synthetic ' + failing + ' failure')); assert.equal(site.opens, 0);
  }
});
