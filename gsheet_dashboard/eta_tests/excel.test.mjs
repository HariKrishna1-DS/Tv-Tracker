import test from 'node:test';
import assert from 'node:assert/strict';
import { createPreviewWorkbook, encodeWorkbook, decodeWorkbook, validateWorkbook, validateExcelComment, preflightWorkbook, EXCEL_LIMITS, setWorkbookValues } from '../eta/lib/excel.js';

const CREATED = '2026-09-28T10:30:00.000Z';
const makeRow = (id, status = 'Available', extra = {}) => ({ id, candidate: true, red_timer: true, status: 'Proposed', detail: 'Prepared', order: { key: id, number: `TPS-${id}`, product: 'Full Title', arrival: '09/21/2026 09:00 AM', task_status: status, mode: 'Online', sla_expiration: '-1d', sla_red: true, eta_due: '09/25 05:00 PM', eta_comment: 'Previous comment', assigned_user: 'Operator', last_user: 'Prior operator', url: `https://example.test/${id}`, queue_fields: [{ name: 'Assigned To', value: 'Operator' }, { name: 'Custom column', value: 'Captured value' }] }, plan: { comment: 'Hello, revised ETA is 10/02/2026 at 5:00 PM Eastern.', target: Date.parse('2026-10-02T21:00:00Z'), action: 'revision', workflow: { product: 'Full Title', arrival: '09/21/2026 09:00 AM', sla: '09/25/2026 05:00 PM' }, related: 'Full Title (09/21/2026 09:00 AM)', reminders_before: [], notes_snapshot: [{ text: 'Captured order note' }] }, ...extra });
const model = (rows = [makeRow('1'), makeRow('2', 'In Progress'), makeRow('3', 'Task Suspended'), makeRow('4', 'Workflow Suspended', { candidate: false, status_count_only: true, status: 'Excluded', plan: null }), makeRow('5', 'Available', { status: 'Needs review', plan: null }), makeRow('6', 'Completed', { candidate: false })], mode = 'sla') => createPreviewWorkbook({ rows, account: 'Operator', mode, previewId: 'preview-1', revision: 2, createdAt: CREATED });
const parsed = workbook => ({ sheets: workbook.sheets.map(s => ({ name: s.name, rows: [s.headers.slice(), ...s.rows.map(r => r.slice())] })) });
const sheet = (book, name = 'Orders') => book.sheets.find(s => s.name === name);
const cell = (book, row, header, value, name) => { const target = sheet(book, name), column = target.rows[0].indexOf(header); assert(column >= 0); target.rows[row][column] = value; };

test('Different review scopes exported in the same millisecond cannot share workbook approval context', () => {
  const full = model([makeRow('A'), makeRow('B')]), selected = model([makeRow('A')]);
  assert.equal(full.meta.createdAt, selected.meta.createdAt);
  const rejected = validateWorkbook(selected, parsed(full));
  assert.equal(rejected.valid, false, 'A full-preview workbook was accepted for a smaller review at the same export time');
  assert.equal(validateWorkbook(selected, parsed(selected)).valid, true);
});

test('A replaced workbook has a distinct export identity even with identical products and timestamp', () => {
  const old = model([makeRow('A')]), replacement = model([makeRow('A')]);
  assert.equal(old.meta.createdAt, replacement.meta.createdAt);
  assert.notEqual(old.meta.exportId, replacement.meta.exportId);
  assert.equal(validateWorkbook(replacement, parsed(old)).valid, false);
  assert.equal(validateWorkbook(replacement, parsed(replacement)).valid, true);
});

test('Retained schema-3 workbook models without an export identity validate against their original context', () => {
  const retained = model(); delete retained.meta.exportId;
  retained.sheets.find(s => s.name === 'Pace preview').rows = Object.entries(retained.meta);
  assert.equal(validateWorkbook(retained, parsed(retained)).valid, true);
});

