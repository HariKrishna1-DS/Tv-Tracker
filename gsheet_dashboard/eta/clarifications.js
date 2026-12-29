import { PortalSession } from './session.js';
import { Site } from './lib/site.js';
import { assert, clean, inEastern, orderURL, parseTime, slaTime } from './lib/rules.js';

const workflowReason = 'Workflow Suspended';
const taskReason = 'Task Suspended - Cannot Complete Order';
const normalize = value => clean(value).toLowerCase().replace(/[–—]/g, '-');

function field(order, pattern) {
  return order.queue_fields?.find(item => pattern.test(item.name))?.value || '';
}

export function clarificationReason(order) {
  const status = normalize(order.task_status);
  if (/^workflow\s*suspended\b/.test(status) ||
      /^(true|yes|1)$/i.test(field(order, /^(Workflow\s*Suspended|Is Suspended)$/i))) return workflowReason;
  if (/^blocked\b/.test(status)) return 'Blocked';
  if (/^task\s*suspended\b/.test(status)) {
    const reasons = order.queue_fields?.filter(item =>
      /^(comments?|suspend(?:ed)? reason|reason|task name|task comments?)$/i.test(item.name)) || [];
    if ([status, ...reasons.map(item => item.value)].some(value => /\bcannot\s+complete\s+order\b/i.test(value))) return taskReason;
  }
  return '';
}

function stamp(value, parse = parseTime) {
  if (!value) return null;
  try {
    const iso = clean(value).match(/^(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d)(?::(\d\d))?$/);
    if (iso) return inEastern(+iso[1], +iso[2], +iso[3], +iso[4], +iso[5], +(iso[6] || 0));
    return parse(value);
  } catch { return null; }
}

function productFor(order, workflows) {
  if (order.workflowId) {
    const saved = workflows.filter(item => item.public_id === order.workflowId);
    assert(saved.length === 1, 'The tracked TitleVision workflow could not be verified.');
    return saved[0];
  }
  const name = normalize(order.product);
  const prefix = name.replace(/(?:\.{2,}|…)$/, '').trim();
  const matching = workflows.filter(item => prefix && (prefix === name
    ? normalize(item.product) === name : normalize(item.product).startsWith(prefix)));
  assert(new Set(matching.map(item=>normalize(item.product))).size === 1,
    'Check the product name in TitleVision.');
  const open = matching.filter(item => !item.completed && !item.cancelled);
  // Once a tracked workflow has closed, its own arrival still identifies the
  // correct historical row. A fresh queue entry follows the newest open task.
  const prior = order.workflowArrival || order.arrival;
  const candidates = open.length && !order.workflowArrival ? open : matching.filter(item =>
    prior && Math.floor(stamp(item.arrival)/60000) === Math.floor(prior/60000));
  const newest = Math.max(...candidates.map(item=>stamp(item.arrival) || 0));
  const matches = candidates.filter(item => stamp(item.arrival) === newest);
  assert(matches.length === 1, 'Check the product and arrival time in TitleVision.');
  return matches[0];
}

function latestArrival(workflow) {
  const open = (workflow.tasks || []).filter(task => !task.completed).map(task=>stamp(task.arrival));
  if (open.length) {
    assert(open.every(Boolean), 'An open task has an unreadable Arrival Time.');
    return Math.max(...open);
  }
  return stamp(workflow.arrival);
}

function eventsFor(snapshot, workflow, arrival) {
  const events = [];
  for (const note of snapshot.notes) {
    const tag = note.text.match(/Product\s*\[([^\]]+)\](?:\s*\(WFID:\s*\d+\))?/i);
    const text = clean(tag ? note.text.replace(tag[0], '') : note.text);
    const reply = /^continue\s*[-–—]/i.test(text);
    const reason = clarificationReason({ task_status: text });
    if (!reply && !reason) continue;
    const time = stamp(note.timestamp);
    if (time && time < arrival) continue;
    if (tag && normalize(tag[1]) !== normalize(workflow.product)) continue;
    const candidates = snapshot.workflows.filter(item => {
      if (tag && normalize(item.product) !== normalize(tag[1])) return false;
      const start = stamp(item.arrival), end = stamp(item.completed) || stamp(item.cancelled);
      return !time || ((!start || start <= time) && (!end || time <= end));
    });
    events.push({ time, reason, reply, ambiguous: candidates.length !== 1 || candidates[0] !== workflow || !time });
  }
  return events;
}

