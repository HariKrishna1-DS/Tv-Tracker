import test from 'node:test';
import assert from 'node:assert/strict';
import { Engine } from '../eta/lib/engine.js';
import { Site } from '../eta/lib/site.js';
import { Journal, blocked, readImport, encodeHistoryCSV, HISTORY_CSV_ENCODING, validateRecord } from '../eta/lib/journal.js';
import { clean, csv, easternISO, makePlan, savedExactly, confirmedSaved, reviewManualComment, reviewExcelComment } from '../eta/lib/rules.js';
import { etaFields } from '../eta/lib/eta.js';
import { fixture, FakeSite, FakeJournal, NOW } from './fixtures.mjs';

async function setup(emit = () => {}) {
  const site = new FakeSite(await fixture('ground')), journal = new FakeJournal(), events = [];
  const engine = new Engine(site, journal, async event => { events.push(structuredClone(event)); await emit(event); }, () => NOW);
  const rows = await engine.preview('ground');
  return { site, journal, engine, rows, events, approvals: rows.map(row => ({ id: row.id })) };
}

test('A changed queue comment and deadline conflict while an unchanged baseline remains pending', async () => {
  const f = await fixture('sla'), plan = await makePlan('sla', f.order, f.snapshot, f.account, NOW), site = new Site();
  let row = { ...f.order, eta_due: f.snapshot.reminders[0].due };
  site.queue = async () => ({ account: f.account, orders: [row] });
  assert.equal(await site.verifyQueueETA(plan), false);
  row = { ...row, eta_comment: '' };
  await assert.rejects(site.verifyQueueETA(plan), { code: 'PACE_QUEUE_MISMATCH' });
  row = { ...row, eta_comment: 'A colleague entered a different reviewed instruction.', eta_due: etaFields(plan.target + 86400000).input };
  await assert.rejects(site.verifyQueueETA(plan), { code: 'PACE_QUEUE_MISMATCH' });
  row = { ...row, eta_due: etaFields(plan.target).input };
  await assert.rejects(site.verifyQueueETA(plan), { code: 'PACE_QUEUE_MISMATCH' });
  row = { ...row, eta_comment: plan.comment };
  assert.equal(await site.verifyQueueETA(plan), true);
});

test('Production save verification keeps explicit queue conflict uncertain and blocked', async () => {
  const h = await setup();
  h.site.verifyQueueETA = Site.prototype.verifyQueueETA.bind(h.site);
  h.site.call = async (_id, name) => { assert.equal(name, 'save-state'); return { reminders: h.site.snapshot.reminders, validation: '' }; };
  h.site.verify = Site.prototype.verify.bind(h.site);
  h.site.submitHook = () => { h.site.orders[0].eta_comment = 'A different operator changed the queue ETA.'; h.site.orders[0].eta_due = etaFields(h.rows[0].plan.target + 86400000).input; };
  await h.engine.apply(h.rows, h.approvals);
  assert.equal(h.site.clicks, 1);
  assert.equal(h.journal.records[0].status, 'uncertain');
  assert.equal(h.journal.records[0].verificationPending, true);
  assert.equal(h.events.findLast(e => e.result).result.status, 'Needs review');
  await h.engine.apply(h.rows, h.approvals);
  assert.equal(h.site.clicks, 1, 'A conflicting queue must never cause a second submit');
});

