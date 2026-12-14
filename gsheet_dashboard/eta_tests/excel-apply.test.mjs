import test from 'node:test';
import assert from 'node:assert/strict';
import { Engine } from '../eta/lib/engine.js';
import { reviewExcelComment, reviewComment, reviewETA, commentFor, orderKey, related, dateText, COMMENT_NOTE_LIMIT } from '../eta/lib/rules.js';
import { createPreviewWorkbook, encodeWorkbook, decodeWorkbook, validateWorkbook } from '../eta/lib/excel.js';
import { etaFields } from '../eta/lib/eta.js';
import { fixture, FakeJournal, FakeSite, NOW } from './fixtures.mjs';

async function setup(mode = 'sla') {
  const site = new FakeSite(await fixture(mode)), journal = new FakeJournal(), events = [];
  const engine = new Engine(site, journal, async event => events.push(structuredClone(event)), () => NOW);
  return { site, journal, events, engine, rows: await engine.preview(mode) };
}
function upload(row, comment) { row.plan = reviewExcelComment(row.plan, comment, { reviewer: row.plan.account, now: NOW }); return row.plan; }

test('Downloaded workbook values reach the synthetic Ground and Online save unchanged at 5 PM and 2:30 PM', async () => {
  for(const mode of ['ground','sla']) for(const [value,clock,label] of [['5:00 PM','17:00','5:00 PM'],[14.5/24,'14:30','2:30 PM']]) {
    const {site,journal,engine,rows}=await setup(mode),row=rows[0];
    const book=createPreviewWorkbook({rows,account:site.account,mode,previewId:'time-pipeline',revision:1,createdAt:NOW});
    const workbook=await decodeWorkbook(await encodeWorkbook(book),book.filename),main=workbook.sheets.find(sheet=>sheet.name==='Orders');
    main.rows[1][main.rows[0].indexOf('ETA Time')]=value;
    main.rows[1][main.rows[0].indexOf('ETA Comment')]=`Operations reviewed this exact ${label} update.`;
    const reviewed=validateWorkbook(book,workbook); assert.equal(reviewed.valid,true,JSON.stringify(reviewed.errors));
    row.plan=reviewETA(row.plan,reviewed.entries[0],{reviewer:site.account,now:NOW});
    assert.equal(row.plan.eta_review.time,clock);
    await engine.apply(rows,[{id:row.id}]);
    assert.equal(site.clicks,1); assert.equal(journal.records[0].status,'saved');
    assert.equal(etaFields(site.plan.target).time,clock); assert.equal(etaFields(journal.records[0].eta).time,clock);
    assert.equal(site.orders[0].eta_comment,reviewed.entries[0].comment);
    assert.equal(etaFields(site.plan.target).input,site.snapshot.reminders.at(-1).due.replace(/ 0(\d):/,' $1:'));
  }
});

test('Excel preserves exact initial and revision wording through preparation, verified save and audit', async () => {
  for (const mode of ['ground', 'sla']) {
    const { site, journal, events, engine, rows } = await setup(mode), row = rows[0], before = structuredClone(row.plan);
    const comment = '  Hello, the operations team reviewed this order.\nPlease retain the reference: café & county copy.  ';
    const reviewed = upload(row, comment);
    assert.equal(commentFor(reviewed), comment);
    assert.equal(reviewed.target, before.target); assert.equal(reviewed.operation_key, before.operation_key);
    assert.deepEqual(reviewed.workflow, before.workflow); assert.deepEqual(reviewed.reminders_before, before.reminders_before);
    await engine.apply(rows, [{ id: row.id }]);
    assert.equal(site.clicks, 1); assert.equal(site.plan.comment, comment); assert.equal(site.plan.target, before.target);
    assert.equal(site.orders[0].eta_comment, comment); assert.equal(site.orders[0].eta_due, dateText(before.target) + ' 05:00 PM');
    assert.equal(journal.records[0].status, 'saved'); assert.equal(journal.records[0].comment, comment); assert.equal(journal.records[0].eta, before.target);
    assert.equal(journal.records[0].before.comment_review.type, 'excel');
    assert.equal(journal.records[0].before.comment_review.note, comment);
    assert.equal(journal.records[0].before.comment_review.original_comment, before.comment);
    assert.equal(journal.records[0].before.comment_review.by, site.account);
    assert.deepEqual(site.snapshot.reminders.slice(0, -1), mode === 'sla' ? [before.old_reminder] : []);
    assert.equal(events.findLast(e => e.result).result.saved_update.comment, comment);
    assert.deepEqual(events.at(-1).runSummary, { filled: 1, skipped: 0, failed: 0, total: 1, pending: 0, uncertain: 0, confirmation: 0 });
  }
});

