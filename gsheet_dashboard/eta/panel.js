import {exportHistory} from './lib/history-csv.js';
import { etaFields, resolveETA, traceETA } from './lib/eta.js';
import { readExcelFile } from './lib/excel-client.js';
import { queueEtaTime, REASONS, COMMENT as GROUND_COMMENT, COMMENT_NOTE_LIMIT, dateText, commentFor, commentSelection, reviewComment, reviewETA, savedUpdate, groundTarget, csv, currentPlan } from './lib/rules.js';
import { classifyTaskStatus } from './lib/status.js';
import { BUILD, UPDATE_REQUIRED, createRuntimeClient } from './lib/runtime-client.js';
import { createPreviewWorkbook, encodeWorkbook, setWorkbookValues, validateWorkbook, validateExcelComment } from './lib/excel.js';
import { whyFlagged, retimeDraft, exceededSLA, staleDeadlineText } from './lib/presentation.js';
import { runCounts, runOutcome as classifyRunOutcome } from './lib/run-records.js';
import { updateOrigin } from './lib/updates.js';
import { updateNotice } from './lib/update-presentation.js';
import { panelContext, restorePanelContext } from './lib/panel-context.js';
import { validETAObservation } from './lib/eta-result.js';
import { needsVerification, productOutcome, OUTCOME_LABELS, scanReportRows, retryableRunRecords } from './lib/workspace-results.js';
const $ = id => document.getElementById(id);
const runtime = {
  getManifest: () => ({version: BUILD}),
  reload: () => location.reload(),
  async sendMessage(message) {
    const response = await fetch('/api/desktop/eta', {
      method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(message)
    });
    if (response.status === 413) throw Error('This file exceeds the desktop import limit.');
    const body = await response.json();
    if (!response.ok) throw Error(body.error || 'Could not reach the desktop engine.');
    if (body.ok && ['open-order', 'open-site'].includes(message.type) && body.data?.url) {
      window.open(body.data.url, '_blank');
    }
    return body;
  }
};
let upgradeInfo = null;
let releaseInfo = null, releasePending = false, releaseMessage = '', releaseSiteDirty = false;
const client = createRuntimeClient(runtime, info => {
  const changed = !!upgradeInfo !== !info.ready;
  upgradeInfo = info.ready ? null : info;
  if (changed) previousRevision = -1;
  renderCompatibility();
});
let state = { revision: 0, rows: [], mode: 'sla', busy: false, demo: false }, selected = new Set(), history = [], view = location.hash.slice(1) || 'work', mode = 'sla', polling = false, toastTimer, previousPreview = '', previousRevision = -1, detailId = '', batchPreview = '', batchRevision = 0, batchApproved = [], settings = { theme: 'system', compact: false };
const commentDrafts = new Map();
const savedHistoryLookups = new Map();
let detailRequest = 0;
let discardResolve = null, discardSnapshot = null, resetApprovalRevision = null, resetApproved = false, updateComposer = null, workspacePending = false;
let excelPending = false, excelReview = null, demoExcelModel = null, excelImportBlocked = false, excelSessionSnapshot = '';
let draftOnly = false, reportPage = 0, reportExpanded = '', downloadingReport = false;
let confirmRetry = null;
let inlineDraft = null, manualPreparing = '', correctionRefreshed = false;
let renderedExpirySnapshot = '';
let savedPanelContext = null, panelContextLoaded = false, panelContextSignature = '', panelContextWrites = Promise.resolve();
function rememberPanelContext() {
  if (!panelContextLoaded || !runtime || upgradeInfo) return;
  const context = panelContext(state, { selected, filter: $('filter').value, search: $('search').value,
    view, review: $('batch-dialog').open && !draftOnly, batch: batchIds() }, BUILD);
  if (!context) return;
  const signature = JSON.stringify(context);
  if (signature === panelContextSignature) return;
  panelContextSignature = signature;
  panelContextWrites = panelContextWrites.catch(() => {}).then(() => sessionStorage.setItem('eta-context', JSON.stringify(context))).catch(() => {
    panelContextSignature = '';
  });
}
const retiredWorkerContexts = new Set();
const el = (tag, props = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [k, value] of Object.entries(props)) { if (k === 'class') node.className = value; else if (k === 'text') node.textContent = value; else if (k.startsWith('on')) node.addEventListener(k.slice(2), value); else if (k in node) node[k] = value; else node.setAttribute(k, value); }
  for (const child of children.flat()) if (child != null) node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  return node;
};
function toast(message) { $('toast').textContent = message; $('toast').hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => $('toast').hidden = true, 5000); }
function error(message) { $('error').textContent = message; $('error').hidden = !message; }
function preserveRenderedFocus(container) {
  const active = document.activeElement;
  if (!container.contains(active)) return () => {};
  const identity = { id: active.id, key: active.dataset.focusKey, filter: active.dataset.resultFilter, historyKey: active.dataset.historyKey, tag: active.tagName, text: active.textContent, type: active.type };
  return () => {
    const replacement = [...container.querySelectorAll('button,input,summary')].find(node =>
      identity.id ? node.id === identity.id : identity.key ? node.dataset.focusKey === identity.key : identity.filter ? node.dataset.resultFilter === identity.filter : identity.historyKey ? node.dataset.historyKey === identity.historyKey :
        node.tagName === identity.tag && (identity.tag === 'INPUT' ? node.type === identity.type : node.textContent === identity.text));
    if (replacement && !replacement.disabled) replacement.focus({ preventScroll: true });
  };
}
function renderCompatibility() {
  $('update-banner').hidden = !upgradeInfo;
  $('restart-extension').disabled = !upgradeInfo || upgradeInfo.busy;
  $('update-copy').textContent = upgradeInfo?.busy ? 'A run is still finishing. Restart will be available once it stops.' : 'Reload this view to use the current desktop version.';
  if (upgradeInfo) {
    $('release-banner').hidden = true;
    for (const id of ['preview-only', 'connect', 'review-batch', 'apply', 'settings-import', 'import-history', 'demo', 'settings-demo', 'exit-demo', 'first-preview', 'check-update', 'open-site', 'export-excel', 'upload-excel']) $(id).disabled = true;
    document.querySelectorAll('.comment-composer button, .comment-composer select, .comment-composer textarea, .refresh-order, .review-edit-button, .review-inline-editor button, .review-inline-editor textarea').forEach(control => { control.disabled = true; });
  }
}
function renderReleaseUpdates() {
  const reviewing = !!document.querySelector('dialog[open]'), busy = state.busy || workspacePending || excelPending;
  const notice = updateNotice(releaseInfo, { busy, reviewing, incompatible: !!upgradeInfo });
  $('release-banner').hidden = !notice.show;
  $('release-title').textContent = notice.title; $('release-copy').textContent = notice.copy;
  $('release-status').textContent = releasePending ? 'Checking Pace updates…' : releaseMessage || notice.status;
  $('release-checked').textContent = releaseInfo?.checkedAt ? 'Last successful check: ' + new Date(releaseInfo.checkedAt).toLocaleString() : '';
  if (releaseInfo?.origin && !releaseSiteDirty && document.activeElement !== $('update-site')) $('update-site').value = releaseInfo.origin;
  $('disable-updates').hidden = !releaseInfo?.configured;
  for (const id of ['connect-updates', 'disable-updates', 'check-update', 'update-site', 'download-update']) $(id).disabled = !runtime || releasePending || busy || !!upgradeInfo;
}
async function refreshReleaseUpdates(force = false) {
  if (!runtime || releasePending || upgradeInfo || !force && document.hidden) return;
  releaseMessage = ''; releasePending = true; renderReleaseUpdates();
  try { releaseInfo = await api('updates-check', { force }); }
  catch { releaseInfo = { ...releaseInfo, status: 'unavailable' }; }
  finally { releasePending = false; renderReleaseUpdates(); }
}
// Request optional host access directly from the click gesture. Network and
// feature errors are shown here, never in the order workspace error banner.
function connectReleaseUpdates() {
  if (!runtime || releasePending || state.busy || workspacePending || excelPending || upgradeInfo) return;
  let origin;
  try { origin = updateOrigin($('update-site').value); }
  catch (error) { releaseMessage = error.message; renderReleaseUpdates(); $('update-site').focus(); return; }

  releaseMessage = ''; releasePending = true; renderReleaseUpdates();
  void (async () => {
    try {
      releaseInfo = await api('updates-configure', { origin });
      releaseSiteDirty = false;
      releaseInfo = await api('updates-check', { force: true });
    } catch { releaseInfo = { ...releaseInfo, status: 'unavailable' }; }
    finally { releasePending = false; renderReleaseUpdates(); }
  })();
}
async function api(type, data = {}) {
  return client.request(type, data);
}
async function action(fn) { try { error(''); await fn(); } catch (e) { if (e.code !== UPDATE_REQUIRED) error(e.message); } }
async function workspaceAction(fn) {
  if (workspacePending || excelPending) return;
  workspacePending = true; render();
  await action(async () => {
    try { await fn(); }
    catch (e) { if (runtime) { try { previousRevision = -1; accept(await api('state')); } catch {} } throw e; }
    finally { workspacePending = false; render(); }
  });
}
const resetConsent = () => ({ discardReviewed: resetApprovalRevision === state.revision, discardRevision: state.revision,
  discardPreviewId:state.previewId, discardObserver:state.observerVersion });
