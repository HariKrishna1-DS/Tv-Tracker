import { currentPlan } from './rules.js';
import { classifyTaskStatus } from './status.js';
import { runOutcome } from './run-records.js';

export function needsVerification(update) {
  return !!(update?.queuePending || update?.verificationPending);
}

export function productOutcome(row, now = Date.now()) {
  const run = row.run_result && runOutcome(row.run_result);
  if (run === 'uncertain' || row.pending_key || needsVerification(row.saved_update)) return 'uncertain';
  if (run === 'failed') return 'failed';
  if (row.status === 'Saved') return 'Saved';
  if (row.status === 'Already updated' && row.reminder_review?.kept) return 'current';
  if (row.plan?.reconcile_reminder) return 'Needs review';
  if (row.trigger === 'initial' && ['Already updated', 'Excluded'].includes(row.status) &&
      !row.status_count_only && !classifyTaskStatus(row.order.task_status).countOnly) return 'Needs review';
  if (row.status === 'Already updated') return 'current';
  if (row.status === 'Proposed' && row.plan && currentPlan(row.plan, now) && !row.status_count_only) return 'Proposed';
  if (['Proposed', 'Needs review', 'Not scanned'].includes(row.status) &&
      !row.status_count_only && !classifyTaskStatus(row.order.task_status).countOnly) return 'Needs review';
  return 'skipped';
}

export const OUTCOME_LABELS = Object.freeze({
  Proposed: 'Ready', 'Needs review': 'Needs review', current: 'ETA on file',
  Saved: 'Verified in TitleVision', failed: 'Update failed', uncertain: 'Needs verification', skipped: 'Excluded',
});

// The preview and its Excel file must use the same scope. All source rows
// remain available separately through Queue coverage.
export function scanReportRows(rows) {
  return rows.filter(row => row.candidate || row.manual_correction || row.plan?.action === 'correction' ||
    row.trigger === 'initial' || row.red_timer || row.status_count_only || row.pending_key ||
    ['Saved', 'Skipped', 'Needs review', 'Not scanned'].includes(row.status));
}

export function retryableRunRecords(run, pending) {
  return (run?.records || []).filter(record => record.plan && !record.plan.reconcile_reminder && !record.pendingKey &&
    !record.queuePending && !record.verificationPending &&
    record.mayHaveSubmitted === false && runOutcome(record) === (pending ? 'pending' : 'failed'));
}
