import test from 'node:test';
import assert from 'node:assert/strict';
import { makePlan, parseTime, easternISO, COMMENT, DEADLINE_POLICY, related } from '../eta/lib/rules.js';
import { etaFields, etaSubmission } from '../eta/lib/eta.js';
import { Engine } from '../eta/lib/engine.js';
import { Site } from '../eta/lib/site.js';
import { createPreviewWorkbook, encodeWorkbook, decodeWorkbook, validateWorkbook } from '../eta/lib/excel.js';
import { fixture, FakeSite, FakeJournal, NOW } from './fixtures.mjs';
import { preparedForm } from './initial-note-snapshot.test.mjs';

const OCT20 = parseTime('10/20/2026 10:00 AM');
async function exactCase() {
  const f = await fixture('ground');
  Object.assign(f.order, { state: 'VA', sla_red: false, eta_red: false, sla_expiration: '10/26 01:00 PM' });
  f.snapshot.workflows[0].sla = '10/26/2026 01:00 PM [NB]';
  return f;
}

test('Reported regression: an October 26 client SLA stays October 26 at 5 PM, never October 27', async () => {
  const f = await exactCase(), plan = await makePlan('ground', f.order, f.snapshot, f.account, OCT20);
  assert.equal(easternISO(plan.target), '2026-10-26T17:00:00-04:00');
  assert.equal(plan.comment, COMMENT); assert.equal(plan.auto_ready, true);
  assert.equal(plan.deadline_policy.source, 'product-sla'); assert.equal(plan.deadline_policy.days, 0);
  assert.equal(plan.deadline_policy.base_date, '2026-10-26');
});

test('The exact Ground case survives preview, final status check, save, queue, History and replay without manual edits', async () => {
  const f = await exactCase(), site = new FakeSite(f), journal = new FakeJournal();
  const engine = new Engine(site, journal, async () => {}, () => OCT20), rows = await engine.preview('ground');
  assert.equal(rows[0].status, 'Proposed'); assert.equal(etaFields(rows[0].plan.target).date, '2026-10-26');
  await engine.apply(rows, [{ id: rows[0].id }]);
  assert.equal(engine.runLog.records[0].status, 'Updated'); assert.equal(site.clicks, 1);
  assert.equal(journal.records[0].status, 'saved'); assert.equal(easternISO(journal.records[0].eta), '2026-10-26T17:00:00-04:00');
  assert.equal(site.orders[0].eta_due, '10/26/2026 05:00 PM'); assert.equal(site.orders[0].eta_comment, COMMENT);
  assert.equal(site.snapshot.reminders.length, 1);
  await engine.apply(rows, [{ id: rows[0].id }]); assert.equal(site.clicks, 1);
  assert.equal((await engine.preview('ground')).filter(r => r.status === 'Proposed').length, 0);
});

test('A blank Ground queue with an overdue prior reminder also keeps the client date and preserves the prior reminder', async () => {
  const f = await exactCase();
  f.snapshot.reminders.push({ due: '10/19/2026 05:00 PM', description: '(ETA) Previous ETA.', related: related(f.snapshot.workflows[0]) });
  f.order.eta_due = '10/19/2026 05:00 PM';
  const site = new FakeSite(f), journal = new FakeJournal(), engine = new Engine(site, journal, async () => {}, () => OCT20);
  const rows = await engine.preview('ground'); assert.equal(rows[0].plan.action, 'revision');
  assert.equal(easternISO(rows[0].plan.target), '2026-10-26T17:00:00-04:00');
  await engine.apply(rows, [{ id: rows[0].id }]); assert.equal(site.clicks, 1); assert.equal(site.snapshot.reminders.length, 2);
  assert.deepEqual(site.snapshot.reminders[0], f.snapshot.reminders[0]);
  await engine.apply(rows, [{ id: rows[0].id }]); assert.equal(site.clicks, 1);
});

test('Excel download/upload preserves October 26 and 5 PM from the client-date Ground draft', async () => {
  const f = await exactCase(), plan = await makePlan('ground', f.order, f.snapshot, f.account, OCT20);
  const model = createPreviewWorkbook({ rows: [{ id: f.order.key, order: f.order, candidate: true, status: 'Proposed', plan }], account: f.account, mode: 'ground', previewId: 'client-date', revision: 1, createdAt: OCT20 });
  assert.equal(model.entries[0].date, '2026-10-26'); assert.equal(model.entries[0].time, '17:00');
  const result = validateWorkbook(model, await decodeWorkbook(await encodeWorkbook(model), model.filename));
  assert.equal(result.valid, true); assert.equal(result.entries[0].date, '2026-10-26'); assert.equal(result.entries[0].time, '17:00');
});

