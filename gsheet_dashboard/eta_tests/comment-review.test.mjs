import test from 'node:test';
import assert from 'node:assert/strict';
import { Engine } from '../eta/lib/engine.js';
import { COMMENT_NOTE_LIMIT, commentFor, commentSelection, reviewComment, makePlan, dateText, orderKey } from '../eta/lib/rules.js';
import { fixture, FakeJournal, FakeSite, NOW } from './fixtures.mjs';

const operator = { reviewer: 'Tester', now: NOW };
const situation = 'The county is checking the indexed instrument.\nWe will share the result when it is available.';
async function planFixture(mode = 'sla') {
  const f = await fixture(mode);
  return { ...f, plan: await makePlan(mode, f.order, f.snapshot, f.account, NOW) };
}
async function setup() {
  const f = await fixture(), site = new FakeSite(f), journal = new FakeJournal(), events = [];
  const engine = new Engine(site, journal, async event => events.push(structuredClone(event)), () => NOW);
  const rows = await engine.preview('sla');
  events.length = 0;
  return { f, site, journal, engine, events, rows };
}

test('Custom comment review preserves note formatting, immutable deadline and operation identity', async () => {
  const { plan } = await planFixture(), before = structuredClone(plan);
  const input = '  The clerk is checking café records.\r\n\tWe will provide an update.  ';
  const expectedNote = 'The clerk is checking café records.\n\tWe will provide an update.';
  const reviewed = reviewComment(plan, { type: 'custom', note: input }, operator);
  assert.notEqual(reviewed, plan);
  assert.deepEqual(plan, before, 'Review must not mutate its source snapshot');
  for (const key of ['target', 'operation_key', 'scanned_at', 'account', 'order', 'workflow', 'notice_workflow', 'reminders_before']) {
    assert.deepEqual(reviewed[key], before[key], key);
  }
  assert.equal(reviewed.reason, '');
  assert.equal(reviewed.comment_review.note, expectedNote);
  assert.equal(reviewed.comment_review.type, 'custom');
  assert.equal(reviewed.comment_review.by, operator.reviewer);
  assert.equal(reviewed.comment_review.at, new Date(NOW).toISOString());
  assert.equal(reviewed.comment_review.original_comment, before.comment);
  assert.ok(reviewed.comment.includes(expectedNote));
  assert.ok(reviewed.comment.includes(dateText(plan.target)));
  assert.match(reviewed.comment, /5:00 PM Eastern/);
  assert.equal(commentFor(reviewed), reviewed.comment);
  assert.deepEqual(commentSelection(reviewed), { type: 'custom', reason: '', note: expectedNote });
});

test('Repeated template and neutral reviews retain the first automatic comment as the audit baseline', async () => {
  const { plan } = await planFixture(), original = plan.comment;
  const custom = reviewComment(plan, { type: 'custom', note: situation }, operator);
  const template = reviewComment(custom, { type: 'template', reason: 'Tax information pending' }, { ...operator, now: NOW + 1000 });
  assert.equal(template.reason, 'Tax information pending');
  assert.equal(template.comment_review.original_comment, original);
  assert.deepEqual(commentSelection(template), { type: 'template', reason: 'Tax information pending', note: '' });
  assert.match(template.comment, /tax information/);
  assert.ok(!template.comment.includes(situation));
  const neutral = reviewComment(template, { type: 'neutral' }, { ...operator, now: NOW + 2000 });
  assert.equal(neutral.reason, '');
  assert.equal(neutral.comment_review.original_comment, original);
  assert.deepEqual(commentSelection(neutral), { type: 'neutral', reason: '', note: '' });
  assert.match(neutral.comment, /current ETA has passed/);
  assert.ok(!neutral.comment.includes(situation));
  assert.doesNotMatch(neutral.comment, /tax information/);
  assert.equal(neutral.operation_key, plan.operation_key);
  assert.equal(neutral.scanned_at, plan.scanned_at, 'Editing must not renew the preview lifetime');
});

test('Comment selection reflects automatic template and neutral choices without changing the plan', async () => {
  const { plan } = await planFixture(), before = structuredClone(plan);
  assert.deepEqual(commentSelection(plan), { type: 'template', reason: plan.reason, note: '' });
  assert.deepEqual(plan, before);
  const neutral = { ...plan, reason: '', comment: commentFor(plan, '') };
  assert.deepEqual(commentSelection(neutral), { type: 'neutral', reason: '', note: '' });
});

