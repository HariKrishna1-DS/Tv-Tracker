import { newerVersion } from './updates.js';

export function updateNotice(info, { busy = false, reviewing = false, incompatible = false } = {}) {
  let available = false;
  try { available = !!info?.release && newerVersion(info.release.version, info.installed); } catch {}
  const status = info?.status || 'unconfigured';
  const show = available && !info.dismissed && ['available', 'throttled'].includes(status) && !busy && !reviewing && !incompatible;
  const messages = {
    unconfigured: 'Connect your Pace website to receive update notices.',
    unchecked: 'Website connected. Check for the latest Pace version.',
    current: 'You have the latest published version of Pace.',
    unavailable: 'Could not check right now. Your order work is unaffected; Pace will try again later.',
    'permission-required': 'Website access was removed. Connect the website again to resume update checks.',
    deferred: 'Update checks wait until the current operation finishes.',
    throttled: 'Checked recently. Wait a minute before checking again.'
  };
  return { show, title: available ? `Pace ${info.release.version} is available` : '',
    copy: 'Download the new version when you’re ready. Your current work stays here.',
    status: available && status === 'available' ? `You have ${info.installed}. Version ${info.release.version} is ready to download.` : messages[status] || messages.unavailable };
}
