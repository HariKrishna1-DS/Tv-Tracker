import {LoadingScreen} from './LoadingExperience';
import React, {useEffect, useLayoutEffect, useRef, useState} from 'react';
import {saveBlob} from './workspaceUtils';
import {version as workspaceVersion} from '../package.json';
import {ArrowRight, Check, Command, Database, Download, FolderOpen, HardDrive, KeyRound, LoaderCircle, Monitor, Plug, Settings2, ShieldCheck, Upload, WifiOff, X} from 'lucide-react';

export class WorkspaceBoundary extends React.Component {
  state = {failed: false};
  static getDerivedStateFromError() { return {failed: true}; }
  render() {
    if (this.state.failed) return <div className="recovery-screen"><div className="brand-mark"><Monitor size={28}/></div><h1>Let’s reopen your workspace</h1><p>The interface encountered a problem. Your saved data is still on this computer.</p><button className="primary" onClick={()=>location.reload()}>Reload workspace</button></div>;
    return this.props.children;
  }
}

export function OfflineNotice({snapshot}) {
  return snapshot?.offline ? <div className="offline-notice" role="status"><WifiOff size={17}/><div><strong>{snapshot.mode==='excel'?'Viewing saved imported Excel data':'Viewing a saved Google Sheets copy'}</strong><span>Last refreshed {new Date(snapshot.updated_at).toLocaleString()}. {snapshot.mode==='excel'?'Reconnecting to the local application.':'Reconnect to sync changes.'}</span></div></div> : null;
}

export function Dialog({title, children, onClose, className='', initialFocus=''}) {
  const ref=useRef();
  useLayoutEffect(()=>{
    const dialog=ref.current;
    const previousFocus=document.activeElement;
    const containers=[document.scrollingElement,...document.querySelectorAll('main,.table-scroll')].filter(Boolean);
    const positions=containers.map(element=>({element,top:element.scrollTop,left:element.scrollLeft}));
    const restorePosition=()=>positions.forEach(({element,top,left})=>{element.scrollTop=top;element.scrollLeft=left;});
    dialog.showModal();
    if(initialFocus)dialog.querySelector(initialFocus)?.focus({preventScroll:true});
    restorePosition();
    return()=>{
      dialog.close();
      if(previousFocus?.isConnected)previousFocus.focus({preventScroll:true});
      restorePosition();
    };
  },[]);
  return <dialog ref={ref} aria-label={title} className={`studio-dialog ${className}`} onCancel={event=>{event.preventDefault();onClose();}} onClick={event=>{if(event.target===event.currentTarget)onClose();}}><div className="studio-dialog-heading"><div><span className="eyebrow">TV TRACKER</span><h2>{title}</h2></div><button className="icon-button" aria-label="Close dialog" onClick={onClose}><X size={20}/></button></div>{children}</dialog>;
}

export function LocalWelcome({onImport}) {
  const desktop=!!window.desktop;
  return <section className="welcome-workspace">
    <div className="welcome-intro"><span className="welcome-tag"><span/>YOUR LOCAL WORKSPACE</span><h2>Clear work.<br/><span>Confident decisions.</span></h2><p>Keep your title production, daily performance, and saved captures in one focused workspace.</p><div className="welcome-actions"><button className="primary" onClick={()=>window.dispatchEvent(new Event('datatrace:settings'))}><Plug size={17}/>{desktop?'Set up TitleVision':'Connection setup'}<ArrowRight size={16}/></button><button className="secondary" onClick={onImport}><Upload size={16}/>Import Excel or CSV</button></div><div className="local-assurance"><ShieldCheck size={16}/>Captures are saved on this computer. Google Sheets sync is optional.</div></div>
    <div className="welcome-steps"><div className="welcome-steps-title"><Monitor size={20}/><strong>A workspace that works your way</strong></div>{[
      ['01','Connect to TitleVision','Save your TitleVision username and password to extract the queue.'],
      ['02','Capture with confidence','Run a fresh extraction or import an existing queue file.'],
      ['03','Keep everything in view','Review production, compare captures, and export your reports.'],
    ].map(([number,title,text])=><div className="welcome-step" key={number}><span>{number}</span><div><h3>{title}</h3><p>{text}</p></div></div>)}<div className="welcome-footnote"><HardDrive size={15}/>No hosting required <span>·</span> Google Sheets sync when online</div></div>
    <div className="capability-grid">{[[Database,'A reliable history','Your captures stay available across restarts.'],[WifiOff,'Useful offline','Read the last saved production report with its refresh time.'],[ShieldCheck,'Private by design','Desktop credentials are encrypted for your Windows account.']].map(([Icon,title,text])=><article key={title}><Icon size={22}/><h3>{title}</h3><p>{text}</p></article>)}</div>
  </section>;
}

