export const BUILD = '1.5.18';
export const PROTOCOL = 1;
export const UPDATE_REQUIRED = 'PACE_UPDATE_REQUIRED';

function updateError() {
  return Object.assign(new Error('Reload the SLA/ETA panel to match the desktop worker.'), { code: UPDATE_REQUIRED });
}

export function createRuntimeClient(runtime, onCompatibility = () => {}) {
  let lastBusy = false;
  function inspectResponse(response) {
    if (!response?.ok) throw new Error(response?.error || 'Pace could not connect. Reload the SLA/ETA panel.');
    lastBusy = response.data?.busy === true;
    const ready = runtime.getManifest().version === BUILD && response.build === BUILD && response.protocol === PROTOCOL;
    onCompatibility({ ready, busy: lastBusy, installed: runtime.getManifest().version, worker: response.build || 'previous version' });
    return { ready, state: response.data };
  }
  async function inspect(data = {}) {
    return inspectResponse(await runtime.sendMessage({ ...data, type: 'state', clientVersion: BUILD }));
  }
  async function compatibility() {
    const response = await runtime.sendMessage({ type: 'compatibility', clientVersion: BUILD });
    // Previous workers understand only the full state probe. Falling back is
    // read-only and never replays the operator's requested action.
    if (!response?.ok) return inspect();
    return inspectResponse(response);
  }
  return {
    async request(type, data = {}) {
      if (type === 'state') return (await inspect(data)).state;
      // A stop remains available even when an old panel and new worker overlap.
      if (type !== 'stop' && !(await compatibility()).ready) throw updateError();
      const response = await runtime.sendMessage({ ...data, type, clientVersion: BUILD });
      if (response?.code === UPDATE_REQUIRED || (type !== 'stop' && response?.build !== BUILD)) {
        onCompatibility({ ready: false, busy: lastBusy, installed: runtime.getManifest().version, worker: response?.build || 'previous version' });
        throw updateError();
      }
      if (!response?.ok) throw new Error(response?.error || 'Pace could not complete this request. Reload the SLA/ETA panel.');
      return response.data;
    },
    async restart() {
      // Read the live worker, not a potentially stale UI flag. Never restart in
      // the middle of a save, and never retry the user's action after restarting.
      const response = await runtime.sendMessage({ type: 'state', clientVersion: BUILD });
      if (!response?.ok || typeof response.data?.busy !== 'boolean') throw new Error('Could not check the current run. Wait for it to finish, then reload the SLA/ETA panel.');
      if (response.data.busy) throw new Error('A run is still in progress. Stop it or let it finish before reloading the panel.');
      runtime.reload();
    }
  };
}
