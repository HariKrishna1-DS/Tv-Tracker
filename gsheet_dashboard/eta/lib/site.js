import { etaFields, etaSubmission, traceETA } from './eta.js';
import { BASE, QUEUE, assert, clean, equal, stableOrder, orderURL, orderKey, queueEtaTime, dateText, savedExactly, savedCommentEvidence, automaticDeadline, DEADLINE_POLICY, Review } from './rules.js';
import { session, pageUsable, lostPage, readFailure } from '../session.js';
import { pageCommand } from './page.js';
import { checkPlanProducts, checkProductPolicy } from './rules.js';
import { GROUND_BLANK_POLICY, groundBlankDeadline } from './rules.js';
import { wakePage } from './page-wake.js';
import { watchSave } from './save-watch.js';
import { classifyTaskStatus, canProcessTaskStatus, statusRestriction } from './status.js';
import { checkETAReview, pendingETAReview } from './rules.js';
import { observeETA, etaDiffers, etaEvidence } from './eta-result.js';
const pause = ms => new Promise(r => setTimeout(r, ms));
export class Site {
  constructor(checkStop = () => {}, portal = session) {
    this.portal = portal;
    this.checkStop = checkStop;
    this.queueTab = null;
    this.detailTab = null;
    this.slaQueue = '';
    this.commandTimeout = 45000;
    this.wakeInterval = 250;
  }
  previewReaders() {
    // Two independent, read-only order pages overlap navigation during preview.
    // They never touch the write tab, prepared form, queue tab or save callbacks.
    const readers = Array.from({ length: 2 }, () => {
      const reader = new Site(() => this.checkStop(), this.portal);
      reader.call = (...args) => this.call(...args);
      return reader;
    });
    const active = new Set(); let closed = false;
    return {
      concurrency: 2,
      inspect: async (order, account, mode) => {
        assert(!closed, 'This preview reader is closed. Start a fresh preview.');
        const reader = readers.find(item => !item.busy);
        assert(reader, 'The preview read limit was exceeded. Start a fresh preview.');
        reader.busy = true;
        const reading = reader.inspect(order, account, mode); active.add(reading);
        try { return await reading; }
        finally { active.delete(reading); reader.busy = false; }
      },
      close: async () => {
        closed = true; await Promise.allSettled([...active]);
        const ids = readers.map(reader => reader.detailTab).filter(id => id !== null);
        await Promise.allSettled(ids.map(page => page.close()));
        for (const reader of readers) reader.detailTab = null;
      }
    };
  }
  async tab(kind, url, finishSave = false) {
    if (!finishSave) this.checkStop();
    const page = this[kind];
    if (!pageUsable(page)) this[kind] = await this.portal.page();
    await this.portal.navigate(this[kind], url);
    if (!finishSave) this.checkStop();
    return this[kind];
  }
  async call(id, command, args = {}) {
    let timer, heartbeat, results, waking = false, lastStage = '';
    const started = Date.now(), channel = 'pace-wake-' + crypto.randomUUID();
    const world = ['prepare', 'submit'].includes(command) ? id : id.mainFrame().isolatedRealm();
    const transported = { ...args, transport: { channel, expiresAt: started + this.commandTimeout } };
    const timeoutError = () => Object.assign(new Review(`TitleVision timed out during ${command}.${lastStage ? ' Last check: ' + lastStage : ''} A save will not be repeated without confirmation.`), { code: 'PACE_COMMAND_TIMEOUT', command, stage: lastStage });
    // Worker timers are independent of a hidden page's chained-timer budget.
    // Never queue concurrent pulses, and never turn a pulse into a save retry.
    const pulse = async () => {
      if (waking) return;
      waking = true;
      try {
        const { stage } = await world.evaluate(wakePage, channel);
        if (typeof stage === 'string' && stage) lastStage = stage.slice(0, 200);
      } catch { /* Navigation or a closed tab is handled by the bounded command. */ }
      finally { waking = false; }
    };
    try {
      heartbeat = setInterval(pulse, this.wakeInterval);
      results = await Promise.race([
        world.evaluate(pageCommand, command, transported, true),
        new Promise((_, reject) => { timer = setTimeout(() => reject(timeoutError()), this.commandTimeout); })
      ]);
    } finally {
      clearTimeout(timer); clearInterval(heartbeat);
      // Wake any pending wait after lease expiry so it can release listeners.
      if (Date.now() >= transported.transport.expiresAt) void pulse();
    }
    assert(results !== undefined, 'The page could not be read. Refresh TitleVision and preview again.');
    let result = results;
    if (args.attempt) { assert(result?.attempt?.orderNo === args.attempt.orderNo && result?.attempt?.productKey === args.attempt.productKey && result?.attempt?.attemptId === args.attempt.attemptId, 'An outdated order response was ignored. Nothing will be retried automatically.'); result = result.value; }
    if (result?.__pace_page_error === true) {
      assert(result.command === command && typeof result.message === 'string' && result.message.trim(), 'The page returned an invalid failure response. Refresh TitleVision.');
      if (result.code === 'PACE_COMMAND_EXPIRED') { if (typeof result.stage === 'string') lastStage = result.stage.slice(0, 200); throw timeoutError(); }
      if (result.code === 'TV_QUEUE_ALERT' && ['queue', 'first', 'next'].includes(command)) {
        throw Object.assign(new Review(result.message), { code: result.code });
      }
      throw new Review(result.message);
    }
    return result;
  }
  async connect() {
    this.portal.connected = false;
    this.slaQueue = '';
    await this.portal.ensureLogin();
    try {
      const page = await this.tab('queueTab', QUEUE);
      return (await this.call(page, 'account')).account;
    } catch (error) {
      if (lostPage(error)) await this.discardTab('queueTab');
      throw readFailure(error);
    }
  }
  async discardTab(kind) {
    const page = this[kind];
    this[kind] = null;
    if (page) await page.close().catch(() => {});
  }
  async queue(mode, finishSave = false, preview = false) {
    // Restart a failed read from page one, never a partial traversal or an Add.
    try { return await this.readQueue(mode, finishSave, preview); }
    catch (error) {
      const queueAlert = error.code === 'TV_QUEUE_ALERT';
      const retryClarification = ['clarifications', 'clarifications-ground'].includes(mode) &&
        (lostPage(error) || error.name === 'TimeoutError' || error.code === 'PACE_COMMAND_TIMEOUT' ||
          /task queue did not load|queue refresh failed|queue count changed|queue is not visible|pagination did not advance/i.test(error.message));
      if (!queueAlert && !lostPage(error) && !retryClarification) throw error;
      await this.discardTab('queueTab');
      this.slaQueue = '';
      if (!queueAlert && !preview && !finishSave && !retryClarification) throw readFailure(error);
      // Only the authenticated queue read can recover here. Keep the prepared
      // form untouched and require all original account/product/status checks.
      if (queueAlert || retryClarification) await pause(1200);
      if (!finishSave) this.checkStop();
      try { return await this.readQueue(mode, finishSave, queueAlert ? false : preview); }
      catch (retryError) { throw readFailure(retryError); }
    }
  }
  async readQueue(mode, finishSave, preview) {
    const clarification = mode === 'clarifications' || mode === 'clarifications-ground';
    await this.portal.ensureLogin();
    if (this.generation !== this.portal.generation) {
      this.slaQueue = '';
      this.generation = this.portal.generation;
    }
    let url = QUEUE;
    if (mode === 'sla' || mode === 'clarifications') {
      if (!this.slaQueue) {
        await this.discoverOnline(await this.tab('queueTab', QUEUE, finishSave));
      }
      url = this.slaQueue;
    }
    const pages = preview && await this.portal.previewPages(url);
    const id = pages?.length ? null : await this.tab('queueTab', url, finishSave);
    if (clarification && id) await this.portal.prepareClarificationQueue(id);
    let index = 0;
    const options = clarification ? { clarification: true } : {};
    let data = id ? await this.call(id, 'queue', options) : pages[index++];
    assert(id || !data.page_number || data.page_number === 1, 'The refresh did not start at page one. Preview again.');
    const account = data.account, total = data.total, orders = [], seen = new Set();
    // Both previews use this navigation. Discover the other view while the
    // Ground page is already loaded instead of opening Ground a second time.
    if (preview && mode === 'ground' && id && !this.slaQueue) {
      try { await this.discoverOnline(id, account); }
      catch (error) { if (lostPage(error)) throw error; } // Online will validate its own link.
    }
    assert(Number.isSafeInteger(total) && total >= 0, 'The queue task count is invalid. Refresh TitleVision.');
    if (data.page_number > 1) data = await this.call(id, 'first', { account, ...options });
    let lastPage = 0;
    while (true) {
      if (!finishSave) this.checkStop(); assert(data.account === account && data.total === total, 'The account or task count changed during the scan.');
      const headers = data.headers.map(h => clean(h).replace(/\*$/, '').trim());
      const required = ['Order Number', 'Product', 'Arrival Time', 'Task Status'];
      if (!clarification) required.push('ETA Comments', 'Online/ Ground', 'SLA Expiration', 'ETA');
      if (mode === 'sla') required.push('St', 'County', 'Client');
      assert(required.every(name => headers.filter(h => h === name).length === 1), 'The queue columns changed. No orders were updated.');
      if (data.page_number) {
        assert(Number.isSafeInteger(data.page_number) && data.page_number === lastPage + 1, 'Queue pagination skipped or repeated a page.');
        lastPage = data.page_number;
      }
      // Countdown text changes continuously and cannot establish pagination.
      // Repeated task identities must stop enumeration before the raw count can
      // make a duplicate page look like a complete scan.
      const identityColumns = ['Order Number', 'Product', 'Arrival Time'].map(name => headers.indexOf(name));
      const fp = JSON.stringify(data.rows.map(row => [orderURL(row.href), ...identityColumns.map(i => clean(row.cells[i]))]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
      assert(!seen.has(fp), 'Queue pagination repeated a page.'); seen.add(fp);
      const headerIndexes = new Map(); headers.forEach((name, index) => { if (!headerIndexes.has(name)) headerIndexes.set(name, index); });
      const pageOrders = data.rows.map(row => {
        assert(row.cells.length === headers.length, 'The queue row layout changed.');
        const value = name => clean(row.cells[headerIndexes.get(name)]);
        assert(value('Order Number').startsWith('TPS-'), 'An order number could not be verified.');
        const rawMode = value('Online/ Ground'), queueMode = rawMode.toLowerCase() === 'ground' ? 'Ground' : rawMode.toLowerCase() === 'online' ? 'Online' : rawMode;
        const order = { number: value('Order Number'), product: value('Product'), arrival: value('Arrival Time'), url: orderURL(row.href), eta_comment: value('ETA Comments'), mode: queueMode, state: value('St'), county: value('County'), client: value('Client'), task_status: value('Task Status'), sla_expiration: value('SLA Expiration'), sla_red: row.sla_red, eta_red: !!row.eta_red, eta_due: value('ETA'),
          queue_fields: headers.map((name, index) => ({ name, value: clean(row.cells[index]) })), assigned_user: value('Assigned User') || value('Assigned To'), last_user: value('Last User') };
        return order;
      });
      // Hash local identities in small groups. Page requests remain sequential;
      // output order and unreadable-row identities remain identical to the scan.
      const pageStart = orders.length;
      for (let offset = 0; offset < pageOrders.length; offset += 8) {
        if (!finishSave) this.checkStop();
        await Promise.all(pageOrders.slice(offset, offset + 8).map(async (order, index) => {
          try { order.key = await orderKey(order); }
          catch (error) { order.key = 'unreadable:' + (pageStart + offset + index); order.issue = error.message; }
        }));
      }
      for (const order of pageOrders) orders.push(order);
      if (orders.length === total) break;
      assert(data.rows.length && orders.length < total, 'The queue count changed. Preview again.');
      data = id ? await this.call(id, 'next', { account, ...options }) : pages[index++];
      assert(data, 'The refreshed queue was incomplete. Preview again.');
    }
    assert(id || index === pages.length, 'The refreshed queue count changed. Preview again.');
    const scopedOrders = clarification ? orders : orders.filter(o => o.mode === (mode === 'ground' ? 'Ground' : 'Online'));
    return { account, orders: scopedOrders, rawTotal: total, scopeTotal: scopedOrders.length, otherModeTotal: total - scopedOrders.length };
  }
  async discoverOnline(id, account) {
    const found = await this.call(id, 'discover', { account });
    const u = new URL(found.url);
    assert(u.origin === BASE.slice(0, -1) && u.pathname.toLowerCase() === '/queues.aspx' && u.search, 'The Active/Available queue link could not be verified.');
    this.slaQueue = u.href;
  }
  async inspect(order, account, mode) {
    if (!canProcessTaskStatus(order.task_status, mode, !clean(order.eta_comment))) throw new Review(statusRestriction(order.task_status), 'Excluded');
    const read = async () => {
      const id = await this.tab('detailTab', order.url);
      return this.call(id, 'inspect', { order, account, mode });
    };
    let snapshot;
    try { snapshot = await read(); }
    catch (error) { if (!lostPage(error)) throw error; }
    // Edge occasionally loses the isolated script's result while TitleVision
    // finishes a postback. This is a read-only operation, so one fresh page
    // load is safe; never apply the same retry to prepare or submit.
    if (!snapshot) {
      await this.discardTab('detailTab');
      this.checkStop();
      try { snapshot = await read(); }
      catch (error) { throw readFailure(error); }
    }
    assert(snapshot && Array.isArray(snapshot.workflows) && Array.isArray(snapshot.reminders), 'The order details did not load. Refresh TitleVision and preview again.');
    return snapshot;
  }
  async prepare(plan, snapshot) {
    checkPlanProducts(plan);
    if (!canProcessTaskStatus(plan.order.task_status, plan.mode, !clean(plan.order.eta_comment))) throw new Review(statusRestriction(plan.order.task_status), 'Skipped');
    checkETAReview(snapshot, plan.workflow);
    const submission = etaSubmission(plan);
    assert(!plan.eta_submission || equal(plan.eta_submission, submission), 'The approved ETA dispatch identity changed before preparation. Nothing was submitted.');
    this.prepared = structuredClone({ attempt: plan.attempt, account: plan.account, order: plan.order, mode: plan.mode, plan: { ...plan, date: etaFields(plan.target).displayDate, eta_input: etaFields(plan.target), eta_submission: submission }, workflows: snapshot.workflows, reminders: snapshot.reminders });
    this.preparedIdentity = JSON.stringify(submission);
    traceETA('before-fill', { target: plan.target, input: this.prepared.plan.eta_input.input });
    for (let attempt = 1; attempt <= 3; attempt++) {
      await this.onStep?.({ ...plan.attempt, step: 'Setting ETA date, time and comment', attempts: attempt });
      try { return await this.call(this.detailTab, 'prepare', this.prepared); }
      catch (error) {
        // Only retry preparation after a confirmed cancellation. Add has not
        // been called. Changed identity/data and unavailable options need review.
        if (lostPage(error)) throw readFailure(error);
        const timedOut = error.code === 'PACE_COMMAND_TIMEOUT' && error.command === 'prepare';
        if (attempt === 3 || timedOut && attempt > 1 || !timedOut && !/did not (?:load|finish loading|open)|could not be read/i.test(error.message)) throw error;
        assert(await this.call(this.detailTab, 'cancel', this.prepared) === true, 'The reminder form could not be safely closed. Nothing was submitted.');
        this.checkStop();
        const fresh = await this.inspect(plan.order, plan.account, plan.mode);
        assert(equal(fresh, snapshot), 'Order details changed while retrying preparation. Review again.');
      }
    }
  }
  async recheckStatus(plan) {
    checkPlanProducts(plan);
    const { account, orders } = await this.queue(plan.mode);
    assert(account === plan.account, 'The signed-in account changed while preparing the update.');
    const matching = orders.filter(o => o.key === plan.order.key);
    checkProductPolicy(...matching.map(order => order.product));
    if (!matching.length) throw new Review('This task left the queue while preparing the update. Nothing was submitted.', 'Skipped');
    const blocked = matching.find(o => classifyTaskStatus(o.task_status).countOnly) || matching.find(o => !canProcessTaskStatus(o.task_status, plan.mode, !clean(o.eta_comment)));
    if (blocked) throw Object.assign(new Review(statusRestriction(blocked.task_status) + ' Nothing was submitted.', 'Skipped'), { queue_task_status: blocked.task_status });
    assert(matching.every(o => equal(stableOrder(o), stableOrder(plan.order))), 'The task status, product or ETA changed while preparing the update. Preview again.');
    if (plan.policy === GROUND_BLANK_POLICY && !plan.eta_review) {
      const expected = groundBlankDeadline(plan.order, plan.workflow, plan.scanned_at);
      assert(plan.target === expected.target && equal(plan.deadline_policy, expected.deadline_policy), 'The Ground ETA no longer matches the approved client SLA date at 5 PM Eastern. Nothing was submitted.');
    } else if (plan.deadline_policy?.version === DEADLINE_POLICY && !plan.eta_review) {
      const defaults = matching.map(order => automaticDeadline(order, { previewDate: plan.scan_started_at ?? plan.scanned_at, hasCurrentETA: plan.deadline_policy.red_source === 'eta' }));
      assert(defaults.every(value => value.deadline_policy.days === plan.deadline_policy.days && value.target === plan.target), 'The visible timer changed the automatic ETA while preparing this update. Preview and review the new deadline. Nothing was submitted.');
    }
  }
  async submit(plan = this.prepared?.plan) {
    try { checkPlanProducts(plan); checkPlanProducts(this.prepared?.plan); checkProductPolicy(this.prepared?.order?.product); }
    catch (error) { return { not_submitted: true, error: error.message }; }
    if (!this.prepared || !canProcessTaskStatus(this.prepared.order.task_status, this.prepared.mode, !clean(this.prepared.order.eta_comment))) return { not_submitted: true, error: 'This task status does not permit an ETA update.' };
    assert(plan && this.prepared?.order.key === plan.order.key, 'Wrong order page. Reopen this product before saving.');
    assert(!plan.attempt || plan.attempt.attemptId === this.prepared.attempt?.attemptId, 'An outdated save attempt was ignored.');
    try {
      assert(this.preparedIdentity === JSON.stringify(etaSubmission(plan)) && this.preparedIdentity === JSON.stringify(etaSubmission(this.prepared.plan)) && this.preparedIdentity === JSON.stringify(this.prepared.plan.eta_submission), 'The approved ETA, comment or product changed after preparation.');
    } catch (error) { return { not_submitted: true, error: error.message }; }
    this.saveWatch = watchSave(this.detailTab, plan.order.url);
    try {
      const receipt = await this.call(this.detailTab, 'submit', this.prepared);
      if (receipt?.not_submitted) { this.saveWatch?.stop(); this.saveWatch = null; }
      return receipt;
    }
    catch (error) { throw readFailure(error); }
  }
  async verifyQueueETA(plan, snapshot = {}) {
    const reviewRequired = pendingETAReview(snapshot, plan.notice_workflow);
    const requireReview = () => { throw Object.assign(new Error('TitleVision requires manager approval of the existing ETAReview. The submitted Eastern date/time is retained; no replacement ETA was sent. Review the proposal date before accepting it.'), { code: 'PACE_ETA_REVIEW_REQUIRED', eta_state: 'manager_review_required' }); };
    const expected = clean(plan.comment);
    const baselineComment = clean(plan.order.eta_comment);
    const baselineETA = queueEtaTime(plan.order.eta_due, plan.scanned_at) ?? (Number.isFinite(Date.parse(plan.base_eta)) ? Date.parse(plan.base_eta) : null);
    const sameMinute = (a, b) => a !== null && b !== null && Math.floor(a / 60000) === Math.floor(b / 60000);
    const references = order => { const { key, eta_comment, eta_due, ...rest } = stableOrder(order); return rest; };
    const commentMatches = value => {
      const actual = clean(value);
      if (actual === expected) return true;
      // Some queue views visibly abbreviate comments. Accept only an explicit
      // ellipsis after a substantial matching prefix, never an arbitrary slice.
      const truncated = actual.match(/^(.*?)(?:\.{2,3}|…)$/u);
      const prefix = truncated && clean(truncated[1]);
      return !!prefix && prefix.length >= 24 && expected.startsWith(prefix) && prefix.length < expected.length;
    };
    // Earlier All Orders builds also saved Ground tasks under mode "sla".
    // Their read-only confirmation must use Ground's queue after separation.
    const readMode = clean(plan.order.mode).toLowerCase() === 'ground' ? 'ground' : plan.mode;
    for (let attempt = 0; attempt < 3; attempt++) {
      const { account, orders } = await this.queue(readMode, true);
      assert(account === plan.account, 'The signed-in account changed during save verification.');
      // An updated ETA moves a row outside the due window, changing its
      // coverage-only key. Match its immutable queue identity instead.
      const matching = orders.filter(o => o.url === plan.order.url && o.product === plan.order.product && o.arrival === plan.order.arrival);
      if (matching.length && matching.every(o => {
        const due = queueEtaTime(o.eta_due, plan.target);
        return equal(references(o), references(plan.order)) && equal(stableOrder(o), stableOrder(matching[0])) && commentMatches(o.eta_comment) &&
          due !== null && Math.floor(due / 60000) === Math.floor(plan.target / 60000);
      })) { if (reviewRequired) requireReview(); return true; }
      if (matching.some(o => {
        const comment = clean(o.eta_comment), due = queueEtaTime(o.eta_due, plan.target);
        return !equal(references(o), references(plan.order)) ||
          comment !== baselineComment && !commentMatches(comment) ||
          due !== null && !sameMinute(due, plan.target) && (commentMatches(comment) && comment !== baselineComment || !sameMinute(due, baselineETA));
      }) || matching.some(o => !equal(stableOrder(o), stableOrder(matching[0])))) {
        const observation = observeETA(plan, snapshot.reminders, matching);
        throw Object.assign(new Error(etaDiffers(observation)
          ? 'TitleVision returned a conflicting date/time different from the approved ETA. Review the approved, reminder and queue times in the saved-result details with your manager. No duplicate will be submitted.'
          : 'The reminder is saved, but the queue contains conflicting task, ETA or comment values. Check this order; no duplicate will be submitted.'),
          { code: 'PACE_QUEUE_MISMATCH', ...(etaDiffers(observation) ? { eta_state: 'deadline_mismatch', eta_observation: observation } : {}) });
      }
      if (attempt === 2 && matching.length && matching.every(o =>
        equal(references(o), references(plan.order)) && commentMatches(o.eta_comment) && !clean(o.eta_due))) {
        if (reviewRequired) requireReview();
        throw Object.assign(new Error('TitleVision returned the saved comment but a blank queue ETA date. The queue update is not confirmed. Do not submit again. Have the manager check the existing ETAReview and its deadline; a blank cell alone does not prove approval is pending.'), { code: 'PACE_QUEUE_DATE_MISSING', eta_state: 'queue_date_missing' });
      }
      if (attempt < 2) await pause(150 * (attempt + 1));
    }
    if (reviewRequired) requireReview();
    return false;
  }
  async verify(plan) {
    const watch = this.saveWatch, writer = this.detailTab;
    try {
      const result = await verifyReminder(this, plan, watch);
      if (watch && (!result.verified || result.queuePending)) result.detail += ' ' + watch.describe();
      return result;
    } finally {
      // Never cancel, navigate or reuse a tab still sending an approved save.
      // The browser owns a timed-out page until its request finishes.
      if (watch?.pending && this.detailTab === writer) this.detailTab = null;
      if (watch && this.detailTab !== writer) watch.retire();
      else watch?.stop();
      this.saveWatch = null;
      this.prepared = null;
    }
  }
  async cancel() { if (this.prepared && this.detailTab) { try { await this.call(this.detailTab, 'cancel', this.prepared); } catch { /* Never submit or retry when cancellation cannot be verified. */ } } this.prepared = null; }
}

async function verifyReminder(site, plan, watch) {
  const confirmQueue = async snapshot => {
    let issue = '', eta_state = 'queue_unconfirmed';
    try { if (await site.verifyQueueETA(plan, snapshot)) return { verified: true, eta_state: 'queue_confirmed' }; }
    catch (error) { if (error.code === 'PACE_QUEUE_MISMATCH') return { verified: false, detail: error.message, ...etaEvidence(error) }; issue = error.message; eta_state = error.eta_state || eta_state; }
    return { verified: true, queuePending: true, eta_state, detail: 'The reminder is saved; queue confirmation is pending. ' + (issue ? issue + ' ' : '') + 'No duplicate was sent.' };
  };
  const start = Date.now(), until = start + 12000;
  const postDeadline = start + (site.commandTimeout || 45000);
  let issue = '', validation = '', commentIssue = null;
  do {
    try {
      const result = await site.call(site.detailTab, 'save-state', { account: plan.account, order: plan.order });
      if (savedExactly(result.reminders, plan)) {
        const evidence = savedCommentEvidence(result.reminders, plan);
        return { ...await confirmQueue(result), ...(evidence.exactRequired ? { observed_comment: evidence.observed_comment } : {}) };
      }
      const evidence = savedCommentEvidence(result.reminders, plan);
      if (evidence.commentMismatch) { commentIssue = evidence; break; }
      validation = result.validation || validation;
      if (validation) break;
    } catch (e) {
      issue = readFailure(e).message;
      if (!pageUsable(site.detailTab) || (lostPage(e) && !watch)) {
        if (!watch) await site.discardTab('detailTab');
        break; // Read the saved result immediately on a fresh overview.
      }
    }
    await pause(500);
  // Request callbacks can be delivered late. No observed POST does not
  // establish that a click did nothing. Keep checking for the full lease
  // in that case, returning early on exact evidence as usual.
  } while (Date.now() < (watch && !watch.observed ? postDeadline : until));
  // A slow postback can outlast the DOM poll. Navigating that same tab
  // would abort it. Wait for completion, then read on a separate page.
  while (watch?.pending && Date.now() < postDeadline) await pause(250);
  if (watch) site.detailTab = null;
  // Read once more even on Stop. A matching reminder and queue are still
  // required regardless of the HTTP response.
  try {
    const id = await site.tab('detailTab', plan.order.url, true);
    const refreshed = await site.call(id, 'save-state', { account: plan.account, order: plan.order });
    const rows = refreshed.reminders;
    if (savedExactly(rows, plan)) {
      const evidence = savedCommentEvidence(rows, plan);
      return { ...await confirmQueue(refreshed), ...(evidence.exactRequired ? { observed_comment: evidence.observed_comment } : {}) };
    }
    const observation = observeETA(plan, rows);
    if (etaDiffers(observation)) {
      // A fresh reminder proves the differing date. Read the queue separately
      // when possible; a queue read failure must not erase that evidence.
      try {
        const { account, orders } = await site.queue(clean(plan.order.mode).toLowerCase() === 'ground' ? 'ground' : plan.mode, true);
        assert(account === plan.account, 'The signed-in account changed during verification.');
        observation.queue = observeETA(plan, rows, orders.filter(row => row.url === plan.order.url && row.product === plan.order.product && row.arrival === plan.order.arrival)).queue;
      } catch { /* Leave queue null: unavailable, never inferred. */ }
      return { verified: false, verificationPending: true, eta_state: 'deadline_mismatch', eta_observation: observation,
        detail: 'TitleVision returned a reminder date/time different from the approved ETA. Review the saved-result comparison with your manager. No duplicate was sent.' };
    }
    const evidence = savedCommentEvidence(rows, plan);
    if (evidence.commentMismatch) commentIssue = evidence;
    issue = 'The expected ETA is not present in the refreshed reminder list.';
  } catch (e) { issue = 'Could not read the refreshed order: ' + readFailure(e).message; }
  if (commentIssue) return { verified: false, verificationPending: true, observed_comment: commentIssue.observed_comment, detail: 'The saved reminder does not confirm the exact reviewed comment text. Inspect the saved wording; no duplicate will be submitted.' };
  return { verified: false, detail: validation ? 'TitleVision reported: ' + validation : issue };
}