// Only retain UI state for the sibling preview in this exact scan. Review
// payloads live in the worker. An approval checkbox is never restored.
let siblingView = null;
function currentView() {
  return { previewId:state.previewId, selected:[...selected], selectionTouched, pageIndex,
    filter:$('filter').value, search:$('search').value, drafts:new Map(commentDrafts), failedRunOnly };
}
function accept(next) {
  if (!next || !Number.isFinite(next.revision)) return;
  if (next.workerContext && retiredWorkerContexts.has(next.workerContext)) return;
  const sameWorker = !next.workerContext || !state.workerContext || next.workerContext === state.workerContext;
  const switching = !!(sameWorker && next.scanId && next.scanId === state.scanId && state.mode !== next.mode && next.previewId && state.previewId);
  if (sameWorker && (!switching && next.revision < state.revision || Number.isFinite(next.responseVersion) && Number.isFinite(state.responseVersion) && next.responseVersion < state.responseVersion)) return;
  if (next.unchanged) {
    // An unchanged poll contains no rows. Only acknowledge a response for the
    // exact state this view already holds; never replace it with the envelope.
    if (sameWorker && next.revision === state.revision && next.observerVersion === state.observerVersion) state.responseVersion = next.responseVersion;
    return;
  }
  if (!sameWorker) { retiredWorkerContexts.add(state.workerContext); previousRevision = -1; }
  if (next.workerContext) { state.workerContext = next.workerContext; state.responseVersion = next.responseVersion; state.observerVersion = next.observerVersion; }
  if (!switching && next.revision === previousRevision) {
    // Demo edits are local to the panel and never advance the worker revision.
    state.excelSession = next.excelSession;
    if (state.demo) { render(); return; }
    if (restoreExcelSession(next)) { render(); if ($('batch-dialog').open) renderBatchRows(); }
    return;
  }
  const returning = switching && siblingView?.previewId === next.previewId ? siblingView : null;
  if (switching) siblingView = currentView();
  else if (!sameWorker || next.previewId !== previousPreview) siblingView = null;
  if (state.runLog?.id !== next.runLog?.id) failedRunOnly = false;
  const finished = state.busy && !next.busy;
  const changedPreview = next.previewId !== previousPreview;
  const previouslyReady = new Set(state.rows.filter(selectableRow).map(row => row.id));
  state = next; mode = state.mode || mode;
  if (changedPreview) {
    selectionTouched = false;
    pageIndex = 0;
    $('search').value = '';
    $('filter').value = 'Proposed';
    $('report-search').value = '';
    $('report-filter').value = 'all';
    reportPage = 0; reportExpanded = '';
    if (inlineDraft) { inlineDraft = null; toast('The preview changed. Your unfinished inline edit was not submitted.'); }
    if (!switching && previousPreview && !resetApproved && [...commentDrafts.values()].some(d => d.dirty)) toast('The preview changed. Earlier comment drafts were not submitted.');
    commentDrafts.clear(); savedHistoryLookups.clear(); resetApproved = false; resetApprovalRevision = null; selected.clear(); previousPreview = state.previewId; if ($('batch-dialog').open) $('batch-dialog').close(); if ($('detail-dialog').open) $('detail-dialog').close();
    demoExcelModel = null; excelReview = null; excelImportBlocked = false; batchApproved = []; $('excel-feedback').hidden = true;
    $('approval').checked = false;
    $('batch-eta-date').value = ''; $('batch-eta-time').value = '17:00';
    if (returning) {
      for (const [key,draft] of returning.drafts) commentDrafts.set(key,draft);
      failedRunOnly = returning.failedRunOnly;
    }
  }
  const readyIds = new Set(state.rows.filter(selectableRow).map(row => row.id));
  for (const id of selected) if (!readyIds.has(id)) selected.delete(id);
  // Only sample and read-only previews preselect proposals. Live selections
  // must come from the operator, even if more rows arrive between polls.
  if (state.demo || state.writesEnabled === false) {
    for (const id of readyIds) if (changedPreview || state.phase === 'scanning' || !previouslyReady.has(id)) selected.add(id);
  }
  if (state.stats && !state.busy && (changedPreview || finished) && !rowsForFilter($('filter').value).length) {
    $('filter').value = readyIds.size ? 'Proposed' : rowsForFilter('Needs review').length ? 'Needs review' : 'all';
  }
  const restored = restorePanelContext(savedPanelContext, state, readyIds, BUILD);
  savedPanelContext = null;
  if (restored) {
    selected = new Set(restored.selected);
    if ([...$('filter').options].some(option => option.value === restored.filter)) $('filter').value = restored.filter;
    $('search').value = restored.search; view = restored.view;
  }
  restoreExcelSession(next);
  if (returning) {
    selectionTouched = returning.selectionTouched;
    selected = new Set(returning.selected.filter(id => readyIds.has(id)));
    pageIndex = returning.pageIndex;
    $('filter').value = returning.filter;
    $('search').value = returning.search;
  }
  previousRevision = state.revision; render();
  if (finished && view === 'history') void action(loadHistory);
  // Refresh the existing local status feed immediately on a cached switch.
  // This never starts another TitleVision scan.
  if (switching || finished) void parent.desktop?.refreshEtaProgress?.().catch(() => {});
  if (restored?.review && !state.excelSession) showBatch(restored.batch);
  rememberPanelContext();
  if ($('detail-dialog').open && !commentDrafts.get(draftKey(detailId))?.dirty && (finished || state.rows.find(r => r.id === detailId)?.status !== 'Proposed')) showDetail(detailId);
  if (finished && view === 'history') action(loadHistory);
}
const pendingVerification = needsVerification;
function savedLabel(update) { return update?.eta_state === 'deadline_mismatch' ? 'Review TitleVision date/time' : update?.verificationPending ? 'Saved · needs verification' : update?.eta_state === 'manager_review_required' ? 'Manager approval required' : update?.eta_state === 'queue_date_missing' ? 'Queue ETA date missing' : update?.queuePending ? 'Saved · queue pending' : 'Saved and verified'; }
function productLabel(row) { return `${row.order.number}, ${row.plan?.workflow?.product || row.order.product}${row.order.arrival ? ', arrival ' + row.order.arrival : ''}`; }
function badge(status, update) {
  const saved = ['Saved', 'saved'].includes(status);
  const label = saved ? pendingVerification(update) ? savedLabel(update)
    : update?.eta_state === 'queue_confirmed' ? 'Verified in TitleVision' : 'Saved in History'
    : ({'Already updated': 'ETA on file', Proposed: 'Ready', uncertain: 'Needs verification',
      submitting: 'Needs verification', not_submitted: 'No save sent'})[status] || status;
  return el('span', {class:'status '+(saved && pendingVerification(update) ? 'needs-review' : status.toLowerCase().replaceAll(' ', '-')), text:label});
}
function resultBadge(row) {
  const group = resultGroup(row);
  if (group === 'uncertain' && row.saved_update && pendingVerification(row.saved_update)) return badge('Saved', row.saved_update);
  return group === 'failed' || group === 'uncertain' ? el('span', { class: 'status needs-review', text: group === 'failed' ? 'Update failed' : 'Unconfirmed save' }) : badge(expiredPlan(row) ? 'Needs review' : row.status, row.saved_update);
}
function triggerLabel(trigger) { return ({ initial: 'Blank ETA comment', soon: 'Due within 2 hours', overdue: 'Overdue', pending: 'Save confirmation pending' })[trigger] || 'Outside scope'; }
function rowSummary(row) {
  if (row.status === 'Saved' || row.saved_update && pendingVerification(row.saved_update)) return savedLabel(row.saved_update);
  if (expiredPlan(row)) return 'Fresh preview needed';
  if (commentDrafts.get(draftKey(row.id))?.dirty) return 'Comment draft';
  if (row.plan) return `${dateText(row.plan.target)} · ${etaFields(row.plan.target).label} ET`;
  if (needsAttention(row)) return 'Review needed';
  if (row.status === 'Not scanned') return 'Not checked yet';
  return row.count > 1 ? `${row.count} source rows` : row.status;
}
function empty(title, description) { return el('div', { class: 'empty-state' }, el('strong', { text: title }), description); }
function emptyOrders() {
  if ($('filter').value === 'Saved' && !rowsForFilter('Saved').length) return empty('No verified updates in this preview', state.runLog ? 'Read Product outcomes & run report for the retained run, or open History. Unconfirmed saves have their own filter.' : 'Verified products appear here after approval and site confirmation. Unconfirmed saves have their own filter.');
  if ($('filter').value === 'Needs review' && !rowsForFilter('Needs review').length) return empty('No products need review', 'Choose Ready to see drafts or All scanned products to see the full queue.');
  if ($('search').value.trim() || $('filter').value !== 'actionable' || state.busy || !state.stats) return empty('No matching products', 'Clear the search or choose another filter.');
  const checked = candidates(), covered = checked.filter(row => row.status === 'Already updated'), updated = rowsForFilter('Saved').length;
  if (updated && !rowsForFilter('actionable').length) {
    return el('div', { class: 'empty-state' }, el('strong', { text: 'All prepared updates are complete' }), el('p', { text: `${updated} ${updated === 1 ? 'product was' : 'products were'} saved and verified. View Updated for the confirmed deadlines and comments.` }), el('button', { class: 'text-button', text: 'View updated products →', onclick: () => chooseResult('Saved') }));
  }
  const title = covered.length && covered.length === checked.length ? 'ETAs are already current' : 'No updates ready';
  const description = covered.length && covered.length === checked.length
    ? `${covered.length} checked ${covered.length === 1 ? 'product already has' : 'products already have'} an ETA outside the update window. No new comment was needed.`
    : checked.length ? 'Check the order results to see why no update was prepared.' : 'No orders need an ETA update in this workflow right now.';
  return el('div', { class: 'empty-state' }, el('strong', { text: title }), el('p', { text: description }), el('button', { class: 'text-button', text: checked.length ? 'View checked orders →' : 'View queue coverage →', onclick: () => { if (checked.length) { $('filter').value = 'all'; renderList(); } else switchView('coverage'); } }));
}
function needsAttention(row) {
  if (row.status === 'Saved') return pendingVerification(row.saved_update) || !!row.pending_key;
  if (!row.pending_key && (row.status_count_only || classifyTaskStatus(row.order.task_status).countOnly)) return false;
  return !!row.pending_key || expiredPlan(row) || row.status === 'Needs review' || !state.busy && row.status === 'Not scanned' || mode === 'ground' && row.trigger === 'initial' && ['Already updated', 'Excluded'].includes(row.status);
}
function candidates() { return state.rows.filter(r => r.candidate !== false || r.plan?.action === 'correction' || needsAttention(r) || mode === 'ground' && r.trigger === 'initial'); }
function expiredPlan(row) { return row?.status === 'Proposed' && !!row.plan && !currentPlan(row.plan); }
function expirySnapshot() { return state.rows.filter(expiredPlan).map(row => row.id).sort().join('|'); }
function readyRow(row) { return row?.status === 'Proposed' && !!row.plan && currentPlan(row.plan) && !row.pending_key && !row.status_count_only; }
function selectableRow(row) { return readyRow(row) && !row.plan.reconcile_reminder; }
const resultGroup = row => productOutcome(row);
function rowsForFilter(filter) {
  const statusKey = row => row.task_status_group || classifyTaskStatus(row.order.task_status).key;
  // Every counter uses this same predicate as its destination list.
  return state.rows.filter(row => filter === 'all' || filter === 'selected' && selected.has(row.id) ||
    filter === 'blank' && !String(row.order.eta_comment || '').trim() ||
    filter === 'overdue' && row.trigger === 'overdue' ||
    filter === 'soon' && row.trigger === 'soon' ||
    filter === 'in-progress' && statusKey(row) === 'in_progress' ||
    filter === 'available' && statusKey(row) === 'available' ||
    filter === 'task-suspended' && statusKey(row) === 'task_suspended' ||
    filter === 'workflow-suspended' && statusKey(row) === 'workflow_suspended' ||
    filter === 'actionable' && ['Proposed', 'Needs review', 'failed', 'uncertain'].includes(resultGroup(row)) ||
    filter === 'Needs review' && ['failed', 'uncertain'].includes(resultGroup(row)) ||
    resultGroup(row) === filter);
}
function filtered() {
  const search = $('search').value.trim().toLowerCase();
  return rowsForFilter($('filter').value).filter(row => !search || [row.order.number, row.order.product, row.order.client, row.order.county, row.order.state, row.order.task_status].join(' ').toLowerCase().includes(search));
}
function renderGroundCompleteness() {
  let summary = $('ground-completeness');
  if (!summary) { summary = el('details', { id: 'ground-completeness', class: 'ground-completeness' }); $('coverage-summary').after(summary); }
  const blanks = state.rows.filter(row => row.trigger === 'initial');
  summary.hidden = mode !== 'ground' || !state.stats || !blanks.length;
  if (summary.hidden) return;
  const saved = blanks.filter(row => resultGroup(row) === 'Saved').length, ready = blanks.filter(selectableRow).length;
  const waiting = state.busy ? blanks.filter(row => row.status === 'Not scanned').length : 0;
  const attention = blanks.filter(row => ['Needs review', 'failed', 'uncertain'].includes(resultGroup(row))).length, skipped = blanks.length - saved - ready - waiting - attention;
  const counts = [`${saved} saved`, `${ready} ready`, ...(waiting ? [`${waiting} awaiting check`] : []), `${attention} need attention`, ...(skipped ? [`${skipped} skipped`] : [])];
  summary.replaceChildren(...[el('summary', { class: 'completeness-title', text: `${blanks.length} blank ${blanks.length === 1 ? 'product' : 'products'} found` }), el('p', { class: 'micro', text: counts.join(' · ') }), attention ? el('button', { class: 'text-button', text: 'View unresolved products →', onclick: () => chooseResult('actionable') }) : null].filter(Boolean));
}
function chooseResult(filter) {
  $('search').value = ''; $('filter').value = filter; pageIndex = 0;
  if (view !== 'work') switchView('work');
  renderList(); rememberPanelContext();
}
function renderStatusBreakdown() {
  const counts = state.stats?.statusBreakdown;
  const restoreFocus = preserveRenderedFocus($('status-breakdown'));
  $('status-breakdown').hidden = !state.stats;
  if (!state.stats) { $('status-details').replaceChildren(); renderRun(); return; }
  const choose = (filter, label, cls = '', id = '') => {
    const value = rowsForFilter(filter).length;
    if (!value && ['ready', 'attention'].includes(cls)) cls = '';
    return el('button', { class: 'scan-result ' + cls, type: 'button', 'data-result-filter': filter, 'data-focus-key': filter + ':' + label, 'aria-label': `${value} ${label}. Show matching products.`, onclick: () => chooseResult(filter) }, el('strong', { id, text: String(value) }), el('span', { text: label }));
  };
  const suspended = rowsForFilter('workflow-suspended').length;
  const details = el('details', { class: 'status-details', open: $('status-breakdown').querySelector('.status-details')?.open || false }, el('summary', { text: 'Why flagged & task status' }),
    el('p', { class: 'micro breakdown-note' }, el('strong', { id: 'status-count-redTotal', text: String(counts?.redTotal ?? reportRows().filter(row => row.red_timer).length) }), ' red-timer products found. Breakdown counts can overlap; a blank comment can also be overdue.'),
    el('p', { class: 'breakdown-label', text: 'Why flagged' }), el('div', { class: 'status-chips' }, choose('blank', 'Blank ETA comment'), choose('overdue', 'Overdue'), choose('soon', 'Due within 2 hours')),
    el('p', { class: 'breakdown-label', text: 'Task status' }), el('div', { class: 'status-chips' },
      choose('in-progress', 'In Progress', '', 'status-count-inProgress'), choose('available', 'Online / Available', '', 'status-count-available'), choose('task-suspended', 'Task Suspended', '', 'status-count-taskSuspended'), choose('workflow-suspended', 'Workflow Suspended · never edited', 'workflow-suspended')));
  const readyRows = rowsForFilter('Proposed');
  const timing = key => readyRows.filter(row => row.trigger === key).length;
  const metrics = [
    ['Proposed', 'Ready', 'count-proposed'], ['Needs review', 'Needs review', 'count-review'],
    ['current', 'ETA on file', 'count-current'], ['Saved', 'Verified', 'count-verified'],
    ['skipped', 'Excluded', 'count-skipped'],
  ];
  const strip = el('div', {class:'metrics'}, metrics.map(([key,label,id]) => {
    const count = rowsForFilter(key).length;
    const timingText = [['initial','blank'],['overdue','overdue'],['soon','due soon']]
      .filter(([trigger]) => timing(trigger)).map(([trigger,name]) => timing(trigger) + ' ' + name).join(' · ');
    return el('button', {type:'button','data-result-filter':key,'data-focus-key':key,onclick:()=>chooseResult(key)},
      el('span',{text:label}),el('div',{},el('strong',{id,text:String(count)}),
      key === 'Proposed' && timingText ? el('small',{text:timingText}) : null));
  }));
  $('status-breakdown').replaceChildren(strip);
  const more = ['failed','uncertain'].filter(key => rowsForFilter(key).length);
  if (more.length) $('status-breakdown').append(el('div',{class:'outcomes'}, more.map(key =>
    choose(key, OUTCOME_LABELS[key]))));
  $('status-details').replaceChildren(details, el('p',{class:'micro',text:
    (state.stats.opened || 0) + ' product pages opened · ' + suspended + ' Workflow Suspended · duplicates counted once'}));
  restoreFocus();
  renderRun();
}
let failedRunOnly = false;
function runNeedsVerification(record) {
  return classifyRunOutcome(record) === 'uncertain';
}
function runNeedsCheck(record) { return runNeedsVerification(record); }
function runOutcome(record) {
  const saved = record.status === 'Updated' || record.saved_update && Number.isFinite(record.saved_update.eta) && typeof record.saved_update.comment === 'string';
  if (classifyRunOutcome(record) === 'uncertain') return saved && (record.verificationPending || record.queuePending) ? savedLabel({ ...record.saved_update, queuePending: record.queuePending, verificationPending: record.verificationPending }) : 'Save unconfirmed';
  return ({ updated: 'Updated · verified', failed: 'Update failed', skipped: 'Skipped', pending: record.status || 'Pending' })[classifyRunOutcome(record)];
}
function announceRun(message) {
  if ($('run-announcement').textContent !== message) $('run-announcement').textContent = message;
}
function renderRun() {
  const run = state.runLog, root = $('run-summary');
  if (state.busy && state.phase === 'checking') {
    root.hidden = true;
    announceRun('Checking the saved result. No update will be sent.');
    return;
  }
  const restoreFocus = preserveRenderedFocus(root);
  root.hidden = !run && !state.runSummary;
  if (!run) { const s = state.runSummary, message = s ? `${s.filled || 0} updated and verified · ${s.skipped || 0} skipped · ${s.failed || 0} failed · ${s.uncertain ?? s.confirmation ?? 0} unconfirmed · ${s.pending || 0} remaining · ${s.total} reviewed` : ''; announceRun(message); root.replaceChildren(s ? el('p', { text: message }) : document.createTextNode('')); return; }
  const rows = run.records, { filled: updated, skipped, failed, uncertain: verification, pending: remaining } = runCounts(run), attention = failed + verification, done = state.busy ? rows.filter(record => record.ended).length : rows.length - remaining;
  const currentRun = state.resultRunId === run.id && state.resultPreviewId === state.previewId;
  const current = rows.find(r => r.status === 'In progress'), elapsed = Math.max(0, ((run.ended || Date.now()) - run.started) / 1000), estimate = done && remaining ? Math.round(elapsed / done * remaining) : null;
  const duration = seconds => seconds < 60 ? `${Math.round(seconds)}s` : `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
  const status = state.busy ? run.paused ? 'Pausing / paused' : 'Running' : remaining ? 'Stopped · pending products' : attention ? 'Completed · needs attention' : 'Completed';
  announceRun(state.busy ? `${run.paused ? 'Update paused' : 'Updating approved products'}. ${done} of ${rows.length} products processed.` : `${remaining ? 'Run stopped' : 'Run complete'}. ${updated} updated and verified, ${skipped} skipped, ${failed} failed, ${verification} unconfirmed, ${remaining} remaining.`);
  const controls = el('div', { class: 'run-controls' }), primaryControls = el('div', { class: 'run-controls run-main-controls' });
  const button = (label, fn) => el('button', { class:'secondary compact', 'data-focus-key': ['Pause', 'Resume'].includes(label) ? 'pause-control' : label, text:label, onclick:() => action(fn) });
  if (state.busy) { primaryControls.append(button(run.paused ? 'Resume' : 'Pause', async () => accept(await api(run.paused ? 'resume' : 'pause')))); }
  else {
    if (currentRun && rowsForFilter('Saved').length) primaryControls.append(button('View updated products', async () => chooseResult('Saved')));
    if (currentRun && rowsForFilter('failed').length) primaryControls.append(button('View failed products', async () => chooseResult('failed')));
    if (currentRun && rowsForFilter('uncertain').length) primaryControls.append(button('View unconfirmed saves', async () => chooseResult('uncertain')));
    if (currentRun && state.writesEnabled && retryableRunRecords(run, false).length) controls.append(button('Review failed sends', () => showRetry(run, false)));
    if (currentRun && state.writesEnabled && retryableRunRecords(run, true).length) primaryControls.append(button('Review remaining products', () => showRetry(run, true)));
    if (attention) controls.append(button('Copy orders needing attention', async () => { await navigator.clipboard.writeText([...new Set(rows.filter(r=>['failed','uncertain'].includes(classifyRunOutcome(r))).map(r=>r.orderNo))].join('\n')); toast('Order numbers needing attention copied.'); }));
    controls.append(button('Download run report', async () => download(`Pace_Run_${new Date(run.started).toISOString().slice(0,10)}.csv`, csv([['Order No','Product Type','Status','Reason','Attempts','Step'], ...rows.map(r=>[r.orderNo,r.product,runOutcome(r),r.reason,r.attempts,r.step])]), 'text/csv')));
  }
  const list = el('div', {class:'run-orders',role:'list'});
  for (const r of rows.filter(r=>!failedRunOnly || ['failed','uncertain'].includes(classifyRunOutcome(r)))) list.append(el('div', {class:'run-order '+classifyRunOutcome(r),role:'listitem'}, el('div',{},el('span',{text:r.orderNo}),el('span',{class:'small-pill',text:runOutcome(r)})),el('p',{class:'micro',text:r.product+(r.client?' · '+r.client:'')}),r.reason?el('p',{class:'micro',text:r.reason}):null,
    r.saved_update?.eta_observation ? el('details', {}, el('summary', { text: 'Review date & time' }), siteETAComparison(r.saved_update.eta_observation, r.saved_update.eta)) : null,
    runNeedsCheck(r) && r.pendingKey ? recheckButton(r.pendingKey) : null));
  const priorDetails = root.querySelector('.run-details'), sameRun = root.dataset.runId === run.id;
  const open = sameRun && priorDetails ? priorDetails.open : false;
  root.classList.toggle('has-active-run', state.busy || !!attention);
  const details = el('details', { class:'run-details', open }, el('summary', { text:'Product outcomes & run report' }), !state.busy && !currentRun ? el('p', { class: 'micro', text: 'These retained run results belong to an earlier review. Read each product below or open History. The dropdown filters apply to the current preview.' }) : null, el('p',{class:'micro run-timing',text:`Elapsed ${duration(elapsed)}${estimate!==null?' · About '+duration(estimate)+' remaining':''}`}),el('label',{class:'run-filter'},el('input',{type:'checkbox',checked:failedRunOnly,onchange:e=>{failedRunOnly=e.target.checked;renderRun();}}),'Show needs attention only'),list,controls);
  root.dataset.runId = run.id;
  root.dataset.busy = String(!!state.busy);
  root.replaceChildren(...[el('div',{class:'run-heading'},el('h2',{text:state.busy?'Updating approved products':attention?'Run needs attention':remaining?'Run stopped':'Run complete'}),el('span',{class:'small-pill',text:status})),state.busy ? el('p',{class:'micro',text:`${done} of ${rows.length} products processed`}) : null,state.busy ? el('progress',{max:Math.max(1,rows.length),value:done,'aria-label':'Update progress'}) : null,current?el('p',{class:'run-current',text:`${current.orderNo} · ${current.product} — ${current.step}`}):null,el('div',{class:'run-counts'},...[[updated,'Updated'],[skipped,'Skipped'],[failed,'Update failed'],[verification,'Unconfirmed'],[remaining,'Remaining']].filter(([n]) => n > 0).map(([n,label])=>el('span',{class:'small-pill '+(label==='Update failed'?'failed':''),text:`${n} ${label}`}))),verification ? el('p', { class:'micro', text:'Unconfirmed saves are not counted as Updated. Check their saved results before retrying; Pace will not submit them again blindly.' }) : null, primaryControls.childElementCount ? primaryControls : null, details].filter(Boolean));
  restoreFocus();
}
function excelReady() { return checkComplete(); }
function checkComplete() { return !!state.stats && !!state.previewId && state.phase === 'ready' && !state.busy; }
function reportRows() { return scanReportRows(state.rows); }
function batchIds() { return batchApproved.map(row => row.id).sort(); }
function pendingExcel() { return !!excelReview || excelImportBlocked; }
function sameScope(left, right) { return Array.isArray(left) && Array.isArray(right) && JSON.stringify([...left].sort()) === JSON.stringify([...right].sort()); }
function currentKeptSession(next) {
  const session = next.excelSession;
  return session && session.review?.valid && !session.blocked && next.phase === 'ready' && !next.busy && session.previewId === next.previewId && session.revision === next.revision && Array.isArray(session.scopeIds) && session.scopeIds.length > 0 && session.scopeIds.every(id => next.rows.some(row => row.id === id && readyRow(row))) ? session : null;
}
function restoreExcelSession(next, force = false) {
  // Uploaded comments belong to the worker, so reopening a panel or changing views
  // must not silently replace them with the automatic drafts.
  if ((excelPending || state.demo) && !force) return false;
  const session = next.excelSession || null;
  const fingerprint = JSON.stringify(session && [session.previewId, session.revision, session.scopeIds, session.blocked, session.review?.reviewId]);
  if (!force && fingerprint === excelSessionSnapshot) return false;
  if (inlineDraft && !inlineDraft.saving) { inlineDraft.stale = true; return false; }
  excelSessionSnapshot = fingerprint;
  if (!session) { excelReview = null; excelImportBlocked = false; return true; }
  if (session.previewId !== next.previewId || session.revision !== next.revision || !Array.isArray(session.scopeIds) || !session.scopeIds.every(id => next.rows.some(row => row.id === id && readyRow(row)))) return false;
  if (session.previewId === batchPreview && session.revision === batchRevision && sameScope(session.scopeIds, batchIds()) && !!session.blocked === excelImportBlocked && (session.review?.reviewId || '') === (excelReview?.reviewId || '')) return false;
  excelReview = session.review || null; excelImportBlocked = !!session.blocked;
  batchPreview = session.previewId; batchRevision = session.revision; batchApproved = session.scopeIds.map(id => ({ id }));
  selected = new Set(session.scopeIds); $('approval').checked = false;
  if (excelImportBlocked) showExcelErrors(['The previous upload was not approved. Upload a corrected file, or explicitly choose Use original drafts.']);
  else $('excel-feedback').hidden = true;
  return true;
}
async function resumeKeptReview() {
  const next = state.demo ? state : await api('state');
  accept(next);
  const session = currentKeptSession(state);
  if (!session) throw new Error('That kept review is no longer current. Review the current orders and keep new edits, or download and upload the current Excel file.');
  restoreExcelSession(state, true); showBatch(session.scopeIds);
}
function batchCurrent() {
  return ['ready', 'stopped'].includes(state.phase) && batchPreview === state.previewId && batchRevision === state.revision && batchApproved.length > 0 && batchApproved.every(item => state.rows.some(row => row.id === item.id && readyRow(row)));
}
function batchCorrection() {
  return batchApproved.length === 1 && state.rows.find(row => row.id === batchApproved[0].id && row.plan?.reconcile_reminder);
}
function renderExcel() {
  const current = batchCurrent(), correction = batchCorrection();
  const available = !correction && !draftOnly && excelReady() && current && $('batch-dialog').open;
  $('excel-toolbar').hidden = !available;
  $('batch-time-controls').hidden = !available;
  $('batch-time-controls').querySelectorAll('input,button').forEach(c => { c.disabled = excelPending || !!inlineDraft || excelImportBlocked || !current; });
  for (const id of ['export-excel', 'upload-excel', 'excel-reset']) $(id).disabled = !available || excelPending || workspacePending || !!upgradeInfo || !!inlineDraft;
  $('workbook-scope').textContent = batchIds().length + ' selected products. Edit ETA Date, ETA Time and Comment, then upload the same workbook.';
  $('bulk-scope').textContent = 'Change the date or time for ' + batchIds().length + ' selected products.';
  $('export-excel').setAttribute('aria-busy', String(excelPending)); $('upload-excel').setAttribute('aria-busy', String(excelPending));
  // A local edit advances the worker revision before settleExcelAction
  // restores the corresponding review. Validate after the two agree.
  if (!excelPending && $('batch-dialog').open && !current) {
    const expired = batchApproved.some(item => state.rows.some(row => row.id === item.id && row.plan && !currentPlan(row.plan)));
    $('batch-error').textContent = expired ? 'These draft deadlines expired. Return to the workspace and run Preview orders again before reviewing or uploading comments.' : 'This preview changed. Return to the workspace and review the current orders. Download and upload a new file if you want to use Excel.';
    $('batch-error').hidden = false;
  }
  const reviewed = !excelReview || excelReview.previewId === batchPreview && excelReview.revision === batchRevision && sameScope(excelReview.scopeIds, batchIds());
  const needsCorrection = batchApproved.some(item => state.rows.some(row => row.id === item.id && row.plan?.action === 'correction' &&
    !row.plan.comment_review && !excelReview?.entries.some(entry => entry.id === row.id && entry.changed)));
  const liveUpdatesOff = !state.demo && state.writesEnabled === false;
  $('approval-note').textContent = state.demo ? 'Demo · No live changes' :
    liveUpdatesOff ? 'Live updates are off. Run a fresh preview after saving.' :
    !current ? 'Review the current preview before sending.' :
    correctionRefreshed ? 'Confirm the refreshed details before approving.' :
    excelImportBlocked || !reviewed ? 'Resolve the Excel review before sending.' :
    needsCorrection ? 'Change the current ETA or comment and save the draft before sending.' :
    state.busy || excelPending || workspacePending ? 'Wait for the current operation to finish.' :
    'Approval sends updates to TitleVision.';
  $('review-live-settings').hidden = !liveUpdatesOff || !parent.desktop;
  $('review-live-settings').disabled = state.busy || excelPending || workspacePending || !!inlineDraft;
  const blocked = draftOnly || state.demo || !state.writesEnabled || !current || !reviewed || excelImportBlocked || state.busy || excelPending || workspacePending || !!upgradeInfo || !!inlineDraft || needsCorrection || correctionRefreshed;
  $('correction-refresh-note').hidden = !correction || !correctionRefreshed || !!inlineDraft;
  $('confirm-refreshed-correction').hidden = $('correction-refresh-note').hidden;
  $('confirm-refreshed-correction').disabled = !current || state.busy || excelPending || workspacePending || !!upgradeInfo;
  $('approval').disabled = blocked;
  $('batch-dialog').classList.toggle('is-editing', !!inlineDraft);
  $('batch-dialog').classList.toggle('is-resolving-reminder', !!correction);
  $('apply').disabled = blocked || !$('approval').checked;
  $('excel-reset').hidden = draftOnly || !excelReview && !excelImportBlocked;
  $('batch-dialog').querySelectorAll('.close-dialog').forEach(button => { button.disabled = excelPending || !!inlineDraft; });
  $('batch-dialog').querySelectorAll('.review-edit-button').forEach(button => { button.disabled = !!inlineDraft || excelPending || state.busy || workspacePending || !!upgradeInfo || !current || excelImportBlocked; });
  if ($('discard-correction')) $('discard-correction').disabled = !!inlineDraft || excelPending || state.busy || workspacePending || !!upgradeInfo || !current;
  syncInlineEditor();
}
function showExcelErrors(errors, title = 'The spreadsheet needs attention') {
  $('excel-feedback').hidden = false;
  $('excel-feedback').replaceChildren(el('strong', { text: title }), el('ul', {}, errors.map(issue => el('li', { text: typeof issue === 'string' ? issue : [issue.sheet, issue.row ? `row ${issue.row}` : '', issue.order].filter(Boolean).join(' · ') + (issue.sheet || issue.row || issue.order ? ': ' : '') + issue.message }))));
}
function assertExcelPreview(previewId, revision, ids = batchIds()) {
  if (!excelReady() || !batchCurrent() || !$('batch-dialog').open || state.previewId !== previewId || state.revision !== revision || !sameScope(ids, batchIds())) throw new Error('This review changed. Download the orders in the current review and upload that file again.');
}
function requireKeptCommentDrafts() {
  if (inlineDraft) throw new Error('Keep or cancel the open comment edit before downloading or uploading Excel.');
  if ([...commentDrafts.values()].some(draft => draft.dirty)) throw new Error('Keep or reset your unfinished comment draft before using Excel. Then download the current review.');
}
function settleExcelAction() {
  excelPending = false;
  // Replies can advance the observed workspace while an editor is pending.
  // Restore that deferred session here: an unchanged poll has no rows/review
  // to replay, and controls must become current when this action finishes.
  if (restoreExcelSession(state) && $('batch-dialog').open) renderBatchRows();
}
async function excelAction(fn) {
  if (excelPending || inlineDraft || state.busy || workspacePending || upgradeInfo || !$('batch-dialog').open) return;
  excelPending = true; $('excel-feedback').hidden = true; render();
  try { await fn(); }
  catch (e) { showExcelErrors([e.message || 'The spreadsheet could not be read. Download a fresh Pace Excel file and try again.']); }
  finally { settleExcelAction(); $('excel-progress').hidden = true; render(); }
}
async function exportExcel() {
  requireKeptCommentDrafts(); const previewId = batchPreview, revision = batchRevision, ids = batchIds(); assertExcelPreview(previewId, revision, ids);
  const model = state.demo ? demoReviewModel(ids) : (await api('excel-export', { ids, previewId, revision })).model;
  if (!sameScope(model.scopeIds, ids)) throw new Error('This download does not match the orders in your review. Close the review and try again.');
  const bytes = await encodeWorkbook(model); assertExcelPreview(previewId, revision, ids);
  if (state.demo) demoExcelModel = model;
  download(model.filename, bytes, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
}
async function uploadExcel(file) {
  if (!file) return;
  // An attempted upload replaces the previous approval, even when parsing fails locally.
  excelReview = null; excelImportBlocked = true; $('approval').checked = false; renderBatchRows(); renderExcel();
  const previewId = batchPreview, revision = batchRevision, ids = batchIds(); assertExcelPreview(previewId, revision, ids);
  if (!state.demo) { accept(await api('excel-upload-start', { ids, previewId, revision })); assertExcelPreview(previewId, revision, ids); }
  requireKeptCommentDrafts();
  if (!/\.xlsx$/i.test(file.name)) throw new Error('Choose an .xlsx file downloaded from this review. CSV, XLS and other file types are not supported.');
  if (!file.size) throw new Error('This Excel file is empty. Upload the saved .xlsx file.');
  if (file.size > 10000000) throw new Error('Excel upload is limited to 10 MB. Use the original Pace download without added sheets or images.');
  const workbook = await readExcelFile(file, state.rows.length, uploadProgress); uploadProgress('Validating orders', 75); assertExcelPreview(previewId, revision, ids);
  if (state.demo && (!demoExcelModel || !sameScope(demoExcelModel.scopeIds, ids))) throw new Error('Download the orders in this review first, edit ETA Date, ETA Time and Comment, then upload that file.');
  const review = state.demo ? { ...validateWorkbook(demoExcelModel, workbook), previewId, revision, reviewId: 'demo-review', scopeIds: ids } : await api('excel-review', { ids, previewId, revision, workbook, filename: file.name });
  assertExcelPreview(previewId, revision, ids);
  if (!review.valid) return showExcelErrors(review.errors || ['The spreadsheet could not be validated. Download a fresh copy and try again.']);
  if (!sameScope(review.scopeIds, ids) || !review.entries.length || review.entries.some(entry => !ids.includes(entry.id))) throw new Error('The uploaded file does not contain exactly the orders in this review. Download this batch and edit that file.');
  excelReview = { ...review, filename: file.name }; excelImportBlocked = false; $('approval').checked = false; $('batch-error').hidden = true;
  if (!state.demo) accept({ ...state, workerContext: review.workerContext, responseVersion: review.responseVersion, observerVersion: review.observerVersion, excelSession: { previewId, revision, scopeIds: ids, review: excelReview, blocked: false } });
  const renderStart = performance.now(); renderBatchRows(); renderExcel(); uploadProgress('Ready for review', 100); traceETA('render', { durationMs: performance.now() - renderStart, rows: review.entries.length });
  if (review.partial) showExcelErrors(review.errors, `${review.entries.length} valid updates ready; the rows below will not be submitted`);
}
function deadlineLabel(plan) { const eta = etaFields(plan.target); return `${eta.displayDate} · ${eta.label} Eastern`; }
const productCount = count => count + (count === 1 ? ' product' : ' products');

function openProductDraft(row) {
  const kept = currentKeptSession(state);
  if (pendingExcel() && !kept?.scopeIds.includes(row.id)) {
    toast('Finish the open batch review before editing a separate product.');
    return;
  }
  if ($('detail-dialog').open) $('detail-dialog').close();
  if (kept?.scopeIds.includes(row.id)) showBatch(kept.scopeIds);
  else showBatch([row.id], {singleDraft:true});
  if ($('batch-dialog').open) beginInline(row.id);
}
function editButton(row, manual = false, fromGrid = false) {
  const label = manual ? 'Prepare correction' : 'Edit draft';
  return el('button', { type: 'button', class: 'text-button review-edit-button', 'data-manual': String(manual), 'data-focus-key': 'review-edit:' + row.id, text: label, 'aria-label': label + ' for ' + productLabel(row), onclick: () => {
    if (manual) return prepareManual(row);
    if (fromGrid) return openProductDraft(row);
    beginInline(row.id);
  } });
}
function beginInline(id) {
  if (inlineDraft || !batchCurrent() || excelPending || excelImportBlocked || workspacePending || upgradeInfo) return;
  const row = state.rows.find(row => row.id === id && readyRow(row));
  if (!row || classifyTaskStatus(row.order.task_status).countOnly) return;
  const value = excelReview?.entries.find(entry => entry.id === id), eta = etaFields(value?.target ?? row.plan.target), comment = value?.comment ?? row.plan.comment;
  const kept = row.correction_draft;
  inlineDraft = { id, number: row.order.number, text: kept?.comment ?? comment, original: comment, date: kept?.date ?? eta.date, time: kept?.time ?? eta.time, originalDate: eta.date, originalTime: eta.time, previewId: batchPreview, revision: batchRevision, reviewId: excelReview?.reviewId || null, ids: batchIds(), saving: false, stale: false, error: '' };
  inlineDraft.entry = value;
  inlineDraft.lastGenerated = comment;
  $('approval').checked = false; renderBatchRows(); renderExcel(); $('review-edit-comment')?.focus();
}
async function cancelInline() {
  if (!inlineDraft || inlineDraft.saving) return;
  const draft = inlineDraft, row = state.rows.find(row => row.id === draft.id);
  if (row?.plan?.action === 'correction' && !row.plan.comment_review && !row.correction_draft && !excelReview && !draft.stale && state.previewId === draft.previewId && state.revision === draft.revision) {
    draft.saving = true; excelPending = true; renderExcel();
    try {
      const next = await api('cancel-manual', { id: draft.id, previewId: draft.previewId, revision: draft.revision });
      inlineDraft = null; excelPending = false; accept(next); selected.delete(draft.id); $('batch-dialog').close();
      renderFooter(); return;
    } catch (error) { draft.saving = false; draft.error = error.message || 'The correction could not be cancelled. Nothing was submitted.'; }
    finally { excelPending = false; renderExcel(); }
    return;
  }
  const id = inlineDraft.id; inlineDraft = null;
  if (draftOnly) { $('batch-dialog').close(); return; }
  restoreExcelSession(state); renderBatchRows(); renderExcel();
  [...$('batch-list').querySelectorAll('.review-edit-button')].find(button => button.dataset.focusKey === 'review-edit:' + id)?.focus({ preventScroll: true });
}
function inlineEditor() {
  const textarea = el('textarea', { id: 'review-edit-comment', class: 'comment-note review-edit-text', rows: 3, maxLength: 1000, value: inlineDraft.text, 'aria-describedby': 'review-edit-help review-edit-count review-edit-error', oninput: event => { inlineDraft.text = event.target.value; inlineDraft.lastGenerated = null; inlineDraft.error = ''; syncInlineEditor(); } });
  const row = state.rows.find(row => row.id === inlineDraft.id), system = systemSLAChoice(row), correction = row?.plan?.reconcile_reminder;
  return el('div', { class: 'review-inline-editor' }, el('div', {class:'draft-fields'},
    el('h3',{text:correction ? 'Prepare a correction' : 'Edit ETA draft'}), el('p',{class:'muted',text:productLabel(row)}),
    el('div', { class: 'eta-fields' }, ...['date', 'time'].map(type => el('label', { class: 'field-label', text: type === 'date' ? 'ETA date' : 'ETA time (ET)' }, el('input', { id: 'review-edit-' + type, type, value: inlineDraft[type], step: type === 'time' ? 60 : undefined, oninput: event => { inlineDraft[type] = event.target.value; inlineDraft.error = ''; syncInlineEditor(); } })))), !correction && row?.plan?.mode === 'ground' ? el('button', { id: 'review-use-system-sla', type: 'button', class: 'secondary compact', text: 'Use SLA date at 5 PM ET', disabled: !system.fields, title: system.error || `Use ${system.fields.displayDate} at 5 PM Eastern.`, onclick: () => {
    const choice = systemSLAChoice(state.rows.find(row => row.id === inlineDraft?.id));
    if (!inlineDraft || $('review-use-system-sla').disabled || !choice.fields) return;
    inlineDraft.date = choice.fields.date; inlineDraft.time = choice.fields.time; inlineDraft.error = '';
    $('review-edit-date').value = inlineDraft.date; $('review-edit-time').value = inlineDraft.time;
    syncInlineEditor(); $('review-edit-date').focus();
  } }) : null, el('p', {id:'draft-sla-warning', class:'eta-warning', hidden:true}), el('label', { class: 'field-label', htmlFor: 'review-edit-comment', text: correction ? 'New comment' : 'ETA comment' }), textarea,
    el('div', { class: 'review-edit-meta' }, el('span', { id: 'review-edit-help', class: 'micro', 'aria-live': 'polite', text: 'Saves to this review only.' }), el('span', { id: 'review-edit-count', class: 'micro', 'aria-live': 'polite' })),
    el('p', { id: 'review-edit-error', class: 'composer-error', role: 'alert', hidden: true })),
    el('div', { class: 'review-edit-actions' }, el('button', { type: 'button', id: 'review-edit-cancel', class: 'secondary', text: 'Back to review', onclick: cancelInline }), el('button', { type: 'button', id: 'review-edit-keep', class: 'primary', text: 'Save draft', onclick: keepInline })));
}
function systemSLAChoice(row) {
  if (row?.plan?.mode !== 'ground') return {};
  try { return { fields: etaFields(groundTarget(row.plan.workflow.sla)) }; }
  catch (error) { return { error: error.message }; }
}
function syncInlineEditor() {
  if (!inlineDraft || !$('review-edit-comment')) return;
  const stale = inlineDraft.stale || state.previewId !== inlineDraft.previewId || state.revision !== inlineDraft.revision || !sameScope(batchIds(), inlineDraft.ids) || (excelReview?.reviewId || null) !== inlineDraft.reviewId || !batchCurrent();
  const row = state.rows.find(row => row.id === inlineDraft.id), correction = row?.plan?.reconcile_reminder;
  let validation = '', help = correction ? 'Sending a correction adds a new TitleVision reminder.' : 'Saving keeps the draft for review.', warning = '';
  try {
    const { target } = resolveETA(inlineDraft.date, inlineDraft.time);
    if (target <= Date.now()) validation = 'Choose a future ETA.';
    const plan = row?.plan;
    if (!stale && plan && !validation && !inlineDraft.saving) {
      if (inlineDraft.text === inlineDraft.lastGenerated) {
        const text = retimeDraft(plan, inlineDraft.entry, target);
        if (text !== inlineDraft.text) {
          inlineDraft.lastGenerated = inlineDraft.text = text;
          $('review-edit-comment').value = text;
        }
      }
      if (inlineDraft.date !== inlineDraft.originalDate || inlineDraft.time !== inlineDraft.originalTime) {
        help = inlineDraft.text === inlineDraft.lastGenerated && inlineDraft.text !== inlineDraft.original
          ? 'Updated the date and time in the draft comment.' : 'Check any dates and times in your comment.';
      }
      const sla = exceededSLA(plan, target);
      if (sla !== null) warning = 'Proposed ETA is after SLA/NB (' + displayETA(sla) + ' ET).'
        + (withinSLAPromise(inlineDraft.text) ? ' The comment says “within SLA”. Check the promise before sending.' : '');
    }
  } catch (e) { validation = e.message; }
  validation ||= validateExcelComment(inlineDraft.text);
  const changed = inlineDraft.text !== inlineDraft.original || inlineDraft.date !== inlineDraft.originalDate || inlineDraft.time !== inlineDraft.originalTime;
  $('review-edit-help').textContent = help;
  $('draft-sla-warning').textContent = warning;
  $('draft-sla-warning').hidden = !warning;
  const message = stale ? 'This review changed. Copy your text if needed, then cancel this edit and reopen the current review.' : inlineDraft.error || validation || '';
  $('review-edit-count').textContent = `${inlineDraft.text.length}/1,000`;
  $('review-edit-error').textContent = message; $('review-edit-error').hidden = !message;
  $('review-edit-comment').setAttribute('aria-invalid', String(!!validation)); $('review-edit-comment').readOnly = inlineDraft.saving || !!upgradeInfo;
  $('review-edit-keep').disabled = stale || !!validation || !changed || inlineDraft.saving || state.busy || !!upgradeInfo;
  $('review-edit-keep').textContent = inlineDraft.saving ? 'Saving…' : correction ? 'Review correction' : 'Save draft';
  $('review-edit-cancel').textContent = changed ? 'Discard edit' : draftOnly ? 'Back to ' + (view === 'report' ? 'report' : 'queue') : 'Back to review';
  $('review-edit-cancel').disabled = inlineDraft.saving;
  const keepReminder = $('keep-existing-eta');
  if (keepReminder) keepReminder.disabled = stale || changed || inlineDraft.saving || state.busy || workspacePending || !!upgradeInfo;
  const refreshReminder = $('refresh-current-reminder');
  if (refreshReminder) refreshReminder.disabled = stale || inlineDraft.saving || state.busy || workspacePending || !!upgradeInfo;
  const systemButton = $('review-use-system-sla');
  if (systemButton) systemButton.disabled = stale || !systemSLAChoice(state.rows.find(row => row.id === inlineDraft.id)).fields || inlineDraft.saving || state.busy || !!upgradeInfo;
  for (const type of ['date', 'time']) $('review-edit-' + type).disabled = stale || inlineDraft.saving || state.busy || !!upgradeInfo;
}
function demoReviewModel(ids, revision = state.revision) {
  const model = { ...createPreviewWorkbook({ ...state, revision, rows: state.rows.filter(row => ids.includes(row.id) || row.status_count_only) }), scopeIds: ids };
  setWorkbookValues(model, excelReview?.entries || []);
  return model;
}
async function keepInline() {
  syncInlineEditor(); if (!inlineDraft || $('review-edit-keep').disabled) return;
  const draft = inlineDraft; draft.saving = true; excelPending = true; renderExcel();
  try {
    let next;
    if (draftOnly) {
      const { id, date, time, text, previewId, revision } = draft;
      if (state.demo) {
        const rows = state.rows.map(row => row.id === id ? { ...row,
          plan: reviewETA(row.plan, {date,time,comment:text}, {reviewer:state.account, source:'manual'}) } : row);
        next = { ...state, rows, revision: revision + 1 };
      } else next = await api('draft-eta', {id, date, time, comment:text, previewId, revision});
      const correction = batchCorrection();
      inlineDraft = null; excelPending = false;
      if (!correction) $('batch-dialog').close();
      accept(next);
      if (correction) showBatch([id]);
      else toast('Draft saved. Select the product when you’re ready to review it.');
      return;
    }
    if (state.demo) {
      const revision = state.revision, model = demoReviewModel(draft.ids, revision);
      setWorkbookValues(model, [{ id: draft.id, date: draft.date, time: draft.time, comment: draft.text }]);
      const review = validateWorkbook(model, { sheets: model.sheets.map(sheet => ({ name: sheet.name, rows: [sheet.headers, ...sheet.rows] })) });
      if (!review.valid) throw new Error(review.errors.map(error => error.message).join(' '));
      review.entries = review.entries.map(entry => ({ ...entry, source: entry.id === draft.id ? 'manual' : excelReview?.entries.find(previous => previous.id === entry.id)?.source || 'excel' }));
      Object.assign(review, { previewId: draft.previewId, revision, reviewId: crypto.randomUUID(), scopeIds: draft.ids, filename: excelReview?.filename || 'Inline review' });
      demoExcelModel = model; next = { ...state, revision, excelSession: { previewId: draft.previewId, revision, scopeIds: draft.ids, review, blocked: false } };
    } else next = await api('review-comment', { id: draft.id, comment: draft.text, date: draft.date, time: draft.time, ids: draft.ids, previewId: draft.previewId, revision: draft.revision, reviewId: draft.reviewId });
    inlineDraft = null; excelPending = false;
    if (state.demo) { excelReview = next.excelSession.review; excelImportBlocked = false; batchRevision = next.revision; }
    accept(next); renderBatchRows(); renderExcel();
    [...$('batch-list').querySelectorAll('.review-edit-button')].find(button => button.dataset.focusKey === 'review-edit:' + draft.id)?.focus({ preventScroll: true });
  } catch (error) { draft.saving = false; draft.error = error.message || 'The edit could not be kept. Your text is still here.'; }
  finally { settleExcelAction(); renderExcel(); }
}
async function prepareManual(row) {
  if (manualPreparing || inlineDraft || excelPending || !checkComplete() || state.demo) return;
  if (pendingExcel()) return toast('Finish the open batch review before preparing a correction.');
  manualPreparing = row.id; excelPending = true; renderBatchRows(); renderExcel();
  try {
    const next = await api('prepare-manual', { id: row.id, previewId: state.previewId, revision: state.revision });
    excelPending = false; accept(next);
    const prepared = state.rows.find(candidate => candidate.id === row.id);
    if (prepared?.status !== 'Proposed' || prepared.plan?.action !== 'correction') throw new Error(prepared?.detail || 'The current ETA could not be prepared. Run a fresh preview.');
    if ($('detail-dialog').open) $('detail-dialog').close();
    showBatch([row.id], {singleDraft:true}); beginInline(row.id);
  } catch (error) { toast(error.message); }
  finally { manualPreparing = ''; settleExcelAction(); renderExcel(); }
}
async function keepExistingETA() {
  const draft = inlineDraft, button = $('keep-existing-eta');
  if (!draft || !button || button.disabled) return;
  draft.saving = true; excelPending = true; renderExcel();
  try {
    const next = await api('keep-existing-eta', { id: draft.id, previewId: draft.previewId, revision: draft.revision });
    inlineDraft = null;
    $('batch-dialog').close();
    accept(next);
    toast('Existing ETA kept. No update was sent.');
  } catch (error) {
    draft.saving = false;
    draft.error = error.message;
  } finally { settleExcelAction(); renderExcel(); }
}
async function refreshInlineReminder() {
  const draft = inlineDraft, button = $('refresh-current-reminder');
  if (!draft || !button || button.disabled) return;
  const changed = draft.text !== draft.original || draft.date !== draft.originalDate || draft.time !== draft.originalTime;
  draft.saving = true; excelPending = true; renderExcel();
  try {
    const next = await api('refresh-correction', { id: draft.id, previewId: draft.previewId, revision: draft.revision });
    if (next.refreshedCorrection) {
      const plan = next.rows.find(row => row.id === draft.id).plan, eta = etaFields(plan.target);
      Object.assign(draft, { original:plan.comment, originalDate:eta.date, originalTime:eta.time, revision:next.revision, lastGenerated:null });
      if (!changed) Object.assign(draft, { text:plan.comment, date:eta.date, time:eta.time });
      batchRevision = next.revision;
      $('approval').checked = false;
      accept(next);
      renderBatchRows();
      toast(changed ? 'Reminder refreshed. Your edits are still in the draft.' : 'Current reminder refreshed.');
    } else { accept(next); toast('Current reminder checked.'); }
    draft.error = '';
  } catch (error) { draft.error = error.message; }
  finally { draft.saving = false; settleExcelAction(); renderExcel(); }
}
function withinSLAPromise(comment) {
  return /\b(?:within|before|by)\s+(?:the\s+)?(?:client\s+)?SLA\b/i.test(comment);
}
function renderBatchRows() {
  const restoreFocus = preserveRenderedFocus($('batch-list'));
  const wanted = new Set(excelReview ? excelReview.entries.map(entry => entry.id) : batchIds());
  const rows = state.rows.filter(row => wanted.has(row.id) && row.plan);
  const reviewed = new Map(excelReview?.entries.map(entry => [entry.id, entry]) || []);
  const correction = batchCorrection();
  $('batch-title').textContent = correction ? draftOnly ? 'Resolve in Tracker' : 'Review correction' : draftOnly ? 'Product draft' : 'Review ' + rows.length + (rows.length === 1 ? ' update' : ' updates');
  $('batch-caption').textContent = (mode === 'sla' ? 'Online' : 'Ground') + ' · Eastern time';
  $('apply').textContent = 'Send ' + rows.length + (rows.length === 1 ? ' update' : ' updates') + ' to TitleVision';
  $('batch-explainer').textContent = excelImportBlocked ? 'Correct the workbook or use the original drafts.' : '';
  $('excel-review-counts').hidden = !excelReview;
  if (excelReview) {
    const edited = excelReview.entries.filter(entry => entry.changed).length;
    const skipped = Math.max(0, batchIds().length - excelReview.entries.length);
    $('excel-review-counts').textContent = rows.length + ' ready · ' + edited + ' edited · ' +
      (rows.length - edited) + ' unchanged' + (skipped ? ' · ' + skipped + ' won’t be sent' : '');
  }
  const body = el('tbody');
  for (const row of rows) {
    const entry = reviewed.get(row.id), target = entry?.target ?? row.plan.target, diff = entry?.diff || {};
    const comment = entry?.comment ?? row.plan.comment;
    const warning = exceededSLA(row.plan, target) !== null && withinSLAPromise(comment);
    body.append(el('tr',{'data-order':row.id},productCell(row,false),currentCell(row),
      proposalCell(row.plan, target, diff.date || diff.time),
      el('td',{class:diff.comment?'edited':'',text:comment},
        warning ? el('small',{class:'eta-warning',text:'After SLA/NB. The comment promises completion within SLA.'}) : null,
        staleDeadlineText(row.plan, target, comment) ? el('small',{class:'eta-warning',text:'Comment still shows the original ETA.'}) : null),
      el('td',{},editButton(row))));
  }
  const keepDraft = correction?.correction_draft;
  $('batch-list').replaceChildren(correction ? correctionComparison(correction, keepDraft) : el('table',{class:'review-grid'},el('thead',{},el('tr',{},
    ...['Order / Product','Current ETA (ET)','Proposed ETA (ET)','Comment to send',''].map(text=>el('th',{scope:'col',text})))),body));
  const edited = inlineDraft && rows.find(row => row.id === inlineDraft.id);
  $('draft-context').hidden = !edited;
  $('draft-context').replaceChildren(...(edited?.plan.reconcile_reminder ? [
    el('p',{class:'eta-warning',text:edited.order.eta_comment ? 'TitleVision has a current reminder.' : 'The queue comment is blank. TitleVision has a current reminder.'}),
    reminderCard('Current reminder', displayETA(edited.plan.reminder_review.eta), 'Previous comment', edited.plan.reminder_review.comment),
    el('button',{type:'button',id:'refresh-current-reminder',class:'text-button',text:'Refresh reminder',onclick:refreshInlineReminder}),
    !edited.plan.comment_review && !edited.correction_draft ? el('div',{class:'keep-reminder'},
      el('button',{type:'button',id:'keep-existing-eta',class:'secondary',text:'Keep existing ETA',onclick:keepExistingETA}),
      el('p',{class:'micro',text:'Resolves this review without sending an update.'})) : null,
  ].filter(Boolean) : edited ? [
    el('h3',{text:'Product before editing'}),
    el('strong',{text:edited.order.number}),
    el('p',{class:'muted',text:edited.order.product}),
    el('dl',{class:'draft-context-times'},...[
      ['Current ETA',displayETA(edited.order.eta_due)],
      ['Draft ETA',displayETA(edited.plan.target)],
      ['Product SLA/NB',edited.plan.workflow?.sla || '—'],
    ].map(([label,value])=>el('div',{},el('dt',{text:label}),el('dd',{text:value})))),
    el('h4',{text:'Comment before editing'}),
    el('p',{text:inlineDraft.original}),
  ] : []));
  $('draft-pane').hidden = !inlineDraft;
  $('draft-pane').replaceChildren(...(inlineDraft ? [inlineEditor()] : []));
  restoreFocus();
}
function reminderCard(title, eta, label, comment) {
  return el('section',{class:'reminder-card'},el('h3',{text:title}),
    el('p',{class:'micro',text:'ETA (ET)'}),el('strong',{text:eta}),
    el('h4',{text:label}),el('p',{class:'reminder-comment',text:comment || '—'}));
}
function correctionComparison(row, draft) {
  const { plan } = row, reminder = plan.reminder_review;
  return el('section',{class:'correction-comparison'},
    el('p',{class:'muted',text:productLabel(row)}),
    el('div',{class:'reminder-comparison'},
      reminderCard('Current in TitleVision',displayETA(reminder.eta),'Current comment',reminder.comment),
      reminderCard('Your proposed correction',draft ? draft.date+' · '+draft.time : displayETA(plan.target),'New comment',draft?.comment ?? plan.comment)),
    el('p',{class:'micro',text:'Sending adds a new TitleVision reminder.'}),
    draft ? el('p',{class:'eta-warning',text:'Review the retained draft. Its date, time, or comment needs attention.'}) : null,
    el('div',{class:'correction-actions'},editButton(row),
      el('button',{type:'button',class:'text-button',text:'Discard correction',id:'discard-correction',onclick:() => discardCorrection(row)})));
}
async function discardCorrection(row) {
  const previewId = batchPreview, revision = batchRevision;
  if ($('discard-correction')?.disabled || !await confirmDiscardDrafts(row.id, 'Discard this draft and return to the current reminder?')) return;
  if (excelPending || !batchCurrent() || batchRevision !== revision) return;
  excelPending = true; renderExcel();
  try {
    const next = await api('cancel-manual', { id:row.id, previewId, revision, ...resetConsent() });
    $('batch-dialog').close();
    accept(next);
  } catch (error) {
    $('batch-error').textContent = error.message;
    $('batch-error').hidden = false;
  } finally {
    resetApproved = false;
    settleExcelAction(); renderExcel();
  }
}
function uploadProgress(phase, percent) {
  $('excel-progress').hidden = false; $('excel-progress-label').textContent = phase;
  $('excel-progress-meter').value = percent;
}
async function applyBatchETA() {
  const date = $('batch-eta-date').value, time = $('batch-eta-time').value;
  if (!time) throw new Error('Choose a batch time.');
  const ids = batchIds(), prior = new Map(excelReview?.entries.map(e => [e.id, e]) || []);
  const changes = state.rows.filter(r => ids.includes(r.id)).map(row => {
    const current = prior.get(row.id), eta = etaFields(current?.target ?? row.plan.target);
    const next = resolveETA(date || eta.date, time);
    if (next.target <= Date.now()) throw new Error('Choose a future ETA.');
    return { id: row.id, date: next.date, time: next.time, comment: retimeDraft(row.plan, current, next.target) };
  });
  if (state.demo) {
    const revision = state.revision, model = setWorkbookValues(demoReviewModel(ids, revision), changes);
    const review = validateWorkbook(model, { sheets: model.sheets.map(s => ({ name: s.name, rows: [s.headers, ...s.rows] })) });
    if (!review.valid) throw new Error(review.errors.map(e => e.message).join(' '));
    Object.assign(review, { revision, previewId: state.previewId, reviewId: crypto.randomUUID(), scopeIds: ids, filename: 'Edited in Pace' });
    demoExcelModel = model; excelReview = review; batchRevision = revision;
    accept({ ...state, revision, excelSession: { revision, previewId: state.previewId, scopeIds: ids, review, blocked: false } });
  } else accept(await api('review-values', { ids, changes, previewId: batchPreview, revision: batchRevision, reviewId: excelReview?.reviewId || null }));
  $('approval').checked = false; renderBatchRows(); renderExcel();
}

function render() {
  renderReleaseUpdates();
  renderedExpirySnapshot = expirySnapshot();
  $('starting-panel').hidden = true;
  const controlsBusy = state.busy || workspacePending || excelPending;
  const scanning = state.busy && state.phase === 'scanning';
  const hasResults = !!state.stats || state.rows.length > 0;
  $('account-label').textContent = state.account || 'Not connected'; $('account-label').title = state.account || '';
  $('connection-dot').classList.toggle('connected', !!state.account && !state.demo);
  $('connect').textContent = state.account && !state.demo ? 'Reconnect' : 'Connect'; $('connect').disabled = controlsBusy;
  $('read-only').hidden = state.demo || state.writesEnabled !== false;
  $('live-mode').hidden = state.demo || state.writesEnabled !== true;
  $('demo-banner').hidden = !state.demo; $('exit-demo').disabled = controlsBusy;
  $('preview-only').hidden = state.busy || !state.stats;
  $('open-report').hidden = !checkComplete() && view !== 'report';
  $('preview-only').disabled = $('first-preview').disabled = controlsBusy || !!upgradeInfo;
  const updated = state.scannedAt && state.stats ? new Date(state.scannedAt).toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit'}) : '';
  $('freshness').textContent = updated ? 'Both queues scanned ' + updated + ' (local) · ' + productCount(state.rows.length) + ' in this queue' : '';
  $('freshness').title = state.account || '';
  $('ground-intro').hidden = mode !== 'ground'; $('ground-comment').textContent = GROUND_COMMENT;
  $('force').closest('label').hidden = mode !== 'sla' || state.busy;
  $('run-background-hint').hidden = !state.busy; $('stop').hidden = !state.busy; $('force').disabled = state.busy || mode !== 'sla';
  document.querySelectorAll('[data-mode]').forEach(b => { b.setAttribute('aria-pressed', b.dataset.mode === mode); b.disabled = controlsBusy; });
  $('welcome').hidden = hasResults || state.busy; $('results').hidden = (!hasResults && !state.runLog) || scanning;
  $('scan-results').hidden = !state.stats || state.busy && state.phase === 'applying';
  $('welcome-title').textContent = 'Scan Online and Ground orders';
  $('welcome-copy').textContent = 'See which products need an ETA, then choose the drafts to review.';
  const checking = state.busy && state.phase === 'checking';
  $('progress').hidden = !checking && (!state.progress || !state.busy || state.phase === 'applying' && !!state.runLog);
  if (checking) {
    $('progress-kicker').textContent = 'Checking saved result';
    $('progress-label').textContent = 'Reading TitleVision. No update will be sent.';
    $('progress-count').textContent = $('progress-scope').textContent = '';
    $('progress-bar').removeAttribute('value');
  } else if (state.progress) {
    const done = state.progress.done || 0, total = state.progress.total || 0;
    const queueLabel = state.scanMode === 'ground' ? 'Ground · 1 of 2' : state.scanMode === 'sla' ? 'Online · 2 of 2' : '';
    $('progress-kicker').textContent = scanning ? [queueLabel, total ? 'Checking qualifying products' : 'Reading queue timers'].filter(Boolean).join(' · ')
      : state.phase === 'refreshing-order' ? 'Refreshing one product' : 'Updating approved products';
    $('progress-label').textContent = state.progress.label;
    $('progress-count').textContent = total ? `${done} of ${total} products` : '';
    $('progress-scope').textContent = state.phase === 'scanning' ? total ? 'Healthy orders stay closed. No updates are submitted during preview.' : 'Finding candidates from queue cells. Order details open only when needed.' : '';
    $('progress-bar').max = total || 1;
    if (total) $('progress-bar').value = done; else $('progress-bar').removeAttribute('value');
  }
  const needsLogin = state.error?.startsWith('Sign in to TitleVision in the browser');
  $('error').classList.toggle('login-guidance', !!needsLogin);
  $('first-preview').textContent = needsLogin ? 'Resume preview' : 'Scan both queues';
  $('stop').textContent = state.phase === 'applying' ? 'Stop after current product' : 'Stop scan';
  error(upgradeInfo ? '' : needsLogin ? 'Sign in to TitleVision in the browser that opened. When the queue loads, return here and select Resume preview.' : state.error || '');
  for (const id of ['settings-import', 'import-history', 'demo', 'settings-demo']) $(id).disabled = controlsBusy;
  renderGroundCompleteness(); renderStatusBreakdown(); renderList(); renderCoverage(); renderReport(); renderFooter(); renderExcel();
  if (view === 'history') renderHistory();
  renderCompatibility();
  if ($('detail-dialog').open) updateComposer?.();
  document.querySelectorAll('.comment-composer button, .comment-composer select, .comment-composer textarea').forEach(control => { if (state.busy || upgradeInfo) control.disabled = true; });
  document.querySelectorAll('.refresh-order, .recheck-button').forEach(control => { control.disabled = state.busy || workspacePending || excelPending || !!upgradeInfo || pendingExcel(); });
}
let pageIndex = 0, pageProducts = [];
const dateFormat = new Intl.DateTimeFormat('en-US', {timeZone:'America/New_York',month:'short',day:'numeric',hour:'numeric',minute:'2-digit'});
function displayETA(value) {
  const parsed = typeof value === 'number' ? value : queueEtaTime(value);
  return Number.isFinite(parsed) ? dateFormat.format(parsed) : value || '—';
}
function proposalCell(plan, target, edited) {
  const sla = exceededSLA(plan, target);
  return el('td',{class:edited?'edited':'',title:target?easternDate(target,true):''},
    el('strong',{text:displayETA(target)}),
    sla === null ? null : el('small',{class:'eta-caution',text:'After SLA/NB · '+displayETA(sla)+' ET'}));
}
function productCell(row, clickable) {
  const title = productLabel(row);
  const number = clickable ? el('button',{class:'order-link',title,'data-focus-key':'order-details:'+row.id,
    text:row.order.number,'aria-label':'Review details for '+title,onclick:()=>showDetail(row.id)}) : el('strong',{text:row.order.number});
  return el('td',{class:'product',title},number,el('small',{text:row.order.product}));
}
function currentCell(row) {
  const fromReminder = !row.order.eta_due && row.status !== 'Saved' && Number.isFinite(row.reminder_review?.eta);
  const value = row.order.eta_due || (fromReminder ? row.reminder_review.eta : row.plan?.old_reminder?.due);
  return el('td',{class:'deadline '+row.trigger,title:triggerLabel(row.trigger)+' · '+(value ? displayETA(value) : 'No ETA')},
    el('span',{class:'sr-only', text:triggerLabel(row.trigger)+' '}),displayETA(value),
    fromReminder ? el('small',{class:'eta-source',text:row.correction_draft && !row.plan ? 'Last read from TitleVision' : 'From TitleVision reminder'}) : null);
}
function pendingResultKey(row) {
  return row.pending_key || (pendingVerification(row.saved_update) ? row.saved_update?.key : '');
}
function canResolveInTracker(row) {
  return row.plan?.reconcile_reminder || ['Needs review', 'Already updated'].includes(row.status) && row.reminder_review?.canResolve;
}
function resolveReminderButton(row) {
  const prepared = row.plan?.reconcile_reminder && readyRow(row);
  const label = prepared && row.plan.comment_review ? 'Review correction' : 'Resolve in Tracker';
  return el('button',{type:'button',class:'text-button row-action','data-focus-key':'resolve-reminder:'+row.id,
    'aria-label':label+' for '+productLabel(row),text:label,
    disabled:!checkComplete() || state.busy || workspacePending || excelPending || pendingExcel() || !!upgradeInfo,
    onclick:() => {
      if (!prepared) return prepareManual(row);
      if ($('detail-dialog').open) $('detail-dialog').close();
      showBatch([row.id], { singleDraft: !row.plan.comment_review });
      if (!row.plan.comment_review) beginInline(row.id);
    }});
}
function orderAction(row, ready) {
  const pending = pendingResultKey(row);
  if (!state.demo && pending) return recheckButton(pending);
  if (!state.demo && canResolveInTracker(row)) return resolveReminderButton(row);
  if (ready) return editButton(row,false,true);
  if (!state.demo && (expiredPlan(row) || row.status === 'Not scanned' || row.status === 'Needs review' && !row.reminder_review)) return refreshOrderButton(row, true);
  return el('button',{class:'resolve',text:'›',title:row.detail,'aria-label':'Details for '+productLabel(row),onclick:()=>showDetail(row.id)});
}
function renderList() {
  const readyIds = new Set(state.rows.filter(selectableRow).map(row => row.id));
  for (const id of selected) if (!readyIds.has(id)) selected.delete(id);
  if (view !== 'work' || $('results').hidden) return;
  const restoreFocus = preserveRenderedFocus($('order-list'));
  const rows = filtered(), size = Math.max(window.innerHeight < 480 ? 3 : 4, Math.min(15, Math.floor((window.innerHeight - 315) / (settings.compact ? 44 : 58))));
  pageIndex = Math.min(pageIndex, Math.max(0, Math.ceil(rows.length / size) - 1));
  const start = pageIndex * size;
  $('visible-count').textContent = rows.length ? (start+1)+'–'+Math.min(start+size,rows.length)+' of '+rows.length : '0 results';
  $('previous-page').disabled = pageIndex === 0;
  $('next-page').disabled = start + size >= rows.length;
  document.querySelectorAll('.metrics button').forEach(b=>b.setAttribute('aria-pressed',b.dataset.resultFilter === $('filter').value));
  pageProducts = rows.slice(start,start+size);
  const selectable = pageProducts.filter(selectableRow);
  $('select-all').checked = selectable.length > 0 && selectable.every(r => selected.has(r.id));
  $('select-all').indeterminate = selectable.some(r => selected.has(r.id)) && !$('select-all').checked;
  $('select-all').disabled = state.busy || !selectable.length;
  $('select-all').title = 'Select ready products on this page';
  $('select-matching').hidden = rows.filter(selectableRow).length <= selectable.length || state.busy;
  $('select-matching').textContent = 'Select all ' + rows.filter(selectableRow).length + ' matching';
  const edits = new Map(excelReview?.entries.map(entry => [entry.id,entry]) || []);
  const items = pageProducts.map(row => {
    const entry = edits.get(row.id), ready = readyRow(row), active = selected.has(row.id);
    const checkbox = el('input',{type:'checkbox','data-focus-key':'order-select:'+row.id,checked:active,disabled:!selectableRow(row) || state.busy,
      'aria-label':'Include '+productLabel(row),onchange:event=>{
        selectionTouched = true;
        if(event.target.checked) selected.add(row.id); else selected.delete(row.id);
        renderList(); renderFooter();
      }});
    const comment = entry?.comment ?? row.saved_update?.comment ?? row.plan?.comment ?? row.order.eta_comment;
    const target = entry?.target ?? row.saved_update?.eta ?? row.plan?.target;
    const review = orderAction(row, ready);
    if (ready && !row.plan?.reconcile_reminder) review.disabled = state.busy || workspacePending || excelPending || !!upgradeInfo;
    const explanation = expiredPlan(row) ? 'Preview expired' : row.detail || comment;
    return el('tr',{class:active?'selected':''},
      el('td',{},checkbox),productCell(row,true),el('td',{},row.order.task_status || '—',ready?null:resultBadge(row)),currentCell(row),
      proposalCell(ready ? row.plan : null, target, entry?.changed),
      el('td',{},el('span',{class:'cell-comment',text:(ready || row.status==='Saved' ? comment : explanation) || '—', title:comment || explanation || ''})),
      el('td',{},review));
  });
  $('order-list').replaceChildren(...(items.length ? items : [el('tr',{},el('td',{colSpan:7},emptyOrders()))]));
  restoreFocus();
}
function renderFooter() {
  rememberPanelContext();
  const complete = checkComplete();
  $('batch-footer').hidden = view !== 'work' || !state.stats || state.busy && state.phase === 'applying';
  const onPage = pageProducts.filter(row => selected.has(row.id)).length;
  const offPage = Math.max(0,selected.size-onPage);
  $('selection-count').textContent = selected.size ? selected.size+' selected'+(offPage?' · '+offPage+' off this page':'') : 'Select ready products to review';
  $('view-selected').hidden = !selected.size || $('filter').value === 'selected';
  $('clear-selection').hidden = !selected.size;
  $('review-batch').disabled = !selected.size || !complete || state.busy || workspacePending || excelPending || !!upgradeInfo;
  $('review-batch').textContent = selected.size ? 'Review '+selected.size+(selected.size===1?' update':' updates') : 'Review selected updates';
  $('open-excel').hidden = !selected.size || !complete;
  $('bulk-edit').hidden = !selected.size || !complete;
  $('open-excel').disabled = $('bulk-edit').disabled = !complete || $('review-batch').disabled;
}
function recheckButton(key) { return el('button', { class: 'secondary recheck-button', 'data-history-key': key, text: 'Check saved result', disabled: state.busy || pendingExcel(), title: pendingExcel() ? 'Finish the draft review or choose Use original drafts first.' : 'Read TitleVision to verify the save', onclick: () => action(async () => { if ($('detail-dialog').open) $('detail-dialog').close(); accept(await api('recheck', { key })); if (view === 'history') await loadHistory(); }) }); }
function detailBlock(title, content, cls = '') { return el('section', { class: 'detail-block' }, el('h3', { text: title }), el('div', { class: 'quote ' + cls, text: content })); }
function easternDate(value, includeTime = false) {
  const time = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(time)) return 'Date unavailable';
  const date = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }).format(time);
  return includeTime ? `${date} at ${new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' }).format(time)} Eastern` : date;
}
function etaTime(value) {
  const time = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(time) ? new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hour12: true }).format(time) : 'Time unavailable';
}
function siteETAComparison(observation, expected) {
  if (!validETAObservation(observation, expected)) return null;
  const times = values => values === null ? 'Not available — not confirmed' : !values.length ? 'No matching value found' : values.map(value => value === null ? 'Blank' : easternDate(value, true)).join(' · ');
  return el('section', { class: 'detail-block eta-comparison', role: 'note' },
    el('h3', { text: 'Review saved date & time' }),
    el('p', { class: 'micro', text: 'TitleVision returned a different deadline. This comparison does not establish why it changed. Ask your manager to check the existing ETA; do not submit another update.' }),
    detailBlock('Approved ETA', easternDate(observation.expected, true)),
    detailBlock('TitleVision reminder', times(observation.reminders)),
    detailBlock('Queue ETA', times(observation.queue)),
    el('p', { class: 'micro', text: 'Checked: ' + easternDate(observation.checked_at, true) }));
}
function savedResult(update, fromHistory = false) {
  const title = pendingVerification(update) ? savedLabel(update) : fromHistory ? 'Last verified update' : 'Saved ETA';
  const nodes = [el('h3', { text: title }), el('p', { class: 'saved-deadline', text: easternDate(update.eta, true) })];
  if (update.verificationPending) nodes.push(el('p', { class: 'micro', text: 'An earlier save was recorded. Its current reminder or queue evidence needs another check. Do not resubmit.' }));
  else if (update.queuePending) nodes.push(el('p', { class: 'micro', text: 'The reminder was verified, but queue confirmation is still pending. Do not resubmit.' }));
  else {
    if (fromHistory) nodes.push(el('p', { class: 'micro', text: 'Recovered from History. This is the latest matching verified save, not a new submission.' }));
    if (update.action === 'revision') nodes.push(el('p', { class: 'saved-calculation', text: 'The confirmed date and time above were saved with the approved comment. Previous reminders were preserved.' }));
    if (update.action === 'correction') nodes.push(el('p', { class: 'saved-calculation', text: 'Manual correction. The reviewed ETA and comment were saved; previous reminders were preserved.' }));
  }
  if (update.eta_observation) nodes.push(siteETAComparison(update.eta_observation, update.eta));
  nodes.push(detailBlock(update.verificationPending ? 'Approved ETA comment' : 'Saved ETA comment', update.comment || 'No saved comment is available in this history record.', 'saved-comment'));
  if (update.observed_comment && update.observed_comment !== update.comment) nodes.push(detailBlock('Observed reminder comment', update.observed_comment));
  if (update.related) nodes.push(el('p', { class: 'micro', text: 'Notice destination: ' + update.related }));
  if (update.comment_review) nodes.push(commentAudit(update.comment_review));
  if (pendingVerification(update) && update.key && !state.demo) nodes.push(recheckButton(update.key));
  return el('section', { class: 'saved-result' }, ...nodes);
}
async function loadSavedResult(row, host, request, previewId, revision, account) {
  const lookupKey = JSON.stringify([account, previewId, revision, row.id]);
  if (!savedHistoryLookups.has(lookupKey)) savedHistoryLookups.set(lookupKey, api('history'));
  const current = () => $('detail-dialog').open && detailRequest === request && detailId === row.id && state.previewId === previewId && state.revision === revision && state.account === account && host.isConnected;
  try {
    const records = await savedHistoryLookups.get(lookupKey);
    if (!current()) return;
    const savedKey = row.saved_update?.key || row.saved_key || '';
    const record = account && row.order.key && records.filter(r => r.status === 'saved' && r.account === account && r.order_key === row.order.key && (!savedKey || r.key === savedKey)).sort((a, b) => Date.parse(b.updated) - Date.parse(a.updated))[0];
    if (!record || !Number.isFinite(record.eta)) { host.replaceChildren(el('p', { class: 'micro', text: 'The saved deadline and comment are unavailable in this older result. Check the order in TitleVision or its History record.' })); return; }
    const before = record.before;
    const consistent = before?.operation_key === record.key && before.account === record.account && before.order?.key === record.order_key && before.order?.url === record.order_url && before.order?.number === record.number && before.order?.arrival === record.arrival && before.workflow?.product === record.product && before.workflow?.sla === record.sla && before.target === record.eta && before.comment === record.comment && before.workflow && ['initial', 'revision'].includes(before.action);
    const update = { ...(consistent ? savedUpdate(before) : { eta: record.eta, comment: record.comment }), key: record.key, queuePending: !!record.queuePending, verificationPending: !!record.verificationPending, observed_comment: record.observed_comment, eta_state: record.eta_state, eta_observation: record.eta_observation };
    host.replaceWith(savedResult(update, true));
  } catch {
    if (current()) host.replaceChildren(el('p', { class: 'micro', text: 'The saved details could not be loaded. Check History or open the order in TitleVision.' }));
  }
}
const draftKey = id => `${state.previewId}:${id}`;
const choiceSame = (a, b) => a.type === b.type && (a.reason || '') === (b.reason || '') && (a.note || '') === (b.note || '');
function hasCommentDrafts(id) {
  return !!excelReview && excelReview.previewId === state.previewId && excelReview.entries.some(entry => entry.changed && (!id || entry.id === id)) || [...commentDrafts.entries()].some(([key, draft]) => key.startsWith(state.previewId + ':') && (!id || key === draftKey(id)) && draft.dirty) ||
    state.rows.some(row => (!id || row.id === id) && (row.correction_draft || row.status === 'Proposed' && row.plan?.comment_review));
}
async function confirmDiscardDrafts(id, message) {
  const hiddenEdits = !id && (state.otherEdits || [...(siblingView?.drafts.values() || [])].some(d => d.dirty));
  if (!hiddenEdits && !hasCommentDrafts(id)) { resetApproved = true; return true; }
  if (discardResolve) return false;
  discardSnapshot = { revision: state.revision, previewId: state.previewId, observer:state.observerVersion };
  $('discard-copy').textContent = message ?? (id ? 'This order has a reviewed comment or unfinished draft. Refreshing its details discards that comment and builds a new proposal.' : 'Starting again replaces both Online and Ground previews, including reviewed dates, comments and unfinished drafts.');
  $('discard-dialog').showModal();
  return new Promise(resolve => { discardResolve = resolve; });
}
function commentAudit(review, includeNote = false) {
  if (!review) return null;
  const label = review.type === 'manual' ? 'Reviewed in Tracker' : review.type === 'excel' ? 'Reviewed Excel comment' : review.type === 'custom' ? 'Custom situation note' : review.type === 'template' ? 'Reviewed template' : 'Neutral update';
  return el('section', { class: 'comment-audit' }, el('p', { class: 'micro', text: `${label} · reviewed by ${review.by || 'operator'}${review.at ? ' · ' + new Date(review.at).toLocaleString() : ''}` }), includeNote && review.note ? el('p', { class: 'micro', text: review.note }) : null, includeNote && review.original_comment ? el('details', { class: 'original-proposal' }, el('summary', { text: 'Original proposal' }), el('div', { class: 'quote', text: review.original_comment })) : null);
}
function refreshOrderButton(row, inGrid = false) {
  return el('button', { class: inGrid ? 'text-button row-action refresh-order' : 'secondary refresh-order',
    text: inGrid ? 'Refresh order' : 'Refresh this order',
    'aria-label': inGrid ? 'Refresh order '+productLabel(row) : undefined, 'data-focus-key':'refresh-order:'+row.id,
    disabled: !checkComplete() || state.busy || workspacePending || excelPending || !!upgradeInfo || pendingExcel(), title: pendingExcel() ? 'Finish the comment review or choose Use original drafts before refreshing an order.' : '', onclick: async () => {
    if (!await confirmDiscardDrafts(row.id)) return;
    const errorBox = $('detail-body').querySelector('.resolution-error');
    try {
      if (errorBox) errorBox.hidden = true;
      const next = await api('refresh-order', { id: row.id, previewId: state.previewId, revision: state.revision, ...resetConsent() });
      commentDrafts.delete(draftKey(row.id)); accept(next); resetApproved = false; if ($('detail-dialog').open) $('detail-dialog').close();
      toast(state.demo ? 'Demo check complete. This example needs its product match resolved.' : 'Refreshing this order. No update is submitted.');
    } catch (e) {
      if (!inGrid && errorBox) { errorBox.textContent = e.message; errorBox.hidden = false; }
      else toast(e.message);
    }
  } });
}
function commentComposer(row) {
  const plan = row.plan, id = row.id, key = draftKey(id), previewId = state.previewId, revision = state.revision;
  if (['excel', 'manual'].includes(plan.comment_review?.type)) {
    const review = el('button', { class: 'primary comment-review', text: 'Review this update', onclick: () => { $('detail-dialog').close(); showBatch([id]); } });
    const status = el('p', { class: 'micro' });
    updateComposer = () => { const stale = !currentPlan(plan) || state.previewId !== previewId || state.revision !== revision; review.disabled = stale || state.busy || excelPending || !!upgradeInfo || pendingExcel(); status.textContent = stale ? 'Refresh this order before approving it again.' : pendingExcel() ? 'Finish the pending comment review before changing this order.' : 'This exact reviewed comment is kept. It has not been submitted for this remaining order.'; };
    updateComposer();
    return el('section', { class: 'comment-composer' }, el('h3', { text: plan.comment_review.type === 'manual' ? 'Comment edited in Pace' : 'Reviewed Excel comment' }), el('p', { class: 'micro', text: deadlineLabel(plan) }), el('div', { class: 'quote comment-preview', text: plan.comment }), commentAudit(plan.comment_review), status, el('div', { class: 'composer-actions' }, review));
  }
  let draft = commentDrafts.get(key);
  if (!draft) { const choice = commentSelection(plan); draft = { choice: { ...choice }, base: { ...choice }, customNote: choice.note || '', dirty: false }; commentDrafts.set(key, draft); }
  let committing = false;
  const select = el('select', { class: 'comment-template', 'aria-label': 'ETA comment template' }, el('option', { value: 'neutral', text: 'Neutral ETA update' }), el('optgroup', { label: 'Delay templates' }, Object.keys(REASONS).map(reason => el('option', { value: 'template:' + reason, text: reason }))), el('option', { value: 'custom', text: 'Custom situation note' }));
  const note = el('textarea', { class: 'comment-note', rows: 4, maxLength: COMMENT_NOTE_LIMIT, value: draft.customNote, 'aria-label': 'Custom situation note', 'aria-describedby': 'comment-note-help comment-count', placeholder: 'Describe the verified situation. Pace adds the new ETA below.' });
  const count = el('span', { id: 'comment-count', class: 'micro comment-count' });
  const customField = el('div', { class: 'custom-comment-field' }, el('label', { class: 'field-label' }, 'Situation note', note), el('div', { class: 'comment-note-meta' }, el('span', { id: 'comment-note-help', class: 'micro', text: '10–1,000 characters. The deadline is added automatically.' }), count));
  const preview = el('div', { class: 'quote comment-preview', 'aria-live': 'polite' });
  const feedback = el('p', { class: 'composer-error', role: 'alert', hidden: true });
  const draftStatus = el('p', { class: 'micro draft-status', 'aria-live': 'polite' });
  const keep = el('button', { class: 'secondary comment-keep', text: 'Keep for later', onclick: () => commit(false) });
  const review = el('button', { class: 'primary comment-review', text: 'Review this update', onclick: () => commit(true) });
  const reset = el('button', { class: 'text-button comment-reset', text: 'Reset draft', onclick: () => { draft.choice = { ...draft.base }; draft.customNote = draft.choice.note || ''; note.value = draft.customNote; sync(); } });
  const controls = [select, note, keep, review, reset];
  function sync() {
    select.value = draft.choice.type === 'template' ? 'template:' + draft.choice.reason : draft.choice.type;
    customField.hidden = draft.choice.type !== 'custom'; count.textContent = `${note.value.length}/${COMMENT_NOTE_LIMIT}`;
    draft.dirty = !choiceSame(draft.choice, draft.base);
    draftStatus.textContent = draft.dirty ? 'Draft · not submitted' : plan.comment_review ? 'Reviewed comment · not submitted' : 'No live change until final approval';
    let message = '';
    try { preview.textContent = reviewComment(plan, draft.choice, { reviewer: state.account || 'Operator', now: Date.now() }).comment; }
    catch (e) { message = e.message; preview.textContent = 'Complete the situation note to preview the exact comment.'; }
    if (!currentPlan(plan)) message = 'This preview expired. Refresh this order before reviewing a comment.';
    if (state.previewId !== previewId || !state.rows.some(r => r.id === id && r.status === 'Proposed' && r.plan && !r.pending_key)) message = 'This order changed. Close this review and reopen its current details.';
    else if (state.revision !== revision) message = 'The workspace changed. Close and reopen this order to review its current details. Your draft is kept.';
    else if (pendingExcel()) message = 'Finish the comment review, or choose Use original drafts there before changing this comment.';
    feedback.textContent = message; feedback.hidden = !message;
    controls.forEach(control => { control.disabled = committing || state.busy || !!upgradeInfo || pendingExcel(); });
    keep.disabled ||= !!message; review.disabled ||= !!message; reset.disabled ||= !draft.dirty;
    note.setAttribute('aria-invalid', String(draft.choice.type === 'custom' && !!message));
  }
  select.addEventListener('change', () => {
    draft.choice = select.value === 'custom' ? { type: 'custom', note: draft.customNote } : select.value === 'neutral' ? { type: 'neutral' } : { type: 'template', reason: select.value.slice(9) };
    sync(); if (draft.choice.type === 'custom') note.focus();
  });
  note.addEventListener('input', () => { draft.customNote = note.value; draft.choice = { type: 'custom', note: note.value }; sync(); });
  async function commit(openReview) {
    if (committing || state.busy || upgradeInfo) return;
    try {
      reviewComment(plan, draft.choice, { reviewer: state.account || 'Operator', now: Date.now() }); committing = true; sync();
      const next = await api('comment', { id, previewId, revision, choice: { ...draft.choice } });
      accept(next); commentDrafts.delete(key); selected.add(id); renderList(); renderFooter();
      if (openReview) { $('detail-dialog').close(); showBatch([id]); }
      else { showDetail(id); toast('Comment kept for this preview. Nothing submitted.'); }
    } catch (e) { committing = false; sync(); feedback.textContent = e.message; feedback.hidden = false; }
  }
  updateComposer = sync; sync();
  return el('section', { class: 'comment-composer' }, el('h3', { text: 'ETA comment' }), el('p', { class: 'micro', text: `The deadline is ${deadlineLabel(plan)}.` }), el('label', { class: 'field-label' }, 'Comment template', select), customField, el('h3', { class: 'comment-preview-title', text: 'Exact comment to be saved' }), preview, feedback, el('div', { class: 'draft-state' }, draftStatus, reset), commentAudit(plan.comment_review), el('div', { class: 'composer-actions' }, keep, review));
}
function showDetail(id) {
  updateComposer = null; detailId = id; const request = ++detailRequest, row = state.rows.find(r => r.id === id); if (!row) return;
  $('detail-title').textContent = row.order.number;
  const plan = row.plan, pending = pendingResultKey(row), info = [['Product', row.order.product], ['Location / client', [row.order.state, row.order.county, row.order.client].filter(Boolean).join(' · ')], ['Source task', row.order.task_status || 'Ground'], ['Queue SLA', row.order.sla_expiration || 'See product SLA'], [row.status === 'Saved' ? 'Queue ETA before update' : 'Queue ETA', row.order.eta_due || 'Blank']];
  if (plan) info.push(['Reviewed deadline', easternDate(plan.target, true)], ['Notice destination', plan.notice_workflow.product], ['Product SLA / NB', plan.workflow.sla], ['Preview validity', currentPlan(plan) ? 'Up to 30 minutes; rechecked on save' : 'Expired — refresh preview']);
  const editable = plan?.action === 'revision' && readyRow(row);
  const context = [el('dl', { class: 'detail-grid' }, info.map(([a, b]) => el('div', {}, el('dt', { text: a }), el('dd', { text: b || '—' })))), detailBlock(row.status === 'Saved' ? 'ETA comment before update' : 'Current ETA comment', row.order.eta_comment || 'Blank')];
  const nodes = [badge(row.status, row.saved_update), el('p', { class: 'muted detail-explanation', text: row.detail })];
  if (!state.demo && canResolveInTracker(row) && !pending) {
    nodes.push(resolveReminderButton(row));
  } else if (readyRow(row)) {
    const sla = exceededSLA(plan, plan.target);
    nodes.push(el('section',{class:'order-draft-summary'},
      el('strong',{text:'Proposed ETA · '+deadlineLabel(plan)}),
      sla!==null?el('p',{class:'eta-warning',text:'After SLA/NB · '+displayETA(sla)+' ET'}):null,
      detailBlock('Client comment preview',plan.comment || 'Refresh to prepare this comment.', 'comment-preview'),
      editButton(row,false,true)));
  } else if (!state.demo && row.status==='Already updated' && !row.pending_key && !classifyTaskStatus(row.order.task_status).countOnly) {
    nodes.push(editButton(row,true));
  }
  if (pendingExcel()) nodes.push(el('section', { class: 'resolution-block' }, el('p', { class: 'micro', text: 'A comment review is pending. Finish it or choose Use original drafts before changing order details.' }), el('button', { class: 'secondary', text: 'Open comment review', onclick: () => { $('detail-dialog').close(); showBatch(batchIds()); } })));
  if (plan?.action === 'revision') {
    context.push(detailBlock('Evidence from order comments', plan.evidence_text || 'No supported delay cause is available. A neutral ETA update can be used.'));
    if (plan.old_reminder) context.push(detailBlock('Previous ETA', plan.old_reminder.due + '\n' + plan.old_reminder.description));
  }
  let savedHost;
  if (row.status === 'Saved') {
    if (row.saved_update && Number.isFinite(row.saved_update.eta) && typeof row.saved_update.comment === 'string') nodes.push(savedResult(row.saved_update));
    else { savedHost = el('section', { class: 'saved-result', 'aria-live': 'polite' }, el('p', { class: 'micro', text: 'Loading the verified save from History…' })); nodes.push(savedHost); }
    nodes.push(el('details', { class: 'order-context before-update' }, el('summary', { text: 'Before update' }), ...context));
  }
  else {
    if (editable) nodes.push(el('details',{class:'order-context'},el('summary',{text:'Comment templates and evidence'}),commentComposer(row)));
    nodes.push(el('details',{class:'order-context',open:!readyRow(row)},el('summary',{text:'Order details'}),...context));
  }
  if (!pending && !canResolveInTracker(row) && (row.status === 'Needs review' || row.status === 'Not scanned' || plan && (!currentPlan(plan) || plan.notes_issue))) nodes.push(el('section', { class: 'resolution-block' }, el('h3', { text: 'Resolve the order check' }), el('p', { class: 'micro', text: plan?.notes_issue ? 'The order notes need another check. A neutral update remains available. Refresh this order before adding a specific explanation.' : 'Refresh this order to check TitleVision for updated evidence.' }), el('p', { class: 'composer-error resolution-error', role: 'alert', hidden: true }), refreshOrderButton(row)));
  if (pending && !state.demo) nodes.push(recheckButton(pending));
  if (!state.demo && runtime) nodes.push(el('button', { class: 'secondary', text: 'Open order in TitleVision ↗', onclick: () => action(() => api('open-order', { url: row.order.url })) }));
  $('detail-body').replaceChildren(...nodes); if (!$('detail-dialog').open) $('detail-dialog').showModal();
  if (savedHost) void loadSavedResult(row, savedHost, request, state.previewId, state.revision, state.account);
}
function showBatch(ids, {singleDraft = false} = {}) {
  $('excel-toolbar').open = $('batch-time-controls').open = false;
  const included = ids ? new Set(ids) : selected;
  const rows = state.rows.filter(r => included.has(r.id) && (ids?.length === 1 ? readyRow(r) : selectableRow(r)));
  if (!rows.length) {
    if (checkComplete()) switchView('report');
    return;
  }
  const unfinished = rows.find(row => commentDrafts.get(draftKey(row.id))?.dirty);
  if (unfinished) { showDetail(unfinished.id); const feedback = $('detail-body').querySelector('.composer-error'); feedback.textContent = 'Keep or reset this comment draft before reviewing the batch.'; feedback.hidden = false; return; }
  const sameBatch = batchPreview === state.previewId && batchRevision === state.revision && sameScope(batchIds(), rows.map(row => row.id));
  if (!sameBatch) {
    const previousReview = excelReview, hadReview = !!previousReview || excelImportBlocked;
    const usedFile = /\.xlsx$/i.test(previousReview?.filename || '') || !previousReview && excelImportBlocked;
    excelReview = null; demoExcelModel = null; excelImportBlocked = hadReview;
    $('excel-feedback').hidden = true;
    if (hadReview) {
      const kept = currentKeptSession(state);
      showExcelErrors([kept ? 'Your kept edits belong to the previous selection. Resume that review to retain them. To use this selection, choose Use original drafts or download and upload a new file.' : usedFile ? 'The orders or preview changed. Download this review and upload a new file, or choose Use original drafts.' : 'Your kept edits belong to a different review. Choose Use original drafts, then keep edits for the current selection or download and upload its Excel file.'], usedFile ? 'A new review needs a new file' : 'The kept edits belong to another review');
      if (kept) $('excel-feedback').append(el('button', { id: 'resume-kept-review', type: 'button', class: 'secondary compact', text: 'Resume kept review', onclick: () => excelAction(resumeKeptReview) }));
    }
  }
  draftOnly = singleDraft; correctionRefreshed = false;
  batchPreview = state.previewId; batchRevision = state.revision; batchApproved = rows.map(r => ({ id: r.id })); $('approval').checked = false; $('batch-error').hidden = true;
  renderBatchRows();
  if (!$('batch-dialog').open) { $('batch-dialog').querySelector('.dialog-body').scrollTop=0; $('batch-dialog').showModal(); }
  renderExcel();
}

