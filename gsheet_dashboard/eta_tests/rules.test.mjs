import test from 'node:test';
import assert from 'node:assert/strict';
import * as R from '../eta/lib/rules.js';
import { classifyDelay, latestEvidence } from '../eta/lib/evidence.js';
import { readImport, parseCSV, blocked } from '../eta/lib/journal.js';
import { fixture, NOW } from './fixtures.mjs';

test('Eastern deadlines survive DST, year boundaries, and a non-US computer timezone', () => {
  assert.equal(R.easternISO(R.fiveWeekdays(Date.parse('2026-10-30T17:00:00-04:00'))), '2026-11-06T17:00:00-05:00');
  assert.equal(R.dateText(R.fiveWeekdays(Date.parse('2026-12-31T17:00:00-05:00'))), '01/07/2027');
  assert.equal(R.dateText(R.fiveWeekdays(Date.parse('2026-09-26T17:00:00-04:00'))), '10/02/2026');
  assert.equal(R.easternISO(R.parseTime('09/23/2026 12:01 AM')), '2026-09-23T00:01:00-04:00');
  assert.throws(() => R.parseTime('02/30/2026 05:00 PM'));
  assert.throws(() => R.parseTime('09/23/2026 13:00 PM'));
  assert.throws(() => R.parseTime('09/23 05:00 PM'));
  assert.equal(R.futureETA('09/29 05:00 PM', NOW), false);
});
test('only supported order destinations are accepted', () => {
  for (const url of ['https://evil.test/OrderOverview.aspx?PublicOrderId=11111111-1111-1111-1111-111111111111', 'javascript:alert(1)', 'https://tv.datatracetitle.com.evil.test/', 'https://user:pass@tv.datatracetitle.com/OrderOverview.aspx?PublicOrderId=11111111-1111-1111-1111-111111111111']) assert.throws(() => R.orderURL(url));
});
test('order identity remains byte-compatible with the desktop SHA-256 key', async () => {
  assert.equal((await fixture()).order.key, 'd22fc5977187eec61600c3196fd77167a9feb322d7e4031d9e80b2da79762560');
});
test('Ground matches one active product by exact name and arrival', async () => {
  const f = await fixture('ground'), w = f.snapshot.workflows[0];
  assert.equal(R.matchWorkflow(f.order, [w]), w);
  assert.throws(() => R.matchWorkflow({ ...f.order, product: 'Full' }, [w]));
  assert.throws(() => R.matchWorkflow(f.order, [w, w]));
  assert.throws(() => R.matchWorkflow(f.order, [{ ...w, suspended: 'y' }]));
  assert.equal(R.matchWorkflow(f.order, [{ ...w, suspended: 'y' }], true).suspended, 'y');
  const p = await R.makePlan('ground', f.order, f.snapshot, f.account, NOW);
  assert.equal(R.dateText(p.target), '09/29/2026'); assert.equal(p.comment, R.COMMENT);
});
test('SLA date uses latest expired ETA and the matching product clock', async () => {
  const f = await fixture(), source = f.snapshot.workflows[0], top = { ...source, product: 'Completed product', external_id: 'P-000', completed: '09/21/2026', alarm_id: 'top' };
  f.snapshot.workflows.unshift(top);
  const p = await R.makePlan('sla', f.order, f.snapshot, f.account, NOW);
  assert.equal(p.workflow.external_id, 'P-001'); assert.equal(p.notice_workflow.external_id, 'P-001'); assert.equal(R.dateText(p.target), '09/25/2026');
  assert.equal(p.related, R.related(source));
});
test('all twenty reasons and the approved state/client matrix render without placeholders', async () => {
  const f = await fixture(), p = await R.makePlan('sla', f.order, f.snapshot, f.account, NOW);
  assert.equal(Object.keys(R.REASONS).length, 20);
  for (const reason of Object.keys(R.REASONS)) { const text = R.commentFor(p, reason); assert.ok(text.includes('09/25/2026')); assert.ok(!text.includes('{date}')); }
  for (const [state, client, reason] of [['MD', 'TELSIX', 'Judgment copies pending'], ['PA', 'ANY', 'Prothonotary results pending'], ...['SC', 'LA', 'NC', 'WV', 'GA'].map(s => [s, 'VYLLAMMP', 'Attorney opinion pending'])]) {
    const order = { ...f.order, state, client }; assert.equal(R.policyReason(order), reason); assert.match(R.commentFor({ ...p, order }, reason), /09\/25 EOB/);
  }
});
test('future reminders, conflicting ETAs, and stale targets fail conservatively', async () => {
  for (const mutate of [f => f.snapshot.reminders[0].due = '09/29/2026 05:00 PM', f => f.snapshot.reminders.push({ ...f.snapshot.reminders[0], description: '(ETA) Different comment' }), f => f.snapshot.reminders = []]) {
    const f = await fixture(); mutate(f); await assert.rejects(() => R.makePlan('sla', f.order, f.snapshot, f.account, NOW));
  }
  const f = await fixture(); f.snapshot.notes_issue = 'Filtered comments';
  const plan = await R.makePlan('sla', f.order, f.snapshot, f.account, NOW);
  assert.equal(plan.auto_ready, true); assert.match(plan.comment, /revised ETA/); assert.doesNotMatch(plan.comment, /because/);
});
test('new SLA notice must append exactly one row and preserve every old reminder', async () => {
  const f = await fixture(), p = await R.makePlan('sla', f.order, f.snapshot, f.account, NOW);
  const added = { due: R.dateText(p.target) + ' 5:00 PM', description: '(ETA) ' + p.comment, related: p.related };
  assert.equal(R.savedExactly([...f.snapshot.reminders, added], p), true);
  assert.equal(R.savedExactly([added], p), false);
  assert.equal(R.savedExactly([...f.snapshot.reminders, added, added], p), false);
});
test('resolved, conditional, contradictory and negated statements are distinguished', () => {
  for (const text of ['Judgment copies received.', 'We obtained the judgment copies.', 'Judgment copies are no longer required.', 'We are no longer waiting for judgment copies.', 'The attorney opinion certificate has been received.', 'Prothonotary results are available.', 'The county recorder website has been restored.', 'Legal description discrepancy resolved.', 'Judgment copies were pending but they have now been received.', 'Judgment copies were pending. Received them today.', 'Judgment copies will be received tomorrow.', 'If judgment copies are received, proceed.', "Judgment copies aren't pending.", 'No judgment copies are pending.', 'Judgment copies are no longer outstanding.', 'The recorded document has now been indexed.']) assert.notEqual(classifyDelay(text)[1], 'pending', text);
  for (const text of ['Judgment copies have not been received.', "We haven't received judgment copies.", 'Judgment copies are not yet received.', 'Judgment copies remain pending; once received we can finish.']) assert.deepEqual(classifyDelay(text), ['Judgment copies pending', 'pending']);
  assert.deepEqual(classifyDelay('Judgment copies received. Tax information remains pending.'), ['Tax information pending', 'pending']);
  assert.equal(classifyDelay('Judgment copies and attorney opinion are pending.')[1], 'conflict');
});
test('latest relevant dated evidence takes precedence and unrelated administration cannot hide resolution', async () => {
  const f = await fixture(), w = f.snapshot.workflows[0];
  const notes = [{ timestamp: '2026-09-23 08:00', text: 'Judgment copies received.' }, { timestamp: '2026-09-23 09:00', text: 'Client contact details updated.' }];
  assert.equal(latestEvidence(w, [w], notes).stamp, '2026-09-23 08:00');
  f.snapshot.notes = notes;
  const p = await R.makePlan('sla', f.order, f.snapshot, f.account, NOW); assert.equal(p.reason, '');
  assert.match(latestEvidence(w, [w, w], [{ timestamp: '2026-09-23 09:00', text: 'Product [Full Title] (WFID:1) Judgment copies pending.' }]).issue, /uniquely/);
});
test('queue countdown classification does not infer red status', () => {
  for (const v of ['-4d 2h 30m', '-5m', '-2h 1m']) assert.equal(R.queueState(v), 'expired');
  for (const v of ['2d 4h 1m', '5m', '0m']) assert.equal(R.queueState(v), 'future');
  for (const v of ['', '09/30 01:00 PM', '-oops']) assert.equal(R.queueState(v), 'unknown');
});
test('CSV is quoted correctly and protects spreadsheet formulas', () => {
  const content = R.csv([['Order', 'Description'], ['=cmd', 'a,"b"\nc'], ['  @SUM(1)', 'text']]);
  assert.deepEqual(parseCSV(content)[1], ["'=cmd", 'a,"b"\nc']); assert.ok(content.includes("'  @SUM"));
});
test('desktop CSV imports preserve SLA breach blocking and legacy Ground identities', async () => {
  const f = await fixture(), p = await R.makePlan('sla', f.order, f.snapshot, f.account, NOW);
  const headers = ['Order', 'Product', 'Arrival', 'ETA (Eastern)', 'Status', 'Detail', 'Updated (UTC)', 'Account', 'Previous ETA and source', 'Saved comment', 'Reason', 'Policy'];
  const content = R.csv([headers, [f.order.number, f.order.product, f.order.arrival, R.easternISO(p.target), 'saved', 'Verified', '2026-09-23T14:00:00+00:00', f.account, JSON.stringify({ order_url: f.order.url, sla: p.workflow.sla }), p.comment, p.reason, p.policy]]);
  const records = await readImport(content, 'desktop.csv'); assert.equal(records[0].order_key, f.order.key); assert.ok(blocked(records, p));
  const ground = await fixture('ground'), gp = await R.makePlan('ground', ground.order, ground.snapshot, ground.account, NOW);
  const g = await readImport(R.csv([headers, [f.order.number, f.order.product, f.order.arrival, R.easternISO(gp.target), 'saved', 'Verified', '2026-09-23T14:00:00+00:00', '', '', '', '', 'ground']]), 'desktop.csv');
  assert.ok(blocked(g, gp));
});
