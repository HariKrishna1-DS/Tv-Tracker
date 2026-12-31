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

const productTag = /Product\s*\[([^\]]+)\](?:\s*\(WFID:\s*(\d+)\))?/i;
function eventsFor(snapshot, workflow, arrival) {
  const events = [];
  for (const note of snapshot.notes) {
    const tag = note.text.match(productTag);
    const text = clean(tag ? note.text.replace(tag[0], '') : note.text);
    const reply = /^continue\s*[-–—]/i.test(text);
    const partner = /^(?:suspend:\s*)?\[ext\]\s*[-–—]\s*partner cannot complete order\b/i.test(text);
    const reason = partner || /^cannot complete order\s*[-–—]/i.test(text) ? taskReason : clarificationReason({task_status:text});
    if (!reply && !reason) continue;
    const time = stamp(note.timestamp);
    if (time && time < arrival) continue;
    if (tag && normalize(tag[1]) !== normalize(workflow.product)) continue;
    const candidates = snapshot.workflows.filter(item => {
      if (tag && normalize(item.product) !== normalize(tag[1])) return false;
      if (tag?.[2] && item.wfid && String(item.wfid) !== tag[2]) return false;
      const start = stamp(item.arrival), end = stamp(item.completed) || stamp(item.cancelled);
      return !time || ((!start || start <= time) && (!end || time <= end));
    });
    if (!candidates.includes(workflow)) continue;
    const signature = JSON.stringify([time, normalize(text), note.user]);
    // The partner and originator often log the same message with different workflow IDs.
    const mirror = tag?.[2] && events.find(e => e.signature === signature && e.wfids.size && !e.wfids.has(tag[2]));
    if (mirror) { mirror.wfids.add(tag[2]); continue; }
    events.push({time, reason, reply, partner, signature, wfids:new Set(tag?.[2] ? [tag[2]] : []),
      position:note.position, ambiguous:candidates.length !== 1 || !time,
      comment:{timestamp:note.timestamp,user:note.user || '',text:note.text}});
  }
  // The external suspension is supporting evidence for the request, not another request.
  return events.filter(e => !e.partner || !events.some(other => other.reason && !other.partner
    && !other.ambiguous && minute(other.time) === minute(e.time)));
}

const minute = value => Math.floor(value / 60000);
function matchesTime(note, time, allowMinute=false) {
  const at = stamp(note?.timestamp);
  return !!(time && note?.text && at && (at===time || (allowMinute && minute(at)===minute(time))));
}

function needsComments(row) {
  return (row.received && !matchesTime(row.replyComment, row.received)) ||
    (row.out && (row.firstComment || !row.cycleId) && !matchesTime(row.firstComment, row.out, true));
}

// A partner suspension can be logged under the external workflow only.
// Require a same-minute link from the tracked workflow to that partner.
function partnerSuspension(notes, workflow, out) {
  if (!workflow.wfid) return null;
  const sameTime = notes.filter(note=>matchesTime(note,out,true) &&
    normalize(note.text.match(productTag)?.[1])===normalize(workflow.product));
  const linked = new Set(sameTime.filter(note=>note.text.match(productTag)?.[2]===String(workflow.wfid))
    .map(note=>note.text.match(/suspended partner wf:\s*(\d+)\b/i)?.[1]).filter(Boolean));
  const partners = sameTime.filter(note=>linked.has(note.text.match(productTag)?.[2]) &&
    /\[ext\]\s*[-–—]\s*partner cannot complete order\b/i.test(note.text));
  if (partners.length!==1) return null;
  const {timestamp,user,text} = partners[0];
  return {timestamp,user:user || '',text};
}

