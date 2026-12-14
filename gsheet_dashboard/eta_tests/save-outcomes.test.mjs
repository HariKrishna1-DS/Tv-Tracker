import test from 'node:test';
import assert from 'node:assert/strict';
import { Engine } from '../eta/lib/engine.js';
import { Site } from '../eta/lib/site.js';
import { runCounts, runOutcome, createRun } from '../eta/lib/run-records.js';
import { orderKey, reviewETA, groundTarget, dateText } from '../eta/lib/rules.js';
import { etaFields } from '../eta/lib/eta.js';
import { fixture, FakeSite, FakeJournal, NOW } from './fixtures.mjs';

async function batch(names, emitHook = () => {}) {
  const f = await fixture('ground'), site = new FakeSite(f), journal = new FakeJournal(), snapshots = new Map(), events = [];
  site.orders = [];
  for (const [index, name] of names.entries()) {
    const order = { ...f.order, number: name, url: f.order.url.replace('11111111-', String(index + 2).repeat(8) + '-') };
    order.key = await orderKey(order); site.orders.push(order); snapshots.set(order.key, structuredClone(f.snapshot));
  }
  site.inspect = async order => structuredClone(snapshots.get(order.key));
  const prepare = site.prepare.bind(site);
  site.prepare = async (plan, snapshot) => { site.snapshot = snapshots.get(plan.order.key); await prepare(plan, snapshot); };
  const engine = new Engine(site, journal, async event => { events.push(structuredClone(event)); await emitHook(event); }, () => NOW);
  const rows = await engine.preview('ground');
  return { site, journal, engine, rows, events, snapshots, approve: () => engine.apply(rows, rows.map(row => ({ id: row.id }))) };
}

for (const outcome of ['repeated alert', 'changed account', 'changed task']) {
  test('reserved Ground update stops without submitting after queue recovery and ' + outcome, async () => {
    const {site, journal, approve} = await batch(['TPS-ALERT']);
    const read = site.queue.bind(site);
    let calls = 0, discarded = 0;
    site.queue = Site.prototype.queue;
    site.checkStop = () => {};
    site.discardTab = async kind => { assert.equal(kind, 'queueTab'); discarded++; };
    site.readQueue = async () => {
      calls++;
      if (calls === 2 || calls === 3 && outcome === 'repeated alert') {
        throw Object.assign(Error('Order Task Alert'), {code:'TV_QUEUE_ALERT'});
      }
      const result = await read();
      if (calls === 3 && outcome === 'changed account') result.account = 'Changed';
      if (calls === 3 && outcome === 'changed task') result.orders[0].task_status = 'Workflow Suspended';
      return result;
    };
    await approve();
    assert.equal(calls, 3);
    assert.equal(discarded, 1);
    assert.equal(site.clicks, 0);
    assert.equal(site.cancelled, true);
    assert.equal(journal.records[0].status, 'not_submitted');
  });
}

test('Confirmed, known-failed, skipped and uncertain products retain disjoint outcomes in one batch', async () => {
  const h = await batch(['A', 'B', 'C', 'D', 'E', 'F']), prepare = h.site.prepare.bind(h.site), verify = h.site.verify.bind(h.site);
  h.site.orders = h.site.orders.filter(order => order.number !== 'B');
  h.site.prepare = async (plan, snapshot) => {
    if (plan.order.number === 'C') throw new Error('The ETA date field was not found.');
    h.site.confirmSave = plan.order.number !== 'D'; await prepare(plan, snapshot);
  };
  h.site.verify = plan => plan.order.number === 'D' ? Promise.resolve(null) : plan.order.number === 'E' ? Promise.resolve({ verified: true, queuePending: true }) : verify(plan);
  await h.approve();
  assert.deepEqual(h.engine.runLog.records.map(record => [record.orderNo, runOutcome(record)]), [['A', 'updated'], ['B', 'skipped'], ['C', 'failed'], ['D', 'uncertain'], ['E', 'uncertain'], ['F', 'updated']]);
  assert.deepEqual(runCounts(h.engine.runLog), { total: 6, filled: 2, skipped: 1, failed: 1, pending: 0, uncertain: 2, confirmation: 2 });
  const results = h.events.filter(event => event.result);
  assert.equal(results.length, 6); assert.equal(h.site.clicks, 4);
  assert.equal(results.at(-1).runSummary.uncertain, 2);
  assert.deepEqual(h.journal.records.map(record => record.status), ['saved', 'uncertain', 'saved', 'saved']);
});

