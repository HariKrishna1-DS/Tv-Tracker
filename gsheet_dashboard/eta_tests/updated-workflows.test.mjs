import { session } from '../eta/session.js';
session.ensureLogin = async () => {};
session.previewPages = async () => null;
session.page = async () => { throw Error('Unexpected browser access'); };
import test from 'node:test';
import assert from 'node:assert/strict';
import { Engine } from '../eta/lib/engine.js';
import { Site } from '../eta/lib/site.js';
import { blocked } from '../eta/lib/journal.js';
import * as R from '../eta/lib/rules.js';
import { fixture, FakeJournal, FakeSite, NOW } from './fixtures.mjs';

test('Ground scope fills blanks at any timer and only revises filled comments when overdue', async () => {
  const { order } = await fixture('ground');
  for (const timer of ['3d 0m', '1h 0m', '-1d 0m']) assert.equal(R.queueEligibility('ground', { ...order, sla_expiration: timer }).kind, 'initial');
  for (const [timer, qualifies] of [['3h 0m', false], ['1h 0m', false], ['-1m', true]]) {
    assert.equal(R.queueEligibility('ground', { ...order, eta_comment: 'Existing', sla_expiration: timer, sla_red: false }, NOW).candidate, qualifies);
  }
  assert.equal(R.queueEligibility('ground', { ...order, mode: 'Online' }, NOW).candidate, false);
});

test('All Orders timer boundaries include exactly two hours and reject healthy or unreadable timers', async () => {
  const { order } = await fixture('sla');
  for (const [timer, qualifies, kind] of [['-1d 0m', true, 'overdue'], ['−5m', true, 'overdue'], ['0m', true, 'overdue'], ['1h 59m', true, 'soon'], ['2h', true, 'soon'], ['120m', true, 'soon'], ['2h 0m 1s', false, 'excluded'], ['1d 1m', false, 'excluded'], ['garbled', false, 'excluded']]) {
    const scope = R.queueEligibility('sla', { ...order, sla_expiration: timer, sla_red: false, eta_red: false }, NOW);
    assert.equal(scope.candidate, qualifies, timer); assert.equal(scope.kind, kind, timer);
  }
});

test('A current ETA takes precedence over a negative original SLA', async () => {
  const { order } = await fixture();
  for (const [eta, all, ground] of [['09/23/2026 12:00 PM', true, false], ['09/23/2026 12:00:01 PM', false, false], ['09/23/2026 09:00 AM', true, true], ['2h 0m', true, false], ['3h 0m', false, false]]) {
    assert.equal(R.queueEligibility('sla', { ...order, eta_due: eta }, NOW).candidate, all, eta);
    assert.equal(R.queueEligibility('ground', { ...order, mode: 'Ground', eta_due: eta }, NOW).candidate, ground, eta);
  }
});

test('Ground initial ETA uses the matching product clock when a completed product is first', async () => {
  const f = await fixture('ground'), source = f.snapshot.workflows[0];
  const top = { ...source, product: 'Earlier product', external_id: 'P0', completed: '09/20/2026', alarm_id: 'top-clock' };
  f.snapshot.workflows.unshift(top);
  const p = await R.makePlan('ground', f.order, f.snapshot, f.account, NOW);
  assert.equal(p.action, 'initial'); assert.equal(p.notice_workflow.alarm_id, source.alarm_id); assert.equal(p.related, R.related(source));
  assert.equal(p.comment, R.COMMENT); assert.equal(R.dateText(p.target), '09/29/2026');
  f.snapshot.reminders.push({ due: '09/29/2026 05:00 PM', description: '(ETA) Existing', related: R.related(top) });
  assert.equal((await R.makePlan('ground', f.order, f.snapshot, f.account, NOW)).related, R.related(source));
  f.snapshot.reminders.push({ due: '09/29/2026 05:00 PM', description: '(ETA) Existing', related: R.related(source) });
  await assert.rejects(() => R.makePlan('ground', f.order, f.snapshot, f.account, NOW), /already exists/);
});

test('A saved ETA on an unrelated first product does not block the blank target product', async () => {
  const f = await fixture('ground'), target = f.snapshot.workflows[0];
  const other = { ...target, product: 'Earlier product', external_id: 'P0', completed: '09/20/2026', alarm_id: 'top-clock' };
  f.snapshot.workflows.unshift(other);
  const p = await R.makePlan('ground', f.order, f.snapshot, f.account, NOW);
  const record = { key: f.order.key, order_key: f.order.key, order_url: f.order.url, account: f.account, status: 'saved', eta: p.target, before: { related: R.related(other) } };
  assert.equal(blocked([record], p), undefined);
  assert.equal(blocked([{ ...record, before: { related: p.related } }], p)?.status, 'saved');
});