function recoverComments(rows, snapshot) {
  const workflow = productFor(rows.at(-1), snapshot.workflows);
  const events = eventsFor(snapshot, workflow, stamp(workflow.arrival)).filter(e=>!e.ambiguous);
  // Older records combined several requests into one row. Match each saved
  // endpoint independently, without moving it to a newer request or reply.
  for (const row of rows) {
    if (!needsComments(row)) continue;
    for (const [key,time,reply] of [['firstComment',row.out,false],['replyComment',row.received,true]]) {
      if (!time || matchesTime(row[key],time,!reply)) continue;
      const matches = events.filter(e=>e.reply===reply && matchesTime(e.comment,time,!reply));
      if (matches.length===1) row[key]=matches[0].comment;
      else if (!matches.length && !reply) row[key]=partnerSuspension(snapshot.notes,workflow,time);
      else if (matches.length>1 && row.cycleId) {
        const cycle = reconcile(row,rows,snapshot).find(c=>c.cycleId===row.cycleId && c.out===row.out && c.received===row.received);
        if (matchesTime(cycle?.[key],time,!reply)) row[key]=cycle[key];
      }
    }
  }
}

function before(a,b) {
  if (a.time !== b.time) return a.time < b.time;
  // TitleVision lists the newest event first.
  return Number.isInteger(a.position) && Number.isInteger(b.position) && a.position > b.position;
}

