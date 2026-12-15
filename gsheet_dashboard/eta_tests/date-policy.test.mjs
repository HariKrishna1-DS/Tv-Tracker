import test from 'node:test';
import assert from 'node:assert/strict';
import { automaticDeadline, DEADLINE_POLICY, GROUND_BLANK_POLICY, makePlan, groundTarget, easternISO, dateText, parseTime, reviewETA, savedUpdate, related, Review } from '../eta/lib/rules.js';
import { workingDays, etaFields } from '../eta/lib/eta.js';
import { blocked } from '../eta/lib/journal.js';
import { Engine } from '../eta/lib/engine.js';
import { fixture, FakeSite, FakeJournal, NOW } from './fixtures.mjs';

const expected = days => ({ 0: '2026-09-23T17:00:00-04:00', 2: '2026-09-25T17:00:00-04:00', 5: '2026-09-30T17:00:00-04:00' })[days];
for (const state of ['MD', 'PA', 'NJ']) for (const red of [false, true]) for (const hasCurrentETA of [false, true]) {
  test(`${state}: ${hasCurrentETA ? 'matching ETA' : 'SLA'} visible ${red ? 'RED' : 'non-RED'} chooses one preview-date adjustment`, () => {
    const order = { state, eta_comment: 'Existing ETA comment', sla_red: hasCurrentETA ? !red : red, eta_red: hasCurrentETA ? red : !red, sla_expiration: '-8d 0m', eta_due: '-2d 0m', red_timer: true };
    const result = automaticDeadline(order, { previewDate: NOW, hasCurrentETA });
    const days = ['MD', 'PA'].includes(state) ? 5 : red ? 2 : 0;
    assert.equal(easternISO(result.target), expected(days));
    assert.equal(result.policy, DEADLINE_POLICY);
    assert.deepEqual(result.deadline_policy, { version: DEADLINE_POLICY, state, days, red, red_source: hasCurrentETA ? 'eta' : 'sla', base_date: '2026-09-23', source: 'preview-date', day_type: 'weekdays' });
  });
}

test('Every canonical US state plus DC follows the state rule; input trimming is consistent', () => {
  for (const state of 'AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY'.split(' ')) {
    for (const red of [false, true]) {
      const result = automaticDeadline({ state: ' ' + state.toLowerCase() + ' ', eta_comment: 'Existing ETA comment', sla_red: red }, { previewDate: NOW });
      assert.equal(result.deadline_policy.days, ['MD', 'PA'].includes(state) ? 5 : red ? 2 : 0, state);
    }
  }
});

test('Missing/invalid states and invalid preview dates need review rather than a guessed adjustment', () => {
  for (const state of [undefined, null, '', '  ', 'XX', 'MDX', 'Maryland', 'NJ;PA', 123]) {
    assert.throws(() => automaticDeadline({ state, sla_red: true }, { previewDate: NOW }), error => error instanceof Review && /valid US state/.test(error.message));
  }
  for (const previewDate of [NaN, Infinity, null, '', {}, new Date(NaN)]) assert.throws(() => automaticDeadline({ state: 'NJ' }, { previewDate }), /preview date is invalid/);
  for (const sla_red of [undefined, null, false, 'true', 1]) assert.equal(automaticDeadline({ state: 'NJ', eta_comment: 'Existing ETA comment', sla_red }, { previewDate: NOW }).deadline_policy.days, 0);
  assert.throws(() => workingDays(NOW, -1), /working-day adjustment/);
  assert.throws(() => workingDays(NOW, 1.5), /working-day adjustment/);
});

test('Only weekdays advance; zero days retains weekends, holidays remain included, and DST offsets are recalculated', () => {
  const samples = [
    ['2026-09-26T09:00:00-04:00', 'NJ', true, '2026-09-29T17:00:00-04:00'],
    ['2026-09-26T09:00:00-04:00', 'NJ', false, '2026-09-26T17:00:00-04:00'],
    ['2026-10-30T09:00:00-04:00', 'MD', false, '2026-11-06T17:00:00-05:00'],
    ['2026-10-30T09:00:00-04:00', 'NJ', true, '2026-11-03T17:00:00-05:00'],
    ['2027-03-12T09:00:00-05:00', 'MD', true, '2027-03-19T17:00:00-04:00'],
    ['2027-03-12T09:00:00-05:00', 'NJ', true, '2027-03-16T17:00:00-04:00'],
    ['2026-12-31T09:00:00-05:00', 'NJ', true, '2027-01-04T17:00:00-05:00'],
    ['2026-12-31T09:00:00-05:00', 'PA', true, '2027-01-07T17:00:00-05:00'],
    // India's calendar date is already September 24; the preview date is Eastern September 23.
    ['2026-09-24T03:00:00Z', 'NJ', false, '2026-09-23T17:00:00-04:00']
  ];
  for (const [scan, state, sla_red, result] of samples) assert.equal(easternISO(automaticDeadline({ state, eta_comment: 'Existing ETA comment', sla_red }, { previewDate: Date.parse(scan) }).target), result);
});

