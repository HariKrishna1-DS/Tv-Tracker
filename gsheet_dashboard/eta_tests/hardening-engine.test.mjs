import test from 'node:test';
import assert from 'node:assert/strict';
import { Engine } from '../eta/lib/engine.js';
import { blocked } from '../eta/lib/journal.js';
import { fixture, FakeJournal, FakeSite, NOW } from './fixtures.mjs';

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
async function setup() {
  const site = new FakeSite(await fixture('ground')), journal = new FakeJournal(), events = [];
  const engine = new Engine(site, journal, async event => events.push(structuredClone(event)), () => NOW);
  const rows = await engine.preview('ground');
  return { site, journal, engine, rows, events, approvals: rows.map(row => ({ id: row.id })) };
}

test('Concurrent apply calls cannot replace the form owned by the active batch', async () => {
  const { site, journal, engine, rows, approvals } = await setup();
  const entered = deferred(), release = deferred(); let prepared = 0;
  site.prepareHook = async () => { prepared++; if (prepared > 1) throw new Error('Concurrent form touched'); entered.resolve(); await release.promise; };
  const first = engine.apply(rows, approvals); await entered.promise;
  try {
    await assert.rejects(engine.apply(rows, approvals), /already running|Another update/);
    assert.equal(prepared, 1); assert.equal(site.clicks, 0);
  } finally { release.resolve(); await first; }
  assert.equal(site.clicks, 1); assert.equal(journal.records[0].status, 'saved');
  const refreshed = await engine.preview('ground');
  assert.equal(refreshed[0].status, 'Already updated');
});

test('A save that commits before audit finalization fails stays reserved and is confirmed without another click', async () => {
  const { site, journal, engine, rows, approvals } = await setup();
  const record = journal.record.bind(journal); let failOnce = true;
  journal.record = async (...args) => { if (args[1] === 'saved' && failOnce) { failOnce = false; throw new Error('Audit write interrupted'); } return record(...args); };
  await assert.rejects(engine.apply(rows, approvals), /Audit write interrupted/);
  assert.equal(site.clicks, 1); assert.equal(journal.records[0].status, 'submitting');
  assert.ok(blocked(journal.records, rows[0].plan));
  const pending = await engine.preview('ground');
  assert.equal(pending[0].pending_key, journal.records[0].key); assert.equal(pending[0].plan, null);
  assert.equal((await engine.recheck(journal.records[0].key)).verified, true);
  assert.equal(site.clicks, 1); assert.equal(journal.records[0].status, 'saved');
});

test('Losing both submit acknowledgement and verification leaves one blocked attempt, never a retry', async () => {
  const { site, journal, engine, rows, approvals } = await setup();
  site.submitHook = () => { throw new Error('Response disconnected after click'); };
  site.verify = async () => { throw new Error('Order page disconnected'); };
  await engine.apply(rows, approvals);
  assert.equal(site.clicks, 1); assert.equal(journal.records[0].status, 'uncertain');
  const next = await engine.preview('ground');
  assert.equal(next[0].pending_key, journal.records[0].key); assert.equal(next[0].plan, null);
  assert.equal((await engine.recheck(journal.records[0].key)).verified, true);
  assert.equal(site.clicks, 1); assert.equal(journal.records[0].status, 'saved');
});

test('Stop plus failed audit release before a click retains a blocking reservation instead of pretending nothing happened', async () => {
  const { site, journal, engine, rows, approvals, events } = await setup();
  const reserve = journal.reserve.bind(journal);
  journal.reserve = async plan => { const result = await reserve(plan); engine.stopping = true; return result; };
  journal.record = async () => { throw new Error('Audit release unavailable'); };
  await assert.rejects(engine.apply(rows, approvals), /Audit release unavailable/);
  assert.equal(site.clicks, 0); assert.equal(journal.records[0].status, 'submitting');
  assert.equal(site.cancelled, true, 'The prepared form must close even when recording Stop fails');
  assert.ok(blocked(journal.records, rows[0].plan));
  assert.equal(events.findLast(event => event.result).result.pending_key, rows[0].plan.operation_key);
});

test('Status, comment and preview-expiry changes during reservation are caught before the submit call', async () => {
  for (const change of ['status', 'comment', 'expiry']) {
    const { site, journal, engine, rows, approvals, events } = await setup();
    const reserve = journal.reserve.bind(journal);
    journal.reserve = async plan => {
      const result = await reserve(plan);
      if (change === 'status') site.order.task_status = 'Workflow Suspended';
      else if (change === 'comment') site.order.eta_comment = 'Another operator already updated this order.';
      else engine.now = () => NOW + 1800001;
      return result;
    };
    await engine.apply(rows, approvals);
    assert.equal(site.clicks, 0, change); assert.equal(site.cancelled, true, change);
    assert.equal(journal.records.length, 1, change); assert.equal(journal.records[0].status, 'not_submitted', change);
    assert.equal(blocked(journal.records, rows[0].plan), undefined, change);
    const result = events.findLast(event => event.result).result;
    assert.equal(result.status, change === 'status' ? 'Skipped' : 'Needs review');
    if (change === 'status') assert.equal(result.status_count_only, true);
  }
});

test('Stop after a click waits for the in-flight verification before returning', async () => {
  const { site, journal, engine, rows, approvals, events } = await setup();
  const entered = deferred(), release = deferred(), verify = site.verify.bind(site);
  site.submitHook = () => { engine.stopping = true; };
  site.verify = async plan => { entered.resolve(); await release.promise; return verify(plan); };
  let finished = false;
  const running = engine.apply(rows, approvals).then(() => { finished = true; });
  await entered.promise;
  assert.equal(site.clicks, 1); assert.equal(finished, false); assert.equal(journal.records[0].status, 'submitting');
  release.resolve(); await running;
  assert.equal(journal.records[0].status, 'saved'); assert.equal(site.clicks, 1);
  assert.deepEqual(events.at(-1).runSummary, { filled: 1, skipped: 0, failed: 0, total: 1, pending: 0, uncertain: 0, confirmation: 0 });
});

test('An approval validation failure does not leave the engine locked for the next valid batch', async () => {
  const { site, engine, rows, approvals } = await setup();
  await assert.rejects(engine.apply(rows, []), /Select at least one/);
  await engine.apply(rows, approvals); assert.equal(site.clicks, 1);
});
