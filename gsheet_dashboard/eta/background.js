import { runCounts, runOutcome } from './lib/run-records.js';
import { retryableRunRecords } from './lib/workspace-results.js';
import { Site } from './lib/site.js';
import { Engine, Stopped } from './lib/engine.js';
import { Journal, readImport, blocked } from './lib/journal.js';
import { assert, BASE, orderURL, reviewComment, reviewExcelComment, reviewManualComment, reviewETA, currentPlan, unchangedPlan, DEADLINE_POLICY } from './lib/rules.js';
import { createPreviewWorkbook, validateWorkbook, setWorkbookValues, EXCEL_LIMITS } from './lib/excel.js';
import { classifyTaskStatus, summarizeTaskStatuses } from './lib/status.js';
import { demoState } from './lib/demo.js';
import { BUILD, PROTOCOL, UPDATE_REQUIRED } from './lib/runtime-client.js';
import { clientReviewProduct, CLIENT_REVIEW_PAUSED } from './lib/rules.js';
import { GROUND_BLANK_POLICY } from './lib/rules.js';
import { session } from './session.js';
import { join } from 'node:path';
import { createUpdateService } from './lib/updates.js';
// The read-only pilot and rollback mode retain review, import and reconciliation.
const writesEnabled = process.env.DATATRACE_ETA_WRITES === '1';
const initial = () => ({ writesEnabled, schema: 7, policyEpoch: DEADLINE_POLICY, groundPolicyEpoch: GROUND_BLANK_POLICY, revision: 0, phase: 'idle', busy: false, demo: false, mode: 'sla', account: '', rows: [], stats: null, progress: null, runSummary: null, runLog: null, resultRunId: '', resultPreviewId: '', approvalContext: null, error: '', previewId: '', previewComplete: false });
let state = initial(), controlBusy = false, excelExport = null, excelReview = null, excelUploadBlocked = false;
// Exactly two session-local workspaces. A tab change is a view operation:
// don't regenerate preview IDs or invalidate reviewed workbooks.
let other = null;
const workspace = () => ({state, excelExport, excelReview, excelUploadBlocked, heldPreview});
const hasPreparedDraft = row => !!row.correction_draft || row.status === 'Proposed' && !!row.plan?.comment_review;
const hasEdits = w => !!w && (w.state.rows.some(hasPreparedDraft) ||
  !!w.excelReview?.entries?.some(entry => entry.changed));
function clearPair() {
  if (other) state.revision = Math.max(state.revision, other.state.revision);
  other = null;
  heldPreview = '';
}
function switchWorkspace(mode) {
  if (mode === state.mode) return workspaceState();
  if (other) {
    assert(other.state.mode === mode && other.state.scanId === state.scanId && other.state.account === state.account, 'The queue views no longer match. Refresh both queues.');
    const previous = workspace();
    ({state, excelExport, excelReview, excelUploadBlocked, heldPreview} = other);
    other = previous;
    engine.runLog = state.runLog ? structuredClone(state.runLog) : null;
    observerVersion++;
    publishSummary();
    return workspaceState();
  }
  state = { ...initial(), account: state.account, mode, revision: state.revision };
  engine.runLog = null;
  return persist().then(workspaceState);
}
const journal = new Journal(join(process.env.DATATRACE_DATA_DIR, 'eta.sqlite'));
const site = new Site();
const releaseUpdates = createUpdateService({ storage: journal.settings, permissions: { contains: ({ origins }) => origins.length === 1 && origins[0] === 'https://traceqlabs.com/*' }, installed: BUILD, isBusy: () => state.busy || controlBusy });
const workerContext = crypto.randomUUID(); let responseVersion = 0, observerVersion = 0;
function versionedResponse(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
  if (data === state) data = workspaceState();
  const version = ++responseVersion;
  return { ...structuredClone(data), workerContext, responseVersion: version, observerVersion, ...(data.state ? { state: { ...structuredClone(data.state), workerContext, responseVersion: version, observerVersion } } : {}) };
}
const engine = new Engine(site, journal, async patch => {
  if (patch.runLog && patch.runLog.id !== state.runLog?.id && !patch.runLog.deadlinePolicy) {
    patch.runLog.deadlinePolicy = DEADLINE_POLICY;
    if (engine.runLog?.id === patch.runLog.id) engine.runLog.deadlinePolicy = DEADLINE_POLICY;
  }
  if (patch.runLog && patch.runLog.id !== state.runLog?.id && state.phase === 'applying') {
    patch.runLog.previewId ||= state.previewId;
    if (engine.runLog?.id === patch.runLog.id) engine.runLog.previewId = patch.runLog.previewId;
    state.resultRunId = patch.runLog.id; state.resultPreviewId = patch.runLog.previewId;
  }
  if (patch.row) {
    const row = restoreKeptReminder(patch.row, state.account);
    state.rows = state.rows.map(r => r.id === row.id ? structuredClone(row) : r);
    delete patch.row;
  }
  if (patch.result) {
    const { id, ...result } = patch.result, record = engine.runLog?.records.find(item => item.id === id);
    state.rows = state.rows.map(row => {
      if (row.id !== id || record && (!sameResultOrder(row.order, record.plan?.order) || record.plan?.account !== state.account || row.plan && row.plan.operation_key !== record.plan.operation_key)) return row;
      if (!record && row.plan && result.saved_update?.key !== row.plan.operation_key) return row;
      const plan = record?.plan;
      const keepDraft = plan?.reconcile_reminder && plan.eta_review && result.status === 'Needs review' &&
        record.mayHaveSubmitted === false && !result.pending_key;
      return { ...row, ...result, plan: null,
        ...(keepDraft ? { correction_draft: correctionDraft(plan) } : {}) };
    }); delete patch.result;
  }
  Object.assign(state, structuredClone(patch));
  projectRunResults();
  await persist();
});
function sameResultOrder(left, right) {
  return !!left && !!right && ['key', 'url', 'number', 'product', 'arrival'].every(key => String(left[key] ?? '') === String(right[key] ?? ''));
}
function keptReminders() {
  const { keptEtaReminders } = journal.settings.get('keptEtaReminders');
  return Array.isArray(keptEtaReminders) ? keptEtaReminders : [];
}
function restoreKeptReminder(row, account, receipts) {
  if (row.status === 'Needs review' && row.reminder_review?.canResolve && !row.pending_key &&
      (receipts ?? keptReminders()).some(entry => entry.account === account && entry.id === row.reminder_review.id)) {
    markReminderKept(row);
  }
  return row;
}
function markReminderKept(row) {
  Object.assign(row, { status: 'Already updated', detail: 'Existing TitleVision reminder checked and kept.',
    plan: null, manual_correction: false, reminder_review: { ...row.reminder_review, kept: true } });
  delete row.manual_original;
  delete row.correction_draft;
  delete row.run_result;
  return row;
}
function correctionDraft(plan) {
  return { date: plan.eta_review.date, time: plan.eta_review.time, comment: plan.comment };
}
async function refreshReminderCorrection(row) {
  const original = row.plan;
  const checked = await engine.prepareCorrection(state.mode, row, state.account, { recheck: true, rows: state.rows });
  if (unchangedPlan({ ...original, target: original.eta_review?.baseline_target ?? original.target }, checked.plan)) {
    return workspaceState();
  }
  if (original.eta_review) {
    const draft = correctionDraft(original);
    try { checked.plan = reviewETA(checked.plan, draft, { reviewer: state.account, source: 'manual' }); }
    catch { checked.correction_draft = draft; }
  }
  state.rows = state.rows.map(item => item.id === checked.id ? checked : item);
  state.approvalContext = null;
  await persist();
  return { ...workspaceState(), refreshedCorrection: checked.id };
}
function projectRunResults() {
  const run = state.runLog;
  if (!run || run.id !== state.resultRunId || !state.previewId || state.resultPreviewId !== state.previewId || run.previewId !== state.previewId) return;
  const indexes = new Map(state.rows.map((row, index) => [row.id, index]));
  for (const record of run.records) {
    const plan = record.plan, order = plan?.order, outcome = runOutcome(record);
    if (!record.ended || !['updated', 'failed', 'skipped', 'uncertain'].includes(outcome) || !order || record.id !== order.key || record.orderNo !== order.number || record.product !== plan.workflow?.product || plan.account !== state.account) continue;
    const index = indexes.get(record.id) ?? -1, existing = state.rows[index];
    if (existing && (!sameResultOrder(existing.order, order) || existing.plan && existing.plan.operation_key !== plan.operation_key)) continue;
    // Only an explicit durable receipt can restore a successful save. A target
    // in the approved plan alone is never proof that TitleVision stored it.
    const receipt = record.saved_update && record.saved_update.key === plan.operation_key && record.saved_update.related === plan.related ? { ...structuredClone(record.saved_update), queuePending: !!record.queuePending, verificationPending: !!record.verificationPending } : null;
    if (outcome === 'updated' && !receipt) continue;
    const result = {
      ...(existing || { id: record.id, order: structuredClone(order), raw: [structuredClone(order)], count: 1, candidate: true, trigger: plan.action === 'initial' ? 'initial' : 'overdue' }),
      plan: null, status: receipt ? 'Saved' : outcome === 'skipped' ? 'Skipped' : 'Needs review', detail: record.reason,
      pending_key: record.pendingKey || '', saved_update: receipt, run_id: run.id,
      run_result: Object.fromEntries(['id', 'status', 'failure', 'reason', 'pendingKey', 'mayHaveSubmitted', 'queuePending', 'verificationPending', 'ended'].map(key => [key, structuredClone(record[key] ?? null)]))
    };
    if (index < 0) { indexes.set(record.id, state.rows.length); state.rows.push(result); } else state.rows[index] = result;
  }
}
// Live plans belong to this worker session. Only completed and interrupted run evidence survives restart.
function recoverRun() {
  const durable = journal.settings.get('paceLastRun');
  if (!state.runLog && durable.paceLastRun) state.runLog = durable.paceLastRun;
  if (state.runLog) {
    for (const record of state.runLog.records) if (record.status === 'In progress') {
      const unsent = record.mayHaveSubmitted === false || record.mayHaveSubmitted !== true && ['Waiting', 'Opening order', 'Setting ETA date, time and comment', 'Checking status'].includes(record.step);
      record.status = 'Failed'; record.mayHaveSubmitted = !unsent; record.verificationPending = !unsent;
      record.reason = unsent ? 'Nothing was submitted. The run was interrupted before saving; review the current order before retrying.' : 'Run interrupted during a possible save. Check saved result before retrying.';
      if (unsent) { record.failure = 'changed'; delete record.pendingKey; }
      else { record.failure = 'unconfirmed'; record.pendingKey ||= record.plan?.operation_key || ''; }
      record.ended = Date.now();
    }
    state.runSummary = runCounts(state.runLog);
  }
  engine.runLog = state.runLog ? structuredClone(state.runLog) : null;
  if (state.runLog && !state.runLog.ended) {
    state.phase = 'interrupted';
    state.error = 'Previous run results are available. Preview again before starting another update.';
  }
}
recoverRun();

