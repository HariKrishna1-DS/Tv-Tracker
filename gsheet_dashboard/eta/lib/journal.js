import { assert, equal, orderKey, orderURL, parseTime, clean, stable, DEADLINE_POLICY, GROUND_BLANK_POLICY } from './rules.js';
import { validETAObservation } from './eta-result.js';
import { historyFields, historyRow, HISTORY_CSV_ENCODING } from './history-csv.js';
export { HISTORY_CSV_ENCODING, encodeHistoryCSV } from './history-csv.js';
import { DatabaseSync } from 'node:sqlite';
export function blocked(records, plan) {
  return records.find(r => {
    if (r.status === 'not_submitted') return false;
    if (r.key === plan.operation_key) return true;
    const sameProduct = r.order_key === plan.order.key || r.legacy_identity === `${plan.order.number}|${plan.workflow.product}|${plan.order.arrival}`;
    const sameOrder = sameProduct || r.order_url && r.order_url === plan.order.url;
    if (!sameOrder || r.account && r.account !== plan.account) return false;
    if (['submitting', 'uncertain'].includes(r.status) || r.status === 'saved' && (r.queuePending || r.verificationPending)) return true;
    // Completed saves belong to the clock actually used, not every product on
    // the order. Older wrong-clock saves can have the intended task's key, so
    // their recorded destination takes precedence over that key.
    const savedProduct = r.before?.related && plan.related ? clean(r.before.related) === clean(plan.related) : sameProduct;
    if (r.status === 'saved' && !savedProduct) return false;
    if (plan.action === 'correction') return r.status === 'saved' && (r.eta > plan.target || Date.parse(r.updated) > plan.scanned_at);
    if (plan.action === 'initial' || plan.mode === 'ground' && !plan.action) {
      return r.status === 'saved' && savedProduct;
    }
    if (['sla-v3-current-eta-top-clock', 'sla-v4-current-eta-matched-clock', 'sla-v5-scan-date', 'sla-v6-online-two-days', 'sla-v7-preview-state-timer', DEADLINE_POLICY, GROUND_BLANK_POLICY].includes(plan.policy)) {
      // A saved extension blocks stale snapshots, but its own due date can later
      // become the base of a new revision. Never erase history to enable that.
      return r.status === 'saved' && (r.eta > Date.parse(plan.base_eta) || Date.parse(r.updated) >= plan.scanned_at);
    }
    return r.mode === 'sla' && r.status === 'saved' && (sameProduct && r.sla === plan.workflow.sla || Date.parse(r.updated) >= plan.scanned_at);
  });
}
export class Journal {
  constructor(file) {
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS operations(key TEXT PRIMARY KEY, payload TEXT NOT NULL); CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, payload TEXT NOT NULL)");
    this.get = this.db.prepare('SELECT payload FROM operations WHERE key=?');
    this.put = this.db.prepare('INSERT OR REPLACE INTO operations VALUES (?,?)');
  }
  all() {
    return this.db.prepare('SELECT payload FROM operations ORDER BY key').all().map(row => JSON.parse(row.payload));
  }
  transaction(action) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  read(key) {
    const row = this.get.get(key);
    return row && JSON.parse(row.payload);
  }
  write(record) {
    this.put.run(record.key, JSON.stringify(record));
  }
  settings = {
    get: key => {
      const row = this.db.prepare('SELECT payload FROM settings WHERE key=?').get(key);
      return { [key]: row && JSON.parse(row.payload) };
    },
    set: values => this.transaction(() => {
      const save = this.db.prepare('INSERT OR REPLACE INTO settings VALUES (?,?)');
      for (const [key, value] of Object.entries(values)) save.run(key, JSON.stringify(value));
    })
  };
  async reserve(plan) {
    return this.transaction(() => {
      if (blocked(this.all(), plan)) return false;
      const previous = this.read(plan.operation_key);
      const attempts = previous ? [...(previous.attempts || []), { status: previous.status, detail: previous.detail, updated: previous.updated, before: previous.before }] : [];
      this.write({ key: plan.operation_key, order_key: plan.order.key, order_url: plan.order.url, number: plan.order.number, product: plan.workflow.product, arrival: plan.order.arrival, account: plan.account, mode: plan.mode, sla: plan.workflow.sla, eta: plan.target, status: 'submitting', detail: 'Submission reserved. No automatic retry.', updated: new Date().toISOString(), comment: plan.comment, reason: plan.reason, policy: plan.policy || 'ground', before: plan, attempts });
      return true;
    });
  }
  async record(key, status, detail, evidence = {}) {
    assert(['saved', 'uncertain', 'not_submitted'].includes(status), 'Invalid audit status.');
    assert(evidence && typeof evidence === 'object' && !Array.isArray(evidence) && Object.keys(evidence).every(key => ['queuePending', 'verificationPending', 'observed_comment', 'eta_state', 'eta_observation'].includes(key)), 'Invalid audit verification evidence.');
    assert(evidence.eta_state === undefined || ['queue_confirmed', 'manager_review_required', 'queue_date_missing', 'queue_unconfirmed', 'deadline_mismatch'].includes(evidence.eta_state), 'Invalid ETA verification state.');
    assert(evidence.eta_observation === undefined || validETAObservation(evidence.eta_observation), 'Invalid ETA comparison evidence.');
    for (const flag of ['queuePending', 'verificationPending']) assert(evidence[flag] === undefined || typeof evidence[flag] === 'boolean', 'Invalid audit verification flag.');
    assert(evidence.observed_comment === undefined || evidence.observed_comment === null || typeof evidence.observed_comment === 'string' && evidence.observed_comment.length <= 100000, 'Invalid observed audit comment.');
    await this.transaction(() => {
      const row = this.read(key); assert(row, 'The reserved audit entry is missing. Stop and inspect TitleVision.');
      assert(evidence.eta_observation === undefined || validETAObservation(evidence.eta_observation, row.eta), 'ETA comparison does not match the approved deadline.');
      assert(row.status !== 'saved' || status === 'saved', 'A verified save cannot be released for retry.');
      assert(status !== 'not_submitted' || ['submitting', 'not_submitted'].includes(row.status), 'An uncertain save cannot be released for retry.');
      const next = { ...row, status, detail, queuePending: false, verificationPending: status === 'uncertain', updated: new Date().toISOString() };
      // Keep the first failure available even after a successful recheck.
      if (!row.firstIssue && (status === 'uncertain' || evidence.queuePending || row.status === 'uncertain' || row.queuePending)) {
        next.firstIssue = row.status === 'uncertain' || row.queuePending ? row.detail : detail;
      }
      delete next.eta_state; delete next.eta_observation;
      this.write(Object.assign(next, evidence));
    });
  }
  async import(records) {
    assert(Array.isArray(records) && records.length <= 100000, 'The history file has too many records or is invalid.');
    const validated = records.map(validateRecord);
    return this.transaction(() => {
      const existing = new Map((this.all()).map(r => [r.key, r])); let added = 0;
      for (const row of validated) {
        const current = existing.get(row.key);
        assert(!current || equal(current, row), 'Histories contain conflicting records. Nothing was imported.');
        if (!current) { this.write(row); existing.set(row.key, row); added++; }
      }
      return added;
    });
  }
}
export function validateRecord(r) {
  assert(r && typeof r === 'object' && !Array.isArray(r), 'Invalid history record.');
  for (const field of ['key', 'order_key', 'order_url', 'number', 'product', 'arrival', 'account', 'mode', 'sla', 'status', 'detail', 'updated', 'comment', 'reason', 'policy']) assert(typeof r[field] === 'string' && r[field].length <= 100000, 'Invalid history field: ' + field);
  assert(r.key && r.order_key && r.number.startsWith('TPS-') && ['ground', 'sla'].includes(r.mode) && ['saved', 'uncertain', 'submitting', 'not_submitted'].includes(r.status) && Number.isFinite(r.eta) && Number.isFinite(Date.parse(r.updated)), 'Invalid history identity, status, or date.');
  if (r.order_url) orderURL(r.order_url);
  if (r.mode === 'sla') assert(r.account && r.sla, 'SLA history is missing account or deadline identity.');
  for (const flag of ['queuePending', 'verificationPending']) assert(r[flag] === undefined || typeof r[flag] === 'boolean', 'Invalid history verification flag.');
  assert(r.eta_state === undefined || ['queue_confirmed', 'manager_review_required', 'queue_date_missing', 'queue_unconfirmed', 'deadline_mismatch'].includes(r.eta_state), 'Invalid ETA verification state.');
  assert(r.eta_observation === undefined || validETAObservation(r.eta_observation, r.eta), 'Invalid ETA comparison evidence.');
  assert(r.observed_comment === undefined || r.observed_comment === null || typeof r.observed_comment === 'string' && r.observed_comment.length <= 100000, 'Invalid observed history comment.');
  assert(r.firstIssue === undefined || typeof r.firstIssue === 'string' && r.firstIssue.length <= 100000, 'Invalid history issue.');
  parseTime(r.arrival);
  return JSON.parse(JSON.stringify(r));
}
export function parseCSV(value) {
  const text = value.replace(/^\uFEFF/, ''), rows = []; let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') { if (quoted && text[i + 1] === '"') { field += '"'; i++; } else quoted = !quoted; }
    else if (!quoted && (c === ',' || c === '\n' || c === '\r')) {
      row.push(field); field = '';
      if (c !== ',') { if (c === '\r' && text[i + 1] === '\n') i++; if (row.some(Boolean)) rows.push(row); row = []; }
    } else field += c;
  }
  assert(!quoted, 'The CSV contains an unfinished quoted field.');
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows;
}
export async function readImport(text, filename) {
  if (/\.json$/i.test(filename)) {
    const data = JSON.parse(text); assert(data.format === 'titlevision-history' && data.version === 1 && Array.isArray(data.records), 'Choose a TitleVision history backup.'); return data.records;
  }
  assert(/\.csv$/i.test(filename), 'Import a history JSON backup or the desktop app’s exported CSV.');
  const [headers, ...rows] = parseCSV(text);
  assert(!headers?.includes('Source snapshot') || headers.includes('Arrival'),
    'This older Pace CSV omits the arrival and save identity. Import the original JSON history backup instead.');
  assert(headers && ['Order', 'Product', 'Arrival', 'ETA (Eastern)', 'Status', 'Detail', 'Updated (UTC)'].every(h => headers.includes(h)), 'Choose the desktop app’s Export history CSV.');
  assert(new Set(headers).size === headers.length, 'The history CSV contains ambiguous duplicate columns.');
  return Promise.all(rows.map(async cells => {
    assert(cells.length === headers.length, 'A history CSV row has the wrong number of columns.');
    const versioned = headers.includes('CSV Encoding'), encoding = versioned ? cells[headers.indexOf('CSV Encoding')] : '';
    assert(!versioned || encoding === HISTORY_CSV_ENCODING, 'Unsupported history CSV encoding. Use its original JSON backup or a supported export.');
    let ambiguous = false;
    const get = name => {
      const value = cells[headers.indexOf(name)] || '';
      if (versioned && value.startsWith("''")) return value.slice(1);
      if (/^'\s*[=+@-]/.test(value)) { if (!versioned) ambiguous = true; return value.slice(1); }
      assert(!versioned || !value.startsWith("'"), 'Invalid versioned history CSV escaping.');
      return value;
    };
    if (headers.includes('TV Tracker record')) {
      assert(versioned && headers.length === historyFields.length + 1 &&
        historyFields.every(field => headers.includes(field)), 'Incomplete TV Tracker history columns.');
      const record = validateRecord(JSON.parse(get('TV Tracker record')));
      const expected = historyRow(record);
      assert(historyFields.every((field,index) => get(field) === expected[index]),
        'History values do not match the exported record. Use an unedited export or JSON backup.');
      return record;
    }
    const raw = get('Previous ETA and source'), before = raw ? JSON.parse(raw) : {}, mode = get('Policy').startsWith('sla') ? 'sla' : 'ground';
    const identity = `${get('Order')}|${get('Product')}|${get('Arrival')}`;
    const key = mode === 'sla' && before.order_url ? await orderKey({ url: orderURL(before.order_url), product: get('Product'), arrival: get('Arrival') }) : 'legacy:' + identity;
    assert(mode !== 'sla' || before.order_url && before.sla, 'This older SLA export lacks order identity. Use scripts/export_desktop_history.py on the original database.');
    const row = { key: `desktop:${key}:${get('ETA (Eastern)')}`, order_key: key, order_url: before.order_url || '', legacy_identity: mode === 'ground' ? identity : '', number: get('Order'), product: get('Product'), arrival: get('Arrival'), account: get('Account'), mode, sla: before.sla || '', eta: Date.parse(get('ETA (Eastern)')), status: get('Status'), detail: get('Detail'), updated: get('Updated (UTC)'), comment: get('Saved comment'), reason: get('Reason'), policy: get('Policy') || 'ground', before };
    if (versioned) row.csv_encoding = encoding;
    if (ambiguous) { row.import_warning = 'Legacy CSV formula shielding was removed. A literal leading apostrophe cannot be distinguished; use the original JSON backup for exact text.'; row.detail += (row.detail ? ' ' : '') + row.import_warning; }
    return validateRecord(row);
  }));
}
