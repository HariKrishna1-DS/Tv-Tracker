import test from 'node:test';
import assert from 'node:assert/strict';
import { Engine } from '../eta/lib/engine.js';
import { blocked } from '../eta/lib/journal.js';
import { makePlan, makeCorrectionPlan, reviewManualComment, reviewExcelComment, parseTime, dateText, parts, COMMENT, currentReminder } from '../eta/lib/rules.js';
import { fixture, FakeSite, FakeJournal, NOW } from './fixtures.mjs';

async function setup(mode = 'sla', due = '09/29/2026 09:30 AM') {
  const source = await fixture('sla'); source.order.mode = mode === 'sla' ? 'Online' : 'Ground';
  source.snapshot.reminders[0].due = due;
  source.snapshot.reminders[0].description = '(ETA) The county review is underway. We will provide the completed search by the current ETA.';
  source.order.eta_due = due; source.order.eta_comment = source.snapshot.reminders[0].description.slice(6);
  const site = new FakeSite(source), journal = new FakeJournal(), events = [];
  site.submit = async function () {
    this.clicks++;
    if (this.confirmSave) {
      const time = parts(this.plan.target), dueText = dateText(this.plan.target) + ` ${String(time.hour % 12 || 12).padStart(2, '0')}:${String(time.minute).padStart(2, '0')} ${time.hour >= 12 ? 'PM' : 'AM'}`;
      this.snapshot.reminders.push({ due: dueText, description: '(ETA) ' + this.plan.comment, related: this.plan.related });
      this.order.eta_due = dueText; this.order.eta_comment = this.plan.comment;
    }
    if (this.submitHook) await this.submitHook();
  };
  const engine = new Engine(site, journal, async event => events.push(structuredClone(event)), () => NOW);
  const rows = await engine.preview(mode);
  return { source, site, journal, events, engine, rows, mode };
}
const edited = 'The operator confirmed that the current county review is continuing. The existing ETA is unchanged.';
const prepared = async value => value.engine.prepareCorrection(value.mode, value.rows[0], value.source.account);
const reviewed = row => ({ ...row, plan: reviewManualComment(row.plan, edited, { reviewer: 'Tester', now: NOW }) });

test('Current ETAs with nonzero seconds are rejected before a correction can reach approval or the reminder form', async () => {
  const value = await setup('sla', '09/29/2026 09:30:15 AM');
  assert.equal(value.rows[0].status, 'Already updated');
  await assert.rejects(prepared(value), /includes seconds.*cannot preserve/);
  assert.equal(value.site.plan, undefined);
  assert.equal(value.site.clicks, 0); assert.equal(value.journal.records.length, 0);
});

test('Preparing a current ETA correction only reads, preserves its exact time and cannot auto-submit unchanged wording', async () => {
  for (const mode of ['sla', 'ground']) {
    const value = await setup(mode), beforeEvents = value.events.length;
    assert.equal(value.rows[0].status, 'Already updated'); assert.equal(value.site.opens, 0);
    const row = await prepared(value);
    assert.equal(row.manual_correction, true); assert.equal(row.candidate, false);
    assert.equal(row.plan.action, 'correction'); assert.equal(row.plan.auto_ready, false);
    assert.equal(row.plan.target, parseTime(value.source.order.eta_due));
    assert.equal(row.plan.comment, value.source.order.eta_comment);
    assert.equal(value.site.clicks, 0); assert.equal(value.journal.records.length, 0); assert.equal(value.events.length, beforeEvents);
    await assert.rejects(value.engine.apply([row], [{ id: row.id }]), /Edit and review/);
    assert.throws(() => reviewManualComment(row.plan, row.plan.comment, { reviewer: 'Tester', now: NOW }), /Change the current/);
    assert.throws(() => reviewExcelComment(row.plan, ' ' + row.plan.comment + ' ', { reviewer: 'Tester', now: NOW }), /Change the current/);
  }
});

test('Explicitly approved correction preserves current 9:30 AM ETA, every old reminder and exact operator wording', async () => {
  const value = await setup(), baseline = structuredClone(value.site.snapshot.reminders), row = reviewed(await prepared(value));
  await value.engine.apply([row], [{ id: row.id }]);
  assert.equal(value.site.clicks, 1); assert.equal(value.journal.records[0].status, 'saved');
  assert.equal(value.site.order.eta_due, '09/29/2026 09:30 AM'); assert.equal(value.site.order.eta_comment, edited);
  assert.deepEqual(value.site.snapshot.reminders.slice(0, baseline.length), baseline);
  assert.equal(value.journal.records[0].before.comment_review.type, 'manual');
  await value.engine.apply([row], [{ id: row.id }]); assert.equal(value.site.clicks, 1);
});