test('All Orders ignores a future ETA on an unrelated first product', async () => {
  const f = await fixture('sla'), target = f.snapshot.workflows[0];
  const other = { ...target, product: 'Completed earlier product', external_id: 'P0', completed: '09/20/2026', alarm_id: 'top-clock' };
  f.snapshot.workflows.unshift(other);
  f.snapshot.reminders.push({ due: '10/01/2026 05:00 PM', description: '(ETA) Earlier product update', related: R.related(other) });
  const plan = await R.makePlan('sla', f.order, f.snapshot, f.account, NOW);
  assert.equal(plan.notice_workflow.alarm_id, target.alarm_id);
  assert.equal(plan.related, R.related(target));
});

test('Saved All Orders history is scoped to the actual product while unresolved attempts block the order', async () => {
  const f = await fixture('sla'), plan = await R.makePlan('sla', f.order, f.snapshot, f.account, NOW);
  const record = { key: 'other-operation', order_key: 'other-product', order_url: f.order.url, account: f.account,
    status: 'saved', eta: plan.target, updated: new Date(NOW - 60000).toISOString(), before: { related: 'Other product (09/10/2026 10:20 AM)' } };
  assert.equal(blocked([record], plan), undefined);
  // An older wrong-clock build retained the intended task key in its audit.
  assert.equal(blocked([{ ...record, order_key: plan.order.key }], plan), undefined);
  assert.equal(blocked([{ ...record, order_key: plan.order.key, before: { related: plan.related } }], plan)?.status, 'saved');
  assert.equal(blocked([{ ...record, order_key: plan.order.key, before: {} }], plan)?.status, 'saved');
  assert.equal(blocked([{ ...record, before: {} }], plan), undefined);
  for (const status of ['submitting', 'uncertain']) assert.equal(blocked([{ ...record, status }], plan)?.status, status);
  assert.equal(blocked([{ ...record, status: 'uncertain', account: 'Another account' }], plan), undefined);
});

test('A transient empty detail result is retried once with a fresh read', async () => {
  const f = await fixture('sla'), site = new Site(); let loads = 0, reads = 0;
  site.tab = async () => { loads++; return 42; };
  site.call = async () => ++reads === 1 ? null : f.snapshot;
  assert.equal(await site.inspect(f.order, f.account, 'sla'), f.snapshot);
  assert.equal(loads, 2); assert.equal(reads, 2);
});

test('Queue verification finds an updated order after its due-window key changes', async () => {
  const f = await fixture('sla'), site = new Site(), plan = await R.makePlan('sla', f.order, f.snapshot, f.account, NOW);
  const updated = { ...f.order, key: 'outside:' + f.order.url, eta_comment: plan.comment, eta_due: R.dateText(plan.target) + ' 05:00 PM' };
  site.queue = async () => ({ account: f.account, orders: [updated] });
  assert.equal(await site.verifyQueueETA(plan), true);
  updated.eta_due = '10/30/2026 05:00 PM';
  await assert.rejects(site.verifyQueueETA(plan), { code: 'PACE_QUEUE_MISMATCH' });
});

test('Queue verification rejects a different full comment even when its first 24 characters match', async () => {
  const f = await fixture('sla'), site = new Site(), plan = await R.makePlan('sla', f.order, f.snapshot, f.account, NOW);
  const updated = { ...f.order, eta_comment: plan.comment.slice(0, 24) + ' a different instruction.', eta_due: R.dateText(plan.target) + ' 05:00 PM' };
  site.queue = async () => ({ account: f.account, orders: [updated] });
  await assert.rejects(site.verifyQueueETA(plan), { code: 'PACE_QUEUE_MISMATCH' });
  updated.eta_comment = '  ' + plan.comment.replaceAll(' ', '  ') + '  ';
  assert.equal(await site.verifyQueueETA(plan), true);
});

test('Queue verification only accepts explicitly abbreviated comments with a substantial matching prefix', async () => {
  const f = await fixture('sla'), site = new Site(), plan = await R.makePlan('sla', f.order, f.snapshot, f.account, NOW);
  const updated = { ...f.order, eta_due: R.dateText(plan.target) + ' 05:00 PM' };
  site.queue = async () => ({ account: f.account, orders: [updated] });
  for (const suffix of ['..', '...', '…']) {
    updated.eta_comment = plan.comment.slice(0, 35) + suffix;
    assert.equal(await site.verifyQueueETA(plan), true);
  }
  for (const value of [plan.comment.slice(0, 35), plan.comment.slice(0, 10) + '..', plan.comment.slice(0, 10) + '…', plan.comment.slice(0, 24) + ' wrong..', plan.comment.slice(0, 24) + ' wrong…']) {
    updated.eta_comment = value;
    await assert.rejects(site.verifyQueueETA(plan), { code: 'PACE_QUEUE_MISMATCH' });
  }
});

