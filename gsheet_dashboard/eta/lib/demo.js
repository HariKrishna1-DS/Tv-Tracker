import { inEastern, parts, dateText, orderKey, related, makePlan, queueEligibility } from './rules.js';
import { classifyTaskStatus } from './status.js';
const stamp = value => { const p = parts(value); return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')} ${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`; };
const fullDate = value => { const p = parts(value); return `${dateText(value)} ${String(p.hour % 12 || 12).padStart(2, '0')}:${String(p.minute).padStart(2, '0')} ${p.hour >= 12 ? 'PM' : 'AM'}`; };
export async function demoState(mode = 'sla') {
  const now = Date.now(), p = parts(now), previous = new Date(Date.UTC(p.year, p.month - 1, p.day - 1));
  const yesterday = inEastern(previous.getUTCFullYear(), previous.getUTCMonth() + 1, previous.getUTCDate(), 10);
  const rows = [], notes = ['Judgment copies remain pending.', 'Tax information remains pending.', 'The attorney opinion has been received.', 'Additional historical record review is required.', '', ''];
  for (let i = 0; i < 7; i++) {
    const initial = mode === 'ground' && i < 3, soon = mode === 'sla' && i === 1, healthy = i === 5 || mode === 'sla' && i === 3;
    const deadline = initial ? now + 86400000 : soon ? now + 3600000 : healthy ? now + 86400000 : yesterday;
    const order = { number: 'TPS-DEMO-' + (1042 + i), product: ['Full Title Search', 'Current Owner Search', 'Full Title Search', 'Two Owner Search', 'Document Retrieval', 'Full Title Search', 'Document Retrieval'][i], arrival: dateText(yesterday) + ' 09:00 AM', url: `https://tv.datatracetitle.com/OrderOverview.aspx?PublicOrderId=00000000-0000-0000-0000-00000000000${i}`, eta_comment: mode === 'ground' && i < 3 ? '' : 'Search is in progress.', mode: mode === 'sla' && i % 2 ? 'Online' : 'Ground', state: ['MD', 'NJ', 'GA', 'PA', 'FL', 'NY', 'NY'][i], county: ['Baltimore', 'Passaic', 'Fulton', 'Allegheny', 'Orange', 'Queens', 'Queens'][i], client: ['TELSIX', 'ACME', 'VYLLAMMP', 'ACME', 'ACME', 'ACME', 'ACME'][i], task_status: 'Available', sla_expiration: soon ? '1h 0m' : initial || healthy ? '1d 0m' : '-1d 0m', sla_red: !(soon || initial || healthy), eta_due: mode === 'sla' || i >= 3 ? fullDate(deadline) : '' };
    order.key = await orderKey(order);
    order.mode = mode === 'ground' ? 'Ground' : 'Online';
    order.task_status = i === 1 ? 'In Progress' : i === 4 ? 'Task Suspended' : 'Available';
    if (i === 0) order.client = 'ACME';
    const w = { product: order.product, external_id: 'DEMO-P-' + i, arrival: order.arrival, sla: fullDate(deadline) + ' [NB]', alarm_id: 'demo-clock-' + i, alarm_action: '', public_id: '', completed: '', delivered: '', cancelled: '', suspended: '' };
    const snapshot = { workflows: [w], reminders: mode === 'sla' || i >= 3 ? [{ due: fullDate(deadline), description: '(ETA) Search is in progress.', related: related(w) }] : [], notes: notes[i] ? [{ timestamp: stamp(yesterday + 3600000), text: notes[i] }] : [] };
    if (i === 6) snapshot.workflows.push({ ...w, external_id: 'DEMO-AMBIGUOUS-PRODUCT', alarm_id: 'demo-other-clock' });
    const scope = queueEligibility(mode, order, now); let plan = null, status = scope.candidate ? 'Needs review' : 'Excluded', detail = scope.detail;
    if (scope.candidate) {
      try { plan = await makePlan(mode, order, snapshot, 'Demo workspace', now); status = plan.auto_ready ? 'Proposed' : 'Needs review'; detail = plan.action === 'initial' ? 'Initial comment through the matching product clock.' : plan.reason_source; }
      catch (e) { status = e.outcome || 'Needs review'; detail = e.message; }
    }
    rows.push({ id: order.key, order, raw: i === 0 ? [order, structuredClone(order)] : [order], count: i === 0 ? 2 : 1, red: order.sla_red, red_timer: order.sla_red, task_status_group: classifyTaskStatus(order.task_status).key, status_count_only: false, candidate: scope.candidate, trigger: scope.kind, status, detail, plan });
  }
  const suspended = { ...rows[5].order, number: 'TPS-DEMO-1049', url: 'https://tv.datatracetitle.com/OrderOverview.aspx?PublicOrderId=00000000-0000-0000-0000-000000000007', task_status: 'Workflow Suspended', sla_expiration: '-1d 0m', sla_red: true, eta_due: fullDate(yesterday) };
  suspended.key = await orderKey(suspended);
  rows.push({ id: suspended.key, order: suspended, raw: [suspended], count: 1, red: true, red_timer: true, task_status_group: 'workflow_suspended', status_count_only: true, candidate: false, trigger: 'workflow_suspended', status: 'Excluded', detail: 'Workflow Suspended — counted only. ETA comments are never edited.', plan: null });
  const candidates = rows.filter(r => r.candidate), stats = { total: rows.length, candidates: candidates.length, initial: candidates.filter(r => r.trigger === 'initial').length, overdue: candidates.filter(r => r.trigger === 'overdue').length, soon: candidates.filter(r => r.trigger === 'soon').length, untouched: rows.length - candidates.length, rawTotal: 8, rawRed: rows.flatMap(r => r.raw).filter(o => o.sla_red).length, opened: candidates.length, reused: 0, seconds: 2.4 };
  stats.rawTotal = rows.reduce((count, row) => count + row.count, 0); stats.scopeTotal = stats.rawTotal; stats.otherModeTotal = 0;
  const redRows = rows.filter(row => row.red_timer);
  stats.statusBreakdown = { redTotal: redRows.length, inProgress: redRows.filter(row => row.task_status_group === 'in_progress').length, available: redRows.filter(row => row.task_status_group === 'available').length, taskSuspended: redRows.filter(row => row.task_status_group === 'task_suspended').length, workflowSuspended: 1, redWorkflowSuspended: 1, ignored: 0, willUpdate: rows.filter(row => row.status === 'Proposed' && row.plan).length };
  return { mode, demo: true, account: 'Demo workspace', rows, stats, progress: { done: candidates.length, total: candidates.length, label: 'Demo complete. No live changes.' }, phase: 'ready', previewComplete: true, busy: false, error: '', previewId: 'demo-' + now };
}