function reportMatches(row, filter, search) {
  return (filter === 'all' || resultGroup(row) === filter) &&
    (!search || [row.order.number, row.order.product, row.detail].join(' ').toLowerCase().includes(search));
}

function renderReport() {
  if (view !== 'report') return;
  const complete = checkComplete(), all = complete ? reportRows() : [];
  const filter = $('report-filter').value, search = $('report-search').value.trim().toLowerCase();
  const rows = all.filter(row => reportMatches(row, filter, search));
  const size = 12;
  reportPage = Math.min(reportPage, Math.max(0, Math.ceil(rows.length / size) - 1));
  const start = reportPage * size;
  $('report-title').textContent = (mode === 'sla' ? 'Online' : 'Ground') + ' scan report';
  $('report-scope').textContent = complete
    ? productCount(state.rows.length) + ' scanned · ' + all.length + ' in report · Read-only Excel'
    : 'Run a preview to prepare the scan report.';
  $('report-download-count').textContent = all.length
    ? productCount(all.length) + ' in the Excel export'
    : '';
  $('download-report').disabled = !all.length || downloadingReport || !!upgradeInfo;
  $('report-range').textContent = rows.length ? (start + 1) + '–' + Math.min(start + size, rows.length) + ' of ' + rows.length : '0 products';
  $('report-prev').disabled = start === 0;
  $('report-next').disabled = start + size >= rows.length;
  const restoreFocus = preserveRenderedFocus($('report-list'));
  const items = rows.slice(start, start + size).flatMap(row => {
    const expanded = reportExpanded === row.id;
    const group = resultGroup(row), update = row.saved_update;
    const open = el('button',{class:'order-link','aria-expanded':expanded,'data-focus-key':'report:'+row.id,
      text:row.order.number,onclick:()=>{reportExpanded=expanded?'':row.id;renderReport();}});
    const line = el('tr',{},el('td',{},open,el('small',{class:'product-label',text:row.order.product})),
      el('td',{text:displayETA(group === 'Saved' ? update?.eta ?? row.order.eta_due : row.order.eta_due)}),
      el('td',{},badge(group === 'current' ? 'Already updated' : group === 'uncertain' ? 'uncertain' : row.status, update)),
      el('td',{text:row.detail || '—'}));
    if (!expanded) return [line];
    const detail = el('div',{class:'report-product-detail'},el('div',{},el('strong',{text:group==='Saved'?'Verified comment':'Current comment'}),el('p',{text:update?.comment || row.order.eta_comment || 'No comment on file.'})));
    const correction = !state.demo && row.status === 'Already updated' && !row.pending_key && !classifyTaskStatus(row.order.task_status).countOnly;
    if (correction) {
      const control = editButton(row, true);
      control.disabled = !!manualPreparing || state.busy || pendingExcel();
      detail.append(control);
    }
    const key = row.pending_key || update?.key;
    if (!state.demo && group === 'uncertain' && key) detail.append(recheckButton(key));
    return [line, el('tr',{class:'result-detail'},el('td',{colSpan:4},detail))];
  });
  $('report-list').replaceChildren(...(items.length ? items : [el('tr',{},el('td',{colSpan:4},empty(
    !complete ? 'No completed preview' : !all.length ? 'Nothing to export' : 'No products match',
    !complete ? 'Return to orders and scan both queues.' : !all.length ? 'See Coverage for the full source queue.' : 'Try another outcome or clear the search.')))]));
  restoreFocus();
}

