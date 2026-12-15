import test from 'node:test';
import assert from 'node:assert/strict';
import { Engine } from '../eta/lib/engine.js';
import { COMMENT, automaticDeadline, easternISO, makePlan, parseTime, related } from '../eta/lib/rules.js';
import { fixture, FakeSite, FakeJournal } from './fixtures.mjs';

test('The reported non-red Oklahoma blank is ready after 5 PM without a manual deadline', async () => {
  const f = await fixture('ground');
  Object.assign(f.order, { state: 'OK', sla_red: false, eta_red: false, sla_expiration: '6d 0m', eta_due: '', eta_comment: '' });
  f.snapshot.workflows[0].sla = '10/19/2026 01:00 PM [NB]';
  const now = parseTime('10/13/2026 06:00 PM');
  const plan = await makePlan('ground', f.order, f.snapshot, f.account, now);
  assert.equal(plan.auto_ready, true);
  assert.equal(plan.comment, COMMENT);
  assert.equal(plan.deadline_policy.days, 0);
  assert.equal(easternISO(plan.target), '2026-10-19T17:00:00-04:00');
});

test('Online blank defaults retain five working days in every state, including weekend and DST boundaries', () => {
  for (const state of 'AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY'.split(' ')) {
    for (const red of [false, true]) for (const [stamp, expected] of [
      ['10/13/2026 06:00 PM', '2026-10-20T17:00:00-04:00'],
      ['10/16/2026 11:59 PM', '2026-10-23T17:00:00-04:00'],
      ['10/17/2026 06:00 PM', '2026-10-23T17:00:00-04:00'],
      ['10/30/2026 06:00 PM', '2026-11-06T17:00:00-05:00']
    ]) {
      const result = automaticDeadline({ state, eta_comment: '  ', sla_red: red }, { previewDate: parseTime(stamp) });
      assert.equal(result.deadline_policy.days, 5);
      assert.equal(easternISO(result.target), expected, `${state} ${red} ${stamp}`);
    }
  }
});

test('Ground blanks and in-scope Online blanks are auto-ready for each eligible task status', async () => {
  const now = parseTime('10/13/2026 06:00 PM');
  for (const mode of ['ground', 'sla']) for (const status of ['In Progress', 'Available', 'Online / Available', 'Task Suspended']) {
    const f = await fixture('ground');
    Object.assign(f.order, { mode: mode === 'sla' ? 'Online' : 'Ground', state: 'OK', task_status: status, sla_red: false, sla_expiration: mode === 'sla' ? '1h 0m' : '6d 0m' });
    f.snapshot.workflows[0].sla = mode === 'ground' ? '10/19/2026 01:00 PM [NB]' : '10/13/2026 07:00 PM [NB]';
    const plan = await makePlan(mode, f.order, f.snapshot, f.account, now);
    assert.equal(plan.auto_ready, true);
    assert.equal(plan.deadline_policy.days, mode === 'ground' ? 0 : 5);
    assert.equal(easternISO(plan.target), mode === 'ground' ? '2026-10-19T17:00:00-04:00' : '2026-10-20T17:00:00-04:00');
    if (mode === 'ground') assert.equal(plan.comment, COMMENT);
    else assert.match(plan.comment, /is approaching/);
  }
});

test('The blank deadline fix retains Workflow Suspended, healthy Online and current-reminder protections', async () => {
  const now = parseTime('10/13/2026 06:00 PM'), f = await fixture('ground');
  f.order.task_status = 'Workflow Suspended';
  await assert.rejects(() => makePlan('ground', f.order, f.snapshot, f.account, now), /counted only/);
  Object.assign(f.order, { task_status: 'Available', mode: 'Online', sla_red: false, sla_expiration: '6d 0m' });
  await assert.rejects(() => makePlan('sla', f.order, f.snapshot, f.account, now), /outside this update window/);
  f.order.mode = 'Ground';
  f.snapshot.reminders.push({ due: '10/19/2026 05:00 PM', description: '(ETA) Existing current reminder', related: related(f.snapshot.workflows[0]) });
  await assert.rejects(() => makePlan('ground', f.order, f.snapshot, f.account, now), /current ETA already exists/);
});

test('Workflow Suspended status acquired before approval prevents a blank write', async () => {
  const f = await fixture('ground'), now = parseTime('10/13/2026 06:00 PM');
  f.snapshot.workflows[0].sla = '10/19/2026 01:00 PM [NB]';
  f.order.sla_red = false;
  const site = new FakeSite(f), journal = new FakeJournal(), engine = new Engine(site, journal, async () => {}, () => now);
  const rows = await engine.preview('ground');
  assert.equal(rows[0].status, 'Proposed');
  site.orders[0].task_status = 'Workflow Suspended';
  await engine.apply(rows, [{ id: rows[0].id }]);
  assert.equal(site.clicks, 0);
  assert.equal(journal.records.length, 0);
});

test('Preview prepares a Ground blank automatically and approval fills its client date once', async () => {
  const f = await fixture('ground');
  f.snapshot.workflows[0].sla = '10/19/2026 01:00 PM [NB]';
  Object.assign(f.order, { state: 'OK', sla_red: false, eta_red: false, sla_expiration: '6d 0m' });
  const now = parseTime('10/13/2026 06:00 PM'), site = new FakeSite(f), journal = new FakeJournal();
  const engine = new Engine(site, journal, async () => {}, () => now);
  const rows = await engine.preview('ground');
  assert.equal(site.clicks, 0, 'Preview must not submit');
  assert.equal(rows[0].status, 'Proposed');
  assert.equal(rows[0].plan.comment, COMMENT);
  await engine.apply(rows, [{ id: rows[0].id }]);
  assert.equal(site.clicks, 1);
  assert.equal(journal.records[0].status, 'saved');
  assert.equal(easternISO(journal.records[0].eta), '2026-10-19T17:00:00-04:00');
  assert.match(site.orders[0].eta_due, /05:00 PM$/);
  assert.equal(site.orders[0].eta_comment, COMMENT);
  await engine.apply(rows, [{ id: rows[0].id }]);
  assert.equal(site.clicks, 1, 'The same approved blank must not be submitted twice');
});