test('Custom notes enforce meaningful length and reject non-text and control characters', async () => {
  const { plan } = await planFixture();
  assert.equal(COMMENT_NOTE_LIMIT, 1000);
  for (const note of ['', '   ', 'Too short', 'x'.repeat(COMMENT_NOTE_LIMIT + 1), null, 42, {}, 'Pending records\u0000hidden', 'Pending records\u0007hidden']) {
    assert.throws(() => reviewComment(plan, { type: 'custom', note }, operator), `Must reject ${JSON.stringify(note)}`);
  }
  for (const note of ['x'.repeat(10), 'x'.repeat(COMMENT_NOTE_LIMIT)]) {
    assert.equal(reviewComment(plan, { type: 'custom', note }, operator).comment_review.note, note);
  }
});

test('Comment review rejects unsupported choices, missing reviewer and expired or initial plans', async () => {
  const { plan } = await planFixture();
  for (const choice of [null, {}, { type: 'unknown' }, { type: 'template', reason: 'Invented reason' }, { type: 'template', reason: '' }]) {
    assert.throws(() => reviewComment(plan, choice, operator));
  }
  for (const reviewer of ['', '  ', null]) assert.throws(() => reviewComment(plan, { type: 'neutral' }, { ...operator, reviewer }));
  assert.throws(() => reviewComment(plan, { type: 'neutral' }, { ...operator, now: NOW + 1800001 }));
  assert.throws(() => reviewComment({ ...plan, target: NOW }, { type: 'neutral' }, operator));
  const initial = await planFixture('ground');
  assert.throws(() => reviewComment(initial.plan, { type: 'custom', note: situation }, operator));
  assert.throws(() => reviewComment(initial.plan, { type: 'neutral' }, operator));
});

test('Unreadable order-note evidence permits neutral review but blocks specific or custom claims', async () => {
  const f = await fixture(); f.snapshot.notes_issue = 'Order comments could not be read.';
  const plan = await makePlan('sla', f.order, f.snapshot, f.account, NOW);
  assert.throws(() => reviewComment(plan, { type: 'custom', note: situation }, operator));
  assert.throws(() => reviewComment(plan, { type: 'template', reason: 'Tax information pending' }, operator));
  assert.equal(reviewComment(plan, { type: 'neutral' }, operator).reason, '');
});

test('A reviewed custom comment survives the fresh detail read, form preparation and saved audit', async () => {
  const { engine, site, journal, rows } = await setup();
  rows[0].plan = reviewComment(rows[0].plan, { type: 'custom', note: situation }, operator);
  const reviewed = structuredClone(rows[0].plan);
  await engine.apply(rows, [{ id: rows[0].id }]);
  assert.equal(site.clicks, 1);
  assert.equal(site.plan.comment, reviewed.comment);
  assert.deepEqual(site.plan.comment_review, reviewed.comment_review);
  assert.equal(site.snapshot.reminders.at(-1).description, '(ETA) ' + reviewed.comment);
  assert.equal(journal.records[0].status, 'saved');
  assert.equal(journal.records[0].comment, reviewed.comment);
  assert.deepEqual(journal.records[0].before.comment_review, reviewed.comment_review);
});

test('Approval payload cannot replace the worker-owned reason, comment, target or review metadata', async () => {
  for (const extra of [{ reason: 'Tax information pending' }, { comment: 'Unreviewed replacement.' }, { target: NOW + 86400000 }, { comment_review: { type: 'custom', note: situation } }]) {
    const { engine, site, journal, rows } = await setup();
    await assert.rejects(() => engine.apply(rows, [{ id: rows[0].id, ...extra }]));
    assert.equal(site.clicks, 0);
    assert.equal(journal.records.length, 0);
  }
});

test('A modified saved draft cannot submit text different from the reconstructed approved selection', async () => {
  const { engine, site, journal, rows } = await setup();
  rows[0].plan = reviewComment(rows[0].plan, { type: 'custom', note: situation }, operator);
  rows[0].plan.comment += ' Unreviewed extra sentence.';
  try { await engine.apply(rows, [{ id: rows[0].id }]); } catch { /* Rejection may occur at batch or per-order validation. */ }
  assert.equal(site.clicks, 0);
  assert.equal(journal.records.length, 0);
});