test('Flat schema has one Comment, separate product identity and relevant reference cells', async () => {
  const book = model(), main = sheet(book), suspended = sheet(book, 'Workflow Suspended');
  assert.equal(main.rows.length, 4); assert.equal(suspended.rows.length, 1);
  assert.equal(main.headers.filter(h => /comment/i.test(h)).length, 1);
  for (const h of ['Order No', 'Product Type', 'Why flagged', 'State', 'County', 'ETA Date', 'ETA Time', 'ETA Comment']) assert(main.headers.includes(h));
  for (const h of ['ETA Date', 'ETA Time', 'ETA Comment']) assert.equal(suspended.rows[0][suspended.headers.indexOf(h)], '');
  assert.equal(book.sheets.length, 3); assert(book.sheets[2].hidden);
  const review = validateWorkbook(book, await decodeWorkbook(await encodeWorkbook(book), book.filename));
  assert.equal(review.valid, true, JSON.stringify(review.errors));
  assert.deepEqual(review.counts, { processed: 4, editable: 3, changed: 0, unchanged: 3, workflowSuspended: 1, readOnly: 1 });
});
test('Read-only reports retain attention, skipped, saved and covered initial rows without authorizing edits', async () => {
  const rows = ['Needs review','Not scanned','Saved','Skipped','Already updated'].map((status,i) => makeRow('report'+i,'Available',{ status, plan:null, candidate:false, red_timer:false, trigger:i===4?'initial':undefined, saved_update:i===2?{eta:Date.parse('2026-10-02T21:00:00Z'),comment:'Verified saved wording'}:undefined }));
  const book = createPreviewWorkbook({ rows, account:'Operator',mode:'ground',previewId:'report',revision:1,readOnly:true });
  assert.equal(book.entries.length,5); assert(book.entries.every(e=>!e.editable));
  assert.equal(book.entries[2].comment,'Verified saved wording');
  const upload = await decodeWorkbook(await encodeWorkbook(book), book.filename);
  assert(validateWorkbook(book,upload).valid); cell(upload,1,'ETA Comment','Do not bypass review');
  assert(!validateWorkbook(book,upload).valid);
});
test('Export locks identities and formats editable dates/times as real Excel cells', async () => {
  const X = await import('../eta/vendor/xlsx.mjs'), book = model(), bytes = await encodeWorkbook(book), raw=X.read(bytes,{type:'array',cellStyles:true,cellNF:true});
  const ws=raw.Sheets.Orders, at=h=>ws[X.utils.encode_cell({r:1,c:sheet(book).headers.indexOf(h)})];
  assert.equal(at('ETA Time').t,'n'); assert.equal(at('ETA Time').w,'5:00 PM'); assert.equal(at('ETA Date').w,'10/02/2026');
  const zip=X.CFB.read(bytes,{type:'array'}), xml=path=>new TextDecoder().decode(X.CFB.find(zip,'Root Entry/'+path).content);
  assert.match(xml('xl/worksheets/sheet1.xml'),/sheetProtection/); assert.match(xml('xl/worksheets/sheet1.xml'),/state="frozen"/);
  assert.match(xml('xl/styles.xml'),/protection locked="0"/);
  const dateCol=X.utils.encode_col(sheet(book).headers.indexOf('ETA Date')),timeCol=X.utils.encode_col(sheet(book).headers.indexOf('ETA Time'));
  assert.match(xml('xl/worksheets/sheet1.xml'),new RegExp(`type="date"[^>]*sqref="${dateCol}2:${dateCol}5"`));
  assert.match(xml('xl/worksheets/sheet1.xml'),new RegExp(`type="time"[^>]*sqref="${timeCol}2:${timeCol}5"`));
});
test('Ground export preserves its candidate flow while Workflow Suspended is never editable', () => {
  const rows = [makeRow('legacy', 'Active'), makeRow('blank', ''), makeRow('blocked', 'Workflow Suspended', { status_count_only: true })];
  const book = model(rows, 'ground');
  assert.equal(sheet(book).rows.length, 2); assert.equal(sheet(book, 'Workflow Suspended').rows.length, 1);
  assert.equal(book.entries.find(e => e.id === 'blocked').editable, false);
  assert.equal(book.entries.find(e => e.id === 'blocked').comment, '');
});