test('Queue pending persists in History, receipt and reconciliation without a current run log', async () => {
  const h = await setup();
  h.site.verify = async () => ({ verified: true, queuePending: true });
  await h.engine.apply(h.rows, h.approvals);
  assert.equal(h.journal.records[0].queuePending, true);
  assert.equal(h.events.findLast(e => e.result).result.saved_update.queuePending, true);
  assert.equal(h.engine.runLog.records[0].pendingKey, h.journal.records[0].key);
  h.site.orders[0].eta_comment = ''; h.site.orders[0].eta_due = '';
  h.site.verifyQueueETA = Site.prototype.verifyQueueETA.bind(h.site);
  h.engine.runLog = null;
  const pending = await h.engine.recheck(h.journal.records[0].key);
  assert.equal(pending.verified, true); assert.equal(pending.queuePending, true);
  assert.equal(pending.verificationPending, false); assert.match(pending.detail, /queue confirmation is pending/i);
  assert.equal(h.journal.records[0].queuePending, true); assert.match(h.journal.records[0].detail, /pending/i);
  assert.equal(h.events.findLast(e => e.result).result.saved_update.queuePending, true);
  const restoredPreview = await h.engine.preview('ground');
  assert.equal(restoredPreview[0].pending_key, h.journal.records[0].key); assert.equal(restoredPreview[0].plan, null);
  assert(blocked(h.journal.records, { ...h.rows[0].plan, operation_key: 'different-edit', action: 'correction' }));
  h.site.orders[0].eta_comment = h.rows[0].plan.comment; h.site.orders[0].eta_due = etaFields(h.rows[0].plan.target).input;
  const resolved = await h.engine.recheck(h.journal.records[0].key);
  assert.equal(resolved.verified, true); assert.equal(resolved.queuePending, false);
  assert.equal(h.journal.records[0].queuePending, false); assert.equal(h.journal.records[0].verificationPending, false);
  assert.equal(h.site.clicks, 1);
});

test('Exact saved comment with a blank queue date stays pending and explains the site discrepancy without resubmitting', async () => {
  const h = await setup();
  h.site.verifyQueueETA = Site.prototype.verifyQueueETA.bind(h.site);
  h.site.call = async () => ({ reminders: h.site.snapshot.reminders, validation: '' });
  h.site.verify = Site.prototype.verify.bind(h.site);
  h.site.submitHook = () => { h.site.orders[0].eta_comment = h.rows[0].plan.comment; h.site.orders[0].eta_due = ''; };
  await h.engine.apply(h.rows, h.approvals);
  const saved = h.journal.records[0];
  assert.equal(saved.status, 'saved'); assert.equal(saved.queuePending, true);
  assert.match(saved.detail, /blank queue ETA date/);
  const rechecked = await h.engine.recheck(saved.key);
  assert.equal(rechecked.verified, true); assert.equal(rechecked.queuePending, true);
  assert.match(rechecked.detail, /blank queue ETA date/);
  assert.equal(h.site.clicks, 1);
  const preview = await h.engine.preview('ground');
  assert.equal(preview[0].plan, null);
  assert.equal(preview[0].pending_key, saved.key);
  assert.equal(preview[0].saved_update.eta, saved.eta);
  assert.equal(preview[0].saved_update.comment, saved.comment);
  assert.equal(preview[0].saved_update.queuePending, true);
  assert.equal(preview[0].saved_update.verificationPending, false);
  assert.equal(preview[0].status, 'Saved');
  assert.match(preview[0].detail, /ETAReview/);
  assert.equal(h.site.clicks, 1);
});

test('A conflict found after saved History keeps its duplicate block and durable qualification', async () => {
  const h = await setup(); await h.engine.apply(h.rows, h.approvals);
  h.site.verifyQueueETA = Site.prototype.verifyQueueETA.bind(h.site);
  h.site.orders[0].eta_comment = 'Another new instruction after saving.';
  const result = await h.engine.recheck(h.journal.records[0].key);
  assert.equal(result.verified, false); assert.equal(result.verificationPending, true);
  assert.equal(h.journal.records[0].status, 'saved', 'A verified save must remain a durable duplicate block');
  assert.equal(h.journal.records[0].verificationPending, true);
  assert(blocked(h.journal.records, h.rows[0].plan));
  assert.equal(h.site.clicks, 1);
});