test('Ground initial dates keep the client SLA; Online and existing-comment revisions retain their canonical policy', async () => {
  for (const mode of ['sla', 'ground']) for (const initial of [true, false]) for (const state of ['MD', 'PA', 'NJ']) for (const red of [false, true]) for (const task_status of ['In Progress', 'Available', 'Online / Available', 'Task Suspended']) {
    const f = await fixture(mode);
    Object.assign(f.order, { state, task_status, eta_comment: initial ? '' : 'Prior matching ETA', sla_red: red, eta_red: red, sla_expiration: red ? '-1d 0m' : '1h 0m' });
    if (initial) { f.snapshot.reminders = []; f.order.eta_due = ''; f.snapshot.workflows[0].sla = mode === 'ground' ? '09/29/2026 01:00 PM [NB]' : red ? '09/22/2026 01:00 PM [NB]' : '09/23/2026 11:00 AM [NB]'; }
    else {
      const due = mode === 'sla' && !red ? '09/23/2026 11:00 AM' : '09/22/2026 05:00 PM';
      f.snapshot.reminders = [{ due, description: '(ETA) Prior matching ETA', related: related(f.snapshot.workflows[0]) }];
      f.order.eta_due = due;
    }
    const plan = await makePlan(mode, f.order, f.snapshot, f.account, NOW);
    const clientDate = mode === 'ground' && initial;
    const days = clientDate ? 0 : initial || ['MD', 'PA'].includes(state) ? 5 : red ? 2 : 0;
    assert.equal(easternISO(plan.target), clientDate ? '2026-09-29T17:00:00-04:00' : expected(days), `${mode} ${initial} ${state} ${red} ${task_status}`);
    assert.equal(plan.deadline_policy.days, days);
    assert.equal(plan.deadline_policy.red_source, initial ? 'sla' : 'eta');
    assert.equal(plan.policy, clientDate ? GROUND_BLANK_POLICY : DEADLINE_POLICY);
  }
});

test('Current non-red ETA takes precedence over visibly red old SLA; a negative timer does not manufacture visible RED', async () => {
  const f = await fixture('sla');
  Object.assign(f.order, { sla_red: true, eta_red: false, eta_due: '09/23/2026 11:00 AM' });
  f.snapshot.reminders[0].due = f.order.eta_due;
  const soon = await makePlan('sla', f.order, f.snapshot, f.account, NOW);
  assert.equal(easternISO(soon.target), expected(0));
  assert.equal(soon.deadline_policy.red_source, 'eta');
  f.snapshot.reminders[0].due = '09/22/2026 05:00 PM'; f.order.eta_due = '-1d 0m'; f.order.sla_red = false;
  const negative = await makePlan('sla', f.order, f.snapshot, f.account, NOW);
  assert.equal(negative.deadline_policy.red, false);
  assert.equal(easternISO(negative.target), expected(0));
});

test('MD/PA policy does not expand healthy Online scope or allow Workflow Suspended', async () => {
  for (const state of ['MD', 'PA']) {
    const f = await fixture('sla');Object.assign(f.order, { state, eta_comment: '', sla_red: false, eta_red: false, sla_expiration: '3d 0m', eta_due: '' });f.snapshot.reminders = [];
    await assert.rejects(() => makePlan('sla', f.order, f.snapshot, f.account, NOW), /outside this update window/);
    f.order.sla_expiration = '-1d 0m';f.order.sla_red = true;f.order.task_status = 'Workflow Suspended';
    await assert.rejects(() => makePlan('sla', f.order, f.snapshot, f.account, NOW), /counted only/);
  }
});