async function persist() {
  if (state.stats?.statusBreakdown) state.stats.statusBreakdown = summarizeTaskStatuses(state.rows);
  state.revision++;
  publishSummary();
  observerVersion++;
  // Any workspace mutation invalidates downloaded files and pending approval.
  excelExport = null; excelReview = null; excelUploadBlocked = false;
  if (state.runLog) {
    try { journal.settings.set({ paceLastRun: state.runLog }); }
    catch { throw Object.assign(new Error('Could not save the run. Check disk space and History.'), { code: 'PACE_STORAGE_UNAVAILABLE' }); }
  }
}
function excelScope(message) {
  if (message.ids === undefined) return null;
  assert(Array.isArray(message.ids) && message.ids.length > 0 && message.ids.length <= state.rows.length && message.ids.every(id => typeof id === 'string' && id.length > 0), 'Select at least one ready update before downloading this review.');
  assert(new Set(message.ids).size === message.ids.length, 'The selected review contains duplicate orders. Reopen the review.');
  assert(message.previewId === state.previewId && message.revision === state.revision, 'This review changed. Reopen it and download a fresh workbook.');
  return [...message.ids].sort();
}
function sameExcelScope(left, right) { return JSON.stringify(left ?? null) === JSON.stringify(right ?? null); }
function countOnlyExcelRow(row) { return !!row && (!!row.status_count_only || row.task_status_group === 'workflow_suspended' || classifyTaskStatus(row.order?.task_status).countOnly); }
function readyExcelRow(row) { return row?.status === 'Proposed' && row.plan && !row.pending_key && !countOnlyExcelRow(row) && currentPlan(row.plan); }
function completedWorkspace() { return !!state.stats && !!state.previewId && state.phase === 'ready' && !state.busy; }
function approvalContext(message, ids) {
  assert(typeof message.approvalRequestId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(message.approvalRequestId), 'Reopen the review before approving this update. Its request identity is invalid.');
  assert(message.approvalRequestId !== state.approvalContext?.requestId, 'This approval request was already accepted. Check the current results before approving again.');
  assert(Array.isArray(ids) && ids.length > 0 && ids.length <= state.rows.length && ids.every(id => typeof id === 'string') && new Set(ids).size === ids.length, 'Select the current ready updates before approving.');
  const rowMap = new Map(state.rows.map(row => [row.id, row]));
  const rows = ids.map(id => rowMap.get(id));
  assert(rows.every(row => readyExcelRow(row) && row.plan.account === state.account && typeof row.plan.operation_key === 'string' && row.plan.operation_key), 'An approved order or account changed. Refresh and review it again.');
  const operationKeys = rows.map(row => row.plan.operation_key).sort();
  assert(new Set(operationKeys).size === ids.length, 'Two selected orders identify the same update. Refresh this preview.');
  return { requestId: message.approvalRequestId, previewId: state.previewId, account: state.account, ids: [...ids].sort(), operationKeys };
}
function workspaceState() {
  const current = completedWorkspace() && excelExport?.meta.previewId === state.previewId && String(excelExport?.meta.revision) === String(state.revision);
  return { ...state, otherEdits: hasEdits(other), excelSession: current && (excelReview || excelUploadBlocked) ? { previewId: state.previewId, revision: state.revision, scopeIds: excelExport.scopeIds, review: excelReview, blocked: excelUploadBlocked } : null };
}
async function storageFailure(error) {
  clearPair();
  engine.stopping = true; state.busy = false; state.previewComplete = false; state.phase = 'error'; state.error = error.message;
  excelExport = null; excelReview = null; excelUploadBlocked = false;
  observerVersion++;
  // A small checkpoint can replace an oversized workspace. Durable save
  // reservations remain in Journal; this recovery never clears that history.
  state.rows = [];
  state.stats = null;
  state.previewId = '';
}
function reviewChanged() {
  // Review values stay in this process until the workspace changes.
  observerVersion++;
}
// Send only a compact progress label to the app shell. No product or account data.
let lastSummary = '', visibleUntil = 0, heldPreview = '';
function publishSummary() {
  const {done, total} = state.progress || {};
  const stage = state.runLog?.paused ? 'Paused' : state.phase === 'applying' ? 'Updating' :
    state.phase === 'scanning' ? 'Scanning' : 'Checking';
  const summary = state.demo ? '' : state.busy ? stage + (total ? ' ' + (done || 0) + '/' + total : '…')
    : state.error ? 'Check status' : state.phase === 'stopped' ? 'Stopped'
    : state.runSummary ? (state.runSummary.failed || state.runSummary.uncertain || state.runSummary.pending ? 'Check results' : 'Complete')
    : state.stats ? state.rows.filter(row => readyExcelRow(row) && !row.plan.reconcile_reminder).length + ' ready' : '';
  if (summary !== lastSummary) {
    lastSummary = summary;
    process.stdout.write(JSON.stringify({summary}) + '\n');
  }
}