for (const mayHaveSubmitted of [false, true]) test(`Checkpoint failure before submit ${mayHaveSubmitted ? 'after' : 'before'} provisional marker cancels and releases only the unsent attempt`, async () => {
  let failed = false;
  const h = await setup(event => {
    const active = event.runLog?.records[0];
    if (!failed && active?.step === 'Saving' && !!active.mayHaveSubmitted === mayHaveSubmitted) { failed = true; throw new Error('Synthetic session checkpoint unavailable'); }
  });
  await assert.rejects(h.engine.apply(h.rows, h.approvals), /Nothing was submitted/);
  assert(failed); assert.equal(h.site.clicks, 0); assert.equal(h.site.cancelled, true);
  assert.equal(h.journal.records[0].status, 'not_submitted');
  assert.equal(h.engine.runLog.records[0].mayHaveSubmitted, false);
  assert.match(h.engine.runLog.records[0].reason, /^Nothing was submitted/);
  assert.equal(blocked(h.journal.records, h.rows[0].plan), undefined);
  await h.engine.apply(h.rows, h.approvals); assert.equal(h.site.clicks, 1);
});

test('A checkpoint failure after preparation before reservation cancels the known-unsent form', async () => {
  let failed = false;
  const h = await setup(event => { if (!failed && event.runLog?.records[0]?.step === 'Checking status') { failed = true; throw new Error('Synthetic pre-reservation checkpoint failure'); } });
  await assert.rejects(h.engine.apply(h.rows, h.approvals), /Nothing was submitted/);
  assert(failed); assert.equal(h.site.clicks, 0); assert.equal(h.site.cancelled, true);
  assert.equal(h.journal.records.length, 0); assert.equal(h.engine.runLog.records[0].mayHaveSubmitted, false);
  await h.engine.apply(h.rows, h.approvals); assert.equal(h.site.clicks, 1);
});

test('Pre-submit checkpoint plus unavailable audit release retains reservation and still cancels', async () => {
  let failed = false;
  const h = await setup(event => { if (!failed && event.runLog?.records[0]?.step === 'Saving') { failed = true; throw new Error('Synthetic checkpoint failure'); } });
  h.journal.record = async () => { throw new Error('Synthetic audit write failure'); };
  await assert.rejects(h.engine.apply(h.rows, h.approvals), /audit write failure/);
  assert.equal(h.site.clicks, 0); assert.equal(h.site.cancelled, true);
  assert.equal(h.journal.records[0].status, 'submitting'); assert(blocked(h.journal.records, h.rows[0].plan));
});

for (const source of ['manual', 'excel']) test(`Production ${source} save/reconciliation reject reformatted raw comment and retain observed evidence`, async () => {
  const h = await setup(), comment = 'Hello,\n\n  Please preserve  these paragraphs.\nETA review is complete.  ';
  h.rows[0].plan = (source === 'manual' ? reviewManualComment : reviewExcelComment)(h.rows[0].plan, comment, { reviewer: h.site.account, now: NOW });
  h.site.submitHook = () => { const row = h.site.snapshot.reminders.at(-1); row.description_raw = clean(row.description); row.description = clean(row.description); h.site.orders[0].eta_comment = clean(comment); };
  h.site.call = async (_id, name) => name === 'save-state' ? { reminders: h.site.snapshot.reminders, validation: '' } : h.site.snapshot.reminders;
  h.site.tab = async () => 1;
  h.site.verifyQueueETA = Site.prototype.verifyQueueETA.bind(h.site);
  h.site.verify = Site.prototype.verify.bind(h.site);
  await h.engine.apply(h.rows, h.approvals);
  assert.equal(h.site.clicks, 1); assert.equal(h.journal.records[0].status, 'uncertain');
  assert.equal(h.journal.records[0].comment, comment);
  assert.equal(h.journal.records[0].observed_comment, clean(comment));
  assert.equal(h.events.findLast(e => e.result).result.status, 'Needs review');
  assert.match(h.journal.records[0].detail, /exact reviewed comment/i);
  const checked = await h.engine.recheck(h.journal.records[0].key);
  assert.equal(checked.verified, false); assert.equal(checked.verificationPending, true);
  assert.equal(h.site.clicks, 1);
});

