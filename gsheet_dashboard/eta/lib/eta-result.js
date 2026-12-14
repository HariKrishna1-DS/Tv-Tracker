import { clean, parseTime, queueEtaTime, wallISO, equal } from './rules.js';

// Observations are read-only evidence, never replacement dispatch values.
export function observeETA(plan, reminders, queueRows) {
  const baseline = plan.reminders_before || [];
  const times = [];
  for (const row of reminders || []) {
    if (clean(row.related) !== clean(plan.related) || clean(row.description) !== clean('(ETA) ' + plan.comment)) continue;
    try {
      const time = parseTime(row.due);
      if (!baseline.some(old => equal(old, [wallISO(time), clean(row.description), clean(row.related)]))) times.push(time);
    } catch { /* Unreadable dates cannot prove a changed deadline. */ }
  }
  return { expected: plan.target, reminders: [...new Set(times)].slice(0, 50),
    queue: queueRows === undefined ? null : [...new Set(queueRows.map(row => queueEtaTime(row.eta_due, plan.target)))].slice(0, 50),
    checked_at: new Date().toISOString() };
}
export function etaDiffers(observation) {
  return !!observation && [...observation.reminders, ...observation.queue || []].some(time =>
    Number.isFinite(time) && Math.floor(time / 60000) !== Math.floor(observation.expected / 60000));
}
export function etaEvidence(result) {
  return { ...(result?.eta_state ? { eta_state: result.eta_state } : {}),
    ...(result?.eta_observation ? { eta_observation: structuredClone(result.eta_observation) } : {}) };
}
export function validETAObservation(value, expected) {
  const date = time => Number.isSafeInteger(time) && time >= 0 && time <= 8640000000000000;
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === 4 && ['expected', 'reminders', 'queue', 'checked_at'].every(key => Object.hasOwn(value, key)) &&
    date(value.expected) && (expected === undefined || value.expected === expected) &&
    Array.isArray(value.reminders) && value.reminders.length <= 50 && value.reminders.every(date) &&
    (value.queue === null || Array.isArray(value.queue) && value.queue.length <= 50 && value.queue.every(time => time === null || date(time))) &&
    typeof value.checked_at === 'string' && value.checked_at.length <= 32 && Number.isFinite(Date.parse(value.checked_at));
}
