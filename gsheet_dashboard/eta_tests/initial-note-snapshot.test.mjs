import test from 'node:test';
import assert from 'node:assert/strict';
import { makePlan, reviewETA, unchangedPlan } from '../eta/lib/rules.js';
import { etaFields, etaSubmission } from '../eta/lib/eta.js';
import { Engine } from '../eta/lib/engine.js';
import { pageCommand } from '../eta/lib/page.js';
import { fixture, FakeSite, FakeJournal, NOW } from './fixtures.mjs';

async function initialFixture(mode) {
  const f = await fixture('ground');
  f.order.mode = mode === 'ground' ? 'Ground' : 'Online';
  f.snapshot.workflows[0].sla = mode === 'ground' ? '09/29/2026 01:00 PM [NB]' : '09/22/2026 01:00 PM [NB]';
  f.snapshot.notes = [{ timestamp: '2026-09-21 09:00', text: 'Product [Full Title] Search assigned.' }];
  return f;
}

// Execute the production, serializable page function against a minimal visible
// form. This exercises its actual pre-Add checks without an operational site.
export function preparedForm(f, plan, { telerik = false, now = NOW } = {}) {
  const C = '#ctl00_ContentPlaceHolder1_', visible = { getClientRects: () => [{ width: 100, height: 20 }] };
  const cell = innerText => ({ innerText, tagName: 'TD' });
  const w = f.snapshot.workflows[0], headers = Array(20).fill(''), values = Array(20).fill('');
  Object.assign(headers, { 2: 'Product', 3: 'External Product Number', 7: 'Arrival Time', 9: 'Completed Time', 10: 'Delivery Time', 11: 'Cancelled Time', 13: 'SLA/NB' });
  Object.assign(values, { 2: w.product, 3: w.external_id, 7: w.arrival, 13: w.sla });
  const row = { id: C.slice(1) + 'grdWorkflowInstances_ctl00__0', children: values.map(cell), querySelector: selector => selector.includes('Add Reminder') ? { id: w.alarm_id, getAttribute: () => w.alarm_action } : { value: w.public_id } };
  const products = { querySelectorAll: selector => selector === 'thead th' ? headers.map(cell) : [row] };
  const notes = { rows: [{ cells: ['Flag', 'TimeStamp', 'User', 'Comments'].map(cell) }, ...f.snapshot.notes.map(n => ({ cells: ['', n.timestamp, 'Tester', n.text].map(cell) }))], querySelectorAll: () => [] };
  const fields = etaFields(plan.target);
  const date = { ...visible, id: telerik ? C.slice(1) + 'ucReminders_rdpETADate_dateInput' : 'fixtureDate', type: 'text', value: fields.input, closest: () => null };
  const selected = new Date(fields.year, fields.month - 1, fields.day, fields.hour, fields.minute);
  const picker = { get_selectedDate: () => selected, set_selectedDate() {}, get_textBox: () => date, get_dateInput: () => ({ get_selectedDate: () => selected }) };
  const clientState = { value: JSON.stringify({ enabled: true, validationText: etaSubmission(plan).postback, valueAsString: etaSubmission(plan).postback }) };
  const postedDate = { value: etaSubmission(plan).postback };
  const desc = { ...visible, maxLength: -1, value: plan.comment };
  const radio = { checked: true, labels: [{ innerText: 'ETA' }] };
  let clicks = 0;
  const add = { ...visible, innerText: 'Add', click: () => clicks++ };
  const popup = { ...visible, contains: value => value === desc, querySelectorAll: selector => selector === 'input[type="radio"]' ? [radio]
    : selector.includes('RadDatePicker') ? [{ querySelectorAll: () => [date] }] : [add] };
  const elements = new Map([
    [C + 'grdWorkflowInstances_ctl00', products],
    [C + 'OrderWorkflowDetails1_pnlOrderDetailsHeader', { innerText: f.order.number }],
    [C + 'ucReminders_pnlReminder', { innerText: 'You have no reminders set.', querySelectorAll: () => [] }],
    [C + 'OrderCommentControl1_dgComments', notes],
    [C + 'OrderCommentControl1_ProductsDdl', { selectedOptions: [{ textContent: 'ALL' }] }],
    [C + 'ucReminders_PopupAddEditReminder', popup], [C + 'ucReminders_txtDescription', desc],
  ]);
  elements.set('#' + date.id + '_ClientState', clientState);
  elements.set('#' + date.id.replace(/_dateInput$/, ''), postedDate);
  const document = { body: { innerText: `You are currently logged in as ${f.account}. ` }, querySelector: selector => elements.get(selector), getElementById: id => elements.get('#' + id), querySelectorAll: () => [] };
  const location = { origin: 'https://tv.datatracetitle.com', pathname: '/OrderOverview.aspx', href: f.order.url };
  class Clock extends Date { static now() { return now; } }
  const command = new Function('document', 'location', 'getComputedStyle', 'Date', 'window', 'return (' + pageCommand.toString() + ');')(document, location, () => ({ visibility: 'visible' }), Clock, { $find: () => picker });
  const args = { account: f.account, order: f.order, mode: plan.mode, plan: { ...plan, date: fields.displayDate, eta_input: fields, eta_submission: etaSubmission(plan) }, workflows: f.snapshot.workflows, reminders: [] };
  return { submit: () => command('submit', args), clicks: () => clicks, notes, fields: { date, desc, clientState, postedDate, selected }, elements, args };
}