async function downloadReport() {
  if (downloadingReport || !checkComplete() || !reportRows().length) return;
  downloadingReport = true;
  $('report-message').textContent = 'Preparing report…';
  renderReport();
  const {previewId, revision} = state;
  try {
    const model = state.demo ? createPreviewWorkbook({...state,readOnly:true}) :
      (await api('excel-export', {readOnly:true, previewId, revision})).model;
    const bytes = await encodeWorkbook(model);
    if (state.previewId !== previewId || state.revision !== revision) throw Error('The scan changed. Download the current report.');
    download(model.filename, bytes, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    $('report-message').textContent = '';
  } catch (error) { $('report-message').textContent = error.message; }
  finally { downloadingReport = false; renderReport(); }
}

function showRetry(run, pending) {
  const records = retryableRunRecords(run, pending);
  if (!records.length || state.busy || !state.writesEnabled) return;
  confirmRetry = {runId:run.id, pending, ids:records.map(record=>record.id), revision:state.revision};
  $('retry-title').textContent = pending ? 'Review remaining products' : 'Review failed sends';
  $('retry-note').textContent = 'These products were not sent. Confirm the dates and comments below before sending.';
  $('retry-list').replaceChildren(...records.map(record=>el('article',{class:'retry-product'},
    el('h3',{text:record.orderNo+' · '+record.product}),
    el('strong',{text:easternDate(record.plan.target,true)}),
    el('p',{text:record.plan.comment}))));
  $('retry-confirm').textContent = 'Send '+records.length+' to TitleVision';
  $('retry-dialog').showModal();
}

function outcomeOptions(filter, first) {
  const selectedOutcome = filter.value || 'all';
  filter.replaceChildren(el('option',{value:'all',text:first}),
    ...Object.entries(OUTCOME_LABELS).map(([value,text])=>el('option',{value,text})));
  filter.value = [...filter.options].some(option=>option.value===selectedOutcome) ? selectedOutcome : 'all';
}
function outcomeTable(headings, rows) {
  return el('table',{class:'result-table'},el('thead',{},el('tr',{},
    ...headings.map(text=>el('th',{scope:'col',text})))),el('tbody',{},rows));
}
function pagination(page, total, size, move, prefix) {
  if (total <= size) return null;
  return el('footer',{class:'result-pagination'},
    el('span',{'aria-live':'polite',text:(page*size+1)+'–'+Math.min((page+1)*size,total)+' of '+total}),
    el('button',{type:'button','data-focus-key':prefix+'-prev','aria-label':'Previous '+prefix+' page',text:'‹',disabled:page===0,onclick:()=>move(-1)}),
    el('button',{type:'button','data-focus-key':prefix+'-next','aria-label':'Next '+prefix+' page',text:'›',disabled:(page+1)*size>=total,onclick:()=>move(1)}));
}
let coveragePage=0, historyPage=0;
function renderCoverage() {
  if (view !== 'coverage') return;
  const stats = state.stats; $('export-coverage').disabled = !stats;
  if (!stats) {
    $('coverage-summary').replaceChildren(empty('No scan yet','Return to orders and scan both queues.'));
    $('coverage-list').replaceChildren();
    $('coverage-scope').textContent='';
    return;
  }
  const raw = stats.scopeTotal ?? stats.rawTotal;
  $('coverage-summary').replaceChildren(el('div',{class:'coverage-totals'},...[
    [raw,'Source queue rows'],[state.rows.length,'Unique products'],[stats.opened||0,'Product pages inspected'],
  ].map(([count,label])=>el('div',{class:'coverage-total'},el('b',{text:String(count)}),label))));
  const select=$('coverage-filter');
  outcomeOptions(select,'All outcomes');
  const rows = state.rows.filter(row=>select.value==='all' || resultGroup(row)===select.value);
  const size=15;
  coveragePage=Math.min(coveragePage,Math.max(0,Math.ceil(rows.length/size)-1));
  $('coverage-scope').textContent=rows.length+' matching products · CSV contains all '+raw+' source rows.';
  const root=$('coverage-list'), restoreFocus=preserveRenderedFocus(root);
  const detailRows=rows.slice(coveragePage*size,(coveragePage+1)*size).map(row=>el('tr',{},
    productCell(row,true),el('td',{text:OUTCOME_LABELS[resultGroup(row)]}),el('td',{text:triggerLabel(row.trigger)}),
    el('td',{text:String(row.count||1)}),el('td',{text:row.detail||'—'})));
  root.replaceChildren(...(rows.length?[outcomeTable(['Order / Product','Outcome','Trigger','Source rows','Reason'],detailRows),
    pagination(coveragePage,rows.length,size,step=>{coveragePage+=step;renderCoverage();},'coverage')].filter(Boolean):
    [empty('No matching products','Choose a different outcome.')]));
  restoreFocus();
}
async function loadHistory() {
  history = (await api('history')).sort((a,b)=>b.updated.localeCompare(a.updated));
  renderHistory();
}
function renderHistory() {
  const search=$('history-search').value.trim().toLowerCase();
  const rows=history.filter(row=>[row.number,row.product,row.account,row.status,row.reason].join(' ').toLowerCase().includes(search));
  const size=12;
  historyPage=Math.min(historyPage,Math.max(0,Math.ceil(rows.length/size)-1));
  const root=$('history-list'), restoreFocus=preserveRenderedFocus(root);
  const unconfirmed=history.filter(row=>['uncertain','submitting'].includes(row.status)||pendingVerification(row)).length;
  $('history-summary').textContent=history.length+' saved attempts · '+unconfirmed+' need verification';
  const details = rows.slice(historyPage*size,(historyPage+1)*size).map(row=>{
    const needsCheck=(['uncertain','submitting'].includes(row.status)&&row.before?.order || row.status==='saved'&&pendingVerification(row));
    const audit=el('details',{},el('summary',{'data-focus-key':'history:'+row.key,text:'Audit details'}),
      el('p',{class:'micro',text:'Recorded '+new Date(row.updated).toLocaleString()}),
      row.firstIssue && row.firstIssue!==row.detail?detailBlock('First save check',row.firstIssue):null,
      row.observed_comment && row.observed_comment!==row.comment?detailBlock('Observed reminder comment',row.observed_comment):null,
      row.eta_observation?siteETAComparison(row.eta_observation,row.eta):null,
      commentAudit(row.before?.comment_review,true),
      row.order_url?el('button',{class:'text-button',text:'Inspect order in TitleVision',onclick:()=>action(()=>api('open-order',{url:row.order_url}))}):null);
    return el('tr',{},
      el('td',{},el('strong',{text:row.number}),el('small',{class:'product-label',text:row.product}),el('small',{class:'product-label',text:row.account||'Imported record'})),
      el('td',{text:easternDate(row.eta,true)}),
      el('td',{},badge(row.status,row),el('p',{class:'micro',text:row.detail})),
      el('td',{},el('p',{class:'history-comment',text:row.comment||'No saved comment in this record.'}),audit),
      el('td',{},needsCheck?recheckButton(row.key):null));
  });
  root.replaceChildren(...(rows.length?[outcomeTable(['Order / Product','ETA (ET)','Result','Comment and audit',''],details),
    pagination(historyPage,rows.length,size,step=>{historyPage+=step;renderHistory();},'history')].filter(Boolean):
    [empty(history.length?'No matching history':'No updates recorded',history.length?'Try a different search.':'Verified and unconfirmed attempts appear here.')]));
  $('export-history').disabled = !history.length; $('backup').disabled = !history.length;
  restoreFocus();
}
function switchView(next) {
  view = ['work', 'coverage', 'history', 'settings', 'report'].includes(next) ? next : 'work'; location.hash = view;
  document.querySelectorAll('.view').forEach(s => s.hidden = s.id !== view + '-view');
  document.querySelectorAll('[data-view]').forEach(b => { if (b.dataset.view === view) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); });
  $('work-tabs').hidden = view !== 'work';
  $('back-to-orders').hidden = view === 'work';
  $('more-actions').open = false;
  if (view === 'settings') action(() => scheduleSettings());
  $('main').scrollTop = 0;
  if (view === 'work') renderList();
  renderFooter(); if (view === 'coverage') renderCoverage(); if (view === 'history') action(loadHistory);
  if (view === 'report') renderReport();
}
function download(name, data, mime) {
  const url = URL.createObjectURL(new Blob([data], { type: mime })), a = el('a', { href: url, download: name }); document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 30000); toast('Download ready.');
}
function applySettings() {
  document.documentElement.dataset.theme = settings.theme === 'system' ? (parent.document.documentElement.dataset.theme || 'light') : settings.theme;
  const tokens = getComputedStyle(parent.document.documentElement);
  for (const key of ['canvas','surface','ink','line','muted','font-ui']) {
    document.documentElement.style.setProperty('--host-'+key,settings.theme === 'system' ? tokens.getPropertyValue('--'+key) : '');
  }
  document.body.classList.toggle('compact', settings.compact); $('theme').value = settings.theme; $('compact').checked = settings.compact;
}
async function saveSettings() { settings = { theme: $('theme').value, compact: $('compact').checked }; applySettings(); await api('save-preferences', settings); }
document.querySelectorAll('[data-view]').forEach(b => b.addEventListener('click', () => switchView(b.dataset.view)));
document.querySelectorAll('[data-mode]').forEach(b => b.addEventListener('click', () => workspaceAction(async () => {
  const target = b.dataset.mode;
  if (mode === target) return;
  if (state.demo) {
    if (await confirmDiscardDrafts()) accept(await api('demo', { mode:target, ...resetConsent() }));
    return;
  }
  const hold = selectionTouched || hasCommentDrafts() ? state.previewId : '';
  accept(await api('switch-mode', { mode:target, hold }));
})));
document.querySelectorAll('.close-dialog').forEach(b => b.addEventListener('click', () => b.closest('dialog').close()));
for (const control of document.querySelectorAll('.eta-settings-link')) {
  if (control.id !== 'review-live-settings') control.hidden = !parent.desktop;
  control.addEventListener('click', () => {
    parent.dispatchEvent(new parent.CustomEvent('datatrace:settings', {detail: {etaSetup: true}}));
  });
}
$('detail-dialog').addEventListener('close', () => { detailRequest++; renderList(); });
$('search').addEventListener('input', () => { pageIndex = 0; renderList(); renderFooter(); }); $('filter').addEventListener('change', () => { pageIndex = 0; renderList(); renderFooter(); }); $('history-search').addEventListener('input', () => {historyPage=0;renderHistory();}); $('coverage-filter').addEventListener('change',()=>{coveragePage=0;renderCoverage();});
$('select-all').addEventListener('change', () => { selectionTouched = true; for (const row of pageProducts.filter(selectableRow)) { if ($('select-all').checked) selected.add(row.id); else selected.delete(row.id); } renderList(); renderFooter(); });
$('select-matching').onclick = () => { selectionTouched = true; for (const row of filtered().filter(selectableRow)) selected.add(row.id); renderList(); renderFooter(); };
$('view-selected').onclick = () => { $('filter').value = 'selected'; $('search').value = ''; pageIndex = 0; renderList(); renderFooter(); };
$('clear-selection').onclick = () => { selectionTouched = true; selected.clear(); if ($('filter').value === 'selected') $('filter').value = 'Proposed'; renderList(); renderFooter(); };
for (const id of ['report-filter','report-search']) $(id).addEventListener('input', () => { reportPage=0; reportExpanded=''; renderReport(); });
$('report-prev').onclick = () => { reportPage--; renderReport(); };
$('report-next').onclick = () => { reportPage++; renderReport(); };
$('download-report').onclick = () => void downloadReport();
$('retry-confirm').onclick = () => workspaceAction(async () => {
  if (!confirmRetry || state.busy || state.runLog?.id !== confirmRetry.runId || state.revision !== confirmRetry.revision) {
    $('retry-dialog').close(); throw Error('The results changed. Reopen the retry review.');
  }
  const {runId, pending, ids} = confirmRetry;
  $('retry-confirm').disabled = true;
  try { accept(await api('retry-run', {runId,pending,ids,confirmed:true})); $('retry-dialog').close(); }
  finally { $('retry-confirm').disabled = false; }
});
$('retry-dialog').addEventListener('close', () => { confirmRetry = null; });
$('connect').addEventListener('click', () => workspaceAction(async () => { if (!await confirmDiscardDrafts()) return; accept(await api('connect', { mode, ...resetConsent() })); toast('TitleVision session connected.'); }));
$('preview-only').addEventListener('click', () => workspaceAction(async () => { if (!await confirmDiscardDrafts()) return; accept(await api(state.demo ? 'demo' : 'preview', { mode, force: $('force').checked, ...resetConsent() })); }));
$('stop').addEventListener('click', () => action(async () => accept(await api('stop'))));
for (const id of ['demo', 'settings-demo']) $(id).addEventListener('click', () => workspaceAction(async () => { if (!await confirmDiscardDrafts()) return; accept(await api('demo', { mode, ...resetConsent() })); switchView('work'); }));
$('exit-demo').addEventListener('click', () => workspaceAction(async () => { if (!await confirmDiscardDrafts()) return; accept(await api('exit-demo', { ...resetConsent() })); }));
$('first-preview').onclick = () => $('preview-only').click();
$('previous-page').onclick = () => { pageIndex--; renderList(); };
$('next-page').onclick = () => { pageIndex++; renderList(); };
window.addEventListener('resize', () => renderList());
for (const [id,section] of [['bulk-edit','batch-time-controls'],['open-excel','excel-toolbar']]) {
  $(id).onclick = () => { showBatch(); if ($('batch-dialog').open) $(section).open = true; };
}
document.addEventListener('click', e => { if (!$('more-actions').contains(e.target)) $('more-actions').open = false; });
$('review-batch').addEventListener('click', () => showBatch());
$('approval').addEventListener('change', renderExcel);
$('confirm-refreshed-correction').addEventListener('click', () => {
  correctionRefreshed = false; renderExcel();
  if (!$('approval').disabled) $('approval').focus();
});
$('apply').addEventListener('click', async () => {
  renderExcel(); if ($('apply').disabled) return;
  const approval = { requestId: crypto.randomUUID(), previewId: batchPreview, revision: batchRevision, account: state.account, ids: excelReview ? excelReview.entries.map(e => e.id).sort() : batchIds(), operationKeys: (excelReview ? excelReview.entries : batchApproved).map(item => state.rows.find(row => row.id === item.id)?.plan?.operation_key).sort() };
  excelPending = true; render();
  try {
    const next = excelReview
      ? await api('excel-apply', { reviewId: excelReview.reviewId, previewId: batchPreview, revision: batchRevision, confirmed: true, approvalRequestId: approval.requestId })
      : await api('apply', { approved: batchApproved, previewId: batchPreview, revision: batchRevision, confirmed: true, approvalRequestId: approval.requestId });
    if (next.refreshedCorrection) {
      accept(next);
      showBatch([next.refreshedCorrection]);
      correctionRefreshed = true;
      return;
    }
    $('batch-dialog').close(); excelReview = null; excelImportBlocked = false; accept(next);
  } catch (e) {
    // A reply can be lost after the worker accepted approval. Reconcile once
    // against its exact run identity; never replay a potentially accepted save.
    try {
      const next = await api('state'), context = next.approvalContext;
      const accepted = next.previewId === approval.previewId && next.account === approval.account && next.revision > approval.revision && context?.requestId === approval.requestId && context.previewId === approval.previewId && context.account === approval.account && sameScope(context.ids, approval.ids) && sameScope(context.operationKeys, approval.operationKeys) && (next.busy && next.phase === 'applying' || next.runSummary?.total === approval.ids.length);
      accept(next);
      if (accepted) {
        $('batch-dialog').close(); excelReview = null; excelImportBlocked = false;
        toast('Reconnected to the existing update run. No second update request was sent.');
        return;
      }
    } catch { /* Keep the review blocked or show the original error. */ }
    if (batchCorrection()) $('approval').checked = false;
    $('batch-error').textContent = e.message; $('batch-error').hidden = false;
    if (!$('batch-dialog').open) toast('Approval could not be confirmed. Check the current workspace and History before trying again.');
  }
  finally { settleExcelAction(); $('excel-progress').hidden = true; render(); }
});
$('export-excel').addEventListener('click', () => excelAction(exportExcel));
$('upload-excel').addEventListener('click', () => { if (excelReady() && batchCurrent() && !excelPending && !workspacePending && !upgradeInfo) $('excel-file').click(); });
$('batch-eta-apply').addEventListener('click', () => void excelAction(applyBatchETA));
$('excel-file').addEventListener('change', () => { const file = $('excel-file').files[0]; $('excel-file').value = ''; if (file) void excelAction(() => uploadExcel(file)); });
$('excel-reset').addEventListener('click', () => excelAction(async () => {
  if (!batchCurrent() || workspacePending || upgradeInfo) return;
  if (!state.demo) accept(await api('excel-reset', { previewId: batchPreview, revision: batchRevision }));
  excelReview = null; excelImportBlocked = false; $('approval').checked = false; $('excel-feedback').hidden = true; $('batch-error').hidden = true; renderBatchRows(); renderExcel();
}));
$('batch-dialog').addEventListener('cancel', event => { if (excelPending || inlineDraft) { event.preventDefault(); if (inlineDraft && !inlineDraft.saving) cancelInline(); } });
$('batch-dialog').addEventListener('close', () => { draftOnly = false; });
$('refresh-history').addEventListener('click', () => action(loadHistory));
$('backup').addEventListener('click', () => action(async () => { await loadHistory(); download('TitleVision-history-' + new Date().toISOString().slice(0, 10) + '.json', JSON.stringify({ format: 'titlevision-history', version: 1, exported: new Date().toISOString(), records: history }, null, 2), 'application/json'); }));
$('export-history').addEventListener('click', () => action(async () => { await loadHistory(); download('TitleVision-history.csv', exportHistory(history), 'text/csv;charset=utf-8'); }));
$('export-coverage').addEventListener('click', () => download('TitleVision-coverage.csv', csv([['Order', 'Product', 'Arrival', 'Account', 'Task status', 'SLA expiration', 'Red SLA', 'ETA', 'ETA comment', 'State', 'County', 'Client', 'Outcome', 'Explanation'], ...state.rows.flatMap(r => r.raw.map(o => [o.number, o.product, o.arrival, state.account, o.task_status, o.sla_expiration, o.sla_red, o.eta_due, o.eta_comment, o.state, o.county, o.client, r.status, r.detail]))]), 'text/csv;charset=utf-8'));
for (const id of ['settings-import', 'import-history']) $(id).addEventListener('click', () => $('import-file').click());
$('import-file').addEventListener('change', () => workspaceAction(async () => { const file = $('import-file').files[0]; if (!file) return; if (!await confirmDiscardDrafts()) { $('import-file').value = ''; return; } assertSize(file); const result = await api('import', { filename: file.name, text: await file.text(), ...resetConsent() }); accept(result.state); await loadHistory(); switchView('history'); toast(`${result.count} history records imported.`); $('import-file').value = ''; }));
function finishDiscard(confirmed) {
  const resolve = discardResolve, unchanged = discardSnapshot?.revision === state.revision && discardSnapshot?.previewId === state.previewId && discardSnapshot?.observer === state.observerVersion;
  discardResolve = null; resetApproved = confirmed && unchanged;
  if (resetApproved) resetApprovalRevision = discardSnapshot.revision;
  $('discard-dialog').close(); resolve?.(resetApproved);
  if (confirmed && !unchanged) toast('The workspace changed. Review the current orders before starting again.');
}
$('discard-cancel').addEventListener('click', () => finishDiscard(false));
$('discard-confirm').addEventListener('click', () => finishDiscard(true));
$('discard-dialog').addEventListener('cancel', event => { event.preventDefault(); finishDiscard(false); });
function assertSize(file) { if (file.size > 20000000) throw new Error('History import is limited to 20 MB.'); }
$('theme').addEventListener('change', () => action(saveSettings)); $('compact').addEventListener('change', () => action(saveSettings)); matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applySettings);
$('open-site').addEventListener('click', () => action(() => api('open-site')));
$('check-update').addEventListener('click', () => { if (!releaseInfo?.configured) connectReleaseUpdates(); else void refreshReleaseUpdates(true); });
$('connect-updates').addEventListener('click', connectReleaseUpdates);
$('update-site').addEventListener('input', () => { releaseSiteDirty = true; });
$('disable-updates').addEventListener('click', () => {
  if (releasePending || state.busy || workspacePending || excelPending || upgradeInfo) return;
  releasePending = true; releaseMessage = ''; renderReleaseUpdates();
  void (async () => {
    try {
      releaseInfo = await api('updates-disable'); releaseSiteDirty = false; $('update-site').value = 'https://traceqlabs.com';
    } catch { releaseMessage = 'Could not disconnect right now. Try again after the current operation.'; }
    finally { releasePending = false; renderReleaseUpdates(); }
  })();
});
$('dismiss-update').addEventListener('click', () => {
  if (!runtime) return;
  void api('updates-dismiss').then(info => { releaseInfo = info; renderReleaseUpdates(); }).catch(() => { releaseMessage = 'Could not save your preference. Try again later.'; renderReleaseUpdates(); });
});
$('download-update').addEventListener('click', () => {
  if (state.busy || workspacePending || excelPending || upgradeInfo || document.querySelector('dialog[open]')) return;
  void api('updates-download').then(({url}) => window.open(url, '_blank')).catch(() => { releaseMessage = 'Could not open the update. Check the update service in Settings.'; renderReleaseUpdates(); });
});
$('restart-extension').addEventListener('click', () => action(async () => {
  $('restart-extension').disabled = true;
  try { await client.restart(); } finally { renderCompatibility(); }
}));
$('build-version').textContent = 'v' + BUILD;
function scheduleMessage(info) {
  if (!info.schedule?.minutes) return 'Background refresh off';
  if (!info.available) return 'Background refresh needs TitleVision credentials and Headless';
  if (info.held) return 'Background refresh on hold · Finish or release this preview';
  if (info.busy) return 'Background refresh waits until the current job finishes';
  if (!Number.isFinite(info.next_scan_at)) return 'Background refresh on';
  const next = new Date(info.next_scan_at).toLocaleString([], { weekday:'short',hour:'numeric',minute:'2-digit' });
  return 'Next scan ' + next + ' (local)';
}
function showScheduleStatus(info) {
  $('schedule-status').textContent = scheduleMessage(info);
  $('schedule-status').hidden = false;
}
let lastSchedulePoll = 0;
async function pollSchedule() {
  if (Date.now() - lastSchedulePoll < 15000) return;
  lastSchedulePoll = Date.now();
  try {
    const response = await fetch('/api/desktop/eta/status');
    if (response.ok) showScheduleStatus(await response.json());
  } catch { /* The next poll can restore the status after the engine reconnects. */ }
}
async function scheduleSettings(save = false) {
  const mode = $('auto-mode').value, minutes = Number($('auto-minutes').value);
  const response = await fetch('/api/desktop/eta/status',save ? {
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({mode,minutes})
  } : {});
  const info = await response.json();
  if (!response.ok) { $('auto-note').textContent = info.error; return; }
  showScheduleStatus(info);
  $('auto-mode').value = info.schedule.mode;
  $('auto-minutes').value = String(info.schedule.minutes);
  const enabled = !!info.schedule.minutes;
  $('auto-note').textContent = (save ? 'Schedule saved. ' : '') + (!enabled ? 'Automatic preview is off.' :
    scheduleMessage(info) + '. Refreshes both queues while TV Tracker runs in the tray.');
  $('resume-auto').hidden = !enabled || state.demo || state.busy || !state.previewId || !!state.runLog || pendingExcel();
}
$('save-auto').onclick = () => action(() => scheduleSettings(true));
$('resume-auto').onclick = () => action(async () => {
  if (hasCommentDrafts() || inlineDraft || pendingExcel()) throw Error('Finish your edits first.');
  accept(await api('release-preview',{previewId:state.previewId}));
  selectionTouched = false;
  $('resume-auto').hidden = true;
  $('auto-note').textContent = 'Refresh will resume after you leave this section.';
});

