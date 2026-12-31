const {contextBridge, ipcRenderer} = require('electron');
ipcRenderer.on('desktop:window-hidden', (_, hidden) => {
  document.documentElement?.toggleAttribute('data-window-hidden', hidden);
});
contextBridge.exposeInMainWorld('desktop', Object.freeze({
  aiven: (action,password,member) => ipcRenderer.invoke('desktop:aiven',{action,password,member}),
  ...(process.argv.includes('--local-worker-test') ? {
    openWorkerSample: () => ipcRenderer.invoke('desktop:worker-sample')
  } : {}),
  ...(process.argv.includes('--local-clarification-test') ? {
    openClarificationSample: () => ipcRenderer.invoke(process.argv.includes('--shared-test-build')?'desktop:worker-sample':'desktop:clarification-sample'),
    sharedTestBuild: process.argv.includes('--shared-test-build')
  } : {}),
  onSearchFix: callback => {
    const listener = (_, badge) => callback(badge);
    ipcRenderer.on('desktop:searchfix-update',listener);
    return () => ipcRenderer.removeListener('desktop:searchfix-update',listener);
  },
  searchFix: (action,input) => ipcRenderer.invoke('desktop:searchfix', {action,input}),
  getSettings: () => ipcRenderer.invoke('desktop:settings'),
  getPreferences: () => ipcRenderer.invoke('desktop:preferences'),
  savePreferences: value => ipcRenderer.invoke('desktop:save-preferences', value),
  getUpdateState: () => ipcRenderer.invoke('desktop:update-state'),
  checkForUpdates: () => ipcRenderer.invoke('desktop:update-check'),
  downloadUpdate: () => ipcRenderer.invoke('desktop:update-download'),
  installUpdate: () => ipcRenderer.invoke('desktop:update-install'),
  onUpdateState: callback => {
    const listener = (_, state) => callback(state);
    ipcRenderer.on('desktop:update-state', listener);
    return () => ipcRenderer.removeListener('desktop:update-state', listener);
  },
  saveSettings: value => ipcRenderer.invoke('desktop:save-settings', value),
  discardSettings: () => ipcRenderer.invoke('desktop:discard-settings'),
  importServiceAccount: () => ipcRenderer.invoke('desktop:import-account'),
  chooseBrowser: () => ipcRenderer.invoke('desktop:choose-browser'),
  openDataFolder: () => ipcRenderer.invoke('desktop:open-data'),
  backup: () => ipcRenderer.invoke('desktop:backup'),
  restoreBackup: () => ipcRenderer.invoke('desktop:restore'),
  refreshEtaProgress: () => ipcRenderer.invoke('desktop:refresh-eta-progress'),
  onEtaProgress: callback => {
    const listener = (_, text) => callback(text);
    ipcRenderer.on('desktop:eta-progress', listener);
    return () => ipcRenderer.removeListener('desktop:eta-progress', listener);
  },
  onCommand: callback => {
    const listener = (_, command) => callback(command);
    ipcRenderer.on('desktop:command', listener);
    return () => ipcRenderer.removeListener('desktop:command', listener);
  },
}));
