// Update metadata only. This module never imports the order engine, opens a
// TitleVision page, changes a review, reloads Pace, or installs remote code.
export const UPDATE_KEY = 'paceUpdateService';
export const CHECK_INTERVAL = 24 * 60 * 60 * 1000;
export const RETRY_INTERVAL = 30 * 60 * 1000;
export const MANUAL_INTERVAL = 60 * 1000;
export const METADATA_LIMIT = 24000;

export function versionParts(value) {
  if (typeof value !== 'string' || !/^(0|[1-9]\d*)(\.(0|[1-9]\d*)){2,3}$/.test(value)) throw new Error('Invalid Pace version.');
  const parts = value.split('.').map(Number);
  if (parts.some(part => !Number.isSafeInteger(part) || part > 65535)) throw new Error('Invalid Pace version.');
  return [...parts, ...Array(4 - parts.length).fill(0)];
}
export function newerVersion(candidate, installed) {
  const left = versionParts(candidate), right = versionParts(installed);
  for (let i = 0; i < 4; i++) if (left[i] !== right[i]) return left[i] > right[i];
  return false;
}
export function updateOrigin(value) {
  let url;
  try { url = new URL(String(value).trim()); } catch { throw new Error('Enter your Pace website address, starting with https://.'); }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/' || url.port ||
      !host.includes('.') || /^[\d.]+$/.test(host) || host.includes(':') || /\.(localhost|local|internal)$/.test(host) ||
      ['tv.datatracetitle.com', 'api.github.com', 'github.com'].includes(host)) {
    throw new Error('Use your public HTTPS website address only, without a path, port, login or token.');
  }
  return url.origin;
}
export const updatePermission = origin => updateOrigin(origin) + '/*';

export function validateRelease(value, origin) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.schema !== 1) throw new Error('Unsupported update feed.');
  versionParts(value.version);
  const site = updateOrigin(origin), expected = site + '/downloads/pace/' + value.version;
  if (value.downloadUrl !== expected || typeof value.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.sha256)) throw new Error('Invalid update download.');
  if (typeof value.publishedAt !== 'string' || value.publishedAt.length > 40 || !Number.isFinite(Date.parse(value.publishedAt))) throw new Error('Invalid release date.');
  if (typeof value.notes !== 'string' || value.notes.length > 2000 || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value.notes)) throw new Error('Invalid release notes.');
  // Unknown properties, HTML, credentials and arbitrary download destinations
  // are never carried into storage or rendered as markup.
  return { schema: 1, version: value.version, downloadUrl: expected, sha256: value.sha256, publishedAt: value.publishedAt, notes: value.notes };
}

async function readMetadata(response) {
  if (!response.ok || response.redirected || !/^application\/(?:json|[a-z0-9.+-]+\+json)(?:;|$)/i.test(response.headers.get('content-type') || '')) throw new Error('Update service unavailable.');
  if (Number(response.headers.get('content-length') || 0) > METADATA_LIMIT) throw new Error('Update response too large.');
  if (!response.body?.getReader) throw new Error('Update response unreadable.');
  const reader = response.body.getReader(), decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '', size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > METADATA_LIMIT) throw new Error('Update response too large.');
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return JSON.parse(text);
  } catch (error) { await reader.cancel().catch(() => {}); throw error; }
  finally { reader.releaseLock(); }
}