function panelVisible() {
  return !document.hidden && !window.frameElement?.closest('[hidden], [data-window-hidden]');
}
let selectionTouched = false;
function protectReview() {
  if (!state.automatic || !state.previewId || state.busy) return;
  if (selectionTouched || document.querySelector('dialog[open]') || hasCommentDrafts()) {
    void api('state',{hold:state.previewId,ifWorkerContext:state.workerContext,
      ifRevision:state.revision,ifObserverVersion:state.observerVersion}).catch(()=>{});
  }
}
const visibilityChanged = () => panelVisible() ? poll() : protectReview();
document.addEventListener('visibilitychange', visibilityChanged);
if (window.frameElement) {
  const observer = new MutationObserver(visibilityChanged);
  observer.observe(window.frameElement.parentElement, {attributes:true,attributeFilter:['hidden']});
  observer.observe(parent.document.documentElement, {attributes:true,attributeFilter:['data-window-hidden']});
}
async function poll() {
  if (expirySnapshot() !== renderedExpirySnapshot) { render(); if ($('detail-dialog').open) showDetail(detailId); }
  if (polling || !runtime) return; polling = true;
  if (!state.demo) void pollSchedule();
  try { accept(await api('state', { visible:panelVisible(), ifWorkerContext: state.workerContext, ifRevision: previousRevision, ifObserverVersion: state.observerVersion })); }
  catch (e) { error(e.message); } finally { polling = false; }
}
// Match the shell before the first settings request starts the desktop worker.
applySettings();
new MutationObserver(applySettings).observe(parent.document.documentElement, {attributes:true, attributeFilter:['data-theme']});
window.addEventListener('hashchange', () => { const target = location.hash.slice(1); if (target !== view) switchView(target); });
await action(async () => {
  const saved = await api('preferences');
  if (saved) settings = { ...settings, ...saved };
  try { savedPanelContext = JSON.parse(sessionStorage.getItem('eta-context')); } catch {}
  panelContextLoaded = true;
  applySettings(); if (runtime) await poll(); else render(); switchView(view);
});
$('starting-panel').hidden = true;
// An inactive panel needs no background UI polling. Jobs live in the worker.
setInterval(() => {
  if (panelVisible()) void poll();
}, 1000);
const releaseDialogObserver = new MutationObserver(() => { renderReleaseUpdates(); rememberPanelContext(); });
document.querySelectorAll('dialog').forEach(dialog => releaseDialogObserver.observe(dialog, { attributes: true, attributeFilter: ['open'] }));
void refreshReleaseUpdates();
setInterval(() => { if (!state.busy && !workspacePending && !excelPending) void refreshReleaseUpdates(); }, 60000);
