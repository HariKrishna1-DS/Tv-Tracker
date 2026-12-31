const {app, BrowserWindow, Menu, Tray, dialog, shell, ipcMain, safeStorage, nativeImage} = require('electron');
if (process.send && process.argv.includes('--aiven-queue')) {
  require('./aiven/worker.cjs');
  return;
}
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {spawn, execFile} = require('node:child_process');
const {createVault, publicSettings, validateSettings, validateServiceAccount, validateUiPreferences, allowedExternal, etaAccess} = require('./settings.cjs');
const {createUpdater, scheduleUpdateChecks} = require('./updater.cjs');

const testBuild = app.isPackaged && require('./package.json').sharedTest === true;
let samples;
app.setName(testBuild ? 'TV Tracker Test' : 'Tv Tracker');
app.setAppUserModelId(testBuild ? 'com.datatrace.tracker.sample218' : 'com.datatrace.studio');
// Keep the v2.0 profile and installer identity so a name change is a safe upgrade.
app.setPath('userData', process.env.DATATRACE_TEST_USER_DATA || path.join(app.getPath('appData'), testBuild ? 'TV Tracker Test 2.1.8' : 'DataTrace Studio'));
const root = path.resolve(__dirname, '..');
const sampleAvailable = () => !app.isPackaged && fs.existsSync(path.join(root, 'pilot', 'dist', 'index.html'));
const workerLauncher = path.join(root, 'pilot', 'worker', 'launch.mjs');
const workerAvailable = () => process.platform === 'win32' && sampleAvailable() &&
  fs.existsSync(workerLauncher) && fs.existsSync(path.join(root,'pilot','worker','node_modules','miniflare'));
let window, tray, backend, backendUrl = '', settings, vault, pendingAccount;
let quitting = false, restarting = false, quitRequested = false;
let updates, stopUpdateChecks, searchFix;
const token = crypto.randomBytes(32).toString('hex');
const icon = path.join(__dirname, 'assets', 'icon.png');
const dataPath = path.join(app.getPath('userData'), 'workspace');
const logPath = path.join(app.getPath('userData'), 'logs');
const settingsPath = path.join(app.getPath('userData'), 'settings.vault');
const {createSync,connect}=require('./aiven/sync.cjs');
const aiven=createSync({
  directory:path.join(app.getPath('userData'),'aiven'),safeStorage,
  account:()=>settings?.username||'',
  snapshot:async()=> (await engineRequest('/api/desktop/clarifications')).json(),
  send:(password,queue,request)=>connect(app.isPackaged,password,queue,request)
});
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.exit(0);