test('Exact raw paragraphs verify independently of normalized displayed text; unavailable raw evidence fails closed', async () => {
  const h = await setup(), comment = 'Hello,\n\n  Preserve  exact spacing.  ';
  const plan = reviewManualComment(h.rows[0].plan, comment, { reviewer: h.site.account, now: NOW });
  const row = { due: etaFields(plan.target).input, related: plan.related, description: clean('(ETA) ' + comment), description_raw: '(ETA) ' + comment };
  assert.equal(savedExactly([row], plan), true); assert.equal(confirmedSaved([row], plan), true);
  assert.equal(savedExactly([{ ...row, description_raw: null }], plan), false);
  assert.equal(confirmedSaved([{ ...row, description_raw: null }], plan), false);
});

test('Journal writes and clears verification evidence while saved reservations cannot be released', async () => {
  const h = await setup(), initial = h.rows[0].plan;
  const journal = new Journal(':memory:');
  await journal.reserve(initial);
  await journal.record(initial.operation_key, 'saved', 'Queue pending', { queuePending: true, verificationPending: false, observed_comment: initial.comment });
  const row = journal.read(initial.operation_key);
  assert.equal(validateRecord(row).queuePending, true);
  assert.deepEqual(validateRecord(await readImport(JSON.stringify({ format: 'titlevision-history', version: 1, records: [row] }), 'history.json').then(rows => rows[0])), row);
  await assert.rejects(journal.record(initial.operation_key, 'not_submitted', 'Unsafe release'), /cannot be released/);
  await journal.record(initial.operation_key, 'saved', 'Fully confirmed', { queuePending: false, verificationPending: false });
  const confirmed = journal.read(initial.operation_key);
  journal.db.close();
  assert.equal(confirmed.queuePending, false); assert.equal(confirmed.verificationPending, false);
});

const headers = ['Order', 'Product', 'Arrival', 'ETA (Eastern)', 'Status', 'Detail', 'Updated (UTC)', 'Account', 'Previous ETA and source', 'Saved comment', 'Reason', 'Policy'];
async function historyRows(comment) {
  const f = await fixture('ground'), plan = await makePlan('ground', f.order, f.snapshot, f.account, NOW);
  return [headers, [f.order.number, f.order.product, f.order.arrival, easternISO(plan.target), 'saved', 'Verified', new Date(NOW).toISOString(), f.account, '', comment, '', 'ground']];
}

test('Versioned supported history CSV preserves whitespace, formula-like text and genuine leading apostrophes', async () => {
  for (const comment of ['=literal', '  =literal', '\t@literal', ' \n+literal', "'=real apostrophe", "''two apostrophes", "'ordinary text", 'plain,"quoted"\ntext']) {
    const [record] = await readImport(encodeHistoryCSV(await historyRows(comment)), 'history.csv');
    assert.equal(record.comment, comment); assert.equal(record.csv_encoding, HISTORY_CSV_ENCODING);
    assert.equal(record.import_warning, undefined);
  }
});

test('Legacy CSV whitespace shielding is removed with its unavoidable apostrophe ambiguity disclosed', async () => {
  const comment = '  =literal', [record] = await readImport(csv(await historyRows(comment)), 'legacy.csv');
  assert.equal(record.comment, comment); assert.match(record.import_warning, /literal leading apostrophe cannot be distinguished/i);
  assert.match(record.detail, /original JSON backup/);
});

test('Unsupported versioned CSV encodings and malformed literal escaping are rejected', async () => {
  const encoded = encodeHistoryCSV(await historyRows("'literal"));
  await assert.rejects(readImport(encoded.replaceAll(HISTORY_CSV_ENCODING, 'unknown-v99'), 'unknown.csv'), /Unsupported.*encoding/);
  await assert.rejects(readImport(encoded.replace("''literal", "'literal"), 'bad-escape.csv'), /Invalid versioned.*escaping/);
  const duplicate = encoded.replace('"CSV Encoding"', '"Saved comment"');
  await assert.rejects(readImport(duplicate, 'duplicate.csv'), /duplicate columns/);
});