test('Queue verification requires the exact planned ETA minute', async () => {
  const f = await fixture('sla'), site = new Site(), plan = await R.makePlan('sla', f.order, f.snapshot, f.account, NOW);
  const updated = { ...f.order, eta_comment: plan.comment };
  site.queue = async () => ({ account: f.account, orders: [updated] });
  for (const time of ['04:59 PM', '05:01 PM']) {
    updated.eta_due = R.dateText(plan.target) + ' ' + time;
    await assert.rejects(site.verifyQueueETA(plan), { code: 'PACE_QUEUE_MISMATCH' });
  }
  updated.eta_due = R.dateText(plan.target) + ' 05:00 PM';
  assert.equal(await site.verifyQueueETA(plan), true);
});

test('Queue verification accepts identical duplicate rows but refuses conflicting updated rows', async () => {
  const f = await fixture('sla'), site = new Site(), plan = await R.makePlan('sla', f.order, f.snapshot, f.account, NOW);
  const updated = { ...f.order, eta_comment: plan.comment, eta_due: R.dateText(plan.target) + ' 05:00 PM' };
  let rows = [updated, { ...updated }];
  site.queue = async () => ({ account: f.account, orders: rows });
  assert.equal(await site.verifyQueueETA(plan), true);
  for (const patch of [{ eta_comment: 'An older comment' }, { eta_due: R.dateText(plan.target) + ' 05:01 PM' }, { client: 'Conflicting client' }]) {
    rows = [updated, { ...updated, ...patch }];
    await assert.rejects(site.verifyQueueETA(plan), { code: 'PACE_QUEUE_MISMATCH' });
  }
});

test('Yearless queue ETA takes precedence over an old red SLA without opening the order', async () => {
  const { order } = await fixture('sla');
  const now = R.inEastern(2026, 9, 25, 12);
  assert.equal(R.queueEligibility('sla', { ...order, eta_due: '09/29 05:00 PM' }, now).candidate, false);
  assert.equal(R.queueEligibility('sla', { ...order, eta_due: '09/25 01:00 PM' }, now).kind, 'soon');
  assert.equal(R.queueEligibility('sla', { ...order, eta_due: '09/24 05:00 PM' }, now).kind, 'overdue');
  assert.equal(R.queueEligibility('sla', { ...order, eta_due: '01/02 05:00 PM' }, R.inEastern(2026, 12, 31, 12)).candidate, false);
});

test('Blank Ground comments with a red past client SLA require review instead of invented extra days', async () => {
  const f = await fixture('ground'); f.snapshot.workflows[0].sla = '09/22/2026 01:00 PM [NB]';
  await assert.rejects(R.makePlan('ground', f.order, f.snapshot, f.account, NOW), /SLA\/NB at 5 PM Eastern is already past/);
});

test('Upcoming non-red filled ETAs retain same-day policy and blanks use five weekdays without claiming a breach', async () => {
  for (const hasReminder of [true, false]) {
    const f = await fixture(); f.order.sla_expiration = '1h 30m'; f.order.sla_red = false; f.order.eta_red = false;
    f.snapshot.notes = [{ timestamp: '2026-09-23 09:00', text: 'Tax information remains pending.' }];
    if (hasReminder) { f.order.eta_due = '09/23/2026 11:30 AM'; f.snapshot.reminders[0].due = f.order.eta_due; }
    else { f.order.eta_comment = ''; f.snapshot.reminders = []; f.snapshot.workflows[0].sla = '09/23/2026 11:30 AM [NB]'; }
    const p = await R.makePlan('sla', f.order, f.snapshot, f.account, NOW);
    assert.equal(p.timing, 'soon'); assert.equal(p.base_eta, '2026-09-23T11:30:00-04:00');
    assert.equal(R.easternISO(p.target), hasReminder ? '2026-09-23T17:00:00-04:00' : '2026-09-30T17:00:00-04:00'); assert.equal(p.auto_ready, true);
    if (hasReminder) assert.match(p.comment, /tax information/); assert.doesNotMatch(p.comment, /could not be delivered/);
    if (hasReminder) await assert.rejects(() => R.makePlan('ground', f.order, f.snapshot, f.account, NOW));
  }
});

test('A queue timer cannot overrule a full detail deadline outside the two-hour window', async () => {
  const f = await fixture(); f.order.sla_expiration = '1h 0m'; f.snapshot.reminders[0].due = '09/23/2026 12:01 PM';
  await assert.rejects(() => R.makePlan('sla', f.order, f.snapshot, f.account, NOW), /outside this update window/);
});