test('Excel review retains the original automatic draft when replacing an earlier operator review', async () => {
  const { rows } = await setup(), plan = rows[0].plan;
  const custom = reviewComment(plan, { type: 'custom', note: 'Operator verified the county response is pending.' }, { reviewer: 'First reviewer', now: NOW });
  const first = reviewExcelComment(custom, 'First spreadsheet wording.', { reviewer: 'Second reviewer', now: NOW });
  const second = reviewExcelComment(first, 'Second spreadsheet wording.', { reviewer: 'Third reviewer', now: NOW });
  assert.equal(second.comment_review.original_comment, plan.comment);
  assert.equal(second.comment_review.note, 'Second spreadsheet wording.');
  assert.equal(second.comment_review.by, 'Third reviewer');
  assert.equal(second.operation_key, plan.operation_key); assert.equal(second.target, plan.target);
});

test('Reviewed Excel comments reject missing text, controls, excessive length and expired plans', async () => {
  const { rows } = await setup(), plan = rows[0].plan;
  for (const value of ['', ' \n\t ', null, {}, 123, 'a'.repeat(COMMENT_NOTE_LIMIT + 1), 'Hello\u0000world', 'Hello\u202e world']) {
    assert.throws(() => reviewExcelComment(plan, value, { reviewer: 'Tester', now: NOW }));
  }
  assert.throws(() => reviewExcelComment(plan, 'Valid operator wording.', { reviewer: '', now: NOW }), /Connect/);
  assert.throws(() => reviewExcelComment(plan, 'Valid operator wording.', { reviewer: 'Tester', now: NOW + 1800001 }), /expired/);
  assert.equal(reviewExcelComment(plan, 'a'.repeat(COMMENT_NOTE_LIMIT), { reviewer: 'Tester', now: NOW }).comment.length, COMMENT_NOTE_LIMIT);
});

test('Excel revisions cannot replace a comment when order notes are unreadable', async () => {
  const { rows } = await setup(), plan = { ...rows[0].plan, notes_issue: 'Notes pane unreadable' };
  assert.throws(() => reviewExcelComment(plan, 'An operator selected this explanation.', { reviewer: 'Tester', now: NOW }), /notes could not be read/);
});

test('Workflow Suspended after an Excel review skips the row without opening or filling a form', async () => {
  for (const mode of ['ground', 'sla']) {
    const { site, journal, engine, events, rows } = await setup(mode);
    upload(rows[0], 'Reviewed spreadsheet ETA comment.'); const opens = site.opens;
    site.orders[0].task_status = 'Workflow Suspended';
    await engine.apply(rows, [{ id: rows[0].id }]);
    assert.equal(site.opens, opens); assert.equal(site.plan, undefined); assert.equal(site.clicks, 0); assert.equal(journal.records.length, 0);
    assert.equal(events.findLast(e => e.result).result.status, 'Skipped');
    assert.deepEqual(events.at(-1).runSummary, { filled: 0, skipped: 1, failed: 0, total: 1, pending: 0, uncertain: 0, confirmation: 0 });
  }
});