// Never overwrite manual work, exports, an open editor or unconfirmed results.
function holdsRefresh(w) {
  if (!w) return false;
  const {state:s} = w;
  return w.excelExport || w.excelReview || w.excelUploadBlocked ||
    s.runLog && (!s.runLog.ended || s.runSummary?.failed || s.runSummary?.uncertain || s.runSummary?.pending) ||
    s.previewId && (w.heldPreview === s.previewId || !s.automatic || s.rows.some(r => r.pending_key || hasPreparedDraft(r)));
}
export async function previewIfIdle(mode) {
  if (!['sla','ground'].includes(mode) || process.env.DATATRACE_HEADLESS !== 'true' ||
      !process.env.DATATRACE_USERNAME || !process.env.DATATRACE_PASSWORD ||
      busy() || state.demo || Date.now() < visibleUntil || holdsRefresh(workspace()) || holdsRefresh(other)) return 'held';
  await handle({type:'preview', clientVersion:BUILD, mode}, true);
  return 'started';
}

function activity(active, writing = false) {
  process.stdout.write(JSON.stringify({active, writing}) + '\n');
}

export async function restoreHistory(records) {
  assert(!busy(), 'Finish the active update before restoring.');
  await journal.import(records);
  clearPair();
  state = { ...initial(), revision: state.revision };
  engine.cache.clear();
  engine.runLog = null;
  await persist();
}

// One preview lease and one browser. Each authoritative queue is traversed
// once, with the existing per-mode eligibility rules and bounded reader pool.
// Publish both sets together so cancelled scans never expose partial plans.
async function previewBoth(force) {
  // Only a read can restart. Discard both partial queues and any cached detail.
  // Login still uses the original configured queue and sign-in checks.
  try { return await scanPair(force); }
  catch (error) {
    const renew = error.code === 'TV_SIGN_IN_REQUIRED' && process.env.DATATRACE_USERNAME && process.env.DATATRACE_PASSWORD;
    if (!renew && error.code !== 'TV_NETWORK_LOSS') throw error;
    engine.checkStop();
    state.progress = {done:0, total:0, label:'Reconnecting and refreshing both queues…'};
    await persist();
    await site.discardTab('queueTab');
    site.slaQueue = '';
    if (!renew) await new Promise(resolve => setTimeout(resolve, 1500));
    engine.checkStop();
    engine.cache.clear();
    return scanPair(false);
  }
}

async function scanPair(force) {
  const results = new Map();
  let account, generation;
  try {
    for (const mode of ['ground', 'sla']) {
      engine.checkStop();
      state.scanMode = mode;
      state.progress = { done: 0, total: 0, label: 'Reading queue timers…' };
      await persist();
      const tab = { ...initial(), mode, scanId: state.scanId, automatic: state.automatic,
        previewId: mode === state.mode ? state.previewId : crypto.randomUUID() };
      const rows = await engine.preview(mode, force && mode === 'sla', async patch => {
        engine.checkStop();
        if (patch.account) {
          account ??= patch.account;
          generation ??= session.generation;
          assert(account === patch.account && generation === session.generation, 'The TitleVision account or session changed. Refresh both queues.');
        }
        if (patch.stats) tab.stats = patch.stats;
        if (patch.progress) {
          state.progress = patch.progress;
          await persist();
        }
      });
      engine.checkStop();
      assert(account && tab.stats && generation === session.generation && session.connected, 'The TitleVision session changed. Reconnect and preview both queues.');
      if (mode === 'ground') {
        const receipts = keptReminders();
        for (const row of rows) restoreKeptReminder(row, account, receipts);
      }
      Object.assign(tab, { rows, account, phase:'ready', previewComplete:true, scannedAt:Date.now() });
      tab.stats.statusBreakdown = summarizeTaskStatuses(rows);
      results.set(mode, tab);
    }
    const active = results.get(state.mode), inactive = results.get(state.mode === 'sla' ? 'ground' : 'sla');
    inactive.revision = state.revision;
    other = { state: inactive, excelReview:null, excelExport:null, excelUploadBlocked:false, heldPreview:'' };
    Object.assign(state, active, { revision:state.revision, busy:true, phase:'scanning' });
  } finally {
    delete state.scanMode;
  }
}

