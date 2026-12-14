import test from 'node:test';
import assert from 'node:assert/strict';
import { Engine, Stopped } from '../eta/lib/engine.js';
import { blocked } from '../eta/lib/journal.js';
import { fixture, FakeSite, FakeJournal, NOW } from './fixtures.mjs';

for (const checkpoint of ['saving-step', 'pre-submit']) {
  test(`Stop accepted during the ${checkpoint} checkpoint cancels without a submit`, async () => {
    const site = new FakeSite(await fixture('ground')), journal = new FakeJournal();
    let engine, stopped = false;
    engine = new Engine(site, journal, async event => {
      const record = event.runLog?.records[0];
      if (!stopped && record?.step === 'Saving' && (checkpoint === 'saving-step' ? !record.mayHaveSubmitted : record.mayHaveSubmitted)) {
        stopped = true; engine.stopping = true;
      }
    }, () => NOW);
    const rows = await engine.preview('ground');
    await assert.rejects(engine.apply(rows, [{ id: rows[0].id }]), Stopped);
    assert.equal(stopped, true, 'The fixture must reach the selected checkpoint');
    assert.equal(site.clicks, 0); assert.equal(site.cancelled, true);
    assert.equal(journal.records.length, 1); assert.equal(journal.records[0].status, 'not_submitted');
    assert.equal(blocked(journal.records, rows[0].plan), undefined);
    assert.equal(engine.runLog.records[0].status, 'Pending');
    assert.equal(engine.runLog.records[0].mayHaveSubmitted, false);
  });
}

test('A failed audit release after Stop before submit retains its reservation and never clicks', async () => {
  const site = new FakeSite(await fixture('ground')), journal = new FakeJournal(); let engine;
  engine = new Engine(site, journal, async event => {
    if (event.runLog?.records[0]?.step === 'Saving') engine.stopping = true;
  }, () => NOW);
  const rows = await engine.preview('ground');
  journal.record = async () => { throw new Error('Synthetic audit release failure'); };
  await assert.rejects(engine.apply(rows, [{ id: rows[0].id }]), /audit history could not be updated/);
  assert.equal(site.clicks, 0); assert.equal(site.cancelled, true);
  assert.equal(journal.records[0].status, 'submitting');
  assert.ok(blocked(journal.records, rows[0].plan));
  assert.equal(engine.runLog.records[0].pendingKey, rows[0].plan.operation_key);
});
