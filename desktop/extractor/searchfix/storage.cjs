// Worker and Electron share only this private, per-user store. The wrapping key
// remains in Electron's safeStorage. No raw documents or browser cookies here.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const digest = value => crypto.createHash('sha256').update(value).digest('hex');
function atomic(file, data) {
  fs.writeFileSync(file + '.new', data, {mode: 0o600, flush: true});
  fs.renameSync(file + '.new', file);
}

function store(folder, secret) {
  const key = Buffer.from(secret, 'base64');
  fs.mkdirSync(folder, {recursive: true});
  function location(name) {
    if (!/^[a-z0-9-]+$/.test(name)) throw Error('Invalid SearchFix record');
    return path.join(folder, name + '.vault');
  }
  function write(name, value) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(name));
    const body = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
    atomic(location(name), Buffer.concat([iv, cipher.getAuthTag(), body]));
  }
  function read(name, fallback = null) {
    const file = location(name);
    if (!fs.existsSync(file)) return fallback;
    const bytes = fs.readFileSync(file);
    const cipher = crypto.createDecipheriv('aes-256-gcm', key, bytes.subarray(0,12));
    cipher.setAAD(Buffer.from(name));
    cipher.setAuthTag(bytes.subarray(12,28));
    return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString());
  }
  const runs = () => fs.readdirSync(folder).filter(f => /^run-\d+\.vault$/.test(f))
    .map(f => f.slice(4,-6)).sort().reverse();
  function discardEmptyCheck(id) {
    if (!/^\d{13}$/.test(id)) return;
    const name='run-'+id;
    const run=read(name);
    if (run?.state==='complete' && run.scanned && run.orders.length===0) fs.unlinkSync(location(name));
  }
  return {read, write, runs, discardEmptyCheck};
}

function geminiBudget(folder,secret,apiKey) {
  // Earlier previews kept an unlabelled, shared counter. It cannot be
  // attributed to a credential and stays in the old vault for rollback.
  const scope=crypto.createHmac('sha256',Buffer.from(secret,'base64'))
    .update('searchfix-gemini-quota\0').update(apiKey).digest('hex');
  return store(path.join(folder,'gemini-budgets',scope),secret);
}

const formatters=new Map();
function day(time, timeZone='Asia/Kolkata') {
  if(!formatters.has(timeZone)) formatters.set(timeZone,new Intl.DateTimeFormat('sv-SE', {
    timeZone, year:'numeric', month:'2-digit', day:'2-digit'
  }));
  return formatters.get(timeZone).format(time);
}
const defaults = {rpm: 5, tpm: 150000, rpd: 100};
function limits(config) {
  return Object.fromEntries(Object.keys(defaults).map(k => [k, Math.max(1, Math.floor(config[k]*0.8))]));
}
function usage(data, now=Date.now()) {
  const today = day(now,'America/Los_Angeles');
  const events = (data?.events || []).filter(e => e.at > now - 61000);
  return {today, events, rpm: events.length, tpm: events.reduce((n,e) => n + e.tokens,0),
    rpd: today===data?.today ? data.rpd : 0, blocked: data?.blocked || 0,
    kind:data?.blocked>now ? data.kind : undefined};
}
// The scheduler and worker must describe the same hold, even after a restart.
function geminiMessage(kind) {
  switch(kind) {
    case 'daily': return 'Gemini daily quota used up. Resume after midnight Pacific time.';
    case 'local': return 'Daily safety limit reached. Resume after midnight Pacific time.';
    case 'rate': return 'Gemini rate limit reached. Resume shortly.';
    case 'timeout': return 'Gemini response timed out. Resume shortly.';
    case 'busy': return 'Gemini is busy. Resume shortly.';
    case 'access': return 'Flash-Lite unavailable. Check model access.';
    case 'service': return 'Gemini is unavailable. Resume later.';
    default: return 'Gemini quota exhausted. Check your project limits.';
  }
}
// Row positions change between checks. A missing link must never mask a
// later real order with a verified public ID.
function identity(task) {
  if (task.id && !/^missing-\d+-\d+$/.test(task.id)) return String(task.id).toLowerCase();
  return 'unlinked:'+JSON.stringify([task.orderNumber,task.state,task.county,task.arrivalTime]);
}
const commentKey = task => 'comments-'+digest(identity(task));
module.exports = {identity, store, geminiBudget, atomic, day, digest, defaults, limits, usage, commentKey, geminiMessage};