test('A post-submit checkpoint error still verifies once and publishes the confirmed product receipt', async () => {
  let failed = false;
  const h = await batch(['A', 'B'], event => { if (!failed && event.runLog?.records[0].step === 'Verifying') { failed = true; throw new Error('Synthetic workspace checkpoint failure'); } });
  let checks = 0; const verify = h.site.verify.bind(h.site); h.site.verify = async plan => { checks++; return verify(plan); };
  await assert.rejects(h.approve(), /checkpoint failure/);
  assert.equal(checks, 1); assert.equal(h.site.clicks, 1); assert.equal(h.journal.records[0].status, 'saved');
  assert.deepEqual(h.engine.runLog.records.map(runOutcome), ['updated', 'pending']);
  const result = h.events.findLast(event => event.result).result;
  assert.equal(result.status, 'Saved'); assert.equal(result.saved_update.key, h.rows[0].plan.operation_key);
  assert.equal(result.pending_key, '');
});

test('A result checkpoint error cannot hide or rewrite an audited successful row', async () => {
  let failed = false;
  const h = await batch(['A'], event => { if (!failed && event.runLog?.records[0].status === 'Updated') { failed = true; throw new Error('Synthetic result checkpoint failure'); } });
  await assert.rejects(h.approve(), /result checkpoint failure/);
  assert.equal(h.events.findLast(event => event.result).result.status, 'Saved');
  assert.equal(runOutcome(h.engine.runLog.records[0]), 'updated'); assert.equal(h.journal.records[0].status, 'saved');
  assert.equal(h.site.clicks, 1);
});

test('A read-only recheck publishes its fresh receipt even if the qualification checkpoint fails', async () => {
  let armed = false, failed = false;
  const h = await batch(['A'], event => { if (armed && !failed && event.runLog?.records[0].status === 'Updated' && !event.runLog.records[0].queuePending) { failed = true; throw new Error('Synthetic recheck checkpoint failure'); } });
  h.site.verify = async () => ({ verified: true, queuePending: true }); await h.approve();
  h.site.verifyQueueETA = async () => true; armed = true;
  await assert.rejects(h.engine.recheck(h.journal.records[0].key), /recheck checkpoint failure/);
  assert.equal(runOutcome(h.engine.runLog.records[0]), 'updated'); assert.equal(h.journal.records[0].queuePending, false);
  assert.equal(h.events.findLast(event => event.result).result.saved_update.queuePending, false);
  assert.equal(h.events.findLast(event => event.result).result.pending_key, ''); assert.equal(h.site.clicks, 1);
});

test('An uncertain audit write failure retains the reservation and individual check key', async () => {
  const h = await batch(['A', 'B']); h.site.confirmSave = false;
  const record = h.journal.record.bind(h.journal); h.journal.record = async (...args) => { if (args[1] === 'uncertain') throw new Error('Synthetic audit unavailable'); return record(...args); };
  await assert.rejects(h.approve(), /audit unavailable/);
  assert.equal(h.journal.records[0].status, 'submitting'); assert.equal(h.site.clicks, 1);
  assert.deepEqual(h.engine.runLog.records.map(runOutcome), ['uncertain', 'pending']);
  assert.equal(h.events.findLast(event => event.result).result.pending_key, h.journal.records[0].key);
});

test('Lost submit response is confirmed from saved evidence, while empty/unexpected verification stays uncertain', async () => {
  const h = await batch(['A', 'B', 'C']), verify = h.site.verify.bind(h.site);
  h.site.submitHook = async () => { throw new Error('Network response lost after Add'); };
  h.site.verify = plan => plan.order.number === 'B' ? Promise.resolve({ ok: true }) : plan.order.number === 'C' ? Promise.resolve(undefined) : verify(plan);
  await h.approve();
  assert.deepEqual(h.engine.runLog.records.map(runOutcome), ['updated', 'uncertain', 'uncertain']);
  assert.equal(h.site.clicks, 3); assert.equal(runCounts(h.engine.runLog).filled, 1);
  assert.equal(runCounts(h.engine.runLog).failed, 0);
});

