import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { etaFields, etaSubmission, resolveETA } from '../eta/lib/eta.js';
import { makePlan, reviewETA, pendingETAReview, related } from '../eta/lib/rules.js';
import { Site } from '../eta/lib/site.js';
import { Engine } from '../eta/lib/engine.js';
import { fixture, FakeSite, FakeJournal, NOW } from './fixtures.mjs';
import { preparedForm } from './initial-note-snapshot.test.mjs';
import { pageFixture } from './fixtures.mjs';
import { pageCommand } from '../eta/lib/page.js';

async function initial() {
  const f = await fixture('ground');
  f.order.mode = 'Online';
  f.snapshot.workflows[0].sla = '09/22/2026 01:00 PM [SLA]';
  return f;
}

test('The approved 5 PM Eastern dispatch is identical across host timezones and DST offsets', async () => {
  const f = await initial(), base = await makePlan('sla', f.order, f.snapshot, f.account, NOW);
  const module = new URL('../eta/lib/eta.js', import.meta.url).href;
  for (const [date, utc] of [['2026-10-27', '2026-10-27T21:00:00.000Z'], ['2026-11-03', '2026-11-03T22:00:00.000Z']]) {
    const outputs = ['UTC', 'Asia/Kolkata', 'America/New_York', 'America/Los_Angeles', 'Pacific/Auckland'].map(TZ => {
      const script = `import {resolveETA,etaSubmission} from ${JSON.stringify(module)}; const p=${JSON.stringify(base)}; p.target=resolveETA(${JSON.stringify(date)},'17:00').target; console.log(JSON.stringify(etaSubmission(p)));`;
      return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, TZ }, encoding: 'utf8' }));
    });
    outputs.forEach(value => { assert.deepEqual(value, outputs[0]); assert.equal(value.utc, utc); assert.equal(value.time, '17:00'); assert.equal(value.date, date); assert.equal(value.postback, `${date}-17-00-00`); });
  }
});

test('Prepare and submit transmit the same immutable date/time/comment; mutated approval is rejected before dispatch', async () => {
  const f = await initial(), plan = await makePlan('sla', f.order, f.snapshot, f.account, NOW), site = new Site(), calls = [];
  site.detailTab = 1; site.call = async (_id, command, data) => { calls.push({ command, data: structuredClone(data) }); return true; };
  await site.prepare(plan, f.snapshot);
  const changed = { ...plan, target: resolveETA(etaFields(plan.target).date, '09:00').target, eta_review: { target: resolveETA(etaFields(plan.target).date, '09:00').target } };
  const rejected = await site.submit(changed); assert.equal(rejected.not_submitted, true); assert.match(rejected.error, /changed after preparation/);
  plan.order.county = 'Mutated after prepare';
  assert.notEqual(site.prepared.order.county, plan.order.county, 'Prepared payload shares mutable plan references');
  await site.submit(plan);
  assert.deepEqual(calls.map(c => c.command), ['prepare', 'submit']);
  assert.deepEqual(calls[0].data.plan.eta_submission, calls[1].data.plan.eta_submission);
  assert.equal(calls[1].data.plan.eta_input.time, '17:00');
  assert(!calls.some(c => /accept|manager|review/i.test(c.command)), 'Pace dispatched a second approval payload');
});

test('A correct visible 5 PM with stale Telerik postback time cannot reach Add', async () => {
  const f = await initial(), plan = await makePlan('sla', f.order, f.snapshot, f.account, NOW);
  for (const key of ['validationText', 'valueAsString']) {
    const form = preparedForm(f, plan, { telerik: true }), state = JSON.parse(form.fields.clientState.value);
    state[key] = state[key].replace('-17-00-00', '-09-00-00'); form.fields.clientState.value = JSON.stringify(state);
    const result = await form.submit();
    assert.equal(result.not_submitted, true); assert.match(result.error, /serialized a different date\/time/); assert.equal(form.clicks(), 0);
  }
  const form = preparedForm(f, plan, { telerik: true }); form.fields.postedDate.value = '2026-09-01';
  assert.match((await form.submit()).error, /posted ETA timestamp differs/); assert.equal(form.clicks(), 0);
  const exact = preparedForm(f, plan, { telerik: true });
  assert.deepEqual(await exact.submit(), { clicked: true }); assert.equal(exact.clicks(), 1);
});

test('An existing-record editor with a misleading Add label never reaches the add-only submission', async () => {
  const f = await initial(), plan = await makePlan('sla', f.order, f.snapshot, f.account, NOW);
  for (const editId of ['831415', '', undefined, '0']) {
    const form = preparedForm(f, plan), prefix = '#ctl00_ContentPlaceHolder1_ucReminders_';
    form.args.plan.notice_workflow = { ...form.args.plan.notice_workflow, alarm_action: "AddWorkFlowReminder('101','202','17'); return false;" };
    for (const [field, value] of Object.entries({ hdnOrderContextId: '101', hdnWFId: '202', hdnProduct: '17', hdnEditReminderId: editId })) {
      if (value !== undefined) form.elements.set(prefix + field, { value });
    }
    const result = await form.submit();
    assert.equal(form.clicks(), editId === '0' ? 1 : 0);
    if (editId !== '0') { assert.equal(result.not_submitted, true); assert.match(result.error, /existing reminder/); }
  }
});

