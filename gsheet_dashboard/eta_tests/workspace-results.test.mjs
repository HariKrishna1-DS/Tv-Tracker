import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPreviewWorkbook } from '../eta/lib/excel.js';
import { productOutcome, retryableRunRecords, scanReportRows } from '../eta/lib/workspace-results.js';

function product(id, fields = {}) {
  return {id, order:{number:'TPS-QA-'+id, product:'Current Owner', task_status:'Available'},
    status:'Excluded', candidate:false, ...fields};
}

test('the read-only workbook and scan report cover the same products, including prepared corrections', () => {
  const rows = [
    product('current', {status:'Already updated'}),
    product('correction', {status:'Proposed', manual_correction:true, plan:{action:'correction'}}),
    product('held', {pending_key:'verify-first'}),
    product('unread', {status:'Needs review'}),
  ];
  const visible = scanReportRows(rows).map(row => row.id);
  const workbook = createPreviewWorkbook({rows, account:'Fixture', mode:'ground', previewId:'scan', revision:1, readOnly:true});
  assert.deepEqual(visible, ['correction','held','unread']);
  assert.deepEqual(workbook.entries.map(entry => entry.id), visible);
  assert.ok(workbook.entries.every(entry => !entry.editable));
});

test('queue outcomes distinguish an existing ETA, verification, and exclusion', () => {
  assert.equal(productOutcome(product('current',{status:'Already updated'})), 'current');
  assert.equal(productOutcome(product('verified',{status:'Saved',saved_update:{eta_state:'queue_confirmed'}})), 'Saved');
  assert.equal(productOutcome(product('unconfirmed',{status:'Saved',saved_update:{queuePending:true}})), 'uncertain');
  assert.equal(productOutcome(product('excluded')), 'skipped');
});

test('retry review can include only untouched pending products or known-unsent failures', () => {
  const pending = {id:'pending',status:'Pending',plan:{},mayHaveSubmitted:false};
  const failed = {...pending,id:'failed',status:'Failed',reason:'Page not loaded'};
  const uncertain = {...failed,id:'uncertain',mayHaveSubmitted:true,pendingKey:'hold'};
  const records = [pending,failed,uncertain];
  assert.deepEqual(retryableRunRecords({records},true),[pending]);
  assert.deepEqual(retryableRunRecords({records},false),[failed]);
});
