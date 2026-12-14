import { SUBJECTS } from './policy.js';
// Keep these deterministic evidence rules aligned with source/sla_evidence.py.
const clean = s => String(s || '').replace(/\s+/g, ' ').trim();
const done = 'received|obtained|resolved|available|indexed|corrected|cleared|completed|restored|uploaded|attached';
const negated = () => new RegExp(`\\b(?:not(?: yet)?(?: been)?|never|hasn't(?: been)?|haven't(?: been)?|isn't|aren't|wasn't|weren't)\\s+(?:${done})\\b`, 'gi');
const resolved = new RegExp(`\\b(?:${done})\\b|\\b(?:no longer|not)\\s+(?:needed|required|pending|awaited|waiting)\\b`, 'i');
const pending = /\bpending\b|\bawait\w*|\bwaiting\b|\bunavailable\b|\brequired\b|\brequested\b|\brequires?\b|\bneeded\b|\bneeds?\b|\bdiscrepanc\w*|\bmismatch\w*|\bincomplete\b|\bunable\b|\bdelayed\b|\badditional\b|\bnot (?:yet )?(?:been )?indexed\b/i;
export function classifyDelay(value) {
  const text = clean(value).replaceAll('’', "'");
  if (/\b(?:aren't|isn't|weren't|wasn't)\s+(?:pending|required|needed|outstanding)\b|\bno longer\s+(?:outstanding|awaiting)\b/i.test(text)) return ['', 'resolved'];
  if (/\bno\s+(?:\w+\s+){0,6}(?:pending|outstanding)\b/i.test(text)) return ['', 'conflict'];
  const states = new Map();
  for (let clause of text.split(/[.;\n]+|\b(?:but|however)\b|\band we\b/i)) {
    clause = clause.split(/\b(?:once|when|if|as soon as)\b/i)[0];
    if (!clause.trim()) continue;
    clause = clause.replace(/\b(?:will|would|may|should)\s+(?:be\s+)?(?:received|resolved|completed|available)\b/gi, '').replace(/\bcompleted\s+(?:the\s+)?search\b/gi, '');
    const neg = negated().test(clause), norm = clause.replace(negated(), 'pending'), res = resolved.test(norm);
    let pend = neg || pending.test(norm);
    if (/\b(?:no longer|not)\s+(?:needed|required|pending|awaited|waiting)\b/i.test(norm)) pend = pending.test(norm.replace(/\b(?:no longer|not)\s+(?:needed|required|pending|awaited|waiting)\b/gi, ''));
    const subjects = Object.entries(SUBJECTS).filter(([, pattern]) => new RegExp(pattern, 'i').test(clause)).map(([reason]) => reason);
    if (!subjects.length && res && states.size) return ['', 'conflict'];
    for (const reason of subjects) { if (!states.has(reason)) states.set(reason, new Set()); states.get(reason).add(res && pend ? 'conflict' : res ? 'resolved' : pend ? 'pending' : 'unknown'); }
  }
  if ([...states.values()].some(v => v.has('conflict') || v.has('resolved') && v.has('pending'))) return ['', 'conflict'];
  const active = [...states].filter(([, v]) => v.has('pending')).map(([r]) => r);
  if (active.length > 1) return ['', 'conflict'];
  if (active.length) return [active[0], 'pending'];
  if ([...states.values()].some(v => v.has('resolved'))) return ['', 'resolved'];
  if (states.size) return ['', 'unclear'];
  if (/\b(?:documents?|cop(?:y|ies)|certificate|results?|delay|issue)\b/i.test(text) && resolved.test(text.replace(negated(), 'pending'))) return ['', 'resolved'];
  return ['', 'unknown'];
}
export function latestEvidence(workflow, workflows, notes) {
  // ISO wall-clock timestamps sort chronologically, independent of computer timezone.
  const m = workflow.arrival.match(/^(\d+)\/(\d+)\/(\d+) (\d+):(\d+)(?::\d+)? ([AP]M)$/i);
  const arrival = `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')} ${String(+m[4] % 12 + (m[6].toUpperCase() === 'PM' ? 12 : 0)).padStart(2, '0')}:${m[5]}`;
  const repeated = workflows.filter(w => clean(w.product).toLowerCase() === clean(workflow.product).toLowerCase()).length > 1;
  const relevant = [], empty = { text: '', stamp: '', issue: '' };
  for (const note of notes) {
    if (note.timestamp < arrival) continue;
    const text = clean(note.text);
    if (/SoftRejectManagerInsertTaskType|APL DataProvider|TV Auto.Suspend/i.test(text)) continue;
    const tag = text.match(/Product\s*\[([^\]]+)\](?:\s*\(WFID:\s*(\d+)\))?/i);
    if (tag && clean(tag[1]).toLowerCase() !== clean(workflow.product).toLowerCase()) continue;
    if (tag && repeated || !tag && workflows.length > 1) return { ...empty, issue: 'Order notes cannot be uniquely assigned to this product. Review the delay.' };
    relevant.push({ stamp: note.timestamp, text: (tag ? text.replace(tag[0], '') : text).trim(), id: tag?.[2] || '' });
  }
  if (!relevant.length) return empty;
  const stamps = [...new Set(relevant.map(r => r.stamp))].sort().reverse();
  const stamp = stamps.find(s => relevant.some(r => r.stamp === s && classifyDelay(r.text)[1] !== 'unknown')) || stamps[0];
  const rows = relevant.filter(r => r.stamp === stamp);
  if (new Set(rows.map(r => r.id).filter(Boolean)).size > 1 && new Set(rows.map(r => r.text)).size > 1) return { ...empty, issue: 'Newest notes refer to different workflow IDs. Review the current product delay.' };
  return { text: [...new Set(rows.map(r => r.text))].sort().join('; '), stamp, issue: '' };
}