async function run(kind, task) {
  assert(!state.busy, 'Another operation is running. Stop it or wait.');
  if (kind !== 'applying') state.approvalContext = null;
  engine.paused = false; engine.stopping = false; state.busy = true; state.phase = kind; state.error = '';

  try { await persist(); } catch (error) { state.approvalContext = null; await storageFailure(error); throw error; }
  activity(true, kind === 'applying');
  // The message is acknowledged immediately. Every result is checkpointed.
  void (async () => {
    try { await task(); state.phase = engine.stopping ? 'stopped' : 'ready'; if (kind === 'scanning') state.previewComplete = state.phase === 'ready'; }
    catch (e) { state.phase = e instanceof Stopped ? 'stopped' : 'error'; state.error = e.message || 'The operation could not finish.'; }
    finally {
      state.busy = false;
      if (kind === 'scanning' && state.phase !== 'ready') {
        clearPair();
        state.stats = null; state.rows = []; state.previewComplete = false;
        state.previewId = ''; state.scanId = '';
      }
      if (state.phase === 'stopped') state.automatic = false;
      // An approved, fully verified run consumes the review that held this scan.
      // Failed or partial batches retain the operator's work for inspection.
      if (kind === 'applying' && state.phase === 'ready' && state.runSummary?.total &&
          state.runSummary.filled === state.runSummary.total &&
          !state.rows.some(r => r.status === 'Proposed' || r.pending_key)) {
        heldPreview = '';
        state.automatic = true;
        if (other && !other.state.rows.some(r => r.candidate && r.status !== 'Already updated' && r.status !== 'Saved')) other.state.automatic = true;
      }
      const unresolved = r => !!r.pending_key || r.status === 'Needs review' || state.mode === 'ground' && r.trigger === 'initial' && !['Saved', 'Proposed'].includes(r.status);
      const covered = state.rows.filter(r => r.candidate && r.status === 'Already updated').length;
      if (state.phase === 'ready') state.progress = { ...(state.progress || {}), label: kind === 'checking' ? 'Save check finished. No new comment was submitted.' : kind === 'refreshing-order' ? 'Order refreshed. No update was submitted.' : ['applying', 'ground-running', 'orders-running'].includes(kind) ? state.runSummary ? `Finished · ${state.runSummary.filled} filled · ${state.runSummary.skipped} skipped · ${state.runSummary.failed} failed` : covered && !state.rows.some(r => r.status === 'Proposed' || unresolved(r) || r.status === 'Saved') ? `Check complete · ${covered} already covered · no update needed` : `Finished · ${state.rows.filter(r => r.status === 'Saved').length} saved · ${state.rows.filter(unresolved).length} need attention` : 'Preview complete. Review ready orders to update or use Excel.' };
      try { await persist(); } catch (error) { await storageFailure(error); }
      finally { activity(false); }
    }
  })();
  return state;
}
async function handle(message, automatic = false) {
  const { type } = message;
  if (!['state', 'compatibility', 'stop', 'pause', 'resume', 'history'].includes(type) && message.clientVersion !== BUILD) throw Object.assign(new Error('Pace was updated. Close and reopen the panel before starting another action.'), { code: UPDATE_REQUIRED });
  if (type === 'compatibility') return { busy: state.busy };
  if (type === 'state') {
    if (message.visible === true) visibleUntil = Date.now() + 5000;
    if (message.hold && message.hold === state.previewId) heldPreview = state.previewId;
    if (message.ifWorkerContext === workerContext && message.ifRevision === state.revision && message.ifObserverVersion === observerVersion) return { unchanged: true, revision: state.revision, busy: state.busy };
    return workspaceState();
  }
  if (type === 'pause' || type === 'resume') { assert(state.busy && state.runLog, 'No update run is active.'); engine.paused = type === 'pause'; state.runLog.paused = engine.paused; if (engine.runLog) engine.runLog.paused = engine.paused; await persist(); return state; }
  if (type === 'stop') { if (!state.busy) return workspaceState(); engine.stopping = true; state.progress = { ...state.progress, label: 'Stopping after the current read or save verification…' }; await persist(); return state; }
  if (type === 'history') return journal.all();
  if (type === 'preferences') return journal.settings.get('preferences').preferences || {};
  if (type === 'save-preferences') {
    assert(['light','dark','system'].includes(message.theme), 'Invalid theme.');
    journal.settings.set({ preferences: {theme: message.theme, compact: !!message.compact} });
    return true;
  }
  // Update notices use their own storage and never acquire the order-control
  // lock or persist/invalidate the workspace, workbook or approved values.
  if (type === 'updates-status') return releaseUpdates.status();
  if (type === 'updates-check') return releaseUpdates.check({ force: message.force === true });
  if (type === 'updates-configure') return releaseUpdates.configure(message.origin);
  if (type === 'updates-disable') return releaseUpdates.disable();
  if (type === 'updates-dismiss') return releaseUpdates.dismiss();
  if (type === 'updates-download') { const url = await releaseUpdates.download(); assert(!state.busy && !controlBusy, 'Finish the current operation before downloading an update.'); return { url }; }
  assert(!state.busy && !controlBusy, 'Wait for the current operation to finish.');
  controlBusy = true;
  try {
  if (['comment', 'reason', 'refresh-order', 'recheck'].includes(type)) assert(!excelReview && !excelUploadBlocked, 'An Excel review is pending. Finish it, or choose Use original drafts in Review updates before changing this workspace.');
  if (['connect', 'demo', 'exit-demo', 'preview', 'import'].includes(type)) {
    assert(!hasEdits(workspace()) && !hasEdits(other) || message.discardReviewed === true && message.discardRevision === state.revision && (!other || message.discardPreviewId === state.previewId && message.discardObserver === observerVersion), 'Prepared edits are waiting in Online or Ground. Review them or confirm refreshing both queues.');
  }
  if (type === 'release-preview') {
    assert(!state.demo && !state.runLog && !excelExport && !excelReview && !excelUploadBlocked &&
      !state.rows.some(row => row.pending_key || hasPreparedDraft(row)) && message.previewId === state.previewId,
      'Finish the current review or refresh the preview before resuming.');
    if (other) {
      assert(!other.heldPreview && !other.excelExport && !other.excelReview && !other.excelUploadBlocked &&
        !other.state.rows.some(row => row.pending_key || hasPreparedDraft(row)) &&
        !other.state.runSummary?.failed && !other.state.runSummary?.uncertain && !other.state.runSummary?.pending,
        'Finish the other queue’s review before resuming automatic previews.');
      other.state.automatic = true;
    }
    heldPreview = '';
    state.automatic = true;
    await persist();
    return state;
  }
  if (type === 'switch-mode') {
    assert(['sla','ground'].includes(message.mode), 'Select a workflow.');
    if (message.hold && message.hold === state.previewId) heldPreview = state.previewId;
    return switchWorkspace(message.mode);
  }
  if (type === 'connect') {
    const mode = message.mode === 'ground' ? 'ground' : message.mode === 'sla' ? 'sla' : state.mode;
    const account = await site.connect(); clearPair(); engine.cache.clear(); state = { ...initial(), mode, account, revision: state.revision }; await persist(); return state;
  }
  if (type === 'demo') { const demo = await demoState(message.mode); clearPair(); state = { ...initial(), ...demo, scannedAt: Date.now(), revision: state.revision }; await persist(); return state; }
  if (type === 'exit-demo') { state = { ...initial(), mode:state.mode, revision: state.revision }; await persist(); return state; }
  if (type === 'retry-run') {
    assert(state.previewId && state.runLog?.previewId === state.previewId, 'Start a fresh preview after restarting.');
    assert(message.confirmed === true && state.runLog?.id === message.runId, 'Choose the current run to retry.');
    const prior = structuredClone(state.runLog);
    const chosen = retryableRunRecords(prior, message.pending === true);
    assert(Array.isArray(message.ids) && sameExcelScope(message.ids, chosen.map(record => record.id)), 'The retry changed. Review the remaining products again.');
    assert(chosen.length, 'There are no matching orders to retry.');
    return run('applying', async () => {
      const retry = []; let freshRunId = '';
      try {
        for (const record of chosen) {
          const key = record.plan?.operation_key || record.pendingKey;
          const knownUnsent = record.mayHaveSubmitted === false && !record.pendingKey && !record.verificationPending && !record.queuePending;
          try {
            const records = await journal.all(), earlier = records.find(r => key && r.key === key);
            if (earlier?.status === 'submitting' && record.mayHaveSubmitted === false && !record.verificationPending && !record.queuePending) {
              await journal.record(earlier.key, 'not_submitted', 'Nothing was submitted. The durable pre-submit checkpoint was interrupted. Explicit retry requested.');
              earlier.status = 'not_submitted';
            }
            if (earlier && ['saved', 'submitting', 'uncertain'].includes(earlier.status)) {
              const checked = await engine.recheck(earlier.key);
              const synchronized = engine.runLog?.records.find(item => item.id === record.id && item.plan?.operation_key === earlier.key);
              if (synchronized?.saved_update) record.saved_update = structuredClone(synchronized.saved_update);
              record.queuePending = !!checked.queuePending; record.verificationPending = checked.verificationPending ?? !checked.verified;
              record.pendingKey = checked.verified && !checked.queuePending ? '' : earlier.key;
              if (checked.verified) { record.status = 'Updated'; record.reason = checked.detail || (checked.queuePending ? 'The exact reminder was verified; queue confirmation is pending. No duplicate was sent.' : 'Verified in TitleVision. No duplicate was sent.'); record.mayHaveSubmitted = false; continue; }
              record.reason = checked.detail || 'Save remains unconfirmed. Open the order to inspect it; no duplicate was sent.'; continue;
            }
            if (runOutcome(record) === 'uncertain' && earlier?.status !== 'not_submitted') { record.reason = 'This attempt needs a saved-result check before retrying. No duplicate was sent.'; record.verificationPending = true; record.pendingKey ||= key || ''; continue; }
            if (!record.plan?.order || prior.deadlinePolicy !== DEADLINE_POLICY && record.plan.policy !== DEADLINE_POLICY || record.plan.mode === 'ground' && !String(record.plan.order.eta_comment || '').trim() && record.plan.policy !== GROUND_BLANK_POLICY) { record.reason = 'Nothing was submitted. This previous review uses an older deadline policy or lacks its source snapshot. Run Preview orders again and approve the current dates.'; record.mayHaveSubmitted = false; continue; }
            retry.push({ id: record.id, order: record.plan.order, status: 'Proposed', plan: record.plan });
          } catch (error) {
            record.reason = knownUnsent ? 'Nothing was submitted. Could not check retry History: ' + error.message : 'Could not check this saved result: ' + error.message + ' No duplicate was sent.';
            if (knownUnsent) record.failure = 'storage';
            else { record.verificationPending = true; record.pendingKey ||= key || ''; }
          }
        }
        if (retry.length) {
          const previousRunId = engine.runLog?.id;
          try { await engine.apply(retry, retry.map(r => ({ id: r.id }))); }
          catch (error) {
            if (engine.runLog?.id === previousRunId) for (const row of retry) {
              const record = prior.records.find(item => item.id === row.id);
              record.reason = 'Nothing was submitted. The retry could not start: ' + error.message; record.mayHaveSubmitted = false;
            }
            throw error;
          }
          finally { if (engine.runLog?.id && engine.runLog.id !== previousRunId) freshRunId = engine.runLog.id; }
        }
      } finally {
        if (freshRunId && engine.runLog?.id === freshRunId) {
          const wanted = new Set(retry.map(row => row.id)), fresh = new Map(engine.runLog.records.filter(record => wanted.has(record.id)).map(record => [record.id, record]));
          prior.records = prior.records.map(record => fresh.has(record.id) ? { ...fresh.get(record.id), attempts: (record.attempts || 0) + (fresh.get(record.id).attempts || 0) } : record);
        }
        prior.ended = Date.now(); prior.paused = false; engine.runLog = prior; state.runLog = structuredClone(prior);
        state.resultRunId = prior.previewId === state.previewId ? prior.id : ''; state.resultPreviewId = prior.previewId || '';
        projectRunResults(); await engine.checkpoint();
      }
    });
  }
  if (type === 'preview') {
    assert(['ground', 'sla'].includes(message.mode), 'Select a workflow.');
    engine.runLog = null;
    clearPair();
    state = { ...initial(), revision: state.revision, mode: message.mode, automatic, scanId: crypto.randomUUID(), previewId: crypto.randomUUID() };
    return run('scanning', () => previewBoth(!!message.force));
  }
  if (type === 'ground-run' || type === 'orders-run') {
    throw new Error('Preview orders first, review the exact dates and comments, then choose Approve & update. Nothing was submitted.');
  }
  if (type === 'recheck') {
    assert(!state.demo && typeof message.key === 'string', 'Select a saved attempt to check.');
    return run('checking', async () => {
      // A recovered worker has durable History but no authenticated browser yet.
      await session.ensureLogin();
      await engine.recheck(message.key);
      // Resolve a previously interrupted run only after every item has a final outcome.
      if (engine.runLog && !engine.runLog.ended) {
        const counts = runCounts(engine.runLog);
        if (!counts.pending && !counts.uncertain) {
          engine.runLog.ended = Date.now();
          engine.runLog.paused = false;
          await engine.checkpoint();
        }
      }
    });
  }
  if (type === 'comment' || type === 'reason') {
    assert(message.previewId === state.previewId && message.revision === state.revision, 'This preview changed in another view. Reopen the order before preparing its comment.');
    assert(['ready', 'stopped'].includes(state.phase), 'Finish the run and refresh this order before editing its comment.');
    const row = state.rows.find(r => r.id === message.id);
    assert(row?.status === 'Proposed' && row.plan?.action === 'revision' && !row.pending_key, 'This order needs a fresh check or save confirmation before its comment can be changed.');
    assert(currentPlan(row.plan), 'The preview expired. Refresh this order first.');
    assert(state.demo || !blocked(await journal.all(), row.plan), 'An earlier attempt blocks this update. Check saved result in History.');
    const choice = type === 'reason' ? { type: message.reason === '' ? 'neutral' : 'template', reason: message.reason } : message.choice;
    row.plan = reviewComment(row.plan, choice, { reviewer: state.account }); row.detail = row.plan.reason_source;
    await persist(); return state;
  }
  if (type === 'refresh-order') {
    assert(!state.demo && message.previewId === state.previewId && message.revision === state.revision, 'The preview changed. Reopen the order and refresh it again.');
    const row = state.rows.find(r => r.id === message.id);
    assert(row && !row.pending_key && ['Needs review', 'Proposed', 'Not scanned'].includes(row.status), 'Use Check saved result for a pending attempt.');
    assert(!hasPreparedDraft(row) || message.discardReviewed === true && message.discardRevision === state.revision, 'Refreshing will replace this prepared comment. Reopen the order and confirm the refresh first.');
    state.progress = { done: 0, total: 1, label: 'Refreshing this order from TitleVision…' };
    return run('refreshing-order', async () => { await engine.refreshOrder(state.mode, row, state.account, state.rows); state.progress = { done: 1, total: 1 }; });
  }
  if (type === 'prepare-manual') {
    assert(!state.demo && completedWorkspace(), 'Finish a live preview before preparing a current-ETA correction.');
    assert(message.previewId === state.previewId && message.revision === state.revision, 'This preview changed. Reopen the current order before preparing its correction.');
    assert(!excelReview && !excelUploadBlocked, 'Finish the pending review, or explicitly choose Use original drafts before preparing another correction.');
    const row = state.rows.find(item => item.id === message.id);
    assert(row && !row.pending_key && !countOnlyExcelRow(row), 'Only an already-current, eligible ETA can be prepared for correction.');
    const prepared = await engine.prepareCorrection(state.mode, row, state.account, { recheck: !!row.plan?.reconcile_reminder, rows: state.rows });
    assert(message.previewId === state.previewId && message.revision === state.revision, 'This preview changed while the order was checked. Reopen it and try again.');
    prepared.manual_original = row.manual_original || { status: row.status, candidate: row.candidate, detail: row.detail, trigger: row.trigger };
    if (row.plan?.reconcile_reminder && row.plan.eta_review) prepared.correction_draft = correctionDraft(row.plan);
    state.rows = state.rows.map(item => item.id === row.id ? prepared : item);
    state.approvalContext = null; state.runSummary = null;
    await persist(); return workspaceState();
  }
  if (type === 'cancel-manual') {
    assert(completedWorkspace() && message.previewId === state.previewId && message.revision === state.revision, 'This preview changed. Reopen the prepared correction before cancelling.');
    assert(!excelReview && !excelUploadBlocked, 'This correction already belongs to a review. Cancel only the current unsaved text, or use the review controls.');
    const row = state.rows.find(item => item.id === message.id);
    const discard = row?.plan?.reconcile_reminder && message.discardReviewed === true && message.discardRevision === state.revision;
    assert(row?.status === 'Proposed' && row.plan?.action === 'correction' && !row.pending_key &&
      (discard || !hasPreparedDraft(row)), 'Confirm discarding the prepared correction before cancelling it.');
    const restored = { ...row, status: 'Already updated', ...row.manual_original, plan: null, manual_correction: false };
    delete restored.manual_original;
    delete restored.correction_draft;
    state.rows = state.rows.map(item => item.id === row.id ? restored : item);
    await persist(); return workspaceState();
  }
  if (type === 'keep-existing-eta') {
    assert(!state.demo && completedWorkspace() && message.previewId === state.previewId && message.revision === state.revision,
      'This preview changed. Reopen the reminder before keeping it.');
    assert(!excelReview && !excelUploadBlocked, 'Finish the open batch review first.');
    const row = state.rows.find(item => item.id === message.id);
    assert(row?.plan?.reconcile_reminder && !row.plan.comment_review && !row.correction_draft && !row.pending_key, 'Open the current reminder before keeping it.');
    const checked = await engine.prepareCorrection(state.mode, row, state.account, { recheck: true, rows: state.rows });
    assert(checked.reminder_review.id === row.reminder_review.id, 'The reminder changed. Reopen it to review the current ETA.');
    const receipt = { account: state.account, id: checked.reminder_review.id };
    journal.settings.set({ keptEtaReminders: [receipt, ...keptReminders().filter(record => record.account !== receipt.account || record.id !== receipt.id)].slice(0, 300) });
    state.rows = state.rows.map(item => item.id === row.id ? markReminderKept(checked) : item);
    await persist(); return workspaceState();
  }
  if (type === 'refresh-correction') {
    assert(!state.demo && completedWorkspace() && message.previewId === state.previewId && message.revision === state.revision,
      'This preview changed. Reopen the correction before refreshing it.');
    assert(!excelReview && !excelUploadBlocked, 'Finish the open batch review first.');
    const row = state.rows.find(item => item.id === message.id);
    assert(row?.plan?.reconcile_reminder && !row.pending_key, 'Reopen the correction before refreshing its reminder.');
    return await refreshReminderCorrection(row);
  }
  if (type === 'draft-eta') {
    assert(completedWorkspace() && message.previewId === state.previewId && message.revision === state.revision,
      'This preview changed. Reopen the product before saving its draft.');
    assert(!excelReview && !excelUploadBlocked, 'Finish the open batch review before editing a separate product.');
    const row = state.rows.find(item => item.id === message.id);
    assert(readyExcelRow(row) && row.plan.account === state.account, 'This product needs a fresh preview.');
    assert(!blocked(await journal.all(), row.plan), 'An earlier attempt blocks this update. Check History.');
    assert(message.revision === state.revision && readyExcelRow(row), 'This preview changed. Reopen the draft.');
    row.plan = reviewETA(row.plan, message, {reviewer: state.account, source: 'manual'});
    delete row.correction_draft;
    state.approvalContext = null;
    await persist();
    return workspaceState();
  }
  if (type === 'review-comment' || type === 'review-values') {
    assert(completedWorkspace(), 'Finish this preview before editing its updates.');
    const ids = excelScope(message), wanted = new Set(ids || []);
    const changes = type === 'review-comment' ? [{ id: message.id, date: message.date, time: message.time, comment: message.comment }] : message.changes;
    assert(ids && Array.isArray(changes) && changes.length > 0 && changes.length <= ids.length && new Set(changes.map(c => c.id)).size === changes.length && changes.every(c => wanted.has(c.id)), 'Open the selected updates before editing.');
    assert(!excelUploadBlocked, 'Correct the last upload or choose Use original drafts before editing.');
    assert((message.reviewId ?? null) === (excelReview?.reviewId ?? null), 'This review changed in another view. Reopen it.');
    if (excelReview) assert(sameExcelScope(excelReview.scopeIds, ids), 'Keep the same selected batch while editing.');
    const selectedRows = state.rows.filter(row => wanted.has(row.id)), rowMap = new Map(selectedRows.map(row => [row.id, row]));
    assert(selectedRows.length === ids.length && selectedRows.every(readyExcelRow), 'An order is no longer ready. Preview again.');
    const previousReview = excelReview, history = await journal.all();
    assert(state.demo || changes.every(c => !blocked(history, rowMap.get(c.id).plan)), 'An earlier attempt blocks this update. Check History.');
    assert(message.revision === state.revision && excelReview === previousReview, 'This review changed. Reopen it.');
    const nextState = { ...state, revision: state.revision + 1, approvalContext: null };
    const nextExport = { ...createPreviewWorkbook({ rows: [...selectedRows, ...state.rows.filter(countOnlyExcelRow).map(row => ({ ...row, status_count_only: true }))], account: state.account, mode: state.mode, previewId: state.previewId, revision: nextState.revision }), scopeIds: ids, inlineReviewed: true };
    const prior = new Map(previousReview?.entries.map(e => [e.id, e]) || []), edits = new Map(changes.map(c => [c.id, c]));
    const values = nextExport.entries.filter(e => e.editable).map(base => {
      const value = { ...base, ...prior.get(base.id) }, change = edits.get(base.id);
      if (change) for (const key of ['date', 'time', 'comment']) if (change[key] !== undefined) value[key] = change[key];
      reviewETA(rowMap.get(base.id).plan, value, { reviewer: state.account, source: 'manual' });
      return value;
    });
    assert(values.length === ids.length, 'The selected review changed. Reopen it.');
    setWorkbookValues(nextExport, values);
    const checked = validateWorkbook(nextExport, { sheets: nextExport.sheets.map(sheet => ({ name: sheet.name, rows: [sheet.headers, ...sheet.rows] })) });
    assert(checked.valid, checked.errors.map(e => e.message).join(' '));
    if (previousReview?.partial) { checked.entries = checked.entries.filter(e => prior.has(e.id)); checked.changes = checked.changes.filter(e => prior.has(e.id)); checked.errors = previousReview.errors; checked.partial = true; }
    checked.entries.forEach(e => { e.source = edits.has(e.id) ? 'manual' : prior.get(e.id)?.source || 'draft'; });
    const nextReview = { ...checked, reviewId: crypto.randomUUID(), previewId: state.previewId, revision: nextState.revision, scopeIds: ids, filename: previousReview?.filename || 'Edited in Pace' };
    reviewChanged();
    state = nextState; excelExport = nextExport; excelReview = nextReview; excelUploadBlocked = false; observerVersion++;
    return workspaceState();
  }
  if (type === 'excel-export') {
    if (message.readOnly === true) {
      assert(completedWorkspace(), 'Finish the scan before downloading its results.');
      assert(message.ids === undefined && message.previewId === state.previewId && message.revision === state.revision, 'This scan changed. Reopen Review & download for the current results.');
      return { model: createPreviewWorkbook({ rows: state.rows, account: state.account, mode: state.mode, previewId: state.previewId, revision: state.revision, readOnly: true }) };
    }
    assert(completedWorkspace(), 'Finish the scan or update run before downloading editable Excel.');
    const scopeIds = excelScope(message), selectedRows = scopeIds === null ? state.rows : state.rows.filter(row => scopeIds.includes(row.id));
    if (scopeIds !== null) assert(selectedRows.length === scopeIds.length && selectedRows.every(readyExcelRow), 'One or more selected orders are no longer ready. Refresh the preview and review the ready updates again.');
    else assert(selectedRows.filter(r => r.status === 'Proposed' && r.plan && !r.plan.reconcile_reminder).every(r => currentPlan(r.plan)), 'This preview expired. Run Preview only again before downloading.');
    assert(scopeIds === null || !selectedRows.some(row => row.plan?.reconcile_reminder), 'Review this correction on its own in Tracker.');
    if (!excelExport || excelExport.meta.previewId !== state.previewId || String(excelExport.meta.revision) !== String(state.revision) || !sameExcelScope(excelExport.scopeIds, scopeIds)) {
      // Suspended orders remain visible as read-only context, never part of the
      // selected batch or the editable entries returned by workbook validation.
      const exportRows = scopeIds === null ? selectedRows : [...selectedRows, ...state.rows.filter(countOnlyExcelRow).map(row => ({ ...row, status_count_only: true, task_status_group: 'workflow_suspended' }))];
      const model = createPreviewWorkbook({ rows: exportRows, account: state.account, mode: state.mode, previewId: state.previewId, revision: state.revision });
      if (scopeIds !== null) assert(model.entries.filter(entry => entry.editable).length === scopeIds.length && model.entries.every(entry => entry.editable ? scopeIds.includes(entry.id) : entry.suspended), 'The selected review changed. Refresh the preview before downloading.');
      const nextExport = { ...model, scopeIds };
      const needsReplacement = !!excelReview || excelUploadBlocked;
      reviewChanged();
      excelExport = nextExport; excelReview = null; excelUploadBlocked = needsReplacement; observerVersion++;
    }
    return { model: excelExport };
  }
  if (type === 'excel-reset') {
    assert(message.previewId === state.previewId && message.revision === state.revision, 'This review changed. Reopen it before returning to the original drafts.');
    excelReview = null; excelUploadBlocked = false;
    excelExport = null;
    reviewChanged();
    return workspaceState();
  }
  if (type === 'excel-upload-start') {
    assert(completedWorkspace() && excelExport, 'Download Excel from this review before uploading a revision.');
    assert(message.previewId === state.previewId && message.revision === state.revision && excelExport.meta.previewId === state.previewId && String(excelExport.meta.revision) === String(state.revision), 'The preview changed. Download this review again.');
    assert(sameExcelScope(excelExport.scopeIds, excelScope(message)), 'The selected updates changed. Download this review again.');
    // Persist before decoding the file in the panel: malformed replacements
    // must not resurrect an earlier approval after a panel/worker restart.
    excelReview = null; excelUploadBlocked = true;
    reviewChanged();
    return workspaceState();
  }
  if (type === 'excel-review') {
    assert(completedWorkspace() && excelExport, 'Download Excel from this completed review before uploading a revision.');
    assert(message.previewId === state.previewId && message.revision === state.revision && excelExport.meta.previewId === state.previewId && String(excelExport.meta.revision) === String(state.revision), 'The preview changed. Download a fresh workbook and review it again.');
    const scopeIds = excelScope(message), scope = scopeIds === null ? null : new Set(scopeIds);
    assert(sameExcelScope(excelExport.scopeIds, scopeIds), 'The selected updates changed. Download this review again before uploading Excel.');
    // An old view cannot revoke a newer inline review. A replacement belonging
    // to this current scope still invalidates approval until validation passes.
    const previousReview = excelReview;
    excelReview = null; excelUploadBlocked = true; reviewChanged();
    assert(typeof message.filename === 'string' && /\.xlsx$/i.test(message.filename), 'Choose a Pace .xlsx workbook.');
    assert(message.workbook && JSON.stringify(message.workbook).length <= EXCEL_LIMITS.totalCharacters * 2, 'This workbook exceeds the upload limit.');
    const result = validateWorkbook(excelExport, message.workbook);
    const response = { ...result, reviewId: result.valid ? crypto.randomUUID() : '', previewId: state.previewId, revision: state.revision, scopeIds, filename: message.filename };
    if (result.valid) {
      if (scopeIds !== null) assert(result.entries.length > 0 && result.entries.every(entry => scope.has(entry.id)) && new Set(result.entries.map(entry => entry.id)).size === result.entries.length, 'The selected review changed. Download a fresh workbook.');
      const rowMap = new Map(state.rows.map(row => [row.id, row])), prior = new Map(previousReview?.entries.map(e => [e.id, e]) || []);
      const rejected = new Set();
      for (const entry of result.entries) {
        const row = rowMap.get(entry.id);
        assert(readyExcelRow(row) && (scope === null || scope.has(entry.id)), `Order ${entry.number} is no longer ready. Run a fresh preview.`);
        const previous = prior.get(entry.id);
        if (previous?.source === 'manual' && previous.comment === entry.comment) entry.source = 'manual';
        try { reviewETA(row.plan, entry, { reviewer: state.account, source: entry.source }); }
        catch (error) { rejected.add(entry.id); response.errors.push({ sheet: 'Orders', order: entry.number, message: error.message }); }
      }
      if (rejected.size) {
        response.entries = result.entries.filter(entry => !rejected.has(entry.id));
        response.changes = result.changes.filter(entry => !rejected.has(entry.id));
        response.counts = { ...result.counts, changed: response.changes.length, unchanged: response.entries.length - response.changes.length };
        response.partial = true; response.valid = response.entries.length > 0;
      }
      if (!response.valid) { response.reviewId = ''; return response; }
      setWorkbookValues(excelExport, response.entries);
      reviewChanged();
      excelReview = response; excelUploadBlocked = false; observerVersion++;
    }
    return response;
  }
  if (type === 'excel-apply') {
    assert(!state.demo && message.confirmed === true, 'Confirm a live Excel review before saving. Demo workbooks never submit updates.');
    assert(completedWorkspace() && excelReview?.valid && excelReview.reviewId === message.reviewId, 'Upload and review this workbook again before saving.');
    assert(message.previewId === state.previewId && message.revision === state.revision && excelReview.previewId === state.previewId && excelReview.revision === state.revision, 'The preview changed. Download and review a fresh workbook.');
    assert(excelExport && sameExcelScope(excelReview.scopeIds, excelExport.scopeIds), 'The selected updates changed. Download and review this batch again.');
    const approvedReview = excelReview, entries = approvedReview.entries, records = await journal.all(), updates = new Map();
    assert(excelReview === approvedReview && message.revision === state.revision, 'The preview changed while checking History. Review this workbook again.');
    assert(entries.length > 0, 'This workbook contains no ready updates.');
    const rowMap = new Map(state.rows.map(row => [row.id, row])), scope = approvedReview.scopeIds == null ? null : new Set(approvedReview.scopeIds);
    for (const entry of entries) {
      const row = rowMap.get(entry.id);
      assert(readyExcelRow(row) && (scope === null || scope.has(entry.id)), `Order ${entry.number} is no longer ready. Run a fresh preview.`);
      assert(!blocked(records, row.plan), `An earlier attempt blocks ${entry.number}. Check its saved result in History.`);
      updates.set(entry.id, reviewETA(row.plan, entry, { reviewer: state.account, source: entry.source }));
    }
    const context = approvalContext(message, entries.map(entry => entry.id));
    state.rows = state.rows.map(row => updates.has(row.id) ? { ...row, plan: updates.get(row.id) } : row);
    state.approvalContext = context;
    state.previewComplete = false; state.runSummary = null;
    state.progress = { done: 0, total: entries.length, label: 'Rechecking statuses and filling reviewed comments…' };
    return run('applying', () => engine.apply(state.rows, entries.map(entry => ({ id: entry.id }))));
  }
  if (type === 'apply') {
    assert(!excelReview && !excelUploadBlocked, 'An Excel review is pending. Approve the uploaded comments, or explicitly choose Use original drafts before saving.');
    assert(!state.demo && message.confirmed === true && message.previewId === state.previewId, 'Review and confirm a current live preview first.');
    assert(message.revision === state.revision, 'This batch changed in another view. Close this review and review it again.');
    assert(['ready', 'stopped'].includes(state.phase), 'Preview again before applying this batch.');
    assert(Array.isArray(message.approved) && message.approved.every(entry => entry && typeof entry.id === 'string' && Object.keys(entry).every(key => key === 'id')), 'Approve only the current prepared updates.');
    const ids = message.approved.map(entry => entry.id), context = approvalContext(message, ids);
    const resolution = state.rows.find(row => ids.includes(row.id) && row.plan?.reconcile_reminder);
    if (resolution) {
      assert(ids.length === 1 && resolution.plan.comment_review && resolution.plan.eta_review && !resolution.correction_draft, 'Review this correction on its own in Tracker.');
      const checked = await refreshReminderCorrection(resolution);
      if (checked.refreshedCorrection) return checked;
    }
    state.approvalContext = context;
    state.previewComplete = false; state.runSummary = null;
    state.progress = { done: 0, total: Array.isArray(message.approved) ? message.approved.length : 0, label: 'Rechecking selected updates before saving…' };
    return run('applying', () => engine.apply(state.rows, message.approved));
  }
  if (type === 'import') {
    assert(typeof message.text === 'string' && message.text.length <= 20000000, 'History import exceeds 20 MB.');
    const records = await readImport(message.text, message.filename), count = await journal.import(records); engine.cache.clear();
    clearPair();
    state = { ...initial(), revision: state.revision, account: state.account }; await persist(); return { count, state };
  }
  if (type === 'open-order') return session.open(orderURL(message.url));
  if (type === 'open-site') return session.open(BASE);
  throw new Error('This action is unavailable. Restart Pace and try again.');
  } catch (error) { if (error.code === 'PACE_STORAGE_UNAVAILABLE' && !state.busy) await storageFailure(error); throw error; }
  finally { controlBusy = false; }
}

export function close() { journal.db.close(); }

export function busy() {
  return state.busy || controlBusy;
}

export async function dispatch(message) {
  try {
    if (message.approvalRequestId && message.approvalRequestId === state.approvalContext?.requestId &&
        ['apply', 'excel-apply'].includes(message.type)) {
      return { ok: true, build: BUILD, protocol: PROTOCOL, data: versionedResponse(workspaceState()) };
    }
    if (['apply', 'excel-apply', 'retry-run'].includes(message.type)) {
      assert(writesEnabled, 'Live updates are disabled in this workspace.');
      assert(session.connected && site.generation === session.generation, 'The TitleVision session changed. Reconnect and preview again.');
    }
    const data = await handle(message);
    return { ok: true, build: BUILD, protocol: PROTOCOL, data: versionedResponse(data) };
  } catch (error) {
    return { ok: false, build: BUILD, protocol: PROTOCOL, code: error.code, error: error.message };
  }
}
