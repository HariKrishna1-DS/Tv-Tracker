import test from 'node:test';
import assert from 'node:assert/strict';
import { fiveWeekdays, inEastern, parts, parseTime, queueEligibility, currentPlan, easternISO } from '../eta/lib/rules.js';

test('Five-weekday ETA calendar sweep preserves the fifth weekday at 5 PM Eastern through leap years and DST', () => {
  let checked = 0;
  for (const [start, end] of [[2020, 2036], [2099, 2101]]) {
    for (let day = Date.UTC(start, 0, 1); day < Date.UTC(end, 0, 1); day += 86400000) {
      const input = new Date(day), expected = new Date(day);
      // Independent calendar oracle: collect the next five Monday-Friday dates.
      const weekdays = [];
      while (weekdays.length < 5) {
        expected.setUTCDate(expected.getUTCDate() + 1);
        if (expected.getUTCDay() >= 1 && expected.getUTCDay() <= 5) weekdays.push(expected.getTime());
      }
      const base = inEastern(input.getUTCFullYear(), input.getUTCMonth() + 1, input.getUTCDate(), 9, 37);
      const target = fiveWeekdays(base), result = parts(target);
      assert.deepEqual([result.year, result.month, result.day, result.hour, result.minute, result.second],
        [expected.getUTCFullYear(), expected.getUTCMonth() + 1, expected.getUTCDate(), 17, 0, 0], input.toISOString());
      assert.ok(target > base);
      checked++;
    }
  }
  assert.equal(checked, 6574);
});

test('Deadline calculations agree across operator time zones instead of using the computer clock zone', () => {
  const previousZone = process.env.TZ, offsets = new Set();
  try {
    for (const zone of ['UTC', 'Asia/Kolkata', 'America/New_York', 'America/Los_Angeles', 'Pacific/Auckland']) {
      process.env.TZ = zone;
      offsets.add(new Date('2026-09-28T12:00:00Z').getTimezoneOffset());
      const actual = ['03/06/2026 09:00 AM','10/30/2026 05:00 PM','12/31/2026 11:59 PM','02/28/2028 12:00 AM'].map(v => easternISO(fiveWeekdays(parseTime(v))));
      assert.deepEqual(actual, ['2026-03-13T17:00:00-04:00', '2026-11-06T17:00:00-05:00', '2027-01-07T17:00:00-05:00', '2028-03-06T17:00:00-05:00'], zone);
    }
    assert.equal(offsets.size, 5, 'The runtime must actually change its local time zone for this test');
  } finally { if (previousZone === undefined) delete process.env.TZ; else process.env.TZ = previousZone; }
});

test('Task-status and precise two-hour boundaries cannot admit Workflow Suspended or expand Ground due windows', () => {
  const now = parseTime('09/28/2026 09:00 AM');
  for (const status of ['Available', 'Online / Available', 'In Progress', 'Task Suspended', 'Workflow Suspended', 'Completed']) {
    for (const [timer, onlineDue, groundDue] of [['-1s', true, true], ['-0s', true, true], ['0s', true, true], ['1s', true, false], ['1h 59m 59s', true, false], ['2h', true, false], ['2h 0m 1s', false, false]]) {
      const allowed = !['Workflow Suspended', 'Completed'].includes(status);
      for (const mode of ['ground', 'sla']) {
        const order = { mode: mode === 'ground' ? 'Ground' : 'Online', task_status: status, eta_comment: 'Existing comment', eta_due: timer, sla_expiration: '-20d', sla_red: true };
        assert.equal(queueEligibility(mode, order, now).candidate, allowed && (mode === 'sla' ? onlineDue : groundDue), `${mode} / ${status} / ${timer}`);
      }
    }
  }
  const plan = { scanned_at: now, target: now + 7200000 };
  assert.equal(currentPlan(plan, now + 1800000), true);
  assert.equal(currentPlan(plan, now + 1800001), false);
  assert.equal(currentPlan(plan, now - 1), false);
  assert.equal(currentPlan({ ...plan, target: now + 60000 }, now + 60000), false);
});