test('The native Telerik dispatch for the exact Ground case posts October 26 at 17:00, with the approved comment', async () => {
  const f = await exactCase(), plan = await makePlan('ground', f.order, f.snapshot, f.account, OCT20);
  const form = preparedForm(f, plan, { telerik: true, now: OCT20 });
  assert.equal(form.fields.postedDate.value, '2026-10-26-17-00-00');
  assert.equal(etaSubmission(plan).input, '10/26/2026 5:00 PM');
  assert.equal((await form.submit()).clicked, true); assert.equal(form.clicks(), 1);
});

test('Ground initial dates preserve weekends, year boundaries, DST and the client date across all state/red combinations', async () => {
  for (const [sla, expected] of [['10/25/2026 01:00 PM [NB]', '2026-10-25T17:00:00-04:00'], ['11/01/2026 01:30 AM [NB]', '2026-11-01T17:00:00-05:00'], ['01/01/2027 09:00 AM [NB]', '2027-01-01T17:00:00-05:00']]) {
    for (const state of ['VA', 'MD', 'PA', 'NJ']) for (const red of [false, true]) {
      const f = await exactCase(); Object.assign(f.order, { state, sla_red: red }); f.snapshot.workflows[0].sla = sla;
      assert.equal(easternISO((await makePlan('ground', f.order, f.snapshot, f.account, OCT20)).target), expected);
    }
  }
});

test('Ground blanks with missing, ambiguous, invalid or expired client dates remain visible for review; no invented extension', async () => {
  for (const sla of ['', 'unknown', '02/30/2026 01:00 PM', '10/26/2026 or 10/27/2026', '10/19/2026 01:00 PM']) {
    const f = await exactCase(); f.snapshot.workflows[0].sla = sla;
    const site = new FakeSite(f), engine = new Engine(site, new FakeJournal(), async () => {}, () => OCT20);
    const rows = await engine.preview('ground'); assert.equal(rows[0].status, 'Needs review', sla); assert.equal(rows[0].plan, null); assert.equal(site.clicks, 0);
  }
  const f = await exactCase(); f.snapshot.workflows[0].sla = '10/20/2026 01:00 PM';
  assert.equal(easternISO((await makePlan('ground', f.order, f.snapshot, f.account, parseTime('10/20/2026 04:59 PM'))).target), '2026-10-20T17:00:00-04:00');
  await assert.rejects(makePlan('ground', f.order, f.snapshot, f.account, parseTime('10/20/2026 05:00 PM')), /already past/);
});

test('A stale five-day Ground approval cannot reach Add; changed live client SLA also invalidates approval', async () => {
  for (const change of ['old-default', 'new-client-date']) {
    const f = await exactCase(), site = new FakeSite(f), journal = new FakeJournal(), engine = new Engine(site, journal, async () => {}, () => OCT20);
    const rows = await engine.preview('ground');
    if (change === 'old-default') rows[0].plan.target = parseTime('10/27/2026 05:00 PM');
    else site.snapshot.workflows[0].sla = '10/28/2026 01:00 PM [NB]';
    await engine.apply(rows, [{ id: rows[0].id }]); assert.equal(site.clicks, 0); assert.equal(journal.records.length, 0);
  }
});

test('Online plans and existing-comment Ground revisions remain identical to the released 1.5.17 policy', async () => {
  // Golden output from Pace's released-policy-1.5.17 fixture, across all 30 scenarios.
  const {createHash} = await import('node:crypto');
  const {stable} = await import('../eta/lib/rules.js');
  const plans = [];
  for (const mode of ['sla', 'ground']) for (const initial of [false, true]) {
    if (mode === 'ground' && initial) continue;
    for (const state of ['MD', 'PA', 'NJ', 'VA', 'OK']) for (const red of [false, true]) {
      const f = await fixture(initial ? 'ground' : 'sla'); Object.assign(f.order, { mode: mode === 'sla' ? 'Online' : 'Ground', state, sla_red: red, eta_red: red });
      plans.push(await makePlan(mode, f.order, f.snapshot, f.account, NOW));
    }
  }
  assert.equal(createHash('sha256').update(stable(plans)).digest('hex'), 'fd592621fd8df709221504b416385553e794f447ae46d3b6950bd66fc16f42ce');
  assert.equal(DEADLINE_POLICY, 'sla-v8-blank-five-weekdays', 'Online operation identities must retain their policy');
});
