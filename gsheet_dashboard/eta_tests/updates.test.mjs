import test from 'node:test';
import assert from 'node:assert/strict';
import { createUpdateService, UPDATE_KEY, CHECK_INTERVAL, MANUAL_INTERVAL, updateOrigin, validateRelease, newerVersion, versionParts, METADATA_LIMIT } from '../eta/lib/updates.js';
import { updateNotice } from '../eta/lib/update-presentation.js';

const ORIGIN = 'https://pace.example.com';
const release = version => ({ schema: 1, version, downloadUrl: `${ORIGIN}/downloads/pace/${version}`, sha256: 'a'.repeat(64), publishedAt: '2026-10-15T10:00:00Z', notes: 'A reviewed update.' });
const response = (value = release('1.5.11')) => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
function harness(options = {}) {
  let clock = 1800000000000, allowed = true, busy = false, fetcher = async () => response(), failedStorage = false;
  const data = { workspace: { revision: 17, approval: 'kept', comments: 'PRIVATE ORDER COMMENT' }, excelReview: { exact: true } }, writes = [], calls = [];
  const storage = { get: async () => structuredClone(data), set: async values => { if (failedStorage) throw new Error('Quota'); writes.push(structuredClone(values)); Object.assign(data, structuredClone(values)); } };
  const build = () => createUpdateService({ storage, permissions: { contains: async () => allowed }, installed: '1.5.10', now: () => clock, isBusy: () => busy,
    fetchImpl: async (...args) => { calls.push(args); return fetcher(...args); }, ...options });
  return { service: build(), restart: build, data, calls, writes, configure: async function () { return this.service.configure(ORIGIN); },
    advance: amount => { clock += amount; }, allow: value => { allowed = value; }, busy: value => { busy = value; }, fetch: fn => { fetcher = fn; }, failStorage: value => { failedStorage = value; } };
}