test('Workflow Suspended while preparing a reviewed Excel update cancels without submitting and releases the reservation', async () => {
  const { site, journal, engine, rows } = await setup();
  upload(rows[0], 'Reviewed spreadsheet ETA comment.');
  site.prepareHook = () => { site.orders[0].task_status = 'Workflow Suspended'; };
  await engine.apply(rows, [{ id: rows[0].id }]);
  assert.equal(site.cancelled, true); assert.equal(site.clicks, 0); assert.equal(journal.records.length, 1); assert.equal(journal.records[0].status, 'not_submitted');
});

test('Changed notes, old reminders and computed deadlines invalidate reviewed Excel comments before preparing', async () => {
  for (const change of [
    site => site.snapshot.notes.push({ timestamp: '2026-09-23 09:30', text: 'The county response has arrived.' }),
    site => { site.snapshot.reminders[0].description = '(ETA) Updated by another operator.'; },
    site => { site.snapshot.reminders[0].due = '09/21/2026 05:00 PM'; },
    site => { site.account = 'Another operator'; }
  ]) {
    const { site, journal, engine, rows } = await setup();
    upload(rows[0], 'Reviewed spreadsheet ETA comment.'); change(site);
    await engine.apply(rows, [{ id: rows[0].id }]);
    assert.equal(site.plan, undefined); assert.equal(site.clicks, 0); assert.equal(journal.records.length, 0);
  }
});

test('Changing only the plan comment cannot substitute text for an approved Excel review', async () => {
  for (const change of [plan => { plan.comment = 'Unreviewed changed comment.'; }, plan => { plan.comment_review.note = 'Unreviewed changed note.'; }]) {
    const { site, journal, engine, rows } = await setup();
    upload(rows[0], 'Reviewed spreadsheet ETA comment.'); change(rows[0].plan);
    await assert.rejects(() => engine.apply(rows, [{ id: rows[0].id }]), /prepared comment changed/);
    assert.equal(site.clicks, 0); assert.equal(journal.records.length, 0);
  }
});

test('An uncertain Excel save keeps its durable reservation even if a later workbook changes wording', async () => {
  const { site, journal, engine, rows } = await setup();
  upload(rows[0], 'First reviewed spreadsheet wording.'); site.confirmSave = false;
  await engine.apply(rows, [{ id: rows[0].id }]);
  assert.equal(journal.records[0].status, 'uncertain');
  upload(rows[0], 'Second reviewed spreadsheet wording.');
  await engine.apply(rows, [{ id: rows[0].id }]);
  assert.equal(site.clicks, 1); assert.equal(journal.records.length, 1);
  assert.equal(journal.records[0].comment, 'First reviewed spreadsheet wording.');
});

test('Excel updates separate products sharing an order with their own reviewed comments and deadlines', async () => {
  const site = new FakeSite(await fixture('ground')), journal = new FakeJournal();
  const second = { ...site.order, product: 'Current Owner', arrival: '09/11/2026 11:15 AM' }; second.key = await orderKey(second);
  site.orders.push(second);
  site.snapshot.workflows.push({ ...site.snapshot.workflows[0], product: second.product, arrival: second.arrival, external_id: 'P-002', alarm_id: 'alarm2', alarm_action: "openReminder('wf2')", public_id: 'wf2', sla: '09/30/2026 01:00 PM [NB]' });
  const engine = new Engine(site, journal, async () => {}, () => NOW), rows = await engine.preview('ground');
  assert.equal(rows.length, 2);
  const comments = ['Reviewed Full Title comment.', 'Reviewed Current Owner comment.'];
  rows.forEach((row, index) => upload(row, comments[index]));
  await engine.apply(rows, rows.map(row => ({ id: row.id })));
  assert.equal(site.clicks, 2); assert.equal(journal.records.length, 2);
  assert.deepEqual(journal.records.map(record => record.comment), comments);
  assert.deepEqual(journal.records.map(record => dateText(record.eta)), ['09/29/2026', '09/30/2026']);
  assert.deepEqual(site.snapshot.reminders.map(reminder => reminder.related), site.snapshot.workflows.map(related));
  assert.ok(journal.records.every(record => record.status === 'saved'));
});
