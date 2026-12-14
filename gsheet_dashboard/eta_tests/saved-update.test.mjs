import test from 'node:test';
import assert from 'node:assert/strict';
import { makePlan, savedUpdate, fiveWeekdays, parseTime, easternISO, reviewComment } from '../eta/lib/rules.js';
import { Engine } from '../eta/lib/engine.js';
import { fixture, FakeSite, FakeJournal, NOW } from './fixtures.mjs';

test('Screenshot regression: September 25 ETA extends to the fifth weekday October 2 at 5 PM Eastern', async () => {
  const f = await fixture(), now = Date.parse('2026-09-27T01:28:00-04:00');
  f.order.eta_due = '09/25 09:00 AM'; f.order.sla_expiration = '10/01 10:04 AM'; f.order.sla_red = false;
  f.snapshot.reminders[0].due = '09/25/2026 09:00 AM';
  f.snapshot.workflows[0].sla = '10/01/2026 10:04 AM [NB]';
  const plan = await makePlan('sla', f.order, f.snapshot, f.account, now);
  assert.equal(plan.base_eta, '2026-09-25T09:00:00-04:00');
  assert.equal(easternISO(plan.target), '2026-09-29T17:00:00-04:00');
  assert.equal(easternISO(fiveWeekdays(parseTime('10/01/2026 10:04 AM'))), '2026-10-08T17:00:00-04:00');
  assert.equal(savedUpdate(plan).base_source, 'Previous ETA');
});

test('Saved receipt is separate from a writable plan and preserves reviewed wording', async () => {
  const f = await fixture();
  const plan = reviewComment(await makePlan('sla', f.order, f.snapshot, f.account, NOW), { type: 'custom', note: 'County documents are awaiting review.' }, { reviewer: f.account, now: NOW });
  const receipt = savedUpdate(plan);
  assert.equal(receipt.eta, plan.target); assert.equal(receipt.comment, plan.comment);
  assert.equal(receipt.key, plan.operation_key); assert.equal(receipt.related, plan.related);
  assert.equal(receipt.order, undefined); assert.equal(receipt.scanned_at, undefined);
  receipt.comment_review.note = 'Changed display copy';
  assert.equal(plan.comment_review.note, 'County documents are awaiting review.');
});

test('Initial Ground receipt retains its SLA source without inventing a five-day revision', async () => {
  const f = await fixture('ground');
  const plan = await makePlan('ground', f.order, f.snapshot, f.account, NOW), receipt = savedUpdate(plan);
  assert.equal(receipt.action, 'initial'); assert.equal(receipt.base_source, 'Product SLA');
  assert.equal(receipt.base_eta, ''); assert.equal(receipt.source_sla, f.snapshot.workflows[0].sla);
  assert.equal(receipt.comment, plan.comment); assert.equal(receipt.eta, plan.target);
});

test('Legacy verified snapshots without workflow metadata can still display their saved values', () => {
  const receipt = savedUpdate({ operation_key: 'legacy', target: NOW, comment: 'Previously verified note.', related: 'Full Title' });
  assert.equal(receipt.eta, NOW); assert.equal(receipt.comment, 'Previously verified note.');
  assert.equal(receipt.source_sla, ''); assert.equal(receipt.base_eta, ''); assert.equal(receipt.action, undefined);
});

test('A verified save emits its exact receipt while uncertain saves do not', async () => {
  for (const confirm of [true, false]) {
    const site = new FakeSite(await fixture()), journal = new FakeJournal(), events = [];
    site.confirmSave = confirm;
    const engine = new Engine(site, journal, async e => events.push(structuredClone(e)), () => NOW);
    const rows = await engine.preview('sla'), plan = rows[0].plan;
    if (confirm) await engine.apply(rows, [{ id: rows[0].id }]);
    else await engine.apply(rows, [{ id: rows[0].id }]);
    const result = events.filter(e => e.result).at(-1).result;
    assert.equal(result.status, confirm ? 'Saved' : 'Needs review');
    assert.deepEqual(result.saved_update, confirm ? { ...savedUpdate(plan), queuePending: false, verificationPending: false } : null);
    assert.equal(site.clicks, 1);
  }
});

test('Read-only reconciliation restores the verified receipt without submitting', async () => {
  const site = new FakeSite(await fixture()), journal = new FakeJournal(), events = [];
  const engine = new Engine(site, journal, async e => events.push(structuredClone(e)), () => NOW);
  const plan = (await engine.preview('sla'))[0].plan;
  await journal.reserve(plan); await site.prepare(plan); await site.submit();
  await journal.record(plan.operation_key, 'uncertain', 'Verification interrupted');
  assert.equal((await engine.recheck(plan.operation_key)).verified, true);
  assert.deepEqual(events.filter(e => e.result).at(-1).result.saved_update, { ...savedUpdate(plan), queuePending: false, verificationPending: false, eta_state: 'queue_confirmed', observed_comment: plan.comment });
  assert.equal(site.clicks, 1);
});