function detectBrowser() {
  return [settings.browserPath,
    path.join(process.env.ProgramFiles || '', 'Google/Chrome/Application/chrome.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Google/Chrome/Application/chrome.exe'),
    path.join(process.env['ProgramFiles(x86)'] || '', 'Microsoft/Edge/Application/msedge.exe'),
    path.join(process.env.ProgramFiles || '', 'Microsoft/Edge/Application/msedge.exe'),
  ].find(file => file && fs.existsSync(file)) || '';
}
function safeError(error) {
  let message = String(error?.message || error);
  for (const secret of [token, settings?.password, settings?.serviceAccount]) if (secret) message = message.split(secret).join('[redacted]');
  return message.slice(0, 2000);
}
const etaMode = () => etaAccess(settings, process.env.DATATRACE_ETA_WRITES);
function publicState() {
  const connectionRecovery = vault.status() || (settings.connectionRepairPending ? {status: 'incomplete', message: 'Complete your Google Sheets and TitleVision connection details, then save to resume scheduled work. Your saved captures are available.'} : null);
  return {...publicSettings(settings), ...etaMode(), connectionRecovery, version: app.getVersion(), dataPath, browserDetected: !!detectBrowser(), packaged: app.isPackaged};
}
function configureStartup(preserveDisabled = false) {
  // Retain the v2.0 registry entry name but update its executable after an upgrade.
  // Isolated test profiles must never change the user's Windows startup settings.
  if (app.isPackaged && !testBuild && !process.env.DATATRACE_TEST_USER_DATA) {
    const existing = preserveDisabled ? app.getLoginItemSettings().launchItems?.find(item => item.name === 'com.datatrace.studio') : null;
    app.setLoginItemSettings({openAtLogin: settings.startAtLogin, name: 'com.datatrace.studio', enabled: existing?.enabled ?? true});
  }
}
async function engineRequest(route, options = {}, timeoutMs = 30000) {
  const response = await fetch(`${backendUrl}${route}`, {...options, signal: AbortSignal.timeout(timeoutMs), headers: {...options.headers, 'X-DataTrace-Token': token}});
  if (!response.ok) {
    const result = await response.json().catch(() => ({}));
    throw Error(result.error || `The local engine returned ${response.status}.`);
  }
  return response;
}
function log(message) {
  fs.appendFileSync(path.join(logPath, 'desktop.log'), `${new Date().toISOString()} ${safeError(message)}\n`);
}
async function startBackend() {
  fs.mkdirSync(dataPath, {recursive: true});
  fs.mkdirSync(logPath, {recursive: true});
  const logFile = path.join(logPath, 'desktop.log');
  if (fs.existsSync(logFile) && fs.statSync(logFile).size > 5 * 1024 * 1024) fs.renameSync(logFile, `${logFile}.previous`);
  const executable = app.isPackaged ? path.join(process.resourcesPath, 'backend', 'datatrace-engine.exe') : process.env.DATATRACE_PYTHON || 'python';
  const args = app.isPackaged ? [] : [path.join(root, 'gsheet_dashboard', 'desktop_engine.py')];
  const env = {...process.env, PYTHONUNBUFFERED: '1', DATATRACE_DESKTOP: '1',
    DATATRACE_DATA_DIR: dataPath, DATATRACE_DESKTOP_TOKEN: token,
    DATATRACE_ETA_WRITES: etaMode().etaWrites ? '1' : '0',
    DATATRACE_SPREADSHEET_ID: settings.spreadsheetId, DATATRACE_QUEUE_URL: settings.queueUrl,
    DATATRACE_FULL_TRACKER: settings.fullTrackerTitle, DATATRACE_REMAINING_TRACKER: settings.remainingTrackerTitle,
    DATATRACE_USERNAME: settings.username, DATATRACE_PASSWORD: settings.password,
    DATATRACE_CONNECTION_RECOVERY: vault.status()?.status === 'locked' || settings.connectionRepairPending ? '1' : '0',
    GOOGLE_SERVICE_ACCOUNT_JSON: settings.serviceAccount, DATATRACE_HEADLESS: String(settings.headless === true),
    DATATRACE_NODE_EXECUTABLE: process.execPath,
    DATATRACE_EXTRACTOR_DIR: app.isPackaged ? path.join(process.resourcesPath, 'extractor') : path.join(root, '.desktop-build', 'extractor'),
    PUPPETEER_EXECUTABLE_PATH: detectBrowser(),
  };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.RENDER;
  delete env.PORT;
  const child = spawn(executable, args, {env, cwd: dataPath, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']});
  backend = child;
  await new Promise((resolve, reject) => {
    let pending = '', settled = false;
    const timer = setTimeout(() => finish(Error('The local engine did not become ready within 45 seconds. Open the logs folder for details.')), 45000);
    function finish(error) { if (settled) return; settled = true; clearTimeout(timer); error ? reject(error) : resolve(); }
    child.once('error', error => finish(error));
    child.once('exit', code => {
      finish(Error(`The local engine stopped during startup (code ${code}).`));
      if (settled && !quitting && !restarting && backend === child && window) showRecovery('The local engine stopped. Your saved data is still on this computer.');
    });
    child.stdout.on('data', chunk => {
      pending += chunk.toString();
      const lines = pending.split('\n'); pending = lines.pop();
      for (const line of lines) {
        if (line.startsWith('DATATRACE_READY ')) {
          try { const ready = JSON.parse(line.slice(16)); backendUrl = `http://127.0.0.1:${ready.port}`; finish(); }
          catch (error) { finish(error); }
        } else if (/^DATATRACE_CLARIFICATIONS \d+$/.test(line.trim())) {
          if(backend===child && !restarting && !quitting && aiven.status().enabled){
            aiven.run({action:'publish',last:Number(line.trim().split(' ')[1])})
              .catch(()=>log('Aiven sync could not start.'));
          }
        } else if (line.trim()) log(line);
      }
    });
    child.stderr.on('data', chunk => log(chunk.toString()));
  });
  await engineRequest('/api/health');
}
async function stopBackend(force = false) {
  const child = backend;
  if (!child || child.exitCode !== null) return;
  const exited = new Promise(resolve => child.once('exit', resolve));
  try { await engineRequest('/api/desktop/shutdown', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({force})}, 3000); } catch { /* process may already have exited */ }
  await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 3000))]);
  if (child.exitCode === null) {
    await new Promise(resolve => execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {windowsHide: true}, () => resolve()));
  }
  if (backend === child) backend = null;
}
async function showRecovery(message) {
  const {response} = await dialog.showMessageBox(window, {type: 'error', title: 'Tv Tracker', message, detail: 'Restart the local engine or open its logs to diagnose the problem.', buttons: ['Restart engine', 'Open logs', 'Quit'], defaultId: 0, cancelId: 2});
  if (response === 1) { await shell.openPath(logPath); return; }
  if (response === 2) return requestQuit();
  restarting = true;
  try { await stopBackend(true); await startBackend(); configureSession(); await window.loadURL(backendUrl); }
  catch (error) { dialog.showErrorBox('Could not start Tv Tracker', safeError(error)); }
  finally { restarting = false; }
}
function configureSession() {
  const session = window.webContents.session;
  session.setPermissionRequestHandler((_, __, callback) => callback(false));
  session.setPermissionCheckHandler(() => false);
  session.webRequest.onBeforeSendHeaders((details, callback) => {
    if (details.url.startsWith(`${backendUrl}/`)) details.requestHeaders['X-DataTrace-Token'] = token;
    callback({requestHeaders: details.requestHeaders});
  });
  session.webRequest.onBeforeRequest((details, callback) => {
    callback({cancel: !details.url.startsWith(`${backendUrl}/`) && !details.url.startsWith('blob:') && !details.url.startsWith('devtools:')});
  });
}
function focusWindow() { if (window) { if (window.isMinimized()) window.restore(); window.show(); window.focus(); } }
function sendCommand(command) { focusWindow(); window?.webContents.send('desktop:command', command); }
async function requestQuit() {
  if (quitRequested || quitting) return;
  if (searchFix?.running()) {
    searchFix.handle('pause',{closing:true});
    await dialog.showMessageBox(window, {type:'info', message:'SearchFix is pausing safely.',
      detail:'Keep Tv Tracker open until the current request and any Typing Assistant Save and Close finish. Then quit again. You can minimize the window while you wait.'});
    return;
  }
  quitRequested = true;
  try {
    const state = backendUrl && backend?.exitCode === null ? await (await engineRequest('/api/health')).json().catch(() => ({})) : {};
    if (state.running) {
      const {response} = await dialog.showMessageBox(window, {type: 'warning', message: 'A workspace job is still running.', detail: 'Keep the app open to let it finish. After a forced quit, check ETA History for any unconfirmed saves.', buttons: ['Keep running', 'Quit and cancel'], defaultId: 0, cancelId: 0});
      if (response === 0) return;
    }
    quitting = true;
    await stopBackend(true);
    tray?.destroy();
    app.quit();
  } catch (error) { log(error); quitting = true; await stopBackend(true); app.quit(); }
  finally { quitRequested = false; }
}
function searchFixService() {
  const extractor=app.isPackaged ? path.join(process.resourcesPath,'extractor') : path.join(__dirname,'extractor');
  searchFix ??= require('./searchfix.cjs').createSearchFix({
    folder:path.join(app.getPath('userData'),'searchfix'), workerRoot:path.join(extractor,'searchfix'),
    refreshPath:path.join(app.isPackaged ? extractor : path.join(root,'gsheet_dashboard'),'refresh_queue.cjs'),
    safeStorage,settings:()=>settings,detectBrowser,
    canRun:()=>!quitting && !quitRequested && !restarting && updates.state().status!=='installing',
    notify:badge=>{
      if(window && !window.isDestroyed()) window.webContents.send('desktop:searchfix-update',badge);
    }
  });
  return searchFix;
}
function activateSearchFix() {
  // An unavailable optional feature must never block the workspace.
  try {searchFixService().activate();}
  catch {log('Could not initialize SearchFix.');}
}
function registerIpc(refreshEta) {
  const handle = (channel, handler) => ipcMain.handle(channel, async (event, payload) => {
    if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || new URL(event.senderFrame.url).origin !== backendUrl) throw Error('This request is not from the trusted application window.');
    try { return await handler(payload); } catch (error) { throw Error(safeError(error)); }
  });
  handle('desktop:aiven', ({action,password,member})=>{
    if (!['status','connect','disconnect','retry','members','approve','revoke','teamID'].includes(action)) throw Error('Unknown Aiven operation.');
    return aiven.run({action,password,member});
  });
  handle('desktop:searchfix', async ({action,input}) => {
    if (quitting || quitRequested || updates.state().status==='installing') throw Error('Tv Tracker is closing.');
    if(action==='get-key') return shell.openExternal('https://aistudio.google.com/api-keys');
    searchFixService();
    if(input?.useLocalReport && ['resume','recheck'].includes(action)) {
      const order=searchFix.reportOrder(action,input);
      const login=settings.username;
      const choice=await dialog.showOpenDialog(window,{title:'Select the Typed Report for '+order,
        properties:['openFile'],filters:[{name:'Typed Report',extensions:['pdf','docx','doc']}]});
      if(choice.canceled) return {cancelled:true};
      const [file]=choice.filePaths;
      const confirmation=await dialog.showMessageBox(window,{type:'question',
        message:'Use this Typed Report for '+order+'?',
        detail:path.basename(file)+'\n\nConfirm that this file belongs to this order and is approved for analysis with Gemini. SearchFix reads the file without editing it or uploading it to TitleVision.',
        buttons:['Cancel','Use report'],defaultId:0,cancelId:0});
      if(confirmation.response!==1) return {cancelled:true};
      if(quitting || quitRequested || updates.state().status==='installing' || login!==settings.username ||
        searchFix.reportOrder(action,input)!==order) throw Error('The active account or order changed. Choose the report again.');
      return searchFix.handle(action,input,file);
    }
    return searchFix.handle(action,input);
  });
  if (testBuild) handle('desktop:worker-sample', () => samples.open());
  if (!app.isPackaged) handle('desktop:worker-sample', async () => {
    if (!workerAvailable()) throw Error('Build the sample and install the worker dependencies first.');
    const child = spawn(process.execPath, [workerLauncher], {
      env:{...process.env,ELECTRON_RUN_AS_NODE:'1'}, detached:true, stdio:'ignore', windowsHide:true
    });
    await new Promise((resolve,reject)=>{
      child.once('error',reject);
      child.once('spawn',resolve);
    });
    child.unref();
  });
  if (!app.isPackaged) handle('desktop:clarification-sample', async () => {
    if (!sampleAvailable()) throw Error('Build the sample from the pilot folder first.');
    const child = spawn(process.execPath, [path.join(root,'pilot','main.mjs'), '--two-users'],
      {detached:true, stdio:'ignore', windowsHide:true});
    await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('spawn', resolve);
    });
    child.unref();
  });
  handle('desktop:settings', () => publicState());
  handle('desktop:refresh-eta-progress', refreshEta);
  handle('desktop:preferences', () => settings.uiPreferences || {theme:'system', orderViews:[]});
  handle('desktop:save-preferences', input => {
    const uiPreferences = validateUiPreferences(input, settings.uiPreferences);
    const next = {...settings, uiPreferences};
    vault.write(next); settings = next;
    return uiPreferences;
  });
  handle('desktop:update-state', () => updates.state());
  handle('desktop:update-check', () => updates.check());
  handle('desktop:update-download', () => updates.download());
  handle('desktop:update-install', () => updates.install());
  handle('desktop:discard-settings', () => { pendingAccount = undefined; });
  handle('desktop:import-account', async () => {
    const result = await dialog.showOpenDialog(window, {title: 'Import Google service-account key', properties: ['openFile'], filters: [{name: 'Google JSON key', extensions: ['json']}]});
    if (result.canceled) return null;
    if (fs.statSync(result.filePaths[0]).size > 65536) throw Error('This key file is too large.');
    pendingAccount = validateServiceAccount(fs.readFileSync(result.filePaths[0], 'utf8'));
    return {email: JSON.parse(pendingAccount).client_email};
  });
  handle('desktop:choose-browser', async () => {
    const result = await dialog.showOpenDialog(window, {title: 'Choose Microsoft Edge or Google Chrome', properties: ['openFile'], filters: [{name: 'Browser application', extensions: ['exe']}]});
    return result.canceled ? null : result.filePaths[0];
  });
  handle('desktop:save-settings', async input => {
    if (updates.state().status === 'installing') throw Error('Wait for the update to finish before changing settings.');
    const health = await (await engineRequest('/api/health')).json();
    if (health.running) throw Error('Wait for the current extraction or sync to finish before changing connections.');
    const next = validateSettings(input, settings);
    if (etaMode().etaWritesForced) next.etaWrites = settings.etaWrites;
    if (next.etaWrites && !settings.etaWrites) {
      const choice = await dialog.showMessageBox(window, {
        type: 'warning', message: 'Allow approved SLA/ETA updates on TitleVision?',
        detail: 'Import prior History and check unresolved attempts first. Each batch still requires review and approval. Background scans never submit changes.',
        buttons: ['Cancel', 'Allow reviewed updates'], defaultId: 0, cancelId: 0,
      });
      if (choice.response !== 1) throw Error('Settings unchanged. Live updates remain off.');
    }
    if (pendingAccount) next.serviceAccount = pendingAccount;
    if (input.clearServiceAccount === true) next.serviceAccount = '';
    if (vault.status()?.status === 'locked') next.connectionRepairPending = true;
    if (next.connectionRepairPending && next.username && next.password && next.spreadsheetId && next.serviceAccount) next.connectionRepairPending = false;
    if (vault.status()?.status === 'locked') {
      const confirmation = await dialog.showMessageBox(window, {type: 'warning', message: 'Save these as your new connections?', detail: 'The original encrypted settings and their encryption metadata will be retained in connection-backups. Saved captures are unchanged.', buttons: ['Cancel', 'Save connections'], defaultId: 0, cancelId: 0});
      if (confirmation.response !== 1) throw Error('Connections were not replaced. Your original settings are preserved.');
    }
    if (searchFix?.running() && next.username!==settings.username) throw Error('Pause SearchFix before switching TitleVision accounts.');
    const loginChanged=next.username!==settings.username || next.password!==settings.password;
    if(loginChanged || next.queueUrl!==settings.queueUrl)samples?.closeLive();
    vault.write(next, {replaceUnreadable: true}); settings = next; pendingAccount = undefined;
    configureStartup();
    restarting = true;
    try { await stopBackend(); await startBackend(); configureSession(); }
    finally { restarting = false; }
    if(loginChanged && !searchFix?.running()) activateSearchFix();
    // Reply before navigating so the invoking renderer receives its result.
    setTimeout(() => window?.loadURL(backendUrl), 250);
    return publicState();
  });
  handle('desktop:open-data', () => shell.openPath(dataPath));
  handle('desktop:backup', async () => {
    const result = await dialog.showSaveDialog(window, {title: 'Back up local workspace', defaultPath: `Tv-Tracker-backup-${new Date().toISOString().slice(0, 10)}.zip`, filters: [{name: 'Workspace backup', extensions: ['zip']}]});
    if (result.canceled) return {cancelled: true};
    const response = await engineRequest('/api/desktop/backup');
    fs.writeFileSync(result.filePath, Buffer.from(await response.arrayBuffer()));
    return {saved: true, path: result.filePath};
  });
  handle('desktop:restore', async () => {
    const choice = await dialog.showOpenDialog(window, {title: 'Restore a Tv Tracker backup', properties: ['openFile'], filters: [{name: 'Workspace backup', extensions: ['zip']}]});
    if (choice.canceled) return {cancelled: true};
    const confirmation = await dialog.showMessageBox(window, {type: 'warning', message: 'Replace the local workspace with this backup?', detail: 'Google Sheets and encrypted credentials are unchanged. A safety copy of the current local workspace will be retained.', buttons: ['Cancel', 'Restore backup'], defaultId: 0, cancelId: 0});
    if (confirmation.response !== 1) return {cancelled: true};
    const file = choice.filePaths[0];
    if (fs.statSync(file).size > 100 * 1024 * 1024) throw Error('Backups are limited to 100 MB.');
    const response = await engineRequest('/api/desktop/restore', {method: 'POST', headers: {'Content-Type': 'application/zip'}, body: fs.readFileSync(file)});
    setTimeout(() => window?.reload(), 250);
    return response.json();
  });
}
async function launch() {
  if (testBuild) {
    const src = path.join(process.resourcesPath,'sample','session.mjs');
    const {createSample} = await import(require('node:url').pathToFileURL(src).href);
    samples = createSample(require('electron'),icon,{
      account:()=>settings.username?.trim().toLowerCase()||'',
      async clarifications(body){
        if(restarting || quitting)throw Error('Tracker is restarting.');
        const options=body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{};
        try{return await (await engineRequest('/api/desktop/clarifications',options,8000)).json();}
        catch(error){throw Error(safeError(error));}
      },
      searchFix:(action,input)=>searchFixService().handle(action,input),
      async startSearchFix(account){
        const service=searchFixService();
        const state=service.handle('state',{});
        if(!state.connected || service.running())return;
        const {response}=await dialog.showMessageBox({
          type:'question',message:state.hasKey?'Start live SearchFix analysis?':'Check the live SearchFix queue?',
          detail:state.hasKey?'This uses the main Tracker’s saved Gemini settings and may send order evidence for analysis.':'Uses the TitleVision connection in the main Tracker.',
          buttons:['Cancel','Continue'],defaultId:0,cancelId:0
        });
        if(response!==1 || account!==settings.username?.trim().toLowerCase() || quitting || restarting || service.running())return;
        if(service.handle('state',{}).hasKey!==state.hasKey)throw Error('SearchFix settings changed. Try again.');
        service.handle('start',{});
      }
    });
  }
  vault = createVault(settingsPath, safeStorage); settings = vault.readRecoverably();
  if (vault.status()?.status !== 'locked') configureStartup(true);
  await startBackend();
  window = new BrowserWindow({title: 'Tv Tracker', width: 1440, height: 960, minWidth: 980, minHeight: 680, backgroundColor: '#f5f6fa', show: false, icon,
    webPreferences: {preload: path.join(__dirname, 'preload.cjs'), nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true, spellcheck: false,
      additionalArguments: [...(sampleAvailable() || testBuild?['--local-clarification-test']:[]),
        ...(workerAvailable() || testBuild?['--local-worker-test']:[]),
        ...(testBuild?['--shared-test-build']:[])]}});
  updates = createUpdater({updater: require('electron-updater').autoUpdater,
    enabled: app.isPackaged && !testBuild && process.platform === 'win32', version: app.getVersion(),
    releaseBuild: require('./build-info.json').releaseBuild,
    notify: state => { if (window && !window.isDestroyed()) window.webContents.send('desktop:update-state', state); },
    prepareInstall: async () => {
      if (searchFix?.running()) throw Error('Pause SearchFix before installing an update.');
      if (restarting || quitRequested) throw Error('Wait for the app to finish restarting before installing.');
      // Preserve both encrypted connections and their profile key before replacing binaries.
      vault.backup();
      // The engine atomically enters maintenance mode and rejects shutdown during active jobs.
      await engineRequest('/api/desktop/shutdown', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({force: false, backup: true})});
      quitting = true;
      const child = backend;
      if (child && child.exitCode === null) {
        await Promise.race([new Promise(resolve => child.once('exit', resolve)), new Promise(resolve => setTimeout(resolve, 3000))]);
      }
      await stopBackend();
    },
    recoverInstall: async () => {
      quitting = false; restarting = true;
      try { await startBackend(); configureSession(); await window.loadURL(backendUrl); }
      finally { restarting = false; }
    },
  });
  configureSession(); registerIpc(() => reportEta());
  window.webContents.on('will-navigate', (event, url) => { if (!url.startsWith(`${backendUrl}/`) && url !== backendUrl) event.preventDefault(); });
  window.webContents.setWindowOpenHandler(({url}) => { if (allowedExternal(url) || /^https:\/\/traceqlabs\.com\/downloads\/pace\/\d+(?:\.\d+){2,3}$/.test(url)) shell.openExternal(url); return {action: 'deny'}; });
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  window.webContents.on('render-process-gone', (_, details) => { if (!quitting) showRecovery(`The interface stopped (${details.reason}).`); });
  window.webContents.session.on('will-download', (_, item) => item.setSaveDialogOptions({title: 'Save export', defaultPath: path.join(app.getPath('downloads'), path.basename(item.getFilename()))}));
  // Chromium can report a visible document after the native window hides.
  const reportVisibility = () => {
    if (!quitting && !window.isDestroyed()) {
      window.webContents.send('desktop:window-hidden', !window.isVisible() || window.isMinimized());
    }
  };
  for (const event of ['hide','show','minimize','restore']) window.on(event, reportVisibility);
  window.webContents.on('did-finish-load', reportVisibility);
  window.once('ready-to-show', () => window.show());
  window.on('close', event => { if (quitting) return; event.preventDefault(); if (settings.closeToTray) window.hide(); else requestQuit(); });
  const menu = [
    {label: 'Workspace', submenu: [{label: 'Connections & settings', accelerator: 'CmdOrCtrl+,', click: () => sendCommand('settings')}, {label: 'Quick actions', accelerator: 'CmdOrCtrl+K', click: () => sendCommand('commands')}, {type: 'separator'}, {label: 'Quit Tv Tracker', accelerator: 'Alt+F4', click: requestQuit}]},
    {label: 'Edit', submenu: [{role: 'undo'}, {role: 'redo'}, {type: 'separator'}, {role: 'cut'}, {role: 'copy'}, {role: 'paste'}, {role: 'selectAll'}]},
    {label: 'View', submenu: [{role: 'resetZoom'}, {role: 'zoomIn'}, {role: 'zoomOut'}, {role: 'togglefullscreen'}]},
    {label: 'Help', submenu: [{label: 'Check for updates', click: () => { sendCommand('updates'); updates.check(); }}, {type: 'separator'}, {label: 'Open local data', click: () => shell.openPath(dataPath)}, {label: 'Open logs', click: () => shell.openPath(logPath)}, {label: 'About Tv Tracker', click: () => dialog.showMessageBox(window, {message: 'Tv Tracker', detail: `Version ${app.getVersion()}\nLocal Windows workspace. Google Sheets and TitleVision require internet access.\nSchedules run while the app is open or in the tray.`})}]},
  ];
  if (testBuild) {
    menu[0].submenu.unshift({label:'Shared orders • 2.1.8',click:()=>samples.open()});
    menu[3].submenu.splice(0,2);
    window.on('page-title-updated',event=>event.preventDefault());
    window.setTitle('TV Tracker Test 2.1.8');
  }
  Menu.setApplicationMenu(Menu.buildFromTemplate(menu));
  tray = new Tray(nativeImage.createFromPath(icon).resize({width: 20, height: 20}));
  tray.setToolTip('Tv Tracker · running locally');
  tray.setContextMenu(Menu.buildFromTemplate([{label: 'Open Tv Tracker', click: focusWindow}, {label: 'Connections & settings', click: () => sendCommand('settings')}, {type: 'separator'}, {label: 'Quit', click: requestQuit}]));
  tray.on('double-click', focusWindow);
  // Main stays live when Chromium throttles the hidden renderer in tray mode.
  let etaTimer, reporting = false, refreshQueued = false;
  const reportEta = async () => {
    if (quitting || window?.isDestroyed()) return;
    if (reporting) { refreshQueued = true; return; }
    clearTimeout(etaTimer);
    reporting = true;
    let interval = 5000;
    try {
      const {label, busy, schedule, held, available} = await (await engineRequest('/api/desktop/eta/status', {}, 3000)).json();
      const status = label || (schedule.minutes ? !available ? 'Setup needed' : held ? 'On hold' : 'Scheduled' : '');
      if (busy) interval = 1500;
      if (!refreshQueued && !quitting && !tray.isDestroyed() && !window.isDestroyed()) {
        tray.setToolTip(status ? 'Tv Tracker · SLA/ETA · ' + status : 'Tv Tracker · running locally');
        window.webContents.send('desktop:eta-progress', status);
      }
    } catch { /* A transient local engine restart is covered by the next poll. */ }
    finally {
      reporting = false;
      if (!quitting) etaTimer = setTimeout(reportEta, refreshQueued ? 0 : interval).unref();
      refreshQueued = false;
    }
  };
  window.webContents.once('did-finish-load', reportEta);
  await window.loadURL(backendUrl);
  activateSearchFix();
  if (testBuild) samples.open();
  if (app.isPackaged && !testBuild) stopUpdateChecks = scheduleUpdateChecks(updates);
}
app.on('second-instance', focusWindow);
app.on('activate', focusWindow);
app.on('before-quit', event => { if (!quitting) { event.preventDefault(); requestQuit(); } });
app.on('window-all-closed', () => { if (quitting) app.quit(); });
app.on('will-quit', () => {searchFix?.stop(); stopUpdateChecks?.();});
if (gotLock) app.whenReady().then(launch).catch(async error => {
  quitting = true;
  await stopBackend(true);
  dialog.showErrorBox('Tv Tracker could not start', `${safeError(error)}\n\nLogs: ${logPath}`);
  app.quit();
});
