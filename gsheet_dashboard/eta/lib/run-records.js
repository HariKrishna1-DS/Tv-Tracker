// A product/task is the unit of work; an order can contain several products.
export const FAILURE_REASONS = Object.freeze({ field: 'Field not found', timeout: 'Timed out', popup: 'Popup blocked', unconfirmed: 'Save not confirmed', mismatch: 'Saved values did not match', identity: 'Wrong order page', changed: 'Order changed', storage: 'History unavailable' });
export class FillError extends Error {
  constructor(record, step, reason, detail) { super(`${record.orderNo} · ${record.product}: ${detail || FAILURE_REASONS[reason]}`); this.orderNo = record.orderNo; this.product = record.product; this.attemptId = record.attemptId; this.step = step; this.reason = reason; this.detail = detail || FAILURE_REASONS[reason]; }
  static from(error, record) { const message = error?.message || 'The update could not finish.'; const reason = /account|order page|identity/i.test(message) ? 'identity' : /history|storage|audit/i.test(message) ? 'storage' : /timeout|timed out|did not load/i.test(message) ? 'timeout' : /popup|form did not open/i.test(message) ? 'popup' : /field|picker|unavailable/i.test(message) ? 'field' : /confirm/i.test(message) ? 'unconfirmed' : 'changed'; return new FillError(record, record.step, reason, message); }
}
export function createRun(plans, now = Date.now()) { return { id: crypto.randomUUID(), started: now, ended: null, paused: false, records: plans.map(plan => ({ id: plan.order.key, orderNo: plan.order.number, product: plan.workflow.product, client: plan.order.client, status: 'Pending', reason: '', step: 'Waiting', attempts: 0, attemptId: '', mayHaveSubmitted: false, pendingKey: '', queuePending: false, verificationPending: false, started: null, ended: null, timings: {}, plan: structuredClone(plan) })) }; }
// Keep historical status labels readable, but make the reported outcomes disjoint.
// A saved reminder with incomplete queue/audit confirmation is not a success.
export function runOutcome(record = {}) {
  if (record.queuePending || record.verificationPending || record.pendingKey) return 'uncertain';
  if (record.status === 'Updated') return 'updated';
  if (record.mayHaveSubmitted || record.status === 'Failed' && record.failure === 'unconfirmed' && record.mayHaveSubmitted !== false) return 'uncertain';
  if (record.status === 'Skipped') return 'skipped';
  if (record.status === 'Failed') return 'failed';
  return 'pending';
}
export function runCounts(run) {
  const records = run?.records || [], counts = { total: records.length, filled: 0, skipped: 0, failed: 0, pending: 0, uncertain: 0, confirmation: 0 };
  for (const record of records) { const outcome = runOutcome(record); counts[outcome === 'updated' ? 'filled' : outcome]++; }
  // Compatibility for older callers that display a confirmation count.
  counts.confirmation = counts.uncertain; return counts;
}
export function acceptAttempt(record, message) { return record.status === 'In progress' && record.orderNo === message.orderNo && record.id === message.productKey && record.attemptId === message.attemptId; }