test('Excel retains Workflow Suspended coverage when a duplicate queue row reports Available first', () => {
  const row = makeRow('conflict', 'Available', { task_status_group: 'workflow_suspended', status_count_only: true, candidate: false, plan: null, status: 'Excluded' });
  row.raw = [row.order, { ...row.order, task_status: 'Workflow Suspended' }];
  const book = model([row]), suspended = sheet(book, 'Workflow Suspended');
  assert.equal(sheet(book).rows.length, 0); assert.equal(suspended.rows.length, 1);
  assert.equal(suspended.rows[0][suspended.headers.indexOf('Task Status')], 'Workflow Suspended');
  assert.equal(book.entries[0].editable, false);
  assert.equal(validateWorkbook(book, parsed(book)).counts.workflowSuspended, 1);
});

test('Count-only flags or raw Workflow Suspended rows cannot leak drafted comments into Excel', () => {
  for (const extra of [{ status_count_only: true }, { raw: [{ task_status: 'Workflow Suspended' }] }]) {
    const row = makeRow('suspended-conflict', 'Available', extra), book = model([row]);
    assert.equal(sheet(book).rows.length, 0); assert.equal(sheet(book, 'Workflow Suspended').rows.length, 1);
    assert.equal(book.entries[0].editable, false); assert.equal(book.entries[0].comment, '');
    assert.equal(sheet(book, 'Workflow Suspended').rows[0][sheet(book, 'Workflow Suspended').headers.indexOf('ETA Comment')], '');
    assert(validateWorkbook(book, parsed(book)).valid);
  }
});

test('Excel review preserves exact uploaded wording and highlights only changes', () => {
  const book = model(), upload = parsed(book), revised = 'Hello, this is the manually reviewed update.\nETA: 10/02/2026 at 5 PM Eastern.';
  cell(upload, 1, 'ETA Comment', revised);
  const review = validateWorkbook(book, upload);
  assert.equal(review.valid, true); assert.equal(review.counts.changed, 1); assert.equal(review.changes[0].comment, revised); assert.equal(review.changes[0].diff.comment, true);
});

test('Excel matching tolerates sorted rows and reordered columns while keeping same-order products distinct', () => {
  const rows = [makeRow('A'), makeRow('B')]; rows[1].order.number = rows[0].order.number;
  const book = model(rows), upload = parsed(book), target = sheet(upload);
  const head = target.rows.shift(); target.rows.reverse(); target.rows.unshift(head);
  target.rows = target.rows.map(row => row.slice().reverse());
  const review = validateWorkbook(book, upload);
  assert.equal(review.valid, true); assert.equal(review.entries.length, 2); assert.equal(new Set(review.entries.map(e => e.id)).size, 2);
});

test('Excel rejects unknown, duplicate, missing and mismatched order/product identities', () => {
  const book = model();
  for (const mutate of [upload => cell(upload, 1, 'Order No', 'UNKNOWN'), upload => cell(upload, 1, 'Product key', 'UNKNOWN'), upload => sheet(upload).rows.splice(1, 1), upload => sheet(upload).rows.push(sheet(upload).rows[1].slice())]) {
    const upload = parsed(book); mutate(upload); const review = validateWorkbook(book, upload);
    assert.equal(review.valid, true); assert.equal(review.partial, true); assert.equal(review.entries.some(e => e.id === book.entries[0].id), false); assert(review.errors.some(e => /identity|Order No|missing|duplicate/i.test(e.message)));
  }
});

test('Excel rejects changed locked references, account and revision', () => {
  const book = model();
  for (const header of ['Why flagged','Task Status','State','County','Client','SLA Timer']) {
    const upload=parsed(book); cell(upload,1,header,'Modified'); const review=validateWorkbook(book,upload);
    assert(review.partial); assert.equal(review.entries.some(entry=>entry.id===book.entries[0].id),false);
    assert(review.errors.some(error=>error.field===header && /read-only reference/.test(error.message)));
  }
  { const upload=parsed(book); cell(upload,1,'Product Type','Modified'); assert(validateWorkbook(book,upload).errors.some(e=>/identity/.test(e.message))); }
  for (const field of ['account', 'revision', 'previewId']) {
    const upload = parsed(book), metadata = sheet(upload, 'Pace preview'); metadata.rows.find(row => row[0] === field)[1] = 'changed';
    assert(validateWorkbook(book, upload).errors.some(e => /preview or account/.test(e.message)));
  }
});