test('Captured TitleVision RadDateTimePicker wire format passes Ground and Online saves at 5 PM and reviewed minutes', async () => {
  // The captured native _setValidatorDate posts yyyy-MM-dd-HH-mm-ss.
  // Literal samples are independent of Pace's formatter and expose the old
  // date-only fixture assumption that let the production regression pass.
  for (const mode of ['ground', 'sla']) {
    const f = await fixture('ground'); f.order.mode = mode === 'ground' ? 'Ground' : 'Online';
    const base = await makePlan(mode, f.order, f.snapshot, f.account, NOW);
    for (const [time, posted] of [['17:00', '2026-10-27-17-00-00'], ['14:30', '2026-10-27-14-30-00']]) {
      const plan = reviewETA(base, { date: '2026-10-27', time, comment: base.comment }, { reviewer: f.account, now: NOW });
      const form = preparedForm(f, plan, { telerik: true });
      form.fields.postedDate.value = posted;
      assert.deepEqual(await form.submit(), { clicked: true }); assert.equal(form.clicks(), 1);
      assert.equal(form.fields.selected.getHours(), time === '17:00' ? 17 : 14);
    }
  }
});

test('Native full-timestamp validation still rejects wrong days, the 9 AM reset, blank and date-only owner values', async () => {
  const f = await initial(), base = await makePlan('sla', f.order, f.snapshot, f.account, NOW);
  const plan = reviewETA(base, { date: '2026-10-27', time: '17:00', comment: base.comment }, { reviewer: f.account, now: NOW });
  for (const posted of ['2026-10-27', '2026-10-27-09-00-00', '2026-10-28-17-00-00', '', '2026-10-27-17-00-01']) {
    const form = preparedForm(f, plan, { telerik: true }); form.fields.postedDate.value = posted;
    const result = await form.submit();
    assert.equal(result.not_submitted, true); assert.match(result.error, /posted ETA timestamp differs/); assert.equal(form.clicks(), 0);
  }
});

test('An explicit pending ETAReview blocks even an overdue proposal with no local history, without affecting sibling products', async () => {
  const f = await initial(); f.snapshot.workflows[0].eta_review_pending = true;
  const site = new FakeSite(f), engine = new Engine(site, new FakeJournal(), async () => {}, () => NOW);
  const rows = await engine.preview('sla');
  assert.equal(rows[0].plan, null); assert.match(rows[0].detail, /pending ETAReview/); assert.equal(site.clicks, 0);
  const workflow = { ...f.snapshot.workflows[0], eta_review_pending: false };
  const snapshot = { workflows: [workflow], reminders: [{ related: related(workflow), description: '(ETA) Existing request', due: '09/22/2026 05:00 PM', approval_state: 'pending' }] };
  assert(pendingETAReview(snapshot, workflow));
  assert(!pendingETAReview(snapshot, { ...workflow, external_id: 'sibling', arrival: '09/11/2026 10:20 AM' }));
  assert(!pendingETAReview({ workflows: [], reminders: [{ ...snapshot.reminders[0], approval_state: undefined }] }, workflow), 'Edit/blank date inferred an approval requirement');
});

test('The production page reader captures explicit ETAReview tasks and Accept/Deny evidence, without inferring it from Edit', async () => {
  const f = await fixture(), dom = pageFixture(f, f.snapshot.reminders[0].due);
  dom.workflowRow.nextElementSibling = { id: 'task-detail', querySelectorAll: () => [{ innerText: 'ETAReview (Available as of 10/20/2026 12:37 AM)' }] };
  dom.reminderRow.querySelectorAll = selector => selector === 'a,button,input' ? ['Accept', 'Deny'].map(innerText => ({ innerText })) : [];
  const read = new Function('document', 'location', 'return (' + pageCommand.toString() + ');')(dom.document, dom.location);
  const snapshot = await read('inspect', { order: f.order, account: f.account });
  assert.equal(snapshot.workflows[0].eta_review_pending, true); assert.equal(snapshot.reminders[0].approval_state, 'pending');
  dom.workflowRow.nextElementSibling.querySelectorAll = () => [{ innerText: 'ETAReview (Completed)' }];
  dom.reminderRow.querySelectorAll = selector => selector === 'a,button,input' ? [{ innerText: 'Edit', id: 'edit', getAttribute: () => '#' }] : [];
  const completed = await read('inspect', { order: f.order, account: f.account });
  assert.equal(completed.workflows[0].eta_review_pending, undefined); assert.equal(completed.reminders[0].approval_state, undefined);
});

