import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { observeETA, etaDiffers, validETAObservation } from '../eta/lib/eta-result.js';
import { makePlan, related, remindersContent } from '../eta/lib/rules.js';
import { etaFields } from '../eta/lib/eta.js';
import { validateRecord, Journal } from '../eta/lib/journal.js';
import { Engine } from '../eta/lib/engine.js';
import { Site } from '../eta/lib/site.js';
import { fixture, FakeSite, FakeJournal, NOW } from './fixtures.mjs';

async function setup() {
  const f = await fixture('ground'); f.order.mode = 'Online';
  return f;
}

test('ETA comparison distinguishes approved time, shifted reminder, queue date and unavailable queue', async () => {
  const f = await setup(), plan = await makePlan('sla', f.order, f.snapshot, f.account, NOW);
  const row = { due: etaFields(plan.target - 4 * 3600000).input, related: plan.related, description: '(ETA) ' + plan.comment };
  const observation = observeETA(plan, [row], [{ eta_due: etaFields(plan.target).input }]);
  assert.equal(observation.expected, plan.target); assert.deepEqual(observation.reminders, [plan.target - 4 * 3600000]);
  assert.deepEqual(observation.queue, [plan.target]); assert(etaDiffers(observation)); assert(validETAObservation(observation, plan.target));
  assert.equal(observeETA(plan, [row]).queue, null);
  assert.deepEqual(observeETA(plan, [row], [{ eta_due: '' }]).queue, [null]);
  assert.deepEqual(observeETA(plan, [row], []).queue, []);
  assert.equal(plan.target, observation.expected, 'Observed dates must never replace approved dispatch values');
});

test('Old reminders and sibling products cannot be reported as a new site time change', async () => {
  const f = await setup(), plan = await makePlan('sla', f.order, f.snapshot, f.account, NOW);
  const old = { due: etaFields(plan.target - 4 * 3600000).input, related: plan.related, description: '(ETA) ' + plan.comment };
  plan.reminders_before = remindersContent([old]);
  assert.deepEqual(observeETA(plan, [old]).reminders, []);
  assert.deepEqual(observeETA(plan, [{ ...old, related: 'Sibling product' }]).reminders, []);
  assert(!etaDiffers(observeETA(plan, [], [{ eta_due: etaFields(plan.target).input }])));
});

test('Save, report, restart and read-only reconciliation retain an exact site-date mismatch without another Add', async () => {
  const site = new FakeSite(await setup()), journal = new FakeJournal(), events = [];
  site.call = async () => ({ ...structuredClone(site.snapshot), validation: '' });
  site.verify = Site.prototype.verify.bind(site); site.verifyQueueETA = Site.prototype.verifyQueueETA.bind(site);
  site.submitHook = () => { site.orders[0].eta_due = etaFields(site.plan.target + 20 * 3600000).input; };
  let engine = new Engine(site, journal, async event => events.push(structuredClone(event)), () => NOW);
  const rows = await engine.preview('sla'), target = rows[0].plan.target;
  await engine.apply(rows, [{ id: rows[0].id }]);
  const result = events.filter(event => event.result).at(-1).result;
  assert.equal(result.status, 'Needs review'); assert.equal(result.saved_update.eta_state, 'deadline_mismatch');
  assert.deepEqual(result.saved_update.eta_observation.queue, [target + 20 * 3600000]);
  assert.equal(journal.records[0].status, 'uncertain'); assert.equal(journal.records[0].eta_state, 'deadline_mismatch');
  assert.equal(site.clicks, 1);
  engine = new Engine(site, journal, async () => {}, () => NOW);
  const fresh = await engine.preview('sla');
  assert.equal(fresh[0].plan, null); assert.equal(fresh[0].saved_update.eta_state, 'deadline_mismatch');
  const checked = await engine.recheck(journal.records[0].key);
  assert.equal(checked.verified, false); assert.equal(checked.eta_state, 'deadline_mismatch');
  // Live split after a native Manager edit: correct queue, reminder four hours earlier.
  site.orders[0].eta_due = etaFields(target).input;
  site.snapshot.reminders[0].due = etaFields(target - 4 * 3600000).input;
  const split = await engine.recheck(journal.records[0].key);
  assert.equal(split.verified, false); assert.deepEqual(split.eta_observation.reminders, [target - 4 * 3600000]);
  assert.deepEqual(split.eta_observation.queue, [target]); assert.equal(site.clicks, 1);
  assert.equal(site.snapshot.reminders.length, 1);
  site.snapshot.reminders[0].due = etaFields(target).input;
  assert.equal((await engine.recheck(journal.records[0].key)).verified, true); assert.equal(site.clicks, 1);
});

test('History validates the comparison identity and clears stale mismatch evidence after exact confirmation', async () => {
  const f = await setup(), plan = await makePlan('sla', f.order, f.snapshot, f.account, NOW), fake = new FakeJournal();
  await fake.reserve(plan); const row = fake.records[0];
  const observation = observeETA(plan, [], [{ eta_due: etaFields(plan.target + 20 * 3600000).input }]);
  row.eta_state = 'deadline_mismatch'; row.eta_observation = observation;
  assert.equal(validateRecord(row).eta_observation.expected, plan.target);
  for (const bad of [{ ...observation, expected: plan.target + 1 }, { ...observation, reminders: ['5 PM'] }, { ...observation, queue: [NaN] }, { ...observation, extra: true }]) {
    assert.throws(() => validateRecord({ ...row, eta_observation: bad }), /comparison evidence/);
  }
  const journal = new Journal(':memory:');
  journal.write(row);
  await journal.record(plan.operation_key, 'saved', 'Exact fresh confirmation', { eta_state: 'queue_confirmed' });
  const stored = journal.read(plan.operation_key);
  journal.db.close();
  assert.equal(stored.eta_state, 'queue_confirmed'); assert.equal(stored.eta_observation, undefined);
});

test('The production comparison UI shows the three distinct values and safe manual-support guidance', async () => {
  const f = await setup(), plan = await makePlan('sla', f.order, f.snapshot, f.account, NOW);
  const source = readFileSync(new URL('../eta/panel.js', import.meta.url), 'utf8');
  const from = source.indexOf('function siteETAComparison('), to = source.indexOf('function savedResult(', from);
  const render = new Function('validETAObservation', 'el', 'detailBlock', 'easternDate', source.slice(from, to) + '; return siteETAComparison;')(
    validETAObservation, (tag, attrs, ...children) => ({ tag, ...attrs, children }), (title, content) => ({ title, content }), value => new Date(value).toISOString());
  const observation = observeETA(plan, [{ due: etaFields(plan.target - 4 * 3600000).input, related: plan.related, description: '(ETA) ' + plan.comment }], [{ eta_due: etaFields(plan.target).input }]);
  const rendered = JSON.stringify(render(observation, plan.target));
  for (const label of ['Approved ETA', 'TitleVision reminder', 'Queue ETA', 'do not submit another update', 'does not establish why']) assert(rendered.includes(label));
  assert.equal(render(observation, plan.target + 1), null);
});