test('Why flagged is accurate inclusion context and cannot be edited to bypass a blocked product', () => {
  const ground=makeRow('blank','Available',{trigger:'initial'}); ground.order.eta_comment=''; ground.plan.action='initial';
  const sla=makeRow('sla'); sla.order.eta_due=''; sla.plan.timing='overdue'; sla.plan.old_reminder=null;
  const eta=makeRow('eta'); eta.plan.timing='soon'; eta.plan.old_reminder={due:'09/28/2026 11:00 AM'};
  const book=model([ground,sla,eta]);
  assert.deepEqual(book.entries.map(entry=>entry.whyFlagged),['Blank ETA comment','SLA overdue','ETA due within 2 hours']);
  const upload=parsed(book); cell(upload,1,'Why flagged','SLA overdue');
  const review=validateWorkbook(book,upload); assert(review.partial); assert.equal(review.entries.length,2);
  assert.equal(review.errors[0].field,'Why flagged');
});

test('New reason column preserves 5 PM and non-default 2:30 PM as exact Excel serial round trips', async () => {
  const book=model([makeRow('five'),makeRow('two-thirty')]);
  setWorkbookValues(book,[{id:'two-thirty',date:'10/02/2026',time:'14:30',comment:'Operator reviewed a 2:30 PM ETA.'}]);
  const bytes=await encodeWorkbook(book), upload=await decodeWorkbook(bytes,book.filename), review=validateWorkbook(book,upload);
  assert.equal(review.valid,true,JSON.stringify(review.errors));
  assert.deepEqual(review.entries.map(entry=>entry.time),['17:00','14:30']);
  assert.deepEqual(review.entries.map(entry=>entry.target),[Date.parse('2026-10-02T21:00:00Z'),Date.parse('2026-10-02T18:30:00Z')]);
  assert.equal(review.entries[1].comment,'Operator reviewed a 2:30 PM ETA.');
});

test('A retained schema-3 session model without Why flagged still decodes and reviews exact edits safely', async () => {
  const book=model([makeRow('retained')]);
  book.sheets.forEach(target=>target.headers=[...target.headers]);
  for(const target of book.sheets.filter(s=>s.name!=='Pace preview')) {
    const index=target.headers.indexOf('Why flagged'); target.headers.splice(index,1); target.rows.forEach(row=>row.splice(index,1));
  }
  book.entries.forEach(entry=>delete entry.whyFlagged);
  const upload=await decodeWorkbook(await encodeWorkbook(book),book.filename);
  cell(upload,1,'ETA Time','2:30 PM'); cell(upload,1,'ETA Comment','Reviewed from the retained original workbook.');
  const review=validateWorkbook(book,upload); assert.equal(review.valid,true,JSON.stringify(review.errors));
  assert.equal(review.entries[0].time,'14:30'); assert.equal(review.entries[0].comment,'Reviewed from the retained original workbook.');
  const X=await import('../eta/vendor/xlsx.mjs'),zip=X.CFB.read(await encodeWorkbook(book),{type:'array'});
  const xml=new TextDecoder().decode(X.CFB.find(zip,'Root Entry/xl/worksheets/sheet1.xml').content);
  assert.match(xml,/type="date"[^>]*sqref="H2:H2"/); assert.match(xml,/type="time"[^>]*sqref="I2:I2"/);
});

test('Excel never accepts comments for Workflow Suspended or blocked review rows', () => {
  const book = model();
  for (const header of ['ETA Comment', 'ETA Time']) {
    const upload = parsed(book); cell(upload, 1, header, 'Do not submit me', 'Workflow Suspended'); assert.equal(validateWorkbook(book, upload).valid, false);
  }
  const upload = parsed(book); cell(upload, 4, 'ETA Comment', 'Manually bypassed missing data');
  assert(validateWorkbook(book, upload).errors.some(e => /read-only/.test(e.message)));
});