test('Read-only reconciliation keeps pending queue evidence out of confirmed success and sends no duplicate', async () => {
  const h = await batch(['A']), plan = h.rows[0].plan;
  await h.journal.reserve(plan); await h.site.prepare(plan); await h.site.submit();
  await h.journal.record(plan.operation_key, 'saved', 'Queue pending', { queuePending: true });
  h.site.verifyQueueETA = async () => false;
  await h.approve();
  assert.equal(runOutcome(h.engine.runLog.records[0]), 'uncertain'); assert.equal(h.engine.runLog.records[0].pendingKey, plan.operation_key);
  assert.equal(h.engine.runLog.records[0].queuePending, true); assert.equal(h.engine.runLog.records[0].verificationPending, false);
  assert.equal(h.site.clicks, 1); assert.equal(runCounts(h.engine.runLog).filled, 0);
  h.site.verifyQueueETA = async () => true; await h.engine.recheck(plan.operation_key);
  assert.equal(runOutcome(h.engine.runLog.records[0]), 'updated'); assert.equal(h.site.clicks, 1);
});

test('An externally saved reminder with a conflicting queue ETA is qualified and never silently skipped', async () => {
  const h = await batch(['A']), plan = h.rows[0].plan;
  await h.site.prepare(plan); await h.site.submit();
  h.site.orders[0].eta_due = '09/25/2026 09:00 AM';
  h.site.verifyQueueETA = value => Site.prototype.verifyQueueETA.call(h.site, value);
  await h.approve();
  assert.equal(h.site.clicks, 1); assert.equal(runOutcome(h.engine.runLog.records[0]), 'uncertain');
  assert.equal(h.engine.runLog.records[0].verificationPending, true); assert.equal(h.journal.records[0].status, 'saved');
  assert.match(h.engine.runLog.records[0].reason, /conflicting/);
});

test('Duplicate selection and concurrent apply are rejected without a second Add', async () => {
  const duplicate = await batch(['A', 'B']); await assert.rejects(duplicate.engine.apply(duplicate.rows, [{ id: duplicate.rows[0].id }, { id: duplicate.rows[0].id }]), /Duplicate batch selection/);
  assert.equal(duplicate.site.clicks, 0);
  const h = await batch(['A']);
  assert.equal(h.site.clicks, 0);
  let release, entered; const ready = new Promise(resolve => { entered = resolve; });
  h.site.prepareHook = async () => { entered(); await new Promise(resolve => { release = resolve; }); };
  const first = h.approve(); await ready;
  await assert.rejects(h.approve(), /already running/); release(); await first;
  assert.equal(h.site.clicks, 1); assert.equal(runCounts(h.engine.runLog).filled, 1);
  await h.approve(); assert.equal(h.site.clicks, 1); assert.equal(runOutcome(h.engine.runLog.records[0]), 'skipped');
});

test('Network and timeout errors distinguish known-unsent failures from possibly committed saves', async () => {
  for (const stage of ['prepare', 'submit', 'verify']) {
    const h = await batch(['A']);
    if (stage === 'prepare') h.site.prepare = async () => { throw new Error('Network failed before the form opened'); };
    if (stage === 'submit') { h.site.confirmSave = false; h.site.submitHook = async () => { throw new Error('API timed out after Add'); }; }
    if (stage === 'verify') h.site.verify = async () => { throw new Error('Saved result request timed out'); };
    await h.approve();
    assert.equal(runOutcome(h.engine.runLog.records[0]), stage === 'prepare' ? 'failed' : 'uncertain');
    assert.equal(h.site.clicks, stage === 'prepare' ? 0 : 1);
    assert.equal(h.journal.records.length, stage === 'prepare' ? 0 : 1);
    assert.equal(runCounts(h.engine.runLog).filled, 0);
    assert.match(h.engine.runLog.records[0].reason, /Network|timed out/);
  }
});

test('Production verification preserves a useful queue network error without claiming confirmed success', async () => {
  const h = await batch(['A']);
  h.site.call = async (_id, command) => { assert.equal(command, 'save-state'); return { reminders: structuredClone(h.site.snapshot.reminders), validation: '' }; };
  h.site.verifyQueueETA = async () => { throw new Error('The queue request timed out'); };
  h.site.verify = plan => Site.prototype.verify.call(h.site, plan);
  await h.approve();
  assert.equal(runOutcome(h.engine.runLog.records[0]), 'uncertain'); assert.match(h.engine.runLog.records[0].reason, /queue request timed out/);
  assert.equal(h.engine.runLog.records[0].saved_update.queuePending, true); assert.equal(h.site.clicks, 1);
});