for (const mode of ['sla', 'ground']) {
  test(`${mode}: a blank ETA retains actual notes when reviewed through pencil or Excel`, async () => {
    const f = await initialFixture(mode);
    const plan = await makePlan(mode, f.order, f.snapshot, f.account, NOW);
    assert.equal(plan.action, 'initial');
    assert.deepEqual(plan.notes_snapshot, f.snapshot.notes, 'An empty baseline falsely reports existing notes as new changes');
    for (const source of ['manual', 'excel']) {
      const eta = etaFields(plan.target);
      const reviewed = reviewETA(plan, { date: eta.date, time: '14:30', comment: 'Reviewed initial ETA wording.' }, { reviewer: f.account, now: NOW, source });
      assert.deepEqual(reviewed.notes_snapshot, f.snapshot.notes);
      assert.equal(etaFields(reviewed.target).time, '14:30');
      assert.equal(reviewed.comment, 'Reviewed initial ETA wording.');
      assert(unchangedPlan({ ...reviewed, target: plan.target }, plan));
    }
  });

  test(`${mode}: changed notes after approving a blank ETA prevent preparation and submission`, async () => {
    const site = new FakeSite(await initialFixture(mode)), journal = new FakeJournal(), events = [];
    const engine = new Engine(site, journal, async event => events.push(event), () => NOW);
    const rows = await engine.preview(mode);
    assert.equal(rows[0].status, 'Proposed');
    site.snapshot.notes[0].text = 'Order instructions changed after review.';
    await engine.apply(rows, [{ id: rows[0].id }]);
    assert.equal(site.clicks, 0);
    assert.equal(site.plan, undefined);
    assert.equal(journal.records.length, 0);
    assert(events.some(event => /order notes changed/i.test(event.result?.detail || '')));
  });

  test(`${mode}: approving the unchanged draft with existing notes saves once and replay does not duplicate it`, async () => {
    const site = new FakeSite(await initialFixture(mode)), journal = new FakeJournal();
    const engine = new Engine(site, journal, async () => {}, () => NOW), rows = await engine.preview(mode);
    const base = rows[0].plan;
    rows[0].plan = reviewETA(base, { ...etaFields(base.target), comment: base.comment }, { reviewer: site.account, now: NOW });
    const originalPrepare = site.prepare.bind(site);
    site.prepare = async plan => {
      assert.deepEqual(plan.notes_snapshot, site.snapshot.notes);
      assert.equal(etaFields(plan.target).time, '17:00');
      assert.equal(plan.comment, base.comment);
      await originalPrepare(plan);
    };
    await engine.apply(rows, [{ id: rows[0].id }]);
    assert.equal(site.clicks, 1);
    assert.equal(journal.records[0].status, 'saved');
    await engine.apply(rows, [{ id: rows[0].id }]);
    assert.equal(site.clicks, 1);
  });

  test(`${mode}: a blank filled directly in TitleVision after preview is never submitted again`, async () => {
    const site = new FakeSite(await initialFixture(mode)), journal = new FakeJournal();
    const engine = new Engine(site, journal, async () => {}, () => NOW), rows = await engine.preview(mode), plan = rows[0].plan;
    site.orders[0].eta_comment = 'Updated directly by the operator.';
    site.orders[0].eta_due = etaFields(plan.target).input;
    site.snapshot.reminders.push({ due: etaFields(plan.target).input, description: '(ETA) Updated directly by the operator.', related: plan.related });
    await engine.apply(rows, [{ id: rows[0].id }]);
    assert.equal(site.clicks, 0);
    assert.equal(journal.records.length, 0);
    const fresh = await engine.preview(mode, true);
    assert.equal(fresh[0].plan, null);
    assert.equal(site.snapshot.reminders.length, 1);
  });

  for (const source of ['excel', 'manual']) {
    test(`${mode}: the production pre-save check accepts unchanged initial notes and exact ${source} fields`, async () => {
      const f = await initialFixture(mode), base = await makePlan(mode, f.order, f.snapshot, f.account, NOW);
      const plan = reviewETA(base, { date: etaFields(base.target).date, time: source === 'excel' ? '17:00' : '14:30', comment: base.comment }, { reviewer: f.account, now: NOW, source });
      const form = preparedForm(f, plan), receipt = await form.submit();
      assert.deepEqual(receipt, { clicked: true });
      assert.equal(form.clicks(), 1);
      assert.equal(form.fields.date.value, etaFields(plan.target).input);
      assert.equal(form.fields.desc.value, base.comment);
    });
  }

  test(`${mode}: a real note change immediately before Add still prevents submission`, async () => {
    const f = await initialFixture(mode), base = await makePlan(mode, f.order, f.snapshot, f.account, NOW);
    const plan = reviewETA(base, { ...etaFields(base.target), comment: base.comment }, { reviewer: f.account, now: NOW });
    const form = preparedForm(f, plan);
    form.notes.rows[1].cells[3].innerText = 'Instructions changed after preparing the form.';
    const receipt = await form.submit();
    assert.equal(receipt.not_submitted, true);
    assert.match(receipt.error, /Order comments changed before saving/);
    assert.equal(form.clicks(), 0);
  });

  test(`${mode}: an incorrect time or changed comment still prevents Add after the snapshot fix`, async () => {
    const f = await initialFixture(mode), base = await makePlan(mode, f.order, f.snapshot, f.account, NOW);
    const plan = reviewETA(base, { ...etaFields(base.target), comment: base.comment }, { reviewer: f.account, now: NOW });
    for (const mutate of [form => form.fields.date.value = etaFields(plan.target).displayDate + ' 9:00 AM', form => form.fields.desc.value = 'Unexpected replacement']) {
      const form = preparedForm(f, plan); mutate(form);
      const receipt = await form.submit();
      assert.equal(receipt.not_submitted, true);
      assert.match(receipt.error, /TitleVision changed the ETA/);
      assert.equal(form.clicks(), 0);
    }
  });

  test(`${mode}: standard initial wording remains independent of explicitly unreadable notes`, async () => {
    const f = await initialFixture(mode); f.snapshot.notes = []; f.snapshot.notes_issue = 'Show ALL product comments before previewing.';
    const base = await makePlan(mode, f.order, f.snapshot, f.account, NOW);
    const plan = reviewETA(base, { ...etaFields(base.target), comment: base.comment }, { reviewer: f.account, now: NOW });
    const form = preparedForm(f, plan);
    form.elements.get('#ctl00_ContentPlaceHolder1_OrderCommentControl1_ProductsDdl').selectedOptions[0].textContent = 'One product';
    assert.deepEqual(await form.submit(), { clicked: true });
    assert.equal(form.clicks(), 1);
  });
}
