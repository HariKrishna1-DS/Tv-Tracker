// All selected ETA values are Eastern wall-clock values, never host-local times.
const pad = n => String(n).padStart(2, '0');
const requireValue = (ok, message) => { if (!ok) throw new Error(message); };
const eastern = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
// Only pure conversions are cached. No order, timer, account or save evidence
// is retained here. Bounds keep a long-lived panel/worker's memory predictable.
const PARTS_LIMIT = 1024, EASTERN_LIMIT = 512, partsCache = new Map(), easternCache = new Map();
function remember(cache, key, value, limit) {
  if (cache.size >= limit) cache.delete(cache.keys().next().value);
  cache.set(key, value);
}
export function parts(value) {
  const date = new Date(value), key = Math.floor(date.getTime() / 1000);
  const cached = partsCache.get(key);
  if (cached) return { ...cached };
  const result = Object.fromEntries(eastern.formatToParts(date).filter(p => p.type !== 'literal').map(p => [p.type, Number(p.value)]));
  remember(partsCache, key, result, PARTS_LIMIT);
  return { ...result };
}
export function inEastern(y, m, d, h = 17, min = 0, sec = 0) {
  // Type-sensitive admission prevents a previously valid numeric date from
  // making an invalid/coercible input bypass the exact component checks below.
  const components = [y, m, d, h, min, sec], key = components.every(Number.isInteger) ? components.join('|') : null;
  if (key !== null && easternCache.has(key)) return easternCache.get(key);
  const desired = Date.UTC(y, m - 1, d, h, min, sec); let guess = desired;
  for (let i = 0; i < 3; i++) { const p = parts(guess); guess += desired - Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second); }
  const p = parts(guess);
  requireValue(p.year === y && p.month === m && p.day === d && p.hour === h && p.minute === min && p.second === sec, 'Invalid Eastern date/time or daylight-saving gap.');
  // Ambiguous fall-back times require a different minute, not a guessed offset.
  for (const shift of [-3600000, 3600000]) {
    const q = parts(guess + shift);
    requireValue(q.year !== y || q.month !== m || q.day !== d || q.hour !== h || q.minute !== min || q.second !== sec, 'This Eastern time occurs twice during daylight saving. Choose an unambiguous time.');
  }
  // Gaps, ambiguous times and invalid inputs never enter this cache.
  if (key !== null) remember(easternCache, key, guess, EASTERN_LIMIT);
  return guess;
}
export function dateText(value) { const p = parts(value); return `${pad(p.month)}/${pad(p.day)}/${p.year}`; }
export function wallISO(value) { const p = parts(value); return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}`; }
export function easternISO(value) {
  const p = parts(value), offset = (Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(value / 1000) * 1000) / 60000;
  return wallISO(value) + (offset < 0 ? '-' : '+') + pad(Math.floor(Math.abs(offset) / 60)) + ':' + pad(Math.abs(offset) % 60);
}
const cellValue = value => value && typeof value === 'object' && !(value instanceof Date) && Object.hasOwn(value, 'v') ? value.v : value;
export function parseClock(input) {
  const value = cellValue(input); let minutes;
  if (value instanceof Date) {
    requireValue(Number.isFinite(+value) && !value.getUTCSeconds() && !value.getUTCMilliseconds(), 'ETA Time must be a valid whole minute.');
    minutes = value.getUTCHours() * 60 + value.getUTCMinutes();
  } else if (typeof value === 'number') {
    requireValue(Number.isFinite(value) && value >= 0 && value < 2958466, 'Invalid Excel time value.');
    const fraction = value % 1, raw = fraction * 1440; minutes = Math.round(raw);
    const binaryTolerance = Number.EPSILON * Math.max(1, value) * 4;
    // Retain the documented legacy four-decimal day fraction (for example
    // 0.7083 for 5 PM), using only the precision lost by that representation.
    // Precise numeric values containing seconds do not take this exception.
    const legacyFraction = Math.abs(fraction - Math.round(fraction * 10000) / 10000) <= binaryTolerance;
    const minuteTolerance = binaryTolerance * 1440 + (legacyFraction ? 1440 / 20000 : 0);
    requireValue(minutes < 1440 && Math.abs(raw - minutes) <= minuteTolerance, 'ETA Time must use whole minutes, without seconds.');
  } else {
    const text = String(value ?? '').trim();
    const m = text.match(/^(\d{1,2})(?::(\d{2})(?::(00))?)?\s*([AP]M)?$/i);
    requireValue(m && (m[2] !== undefined || m[4]) && +(m[2] || 0) < 60 && (m[4] ? +m[1] >= 1 && +m[1] <= 12 : +m[1] <= 23), 'Use a time such as 5:00 PM, 2:30 PM or 17:00.');
    minutes = (m[4] ? +m[1] % 12 + (m[4].toUpperCase() === 'PM' ? 12 : 0) : +m[1]) * 60 + +(m[2] || 0);
  }
  return { hour: Math.floor(minutes / 60), minute: minutes % 60, minutes, time: `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`, label: `${Math.floor(minutes / 60) % 12 || 12}:${pad(minutes % 60)} ${minutes < 720 ? 'AM' : 'PM'}` };
}
export function parseDate(input, date1904 = false) {
  const value = cellValue(input); let y, m, d;
  if (value instanceof Date) { requireValue(Number.isFinite(+value), 'ETA Date is invalid.'); y = value.getUTCFullYear(); m = value.getUTCMonth() + 1; d = value.getUTCDate(); }
  else if (typeof value === 'number') {
    requireValue(Number.isInteger(value) && value >= 0 && value < 2958466 && (date1904 || value !== 60), 'ETA Date must be a valid date without a time.');
    const date = new Date(Date.UTC(date1904 ? 1904 : 1899, date1904 ? 0 : 11, date1904 ? 1 : 31) + (value - (!date1904 && value > 60 ? 1 : 0)) * 86400000);
    y = date.getUTCFullYear(); m = date.getUTCMonth() + 1; d = date.getUTCDate();
  } else {
    const text = String(value ?? '').trim(), iso = text.match(/^(\d{4})-(\d{2})-(\d{2})$/), us = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    requireValue(iso || us, 'Use ETA Date in MM/DD/YYYY or YYYY-MM-DD format.');
    [y, m, d] = iso ? [+iso[1], +iso[2], +iso[3]] : [+us[3], +us[1], +us[2]];
  }
  const check = new Date(Date.UTC(y, m - 1, d));
  requireValue(y >= 1900 && y <= 9999 && check.getUTCFullYear() === y && check.getUTCMonth() + 1 === m && check.getUTCDate() === d, 'ETA Date is not a real calendar date.');
  return { year: y, month: m, day: d, date: `${y}-${pad(m)}-${pad(d)}`, displayDate: `${pad(m)}/${pad(d)}/${y}` };
}
// This is the only selected date/time -> TitleVision conversion. Excel,
// manual controls and Site.prepare all consume its canonical result.
export function resolveETA(date, time, { date1904 = false } = {}) {
  const d = parseDate(date, date1904), t = parseClock(time), target = inEastern(d.year, d.month, d.day, t.hour, t.minute);
  return { ...d, ...t, target, input: `${d.displayDate} ${t.label}` };
}
export function etaFields(target) {
  requireValue(Number.isFinite(target), 'ETA target is invalid.');
  const p = parts(target); requireValue(p.second === 0 && target % 1000 === 0, 'ETA Time must use whole minutes.');
  return resolveETA(`${p.year}-${pad(p.month)}-${pad(p.day)}`, `${pad(p.hour)}:${pad(p.minute)}`);
}
// Immutable dispatch identity. Dates in Telerik are Eastern wall components;
// UTC is an audit representation and must never be typed into that control.
export function etaSubmission(plan) {
  const fields = etaFields(plan?.target);
  requireValue(plan?.action === 'correction' || plan?.eta_review?.target === plan.target || fields.time === '17:00', 'Automatic ETA updates must use 5 PM Eastern.');
  requireValue(typeof plan.comment === 'string' && plan.comment.trim() && plan.comment.length <= 1000, 'The approved ETA comment is empty or too long.');
  requireValue(typeof plan.account === 'string' && plan.account && plan.order?.key && plan.order?.url && plan.notice_workflow?.external_id && plan.related, 'The approved ETA identity is incomplete.');
  return Object.freeze({ version: 1, target: fields.target, utc: new Date(fields.target).toISOString(), eastern: easternISO(fields.target), zone: 'America/New_York',
    date: fields.date, time: fields.time, input: fields.input, postback: `${fields.date}-${pad(fields.hour)}-${pad(fields.minute)}-00`,
    comment: plan.comment, account: plan.account, orderKey: plan.order.key, orderURL: plan.order.url, product: plan.notice_workflow.external_id,
    related: plan.related, operationKey: plan.operation_key });
}
export function workingDays(base, count = 5) {
  requireValue(Number.isFinite(+new Date(base)) && Number.isInteger(count) && count >= 0, 'Invalid preview date or working-day adjustment.');
  const p = parts(base), day = new Date(Date.UTC(p.year, p.month - 1, p.day)); let remaining = count;
  while (remaining) { day.setUTCDate(day.getUTCDate() + 1); if (![0, 6].includes(day.getUTCDay())) remaining--; }
  return resolveETA(`${day.getUTCFullYear()}-${pad(day.getUTCMonth() + 1)}-${pad(day.getUTCDate())}`, '17:00').target;
}
export const fiveWeekdays = base => workingDays(base, 5);
export const defaultETA = scanTime => etaFields(fiveWeekdays(scanTime));
export const traceETA = (stage, details = {}) => console.debug('[Pace ETA]', { at: new Date().toISOString(), stage, ...details });