test('Update versions compare numerically without downgrades or malformed versions', () => {
  assert(newerVersion('1.5.10', '1.5.9')); assert(newerVersion('1.6.0', '1.5.10')); assert(newerVersion('1.5.10.1', '1.5.10'));
  assert.equal(newerVersion('1.5.10', '1.5.10.0'), false); assert.equal(newerVersion('1.5.9', '1.5.10'), false);
  for (const value of ['1.05.10', 'v1.5.10', '1.5', '1.5.10-beta', '65536.0.0', '1.2.3.4.5', '<script>', null]) assert.throws(() => versionParts(value));
});
test('Only an explicit credential-free HTTPS website origin is accepted', () => {
  assert.equal(updateOrigin('  https://PACE.example.com/ '), ORIGIN);
  for (const value of ['http://pace.example.com', 'https://pace.example.com/api/pace/latest', 'https://user:token@pace.example.com', 'https://pace.example.com?token=secret', 'https://pace.example.com/#x', 'https://localhost', 'https://127.0.0.1', 'https://10.0.0.1', 'https://site.internal', 'https://pace.example.com:8443', 'https://tv.datatracetitle.com', 'https://api.github.com', 'https://github.com']) assert.throws(() => updateOrigin(value), value);
});
test('Metadata accepts only the same-site version-specific download and strips unknown fields', () => {
  const original = release('1.5.11'); assert.deepEqual(validateRelease({ ...original, token: 'DO NOT KEEP', orders: ['PRIVATE'] }, ORIGIN), original);
  for (const patch of [{ schema: 2 }, { downloadUrl: 'javascript:alert(1)' }, { downloadUrl: 'https://elsewhere.example.com/downloads/pace/1.5.11' }, { downloadUrl: ORIGIN + '/downloads/pace/latest' }, { downloadUrl: original.downloadUrl + '?token=secret' }, { sha256: '' }, { publishedAt: 'tomorrow' }, { notes: 'x'.repeat(2001) }]) assert.throws(() => validateRelease({ ...original, ...patch }, ORIGIN));
});
test('Unconfigured or denied update access makes no network call and does not affect order data', async () => {
  const h = harness(), before = structuredClone(h.data);
  assert.equal((await h.service.check()).status, 'unconfigured'); assert.deepEqual(h.data, before);
  h.allow(false); await assert.rejects(h.configure(), /not granted/); assert.equal(h.calls.length, 0); assert.deepEqual(h.data, before);
});
test('The request sends only metadata GET with no cookies, referrer, token, installed version or order fields', async () => {
  const h = harness(); await h.configure(); const state = await h.service.check();
  assert.equal(state.status, 'available'); assert.equal(state.release.version, '1.5.11');
  const [url, options] = h.calls[0]; assert.equal(url, ORIGIN + '/api/pace/latest');
  assert.equal(options.method, 'GET'); assert.equal(options.credentials, 'omit'); assert.equal(options.referrerPolicy, 'no-referrer'); assert.equal(options.redirect, 'error');
  assert.deepEqual(options.headers, { Accept: 'application/json' }); assert.equal(options.body, undefined);
  assert(!JSON.stringify(h.calls).includes('PRIVATE')); assert(!JSON.stringify(h.calls).includes('1.5.10'));
  assert(h.writes.every(write => Object.keys(write).length === 1 && UPDATE_KEY in write)); assert.equal(h.data.workspace.revision, 17); assert.equal(h.data.excelReview.exact, true);
});
test('Concurrent panels coalesce checks; success is cached and manual checks have a bounded cooldown', async () => {
  const h = harness(), gate = deferred(); await h.configure(); h.fetch(async () => { await gate.promise; return response(); });
  const checks = Array.from({ length: 8 }, () => h.service.check()); gate.resolve();
  assert((await Promise.all(checks)).every(result => result.status === 'available')); assert.equal(h.calls.length, 1);
  await h.service.check(); assert.equal((await h.service.check({ force: true })).status, 'throttled'); assert.equal(h.calls.length, 1);
  h.advance(MANUAL_INTERVAL); await h.service.check({ force: true }); assert.equal(h.calls.length, 2);
  h.advance(CHECK_INTERVAL); await h.service.check(); assert.equal(h.calls.length, 3);
});
test('Equal and older feed versions are current and cannot open a downgrade download', async () => {
  for (const version of ['1.5.10', '1.5.9']) { const h = harness(); await h.configure(); h.fetch(async () => response(release(version))); assert.equal((await h.service.check()).status, 'current'); await assert.rejects(h.service.download(), /newer/); }
});
test('Network failure, HTML, invalid JSON, redirect and oversized responses fail locally', async () => {
  for (const fetcher of [async () => { throw new Error('Offline'); }, async () => new Response('<html>Sign in</html>', { headers: { 'Content-Type': 'text/html' } }), async () => new Response('{broken', { headers: { 'Content-Type': 'application/json' } }), async () => { const r = response(); Object.defineProperty(r, 'redirected', { value: true }); return r; }, async () => new Response('x'.repeat(METADATA_LIMIT + 1), { headers: { 'Content-Type': 'application/json' } }), async () => new Response('{}', { headers: { 'Content-Type': 'application/json', 'Content-Length': String(METADATA_LIMIT + 1) } })]) {
    const h = harness(); await h.configure(); const before = structuredClone(h.data.workspace); h.fetch(fetcher);
    assert.equal((await h.service.check()).status, 'unavailable'); assert.deepEqual(h.data.workspace, before); await h.service.check(); assert.equal(h.calls.length, 1);
  }
});
test('A hung connection and a hung response body both time out without blocking future calls', async () => {
  for (const fetcher of [async () => new Promise(() => {}), async () => new Response(new ReadableStream({ start() {} }), { headers: { 'Content-Type': 'application/json' } })]) {
    const h = harness({ timeoutMs: 20 }); await h.configure(); h.fetch(fetcher);
    assert.equal((await h.service.check()).status, 'unavailable'); h.advance(MANUAL_INTERVAL); h.fetch(async () => response()); assert.equal((await h.service.check({ force: true })).status, 'available');
  }
});
test('Active order work defers every update fetch, download and configuration change', async () => {
  const h = harness(); await h.configure(); await h.service.check(); const before = structuredClone(h.data); h.busy(true);
  assert.equal((await h.service.check({ force: true })).status, 'deferred'); await assert.rejects(h.service.download(), /Finish/); await assert.rejects(h.configure(), /finish/); await assert.rejects(h.service.disable(), /finish/);
  assert.deepEqual(h.data, before); assert.equal(h.calls.length, 1);
});
test('Disabling the service during an in-flight fetch cannot resurrect its configuration or result', async () => {
  const h = harness(), entered = deferred(), gate = deferred(); await h.configure(); h.fetch(async () => { entered.resolve(); await gate.promise; return response(); });
  const pending = h.service.check(); await entered.promise; await h.service.disable(); gate.resolve(); assert.equal((await pending).status, 'unconfigured'); assert.equal(h.data[UPDATE_KEY], null);
});
test('Changing website during a fetch rejects the previous website result', async () => {
  const h = harness(), entered = deferred(), gate = deferred(); await h.configure(); h.fetch(async () => { entered.resolve(); await gate.promise; return response(); });
  const pending = h.service.check(); await entered.promise; await h.service.configure('https://new.example.com'); gate.resolve();
  const result = await pending; assert.equal(result.origin, 'https://new.example.com'); assert.equal(result.release, null);
});
test('A website change while permission is checked cannot restore the previous configuration before fetch', async () => {
  const entered = deferred(), gate = deferred(); let hold = false;
  const h = harness({ permissions: { contains: async () => { if (hold) { hold = false; entered.resolve(); await gate.promise; } return true; } } });
  await h.configure(); hold = true; const pending = h.service.check(); await entered.promise;
  await h.service.configure('https://new.example.com'); gate.resolve();
  assert.equal((await pending).origin, 'https://new.example.com'); assert.equal(h.calls.length, 0); assert.equal(h.data[UPDATE_KEY].origin, 'https://new.example.com');
});
test('Concurrent Later and disconnect cannot resurrect a disconnected update service', async () => {
  const h = harness(); await h.configure(); await h.service.check();
  await Promise.all([h.service.dismiss(), h.service.disable()]); assert.equal((await h.service.status()).status, 'unconfigured'); assert.equal(h.data[UPDATE_KEY], null);
});
test('Later survives worker restart; a newer version or explicit manual check can show the notice again', async () => {
  const h = harness(); await h.configure(); await h.service.check(); await h.service.dismiss();
  h.service = h.restart(); assert.equal((await h.service.check()).dismissed, true);
  h.advance(MANUAL_INTERVAL); assert.equal((await h.service.check({ force: true })).dismissed, false);
  await h.service.dismiss(); h.advance(CHECK_INTERVAL); h.fetch(async () => response(release('1.5.12'))); assert.equal((await h.service.check()).dismissed, false);
});
test('Revoked permission and unavailable settings storage cannot leak a request or write order state', async () => {
  const h = harness(); await h.configure(); await h.service.check(); h.allow(false); h.advance(CHECK_INTERVAL);
  assert.equal((await h.service.check()).status, 'permission-required'); assert.equal(h.calls.length, 1);
  h.allow(true); h.failStorage(true); assert.equal((await h.service.check()).status, 'unavailable'); assert.equal(h.calls.length, 1); assert.equal(h.data.workspace.revision, 17);
});
test('Update presentation never appears during a run, review, incompatible build, failed check or after Later', () => {
  const info = { installed: '1.5.10', status: 'available', release: release('1.5.11') };
  assert.equal(updateNotice(info).show, true);
  for (const context of [{ busy: true }, { reviewing: true }, { incompatible: true }]) assert.equal(updateNotice(info, context).show, false);
  for (const status of ['unconfigured', 'unavailable', 'deferred', 'permission-required', 'current']) assert.equal(updateNotice({ ...info, status }).show, false);
  assert.equal(updateNotice({ ...info, dismissed: true }).show, false); assert.equal(updateNotice({ ...info, release: release('1.5.9') }).show, false);
});