test('Ground revisions and All Orders share duplicate protection for the same deadline', async () => {
  const f = await fixture(), ground = await R.makePlan('ground', { ...f.order, mode: 'Ground' }, f.snapshot, f.account, NOW), all = await R.makePlan('sla', f.order, f.snapshot, f.account, NOW);
  assert.equal(ground.action, 'revision'); assert.equal(ground.operation_key, all.operation_key); assert.notEqual(ground.comment, R.COMMENT);
  const journal = new FakeJournal(); assert.equal(await journal.reserve(ground), true); assert.ok(blocked(await journal.all(), all));
});

test('An initial Ground save can later receive a new overdue ETA while retaining both audit entries', async () => {
  const site = new FakeSite(await fixture('ground')), journal = new FakeJournal(); let now = NOW;
  const engine = new Engine(site, journal, async () => {}, () => now);
  await engine.fillGround(); assert.equal(site.clicks, 1);
  const initial = journal.records[0]; site.orders[0].eta_comment = initial.comment; site.orders[0].eta_due = R.dateText(initial.eta) + ' 05:00 PM';
  now = initial.eta + 60000; site.orders[0].eta_red = true; site.snapshot.notes = [{ timestamp: R.wallISO(now).slice(0, 16).replace('T', ' '), text: 'Tax information remains pending.' }];
  await engine.fillGround(); assert.equal(site.clicks, 2); assert.equal(journal.records.length, 2);
  assert.ok(journal.records.every(r => r.status === 'saved')); assert.match(journal.records[1].comment, /tax information/);
  await engine.updateDue('sla'); assert.equal(site.clicks, 2);
});

test('All Orders uses a neutral ETA note when a specific delay cannot be verified', async () => {
  const site = new FakeSite(await fixture()), journal = new FakeJournal(), engine = new Engine(site, journal, async () => {}, () => NOW);
  await engine.updateDue('sla'); assert.equal(site.clicks, 1);
  const f = await fixture(); f.order.state = 'MD'; f.order.client = 'TELSIX'; f.snapshot.reminders[0].description = '(ETA) Search in progress.';
  const uncertainSite = new FakeSite(f), events = [], uncertain = new Engine(uncertainSite, new FakeJournal(), async e => events.push(e), () => NOW);
  await uncertain.updateDue('sla'); assert.equal(uncertainSite.clicks, 1);
  assert.match(uncertainSite.snapshot.reminders.at(-1).description, /revised ETA/);
  assert.doesNotMatch(uncertainSite.snapshot.reminders.at(-1).description, /Judgment copies/);
});

test('Ground requires a task status column to detect Workflow Suspended, while client remains optional', async () => {
  const f = await fixture(), site = new Site(); site.tab = async () => 1;
  site.call = async () => ({ account: f.account, total: 1, headers: ['Order Number', 'Product', 'Arrival Time', 'ETA Comments', 'Online/ Ground', 'SLA Expiration', 'ETA'], rows: [{ cells: [f.order.number, f.order.product, f.order.arrival, f.order.eta_comment, 'Ground', '-1d 0m', ''], href: f.order.url, sla_red: true }] });
  await assert.rejects(() => site.queue('ground'), /queue columns changed/);
  site.call = async () => ({ account: f.account, total: 1, headers: ['Order Number', 'Product', 'Arrival Time', 'ETA Comments', 'Online/ Ground', 'SLA Expiration', 'ETA', 'Task Status'], rows: [{ cells: [f.order.number, f.order.product, f.order.arrival, f.order.eta_comment, 'Ground', '-1d 0m', '', 'Available'], href: f.order.url, sla_red: true }] });
  const { orders } = await site.queue('ground');
  await assert.rejects(() => R.makePlan('ground', orders[0], f.snapshot, f.account, NOW), /valid US state/);
  site.call = async () => ({ account: f.account, total: 1, headers: ['Order Number', 'Product', 'Arrival Time', 'ETA Comments', 'Online/ Ground', 'SLA Expiration', 'ETA', 'Task Status', 'St'], rows: [{ cells: [f.order.number, f.order.product, f.order.arrival, f.order.eta_comment, 'Ground', '-1d 0m', '', 'Available', 'NJ'], href: f.order.url, sla_red: true, eta_red: true }] });
  const current = (await site.queue('ground')).orders[0];
  const plan = await R.makePlan('ground', current, f.snapshot, f.account, NOW); assert.equal(plan.action, 'revision');
  f.snapshot.workflows[0].completed = '09/22/2026';
  await assert.rejects(() => R.makePlan('ground', current, f.snapshot, f.account, NOW), /active product/);
});
