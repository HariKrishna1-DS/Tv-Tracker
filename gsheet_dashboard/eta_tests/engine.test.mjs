import test from 'node:test';
import assert from 'node:assert/strict';
import { Engine, Stopped } from '../eta/lib/engine.js';
import { fixture, FakeJournal, FakeSite, NOW } from './fixtures.mjs';
async function setup(mode = 'sla') { const site = new FakeSite(await fixture(mode)), journal = new FakeJournal(), events = [], engine = new Engine(site, journal, async e => events.push(structuredClone(e)), () => NOW); return { site, journal, engine, events }; }
const approvals = rows => rows.filter(r => r.plan).map(r => ({ id: r.id }));

test('One Ground action finds blanks, fills the initial comment and verifies once', async () => {
  const { engine, site, journal } = await setup('ground');
  site.orders.push({ ...site.order, key: 'filled', eta_comment: 'Already assigned', sla_expiration: '3h 0m', sla_red: false });
  await engine.fillGround(); assert.equal(site.clicks, 1); assert.equal(journal.records[0].status, 'saved');
  assert.match(journal.records[0].comment, /assigned to the abstractor/); assert.equal(site.opens, 2);
  await engine.fillGround(); assert.equal(site.clicks, 1);
});
test('Ground history stays uncertain when the reminder saves but the target queue comment stays blank', async () => {
  const { engine, site, journal } = await setup('ground');
  site.submitHook = () => { site.orders[0].eta_comment = ''; };
  await engine.fillGround();
  assert.equal(journal.records[0].status, 'uncertain');
  assert.equal(site.clicks, 1);
  await engine.preview('ground');
  assert.equal(site.clicks, 1);
});
test('All Orders never reports Saved when the reminder persists but the queue ETA does not', async () => {
  const { engine, site, journal } = await setup('sla');
  site.submitHook = () => { site.orders[0].eta_due = ''; site.orders[0].eta_comment = 'Prior search required'; };
  await engine.updateDue('sla');
  assert.equal(site.clicks, 1);
  assert.equal(journal.records[0].status, 'uncertain');
  const rows = await engine.preview('sla');
  assert.equal(rows[0].pending_key, journal.records[0].key);
});
test('preview reads but never submits; approved batch saves once and records verification', async () => {
  for (const mode of ['ground', 'sla']) { const { engine, site, journal } = await setup(mode), rows = await engine.preview(mode); assert.equal(rows[0].status, 'Proposed'); assert.equal(site.clicks, 0); await engine.apply(rows, approvals(rows)); assert.equal(site.clicks, 1); assert.equal(journal.records[0].status, 'saved'); await engine.apply(rows, approvals(rows)); assert.equal(site.clicks, 1); }
});
test('uncertain save stops batch and blocks later preview and duplicate submission', async () => {
  const { engine, site, journal } = await setup(), rows = await engine.preview('sla'); site.confirmSave = false;
  await engine.apply(rows, approvals(rows)); assert.equal(journal.records[0].status, 'uncertain');
  const again = await engine.preview('sla'); assert.equal(again[0].status, 'Needs review'); assert.equal(again[0].plan, null); assert.equal(site.clicks, 1);
});
test('timeout after committed save is verified without repeating the click', async () => {
  const { engine, site, journal } = await setup(), rows = await engine.preview('sla'); site.submitHook = () => { throw new Error('timeout'); };
  await engine.apply(rows, approvals(rows)); assert.equal(site.clicks, 1); assert.equal(journal.records[0].status, 'saved');
});
test('Stop before reservation cancels the prepared form without submitting', async () => {
  const { engine, site, journal } = await setup(), rows = await engine.preview('sla'); site.prepareHook = () => { engine.stopping = true; };
  await assert.rejects(() => engine.apply(rows, approvals(rows)), Stopped); assert.equal(site.clicks, 0); assert.equal(journal.records.length, 0); assert.equal(site.cancelled, true);
});
test('Stop during a save still verifies the in-flight write', async () => {
  const { engine, site, journal } = await setup(), rows = await engine.preview('sla'); site.submitHook = () => { engine.stopping = true; };
  await engine.apply(rows, approvals(rows)); assert.equal(site.clicks, 1); assert.equal(journal.records[0].status, 'saved');
});
test('Stop arriving during durable reservation prevents the submit', async () => {
  const { engine, site, journal } = await setup(), rows = await engine.preview('sla'), reserve = journal.reserve.bind(journal);
  journal.reserve = async p => { const result = await reserve(p); engine.stopping = true; return result; };
  await assert.rejects(() => engine.apply(rows, approvals(rows)), Stopped); assert.equal(site.clicks, 0); assert.equal(journal.records[0].status, 'not_submitted');
});
test('account, queue, notes, destination clock and reminder changes prevent saving', async () => {
  for (const mutate of [s => s.account = 'Other account', s => s.orders[0].client = 'CHANGED', s => s.snapshot.notes.push({ timestamp: '2026-09-23 09:00', text: 'Judgment copies received.' }), s => s.snapshot.workflows[0].alarm_action = 'different()', s => s.snapshot.reminders[0].description = '(ETA) Changed by another user', s => Object.assign(s.orders[0], { sla_red: false, eta_red: false, sla_expiration: '3h 0m' })]) {
    const { engine, site } = await setup(), rows = await engine.preview('sla'); mutate(site); await engine.apply(rows, approvals(rows)); assert.equal(site.clicks, 0);
  }
});
test('an expired preview cannot submit', async () => { const { engine, site } = await setup(), rows = await engine.preview('sla'); rows[0].plan.scanned_at -= 1800001; await engine.apply(rows, approvals(rows)); assert.equal(site.clicks, 0); });
test('healthy timers and distant future ETAs skip navigation; unknown statuses stay visible', async () => {
  for (const [patch, status] of [[{ sla_red: false, eta_red: false, sla_expiration: '3h 0m' }, 'Excluded'], [{ eta_due: '09/29/2026 05:00 PM' }, 'Already updated'], [{ task_status: 'Unknown' }, 'Excluded']]) { const { engine, site } = await setup(); Object.assign(site.orders[0], patch); const rows = await engine.preview('sla'); assert.equal(rows[0].status, status); assert.equal(site.opens, 0); }
});
test('each matching product is prepared once and conflicting duplicate rows are never silently merged', async () => {
  const { engine, site } = await setup('ground'); site.orders.push({ ...site.order, key: 'other-product', product: 'Current Owner' }); site.snapshot.workflows.push({ ...site.snapshot.workflows[0], product: 'Current Owner', external_id: 'P2' });
  const rows = await engine.preview('ground'); assert.equal(rows.filter(r => r.plan).length, 2); assert.equal(site.opens, 1);
  site.orders = [site.order, { ...site.order, task_status: 'Active' }]; const dup = await engine.preview('ground'); assert.equal(dup[0].status, 'Needs review'); assert.equal(dup[0].count, 2);
});
test('repeat previews reuse fresh details; force, changed fields and saves bypass cache', async () => {
  const { engine, site } = await setup(); await engine.preview('sla'); site.orders[0].sla_expiration = '-1d 2m'; await engine.preview('sla'); assert.equal(site.opens, 1);
  await engine.preview('sla', true); assert.equal(site.opens, 2); site.orders[0].county = 'Changed'; const rows = await engine.preview('sla'); assert.equal(site.opens, 3);
  await engine.apply(rows, approvals(rows)); assert.equal(site.opens, 4);
});
test('interrupted scans preserve unscanned coverage and completed cache entries', async () => {
  const { engine, site, events } = await setup(); site.orders.push({ ...site.order, key: 'second', url: site.order.url + '&second=1' }); site.inspectHook = () => { engine.stopping = true; };
  await assert.rejects(() => engine.preview('sla'), Stopped);
  assert.equal(events.find(e => e.rows).rows[1].status, 'Not scanned'); assert.equal(site.opens, 1);
  engine.stopping = false; site.inspectHook = null; await engine.preview('sla'); assert.equal(site.opens, 2);
});
test('invalid/duplicate approvals cannot construct or substitute a plan', async () => {
  const { engine, site } = await setup(), rows = await engine.preview('sla');
  await assert.rejects(() => engine.apply(rows, [])); await assert.rejects(() => engine.apply(rows, [{ id: 'not-in-preview', reason: 'Tax information pending' }])); await assert.rejects(() => engine.apply(rows, [...approvals(rows), ...approvals(rows)])); assert.equal(site.clicks, 0);
});