test('Ground initials require a readable client SLA; Online blank defaults remain based on preview date', async () => {
  const f = await fixture('ground');f.order.state = 'MD';f.snapshot.workflows[0].sla = '';
  await assert.rejects(makePlan('ground', f.order, f.snapshot, f.account, NOW), /No single readable SLA/);
  f.order.mode = 'Online';
  assert.equal(easternISO((await makePlan('sla', f.order, f.snapshot, f.account, NOW)).target), expected(5));
  for (const sla of ['', 'not a date', '02/30/2026 01:00 PM [NB]', '02/29/2025 01:00 PM', '09/29/2026 or 09/30/2026']) assert.throws(() => groundTarget(sla, NOW), Review);
  assert.throws(() => groundTarget('09/22/2026 01:00 PM [NB]', NOW), /already past/);
  assert.throws(() => groundTarget('09/23/2026 01:00 PM [NB]', parseTime('09/23/2026 05:00 PM')), /already past/);
});

test('System SLA date selection retains the raw calendar date at 5 PM Eastern without adding days', () => {
  for (const [sla, result] of [['09/29/2026 01:00 PM [NB]', '2026-09-29T17:00:00-04:00'], ['09/30/2026 09:00 AM [NB]', '2026-09-30T17:00:00-04:00'], ['11/01/2026 01:30 AM [NB]', '2026-11-01T17:00:00-05:00'], ['02/29/2028', '2028-02-29T17:00:00-05:00']]) {
    const target = groundTarget(sla, NOW);assert.equal(easternISO(target), result);assert.equal(etaFields(target).time, '17:00');
  }
});

test('A non-red Ground blank after 5 PM keeps its future client date rather than inventing an extension', async () => {
  const f = await fixture('ground');f.order.sla_red = false;
  const plan = await makePlan('ground', f.order, f.snapshot, f.account, parseTime('09/23/2026 06:00 PM'));
  assert.equal(easternISO(plan.target), '2026-09-29T17:00:00-04:00');
  assert.equal(plan.auto_ready, true);
});

test('Repeated preview/review does not add policy days to a reviewed target; exact custom values reach one verified save', async () => {
  for (const mode of ['ground', 'sla']) {
    const f = await fixture(mode);f.order.state = 'MD';const site = new FakeSite(f), journal = new FakeJournal();
    const engine = new Engine(site, journal, async () => {}, () => NOW), rows = await engine.preview(mode);
    const baseline = rows[0].plan.target;
    const again = await makePlan(mode, f.order, f.snapshot, f.account, NOW);assert.equal(again.target, baseline);
    const values = { date: '2026-10-08', time: '14:30', comment: 'Exact operator-reviewed custom deadline.' };
    rows[0].plan = reviewETA(reviewETA(rows[0].plan, values, { reviewer: f.account, now: NOW, source: 'manual' }), values, { reviewer: f.account, now: NOW, source: 'manual' });
    assert.equal(rows[0].plan.eta_review.baseline_target, baseline);
    assert.equal(rows[0].plan.deadline_policy.days, mode === 'ground' ? 0 : 5);
    await engine.apply(rows, [{ id: rows[0].id }]);
    assert.equal(site.clicks, 1);assert.equal(journal.records[0].status, 'saved');assert.equal(easternISO(journal.records[0].eta), '2026-10-08T14:30:00-04:00');
    assert.equal(savedUpdate(rows[0].plan).deadline_policy.base_date, mode === 'ground' ? '2026-09-29' : '2026-09-23');
    await engine.apply(rows, [{ id: rows[0].id }]);assert.equal(site.clicks, 1, 'A processed approved plan was submitted twice');
  }
});

test('New policy retains semantic stale-save blocking while allowing a fresh overdue reminder to become the next base', async () => {
  const f = await fixture('sla'), plan = await makePlan('sla', f.order, f.snapshot, f.account, NOW);
  const record = { key: 'prior-new-policy', order_key: plan.order.key, order_url: plan.order.url, account: plan.account, status: 'saved', eta: plan.target, updated: new Date(NOW - 1000).toISOString(), before: { related: plan.related } };
  assert.equal(blocked([record], plan), record);
  const next = { ...plan, base_eta: easternISO(record.eta), scanned_at: record.eta + 60000 };
  assert.equal(blocked([record], next), undefined);
  assert.equal(dateText(automaticDeadline(f.order, { previewDate: record.eta + 60000, hasCurrentETA: true }).target), '09/29/2026');
});
