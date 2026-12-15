import { clean, countdownMinutes, parseTime, queueEtaTime, clientReviewProduct, commentFor, slaTime } from './rules.js';
import { classifyTaskStatus } from './status.js';

// Only regenerate text we can reproduce exactly from the source plan.
// Workbook text, corrections and operator changes stay verbatim.
export function retimeDraft(plan, entry, target) {
  const text = entry?.comment ?? plan.comment;
  // Legacy imports have no source marker and also contain reviewed text.
  if (plan.action === 'correction' || (entry && !['draft', 'manual'].includes(entry.source)) || ['manual', 'excel'].includes(plan.comment_review?.type)) return text;
  if (commentFor({ ...plan, target: entry?.target ?? plan.target }) !== text) return text;
  return commentFor({ ...plan, target });
}

export function exceededSLA(plan, target) {
  if (!plan?.workflow?.sla || !Number.isFinite(target)) return null;
  try {
    const sla = slaTime(plan.workflow.sla);
    return target > sla ? sla : null;
  } catch { return null; }
}

export function staleDeadlineText(plan, target, text) {
  if (target === plan.target || plan.action === 'correction') return false;
  return text === plan.comment && text === commentFor(plan) && text !== commentFor({ ...plan, target });
}

// Display the selection trigger, never an inferred business delay. Prefer the
// inspected plan to the queue snapshot, and never let today's clock relabel a
// historical scan. This helper has no effect on eligibility or ETA calculation.
export function whyFlagged(row, { mode, scannedAt } = {}) {
  if (!row) return 'Not checked';
  const order = row.order || {}, plan = row.plan, saved = row.saved_update;
  if ([order.product, plan?.workflow?.product, plan?.notice_workflow?.product].some(clientReviewProduct)) return 'ClientReview — temporarily skipped';
  if (row.status_count_only || classifyTaskStatus(order.task_status).countOnly || row.raw?.some(o => classifyTaskStatus(o.task_status).countOnly)) return 'Workflow Suspended — not edited';
  if (plan?.action === 'correction' || row.manual_correction || saved?.action === 'correction') return 'Current ETA correction';
  if (row.pending_key || row.trigger === 'pending') return 'Earlier save awaiting verification';
  if (plan?.action === 'initial' || row.trigger === 'initial' || saved?.action === 'initial' || row.candidate && !clean(order.eta_comment)) return 'Blank ETA comment';
  const at = scannedAt ?? plan?.scan_started_at ?? plan?.scanned_at ?? row.scanned_at;
  const inspectedTiming = plan?.timing;
  if (inspectedTiming === 'overdue' || inspectedTiming === 'soon') return deadlineLabel(plan.old_reminder ? 'ETA' : 'SLA', inspectedTiming);
  if (saved?.base_eta && ['overdue', 'soon'].includes(row.trigger)) return deadlineLabel(saved.base_source === 'Previous ETA' ? 'ETA' : 'SLA', row.trigger);
  if (row.trigger === 'covered') return 'Current ETA outside update window';
  if (row.trigger === 'ignored_status') return 'Task status excluded';
  if (row.trigger === 'workflow_suspended') return 'Workflow Suspended — not edited';

  // Queue precedence matches the existing scan: a readable current ETA takes
  // priority over the original SLA. A date needs the scan's own reference time.
  let eta = countdownMinutes(order.eta_due);
  let readableETA = eta !== null;
  if (eta === null && Number.isFinite(at)) {
    const deadline = queueEtaTime(order.eta_due, at);
    if (deadline !== null) { eta = (deadline - at) / 60000; readableETA = true; }
  } else if (!readableETA && !Number.isFinite(at)) {
    // Legacy rows may lack a scan timestamp. Recognize valid queue date syntax
    // without aging the retained trigger; ambiguous leap-day dates stay unknown.
    try { parseTime(clean(order.eta_due).replace(/^(\d{1,2}\/\d{1,2})(?= )/, '$1/2001')); readableETA = true; } catch {}
  }
  if (readableETA && ['overdue', 'soon'].includes(row.trigger)) return deadlineLabel('ETA', row.trigger);
  const window = (mode || plan?.mode || (clean(order.mode).toLowerCase() === 'ground' ? 'ground' : 'sla')) === 'ground' ? 0 : 120;
  if (eta !== null) return eta <= window ? deadlineLabel('ETA', eta <= 0 ? 'overdue' : 'soon') : 'Current ETA outside update window';
  if (order.eta_red) return 'Red ETA timer — verify deadline';
  const sla = countdownMinutes(order.sla_expiration);
  if (sla !== null && ['overdue', 'soon'].includes(row.trigger)) return deadlineLabel('SLA', row.trigger);
  if (sla !== null && sla <= window) return deadlineLabel('SLA', sla <= 0 ? 'overdue' : 'soon');
  if (order.sla_red) return 'Red SLA timer — verify deadline';
  if (['overdue', 'soon'].includes(row.trigger)) return deadlineLabel('Deadline', row.trigger);
  if (row.trigger === 'excluded' || row.status === 'Excluded') return 'Outside update scope';
  return row.status === 'Not scanned' ? 'Awaiting check' : 'No update required';
}

const deadlineLabel = (source, timing) => source + (timing === 'soon' ? ' due within 2 hours' : ' overdue');
