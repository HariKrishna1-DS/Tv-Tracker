import { parts, inEastern, dateText, wallISO, easternISO, fiveWeekdays, workingDays, etaFields, resolveETA, parseDate } from './eta.js';
export { parts, inEastern, dateText, wallISO, easternISO, fiveWeekdays };
import { REASONS, STATE_TEMPLATES } from './policy.js';
import { latestEvidence, classifyDelay } from './evidence.js';
import { classifyTaskStatus, canProcessTaskStatus, statusRestriction } from './status.js';
export { REASONS };
export const BASE = 'https://tv.datatracetitle.com/';
export const QUEUE = BASE + 'Queues.aspx?qid=24003';
export const COMMENT = 'Hello, Order has been assigned to the abstractor, and we will ensure completion within SLA';
export const COMMENT_NOTE_LIMIT = 1000;
export const DEADLINE_POLICY = 'sla-v8-blank-five-weekdays';
export const GROUND_BLANK_POLICY = 'ground-blank-client-sla-v1';
const STATES = new Set('AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY'.split(' '));
export const clean = value => String(value ?? '').replace(/\s+/g, ' ').trim();
// Temporary rollout boundary: TitleVision's ClientReview Partner/Manager ETA
// mapping is not reconciled. Block this product, never the whole parent order.
export const CLIENT_REVIEW_PAUSED = 'ClientReview ETA updates are temporarily paused while the Partner/Manager date mismatch is investigated. Skipped; nothing will be submitted. Existing saves can be checked in History.';
export function clientReviewProduct(value) {
  const text = clean(value), name = text.toLowerCase().replace(/[^a-z0-9]/g, '');
  return name === 'clientreview' || /(?:\.{2,}|…)$/u.test(text) && name.length >= 9 && 'clientreview'.startsWith(name);
}
export function checkProductPolicy(...products) {
  if (products.some(clientReviewProduct)) throw new Review(CLIENT_REVIEW_PAUSED, 'Excluded');
}
export function checkPlanProducts(plan) { checkProductPolicy(plan?.order?.product, plan?.workflow?.product, plan?.notice_workflow?.product); }
export class Review extends Error { constructor(message, outcome = 'Needs review') { super(message); this.outcome = outcome; } }
export const assert = (condition, message) => { if (!condition) throw new Review(message); };
export const equal = (a, b) => stable(a) === stable(b);
export function stable(value) {
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + stable(value[k])).join(',') + '}';
  return JSON.stringify(value);
}
const pad = n => String(n).padStart(2, '0');
export function parseTime(value) {
  const m = clean(value).match(/^(\d{1,2})\/(\d{1,2})\/(\d{4}) (\d{1,2}):(\d{2})(?::(\d{2}))? ([AP]M)$/i);
  assert(m && +m[4] >= 1 && +m[4] <= 12 && +m[5] <= 59 && +(m[6] || 0) <= 59, 'A full date and time could not be read. Review this order.');
  return inEastern(+m[3], +m[1], +m[2], +m[4] % 12 + (m[7].toUpperCase() === 'PM' ? 12 : 0), +m[5], +(m[6] || 0));
}
// Queue ETA cells omit the year. Resolve only dates near today; a distant or
// ambiguous date must be checked on the order rather than guessed.
export function queueEtaTime(value, now = Date.now()) {
  try { return parseTime(value); } catch {}
  const m = clean(value).match(/^(\d{1,2})\/(\d{1,2}) (\d{1,2}):(\d{2}) ([AP]M)$/i);
  if (!m || +m[3] < 1 || +m[3] > 12 || +m[4] > 59) return null;
  const year = parts(now).year, choices = [];
  for (const y of [year - 1, year, year + 1]) {
    try { choices.push(inEastern(y, +m[1], +m[2], +m[3] % 12 + (m[5].toUpperCase() === 'PM' ? 12 : 0), +m[4])); } catch {}
  }
  choices.sort((a, b) => Math.abs(a - now) - Math.abs(b - now));
  return choices.length && Math.abs(choices[0] - now) <= 180 * 86400000 ? choices[0] : null;
}
export function related(w) { const p = parts(parseTime(w.arrival)); return `${w.product} (${dateText(parseTime(w.arrival))} ${pad(p.hour % 12 || 12)}:${pad(p.minute)} ${p.hour >= 12 ? 'PM' : 'AM'})`; }
export function orderURL(href) {
  const u = new URL(href, BASE);
  assert(u.origin === BASE.slice(0, -1) && u.pathname.toLowerCase() === '/orderoverview.aspx' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(u.searchParams.get('PublicOrderId') || '') && !u.username && !u.password, 'Unexpected order destination.');
  return u.href;
}
export async function hash(raw) { return [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw)))].map(n => n.toString(16).padStart(2, '0')).join(''); }
export async function orderKey(o) { return hash(o.url + '|' + wallISO(Math.floor(parseTime(o.arrival) / 60000) * 60000).replace('T', ' ') + '|' + o.product); }
export function matchWorkflow(order, workflows, sla = false) {
  const name = clean(order.product).toLowerCase(), truncated = /(?:\.\.|…)$/u.test(name), prefix = name.replace(/[. …]+$/u, '');
  assert(prefix, 'The queue product name is missing.');
  const matches = workflows.filter(w => !w.completed && !w.delivered && !w.cancelled && (sla || !w.suspended)
    && Math.floor(parseTime(w.arrival) / 60000) === Math.floor(parseTime(order.arrival) / 60000)
    && (truncated ? clean(w.product).toLowerCase().startsWith(prefix) : clean(w.product).toLowerCase() === name));
  assert(matches.length === 1, 'Could not uniquely match the active product and arrival time.');
  return matches[0];
}
export function slaTime(value) { const m = clean(value).match(/\b\d{1,2}\/\d{1,2}\/\d{4}\s+\d{1,2}:\d{2}(?::\d{2})?\s+[AP]M\b/i); assert(m, 'The product SLA/NB timestamp is unreadable.'); return parseTime(m[0]); }
export function groundTarget(sla, now = Date.now()) {
  const dates = [...clean(sla).matchAll(/\b\d{1,2}\/\d{1,2}\/\d{4}\b/g)]; assert(dates.length === 1, 'No single readable SLA/NB date.');
  let date;
  try { date = parseDate(dates[0][0]); } catch { throw new Review('The SLA/NB date is invalid. Review this order.'); }
  const target = inEastern(date.year, date.month, date.day); assert(target > now, 'SLA/NB at 5 PM Eastern is already past.'); return target;
}
export function groundBlankDeadline(order, workflow, now = Date.now()) {
  // The client already supplied this calendar date. Never advance it by the
  // shared Online working-day rule, including when it falls on a weekend.
  const target = groundTarget(workflow.sla, now);
  return { target, policy: GROUND_BLANK_POLICY, deadline_policy: { version: GROUND_BLANK_POLICY,
    state: clean(order.state).toUpperCase(), days: 0, red: order.sla_red === true, red_source: 'sla',
    base_date: etaFields(target).date, source: 'product-sla', day_type: 'calendar' } };
}
// Compute automatic defaults once from the original Eastern preview date. A
// reviewed ETA is authoritative and does not pass through this adjustment.
export function automaticDeadline(order, { previewDate = Date.now(), hasCurrentETA = false } = {}) {
  const state = clean(order?.state).toUpperCase();
  assert(STATES.has(state), 'A valid US state is required before calculating this ETA. Review the order state.');
  assert(typeof previewDate === 'number' && Number.isFinite(previewDate) || previewDate instanceof Date && Number.isFinite(+previewDate), 'The preview date is invalid. Run a fresh preview before calculating this ETA.');
  const red_source = hasCurrentETA ? 'eta' : 'sla', red = order[red_source + '_red'] === true;
  // An Online blank needs an initial five-working-day deadline even when its
  // SLA is healthy/non-red. The state/timer rule applies to filled comments.
  // This same calculation is used by preview and the final queue recheck.
  const days = !clean(order.eta_comment) || ['MD', 'PA'].includes(state) ? 5 : red ? 2 : 0;
  let target, base_date;
  try { target = workingDays(previewDate, days); const p = parts(previewDate); base_date = `${p.year}-${pad(p.month)}-${pad(p.day)}`; }
  catch { throw new Review('The preview date is invalid. Run a fresh preview before calculating this ETA.'); }
  return { target, policy: DEADLINE_POLICY, deadline_policy: { version: DEADLINE_POLICY, state, days, red, red_source, base_date, source: 'preview-date', day_type: 'weekdays' } };
}
export const DUE_WINDOW = 2 * 60 * 60 * 1000;
export function countdownMinutes(value) {
  const v = clean(value).toLowerCase().replace(/[−–]/g, '-');
  const m = v.match(/^([+-]?)\s*(?:(\d+)\s*d\s*)?(?:(\d+)\s*h\s*)?(?:(\d+)\s*m\s*)?(?:(\d+)\s*s\s*)?$/);
  if (!m || !m.slice(2).some(x => x !== undefined)) return null;
  return (m[1] === '-' ? -1 : 1) * ((+m[2] || 0) * 1440 + (+m[3] || 0) * 60 + (+m[4] || 0) + (+m[5] || 0) / 60);
}
export function queueState(value) { const minutes = countdownMinutes(value); return minutes === null ? 'unknown' : minutes < 0 || Object.is(minutes, -0) ? 'expired' : 'future'; }
export function queueEligibility(mode, order, now = Date.now()) {
  if (clientReviewProduct(order.product)) return { candidate: false, kind: 'product_paused', detail: CLIENT_REVIEW_PAUSED };
  if (mode === 'sla' && clean(order.mode).toLowerCase() !== 'online') return { candidate: false, kind: 'excluded', detail: 'Not an Online order. Use the Ground Orders workspace for Ground orders.' };
  if (mode === 'ground' && clean(order.mode).toLowerCase() !== 'ground') return { candidate: false, kind: 'excluded', detail: 'Not a Ground order. Not opened.' };
  const status = classifyTaskStatus(order.task_status);
  if (!canProcessTaskStatus(order.task_status, mode, !clean(order.eta_comment))) return { candidate: false, kind: status.countOnly ? 'workflow_suspended' : 'ignored_status', detail: statusRestriction(order.task_status) };
  // Only Ground opens every blank comment. Online must first qualify through
  // its timer; an empty comment changes the draft, never the scan scope.
  if (mode === 'ground' && !clean(order.eta_comment)) return { candidate: true, kind: 'initial', detail: 'Blank ETA comment: add the initial note.' };
  const windowMinutes = mode === 'sla' ? 120 : 0;
  // A current ETA takes precedence over an older red SLA timer.
  let eta = countdownMinutes(order.eta_due);
  if (eta === null) { const due = queueEtaTime(order.eta_due, now); if (due !== null) eta = (due - now) / 60000; }
  if (eta !== null) return { candidate: eta <= windowMinutes, kind: eta <= 0 ? 'overdue' : eta <= windowMinutes ? 'soon' : 'covered', detail: eta <= 0 ? 'Current ETA is overdue.' : eta <= windowMinutes ? 'Current ETA is due within 2 hours.' : 'Current ETA is outside this update window. Not opened.' };
  // A red ETA is an independent overdue signal even when its queue label is
  // not a parseable date/countdown. Open the product to verify its full ETA;
  // a healthy original SLA cannot hide that newer overdue deadline.
  if (order.eta_red) return { candidate: true, kind: 'overdue', detail: 'Red ETA timer: verify the full product deadline.' };
  const sla = countdownMinutes(order.sla_expiration);
  if (sla !== null) return { candidate: sla <= windowMinutes, kind: sla <= 0 ? 'overdue' : sla <= windowMinutes ? 'soon' : 'excluded', detail: sla <= 0 ? 'SLA timer is overdue.' : sla <= windowMinutes ? 'SLA timer is due within 2 hours.' : 'Timer is outside this update window. Not opened.' };
  return { candidate: !!order.sla_red, kind: order.sla_red ? 'overdue' : 'excluded', detail: order.sla_red ? 'Red SLA timer: verify the full deadline.' : 'No overdue or soon-due timer. Not opened.' };
}
export function futureETA(value, now = Date.now()) { try { return parseTime(value) > now; } catch { return false; } }
export function topClock(workflows) { const w = workflows.find(w => w.alarm_id); assert(w && clean(w.external_id), 'The top Add Reminder clock has no readable product identity.'); return w; }
export function remindersContent(rows) { return rows.map(r => [wallISO(parseTime(r.due)), clean(r.description), clean(r.related)]).sort((a, b) => stable(a).localeCompare(stable(b))); }
export function matchingReminders(rows, rel) { return rows.filter(r => clean(r.related) === clean(rel) && clean(r.description).startsWith('(ETA)')); }
export function pendingETAReview(snapshot, workflow) {
  // Only an explicit task or Accept/Deny controls establish approval status.
  // A blank queue cell or an Edit link alone cannot establish it.
  return !!workflow?.eta_review_pending || (snapshot.workflows || []).some(row => row.external_id === workflow.external_id && related(row) === related(workflow) && row.eta_review_pending) || matchingReminders(snapshot.reminders || [], related(workflow)).some(row => row.approval_state === 'pending');
}
export function checkETAReview(snapshot, workflow) {
  if (pendingETAReview(snapshot, workflow)) throw new Review('TitleVision has a pending ETAReview / manager approval for this product. Resolve the existing request before creating another ETA. Nothing was submitted.');
}
export function queueCommentMatches(value, comment) {
  const actual = clean(value), expected = clean(comment);
  if (actual === expected) return true;
  const abbreviated = actual.match(/^(.*?)(?:\.{2,3}|…)$/u), prefix = abbreviated && clean(abbreviated[1]);
  return !!prefix && prefix.length >= 24 && prefix.length < expected.length && expected.startsWith(prefix);
}
export function currentReminder(order, workflow, reminders, now = Date.now()) {
  const existing = matchingReminders(reminders, related(workflow));
  if (!existing.length) return null;
  const latest = Math.max(...existing.map(row => parseTime(row.due))), latestRows = existing.filter(row => parseTime(row.due) === latest);
  if (new Set(latestRows.map(row => clean(row.description))).size <= 1) return latestRows[0];
  // Manual corrections preserve earlier reminders at the same deadline. The
  // queue must identify exactly one current wording; DOM row order is no proof.
  const queueETA = queueEtaTime(order.eta_due, now);
  const matches = latestRows.filter(row => queueCommentMatches(order.eta_comment, clean(row.description).replace(/^\(ETA\)\s*/, '')));
  assert(queueETA !== null && Math.floor(queueETA / 60000) === Math.floor(latest / 60000) && matches.length === 1, 'The latest ETAs contain conflicting comments.');
  return matches[0];
}
export function checkFuture(workflow, workflows, reminders, now = Date.now(), window = 0) {
  if (reminders.some(r => clean(r.related) === related(workflow) && clean(r.description).startsWith('(ETA)') && parseTime(r.due) > now + window)) throw new Review('An existing ETA for this task is outside this update window.', 'Already updated');
}
function reminderMatchesQueueTime(order, eta, now) {
  const queueETA = queueEtaTime(order.eta_due, now);
  return queueETA !== null && Math.floor(queueETA / 60000) === Math.floor(eta / 60000);
}
function canReconcileReminder(order, workflow, snapshot, current, eta, now) {
  const product = related(workflow);
  return classifyTaskStatus(order.task_status).process && !snapshot.notes_issue &&
    !clean(order.eta_comment) && !order.eta_red &&
    (!clean(order.eta_due) || reminderMatchesQueueTime(order, eta, now)) &&
    parts(eta).second === 0 && !!reminderComment(current) &&
    snapshot.workflows.filter(row => clean(row.product) === clean(workflow.product) && related(row) === product).length === 1 &&
    matchingReminders(snapshot.reminders, product).filter(row => parseTime(row.due) === eta).length === 1;
}
function reminderComment(reminder) { return clean(reminder.description).replace(/^\(ETA\)\s*/, ''); }
async function reminderReview(order, workflow, snapshot, current, eta, now) {
  const comment = reminderComment(current), product = related(workflow);
  return { eta, comment, related: product, workflowId: workflow.external_id,
    id: await hash(stable([order.key, product, workflow.external_id, eta, comment])),
    canResolve: canReconcileReminder(order, workflow, snapshot, current, eta, now) };
}
export function policyReason(order) {
  const state = clean(order.state).toUpperCase(), client = clean(order.client).toUpperCase();
  if (state === 'MD' && client === 'TELSIX') return 'Judgment copies pending';
  if (['SC', 'LA', 'NC', 'WV', 'GA'].includes(state) && client === 'VYLLAMMP') return 'Attorney opinion pending';
  return state === 'PA' ? 'Prothonotary results pending' : '';
}
export function suggestReason(order, old, evidence) {
  if (evidence.issue) return { reason: '', reason_source: evidence.issue };
  for (const [text, label] of [[evidence.text, 'Latest relevant order comment ' + evidence.stamp], [old, 'Prior ETA wording']]) {
    if (!clean(text)) continue;
    const [reason, state] = classifyDelay(text);
    if (state === 'pending') return { reason, reason_source: label + ' suggests this reason; verify its current accuracy.' };
    if (['resolved', 'conflict', 'unclear'].includes(state)) return { reason: '', reason_source: `${label} is ${state}; review the current delay.` };
  }
  const reason = policyReason(order);
  return { reason, reason_source: reason ? 'State/client template suggestion. Verify every factual claim.' : 'No supported outstanding delay found. Review the order notes.' };
}
export function commentFor(plan, reason = plan.reason) {
  if (['excel', 'manual'].includes(plan.comment_review?.type)) return plan.comment_review.note;
  if (plan.action === 'correction') return plan.correction_original_comment;
  if (plan.action === 'initial') return plan.mode === 'ground' ? COMMENT : plan.timing ? `Hello, the SLA deadline ${plan.timing === 'soon' ? 'is approaching' : 'has passed'}. The revised ETA for this order is ${dateText(plan.target)} at ${etaFields(plan.target).label} Eastern.` : `Hello, the ETA for this order is ${dateText(plan.target)} at ${etaFields(plan.target).label} Eastern.`;
  if (plan.mode === 'ground' && !plan.action) return COMMENT;
  if (plan.comment_review?.type === 'custom') return `${plan.comment_review.note}\n\nThe revised ETA is ${dateText(plan.target)} at ${etaFields(plan.target).label} Eastern.`;
  const sourceDeadline = plan.old_reminder ? 'current ETA' : 'SLA deadline';
  if (!reason) return `Hello, the ${sourceDeadline} ${plan.timing === 'soon' ? 'is approaching' : 'has passed'}. The revised ETA for this order is ${dateText(plan.target)} at ${etaFields(plan.target).label} Eastern.`;
  assert(Object.hasOwn(REASONS, reason), 'Select a supported delay reason.');
  if (reason === policyReason(plan.order)) return STATE_TEMPLATES[reason].replace('{date}', dateText(plan.target).slice(0, 5));
  return (plan.timing === 'soon' ? 'Hello, ' : `Hello, the order could not be delivered within the ${plan.old_reminder ? 'previous ETA' : 'SLA deadline'} because `) + REASONS[reason] + '. The revised ETA is ' + dateText(plan.target) + ' at ' + etaFields(plan.target).label + ' Eastern.';
}
export function commentSelection(plan) {
  if (plan.comment_review) return { type: plan.comment_review.type, reason: plan.comment_review.reason || '', note: plan.comment_review.note || '' };
  return { type: plan.reason ? 'template' : 'neutral', reason: plan.reason || '', note: '' };
}
export function reviewComment(plan, choice, { reviewer, now = Date.now() } = {}) {
  checkPlanProducts(plan);
  if (choice?.type === 'manual') {
    assert(choice && typeof choice === 'object' && !Array.isArray(choice) && Object.keys(choice).every(k => ['type', 'reason', 'note'].includes(k)), 'Choose a valid comment option.');
    return reviewManualComment(plan, choice.note, { reviewer, now });
  }
  assert(plan?.action === 'revision', 'Ground initial comments use the standard wording.');
  assert(currentPlan(plan, now), 'The preview expired. Refresh this order before editing its comment.');
  assert(choice && typeof choice === 'object' && !Array.isArray(choice) && Object.keys(choice).every(k => ['type', 'reason', 'note'].includes(k)), 'Choose a valid comment option.');
  assert(['neutral', 'template', 'custom'].includes(choice.type), 'Choose a comment template or custom situation note.');
  assert(typeof reviewer === 'string' && clean(reviewer), 'Connect to TitleVision before preparing a comment.');
  assert(choice.type === 'neutral' || !plan.notes_issue, 'The order notes could not be read. Refresh this order before choosing a specific explanation, or use the neutral update.');
  const reason = choice.type === 'template' ? choice.reason : '';
  assert(choice.type !== 'template' || typeof reason === 'string' && Object.hasOwn(REASONS, reason), 'Select a supported delay reason.');
  let note = '';
  if (choice.type === 'custom') {
    assert(typeof choice.note === 'string' && choice.note.length <= COMMENT_NOTE_LIMIT, `Keep the situation note to ${COMMENT_NOTE_LIMIT} characters.`);
    assert(!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(choice.note), 'Remove unsupported control characters from the note.');
    note = choice.note.replace(/\r\n?/g, '\n').trim();
    assert(note.length >= 10, 'Write a situation note of at least 10 characters. Pace adds the ETA for you.');
  }
  const comment_review = { type: choice.type, reason, note, by: clean(reviewer), at: new Date(now).toISOString(), original_comment: plan.comment_review?.original_comment || plan.comment };
  const next = { ...plan, reason, comment_review, reason_source: choice.type === 'neutral' ? 'Neutral ETA update selected. No delay cause is stated.' : choice.type === 'custom' ? 'Situation note prepared by the operator. Review its accuracy before saving.' : 'Template selected by the operator. Verify every factual claim before saving.' };
  next.comment = commentFor(next);
  return next;
}
// Excel review is explicit operator wording. Preserve the exact approved text
// and the independently computed ETA/product identity; never turn sheet cells
// into a replacement plan.
export function reviewExcelComment(plan, comment, { reviewer, now = Date.now() } = {}) {
  checkPlanProducts(plan);
  assert(plan && ['initial', 'revision', 'correction'].includes(plan.action) && currentPlan(plan, now), 'The preview expired. Scan again before using this workbook.');
  assert(typeof reviewer === 'string' && clean(reviewer), 'Connect to TitleVision before reviewing Excel comments.');
  assert(typeof comment === 'string' && comment.trim().length > 0 && comment.length <= COMMENT_NOTE_LIMIT, `The reviewed ETA comment must contain 1–${COMMENT_NOTE_LIMIT} characters.`);
  assert(!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(comment), 'Remove unsupported control characters from the reviewed comment.');
  assert(plan.action === 'initial' || !plan.notes_issue, 'Order notes could not be read. Refresh this order before replacing its comment.');
  assert(plan.action !== 'correction' || plan.eta_review?.baseline_target !== undefined && plan.target !== plan.eta_review.baseline_target || clean(comment) !== clean(plan.correction_original_comment), 'Change the current ETA comment before approving a correction.');
  return { ...plan, reason: '', comment, reason_source: 'Exact ETA comment reviewed in Excel by the operator.', comment_review: { type: 'excel', reason: '', note: comment, by: clean(reviewer), at: new Date(now).toISOString(), original_comment: plan.comment_review?.original_comment || plan.comment } };
}
export function reviewManualComment(plan, comment, { reviewer, now = Date.now() } = {}) {
  const reviewed = reviewExcelComment(plan, comment, { reviewer, now });
  return { ...reviewed, reason_source: plan.action === 'correction' ? 'Manual ETA correction reviewed by the operator.' : 'Exact ETA comment reviewed by the operator.', comment_review: { ...reviewed.comment_review, type: 'manual' } };
}
export function reviewETA(plan, values, { reviewer, now = Date.now(), source = 'excel' } = {}) {
  const eta = resolveETA(values.date, values.time);
  assert(eta.target > now, 'The selected ETA must be in the future.');
  const base = plan.eta_review?.baseline_target ?? plan.target;
  const next = { ...plan, target: eta.target, eta_review: { baseline_target: base, date: eta.date, time: eta.time, target: eta.target, by: reviewer, source } };
  const reviewed = source === 'manual' ? reviewManualComment(next, values.comment, { reviewer, now }) : reviewExcelComment(next, values.comment, { reviewer, now });
  return reviewed;
}
export async function makeCorrectionPlan(mode, order, snapshot, account, now = Date.now(), { reconcile = false } = {}) {
  checkProductPolicy(order.product);
  assert(['ground', 'sla'].includes(mode) && clean(order.mode).toLowerCase() === (mode === 'ground' ? 'ground' : 'online'), 'This order is outside the selected workflow.');
  if (!classifyTaskStatus(order.task_status).process) throw new Review(statusRestriction(order.task_status), 'Excluded');
  assert(!snapshot.notes_issue, 'Order notes could not be read. Refresh this order before correcting its comment.');
  const workflow = matchWorkflow(order, snapshot.workflows, true), current = currentReminder(order, workflow, snapshot.reminders, now);
  checkProductPolicy(workflow.product);
  checkETAReview(snapshot, workflow);
  assert(workflow.alarm_id && current, 'A current ETA on the matching product is required before correcting its comment.');
  const target = parseTime(current.due), original = reminderComment(current);
  assert(parts(target).second === 0, 'This ETA includes seconds that the reminder form cannot preserve. Correct its comment directly in TitleVision to keep the exact ETA time.');
  if (reconcile && mode === 'ground' && !clean(order.eta_comment)) {
    assert(target > now && canReconcileReminder(order, workflow, snapshot, current, target, now),
      'The current reminder no longer qualifies for correction in Tracker. Refresh this order and check the reminder.');
  } else {
    assert(target > now && reminderMatchesQueueTime(order, target, now), 'The queue and product must show the same future ETA before correcting its comment.');
    assert(original && queueCommentMatches(order.eta_comment, original), 'The queue ETA comment does not match the current product reminder. Refresh the queue before correcting it.');
  }
  const reminders_before = remindersContent(snapshot.reminders), rel = related(workflow);
  return { mode, action: 'correction', order, workflow, notice_workflow: workflow, account, scanned_at: now, target, related: rel, base_eta: easternISO(target), old_reminder: current,
    reason: '', reason_source: 'Edit the current comment. Its ETA date and time will stay unchanged.', comment: original, correction_original_comment: original,
    reminders_before, notes_snapshot: snapshot.notes || [], notes_issue: '', policy: 'eta-comment-correction-v1', auto_ready: false,
    ...(reconcile ? { reconcile_reminder: true, reminder_review: await reminderReview(order, workflow, snapshot, current, target, now) } : {}),
    operation_key: 'eta-correction:' + await hash(stable([account, order.key, workflow.external_id, rel, easternISO(target), reminders_before])) };
}
export async function makePlan(mode, order, snapshot, account, now = Date.now(), scanTime = now) {
  checkProductPolicy(order.product);
  if (!canProcessTaskStatus(order.task_status, mode, !clean(order.eta_comment))) throw new Review(statusRestriction(order.task_status), 'Excluded');
  const blankGround = !clean(order.eta_comment), scope = queueEligibility(mode, order, now);
  assert(scope.candidate, scope.detail);
  const { workflows, reminders, notes = [] } = snapshot, workflow = matchWorkflow(order, workflows, true);
  checkProductPolicy(workflow.product);
  checkETAReview(snapshot, workflow);
  // TitleVision writes ETA Comments on the product whose clock is opened.
  // The first clock in the table may belong to a completed, unrelated product.
  const destination = workflow;
  assert(destination.alarm_id, 'The matching product has no Add Reminder clock.');
  const old = currentReminder(order, workflow, reminders, now), latest = old ? parseTime(old.due) : -Infinity, initial = blankGround && !old;
  // A blank queue cell is not proof that no ETA exists. An overdue reminder
  // still needs its normal revision; a current reminder needs reconciliation,
  // not a second initial notice at an invented or duplicate deadline.
  if (blankGround && old && latest > now) {
    const review = new Review('The queue ETA comment is blank, but a current ETA already exists for this product. Refresh the queue and check the existing reminder; no duplicate was submitted.');
    if (mode === 'ground') review.reminder_review = await reminderReview(order, workflow, snapshot, old, latest, now);
    throw review;
  }
  // A blank ETA comment does not mean the order has no notes. Final review
  // keeps approved wording as Excel/manual values even when it is unchanged.
  // Preserve the actual evidence so the form can detect real concurrent edits.
  let plan = { mode, action: initial ? 'initial' : 'revision', order, workflow, account, scanned_at: now, reason: '', reason_source: '', notes_snapshot: notes, notes_issue: snapshot.notes_issue || '', reminders_before: remindersContent(reminders) };
  const automatic = mode === 'ground' && blankGround ? groundBlankDeadline(order, workflow, now)
    : automaticDeadline(order, { previewDate: scanTime, hasCurrentETA: !!old });
  if (initial) {
    const { target } = automatic;
    assert(target > now, 'The automatic ETA at 5 PM Eastern has already passed. Review the deadline manually.');
    if (mode === 'sla') { try { const base = slaTime(workflow.sla); if (base <= now + DUE_WINDOW) Object.assign(plan, {base_eta: easternISO(base), timing: base > now ? 'soon' : 'overdue'}); } catch {} }
    plan = { ...plan, ...automatic, notice_workflow: destination, operation_key: 'initial:v2:' + await hash(stable([account, order.key, workflow.external_id, related(workflow)])), auto_ready: true };
  } else {
    const window = mode === 'sla' ? DUE_WINDOW : 0;
    checkFuture(workflow, workflows, reminders, now, window);
    assert(old || !clean(order.eta_comment), 'Queue ETA comment has no matching product ETA. Review the order manually.');
    const base = old ? parseTime(old.due) : slaTime(workflow.sla), { target } = automatic;
    if (base > now + window) throw new Review('The verified deadline is outside this update window.', 'Already updated');
    assert(target > now, 'The automatic ETA at 5 PM Eastern has already passed. Review the deadline manually.');
    const evidence = latestEvidence(workflow, workflows, notes);
    plan = { ...plan, ...automatic, timing: base > now ? 'soon' : 'overdue', notice_workflow: destination, base_eta: easternISO(base), old_reminder: old || null, ...suggestReason(order, old?.description || order.eta_comment, evidence), evidence_text: evidence.text };
    const template = plan.reason && plan.reason === policyReason(order);
    if (template || snapshot.notes_issue) plan.reason = '';
    plan.auto_ready = true;
    if (!plan.reason) plan.reason_source = 'Neutral ETA update ready. No unverified delay cause will be stated.';
    // Include the exact source deadline, target and policy in the identity.
    // Journal checks also block matching prior revisions across policies.
    plan.operation_key = 'eta-ext:' + await hash(stable([account, order.url, workflow.external_id, destination.external_id, plan.base_eta, easternISO(target), plan.policy]));
  }
  plan.related = related(plan.notice_workflow);
  plan.comment = commentFor(plan);
  return plan;
}
export const currentPlan = (plan, now = Date.now()) => now >= plan.scanned_at && now - plan.scanned_at <= 1800000 && plan.target > now;
// A verified receipt is display data only; it cannot be reused as an approval.
export function savedUpdate(plan) {
  return { key: plan.operation_key, eta: plan.target, comment: plan.comment, action: plan.action,
    base_eta: plan.base_eta || '', base_source: plan.old_reminder ? 'Previous ETA' : 'Product SLA',
    source_sla: plan.workflow?.sla || '', related: plan.related,
    deadline_policy: plan.deadline_policy ? structuredClone(plan.deadline_policy) : null,
    comment_review: plan.comment_review ? structuredClone(plan.comment_review) : null };
}
export function stableOrder(order) { const { sla_expiration, sla_red, eta_red, queue_fields, assigned_user, last_user, ...rest } = order; if (countdownMinutes(rest.eta_due) !== null) rest.eta_due = 'countdown'; return rest; }
export function unchangedPlan(a, b) {
  // Appending a reminder can renumber Telerik edit controls on older rows.
  // Their due date, comment and product are the evidence; those controls are
  // never used by Pace to change an existing reminder.
  const oldReminder = value => value ? remindersContent([value])[0] : value;
  return equal(stableOrder(a.order), stableOrder(b.order)) && ['workflow', 'account', 'target', 'notice_workflow', 'reminders_before', 'notes_snapshot'].every(k => equal(a[k], b[k])) && equal(oldReminder(a.old_reminder), oldReminder(b.old_reminder)) && (a.notes_issue || '') === (b.notes_issue || '');
}
// Manual/Excel wording is approved verbatim. Display-normalized descriptions
// can establish product/content identity, but cannot establish exact wording.
export function savedCommentEvidence(rows, plan) {
  const exactRequired = ['manual', 'excel', 'custom'].includes(plan.comment_review?.type);
  const candidates = rows.filter(row => {
    try { return wallISO(parseTime(row.due)) === wallISO(plan.target) && clean(row.related) === clean(plan.related) && clean(row.description) === clean('(ETA) ' + plan.comment); }
    catch { return false; }
  });
  const row = candidates.length === 1 ? candidates[0] : null;
  const raw = row && (Object.hasOwn(row, 'description_raw') ? row.description_raw : row.description);
  const observed_comment = typeof raw === 'string' && raw.startsWith('(ETA) ') ? raw.slice(6) : null;
  return { exact: !exactRequired || !!row && typeof raw === 'string' && raw === '(ETA) ' + plan.comment, exactRequired, observed_comment, commentMismatch: exactRequired && !!row && (typeof raw !== 'string' || raw !== '(ETA) ' + plan.comment) };
}
export function savedExactly(rows, plan) {
  try {
    const added = [wallISO(plan.target), clean('(ETA) ' + plan.comment), clean(plan.related)];
    if (plan.reminders_before.some(r => equal(r, added))) return false;
    const expected = [...plan.reminders_before, added].sort((a, b) => stable(a).localeCompare(stable(b)));
    return equal(remindersContent(rows), expected) && savedCommentEvidence(rows, plan).exact;
  } catch { return false; }
}
// Reconciliation is read-only and may run long after other legitimate reminders
// were appended. Require one exact expected ETA and preservation of the baseline.
export function confirmedSaved(rows, plan) {
  try {
    const expected = [wallISO(plan.target), clean('(ETA) ' + plan.comment), clean(plan.related)];
    const contents = remindersContent(rows), baseline = plan.reminders_before;
    if (!Array.isArray(baseline) || baseline.some(r => equal(r, expected))) return false;
    if (contents.filter(r => equal(r, expected)).length !== 1) return false;
    const remaining = contents.slice();
    for (const old of baseline) { const index = remaining.findIndex(r => equal(r, old)); if (index < 0) return false; remaining.splice(index, 1); }
    return savedCommentEvidence(rows, plan).exact;
  } catch { return false; }
}
export function csv(rows) {
  return '\uFEFF' + rows.map(row => row.map(v => { let s = String(v ?? ''); if (/^[\s]*[=+@-]/.test(s)) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"'; }).join(',')).join('\r\n');
}