export function reconcile(order, previous, snapshot) {
  const workflow = productFor(order, snapshot.workflows);
  const workflowArrival = stamp(workflow.arrival);
  const taskArrival = latestArrival(workflow);
  assert(workflowArrival && taskArrival, 'Arrival Time could not be verified.');
  const completed = stamp(workflow.completed);
  const deadline = stamp(workflow.sla, slaTime);
  const events = eventsFor(snapshot, workflow, workflowArrival);
  const starts = events.filter(e => e.reason && !e.ambiguous)
    .sort((a,b) => a.time-b.time || (b.position ?? 0)-(a.position ?? 0));
  const ids = new Map();
  for (const e of starts) {
    const occurrence = ids.get(e.time) || 0;
    ids.set(e.time,occurrence+1);
    e.cycleId = String(e.time)+'/'+occurrence;
  }
  // Keep known cycles when resumption clears the product's Suspended Time.
  for (const saved of previous.filter(r=>r.out)) {
    const matching = starts.find(e=>!e.saved && e.cycleId===saved.cycleId && saved.cycleId)
      || starts.find(e=>!e.saved && (e.time===saved.out || (!saved.cycleId && minute(e.time)===minute(saved.out))));
    if (matching) matching.saved=saved;
    else starts.push({time:saved.out,cycleId:saved.cycleId || String(saved.out)+'/0',saved});
  }
  const suspended = stamp(workflow.suspended) || order.queueOut;
  const internal = suspended && snapshot.notes.some(note =>
    /\[int\]\s*[-–—]\s*TV\s+(?:auto[ -]?suspend|(?:auto|manual)\s+logout)/i.test(note.text) &&
    minute(stamp(note.timestamp)) === minute(suspended) &&
    (!/Product\s*\[/i.test(note.text) || normalize(note.text).includes('product ['+normalize(workflow.product)+']')));
  if (suspended && !internal && !starts.some(e=>minute(e.time)===minute(suspended))) {
    starts.push({time:suspended,cycleId:String(suspended)+'/0'});
  }
  if (!starts.length) starts.push({time:null});
  starts.sort((a,b)=>a.time-b.time);
  return starts.map((start, index) => {
    const next = starts[index+1], out=start.time;
    const saved = start.saved || previous.find(row=>!row.out);
    const arrival = saved?.workflowArrival && saved.arrival ? saved.arrival : taskArrival;
    // A later SLA adjustment must not change the outcome of an earlier reply.
    const sla = (next || saved?.received) && saved?.sla ? saved.sla : deadline || saved?.sla || null;
    const inCycle = event => before(start,event) && (!next || before(event,next)) && (!completed || event.time<=completed);
    // Keep the comment attached to the event that sets In Time. The portal
    // lists the newest row first when two replies share a timestamp.
    let reply = null;
    for (const event of events) {
      if (event.reply && !event.ambiguous && inCycle(event) && (!reply || before(reply,event))) reply=event;
    }
    if (saved?.received && inCycle({time:saved.received}) && (!reply || saved.received>reply.time)) {
      reply={time:saved.received,comment:matchesTime(saved.replyComment,saved.received) ? saved.replyComment : null};
    }
    let received = out && reply ? reply.time : null;
    let issue = snapshot.notes_issue || '';
    const uncertain=events.some(e=>!e.time || ((e.ambiguous || ((e.reply || e.reason) && e!==start &&
      e.time===out && !before(e,start) && !before(start,e))) && e.time>=out && (!next || e.time<=next)));
    if (!out) issue = 'Suspend Time unavailable. Check the order history.';
    else if (uncertain) { issue='A comment could not be matched to one product and time.'; received=null; }
    else if (!received && (next || completed || workflow.cancelled)) issue = 'No matching Continue comment before this cycle ended.';
    else if (workflow.completed && !completed) issue = 'Completed Time could not be verified.';
    const replyPending = !issue && !received;
    if (!issue && !sla) issue = 'SLA/NB has no readable deadline.';
    const savedComment = matchesTime(saved?.firstComment,out,true) ? saved.firstComment : null;
    return {
      key: order.key, cycleId:start.cycleId, number: order.number, url: order.url, product: workflow.product,
      workflowId: workflow.public_id, workflowArrival, arrival, reason: (!next && order.reason) || saved?.reason || start.reason || order.reason,
      out, received, sla, completed, issue, cancelled: !!workflow.cancelled,
      closedCycle: !!next, replyPending, firstComment:start.comment || savedComment || partnerSuspension(snapshot.notes,workflow,out),
      replyComment:received ? reply.comment || null : null
    };
  });
}

export async function scanClarifications(site, previous) {
  const started = Date.now();
  const active = await site.queue('clarifications');
  const ground = await site.queue('clarifications-ground');
  assert(ground.account === active.account, 'TitleVision account changed during the check.');
  const history = new Map();
  for (const row of previous) {
    if (!history.has(row.key)) history.set(row.key, []);
    history.get(row.key).push({...row});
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
  async function readOrder(order) {
    const url = orderURL(order.url);
    if (!snapshots.has(url)) {
      const page = await site.tab('detailTab', url);
      snapshots.set(url, await site.call(page, 'clarification', { order, account: active.account }));
    }
    return snapshots.get(url);
  }
  for (const [key, order] of pending) {
    site.checkStop();
    const prior = history.get(key) || [];
    try {
      const snapshot = await readOrder(order);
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
  // Leave time for the final order read and saving before the 15-minute worker timeout.
  for (const [key, rows] of history) {
    if (Date.now()-started >= 12*60_000) break;
    const order = rows.at(-1);
    if (pending.has(key) || (!order.completed && !order.cancelled) || !rows.some(needsComments)) continue;
    site.checkStop();
    try {
      const snapshot = await readOrder(order);
      if (!snapshot.notes_issue) recoverComments(rows,snapshot);
    } catch (error) {
      // A failed historical read must not discard the successful queue scan.
      if (error.code === 'TV_SIGN_IN_REQUIRED' || error.code === 'TV_NETWORK_LOSS') break;
    }
  }
  for (const rows of history.values()) for (const row of rows) {
    if (row.firstComment && !matchesTime(row.firstComment,row.out,true)) row.firstComment=null;
    if (row.replyComment && !matchesTime(row.replyComment,row.received)) row.replyComment=null;
  }
  return [...history.values()].flatMap(rows => rows.map((row,index) => ({
    ...row, active: queued.has(row.key) && index === rows.length - 1
  })));
}

export async function checkClarifications({ headless, rows }, signal) {
  const { PortalSession } = await import('./session.js');
  const { Site } = await import('./lib/site.js');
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
