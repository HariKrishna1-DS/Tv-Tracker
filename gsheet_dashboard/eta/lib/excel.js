import { classifyTaskStatus } from './status.js';
import { clientReviewProduct } from './rules.js';
import { etaFields, resolveETA, traceETA } from './eta.js';
import { preflightWorkbook, verifyZipContents } from './excel-preflight.js';
import { whyFlagged } from './presentation.js';
export { preflightWorkbook };
export const EXCEL_LIMITS = Object.freeze({ fileBytes: 10485760, expandedBytes: 67108864, entryBytes: 25165824, zipEntries: 256, sheets: 3, rows: 15000, columns: 160, cells: 500000, cellCharacters: 32767, totalCharacters: 12582912, commentCharacters: 1000 });
export const EXCEL_SCHEMA = 'Pace preview 3';
// Schema 3 remains compatible with revision-bound workbooks already retained
// in session storage. New downloads add protected export identity; validation
// always uses the exact retained model rather than reinterpreting older files.
export const EXCEL_COLUMNS = Object.freeze(['Order No', 'Product Type', 'Why flagged', 'Task Status', 'State', 'County', 'Client', 'SLA Timer', 'ETA Date', 'ETA Time', 'ETA Comment']);
export const EDITABLE_COLUMNS = ['ETA Date', 'ETA Time', 'ETA Comment'];
const MAIN = 'Orders', SUSPENDED = 'Workflow Suspended', META = 'Pace preview', KEY = 'Product key';
const str = value => value == null ? '' : String(value);
const check = (ok, message) => { if (!ok) throw new Error(message); };
const statusOf = row => row.status_count_only || row.raw?.some(o => classifyTaskStatus(o.task_status).countOnly) ? classifyTaskStatus('Workflow Suspended') : classifyTaskStatus(row.order?.task_status);
export function validateExcelComment(value) {
  if (typeof value !== 'string' || !value.trim()) return 'Comment cannot be empty.';
  if (value.length > 1000) return 'Keep Comment to 1,000 characters.';
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(value)) return 'Remove unsupported control characters from Comment.';
  return '';
}
export function createPreviewWorkbook({ rows, account, mode, previewId, revision, createdAt = Date.now(), readOnly = false }) {
  check(Array.isArray(rows) && rows.length <= EXCEL_LIMITS.rows, 'The preview contains too many rows.');
  check(previewId && account && revision != null, 'A connected completed preview is required.');
  const included = rows.filter(row => readOnly ? row.candidate || row.trigger === 'initial' || row.red_timer || row.status_count_only || row.pending_key || ['Saved', 'Skipped', 'Needs review', 'Not scanned'].includes(row.status) : statusOf(row).countOnly ? row.status_count_only || row.candidate || row.red_timer : (row.candidate || row.manual_correction || row.plan?.action === 'correction') && (mode === 'ground' || statusOf(row).process));
  const headers = [...EXCEL_COLUMNS, KEY];
  check(headers.length <= EXCEL_LIMITS.columns, 'Too many reference columns. Select fewer orders.');
  const main = { name: MAIN, headers, rows: [] }, suspended = { name: SUSPENDED, headers, rows: [] };
  // Separate exports can share a timestamp, preview and revision while holding
  // different selections. Bind each new file to its retained model explicitly.
  const meta = { schema: EXCEL_SCHEMA, previewId, account, mode, revision: str(revision), createdAt: new Date(createdAt).toISOString(), exportId: crypto.randomUUID() };
  const metadata = { name: META, headers: ['Field', 'Value'], rows: Object.entries(meta), hidden: true };
  const entries = [], ids = new Set(); let chars = 0;
  for (const row of included) {
    const order = row.order, status = statusOf(row), editable = !readOnly && !status.countOnly && ![order.product, row.plan?.workflow?.product, row.plan?.notice_workflow?.product].some(clientReviewProduct) && row.status === 'Proposed' && !!row.plan && !row.pending_key;
    check(row.id && !ids.has(row.id), 'Duplicate task identity in preview.'); ids.add(row.id);
    const saved = row.status === 'Saved' && row.saved_update, target = saved?.eta || row.plan?.target;
    const eta = target ? etaFields(target) : null, comment = status.countOnly ? '' : str(saved?.comment ?? row.plan?.comment ?? order.eta_comment);
    check(!editable || !validateExcelComment(comment), 'A comment is invalid. Refresh this preview.');
    const sheet = status.countOnly ? suspended : main;
    const date = status.countOnly ? '' : eta?.date || '', time = status.countOnly ? '' : eta?.time || '';
    const product = row.plan?.workflow?.product || order.product;
    const reason = whyFlagged(row, { mode, scannedAt: row.plan?.scan_started_at ?? row.plan?.scanned_at });
    const values = [order.number, product, reason, status.countOnly ? 'Workflow Suspended' : order.task_status, order.state, order.county, order.client, order.sla_expiration, date, time, comment, row.id].map(str);
    chars += values.reduce((sum, v) => sum + v.length, 0);
    check(chars <= EXCEL_LIMITS.totalCharacters && values.every(v => v.length <= EXCEL_LIMITS.cellCharacters), 'The preview contains too much text.');
    sheet.rows.push(values);
    entries.push({ id: row.id, number: str(order.number), product: str(product), whyFlagged: reason, editable, comment, date, time, target: eta?.target, status: str(order.task_status), suspended: status.countOnly, sheet: sheet.name, row: sheet.rows.length + 1 });
  }
  const sheets = [main, suspended, metadata];
  check(sheets.reduce((sum, s) => sum + (s.rows.length + 1) * s.headers.length, 0) <= EXCEL_LIMITS.cells, 'The preview has too many cells.');
  return { schemaVersion: 3, meta, sheets, entries, readOnly, filename: (readOnly ? 'Pace_Scan_' : 'Pace_Preview_') + meta.createdAt.slice(0, 10) + '_' + meta.createdAt.slice(11, 16).replace(':', '') + '.xlsx' };
}
export function setWorkbookValues(model, entries) {
  const values = new Map(entries.map(entry => [entry.id, entry]));
  const sheet = model.sheets.find(s => s.name === MAIN), key = sheet.headers.indexOf(KEY);
  for (const row of sheet.rows) {
    const entry = values.get(row[key]); if (!entry) continue;
    for (const [header, field] of [['ETA Date', 'date'], ['ETA Time', 'time'], ['ETA Comment', 'comment']]) if (entry[field] != null) row[sheet.headers.indexOf(header)] = entry[field];
  }
  return model;
}
export async function encodeWorkbook(model) {
  const X = await import('../vendor/xlsx.mjs'), { formatWorkbook, columnWidth, rowHeight } = await import('./excel-format.js');
  const book = X.utils.book_new();
  for (const sheet of model.sheets) {
    const data = [sheet.headers.map(v => ({ t: 's', v })), ...sheet.rows.map(row => row.map((value, index) => {
      const header = sheet.headers[index];
      if (value && ['ETA Date', 'ETA Time'].includes(header)) {
        const eta = resolveETA(row[sheet.headers.indexOf('ETA Date')], row[sheet.headers.indexOf('ETA Time')]);
        return header === 'ETA Date' ? { t: 'n', v: (Date.UTC(eta.year, eta.month - 1, eta.day) - Date.UTC(1899, 11, 30)) / 86400000, z: 'mm/dd/yyyy' } : { t: 'n', v: eta.minutes / 1440, z: 'h:mm AM/PM' };
      }
      return { t: 's', v: str(value) };
    }))];
    const ws = X.utils.aoa_to_sheet(data);
    if (sheet.name === MAIN) ws.A1.c = [{ a: 'Pace', t: 'Edit the last 3 columns only: ETA Date, ETA Time and ETA Comment. All times are Eastern.' }];
    ws['!cols'] = sheet.headers.map(h => ({ wch: columnWidth(h), hidden: h === KEY }));
    ws['!rows'] = [{ hpt: 32 }, ...sheet.rows.map(row => ({ hpt: rowHeight(sheet.headers, row) }))];
    if (sheet.name !== META && sheet.rows.length) ws['!autofilter'] = { ref: X.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: sheet.rows.length, c: sheet.headers.length - 1 } }) };
    X.utils.book_append_sheet(book, ws, sheet.name);
  }
  book.Workbook = { Sheets: model.sheets.map(s => ({ name: s.name, Hidden: s.hidden ? 1 : 0 })) };
  return formatWorkbook(new Uint8Array(X.write(book, { type: 'array', bookType: 'xlsx', compression: true })), model, X);
}
export async function decodeWorkbook(input, filename, { expectedRows = EXCEL_LIMITS.rows, onProgress = () => {} } = {}) {
  const started = performance.now(), bytes = input instanceof Uint8Array ? input : input instanceof ArrayBuffer ? new Uint8Array(input) : null;
  onProgress('Checking file', 15); const zip = preflightWorkbook(bytes, filename); await verifyZipContents(bytes, zip);
  const X = await import('../vendor/xlsx.mjs'), parseStart = performance.now();
  onProgress('Reading cells', 35);
  const rowLimit = Math.min(EXCEL_LIMITS.rows + 1, Math.max(16, expectedRows + 33)); let book;
  try { book = X.read(bytes, { type: 'array', cellStyles: false, cellFonts: false, cellHTML: false, cellFormula: true, cellDates: false, cellText: true, bookVBA: false, sheetRows: rowLimit, UTC: true }); }
  catch { throw new Error('This Excel file is corrupted or unreadable. Download a fresh workbook.'); }
  traceETA('parse', { durationMs: performance.now() - parseStart, bytes: bytes.length, rowLimit });
  check(book.SheetNames.length === 3 && book.SheetNames.every(n => [MAIN, SUSPENDED, META].includes(n)), 'This is an older or unsupported Pace workbook. Download a new file with ETA Date, ETA Time and Comment.');
  const date1904 = !!book.Workbook?.WBProps?.date1904, diagnostics = []; let cells = 0, characters = 0;
  const sheets = [];
  for (const name of book.SheetNames) {
    const sheet = book.Sheets[name], range = X.utils.decode_range(sheet['!fullref'] || sheet['!ref'] || 'A1');
    check(range.e.r < rowLimit && range.e.c < EXCEL_LIMITS.columns, 'Unexpected extra rows or columns. Keep the downloaded rows.');
    cells += (range.e.r + 1) * (range.e.c + 1); check(cells <= EXCEL_LIMITS.cells, 'Workbook has too many cells, including empty cells.');
    for (const address of Object.keys(sheet)) if (!address.startsWith('!')) { const c = X.utils.decode_cell(address); check(c.r >= range.s.r && c.r <= range.e.r && c.c >= range.s.c && c.c <= range.e.c, 'Cells outside the declared worksheet range.'); }
    const headers = Array.from({ length: range.e.c + 1 }, (_, c) => str(sheet[X.utils.encode_cell({ r: 0, c })]?.v)), rows = [headers];
    for (let r = 1; r <= range.e.r; r++) {
      const row = headers.map((header, c) => {
        const address = X.utils.encode_cell({ r, c }), cell = sheet[address];
        const value = cell?.f != null ? { formula: cell.f } : cell?.t === 'e' ? { error: cell.v } : cell?.v ?? '';
        if (['ETA Date', 'ETA Time'].includes(header) && value !== '') {
          const raw = { sheet: name, cell: address, field: header, v: cell.v instanceof Date ? cell.v.toISOString() : cell.v, t: cell.t, w: cell.w ?? null };
          diagnostics.push(raw);
        }
        const size = str(value).length; characters += size; check(size <= EXCEL_LIMITS.cellCharacters && characters <= EXCEL_LIMITS.totalCharacters, 'Workbook text limit exceeded.');
        return value;
      });
      // Preserve raw numeric values until the shared converter validates them.
      rows.push(row);
    }
    sheets.push({ name, rows });
  }
  traceETA('raw-cells', { cells: diagnostics.slice(0, 20), total: diagnostics.length });
  onProgress('Matching orders', 65); traceETA('decode-complete', { durationMs: performance.now() - started });
  return { sheets, date1904, diagnostics };
}
export function validateWorkbook(model, parsed) {
  const started = performance.now(), errors = [], entries = [], changes = [], invalidIds = new Set();
  let fatal = false;
  const error = (sheet, row, order, message, field) => {
    if (sheet === META || sheet === SUSPENDED || /worksheet|columns|extra cells|size limit|too many|formulas|Workflow Suspended/i.test(message)) fatal = true;
    if (errors.length < 100) errors.push({ sheet, row, order, field: field || (/time/i.test(message) ? 'ETA Time' : /date/i.test(message) ? 'ETA Date' : /comment/i.test(message) ? 'ETA Comment' : 'Order identity'), message });
  };
  const counts = { processed: model.entries.filter(e => !e.suspended).length, editable: model.entries.filter(e => e.editable).length, changed: 0, unchanged: 0, workflowSuspended: model.entries.filter(e => e.suspended).length, readOnly: model.entries.filter(e => !e.editable && !e.suspended).length };
  const result = () => { const accepted = entries.filter(e => !invalidIds.has(e.id)), changed = changes.filter(e => !invalidIds.has(e.id)); counts.changed = changed.length; counts.unchanged = accepted.length - changed.length; traceETA('validation', { durationMs: performance.now() - started, rows: accepted.length, errors: errors.length }); return { valid: !errors.length || accepted.length > 0 && !fatal, partial: errors.length > 0, errors, entries: accepted, changes: changed, counts }; };
  if (!Array.isArray(parsed?.sheets)) { error('', 0, '', 'Required worksheets are missing.'); return result(); }
  let allocated = 0;
  for (const sheet of parsed.sheets) if (Array.isArray(sheet?.rows)) for (const row of sheet.rows) {
    allocated += Array.isArray(row) ? row.length : 0;
    if (allocated > EXCEL_LIMITS.cells) { error('', 0, '', 'Workbook has too many cells, including empty cells.'); return result(); }
  }
  if (parsed.sheets.length !== model.sheets.length) { error('', 0, '', 'Required worksheets are missing or duplicated. Use the current Pace download.'); return result(); }
  const expectedSheets = new Map(model.sheets.map(s => [s.name, s])), byId = new Map(model.entries.map(e => [e.id, e])), seenSheets = new Set(); let cells = 0, chars = 0;
  traceETA('matching', { durationMs: performance.now() - started, indexedTasks: byId.size });
  for (const sheet of parsed.sheets) {
    const expected = expectedSheets.get(sheet.name);
    if (!expected || seenSheets.has(sheet.name) || !Array.isArray(sheet.rows)) { error(sheet.name, 0, '', 'Unknown or duplicate worksheet.'); continue; } seenSheets.add(sheet.name);
    const headers = sheet.rows[0] || [], positions = new Map(headers.map((name, i) => [name, i]));
    if (headers.length !== expected.headers.length || positions.size !== headers.length || expected.headers.some(h => !positions.has(h))) { error(sheet.name, 1, '', 'Required columns are missing, duplicated or renamed.'); continue; }
    if (sheet.rows.length > EXCEL_LIMITS.rows + 1) { error(sheet.name, 0, '', 'Too many rows.'); continue; }
    const keyColumn = expected.headers.indexOf(KEY), originals = new Map(expected.rows.map(row => [row[keyColumn], row])), seen = new Set();
    for (let i = 1; i < sheet.rows.length; i++) {
      const input = sheet.rows[i];
      if (!Array.isArray(input) || input.length > headers.length) { error(sheet.name, i + 1, '', 'Invalid row or extra cells.'); continue; }
      if (input.every(v => v == null || v === '')) continue;
      cells += input.length; chars += input.reduce((sum, v) => sum + str(v).length, 0);
      if (cells > EXCEL_LIMITS.cells || chars > EXCEL_LIMITS.totalCharacters || input.some(v => str(v).length > EXCEL_LIMITS.cellCharacters)) { error(sheet.name, i + 1, '', 'Workbook exceeds its size limits.'); return result(); }
      if (input.some(v => v && typeof v === 'object' && !(v instanceof Date))) { error(sheet.name, i + 1, '', 'Formulas and Excel errors are not allowed. Use values only.'); continue; }
      const row = expected.headers.map(h => input[positions.get(h)] ?? '');
      if (sheet.name === META) { if (JSON.stringify(row) !== JSON.stringify(expected.rows[i - 1])) error(sheet.name, i + 1, '', 'This workbook belongs to a different preview or account. Download again.'); continue; }
      const id = str(row[keyColumn]), entry = byId.get(id), original = originals.get(id), number = str(row[expected.headers.indexOf('Order No')]);
      if (!original || !entry || entry.number !== number || entry.sheet !== sheet.name || seen.has(id)) { invalidIds.add(id); error(sheet.name, i + 1, number, 'Unknown, changed or duplicate Order No / product. Keep one row per downloaded task.'); continue; } seen.add(id);
      const editable = new Set(EDITABLE_COLUMNS.map(h => expected.headers.indexOf(h)));
      if (str(row[expected.headers.indexOf('Product Type')]) !== entry.product) { error(sheet.name, i + 1, number, 'Product identity changed. Keep the original product.'); continue; }
      const changedReference = expected.headers.findIndex((header, index) => !editable.has(index) && str(row[index]) !== str(original[index]));
      if (changedReference !== -1) { const field = expected.headers[changedReference]; error(sheet.name, i + 1, number, `${field} is read-only reference information. Keep the downloaded value.`, field); continue; }
      let comment = row[expected.headers.indexOf('ETA Comment')], date = row[expected.headers.indexOf('ETA Date')], time = row[expected.headers.indexOf('ETA Time')];
      try {
        if (entry.suspended) { check(comment === '' && date === '' && time === '', 'Workflow Suspended is skipped. Leave ETA Date, ETA Time and Comment blank.'); continue; }
        if (entry.editable) { comment = comment === '' ? entry.comment : comment; date = date === '' ? entry.date : date; time = time === '' ? entry.time : time; }
        const eta = date !== '' || time !== '' ? resolveETA(date, time, { date1904: parsed.date1904 }) : null;
        if (!entry.editable) { check(str(comment) === entry.comment && (eta?.date || '') === entry.date && (eta?.time || '') === entry.time, 'This task is read-only. Prepare an eligible update first.'); continue; }
        check(eta, 'ETA Date and ETA Time are required.'); check(!validateExcelComment(comment), validateExcelComment(comment));
        const diff = { date: eta.date !== entry.date, time: eta.time !== entry.time, comment: comment !== entry.comment };
        const reviewed = { id, number, product: entry.product, date: eta.date, time: eta.time, target: eta.target, comment, changed: Object.values(diff).some(Boolean), diff };
        entries.push(reviewed); if (reviewed.changed) changes.push(reviewed);
        if (entries.length <= 20) traceETA('parsed-time', { sheet: sheet.name, row: i + 1, time: eta.time, input: eta.input, target: eta.target });
      } catch (e) { error(sheet.name, i + 1, number, e.message); }
    }
    if (sheet.name === META) { if (sheet.rows.length !== expected.rows.length + 1) error(sheet.name, 0, '', 'Preview metadata is incomplete.'); }
    else for (const [id] of originals) if (!seen.has(id)) error(sheet.name, 0, byId.get(id)?.number, 'A downloaded order/product row is missing.');
  }
  for (const name of expectedSheets.keys()) if (!seenSheets.has(name)) error(name, 0, '', 'A required worksheet is missing.');
  return result();
}