test('Every modified Workflow Suspended context blocks the complete workbook independently of error wording', () => {
  const book = model(), mutations = [
    ...['ETA Date', 'ETA Time', 'ETA Comment'].map(header => upload => cell(upload, 1, header, 0, 'Workflow Suspended')),
    upload => cell(upload, 1, 'County', 'Changed', 'Workflow Suspended'),
    upload => cell(upload, 1, 'Product Type', 'Changed', 'Workflow Suspended'),
    upload => sheet(upload, 'Workflow Suspended').rows.splice(1, 1),
    upload => sheet(upload, 'Workflow Suspended').rows.push(sheet(upload, 'Workflow Suspended').rows[1].slice())
  ];
  for (const mutate of mutations) {
    const upload = parsed(book); mutate(upload); const result = validateWorkbook(book, upload);
    assert.equal(result.valid, false, JSON.stringify(result));
    assert(result.errors.some(error => error.sheet === 'Workflow Suspended'));
    assert(result.entries.every(entry => entry.id !== '4'));
  }
  assert.equal(validateWorkbook(book, parsed(book)).valid, true);
});

test('Decoded XLSX midnight zero is a nonblank forbidden suspended update', async () => {
  const book = model(), X = await import('../eta/vendor/xlsx.mjs');
  const raw = X.read(await encodeWorkbook(book), { type: 'array', cellFormula: true });
  const timeColumn = sheet(book, 'Workflow Suspended').headers.indexOf('ETA Time');
  raw.Sheets['Workflow Suspended'][X.utils.encode_cell({ r: 1, c: timeColumn })] = { t: 'n', v: 0, z: 'h:mm AM/PM' };
  const upload = await decodeWorkbook(new Uint8Array(X.write(raw, { type: 'array', bookType: 'xlsx' })), book.filename);
  assert.equal(sheet(upload, 'Workflow Suspended').rows[1][timeColumn], 0);
  const result = validateWorkbook(book, upload);
  assert.equal(result.valid, false); assert(result.errors.some(error => /Leave ETA/.test(error.message)));
});

test('Excel reports missing columns, extra sheets and formulas with sheet and row context', () => {
  const book = model();
  const renamed = parsed(book); sheet(renamed).rows[0][0] = 'Renamed'; assert.equal(validateWorkbook(book, renamed).valid, false);
  const extra = parsed(book); extra.sheets.push({ name: 'Other', rows: [] }); assert.equal(validateWorkbook(book, extra).valid, false);
  const removed = parsed(book); removed.sheets.pop(); assert.equal(validateWorkbook(book, removed).valid, false);
  const formula = parsed(book); cell(formula, 1, 'ETA Comment', { formula: 'HYPERLINK("https://example.test")' });
  assert.equal(validateWorkbook(book, formula).errors.find(e => /Formulas/.test(e.message)).row, 2);
});

test('Excel rejects empty, oversized and control-character comments without silently rewriting them', () => {
  const book = model();
  for (const value of ['   ', 'x'.repeat(1001), 'Hidden\u202ereversed text']) {
    const upload = parsed(book); cell(upload, 1, 'ETA Comment', value); const result=validateWorkbook(book,upload); assert(result.partial); assert.equal(result.entries.some(e=>e.number==='TPS-1'),false);
  }
  const blank=parsed(book); cell(blank,1,'ETA Comment',''); assert.equal(validateWorkbook(book,blank).entries[0].comment,book.entries[0].comment);
  assert.equal(validateExcelComment('Exactly this\nwording\tand whitespace.'), '');
});

test('Excel data validation bounds untrusted worker message payloads independently of the parser', () => {
  const book = model(), upload = parsed(book);
  sheet(upload).rows[1].push(...Array(EXCEL_LIMITS.columns).fill(''));
  assert.equal(validateWorkbook(book, upload).valid, false);
  assert.equal(validateWorkbook(book, { sheets: Array(9).fill({}) }).valid, false);
  const large = parsed(book); cell(large, 1, 'ETA Comment', 'x'.repeat(32768)); assert.equal(validateWorkbook(book, large).valid, false);
});

test('Excel ZIP preflight rejects renamed files, empty or oversized uploads before loading SheetJS', () => {
  assert.throws(() => preflightWorkbook(new Uint8Array(22), 'sample.csv'), /\.xlsx/);
  assert.throws(() => preflightWorkbook(new Uint8Array(0), 'sample.xlsx'), /empty or corrupted/);
  assert.throws(() => preflightWorkbook(new Uint8Array(50), 'sample.xlsx'), /not a valid/);
  assert.throws(() => preflightWorkbook(new Uint8Array(EXCEL_LIMITS.fileBytes + 1), 'sample.xlsx'), /too large/);
});