test('Stop after Add verifies the current product and leaves following products unprocessed', async () => {
  const h = await batch(['A', 'B']); h.site.submitHook = async () => { h.engine.stopping = true; };
  await assert.rejects(h.approve(), /Stopped/);
  assert.deepEqual(h.engine.runLog.records.map(runOutcome), ['updated', 'pending']);
  assert.equal(h.site.clicks, 1); assert.equal(h.journal.records[0].status, 'saved');
  assert.equal(h.engine.runLog.records[0].saved_update.key, h.journal.records[0].key);
});

test('Known-unsent, legacy interrupted and qualified saved records have conservative stable outcome classification', () => {
  const run = createRun([{ order: { key: 'a', number: 'A' }, workflow: { product: 'Title' } }]);
  const record = run.records[0]; record.status = 'Failed'; record.failure = 'unconfirmed';
  assert.equal(runOutcome(record), 'failed'); delete record.mayHaveSubmitted;
  assert.equal(runOutcome(record), 'uncertain');
  record.status = 'Updated'; record.queuePending = true; assert.equal(runOutcome(record), 'uncertain');
  record.queuePending = false; assert.equal(runOutcome(record), 'updated');
});

test('A late RED change that changes the automatic deadline blocks Add, while MD constant policy stays valid', async () => {
  for (const state of ['NJ', 'MD']) {
    const h = await batch(['A']); h.site.orders[0].state = state;
    h.site.orders[0].eta_comment = 'Existing ETA comment'; h.site.orders[0].eta_red = true;
    h.snapshots.set(h.site.orders[0].key, (await fixture('sla')).snapshot);
    // Refresh the reviewed plan to capture this state's automatic policy.
    h.rows.splice(0, h.rows.length, ...await h.engine.preview('ground', true));
    h.site.prepareHook = async () => { h.site.orders[0].eta_red = false; };
    await h.approve();
    assert.equal(h.site.clicks, state === 'MD' ? 1 : 0);
    assert.equal(runOutcome(h.engine.runLog.records[0]), state === 'MD' ? 'updated' : 'failed');
    if (state === 'NJ') { assert.equal(h.journal.records[0].status, 'not_submitted'); assert.equal(h.site.cancelled, true); }
  }
});

test('A reviewed Ground system SLA date remains authoritative at 5 PM despite a later RED-color change', async () => {
  const h = await batch(['A']), original = h.rows[0].plan, fields = etaFields(groundTarget(original.workflow.sla, NOW));
  h.rows[0].plan = reviewETA(original, { date: fields.date, time: fields.time, comment: 'Reviewed system SLA date and comment.' }, { reviewer: original.account, now: NOW, source: 'manual' });
  h.site.prepareHook = async () => { h.site.orders[0].sla_red = false; };
  await h.approve();
  assert.equal(runOutcome(h.engine.runLog.records[0]), 'updated'); assert.equal(h.site.clicks, 1);
  assert.equal(h.site.plan.target, groundTarget(original.workflow.sla, NOW));
  assert.equal(h.engine.runLog.records[0].saved_update.eta, h.site.plan.target); assert.equal(etaFields(h.site.plan.target).time, '17:00');
});

test('A scan crossing Eastern midnight retains the original preview date through the final pre-Add policy guard', async () => {
  const started = Date.parse('2026-09-23T23:59:00-04:00'), inspected = Date.parse('2026-09-24T00:01:00-04:00');
  let clock = started;
  const source = await fixture('sla'); source.order.state = 'MD';
  const site = new FakeSite(source), journal = new FakeJournal(), queue = site.queue.bind(site);
  let reads = 0; site.queue = async (...args) => { if (++reads === 1) clock = inspected; return queue(...args); };
  const engine = new Engine(site, journal, async () => {}, () => clock), rows = await engine.preview('sla');
  const approved = rows[0].plan;
  assert.equal(approved.scan_started_at, started); assert.equal(approved.scanned_at, inspected);
  assert.equal(approved.deadline_policy.base_date, '2026-09-23'); assert.equal(dateText(approved.target), '09/30/2026');
  await engine.apply(rows, [{ id: rows[0].id }]);
  assert.equal(site.clicks, 1); assert.equal(runOutcome(engine.runLog.records[0]), 'updated');
  assert.equal(site.plan.scan_started_at, started); assert.equal(site.plan.scanned_at, inspected);
  assert.equal(site.plan.target, approved.target); assert.equal(journal.records[0].before.scan_started_at, started);
});