test('All Orders progress and detail work exclude healthy timers, retaining queue coverage', async () => {
  const { engine, site, events } = await setup();
  site.orders.push(...Array.from({ length: 100 }, (_, i) => ({ ...site.order, key: 'nonred-' + i, sla_red: false, eta_red: false, sla_expiration: '3h 0m' })));
  const rows = await engine.preview('sla');
  assert.equal(rows.length, 101); assert.equal(rows.filter(r => r.candidate).length, 1); assert.equal(site.opens, 1);
  assert.ok(events.filter(e => e.progress).every(e => e.progress.total === 1));
  assert.equal(events.at(-1).stats.untouched, 100);
});

test('Ground ignores filled comments when the timer is healthy', async () => {
  const { engine, site, events } = await setup('ground');
  site.orders.push({ ...site.order, key: 'filled', eta_comment: 'Already assigned', sla_expiration: '1h 0m', sla_red: false, issue: 'Unreadable arrival' });
  const rows = await engine.preview('ground'); assert.equal(rows[1].candidate, false); assert.equal(rows[1].status, 'Excluded');
  assert.equal(site.opens, 1); assert.equal(events.at(-1).progress.total, 1);
});

test('A known pre-click failure records no submission and never calls save verification', async () => {
  const { engine, site, journal } = await setup('ground'), rows = await engine.preview('ground');
  site.submit = async () => ({ not_submitted: true, error: 'Form changed' });
  site.verify = async () => { throw new Error('Verification must not run'); };
  await engine.apply(rows, approvals(rows)); assert.equal(site.clicks, 0); assert.equal(journal.records[0].status, 'not_submitted');
  const again = await engine.preview('ground'); assert.equal(again[0].status, 'Proposed');
});

