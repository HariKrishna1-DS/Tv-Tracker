import test from 'node:test';
import assert from 'node:assert/strict';
import { Engine } from '../eta/lib/engine.js';
import { queueEligibility } from '../eta/lib/rules.js';
import { createPreviewWorkbook } from '../eta/lib/excel.js';
import { summarizeTaskStatuses } from '../eta/lib/status.js';
import { fixture, FakeSite, FakeJournal, NOW } from './fixtures.mjs';

test('A red ETA with unreadable queue text is inspected even when the original SLA timer is healthy', async () => {
  for (const mode of ['sla', 'ground']) {
    const source = await fixture('sla');
    Object.assign(source.order, { mode: mode === 'sla' ? 'Online' : 'Ground', eta_due: 'Expired', eta_red: true, sla_red: false, sla_expiration: '3d 0m' });
    const site = new FakeSite(source), journal = new FakeJournal(), engine = new Engine(site, journal, async () => {}, () => NOW);
    const rows = await engine.preview(mode);
    assert.equal(rows[0].candidate, true);
    assert.equal(rows[0].trigger, 'overdue');
    assert.equal(rows[0].status, 'Proposed');
    assert.equal(site.opens, 1);
    await engine.apply(rows, [{ id: rows[0].id }]);
    assert.equal(site.clicks, 1);
    assert.equal(journal.records[0].status, 'saved');
  }
});

test('A red ETA fallback does not bypass a known future ETA, status exclusion or verified future product reminder', async () => {
  const source = await fixture('sla');
  Object.assign(source.order, { eta_due: 'Expired', eta_red: true, sla_red: false, sla_expiration: '3d 0m' });
  assert.equal(queueEligibility('sla', { ...source.order, eta_due: '09/29/2026 05:00 PM' }, NOW).candidate, false);
  assert.equal(queueEligibility('sla', { ...source.order, task_status: 'Workflow Suspended' }, NOW).candidate, false);
  source.snapshot.reminders[0].due = '09/29/2026 05:00 PM';
  const site = new FakeSite(source), engine = new Engine(site, new FakeJournal(), async () => {}, () => NOW);
  const rows = await engine.preview('sla');
  assert.equal(site.opens, 1);
  assert.equal(rows[0].status, 'Already updated');
  assert.equal(rows[0].plan, null);
  assert.equal(site.clicks, 0);
});

test('Refresh recomputes status, red flags and candidate scope when a counted task becomes eligible', async () => {
  const source = await fixture('sla');
  source.order.task_status = 'Workflow Suspended';
  const site = new FakeSite(source), engine = new Engine(site, new FakeJournal(), async () => {}, () => NOW);
  const rows = await engine.preview('sla');
  assert.equal(rows[0].status_count_only, true);
  Object.assign(site.order, { task_status: 'Task Suspended', sla_red: false, eta_red: false, sla_expiration: '1h 0m', eta_due: '' });
  const refreshed = await engine.refreshOrder('sla', rows[0], source.account, rows);
  assert.equal(refreshed.status, 'Proposed');
  assert.equal(refreshed.candidate, true);
  assert.equal(refreshed.task_status_group, 'task_suspended');
  assert.equal(refreshed.status_count_only, false);
  assert.equal(refreshed.red_timer, false);
  assert.equal(refreshed.red, false);
  assert.equal(refreshed.trigger, 'soon');
  assert.equal(site.clicks, 0);
});

test('Refresh removes stale candidate and red flags when a task becomes healthy', async () => {
  const site = new FakeSite(await fixture('sla')), engine = new Engine(site, new FakeJournal(), async () => {}, () => NOW);
  const rows = await engine.preview('sla');
  Object.assign(site.order, { task_status: 'In Progress', sla_red: false, eta_red: false, sla_expiration: '3d 0m', eta_due: '09/29/2026 05:00 PM' });
  const refreshed = await engine.refreshOrder('sla', rows[0], site.account, rows);
  assert.equal(refreshed.status, 'Already updated');
  assert.equal(refreshed.candidate, false);
  assert.equal(refreshed.task_status_group, 'in_progress');
  assert.equal(refreshed.red_timer, false);
  assert.equal(refreshed.trigger, 'covered');
  assert.equal(refreshed.plan, null);
});

test('A status change before preparation or submit updates the result and suspended report without changing the approved plan', async () => {
  for (const duringPrepare of [false, true]) {
    const source = await fixture('sla'), site = new FakeSite(source), journal = new FakeJournal(), events = [];
    const engine = new Engine(site, journal, async event => events.push(structuredClone(event)), () => NOW);
    const rows = await engine.preview('sla'), approved = structuredClone(rows[0].plan), raw = structuredClone(rows[0].raw);
    const suspend = () => { site.order.task_status = 'Workflow Suspended'; site.orders.push({ ...site.order, task_status: 'Completed' }); site.orders.reverse(); };
    if (duringPrepare) site.prepareHook = suspend; else suspend();
    await engine.apply(rows, [{ id: rows[0].id }]);
    const result = events.findLast(event => event.result).result;
    assert.equal(result.status, 'Skipped');
    assert.equal(result.order.task_status, 'Workflow Suspended');
    assert.equal(result.task_status_group, 'workflow_suspended');
    assert.equal(result.status_count_only, true);
    assert.equal(result.candidate, false);
    assert.equal(site.clicks, 0); assert.equal(journal.records.length, duringPrepare ? 1 : 0);
    if (duringPrepare) assert.equal(journal.records[0].status, 'not_submitted');
    assert.deepEqual(rows[0].plan, approved, 'Reported live status must not mutate approved identity or wording');
    const reported = { ...rows[0], ...result, plan: null };
    assert.deepEqual(reported.raw, raw, 'Retain original queue snapshot as source evidence');
    const stats = summarizeTaskStatuses([reported]);
    assert.equal(stats.available, 0); assert.equal(stats.workflowSuspended, 1); assert.equal(stats.willUpdate, 0);
    const report = createPreviewWorkbook({ rows: [reported], mode: 'sla', account: source.account, previewId: 'status-report', revision: 1, readOnly: true, createdAt: NOW });
    assert.equal(report.sheets.find(sheet => sheet.name === 'Orders').rows.length, 0);
    assert.equal(report.sheets.find(sheet => sheet.name === 'Workflow Suspended').rows.length, 1);
    assert.ok(report.entries.every(entry => entry.suspended && !entry.editable));
  }
});