test('Correction permits an earlier verified same-ETA save but never an unresolved operation on the order', async () => {
  for (const status of ['saved', 'uncertain', 'submitting']) {
    const value = await setup('ground', '09/29/2026 05:00 PM');
    value.journal.records.push({ key: 'prior-normal-save', order_key: value.site.order.key, order_url: value.site.order.url, account: value.site.account, status, eta: parseTime(value.site.order.eta_due), mode: 'ground', before: { related: value.site.snapshot.reminders[0].related }, updated: new Date(NOW - 1000).toISOString() });
    if (status === 'saved') {
      const row = reviewed(await prepared(value)); assert.equal(blocked(value.journal.records, row.plan), undefined);
      await value.engine.apply([row], [{ id: row.id }]); assert.equal(value.site.clicks, 1);
    } else { await assert.rejects(prepared(value), /earlier save needs confirmation/); assert.equal(value.site.opens, 0); assert.equal(value.site.clicks, 0); }
  }
});

test('Corrected same-date reminders remain usable for a later overdue automatic revision and another explicit correction', async () => {
  const value = await setup(), first = reviewed(await prepared(value));
  await value.engine.apply([first], [{ id: first.id }]);
  const again = await value.engine.preview('sla'), second = await value.engine.prepareCorrection('sla', again[0], value.site.account);
  assert.notEqual(second.plan.operation_key, first.plan.operation_key); assert.equal(second.plan.comment, edited);
  const anotherComment = 'The operator confirmed the latest county status. The current ETA date and time remain unchanged.';
  second.plan = reviewManualComment(second.plan, anotherComment, { reviewer: 'Tester', now: NOW });
  await value.engine.apply([second], [{ id: second.id }]);
  assert.equal(value.site.clicks, 2); assert.equal(value.journal.records.length, 2);
  assert.equal(value.site.snapshot.reminders.length, 3); assert.equal(value.site.order.eta_due, '09/29/2026 09:30 AM');
  const now = first.plan.target + 60000;
  const normal = await makePlan('sla', value.site.order, value.site.snapshot, value.site.account, now);
  assert.equal(normal.action, 'revision'); assert.equal(normal.old_reminder.description, '(ETA) ' + anotherComment);
  assert.equal(dateText(normal.target), '10/01/2026'); assert.equal(parts(normal.target).hour, 17);
});

test('Ambiguous abbreviated current comments never resolve conflicting same-deadline reminders', async () => {
  const value = await setup(), initial = value.site.snapshot.reminders[0];
  value.site.snapshot.reminders.push({ ...initial, description: initial.description + ' Different operator instruction.' });
  value.site.order.eta_comment = value.site.order.eta_comment.slice(0, 40) + '...';
  assert.throws(() => currentReminder(value.site.order, value.site.snapshot.workflows[0], value.site.snapshot.reminders, NOW), /conflicting comments/);
  await assert.rejects(prepared(value), /conflicting comments/); assert.equal(value.site.clicks, 0);
});

test('Manual correction blocks suspended or unsupported statuses, unknown current values and unreadable notes', async () => {
  const changes = [
    value => { value.site.order.task_status = 'Workflow Suspended'; },
    value => { value.site.order.task_status = 'Completed'; },
    value => { value.site.order.eta_due = ''; },
    value => { value.site.order.eta_comment = ''; },
    value => { value.site.order.eta_comment = 'A different current queue comment.'; },
    value => { value.site.snapshot.notes_issue = 'The current order notes could not be read.'; },
    value => { value.site.snapshot.reminders[0].due = '09/22/2026 09:30 AM'; },
  ];
  for (const change of changes) {
    const value = await setup(); change(value);
    await assert.rejects(prepared(value)); assert.equal(value.site.clicks, 0); assert.equal(value.journal.records.length, 0);
  }
});

test('Final correction approval rechecks current comment, target, status and reminder source', async () => {
  const changes = [
    value => { value.site.order.eta_comment = 'Another operator changed the queue comment.'; },
    value => { value.site.order.eta_due = '09/30/2026 09:30 AM'; },
    value => { value.site.order.task_status = 'Workflow Suspended'; },
    value => { value.site.snapshot.reminders[0].description += ' Changed source.'; },
  ];
  for (const change of changes) {
    const value = await setup(), row = reviewed(await prepared(value)); change(value);
    await value.engine.apply([row], [{ id: row.id }]); assert.equal(value.site.clicks, 0); assert.equal(value.journal.records.length, 0);
  }
});

test('Full manual text preserves initial and revision wording without appending a different deadline', async () => {
  for (const mode of ['ground', 'sla']) {
    const value = await fixture(mode), plan = await makePlan(mode, value.order, value.snapshot, value.account, NOW);
    const text = 'Exact operator wording.\nA second line with no appended template.';
    const revised = reviewManualComment(plan, text, { reviewer: 'Tester', now: NOW });
    assert.equal(revised.comment, text); assert.equal(revised.target, plan.target); assert.equal(revised.operation_key, plan.operation_key);
    if (mode === 'ground') assert.equal(revised.comment_review.original_comment, COMMENT);
  }
});