function Updates({running}) {
  return window.desktop?<DesktopUpdates running={running}/>:<section className="settings-section update-section"><h3>Tv Tracker downloads</h3><p className="field-help">Local workspace version {workspaceVersion}. The latest Windows application is available on GitHub.</p><div className="settings-actions"><a className="primary" href="https://github.com/HariKrishna1-DS/powerBI_Sync/releases/latest" target="_blank" rel="noopener noreferrer"><Download size={16}/>Download latest version</a></div><p className="field-help">Choose the Windows installer under Assets. After downloading, open it from your Downloads folder to install and open Tv Tracker. Downloads start only when you choose. The installed application also offers manual download and installation in this Updates tab.</p></section>;
}

function DesktopUpdates({running}) {
  const [state,setState]=useState(null),[error,setError]=useState('');
  useEffect(()=>{let active=true;const receive=value=>{if(active)setState(value);};const unsubscribe=window.desktop.onUpdateState(receive);window.desktop.getUpdateState().then(receive).catch(e=>setError(e.message));return()=>{active=false;unsubscribe();};},[]);
  async function act(method){setError('');try{setState(await window.desktop[method]());}catch(e){setError(e.message);}}
  if(!state)return <p role="status">{error||'Loading update status…'}</p>;
  const working=['checking','downloading','installing'].includes(state.status);
  return <section className="settings-section update-section"><h3>Tv Tracker updates</h3><p className="field-help">Installed version {state.currentVersion}. New versions come from the official Tv Tracker GitHub releases.</p><p role="status" aria-live="polite">{state.message}</p>
    {state.status==='downloading'&&<div className="update-progress"><progress aria-label="Update download progress" max="100" value={state.percent}/><span>{Math.round(state.percent)}%</span></div>}
    <div className="settings-actions">
      {!['downloaded','installing','unsupported'].includes(state.status)&&<button type="button" className="secondary" disabled={working} onClick={()=>act('checkForUpdates')}>{state.status==='checking'?<LoaderCircle size={16} className="spin"/>:<Download size={16}/>}Check for updates</button>}
      {state.status==='available'&&<button type="button" className="primary" onClick={()=>act('downloadUpdate')}><Download size={16}/>{state.reupdate?'Reinstall':`Download ${state.version}`}</button>}
      {state.status==='downloaded'&&<button type="button" className="primary" disabled={running} onClick={()=>act('installUpdate')}><ArrowRight size={16}/>{state.reupdate?'Reinstall & open':'Install & open'} {state.version}</button>}
    </div><p className="field-help">Updates are checked automatically after startup and every six hours. Downloads and installation start only when you choose. Finish active captures and syncs before restarting. Your local workspace and saved connections are backed up before installation.</p>{state.lastChecked&&<p className="field-help">Last checked: {new Date(state.lastChecked).toLocaleString()}</p>}{error&&<p role="alert">{error}</p>}
  </section>;
}

