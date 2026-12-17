import { createRun, runCounts, FillError } from './run-records.js';
import { Review, assert, clean, equal, stable, stableOrder, wallISO, queueState, queueEligibility, makePlan, makeCorrectionPlan, currentPlan, unchangedPlan, commentFor, commentSelection, reviewComment, reviewExcelComment, reviewETA, confirmedSaved, savedCommentEvidence, savedUpdate } from './rules.js';
import { blocked } from './journal.js';
import { etaSubmission } from './eta.js';
import { checkProductPolicy, checkPlanProducts } from './rules.js';
import { observeETA, etaDiffers, etaEvidence } from './eta-result.js';
import { classifyTaskStatus, canProcessTaskStatus, statusRestriction, summarizeTaskStatuses } from './status.js';
// A preview uses one immutable History snapshot. Narrow each lookup to the
// same identities blocked() already checks, retaining the original record order.
// Reservations and saves still use the Journal's fresh transactional checks.
function previewHistory(records, account) {
  const indexes = Object.fromEntries(['key', 'order_key', 'order_url', 'legacy_identity'].map(key => [key, new Map()]));
  const pendingKeys = new Map(), pendingRows = new Map();
  records.forEach((record, index) => {
    for (const [field, values] of Object.entries(indexes)) { const key = record[field]; if (!values.has(key)) values.set(key, []); values.get(key).push(index); }
    if ((!record.account || record.account === account) && (['submitting', 'uncertain'].includes(record.status) || record.status === 'saved' && (record.queuePending || record.verificationPending))) {
      if (!pendingKeys.has(record.order_key)) pendingKeys.set(record.order_key, { record, index });
      const key = stable([record.order_url, record.product, record.arrival]);
      if (!pendingRows.has(key)) pendingRows.set(key, { record, index });
    }
  });
  return {
    pendingFor(order) {
      const a = pendingKeys.get(order.key), b = pendingRows.get(stable([order.url, order.product, order.arrival]));
      return (!b || a && a.index <= b.index ? a : b)?.record;
    },
    blockedFor(plan) {
      const identity = `${plan.order.number}|${plan.workflow.product}|${plan.order.arrival}`;
      const entries = new Set([...(indexes.key.get(plan.operation_key) || []), ...(indexes.order_key.get(plan.order.key) || []), ...(indexes.order_url.get(plan.order.url) || []), ...(indexes.legacy_identity.get(identity) || [])]);
      return blocked([...entries].sort((a, b) => a - b).map(index => records[index]), plan);
    }
  };
}
export class Stopped extends Error { constructor() { super('Stopped. Completed reads and verified saves are retained.'); } }
export class Engine {
  constructor(site, journal, emit = async () => {}, now = () => Date.now()) { this.site = site; this.journal = journal; this.emit = emit; this.now = now; this.cache = new Map(); this.stopping = false; site.checkStop = () => this.checkStop(); }
  checkStop() { if (this.stopping) throw new Stopped(); }
  async boundary() { this.checkStop(); while (this.paused) { await new Promise(resolve => setTimeout(resolve, 150)); this.checkStop(); } }
  async checkpoint() { await this.emit({ runLog: structuredClone(this.runLog), runSummary: runCounts(this.runLog) }); }
  async fillGround() { return this.updateDue('ground'); }
  async updateDue(mode) {
    const rows = await this.preview(mode, true), account = this.previewAccount; this.checkStop();
    const reconciledOrders = new Set();
    for (const row of rows.filter(r => r.pending_key)) {
      this.checkStop();
      try {
        const checked = await this.recheck(row.pending_key);
        if (checked.verified && !checked.queuePending && !checked.verificationPending) {
          row.status = 'Saved'; row.pending_key = ''; row.plan = null;
          reconciledOrders.add(row.order.url);
        }
      }
      catch (e) {
        if (e instanceof Stopped) throw e;
        await this.emit({ result: { id: row.id, status: 'Needs review', detail: 'Could not confirm the earlier save: ' + e.message, pending_key: row.pending_key } });
      }
    }
    // Confirming an earlier save releases sibling products on the same order.
    // Refresh only those qualifying rows; never replay the confirmed write.
    for (const row of rows.filter(r => r.candidate && r.status === 'Needs review' && !r.pending_key && reconciledOrders.has(r.order.url))) {
      this.checkStop(); Object.assign(row, await this.refreshOrder(mode, row, account, rows));
    }
    const approved = rows.filter(r => r.status === 'Proposed' && r.plan?.auto_ready).map(r => ({ id: r.id }));
    if (approved.length) await this.apply(rows, approved);
  }
  async preview(mode, force = false, emit = this.emit) {
    const started = this.now(); this.checkStop(); if (force) this.cache.clear();
    // Keep the preview lease until both independent reads have settled. A
    // History failure must not leave navigation running after the worker becomes
    // idle and permits another action to reuse the same queue tab.
    const [queueRead, historyRead] = await Promise.allSettled([this.site.queue(mode, false, true), this.journal.all()]);
    if (queueRead.status === 'rejected') throw queueRead.reason;
    if (historyRead.status === 'rejected') throw historyRead.reason;
    const { account, orders: scannedOrders, rawTotal } = queueRead.value, records = historyRead.value;
    const orders = scannedOrders.filter(o => clean(o.mode).toLowerCase() === (mode === 'ground' ? 'ground' : 'online'));
    this.previewAccount = account;
    const { pendingFor, blockedFor } = previewHistory(records, account);
    const ordersByURL = new Map(), signatures = new Map();
    for (const order of orders) { if (!ordersByURL.has(order.url)) ordersByURL.set(order.url, []); ordersByURL.get(order.url).push(order); }
    const signatureFor = order => {
      if (!signatures.has(order.url)) signatures.set(order.url, stable(ordersByURL.get(order.url).map(o => [stableOrder(o), queueState(o.sla_expiration), o.sla_red])));
      return signatures.get(order.url);
    };
    const groups = new Map(); for (const o of orders) { if (!groups.has(o.key)) groups.set(o.key, []); groups.get(o.key).push(o); }
    const rows = [...groups].map(([id, items]) => ({ id, scanned_at: started, order: items[0], raw: items, count: items.length, red: items.some(o => o.sla_red), red_timer: items.some(o => o.sla_red || o.eta_red || queueState(o.sla_expiration) === 'expired' || queueState(o.eta_due) === 'expired'), status: 'Not scanned', detail: 'Waiting to inspect this product.', plan: null }));
    // Determine scope directly from queue cells. Unrelated rows are coverage
    // only: they never enter the detail loop or its progress denominator.
    for (const row of rows) {
      const statuses = row.raw.map(o => ({ ...classifyTaskStatus(o.task_status), process: canProcessTaskStatus(o.task_status, mode, !clean(o.eta_comment)) })), status = statuses.find(s => s.countOnly) || statuses.find(s => !s.process) || statuses[0];
      row.task_status_group = status.key;
      row.status_count_only = status.countOnly && (row.red_timer || row.raw.some(o => queueEligibility(mode, { ...o, task_status: 'Available' }, started).candidate));
      const scopes = row.raw.map(o => queueEligibility(mode, o, started)), scope = scopes.find(s => s.candidate) || scopes[0];
      const pending = status.process && scope.kind !== 'product_paused' && row.raw.some(o => pendingFor(o));
      row.candidate = status.process && (scope.candidate || pending); row.trigger = pending && !scope.candidate ? 'pending' : scope.kind;
      if (pending && !scope.candidate) row.detail = 'Checking an earlier save that moved outside the due window.';
      if (!row.candidate) { row.status = scope.kind === 'covered' ? 'Already updated' : 'Excluded'; row.detail = scope.detail; }
      if (!status.process) { row.status = 'Excluded'; row.detail = statusRestriction(row.raw.find(o => classifyTaskStatus(o.task_status).key === status.key).task_status); }
    }
    const candidates = rows.filter(r => r.candidate);
    const stats = { rawTotal, total: rows.length, candidates: candidates.length, initial: candidates.filter(r => r.trigger === 'initial').length, overdue: candidates.filter(r => r.trigger === 'overdue').length, soon: candidates.filter(r => r.trigger === 'soon').length, untouched: rows.length - candidates.length, rawRed: orders.filter(o => o.sla_red).length, countdownOnly: orders.filter(o => !o.sla_red && queueState(o.sla_expiration) === 'expired').length, opened: 0, reused: 0, seconds: 0 };
    stats.scopeTotal = orders.length; stats.otherModeTotal = rawTotal - orders.length;
    stats.statusBreakdown = summarizeTaskStatuses(rows);
    await emit({ account, rows, stats, progress: { done: 0, total: candidates.length, label: mode === 'sla' ? `Found ${stats.overdue} overdue and ${stats.soon} due within 2 hours.` : `Found ${stats.initial} blank comments and ${stats.overdue} overdue ETAs.` } });
    const details = new Map(), failures = new Map(), proposed = new Map(); let proposedCount = 0;
    const detailKey = order => stable([account, order.url, order.number, mode]);
    const jobsByKey = new Map();
    // Establish eligibility before opening either preview reader. Rows requiring
    // confirmation, disagreeing duplicates and forbidden task statuses stay in
    // the serial result loop without an extra page request.
    if (typeof this.site.previewReaders === 'function') for (const row of candidates) {
      const order = row.order;
      if (order.issue || pendingFor(order) || !canProcessTaskStatus(order.task_status, mode, !clean(order.eta_comment)) || !row.raw.every(item => equal(stableOrder(item), stableOrder(order)))) continue;
      const key = detailKey(order); if (!jobsByKey.has(key)) jobsByKey.set(key, { key, order });
    }
    const readerPool = jobsByKey.size > 1 ? this.site.previewReaders(2) : null;
    const jobs = [...jobsByKey.values()], activeJobs = new Set(), startedJobs = new Set(); let nextJob = 0;
    const prefetch = () => {
      while (readerPool && activeJobs.size < readerPool.concurrency && nextJob < jobs.length && !this.stopping) {
        const job = jobs[nextJob++]; activeJobs.add(job); startedJobs.add(job);
        job.promise = (async () => {
          try {
            this.checkStop(); const signature = signatureFor(job.order), cached = this.cache.get(job.key);
            if (mode === 'sla' && cached && this.now() >= cached.at && this.now() - cached.at < 120000 && signature === cached.signature) { stats.reused++; return { detail: cached }; }
            stats.opened++; const at = this.now(), snapshot = await readerPool.inspect(job.order, account, mode), detail = { snapshot, at, signature };
            if (mode === 'sla') this.cache.set(job.key, detail);
            if (this.cache.size > 128) this.cache.delete(this.cache.keys().next().value);
            return { detail };
          } catch (error) { return { error }; }
        })();
      }
    };
    try {
    prefetch();
    for (let i = 0; i < candidates.length; i++) {
      this.checkStop(); const row = candidates[i], order = row.order;
      try {
        assert(!order.issue, order.issue);
        assert(row.raw.every(o => equal(stableOrder(o), stableOrder(order))), 'Duplicate queue rows disagree. Review this product.');
        const pending = pendingFor(order);
        if (pending) {
          row.pending_key = pending.key;
          // Keep a confirmed reminder receipt across previews. Queue acceptance
          // can lag the reminder (including TitleVision's ETAReview workflow);
          // losing this evidence makes a saved update look safe to retry.
          if ((pending.status === 'saved' || pending.eta_observation) && Number.isFinite(pending.eta) && typeof pending.comment === 'string') {
            row.saved_update = { key: pending.key, eta: pending.eta, comment: pending.comment,
              queuePending: !!pending.queuePending, verificationPending: !!pending.verificationPending, ...etaEvidence(pending) };
            throw new Review(pending.detail || 'The reminder was saved. Queue confirmation is pending. Use Check saved result; do not submit again.', pending.status === 'saved' ? 'Saved' : 'Needs review');
          }
          throw new Review('An earlier save needs confirmation. It will not be submitted again.');
        }
        if (!canProcessTaskStatus(order.task_status, mode, !clean(order.eta_comment))) throw new Review(statusRestriction(order.task_status), 'Excluded');
        const k = detailKey(order);
        assert(!failures.has(k), failures.get(k));
        const signature = signatureFor(order);
        if (!details.has(k)) {
          if (readerPool) {
            const job = jobsByKey.get(k); assert(job?.promise, 'The preview read could not be scheduled. Preview again.');
            const loaded = await job.promise; activeJobs.delete(job); prefetch();
            if (loaded.error) { if (!(loaded.error instanceof Stopped)) failures.set(k, loaded.error.message); throw loaded.error; }
            details.set(k, loaded.detail);
          } else {
          const cached = this.cache.get(k);
          if (mode === 'sla' && cached && this.now() >= cached.at && this.now() - cached.at < 120000 && signature === cached.signature) { details.set(k, cached); stats.reused++; }
          else {
            stats.opened++; const at = this.now();
            try { const snapshot = await this.site.inspect(order, account, mode), detail = { snapshot, at, signature }; details.set(k, detail); if (mode === 'sla') this.cache.set(k, detail); }
            catch (e) { failures.set(k, e.message); throw e; }
            if (this.cache.size > 128) this.cache.delete(this.cache.keys().next().value);
          }
          }
        }
        const { snapshot, at } = details.get(k);
        const plan = await makePlan(mode, order, snapshot, account, this.now(), started); plan.scan_started_at = started; plan.scanned_at = at;
        const destination = stable([order.url, plan.related]);
        row.matched_related = plan.related;
        if (proposed.has(destination)) {
          const prior = proposed.get(destination), detail = 'Multiple queue rows identify this same product. Review the duplicate tasks before updating it.';
          if (prior.status === 'Proposed' && prior.plan) proposedCount--;
          prior.status = 'Needs review'; prior.plan = null; prior.detail = detail;
          await emit({ row: prior }); throw new Review(detail);
        }
        proposed.set(destination, row);
        assert(!blockedFor(plan), 'This product ETA has already been attempted. Check history.');
        row.plan = plan; row.status = plan.auto_ready ? 'Proposed' : 'Needs review';
        if (row.status === 'Proposed') proposedCount++;
        row.detail = plan.action === 'initial' ? 'Initial ETA on the matching product, at 5 PM Eastern.' : plan.reason_source;
      } catch (e) {
        if (e instanceof Stopped || ['TV_SIGN_IN_REQUIRED','TV_NETWORK_LOSS'].includes(e.code)) throw e;
        row.status = e.outcome || 'Needs review'; row.detail = e.message || 'This order could not be read.';
        if (e.reminder_review) row.reminder_review = e.reminder_review;
      }
      stats.seconds = Math.round((this.now() - started) / 100) / 10;
      stats.statusBreakdown.willUpdate = proposedCount;
      await emit({ row, stats, progress: { done: i + 1, total: candidates.length, label: 'Checked ' + order.number } });
    }
    return rows;
    } finally {
      if (readerPool) { await Promise.allSettled([...startedJobs].map(job => job.promise)); await readerPool.close(); }
    }
  }
  async apply(rows, approved) {
    assert(!this.applying, 'Another update batch is already running. Wait for it to finish.');
    this.applying = true;
    try { return await this.#applyBatch(rows, approved); }
    finally { this.applying = false; }
  }
  async #applyBatch(rows, approved) {
    this.cache.clear();
    assert(Array.isArray(approved) && approved.length > 0 && approved.length <= rows.length, 'Select at least one proposed update.');
    const unique = new Set(approved.map(a => a.id)); assert(unique.size === approved.length, 'Duplicate batch selection.');
    // Approval names only worker-owned plans. Wording is changed through the
    // revision-bound comment action, never smuggled into the submit request.
    const rowMap = new Map(rows.map(row => [row.id, row]));
    const plans = approved.map(a => {
      assert(a && typeof a.id === 'string' && Object.keys(a).every(k => k === 'id'), 'Approve only the prepared update. Edit comments before final review.');
      const row = rowMap.get(a.id); assert(row?.plan && row.status === 'Proposed' && !row.pending_key, 'An approved row is no longer eligible. Refresh this order.');
      const plan = structuredClone(row.plan);
      assert(plan.action !== 'correction' || ['manual', 'excel'].includes(plan.comment_review?.type) && (clean(plan.comment) !== clean(plan.correction_original_comment) || plan.eta_review && plan.target !== plan.eta_review.baseline_target), 'Edit and review the current ETA before approving a correction.');
      if (plan.eta_review) reviewETA(plan, { ...plan.eta_review, comment: plan.comment }, { reviewer: plan.eta_review.by, now: this.now(), source: plan.eta_review.source });
      const checked = plan.comment_review?.type === 'excel' ? reviewExcelComment(plan, plan.comment_review.note, { reviewer: plan.comment_review.by, now: this.now() }).comment : plan.comment_review ? reviewComment(plan, commentSelection(plan), { reviewer: plan.comment_review.by, now: this.now() }).comment : commentFor(plan);
      assert(plan.comment === checked, 'The prepared comment changed. Review it again.'); return plan;
    });
    // Products on one order share a reminder table. Only exact, verified saves
    // from this batch may extend a later product's approved baseline; external
    // changes, uncertain writes and changes to that product still invalidate it.
    const verifiedByOrder = new Map();
    this.runLog = createRun(plans, this.now()); await this.checkpoint();
    const runSummary = runCounts(this.runLog);
    let batchError;
    try {
    for (const [i, plan] of plans.entries()) {
      await this.boundary(); let live;
      const record = this.runLog.records[i];
      Object.assign(record, { status: 'In progress', attempts: 1, attemptId: crypto.randomUUID(), started: this.now() });
      let stepStarted = Date.now();
      const step = async name => { if (record.step !== 'Waiting') record.timings[record.step] = (record.timings[record.step] || 0) + Date.now() - stepStarted; record.step = name; stepStarted = Date.now(); await this.checkpoint(); };
      this.site.onStep = async message => { if (record.status !== 'In progress' || message.attemptId !== record.attemptId || message.productKey !== record.id || message.orderNo !== record.orderNo) return; record.attempts = Math.max(record.attempts, message.attempts || 1); await step(message.step); };
      let hasResult = false;
      await step('Opening order');
      const result = async (status, detail, pending_key = '', saved_update = null, taskStatus = undefined) => {
        record.timings[record.step] = (record.timings[record.step] || 0) + Date.now() - stepStarted;
        hasResult = true;
        Object.assign(record, { status: status === 'Saved' ? 'Updated' : ['Skipped', 'Excluded', 'Already updated'].includes(status) ? 'Skipped' : 'Failed', reason: detail, ended: this.now(), pendingKey: pending_key || (saved_update?.queuePending || saved_update?.verificationPending ? saved_update.key : ''), queuePending: !!saved_update?.queuePending, verificationPending: !!saved_update?.verificationPending || !!pending_key && !saved_update, saved_update: saved_update ? structuredClone(saved_update) : null });
        if (record.status === 'Failed') record.failure = FillError.from(new Error(detail), record).reason;
        Object.assign(runSummary, runCounts(this.runLog));
        let checkpointError;
        try { await this.checkpoint(); } catch (error) { checkpointError = error; }
        // Preserve the approved plan and original raw queue snapshot. Only the
        // reported task status changes when a fresh read prevents this write.
        const task = typeof taskStatus === 'string' ? classifyTaskStatus(taskStatus) : null;
        const metadata = task ? { order: { ...plan.order, task_status: taskStatus }, task_status_group: task.key, status_count_only: task.countOnly, candidate: false } : {};
        // Publish the individual evidence even when retaining the run failed.
        // The worker applies this patch before attempting its storage write.
        try { await this.emit({ result: { id: plan.order.key, status, detail, pending_key: record.pendingKey, saved_update, ...metadata }, runSummary: { ...runSummary }, progress: { done: i + 1, total: plans.length, label: detail } }); }
        catch (error) { checkpointError ||= error; }
        if (checkpointError) throw checkpointError;
      };
      try {
        checkPlanProducts(plan);
        assert(currentPlan(plan, this.now()), 'The preview expired. Preview and approve again.');
        const approvedSubmission = etaSubmission(plan);
        const history = await this.journal.all(), prior = blocked(history, plan);
        if (prior && ['saved', 'uncertain', 'submitting'].includes(prior.status)) {
          const checked = await this.recheck(prior.key);
          if (checked.verified && prior.before?.related === plan.related && prior.comment === plan.comment && prior.eta === plan.target) {
            if (checked.queuePending || checked.verificationPending) await result('Saved', checked.detail || 'The reminder is verified; queue confirmation is pending. No duplicate was sent.', prior.key, { ...savedUpdate(plan), queuePending: !!checked.queuePending, verificationPending: !!checked.verificationPending, ...etaEvidence(checked) });
            else await result('Already updated', 'Already updated in TitleVision. No duplicate was sent.');
            continue;
          }
          throw new Review('An earlier save needs confirmation. Use Check saved result; nothing was submitted.');
        }
        const { account, orders } = await this.site.queue(plan.mode); assert(account === plan.account, 'The signed-in account changed.');
        const matching = orders.filter(o => o.key === plan.order.key);
        if (!matching.length) throw new Review('This task is no longer in the queue. Nothing was submitted.', 'Skipped');
        const blockedStatus = matching.find(o => classifyTaskStatus(o.task_status).countOnly) || matching.find(o => !canProcessTaskStatus(o.task_status, plan.mode, !clean(o.eta_comment)));
        if (blockedStatus) throw Object.assign(new Review(statusRestriction(blockedStatus.task_status) + ' Nothing was submitted.', 'Skipped'), { queue_task_status: blockedStatus.task_status });
        if (matching.every(o => clean(o.eta_comment) === clean(plan.comment))) {
          const check = await this.site.inspect(matching[0], account, plan.mode);
          if (confirmedSaved(check.reminders, plan)) {
            let queuePending = false, verificationPending = false, detail, eta_state, eta_observation;
            try { queuePending = !(await this.site.verifyQueueETA(plan, check)); eta_state = queuePending ? 'queue_unconfirmed' : 'queue_confirmed'; }
            catch (error) { verificationPending = error.code === 'PACE_QUEUE_MISMATCH'; queuePending = !verificationPending; detail = error.message; ({ eta_state, eta_observation } = error); }
            if (!queuePending && !verificationPending) await result('Already updated', 'Already updated in TitleVision. No duplicate was sent.');
            else {
              detail ||= 'The existing reminder is verified; queue confirmation is pending. No duplicate was sent.';
              const evidence = { queuePending, verificationPending, ...etaEvidence({ eta_state, eta_observation }), observed_comment: savedCommentEvidence(check.reminders, plan).observed_comment };
              assert(await this.journal.reserve(plan), 'An earlier attempt now blocks this product. Check History; nothing was submitted.');
              await this.journal.record(plan.operation_key, 'saved', detail, evidence);
              await result('Saved', detail, plan.operation_key, { ...savedUpdate(plan), ...evidence });
            }
            continue;
          }
        }
        assert(matching.length && matching.every(o => equal(stableOrder(o), stableOrder(plan.order))), 'The task, client, geography, or ETA comment changed. Preview again.');
        if (plan.action !== 'correction') assert(matching.every(o => queueEligibility(plan.mode, o, this.now()).candidate), 'This order no longer meets the timer or blank-comment rules.');
        const snapshot = await this.site.inspect(matching[0], account, plan.mode), now = this.now();
        const fresh = plan.action === 'correction'
          ? await makeCorrectionPlan(plan.mode, matching[0], snapshot, account, now, { reconcile: plan.reconcile_reminder })
          : await makePlan(plan.mode, matching[0], snapshot, account, now, plan.scan_started_at ?? plan.scanned_at);
        const additions = verifiedByOrder.get(plan.order.url) || [];
        assert(additions.every(p => p.related !== plan.related), 'This batch already updated the matching product. Refresh this order.');
        const expected = { ...plan, target: plan.eta_review?.baseline_target ?? plan.target, reminders_before: [...plan.reminders_before, ...additions.map(p => [wallISO(p.target), clean('(ETA) ' + p.comment), clean(p.related)])].sort((a, b) => stable(a).localeCompare(stable(b))) };
        assert(unchangedPlan(expected, fresh), 'The product, existing reminders, or order notes changed. Preview again.');
        live = { ...fresh, target: plan.target, eta_review: plan.eta_review, scanned_at: plan.scanned_at, scan_started_at: plan.scan_started_at ?? plan.scanned_at, reason: plan.reason, reason_source: plan.reason_source, comment: plan.comment, comment_review: plan.comment_review };
        assert(equal(etaSubmission(live), approvedSubmission), 'The approved ETA dispatch identity changed during the fresh order read. Nothing was submitted.');
        live.eta_submission = approvedSubmission;
        live.attempt = { orderNo: plan.order.number, productKey: plan.order.key, attemptId: record.attemptId };
        await step('Setting ETA date, time and comment');
        await this.site.prepare(live, snapshot); this.checkStop(); assert(currentPlan(live, this.now()), 'The preview expired while preparing the form.');
      } catch (e) { await this.site.cancel(); if (e instanceof Stopped || hasResult) throw e; await result(e.outcome || 'Needs review', e.message, record.pendingKey || '', null, e instanceof Review ? e.queue_task_status : undefined); continue; }
      let reserved;
      try { await step('Checking status'); this.checkStop(); reserved = await this.journal.reserve(live); }
      catch (e) { record.mayHaveSubmitted = false; await this.site.cancel(); if (!(e instanceof Stopped)) e.message = 'Nothing was submitted. ' + e.message; throw e; }
      if (!reserved) { await this.site.cancel(); await result('Needs review', 'Another batch or imported record already reserved this update.'); continue; }
      try {
        // Recheck after the durable reservation: slow storage must not leave a
        // stale task status between the last queue read and the actual click.
        this.checkStop();
        await this.site.recheckStatus(live);
        this.checkStop(); assert(currentPlan(live, this.now()), 'The preview expired while rechecking the task status.');
      } catch (error) {
        let releaseError;
        try { await this.journal.record(live.operation_key, 'not_submitted', 'Nothing was submitted. ' + error.message); }
        catch (failure) { releaseError = failure; }
        finally { await this.site.cancel(); }
        if (releaseError) {
          const detail = 'Nothing was submitted, but its audit reservation could not be released: ' + releaseError.message + ' The reservation is retained; no automatic retry.';
          await result('Needs review', detail, live.operation_key, null, error instanceof Review ? error.queue_task_status : undefined);
          throw new Review('Stopped because audit history could not be updated. ' + releaseError.message);
        }
        if (error instanceof Stopped) throw error;
        await result(error.outcome || 'Needs review', error.message, '', null, error instanceof Review ? error.queue_task_status : undefined);
        continue;
      }
      // Once reserved, even a worker crash leaves a durable block. Never retry submit.
      try {
        await step('Saving'); this.checkStop();
        record.mayHaveSubmitted = true; record.pendingKey = live.operation_key; await this.checkpoint(); this.checkStop();
      } catch (error) {
        // Any checkpoint failure here is known-unsent: submit has not started.
        // Release only this reservation, and always close the prepared form.
        record.mayHaveSubmitted = false; record.pendingKey = '';
        const detail = error instanceof Stopped ? 'Stopped before submission. Nothing was submitted.' : 'Nothing was submitted. ' + error.message;
        try { await this.journal.record(live.operation_key, 'not_submitted', detail); }
        catch (releaseError) {
          await result('Needs review', 'Nothing was submitted, but its audit reservation could not be released: ' + releaseError.message + ' Check History before retrying.', live.operation_key);
          throw new Review('Stopped because audit history could not be updated. ' + releaseError.message);
        } finally { await this.site.cancel(); }
        if (!(error instanceof Stopped)) { error.message = detail; await result('Needs review', detail); }
        throw error;
      }
      let submitError = '';
      try {
        const receipt = await this.site.submit(live);
        if (receipt?.not_submitted === true) {
          record.mayHaveSubmitted = false; record.pendingKey = '';
          const detail = 'Nothing was submitted: ' + receipt.error;
          await this.journal.record(live.operation_key, 'not_submitted', detail); await this.site.cancel();
          await result('Needs review', detail + ' Run a fresh check after correcting it.'); continue;
        }
      } catch (e) { submitError = e.message || 'The browser lost contact during the save.'; }
      // A save may already have committed. A workspace checkpoint failure must
      // not prevent the read-only verification of this particular product.
      let verificationCheckpointError;
      try { await step('Verifying'); } catch (error) { verificationCheckpointError = error; }
      const verification = await this.site.verify(live).catch(e => ({ verified: false, detail: e.message }));
      const verified = verification === true || verification?.verified === true;
      if (!verified) {
        const detail = [submitError, verification?.detail].filter(Boolean).join(' ') || 'The expected ETA was not found after checking the saved reminders.';
        let auditError;
        try { await this.journal.record(live.operation_key, 'uncertain', 'Save needs confirmation. ' + detail, { verificationPending: true, ...etaEvidence(verification), ...(verification?.observed_comment !== undefined ? { observed_comment: verification.observed_comment } : {}) }); }
        catch (error) { auditError = error; }
        await result('Needs review', 'Save needs confirmation. ' + detail + (auditError ? ' History could not retain the confirmation result: ' + auditError.message : '') + ' Use Check saved result; do not submit again.', live.operation_key,
          verification?.eta_observation ? { ...savedUpdate(live), verificationPending: true, queuePending: false, ...etaEvidence(verification) } : null);
        await this.site.cancel();
        if (auditError) throw new Review('Stopped because History could not record this uncertain save. ' + auditError.message);
        if (verificationCheckpointError) throw verificationCheckpointError;
        continue;
      }
      const detail = verification?.queuePending ? verification.detail || 'Reminder saved and verified. Queue confirmation is pending; do not submit again.' : 'Verified the task queue ETA and comment, new reminder, and preservation of previous reminders.';
      const evidence = { queuePending: !!verification?.queuePending, verificationPending: false, ...(verification?.eta_state ? { eta_state: verification.eta_state } : {}), ...(verification?.observed_comment !== undefined ? { observed_comment: verification.observed_comment } : {}) };
      try { await this.journal.record(live.operation_key, 'saved', detail, evidence); } catch (error) { await result('Saved', 'Saved and verified in TitleVision, but History needs a check. Do not resubmit. ' + error.message, live.operation_key, { ...savedUpdate(live), ...evidence, verificationPending: true }); throw new Review('Stopped because History could not record a verified save. ' + error.message); }
      const batchVerified = verifiedByOrder.get(live.order.url) || []; batchVerified.push(live); verifiedByOrder.set(live.order.url, batchVerified);
      await result('Saved', detail, '', { ...savedUpdate(live), ...evidence });
      if (verificationCheckpointError) throw verificationCheckpointError;
    }
    } catch (error) {
      const active = this.runLog.records.find(r => r.status === 'In progress');
      if (active) {
        active.status = error instanceof Stopped && !active.mayHaveSubmitted ? 'Pending' : 'Failed'; active.reason = error.message; active.ended = this.now();
        if (active.mayHaveSubmitted) { active.pendingKey ||= active.plan.operation_key; active.verificationPending = true; }
        else if (!(error instanceof Stopped)) active.failure = FillError.from(error, active).reason;
        try { await this.emit({ result: { id: active.id, status: 'Needs review', detail: active.reason, pending_key: active.pendingKey || '', saved_update: null }, runSummary: runCounts(this.runLog) }); }
        catch { /* Retain the product outcome in memory and its durable reservation. */ }
      }
      batchError = active && !(error instanceof Stopped) ? FillError.from(error, active) : error;
      throw batchError;
    } finally {
      this.site.onStep = null; this.runLog.ended = this.now(); this.runLog.paused = false;
      try { await this.checkpoint(); } catch (error) { if (!batchError) throw error; }
    }
  }
  async prepareCorrection(mode, previous, expectedAccount, { recheck = false, rows = [] } = {}) {
    this.checkStop(); this.cache.clear();
    const observed = previous?.reminder_review;
    const reconcile = mode === 'ground' && !!(observed?.canResolve || previous?.plan?.reconcile_reminder);
    const eligible = recheck ? reconcile && previous?.plan?.reconcile_reminder
      : !previous?.plan && (previous?.status === 'Already updated' || reconcile && previous?.status === 'Needs review');
    assert(['ground', 'sla'].includes(mode) && previous?.id && eligible && !previous.pending_key, 'Choose a current ETA from the scan review before preparing a correction.');
    const { account, orders } = await this.site.queue(mode);
    assert(account === expectedAccount, 'The signed-in account changed. Connect and preview again.');
    const matches = orders.filter(order => order.key === previous.id);
    assert(matches.length && matches.every(order => equal(stableOrder(order), stableOrder(matches[0]))), 'This task left the queue or duplicate rows disagree. Preview again.');
    const order = matches[0];
    checkProductPolicy(order.product);
    if (!classifyTaskStatus(order.task_status).process) throw new Review(statusRestriction(order.task_status), 'Excluded');
    assert(!order.issue, order.issue);
    const records = await this.journal.all();
    assert(!records.some(record => (!record.account || record.account === account) && (['submitting', 'uncertain'].includes(record.status) || record.status === 'saved' && (record.queuePending || record.verificationPending)) && (record.order_key === order.key || record.order_url === order.url)), 'An earlier save needs confirmation. Check its saved result before correcting this comment.');
    const snapshot = await this.site.inspect(order, account, mode); this.checkStop();
    const plan = await makeCorrectionPlan(mode, order, snapshot, account, this.now(), { reconcile });
    if (reconcile) {
      const before = observed || previous.plan.reminder_review;
      assert(plan.related === before.related && plan.workflow.external_id === before.workflowId, 'The matching product changed. Run a fresh preview before correcting it.');
      assert(!rows.some(row => row.id !== previous.id && row.order.url === order.url &&
        [row.matched_related, row.reminder_review?.related, row.plan?.related].includes(plan.related)),
      'Another queue row identifies the same product. Refresh the order before correcting it.');
    }
    assert(!blocked(records, plan), 'An earlier attempt blocks this correction. Check History and preview again.');
    return { ...previous, order, raw: matches, count: matches.length, task_status_group: classifyTaskStatus(order.task_status).key, status_count_only: false,
      red: matches.some(item => item.sla_red), red_timer: matches.some(item => item.sla_red || item.eta_red || queueState(item.sla_expiration) === 'expired' || queueState(item.eta_due) === 'expired'),
      status: 'Proposed', detail: plan.reason_source, candidate: false, manual_correction: true, plan, matched_related: plan.related,
      ...(reconcile ? { reminder_review: plan.reminder_review } : {}) };
  }
  async refreshOrder(mode, previous, expectedAccount, rows = []) {
    this.checkStop(); this.cache.clear();
    assert(['ground', 'sla'].includes(mode) && previous?.id && !previous.pending_key && previous.status !== 'Saved', 'Use Check saved result for an earlier attempt.');
    const { account, orders } = await this.site.queue(mode);
    assert(account === expectedAccount, 'The signed-in account changed. Connect and preview again.');
    const matches = orders.filter(o => o.key === previous.id);
    const row = { ...previous, plan: null, pending_key: '', status: 'Needs review', candidate: false };
    delete row.reminder_review;
    delete row.correction_draft;
    try {
      assert(matches.length, 'This product is no longer in the queue. Start a fresh preview.');
      const order = matches[0]; Object.assign(row, { order, raw: matches, count: matches.length });
      row.red = matches.some(o => o.sla_red);
      row.red_timer = matches.some(o => o.sla_red || o.eta_red || queueState(o.sla_expiration) === 'expired' || queueState(o.eta_due) === 'expired');
      const statuses = matches.map(o => ({ ...classifyTaskStatus(o.task_status), process: canProcessTaskStatus(o.task_status, mode, !clean(o.eta_comment)) }));
      const status = statuses.find(s => s.countOnly) || statuses.find(s => !s.process) || statuses[0];
      row.task_status_group = status.key;
      row.status_count_only = status.countOnly && (row.red_timer || matches.some(o => queueEligibility(mode, { ...o, task_status: 'Available' }, this.now()).candidate));
      const scopes = matches.map(o => queueEligibility(mode, o, this.now())), scope = scopes.find(s => s.candidate) || scopes[0];
      row.trigger = scope.kind; row.candidate = status.process && scope.candidate;
      checkProductPolicy(...matches.map(order => order.product));
      if (!status.process) throw new Review(statusRestriction(matches.find(o => classifyTaskStatus(o.task_status).key === status.key).task_status), 'Excluded');
      assert(!order.issue, order.issue);
      assert(matches.every(o => equal(stableOrder(o), stableOrder(order))), 'Duplicate queue rows disagree. Review this product.');
      const records = await this.journal.all(), pending = records.find(r => (!r.account || r.account === account) && (['submitting', 'uncertain'].includes(r.status) || r.status === 'saved' && (r.queuePending || r.verificationPending)) && (r.order_key === order.key || r.order_url === order.url));
      if (pending) { row.pending_key = pending.key; row.candidate = true; if (!scope.candidate) row.trigger = 'pending'; throw new Review('An earlier save needs confirmation. It will not be submitted again.'); }
      if (!scope.candidate) throw new Review(scope.detail, scope.kind === 'covered' ? 'Already updated' : 'Excluded');
      const snapshot = await this.site.inspect(order, account, mode);
      this.checkStop(); const plan = await makePlan(mode, order, snapshot, account, this.now());
      row.matched_related = plan.related;
      assert(!rows.some(r => r.id !== row.id && r.order.url === order.url && (r.matched_related === plan.related || r.plan?.related === plan.related)), 'Another queue row already identifies this same product. Review the duplicate task before updating it.');
      assert(!blocked(records, plan), 'This product ETA has already been attempted. Check history.');
      row.plan = plan; row.status = 'Proposed'; row.detail = plan.action === 'initial' ? 'Initial ETA on the matching product, at 5 PM Eastern.' : plan.reason_source;
    } catch (e) {
      if (e instanceof Stopped) throw e;
      row.status = e.outcome || 'Needs review'; row.detail = e.message || 'This order could not be read.';
      if (e.reminder_review) row.reminder_review = e.reminder_review;
    }
    await this.emit({ row }); return row;
  }
  async recheck(key) {
    const record = (await this.journal.all()).find(r => r.key === key);
    assert(record && ['saved', 'submitting', 'uncertain'].includes(record.status), 'This record no longer needs a save check. Refresh the workspace.');
    const plan = record.before;
    assert(plan?.order?.url && plan.account && plan.related && Array.isArray(plan.reminders_before), 'This older imported record lacks the saved reminder snapshot. Inspect the order in TitleVision; its history has not been cleared.');
    assert(plan.operation_key === record.key && plan.account === record.account && plan.order.key === record.order_key && plan.order.url === record.order_url, 'The saved audit identity is incomplete. Inspect the order manually.');
    this.checkStop();
    const readMode = clean(plan.order.mode).toLowerCase() === 'ground' ? 'ground' : plan.mode;
    const snapshot = await this.site.inspect(plan.order, plan.account, readMode);
    let eta_state, eta_observation;
    const qualifyRun = async (verified, queuePending, detail) => {
      const outcome = this.runLog?.records.find(r => r.id === plan.order.key && r.plan.operation_key === key);
      if (!outcome) return;
      Object.assign(outcome, { status: verified || record.status === 'saved' ? 'Updated' : 'Failed', reason: detail, queuePending, verificationPending: !verified, pendingKey: !verified || queuePending ? key : '', ended: this.now() });
      if (verified) outcome.saved_update = { ...savedUpdate(plan), queuePending, verificationPending: false, ...(eta_state ? { eta_state } : {}), observed_comment: savedCommentEvidence(snapshot.reminders, plan).observed_comment };
      else if (outcome.saved_update || eta_observation) outcome.saved_update = { ...savedUpdate(plan), ...outcome.saved_update, queuePending, verificationPending: true, ...etaEvidence({ eta_state, eta_observation }) };
      await this.checkpoint();
    };
    const publish = async (result, verified, queuePending, detail) => {
      let checkpointError;
      try { await qualifyRun(verified, queuePending, detail); } catch (error) { checkpointError = error; }
      try { await this.emit({ result }); } catch (error) { checkpointError ||= error; }
      if (checkpointError) throw checkpointError;
    };
    if (confirmedSaved(snapshot.reminders, plan)) {
      let queuePending = false, queueIssue = '';
      try { queuePending = !(await this.site.verifyQueueETA(plan, snapshot)); eta_state = queuePending ? 'queue_unconfirmed' : 'queue_confirmed'; }
      catch (error) {
        if (error.code === 'PACE_QUEUE_MISMATCH') {
          ({ eta_state, eta_observation } = error);
          const evidence = { queuePending: false, verificationPending: true, ...etaEvidence(error), observed_comment: savedCommentEvidence(snapshot.reminders, plan).observed_comment };
          await this.journal.record(key, record.status === 'saved' ? 'saved' : 'uncertain', error.message, evidence);
          await publish({ id: plan.order.key, status: 'Needs review', detail: error.message, pending_key: key, ...(eta_observation ? { saved_update: { ...savedUpdate(plan), ...evidence } } : {}) }, false, false, error.message);
          return { verified: false, queuePending: false, verificationPending: true, detail: error.message, ...etaEvidence(error) };
        }
        queuePending = true; queueIssue = error.message || ''; eta_state = error.eta_state || 'queue_unconfirmed';
      }
      const detail = queuePending ? 'The reminder is verified; queue confirmation is pending. ' + (queueIssue ? queueIssue + ' ' : '') + 'No duplicate was sent.' : 'Confirmed the exact ETA, comment and product on a fresh read. No new save was sent.';
      const evidence = { queuePending, verificationPending: false, eta_state, observed_comment: savedCommentEvidence(snapshot.reminders, plan).observed_comment };
      await this.journal.record(key, 'saved', detail, evidence);
      await publish({ id: plan.order.key, status: 'Saved', detail, pending_key: queuePending ? key : '', saved_update: { ...savedUpdate(plan), ...evidence } }, true, queuePending, detail);
      this.cache.clear(); return { verified: true, queuePending, verificationPending: false, eta_state, detail };
    }
    const evidence = savedCommentEvidence(snapshot.reminders, plan);
    const observation = observeETA(plan, snapshot.reminders);
    if (etaDiffers(observation)) {
      eta_state = 'deadline_mismatch'; eta_observation = observation;
      try {
        const { account, orders } = await this.site.queue(readMode, true);
        assert(account === plan.account, 'The signed-in account changed during verification.');
        observation.queue = observeETA(plan, snapshot.reminders, orders.filter(row => row.url === plan.order.url && row.product === plan.order.product && row.arrival === plan.order.arrival)).queue;
      } catch { /* Preserve the reminder evidence; queue was not confirmed. */ }
    }
    const detail = eta_observation ? 'TitleVision returned a reminder date/time different from the approved ETA. Review the saved-result comparison with your manager. No duplicate was sent.' : evidence.commentMismatch ? 'The saved reminder does not confirm the exact reviewed comment text. Inspect the saved wording; no duplicate was sent.' : 'The saved ETA could not be confirmed on a fresh read. Open the order to inspect it. No duplicate was sent and the previous record is retained.';
    const qualified = { queuePending: false, verificationPending: true, observed_comment: evidence.observed_comment, ...etaEvidence({ eta_state, eta_observation }) };
    await this.journal.record(key, record.status === 'saved' ? 'saved' : 'uncertain', detail, qualified);
    await publish({ id: plan.order.key, status: 'Needs review', detail, pending_key: key, ...(eta_observation ? { saved_update: { ...savedUpdate(plan), ...qualified } } : {}) }, false, false, detail);
    return { verified: false, queuePending: false, verificationPending: true, detail, ...etaEvidence({ eta_state, eta_observation }) };
  }
}
