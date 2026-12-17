import test from 'node:test';
import assert from 'node:assert/strict';
import { Engine } from '../eta/lib/engine.js';
import { blocked } from '../eta/lib/journal.js';
import * as R from '../eta/lib/rules.js';
import { fixture as baseFixture, FakeJournal, FakeSite, NOW } from './fixtures.mjs';
async function fixture(mode) { const result = await baseFixture(mode); result.order.mode = 'Ground'; return result; }

test('A blank Ground comment with an overdue matching ETA receives a revision instead of being skipped', async () => {
  const f = await fixture('sla');
  f.snapshot.workflows[0].sla = '09/29/2026 01:00 PM [NB]';
  f.order.eta_comment = '';
  f.order.sla_expiration = '6d 0m';
  const plan = await R.makePlan('ground', f.order, f.snapshot, f.account, NOW);
  assert.equal(plan.action, 'revision');
  assert.equal(plan.base_eta, '2026-09-22T17:00:00-04:00');
  assert.equal(R.easternISO(plan.target), '2026-09-29T17:00:00-04:00');
  assert.deepEqual(plan.old_reminder, f.snapshot.reminders[0]);
  assert.deepEqual(plan.reminders_before, R.remindersContent(f.snapshot.reminders));
  assert.equal(plan.auto_ready, true);
  assert.notEqual(plan.comment, R.COMMENT);
});

test('Ground fills a blank overdue comment through one verified save and preserves every previous reminder', async () => {
  const f = await fixture('sla');
  f.snapshot.workflows[0].sla = '09/29/2026 01:00 PM [NB]';
  f.order.eta_comment = '';
  const site = new FakeSite(f), journal = new FakeJournal();
  await new Engine(site, journal, async () => {}, () => NOW).fillGround();
  assert.equal(site.clicks, 1);
  assert.equal(journal.records[0].status, 'saved');
  assert.equal(journal.records[0].before.action, 'revision');
  assert.deepEqual(site.snapshot.reminders[0], f.snapshot.reminders[0]);
  assert.equal(site.snapshot.reminders.length, f.snapshot.reminders.length + 1);
  assert.equal(site.orders[0].eta_comment, journal.records[0].comment);
});

test('Blank Ground comments still receive the standard initial note at a healthy SLA when no ETA exists', async () => {
  const f = await fixture('ground');
  f.order.sla_expiration = '6d 3h';
  f.order.sla_red = false;
  const plan = await R.makePlan('ground', f.order, f.snapshot, f.account, NOW);
  assert.equal(plan.action, 'initial');
  assert.equal(plan.comment, R.COMMENT);
  assert.equal(R.easternISO(plan.target), '2026-09-29T17:00:00-04:00');
});

test('Suspended but unfinished Ground workflows can receive a missing initial ETA', async () => {
  const f = await fixture('ground');
  f.order.task_status = 'Task Suspended';
  f.snapshot.workflows[0].suspended = '09/23/2026 09:00 AM';
  const plan = await R.makePlan('ground', f.order, f.snapshot, f.account, NOW);
  assert.equal(plan.action, 'initial');
  assert.equal(plan.notice_workflow.external_id, 'P-001');
  assert.equal(plan.comment, R.COMMENT);
  for (const ended of ['completed', 'delivered', 'cancelled']) {
    const snapshot = structuredClone(f.snapshot);
    snapshot.workflows[0][ended] = '09/23/2026 09:00 AM';
    await assert.rejects(() => R.makePlan('ground', f.order, snapshot, f.account, NOW), /uniquely match/);
  }
});

test('A blank queue cell with a current existing ETA needs reconciliation and never appends a duplicate', async () => {
  for (const due of ['09/23/2026 11:00 AM', '09/29/2026 05:00 PM']) {
    const f = await fixture('sla');
    f.order.eta_comment = '';
    f.snapshot.reminders[0].due = due;
    f.snapshot.reminders[0].description = '(ETA) ' + R.COMMENT;
    await assert.rejects(() => R.makePlan('ground', f.order, f.snapshot, f.account, NOW), error => {
      assert.equal(error.outcome, 'Needs review');
      assert.match(error.message, /queue ETA comment is blank/);
      assert.match(error.message, /current ETA already exists/);
      return true;
    });
    const site = new FakeSite(f), journal = new FakeJournal();
    await new Engine(site, journal, async () => {}, () => NOW).fillGround();
    assert.equal(site.clicks, 0);
    assert.equal(journal.records.length, 0);
    assert.deepEqual(site.snapshot.reminders, f.snapshot.reminders);
  }
});

test('In-app Ground correction requires unambiguous, nonconflicting reminder evidence', async () => {
  const f = await fixture('ground');
  const reminder = {due:'09/24/2026 05:00 PM', description:'(ETA) Current comment.', related:R.related(f.snapshot.workflows[0])};
  f.snapshot.reminders.push(reminder);
  const check = (order, snapshot) => R.makeCorrectionPlan('ground', order, snapshot, f.account, NOW, {reconcile:true});
  assert.equal((await check(f.order,f.snapshot)).comment,'Current comment.');
  await assert.rejects(() => R.makeCorrectionPlan('ground',f.order,f.snapshot,f.account,NOW), /queue and product/);
  await assert.rejects(() => check({...f.order,eta_due:'09/22/2026 05:00 PM'}, f.snapshot), /no longer qualifies/);
  await assert.rejects(() => check({...f.order,eta_red:true}, f.snapshot), /no longer qualifies/);
  await assert.rejects(() => check(f.order,{...f.snapshot,reminders:[reminder,{...reminder}]}), /no longer qualifies/);
  await assert.rejects(() => check(f.order,{...f.snapshot,reminders:[{...reminder,approval_state:'pending'}]}), /pending ETAReview/);
  const completed = {...f.snapshot.workflows[0],external_id:'P-002',completed:'09/22/2026 01:00 PM'};
  await assert.rejects(() => check(f.order,{...f.snapshot,workflows:[...f.snapshot.workflows,completed]}), /no longer qualifies/);
});