test('ETAReview appearing after preview prevents Add even if status and queue comment have not changed', async () => {
  const site = new FakeSite(await initial()), journal = new FakeJournal(), events = [];
  const engine = new Engine(site, journal, async event => events.push(event), () => NOW), rows = await engine.preview('sla');
  site.snapshot.workflows[0].eta_review_pending = true;
  await engine.apply(rows, [{ id: rows[0].id }]);
  assert.equal(site.clicks, 0); assert.equal(journal.records.length, 0);
  assert(events.some(e => /pending ETAReview/.test(e.result?.detail || '')));
});

test('One committed reminder plus ETAReview remains idempotent across a worker restart and clears only after exact queue readback', async () => {
  const site = new FakeSite(await initial()), journal = new FakeJournal();
  site.call = async () => ({ ...structuredClone(site.snapshot), validation: '' });
  site.verify = Site.prototype.verify.bind(site); site.verifyQueueETA = Site.prototype.verifyQueueETA.bind(site);
  site.submitHook = () => { site.orders[0].eta_due = ''; site.snapshot.workflows[0].eta_review_pending = true; };
  let engine = new Engine(site, journal, async () => {}, () => NOW), rows = await engine.preview('sla');
  const approved = rows[0].plan; await engine.apply(rows, [{ id: rows[0].id }]);
  assert.equal(site.clicks, 1); assert.equal(journal.records[0].eta_state, 'manager_review_required');
  assert.equal(etaFields(journal.records[0].eta).time, '17:00');
  engine = new Engine(site, journal, async () => {}, () => NOW);
  rows = await engine.preview('sla'); assert.equal(rows[0].plan, null);
  const result = await engine.recheck(journal.records[0].key);
  assert.equal(result.eta_state, 'manager_review_required'); assert.equal(site.clicks, 1);
  // Live ClientReview evidence: Accept can publish a separate manager date
  // twenty hours later while the partner reminder retains the approved 5 PM.
  // Acceptance alone must never clear the mismatch or authorize another Add.
  site.orders[0].eta_due = etaFields(approved.target + 20 * 60 * 60 * 1000).input;
  const mismatched = await engine.recheck(journal.records[0].key);
  assert.notEqual(mismatched.eta_state, 'queue_confirmed');
  assert.equal(mismatched.verificationPending, true); assert.equal(mismatched.verified, false); assert.equal(site.clicks, 1);
  assert.equal(site.snapshot.reminders.length, 1);
  // Only exact published readback clears the outstanding verification.
  delete site.snapshot.workflows[0].eta_review_pending;
  site.orders[0].eta_due = etaFields(approved.target).input;
  // A manager edit can fix the queue yet move the partner reminder four
  // hours earlier. Exact queue text cannot conceal a mismatched reminder.
  const originalDue = site.snapshot.reminders[0].due;
  site.snapshot.reminders[0].due = etaFields(approved.target - 4 * 60 * 60 * 1000).input;
  const split = await engine.recheck(journal.records[0].key);
  assert.equal(split.verified, false); assert.equal(split.verificationPending, true);
  assert.equal(site.clicks, 1); assert.equal(site.snapshot.reminders.length, 1);
  site.snapshot.reminders[0].due = originalDue;
  const accepted = await engine.recheck(journal.records[0].key);
  assert.equal(accepted.queuePending, false); assert.equal(accepted.eta_state, 'queue_confirmed'); assert.equal(site.clicks, 1);
  assert.equal(site.snapshot.reminders.length, 1);
});

test('A blank date with no explicit review evidence remains a failure to confirm the queue; never fabricate a date or an approval state', async () => {
  const f = await initial(), plan = await makePlan('sla', f.order, f.snapshot, f.account, NOW), site = new FakeSite(f);
  site.orders[0].eta_comment = plan.comment;
  await assert.rejects(() => Site.prototype.verifyQueueETA.call(site, plan, f.snapshot), error => error.code === 'PACE_QUEUE_DATE_MISSING' && error.eta_state === 'queue_date_missing');
  assert.equal(site.orders[0].eta_due, ''); assert.equal(site.clicks, 0);
  site.orders[0].eta_due = etaFields(plan.target).input.replace('5:00 PM', '1:00 PM');
  await assert.rejects(() => Site.prototype.verifyQueueETA.call(site, plan, f.snapshot), error => error.code === 'PACE_QUEUE_MISMATCH');
  f.snapshot.workflows[0].eta_review_pending = true;
  await assert.rejects(() => Site.prototype.verifyQueueETA.call(site, plan, f.snapshot), error => error.code === 'PACE_QUEUE_MISMATCH', 'Pending approval concealed a conflicting published date');
});
