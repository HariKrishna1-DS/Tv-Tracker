import test from 'node:test';
import assert from 'node:assert/strict';
import { clientReviewProduct, makePlan, makeCorrectionPlan, queueEligibility, reviewExcelComment, reviewManualComment, related, orderKey } from '../eta/lib/rules.js';
import { etaFields } from '../eta/lib/eta.js';
import { Engine } from '../eta/lib/engine.js';
import { Site } from '../eta/lib/site.js';
import { createPreviewWorkbook } from '../eta/lib/excel.js';
import { whyFlagged } from '../eta/lib/presentation.js';
import { fixture, FakeSite, FakeJournal, NOW } from './fixtures.mjs';
import { preparedForm } from './initial-note-snapshot.test.mjs';

async function paused(mode = 'sla', name = 'ClientReview') {
  const f = await fixture('ground'); f.order.mode = mode === 'ground' ? 'Ground' : 'Online';
  f.order.product = f.snapshot.workflows[0].product = name;
  f.order.key = await orderKey(f.order);
  return f;
}
async function oldPlan(mode = 'sla') {
  const f = await fixture('ground'); f.order.mode = mode === 'ground' ? 'Ground' : 'Online';
  const p = await makePlan(mode, f.order, f.snapshot, f.account, NOW);
  p.order.product = p.workflow.product = p.notice_workflow.product = 'ClientReview';
  p.related = related(p.workflow); p.order.key = await orderKey(p.order);
  return { f, p };
}

test('The temporary exclusion recognizes ClientReview and queue abbreviations without excluding sibling product names', () => {
  for (const name of ['ClientReview', ' CLIENT REVIEW ', 'clientreview', 'ClientRev..', 'ClientRevi…']) assert(clientReviewProduct(name), name);
  for (const name of ['Full Title', 'Current Owner', 'Update Search', 'Attorney Approval', 'Review', 'Client', 'ClientRev', 'ClientReview Search', 'ClientReview2']) assert.equal(clientReviewProduct(name), false, name);
});

test('Ground blanks and red/soon Online ClientReview are excluded before opening, including pending History', async () => {
  for (const mode of ['ground', 'sla']) for (const name of ['ClientReview', 'ClientRev..']) {
    const f = await paused(mode, name), site = new FakeSite(f), journal = new FakeJournal();
    journal.records.push({ key: 'old-pending', order_key: f.order.key, account: f.account, status: 'uncertain' });
    for (const timer of ['-1d', '1h']) {
      site.orders[0].sla_expiration = timer;
      const engine = new Engine(site, journal, async () => {}, () => NOW), rows = await engine.preview(mode);
      assert.equal(queueEligibility(mode, site.orders[0], NOW).kind, 'product_paused');
      assert.equal(rows[0].status, 'Excluded'); assert.equal(rows[0].candidate, false);
      assert.equal(rows[0].trigger, 'product_paused'); assert.equal(rows[0].plan, null);
      assert.equal(rows[0].pending_key, undefined); assert.match(rows[0].detail, /temporarily paused/);
      assert.equal(site.opens, 0); assert.equal(site.clicks, 0); assert.equal(journal.records.length, 1);
      assert.equal(whyFlagged(rows[0]), 'ClientReview — temporarily skipped');
    }
  }
});

test('ClientReview cannot be drafted, manually corrected, or revived by uploaded comments', async () => {
  const f = await paused();
  await assert.rejects(makePlan('sla', f.order, f.snapshot, f.account, NOW), /ClientReview.*paused/);
  await assert.rejects(makeCorrectionPlan('sla', f.order, f.snapshot, f.account, NOW), /ClientReview.*paused/);
  const { p } = await oldPlan();
  for (const review of [reviewExcelComment, reviewManualComment]) assert.throws(() => review(p, 'Reviewed wording', { reviewer: f.account, now: NOW }), /ClientReview.*paused/);
  const workbook = createPreviewWorkbook({ rows: [{ id: p.order.key, order: p.order, candidate: true, status: 'Proposed', plan: p }], account: f.account, mode: 'sla', previewId: 'stale', revision: 1, createdAt: NOW });
  assert.equal(workbook.entries[0].editable, false);
  assert.match(workbook.entries[0].whyFlagged, /temporarily skipped/);
});