// Keep prior suspensions even after the portal clears Suspend Time on resumption.
// A later suspension bounds the previous cycle's eligible Continue comments.
export function reconcile(order, previous, snapshot) {
  const workflow = productFor(order, snapshot.workflows);
  const workflowArrival = stamp(workflow.arrival);
  const taskArrival = latestArrival(workflow);
  assert(workflowArrival && taskArrival, 'Arrival Time could not be verified.');
  const completed = stamp(workflow.completed);
  const deadline = stamp(workflow.sla, slaTime);
  const events = eventsFor(snapshot, workflow, workflowArrival);
  const starts = new Map(previous.filter(row => row.out).map(row => [row.out, row]));
  const suspended = stamp(workflow.suspended) || order.queueOut;
  // Keep an explicit early suspension so it can be classified outside the SLA window.
  if (suspended && !starts.has(suspended)) {
    starts.set(suspended, { reason: order.reason });
  }
  for (const event of events) {
    if (!event.reason || event.ambiguous) continue;
    // Product times can include seconds while comments have minute precision.
    if (![...starts.keys()].some(time => Math.floor(time / 60000) === Math.floor(event.time / 60000))) {
      starts.set(event.time, { reason: event.reason });
    }
  }
  const times = [...starts.keys()].sort((a,b) => a-b);
  if (!times.length) times.push(null);
  return times.map((out, index) => {
    const next = times[index + 1];
    const saved = starts.get(out) || previous.find(row => !row.out);
    const arrival = saved?.workflowArrival && saved.arrival ? saved.arrival : taskArrival;
    const sla = next && saved?.sla ? saved.sla : deadline || saved?.sla || null;
    const replies = events.filter(event => event.reply && event.time > out && (!next || event.time < next)
      && (!completed || event.time <= completed));
    const valid = replies.filter(event => !event.ambiguous).map(event => event.time);
    if (saved?.received && saved.received > out && (!next || saved.received < next) &&
        (!completed || saved.received <= completed)) valid.push(saved.received);
    const received = out && valid.length ? Math.max(...valid) : null;
    let issue = snapshot.notes_issue || '';
    if (!out) issue = 'Suspend Time unavailable. Check the order history.';
    else if (events.some(event => !event.time || (event.ambiguous && event.time >= out && (!next || event.time < next)))) {
      issue = 'A comment could not be matched to one product and time.';
    } else if (!received && (next || completed || workflow.cancelled)) issue = 'No matching Continue comment before this cycle ended.';
    else if (workflow.completed && !completed) issue = 'Completed Time could not be verified.';
    const replyPending = !issue && !received;
    if (!issue && !sla) issue = 'SLA/NB has no readable deadline.';
    return {
      key: order.key, number: order.number, url: order.url, product: workflow.product,
      workflowId: workflow.public_id, workflowArrival, arrival, reason: saved?.reason || order.reason,
      out, received, sla, completed, issue, cancelled: !!workflow.cancelled,
      closedCycle: !!next, replyPending, firstComment: (next && saved?.firstComment) || snapshot.firstComment || null
    };
  });
}

export async function scanClarifications(site, previous) {
  const active = await site.queue('clarifications');
  const ground = await site.queue('clarifications-ground');
  assert(ground.account === active.account, 'TitleVision account changed during the check.');
  const history = new Map();
  for (const row of previous) {
    if (!history.has(row.key)) history.set(row.key, []);
    history.get(row.key).push(row);
  }
  const pending = new Map();
  for (const [key, rows] of history) {
    const latest = rows.at(-1);
    if ((!latest.completed && !latest.cancelled) || latest.issue) pending.set(key, latest);
  }
  const queued = new Set();
  for (const item of [...active.orders, ...ground.orders]) {
    const reason = clarificationReason(item);
    if (!reason) continue;
    const arrival = stamp(item.arrival);
    const key = JSON.stringify([new URL(item.url).searchParams.get('PublicOrderId'), normalize(item.product), arrival || item.arrival]);
    const queueOut = stamp(field(item, /^(Suspend|Suspended|Suspension) Time$/i));
    queued.add(key);
    pending.set(key, {
      key, number: item.number, url: item.url, product: item.product, arrival, reason,
      workflowId: history.get(key)?.at(-1)?.workflowId, queueOut: queueOut || pending.get(key)?.queueOut
    });
  }
  const snapshots = new Map();
  for (const [key, order] of pending) {
    site.checkStop();
    const prior = history.get(key) || [];
    try {
      const url = orderURL(order.url);
      if (!snapshots.has(url)) {
        const page = await site.tab('detailTab', url);
        snapshots.set(url, await site.call(page, 'clarification', { order, account: active.account }));
      }
      const snapshot = snapshots.get(url);
      const workflow = productFor(order, snapshot.workflows);
      // The two queues may report different precision for the same workflow.
      // Reuse its original history key so a refresh cannot create another cycle.
      const canonical = !prior.length && [...history].find(([,rows]) => {
        const first = rows[0];
        if (first.url !== order.url) return false;
        if (workflow.public_id) return first.workflowId === workflow.public_id;
        return first.workflowArrival === stamp(workflow.arrival) && normalize(first.product) === normalize(workflow.product);
      })?.[0];
      const target = canonical || key;
      if (queued.has(key)) queued.add(target);
      history.set(target, reconcile({...order,key:target}, history.get(target) || [], snapshot));
    } catch (error) {
      if (error.code === 'TV_SIGN_IN_REQUIRED' || error.code === 'TV_NETWORK_LOSS') throw error;
      const fallback = prior.length ? prior : [{ ...order, out: order.queueOut || null }];
      history.set(key, fallback.map((row, index) => index === fallback.length - 1 ?
        { ...row, replyPending:false, issue: error.message || 'Could not read the order.' } : row));
    }
  }
  return [...history.values()].flatMap(rows => rows.map((row,index) => ({
    ...row, active: queued.has(row.key) && index === rows.length - 1
  })));
}

export async function checkClarifications({ headless, rows }, signal) {
  const browser = new PortalSession(headless);
  const close = () => browser.close().catch(() => {});
  signal.addEventListener('abort', close, { once: true });
  try {
    const site = new Site(() => signal.throwIfAborted(), browser);
    return await scanClarifications(site, rows);
  } finally {
    signal.removeEventListener('abort', close);
    await close();
  }
}