test('A read-only recheck confirms a previously uncertain save without another click', async () => {
  const { engine, site, journal } = await setup('ground'), rows = await engine.preview('ground');
  site.verify = async () => false;
  await engine.apply(rows, approvals(rows));
  const pending = await engine.preview('ground'); assert.equal(pending[0].pending_key, journal.records[0].key);
  const result = await engine.recheck(journal.records[0].key); assert.equal(result.verified, true);
  assert.equal(journal.records[0].status, 'saved'); assert.equal(site.clicks, 1);
});

test('A missing or duplicated expected ETA cannot clear an uncertain save', async () => {
  for (const duplicate of [false, true]) {
    const { engine, site, journal } = await setup('ground'), rows = await engine.preview('ground');
    site.confirmSave = duplicate; site.verify = async () => false;
    await engine.apply(rows, approvals(rows));
    if (duplicate) site.snapshot.reminders.push(structuredClone(site.snapshot.reminders[0]));
    assert.equal((await engine.recheck(journal.records[0].key)).verified, false);
    assert.equal(journal.records[0].status, 'uncertain'); assert.equal(site.clicks, 1);
  }
});

test('Ground automatically reconciles a previous saved-but-unconfirmed result without resubmission', async () => {
  const { engine, site, journal, events } = await setup('ground'); site.verify = async () => false;
  await engine.fillGround(); assert.equal(journal.records[0].status, 'uncertain');
  await engine.fillGround(); assert.equal(journal.records[0].status, 'saved'); assert.equal(site.clicks, 1);
  assert.equal(events.filter(event => event.result).at(-1).result.status, 'Saved');
});
test('All Orders reconciles a saved-but-unconfirmed ETA after the row leaves the due window', async () => {
  const { engine, site, journal } = await setup('sla'); site.verify = async () => false;
  await engine.updateDue('sla');
  site.orders[0].sla_expiration = '5d 0m'; site.orders[0].sla_red = false;
  await engine.updateDue('sla');
  assert.equal(site.clicks, 1);
  assert.equal(journal.records[0].status, 'saved');
});

test('Delayed confirmation permits later unrelated reminders but preserves the original baseline', async () => {
  for (const preserve of [true, false]) {
    const { engine, site, journal } = await setup('sla'), rows = await engine.preview('sla'); site.verify = async () => false;
    await engine.apply(rows, approvals(rows));
    site.snapshot.reminders.push({ due: '10/01/2026 05:00 PM', description: '(ETA) Later unrelated note', related: 'Other Product' });
    if (!preserve) site.snapshot.reminders.shift();
    assert.equal((await engine.recheck(journal.records[0].key)).verified, preserve); assert.equal(site.clicks, 1);
    assert.equal(journal.records[0].status, preserve ? 'saved' : 'uncertain');
  }
});