test('Bundled SheetJS round-trip creates a real xlsx and preserves literal formula-like text', async () => {
  const book = model([makeRow('1')]); sheet(book).rows[0][sheet(book).headers.indexOf('ETA Comment')] = '=This is plain text, never an executable formula';
  const bytes = await encodeWorkbook(book); assert.equal(bytes[0], 0x50); assert.equal(bytes[1], 0x4b);
  const upload = await decodeWorkbook(bytes, book.filename), review = validateWorkbook(book, upload);
  assert.equal(review.valid, true); assert.match(review.entries[0].comment, /^=This/);
});

test('Bundled SheetJS decode returns formula markers for row-level rejection', async () => {
  const XLSX = await import('../eta/vendor/xlsx.mjs'), book = model(), bytes = await encodeWorkbook(book), workbook = XLSX.read(bytes, { type: 'array' });
  const ws = workbook.Sheets['Orders'], column = sheet(book).headers.indexOf('ETA Comment');
  ws[XLSX.utils.encode_cell({ r: 1, c: column })] = { t: 's', f: '"Do not evaluate"', v: 'Do not evaluate' };
  const malicious = new Uint8Array(XLSX.write(workbook, { type: 'array', bookType: 'xlsx' }));
  const review = validateWorkbook(book, await decodeWorkbook(malicious, 'revised.xlsx'));
  assert.equal(review.valid, false); assert(review.errors.some(e => /Formulas/.test(e.message)));
});

test('Excel ZIP preflight blocks corrupted and oversized expanded entry declarations', async () => {
  const bytes = await encodeWorkbook(model()), truncated = bytes.slice(0, -3);
  assert.throws(() => preflightWorkbook(truncated, 'broken.xlsx'), /corrupted/);
  const forged = bytes.slice(), view = new DataView(forged.buffer); let central = -1;
  for (let i = 0; i < forged.length - 46; i++) if (view.getUint32(i, true) === 0x02014b50) { central = i; break; }
  assert(central >= 0); view.setUint32(central + 24, EXCEL_LIMITS.expandedBytes + 1, true);
  assert.throws(() => preflightWorkbook(forged, 'oversized.xlsx'), /expanded workbook is too large/);
});

test('Excel decode checks actual decompressed lengths and CRC rather than trusting ZIP declarations', async () => {
  const bytes = await encodeWorkbook(model()), corrupted = bytes.slice(), checksum = new DataView(corrupted.buffer); let central = -1;
  for (let i = 0; i < corrupted.length - 46; i++) if (checksum.getUint32(i, true) === 0x02014b50 && checksum.getUint32(i + 24, true) > 0) { central = i; break; }
  assert(central >= 0); checksum.setUint32(central + 16, checksum.getUint32(central + 16, true) ^ 1, true);
  await assert.rejects(decodeWorkbook(corrupted, 'corrupted.xlsx'), /checksum/);
  const forged = bytes.slice(), sizes = new DataView(forged.buffer), local = sizes.getUint32(central + 42, true);
  sizes.setUint32(central + 24, 0, true); sizes.setUint32(local + 22, 0, true);
  await assert.rejects(decodeWorkbook(forged, 'forged.xlsx'), /exceeds its declared size/);
});

test('Excel preflight rejects ZIP64 extra fields that could override bounded ordinary sizes', async () => {
  const bytes = await encodeWorkbook(model()), original = new DataView(bytes.buffer), end = bytes.length - 22, central = original.getUint32(end + 16, true), nameLength = original.getUint16(central + 28, true), extraLength = original.getUint16(central + 30, true), at = central + 46 + nameLength;
  const forged = new Uint8Array(bytes.length + 4); forged.set(bytes.subarray(0, at)); forged.set([1, 0, 0, 0], at); forged.set(bytes.subarray(at), at + 4);
  const view = new DataView(forged.buffer); view.setUint16(central + 30, extraLength + 4, true); view.setUint32(end + 4 + 12, original.getUint32(end + 12, true) + 4, true);
  assert.throws(() => preflightWorkbook(forged, 'zip64.xlsx'), /ZIP64/);
});