export function createUpdateService({ storage, permissions, fetchImpl = (...args) => globalThis.fetch(...args), installed, now = () => Date.now(), timeoutMs = 8000, isBusy = () => false }) {
  versionParts(installed);
  let pending = null, storageChain = Promise.resolve();
  const read = async () => (await storage.get(UPDATE_KEY))[UPDATE_KEY] || null;
  const write = async value => storage.set({ [UPDATE_KEY]: value });
  const safeRead = async () => { try { return await read(); } catch { return null; } };
  function mutate(change) {
    const next = storageChain.catch(() => {}).then(async () => {
      const current = await read(), changed = change(current);
      if (changed === undefined) return current;
      await write(changed); return changed;
    });
    storageChain = next.then(() => {}, () => {});
    return next;
  }
  function summary(record, status) {
    if (!record?.origin) return { status: 'unconfigured', configured: false, installed };
    let origin, release = null;
    try { origin = updateOrigin(record.origin); if (record.release) release = validateRelease(record.release, origin); } catch { return { status: 'unconfigured', configured: false, installed }; }
    return { status: status || (release ? newerVersion(release.version, installed) ? 'available' : 'current' : 'unchecked'), configured: true, installed, origin,
      release, checkedAt: Number(record.checkedAt) || 0, dismissed: !!release && record.dismissedVersion === release.version };
  }
  async function status() { return summary(await safeRead()); }
  async function configure(value) {
    if (isBusy()) throw new Error('Let the current run finish before changing update settings.');
    const origin = updateOrigin(value);
    if (!await permissions.contains({ origins: [updatePermission(origin)] })) throw new Error('Website access was not granted. Order processing is unchanged.');
    const record = { id: crypto.randomUUID(), origin, release: null, checkedAt: 0, lastAttempt: 0, dismissedVersion: '' };
    await mutate(() => record);
    return summary(record);
  }
  async function disable() {
    if (isBusy()) throw new Error('Let the current run finish before changing update settings.');
    await mutate(() => null);
    return summary(null);
  }
  async function check({ force = false } = {}) {
    let record = await safeRead();
    if (!record?.origin) return summary(null);
    if (isBusy()) return summary(record, 'deferred');
    if (pending) return pending;
    const work = async () => {
      const origin = updateOrigin(record.origin), elapsed = now() - Number(record.lastAttempt || 0);
      if (!await permissions.contains({ origins: [updatePermission(origin)] })) return summary(record, 'permission-required');
      const minimum = force ? MANUAL_INTERVAL : record.failed ? RETRY_INTERVAL : CHECK_INTERVAL;
      if (record.lastAttempt && elapsed >= 0 && elapsed < minimum) return summary(record, force ? 'throttled' : record.failed ? 'unavailable' : undefined);
      if (isBusy()) return summary(record, 'deferred');
      const expectedId = record.id;
      record = await mutate(latest => latest?.id === expectedId ? { ...latest, lastAttempt: now() } : undefined);
      if (record?.id !== expectedId) return summary(record);
      const controller = new AbortController(); let timer;
      try {
        const release = await Promise.race([
          (async () => validateRelease(await readMetadata(await fetchImpl(origin + '/api/pace/latest', {
            method: 'GET', credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
            headers: { Accept: 'application/json' }, signal: controller.signal
          })), origin))(),
          new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('Update service timed out.')); }, timeoutMs); })
        ]);
        record = await mutate(latest => latest?.id === expectedId ? { ...latest, release, checkedAt: now(), failed: false, ...(force ? { dismissedVersion: '' } : {}) } : undefined);
        return summary(record);
      } catch {
        try { record = await mutate(latest => latest?.id === expectedId ? { ...latest, failed: true } : undefined); } catch {}
        if (record?.id !== expectedId) return summary(record);
        // Network/storage failures are local to this feature, never the order
        // workspace error, storageFailure(), run ledger or approval state.
        return summary(record, 'unavailable');
      } finally { clearTimeout(timer); }
    };
    pending = work().catch(() => summary(record, 'unavailable'));
    try { return await pending; } finally { pending = null; }
  }
  async function dismiss() {
    const record = await mutate(current => { const info = summary(current); return info.release ? { ...current, dismissedVersion: info.release.version } : undefined; });
    return summary(record);
  }
  async function download() {
    if (isBusy()) throw new Error('Finish the current run before downloading an update.');
    const current = await status();
    if (isBusy()) throw new Error('Finish the current run before downloading an update.');
    if (!current.release || !newerVersion(current.release.version, installed)) throw new Error('Check for a newer Pace version first.');
    return current.release.downloadUrl;
  }
  return { status, configure, disable, check, dismiss, download };
}