test('Changing custom wording cannot bypass a saved or unresolved operation reservation', async () => {
  for (const status of ['saved', 'uncertain', 'submitting']) {
    const { engine, site, journal, rows } = await setup();
    const first = reviewComment(rows[0].plan, { type: 'custom', note: situation }, operator);
    await journal.reserve(first);
    if (status !== 'submitting') await journal.record(first.operation_key, status, 'Existing attempt');
    rows[0].plan = reviewComment(first, { type: 'custom', note: 'A different reviewed description of the same current situation.' }, operator);
    assert.equal(rows[0].plan.operation_key, first.operation_key);
    await engine.apply(rows, [{ id: rows[0].id }]);
    assert.equal(site.clicks, 0);
    assert.equal(journal.records.length, 1);
    assert.equal(journal.records[0].status, status === 'saved' ? 'saved' : 'uncertain');
    assert.equal(journal.records[0].verificationPending, true);
  }
});

test('Saved, pending, excluded and needs-review rows remain ineligible even if a stale plan is attached', async () => {
  for (const status of ['Saved', 'Needs review', 'Already updated', 'Excluded', 'Not scanned']) {
    const { engine, site, rows } = await setup(); rows[0].status = status;
    await assert.rejects(() => engine.apply(rows, [{ id: rows[0].id }]));
    assert.equal(site.clicks, 0);
  }
});

test('Single-order refresh reads a fresh queue and only the chosen order details without submitting', async () => {
  const { f, engine, site, journal, events, rows } = await setup();
  const other = { ...site.order, number: 'TPS-TEST-002', url: site.order.url.replaceAll('11111111-1111-1111-1111-111111111111', '22222222-2222-2222-2222-222222222222') };
  other.key = await orderKey(other); site.orders.push(other);
  rows.push({ ...structuredClone(rows[0]), id: other.key, order: other, raw: [other] });
  const untouched = structuredClone(rows[1]), inspected = [], originalInspect = site.inspect.bind(site); let queueReads = 0;
  const originalQueue = site.queue.bind(site);
  site.queue = async (...args) => { queueReads++; return originalQueue(...args); };
  site.inspect = async (...args) => { inspected.push(args[0].key); return originalInspect(...args); };
  rows[0].plan = reviewComment(rows[0].plan, { type: 'custom', note: situation }, operator);
  const refreshed = await engine.refreshOrder('sla', rows[0], f.account, rows);
  assert.equal(queueReads, 1);
  assert.deepEqual(inspected, [f.order.key]);
  assert.equal(site.clicks, 0);
  assert.equal(journal.records.length, 0);
  assert.equal(refreshed.id, f.order.key);
  assert.equal(refreshed.status, 'Proposed');
  assert.ok(refreshed.plan);
  assert.equal(refreshed.plan.comment_review, undefined, 'Refresh must not carry a stale reviewed draft into new evidence');
  assert.ok(events.some(e => e.row?.id === f.order.key));
  assert.deepEqual(rows[1], untouched);
});

test('Single-order refresh respects changed scope and pending History without opening or submitting', async () => {
  for (const pending of [false, true]) {
    const { f, engine, site, journal, rows } = await setup();
    if (pending) {
      await journal.reserve(rows[0].plan);
      await journal.record(rows[0].plan.operation_key, 'uncertain', 'Saved result needs confirmation');
    } else {
      site.orders[0].eta_due = '10/01/2026 05:00 PM';
    }
    site.opens = 0;
    const refreshed = await engine.refreshOrder('sla', rows[0], f.account, rows);
    assert.equal(site.opens, 0);
    assert.equal(site.clicks, 0);
    assert.equal(refreshed.plan, null);
    if (pending) {
      assert.equal(refreshed.status, 'Needs review');
      assert.equal(refreshed.pending_key, journal.records[0].key);
    } else {
      assert.equal(refreshed.status, 'Already updated');
    }
  }
});

test('Single-order refresh refuses a changed account and cannot produce a new approval', async () => {
  const { f, engine, site, events, rows } = await setup(); site.account = 'Other account'; site.opens = 0;
  await assert.rejects(() => engine.refreshOrder('sla', rows[0], f.account, rows), /account changed/);
  assert.equal(events.length, 0);
  assert.equal(site.opens, 0);
  assert.equal(site.clicks, 0);
});