test('A restored pre-upgrade approval is skipped without reservation or Add', async () => {
  const { f, p } = await oldPlan(), site = new FakeSite(f), journal = new FakeJournal(), events = [];
  const engine = new Engine(site, journal, async e => events.push(e), () => NOW);
  await engine.apply([{ id: p.order.key, order: p.order, status: 'Proposed', plan: p }], [{ id: p.order.key }]);
  assert.equal(events.filter(e => e.result).at(-1).result.status, 'Excluded');
  assert.equal(site.opens, 0); assert.equal(site.clicks, 0); assert.equal(journal.records.length, 0);
  assert.equal(engine.runLog.records[0].status, 'Skipped');
});

test('Site preparation, final status check and submit independently reject paused source/destination identities', async () => {
  const f = await fixture('ground'), base = await makePlan('ground', f.order, f.snapshot, f.account, NOW);
  for (const field of ['order', 'workflow', 'notice_workflow']) {
    const p = structuredClone(base); p[field].product = 'ClientReview';
    const site = new Site(); let calls = 0; site.call = async () => { calls++; };
    await assert.rejects(site.prepare(p, f.snapshot), /ClientReview.*paused/);
    await assert.rejects(site.recheckStatus(p), /ClientReview.*paused/);
    site.prepared = { order: p.order, plan: p };
    const receipt = await site.submit(p); assert.equal(receipt.not_submitted, true); assert.equal(calls, 0);
    const form = preparedForm(f, base, { telerik: true });
    form.args.plan[field] = { ...form.args.plan[field], product: 'ClientReview' };
    const result = await form.submit(); assert.equal(result.not_submitted, true); assert.match(result.error, /ClientReview.*paused/); assert.equal(form.clicks(), 0);
  }
});

test('Blocking ClientReview leaves an eligible sibling on the same order writable once at 5 PM', async () => {
  for (const mode of ['ground', 'sla']) {
    const f = await fixture('ground'); f.order.mode = mode === 'ground' ? 'Ground' : 'Online';
    const site = new FakeSite(f), journal = new FakeJournal(), blocked = await paused(mode);
    site.orders.push(blocked.order); site.snapshot.workflows.push(blocked.snapshot.workflows[0]);
    const engine = new Engine(site, journal, async () => {}, () => NOW), rows = await engine.preview(mode);
    assert.equal(rows.filter(r => r.status === 'Proposed').length, 1); assert.equal(rows.filter(r => r.status === 'Excluded').length, 1);
    const ready = rows.find(r => r.status === 'Proposed'); assert.equal(etaFields(ready.plan.target).time, '17:00');
    await engine.apply(rows, [{ id: ready.id }]); assert.equal(site.clicks, 1); assert.equal(journal.records.length, 1);
    assert.equal(engine.runLog.records[0].status, 'Updated');
    const again = await engine.preview(mode); assert.equal(again.filter(r => r.status === 'Proposed').length, 0);
    assert.equal(site.clicks, 1); assert.equal(site.snapshot.reminders.length, 1);
  }
});

test('The live form product identity blocks renamed stale plans without blocking unrelated siblings', async () => {
  const f = await fixture('ground'), plan = await makePlan('ground', f.order, f.snapshot, f.account, NOW);
  // A stale caller still names Full Title; the actual product table now says ClientReview.
  f.snapshot.workflows[0].product = 'ClientReview';
  const form = preparedForm(f, plan, { telerik: true }), receipt = await form.submit();
  assert.equal(receipt.not_submitted, true); assert.match(receipt.error, /ClientReview.*paused/); assert.equal(form.clicks(), 0);
});

test('Existing ClientReview saves remain read-only reconcilable and reserved after restart', async () => {
  const { f, p } = await oldPlan(), site = new FakeSite(f), journal = new FakeJournal();
  site.orders = [structuredClone(p.order)]; site.snapshot.workflows = [p.workflow];
  site.orders[0].eta_due = etaFields(p.target).input; site.orders[0].eta_comment = p.comment;
  site.snapshot.reminders = [{ due: etaFields(p.target).input, related: p.related, description: '(ETA) ' + p.comment }];
  await journal.reserve(p);
  const engine = new Engine(site, journal, async () => {}, () => NOW), checked = await engine.recheck(p.operation_key);
  assert.equal(checked.verified, true); assert.equal(site.clicks, 0); assert.equal(journal.records.length, 1);
  assert.equal((await engine.preview('sla'))[0].status, 'Excluded'); assert.equal(site.clicks, 0);
});
