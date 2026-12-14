import test from 'node:test';
import assert from 'node:assert/strict';
import { makePlan, commentFor, reviewETA, parseTime } from '../eta/lib/rules.js';
import { fixture, NOW } from './fixtures.mjs';

for (const existing of [false, true]) for (const soon of [false, true]) test(`${existing ? 'ETA' : 'SLA-only'} ${soon ? 'approaching' : 'overdue'} drafts name the verified source deadline`, async () => {
  const f = await fixture('sla'); f.snapshot.notes = []; f.order.state = 'MD';
  if (!existing) { f.snapshot.reminders = []; f.order.eta_comment = ''; }
  if (soon) {
    if (existing) f.snapshot.reminders[0].due = '09/23/2026 11:00 AM';
    else f.snapshot.workflows[0].sla = '09/23/2026 11:00 AM [NB]';
    f.order.sla_expiration = '1h 0m'; f.order.sla_red = false;
  }
  const plan = await makePlan('sla', f.order, f.snapshot, f.account, NOW);
  const draft = commentFor(plan, '');
  assert.ok(draft.includes(`the ${existing ? 'current ETA' : 'SLA deadline'} ${soon ? 'is approaching' : 'has passed'}`));
  assert.match(draft, /5:00 PM Eastern/);
  if (!existing) assert.doesNotMatch(commentFor(plan, 'Tax information pending'), /previous ETA/);
  const manual = reviewETA(plan, { date: '2026-09-30', time: '14:30', comment: 'Exact operator-reviewed wording.' }, { reviewer: f.account, now: NOW });
  assert.equal(commentFor(manual), 'Exact operator-reviewed wording.');
  assert.equal(manual.target, parseTime('09/30/2026 02:30 PM'));
});
test('Ground initial comment is unchanged', async () => {
  const f = await fixture('ground'), plan = await makePlan('ground', f.order, f.snapshot, f.account, NOW);
  assert.equal(plan.comment, 'Hello, Order has been assigned to the abstractor, and we will ensure completion within SLA');
});
