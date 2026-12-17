// Exact status allowlist. In particular, Task Suspended and Workflow
// Suspended have different operational meanings and must never share a gate.
export function classifyTaskStatus(value) {
  const status = String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (status === 'in progress') return { key: 'in_progress', label: 'In Progress', process: true, countOnly: false };
  if (status === 'available' || /^online\s*\/\s*available$/.test(status)) return { key: 'available', label: 'Online / Available', process: true, countOnly: false };
  if (status === 'task suspended') return { key: 'task_suspended', label: 'Task Suspended', process: true, countOnly: false };
  if (status === 'workflow suspended') return { key: 'workflow_suspended', label: 'Workflow Suspended', process: false, countOnly: true };
  return { key: 'ignored', label: String(value ?? '').trim() || 'Missing status', process: false, countOnly: false };
}

export function statusRestriction(value) {
  const status = classifyTaskStatus(value);
  if (status.process) return '';
  return status.countOnly ? 'Workflow Suspended — counted only. ETA comments are never edited.' : `${status.label} — this task status is outside the update scope.`;
}

export function canProcessTaskStatus(value, mode = 'sla', blankGround = false) {
  const classified = classifyTaskStatus(value);
  if (classified.countOnly) return false;
  if (mode !== 'ground') return classified.process;
  // Ground retains its existing initial-comment behavior and legacy statuses.
  // Workflow Suspended is the absolute prohibition in either workspace.
  const status = String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  return blankGround || classified.process || ['', 'active', 'suspended'].includes(status);
}

export function summarizeTaskStatuses(rows) {
  const red = rows.filter(row => row.red_timer);
  return {
    redTotal: red.length,
    inProgress: red.filter(row => row.task_status_group === 'in_progress').length,
    available: red.filter(row => row.task_status_group === 'available').length,
    taskSuspended: red.filter(row => row.task_status_group === 'task_suspended').length,
    workflowSuspended: rows.filter(row => row.status_count_only).length,
    redWorkflowSuspended: red.filter(row => row.task_status_group === 'workflow_suspended').length,
    ignored: red.filter(row => row.task_status_group === 'ignored').length,
    willUpdate: rows.filter(row => row.status === 'Proposed' && row.plan && !row.plan.reconcile_reminder && !row.pending_key).length,
  };
}
