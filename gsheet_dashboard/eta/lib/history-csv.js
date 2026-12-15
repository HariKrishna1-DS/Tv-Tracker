import {assert, csv, easternISO} from './rules.js';

export const HISTORY_CSV_ENCODING = 'pace-history-csv-v2';
export function encodeHistoryCSV(rows) {
  assert(Array.isArray(rows) && Array.isArray(rows[0]) && !rows[0].includes('CSV Encoding'), 'Invalid history CSV columns.');
  const [headers, ...records] = rows;
  assert(['Order', 'Product', 'Arrival', 'ETA (Eastern)', 'Status', 'Detail', 'Updated (UTC)'].every(name => headers.includes(name)), 'Use the supported history CSV columns.');
  const escaped = records.map(row => {
    assert(Array.isArray(row) && row.length === headers.length, 'A history CSV row has the wrong number of columns.');
    return [...row.map(value => { const text = String(value ?? ''); return /^'|^\s*[=+@-]/.test(text) ? "'" + text : text; }), HISTORY_CSV_ENCODING];
  });
  return csv([[...headers, 'CSV Encoding'], ...escaped]);
}

// The original operation identity, Eastern offset, attempts and pending evidence
// are essential to duplicate protection. The visible columns are for review.
export const historyFields = ['Order','Product','Arrival','Account','ETA (Eastern)','Status',
  'Detail','Updated (UTC)','Reason','Saved comment','Policy','TV Tracker record'];
export function historyRow(r) {
  return [r.number,r.product,r.arrival,r.account,easternISO(r.eta),r.status,
    r.detail,r.updated,r.reason,r.comment,r.policy,JSON.stringify(r)];
}
export function exportHistory(records) {
  return encodeHistoryCSV([historyFields,...records.map(historyRow)]);
}