test('Blank Ground revisions retain conflicting-reminder and stale-deadline guards', async () => {
  const f = await fixture('sla');
  f.snapshot.workflows[0].sla = '09/29/2026 01:00 PM [NB]';
  f.order.eta_comment = '';
  f.snapshot.reminders.push({ ...f.snapshot.reminders[0], description: '(ETA) A conflicting prior comment.' });
  await assert.rejects(() => R.makePlan('ground', f.order, f.snapshot, f.account, NOW), /conflicting comments/);
  f.snapshot.reminders.pop();
  f.snapshot.reminders[0].due = '09/01/2026 05:00 PM';
  assert.equal(R.dateText((await R.makePlan('ground', f.order, f.snapshot, f.account, NOW)).target), '09/29/2026');
});

test('An overdue saved Ground blank needs a new client date before another verified update', async () => {
  const site = new FakeSite(await fixture('ground')), journal = new FakeJournal();
  await new Engine(site, journal, async () => {}, () => NOW).fillGround();
  const initial = structuredClone(journal.records[0]), originalReminder = structuredClone(site.snapshot.reminders[0]);
  site.orders[0].eta_comment = ''; site.orders[0].eta_red = true;
  const later = initial.eta + 60000;
  await assert.rejects(R.makePlan('ground', site.orders[0], site.snapshot, site.account, later), /already past/);
  site.snapshot.workflows[0].sla = '10/06/2026 01:00 PM [NB]';
  const plan = await R.makePlan('ground', site.orders[0], site.snapshot, site.account, later);
  assert.equal(blocked(journal.records, plan), undefined);
  assert.equal(plan.action, 'revision');
  await new Engine(site, journal, async () => {}, () => later).fillGround();
  assert.equal(site.clicks, 2);
  assert.equal(journal.records.length, 2);
  assert.ok(journal.records.every(record => record.status === 'saved'));
  assert.deepEqual(site.snapshot.reminders[0], originalReminder);
  assert.equal(R.easternISO(journal.records[1].eta), '2026-10-06T17:00:00-04:00');
  assert.notEqual(journal.records[1].key, initial.key);
});

test('Uncertain and submitting prior saves continue blocking blank Ground revisions without resubmission', async () => {
  const f = await fixture('sla');
  f.snapshot.workflows[0].sla = '09/29/2026 01:00 PM [NB]';
  f.order.eta_comment = '';
  const plan = await R.makePlan('ground', f.order, f.snapshot, f.account, NOW);
  const earlier = { key: 'earlier-save', order_key: plan.order.key, order_url: plan.order.url, account: plan.account, eta: R.parseTime(f.snapshot.reminders[0].due), before: { related: plan.related }, updated: new Date(NOW - 60000).toISOString() };
  for (const status of ['submitting', 'uncertain']) {
    const record = { ...earlier, status };
    assert.equal(blocked([record], plan), record);
    const site = new FakeSite(f), journal = new FakeJournal();
    journal.records = [record];
    await new Engine(site, journal, async () => {}, () => NOW).fillGround();
    assert.equal(site.clicks, 0);
    assert.equal(journal.records.length, 1);
    assert.equal(journal.records[0].status, status);
  }
});

test('Ground ignores ETA reminders belonging to another product when filling the blank matching product', async () => {
  const f = await fixture('ground'), w = f.snapshot.workflows[0];
  f.snapshot.reminders.push({ due: '10/02/2026 05:00 PM', description: '(ETA) Existing unrelated update.', related: R.related({ ...w, product: 'Other product' }) });
  const plan = await R.makePlan('ground', f.order, f.snapshot, f.account, NOW);
  assert.equal(plan.action, 'initial');
  assert.equal(plan.comment, R.COMMENT);
  assert.equal(plan.reminders_before.length, 1);
});

test('Reminder edit-control renumbering does not invalidate a plan, but all reminder evidence remains protected', async () => {
  const f = await fixture('sla'), plan = await R.makePlan('ground', f.order, f.snapshot, f.account, NOW);
  const fresh = structuredClone(plan);
  fresh.old_reminder.edit_id = 'ctl00_new_row_Edit';
  fresh.old_reminder.edit_href = "javascript:__doPostBack('renumbered-row','')";
  assert.equal(R.unchangedPlan(plan, fresh), true);
  for (const patch of [
    { due: '09/22/2026 05:01 PM' },
    { description: '(ETA) Changed prior wording.' },
    { related: 'Other product (09/10/2026 10:20 AM)' },
  ]) {
    const changed = structuredClone(fresh);
    Object.assign(changed.old_reminder, patch);
    assert.equal(R.unchangedPlan(plan, changed), false);
  }
  assert.equal(R.unchangedPlan(plan, { ...fresh, old_reminder: null }), false);
  assert.equal(R.unchangedPlan({ ...plan, old_reminder: null }, { ...fresh, old_reminder: null }), true);
});