function Connections({onClose,running,initialTab='connections',sheetSyncSetup=false,etaSetup=false}) {
  const [form,setForm]=useState(null),[busy,setBusy]=useState(false),[message,setMessage]=useState(''),[error,setError]=useState(''),[tab,setTab]=useState(initialTab);
  const keyInput=useRef(), etaPreference=useRef(), saved=useRef(false);
  const desktop=!!window.desktop;
  async function localRequest(path,body) {
    const response=await fetch(`/api/local/${path}`,body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json','X-Settings-Token':form.csrfToken},body:JSON.stringify(body),signal:AbortSignal.timeout(120000)});
    const value=await response.json();
    if(!response.ok)throw Error(value.error||'The connection settings could not be updated.');
    return value;
  }
  useEffect(()=>setTab(initialTab),[initialTab]);
  useEffect(()=>{let active=true;(desktop?window.desktop.getSettings():localRequest('settings')).then(value=>{if(active)setForm({...value,password:''});}).catch(e=>{if(active)setError(e.message);});return()=>{active=false;window.desktop?.discardSettings().catch(()=>{});};},[]);
  const settingsLoaded = !!form;
  useLayoutEffect(()=>{
    const control=etaPreference.current;
    if (!etaSetup || tab!=='connections' || !control) return;
    control.scrollIntoView({block:'center'});
    control.focus({preventScroll:true});
  },[etaSetup,tab,settingsLoaded]);
  const update=(key,value)=>setForm(current=>({...current,[key]:value}));
  async function action(fn) {setBusy(true);setError('');setMessage('');try{await fn();}catch(e){setError(e.message.replace(/^Error invoking remote method '[^']+': Error: /,''));}finally{setBusy(false);}}
  function close(){if(busy)return;if(!desktop&&saved.current)location.reload();else onClose();}
  async function save(event) {
    event.preventDefault();
    await action(async()=>{
      const payload=form.clearServiceAccount?{...form,serviceAccount:''}:form;
      if(desktop){
        await window.desktop.saveSettings(payload);
        setMessage('Settings saved. Reopening your workspace…');
      }else{
        const value=await localRequest('settings',payload);
        if(form.clearServiceAccount&&value.serviceAccountEmail)throw Error('The local server still has the saved key. Restart it and try again.');
        setForm({...value,password:''});
        saved.current=true;
        setMessage(form.clearServiceAccount?'Service-account key removed.':value.googleConfigured?'Settings saved. You can test the connection now.':'Settings saved.');
      }
    });
  }
  function selectKey(email,serviceAccount){
    setForm(current=>({...current,serviceAccount,serviceAccountEmail:email,clearServiceAccount:false}));
    setMessage('Key selected. Save settings to apply it.');
  }
  async function importKey(event){const file=event.target.files?.[0];event.target.value='';if(!file)return;await action(async()=>{if(file.size>65536)throw Error('Choose a service-account JSON file smaller than 64 KB.');const raw=await file.text();let value;try{value=JSON.parse(raw.replace(/^\uFEFF/,''));}catch{throw Error('The selected file is not valid JSON.');}if(value?.type!=='service_account'||!value.client_email||!value.private_key)throw Error('Choose a Google service-account JSON key.');selectKey(value.client_email,JSON.stringify(value));});}
  async function checkConnection() {await action(async()=>{if(!desktop){const value=await localRequest('check-connection',{});setMessage(`Connected to ${value.title}.${value.missingTrackers.length?` Tracker tabs not found: ${value.missingTrackers.join(', ')}.`:' Both tracker tabs are available.'}`);return;}const response=await fetch('/api/desktop/check-connection',{method:'POST',signal:AbortSignal.timeout(120000)});const value=await response.json();if(!response.ok)throw Error(value.error);setMessage(`Connected. ${value.orders.toLocaleString()} production orders are available. Next capture: preview${value.next_preview}.`);});}
  return <Dialog title="Connections & settings" onClose={close} className="settings-dialog">
    {!form?<div className="settings-body">{error?<p role="alert">{error}</p>:<LoadingScreen title="Loading settings…"/>}</div>:<form onSubmit={save}>
      <div className="settings-tabs" role="tablist" aria-label="Settings sections"><button type="button" role="tab" aria-selected={tab==='connections'} onClick={()=>setTab('connections')}><Plug size={16}/>Connections</button>{desktop&&<button type="button" role="tab" aria-selected={tab==='workspace'} onClick={()=>setTab('workspace')}><HardDrive size={16}/>Workspace</button>}<button type="button" role="tab" aria-selected={tab==='updates'} onClick={()=>setTab('updates')}><Download size={16}/>Updates</button></div>
      <div className="settings-body" role="tabpanel">
      {form.connectionRecovery&&<div className="notice warning" role="alert">{form.connectionRecovery.message}</div>}
      {tab==='connections'?<>
        <div className="settings-section"><div className="settings-section-heading titlevision-settings-heading"><div className="settings-section-icon"><Plug size={20}/></div><div><h3>TitleVision</h3><p>Queue extraction</p></div><button type="button" role="switch" aria-label="Headless extraction" aria-checked={form.headless===true} aria-describedby="titlevision-headless-help" className={form.headless?'primary':'secondary'} disabled={busy||running} onClick={()=>update('headless',!form.headless)}>Headless {form.headless?'On':'Off'}</button><span className={`connection-pill ${form.username&&form.passwordSet?'ready':''}`}>{form.username&&form.passwordSet?'Credentials saved':'Setup needed'}</span></div>
          {desktop&&!form.passwordSet&&<p className="field-help">Save your TitleVision username and password, then select Extract Queue. A default queue URL is already set.</p>}
          <div className="form-grid"><label>Username<input autoFocus={!sheetSyncSetup&&!etaSetup} value={form.username} onChange={e=>update('username',e.target.value)} autoComplete="username"/></label><label>Password<input type="password" value={form.password} onChange={e=>update('password',e.target.value)} placeholder={form.passwordSet?'Saved securely · leave blank to keep':'Enter your password'} autoComplete="new-password"/></label></div>
          <label>Queue URL<input type="url" value={form.queueUrl} onChange={e=>update('queueUrl',e.target.value)} required/></label>
          <p id="titlevision-headless-help" className="field-help">Headless On hides the TitleVision browser during captures and background ETA previews. Off opens a visible browser window. Save settings to apply.</p>
          {desktop&&<><label className="check-row"><input ref={etaPreference} type="checkbox" checked={form.etaWrites===true} disabled={busy||running||form.etaWritesForced} onChange={e=>update('etaWrites',e.target.checked)}/> Allow reviewed SLA/ETA updates</label>
          <p className="field-help">{form.etaWritesForced?'The launcher controls this setting. ':''}Each batch requires approval. Background scans only read orders.</p></>}
        </div>
        <div className="settings-section"><div className="settings-section-heading google-sheets-heading"><div className="settings-section-icon"><Database size={20}/></div><div><h3>Google Sheets</h3><p>Optional for local use</p></div><div className="google-sheets-resource-links" aria-label="Google Sheets setup links"><a className="secondary" href="https://console.cloud.google.com/welcome" target="_blank" rel="noopener noreferrer" title="Open Google Cloud to manage service-account keys">SA Key</a><a className="secondary" href="https://console.cloud.google.com/apis/api/sheets.googleapis.com" target="_blank" rel="noopener noreferrer" title="Open the Google Sheets API page">Google Sheets Enable</a><a className="secondary" href="https://docs.google.com/spreadsheets/" target="_blank" rel="noopener noreferrer" title="Open Google Spreadsheets">Spreadsheet</a></div><span className={`connection-pill ${form.googleConfigured?'ready':''}`}>{form.googleConfigured?'Details saved':'Optional'}</span></div>
          {!form.googleConfigured&&<p className="field-help" role={sheetSyncSetup?'status':undefined}>{sheetSyncSetup?'Set up Google Sheets to turn on Sheet Sync. ':'You can leave these fields blank for queue extraction. '}To sync, enable the Google Sheets API, enter your spreadsheet URL and upload a service-account JSON key. Share the spreadsheet with the service account as Editor, then save settings.</p>}
          {sheetSyncSetup&&form.googleConfigured&&<p className="field-help" role="status">Google Sheets details are saved. Close settings and turn on Sheet Sync.</p>}
          <label>Spreadsheet URL or ID<input autoFocus={sheetSyncSetup&&!etaSetup} value={form.spreadsheetId} onChange={e=>update('spreadsheetId',e.target.value)} placeholder="https://docs.google.com/spreadsheets/d/…" autoComplete="off"/></label>
          <div className="form-grid"><label>Full Title tracker tab<input value={form.fullTrackerTitle} onChange={e=>update('fullTrackerTitle',e.target.value)} required maxLength={100}/></label><label>Remaining Products tracker tab<input value={form.remainingTrackerTitle} onChange={e=>update('remainingTrackerTitle',e.target.value)} required maxLength={100}/></label></div>
          {!desktop&&<input ref={keyInput} type="file" accept=".json,application/json" hidden aria-label="Service-account JSON key" onChange={importKey}/>}
          <div className="credential-row">
            <div><strong>Service-account key</strong><p>{form.clearServiceAccount?<span role="status">Key will be removed when you save. Sheet Sync will turn off.</span>:form.serviceAccountEmail||'Upload a service-account .json file from Google Cloud.'}</p></div>
            <div className="inline">
              <button type="button" className="secondary" disabled={busy} onClick={()=>desktop?action(async()=>{const value=await window.desktop.importServiceAccount();if(value)selectKey(value.email);}):keyInput.current?.click()}><KeyRound size={16}/>{form.serviceAccountEmail&&!form.clearServiceAccount?'Replace key':'Upload JSON key'}</button>
              {form.serviceAccountEmail&&<button type="button" className="secondary" disabled={busy} onClick={()=>{update('clearServiceAccount',!form.clearServiceAccount);setMessage('');}}>{form.clearServiceAccount?'Undo removal':'Remove key'}</button>}
            </div>
          </div>
          {form.serviceAccountEmail&&!form.clearServiceAccount&&<p className="field-help">Share the spreadsheet with this service-account email as Editor. Save settings, then test the saved connection to verify access.</p>}
          <button type="button" className="text-button" disabled={busy||running||!form.googleConfigured||form.clearServiceAccount} onClick={checkConnection}>Test saved Google Sheets connection</button>
        </div>
      </>:tab==='updates'?<Updates running={running}/>:<>
        <div className="settings-section"><h3>Local data & recovery</h3><p className="field-help">Captures, pending syncs, and saved reports stay in your Windows profile. Backups exclude passwords and private keys.</p><code className="data-path">{form.dataPath}</code><div className="settings-actions"><button type="button" className="secondary" onClick={()=>action(()=>window.desktop.openDataFolder())}><FolderOpen size={16}/>Open data folder</button><button type="button" className="secondary" disabled={busy||running} onClick={()=>action(async()=>{const value=await window.desktop.backup();if(value.saved)setMessage(`Backup saved: ${value.path}`);})}><Download size={16}/>Create backup</button><button type="button" className="secondary" disabled={busy||running} onClick={()=>action(async()=>{const value=await window.desktop.restoreBackup();if(value.restored)setMessage('Workspace restored. Reopening…');})}><Upload size={16}/>Restore backup</button></div></div>
        <div className="settings-section"><h3>Support diagnostics</h3><p className="field-help">Export operation times, failure categories and workspace counts. The file excludes credentials, account names and order contents.</p><button type="button" className="secondary" disabled={busy} onClick={()=>action(async()=>{const response=await fetch('/api/desktop/diagnostics');if(!response.ok)throw Error('Diagnostics could not be exported.');const value=await response.json();saveBlob(new Blob([JSON.stringify(value,null,2)],{type:'application/json'}),'Tv-Tracker-diagnostics.json');setMessage('Diagnostics exported.');})}><Download size={16}/>Export diagnostics</button></div>
        <div className="settings-section"><h3>App behavior</h3><label className="check-row"><input type="checkbox" checked={form.closeToTray} onChange={e=>update('closeToTray',e.target.checked)}/>Keep running in the system tray when the window closes</label><label className="check-row"><input type="checkbox" checked={form.startAtLogin} onChange={e=>update('startAtLogin',e.target.checked)}/>Start Tv Tracker when I sign in to Windows</label><p className="field-help">Scheduled extractions run on selected days while the app is open or in the tray and the computer is awake. After a missed time, one catch-up capture covers all missed times that day. Older days are skipped. Use Workspace → Quit to stop the app.</p></div>
        <div className="settings-section"><h3>Extraction browser</h3><p className="field-help">{form.browserDetected?'A supported browser was detected.':'Install Microsoft Edge or Google Chrome, or select its executable.'}</p><div className="browser-choice"><input aria-label="Browser executable" value={form.browserPath} readOnly placeholder="Automatically detect Edge or Chrome"/><button type="button" className="secondary" onClick={()=>action(async()=>{const value=await window.desktop.chooseBrowser();if(value)update('browserPath',value);})}>Choose browser</button><button type="button" className="text-button" onClick={()=>update('browserPath','')}>Use automatic</button></div></div>
      </>}
      {error&&<div className="notice error" role="alert">{error}</div>}{message&&<div className="notice success" role="status"><Check size={16}/>{message}</div>}
      </div><div className="settings-footer"><span><ShieldCheck size={15}/>Protected with Windows encryption</span><button type="button" className="secondary" onClick={close} disabled={busy}>{saved.current?'Done':'Cancel'}</button><button className="primary" disabled={busy||running}>{busy?<LoaderCircle size={16} className="spin"/>:<Check size={16}/>}Save settings</button></div>
    </form>}
  </Dialog>;
}

const PAGES=[['captures','Saved captures'],['daily','Daily Orders'],['monthly','Monthly Orders'],['sla','SLA Status'],['clarifications','Clarification Orders'],['eta','SLA/ETA Update'],['capacity','Capacity Report'],['changes','Changes between captures']];
function ReleaseNotice({update,onOpen}) {
  if (!update?.version || !['available','downloading','downloaded'].includes(update.status)) return null;
  const version = 'v' + update.version;
  const label = update.status === 'downloaded' ? `${version} ready to install`
    : update.status === 'downloading' ? `Downloading ${version} · ${Math.round(update.percent)}%`
    : update.reupdate ? `New build of ${version}` : `New version ${version}`;
  return <div className="release-notice">
    <button type="button" title="Open Settings → Updates" onClick={onOpen}>
      <Download size={14} aria-hidden="true"/>{label}<ArrowRight size={14} aria-hidden="true"/>
    </button>
  </div>;
}

export function DesktopTools({reportMode,onNavigate,onImport,running}) {
  const [settings,setSettings]=useState(false),[commands,setCommands]=useState(false),[query,setQuery]=useState(''),[settingsTab,setSettingsTab]=useState('connections');
  const [sheetSyncSetup,setSheetSyncSetup]=useState(false),[etaSetup,setEtaSetup]=useState(false);
  const [updateState,setUpdateState]=useState(null),[connectionRecovery,setConnectionRecovery]=useState(null);
  useEffect(()=>{
    let active=true;
    const receive=value=>{if(active)setUpdateState(value);};
    const unsubscribe=window.desktop?.onUpdateState?.(receive);
    window.desktop?.getUpdateState?.().then(receive).catch(()=>{});
    window.desktop?.getSettings?.().then(value=>{if(active)setConnectionRecovery(value.connectionRecovery||null);}).catch(()=>{});
    return()=>{active=false;unsubscribe?.();};
  },[]);
  useEffect(()=>{
    const open=event=>{setSheetSyncSetup(event?.detail?.sheetSyncSetup===true);setEtaSetup(event?.detail?.etaSetup===true);setSettingsTab('connections');setSettings(true);};
    const keyboard=e=>{if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='k'){e.preventDefault();setQuery('');setCommands(value=>!value);}if((e.ctrlKey||e.metaKey)&&e.key===','){e.preventDefault();setSettings(true);}};
    const unsubscribe=window.desktop?.onCommand(command=>{if(command==='settings')open();if(command==='updates'){setSettingsTab('updates');setSettings(true);}if(command==='commands'){setQuery('');setCommands(true);}});
    window.addEventListener('datatrace:settings',open);window.addEventListener('keydown',keyboard);
    return()=>{unsubscribe?.();window.removeEventListener('datatrace:settings',open);window.removeEventListener('keydown',keyboard);};
  },[]);
  const options=[...PAGES.filter(([id])=>reportMode==='excel'||!['daily','monthly'].includes(id)).map(([id,label])=>({label,action:()=>onNavigate(id)})),{label:'Import Excel or CSV',action:onImport},{label:'Connections & settings',action:()=>setSettings(true)}].filter(item=>item.label.toLowerCase().includes(query.toLowerCase()));
  return <>
    <ReleaseNotice update={updateState} onOpen={()=>{setSettingsTab('updates');setSettings(true);}}/>
    {connectionRecovery&&<button className="secondary" onClick={()=>{setSettingsTab('connections');setSettings(true);}}>Review connections</button>}
    <button className="quick-command" aria-label="Quick actions" onClick={()=>{setQuery('');setCommands(true);}}><Command size={15}/><span>Quick actions</span><kbd>Ctrl K</kbd></button>
    {settings&&<Connections onClose={()=>{setSettings(false);setSheetSyncSetup(false);setEtaSetup(false);}} running={running} initialTab={settingsTab} sheetSyncSetup={sheetSyncSetup} etaSetup={etaSetup}/>}
    {commands&&<Dialog title="Quick actions" onClose={()=>setCommands(false)} className="command-dialog" initialFocus=".command-search input"><div className="command-search"><Command size={19}/><input aria-label="Find an action" autoFocus placeholder="Where would you like to go?" value={query} onChange={e=>setQuery(e.target.value)} onKeyDown={e=>{if(e.key==='Enter'&&options[0]){e.preventDefault();setCommands(false);options[0].action();}}}/></div><div className="command-results">{options.map(item=><button key={item.label} onClick={()=>{setCommands(false);item.action();}}>{item.label}<ArrowRight size={15}/></button>)}{!options.length&&<p className="muted">No matching actions</p>}</div><div className="command-hint">Tab to move · Enter to open · Esc to close</div></Dialog>}
  </>;
}
