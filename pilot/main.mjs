import {app,BrowserWindow,ipcMain,session,safeStorage} from 'electron';
import {readFileSync,mkdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {withNotifications} from './notifications.mjs';
import {apiClient} from './worker/transport.mjs';
import {controller} from './client.mjs';

const root=fileURLToPath(new URL('.',import.meta.url));
const hosted=process.argv.includes('--cloud-pilot');
const paired=!hosted && process.argv.includes('--two-users');
const worker=paired && process.argv.includes('--worker-sample')?JSON.parse(process.env.TV_LOCAL_SAMPLE):null;
delete process.env.TV_LOCAL_SAMPLE;
const settings=hosted?JSON.parse(readFileSync(join(root,'project.local.json'),'utf8')):{};
const ref=hosted ? settings.ref : worker?'worker-local':'offline';
if(hosted && !/^[a-z0-9]{20}$/.test(ref||'')) throw Error('Missing sample project ref');
const dir=join(process.env.LOCALAPPDATA||app.getPath('appData'),'TvTrackerSample',ref);
mkdirSync(dir,{recursive:true});
app.setPath('userData',dir);
app.setName('TV Tracker Sample');
app.setAppUserModelId('com.datatrace.studio.clarification-sample');
if(!app.requestSingleInstanceLock()){app.quit();}else{
  app.whenReady().then(start).catch(error=>{console.error(error.message);app.exit(1);});
}

async function start(){
  const cloud=hosted?await (await import('./cloud.mjs')).cloudClient(ref,settings.key,dir,safeStorage):null;
  if(hosted && process.argv.includes('--enroll')){
    const {id,state,role}=await cloud('register');
    console.log(JSON.stringify({id,state,role}));
    app.quit();
    return;
  }
  const listeners=new Set();
  function testClient(id,module='clarifications'){
    return withNotifications(local.client(id,module),handler=>{
      listeners.add(handler);
      return ()=>listeners.delete(handler);
    },()=>{for(const wake of listeners)wake();});
  }
  session.defaultSession.webRequest.onBeforeRequest((req,done)=>done({cancel:!/^file:|^blob:|^data:/.test(req.url)}));
  session.defaultSession.setPermissionRequestHandler((_wc,_perm,cb)=>cb(false));
  const local=hosted?null:worker?{
    client:(id,module='clarifications')=>apiClient(worker,worker.profiles[id-1],module)
  }:await (await import('./local.mjs')).localDatabase();
  const clients=new Map();
  function focus(win){
    if(win.isMinimized())win.restore();
    win.show();
    win.focus();
  }
  app.on('second-instance',()=>{
    const first=clients.values().next().value;
    if(first)focus(first.win);
  });
  let next=1;
  function open(id=next++){
    const win=new BrowserWindow({width:1530,height:940,minWidth:850,minHeight:620,
      icon:join(root,'..','desktop','assets','icon.png'),
      autoHideMenuBar:true,title:'TV Tracker • Sample only',webPreferences:{
        preload:join(root,'preload.cjs'),contextIsolation:true,sandbox:true,nodeIntegration:false,
        backgroundThrottling:false
      }});
    const wc=win.webContents;
    wc.setWindowOpenHandler(()=>({action:'deny'}));
    wc.on('will-navigate',event=>event.preventDefault());
    const entry={id,win};
    clients.set(wc.id,entry);
    const key=wc.id;
    win.on('closed',()=>{entry.service?.close();entry.search?.close();clients.delete(key);});
    win.loadFile(join(root,'dist','index.html'),{query:local?{user:String(id),paired:paired?'1':'0'}:{}});
    return win;
  }
  ipcMain.handle('pilot:command',async(event,action,data)=>{
    const entry=clients.get(event.sender.id);
    if(!entry || event.senderFrame!==event.sender.mainFrame) throw Error('Unknown window');
    if(action==='mode')return hosted?'Supabase':worker?'Local Worker · PostgreSQL':'Local PostgreSQL';
    if(action==='simulate' && local && !paired){open();return;}
    if(action==='switch' && paired){
      const id=entry.id===1?2:1;
      const other=[...clients.values()].find(client=>client.id===id);
      focus(other?.win||open(id));
      return;
    }
    if(action==='register' && !entry.service){
      const call=cloud||testClient(entry.id);
      await call('register');
      const send=value=>{if(!entry.win.isDestroyed()) entry.win.webContents.send('pilot:state',value);};
      entry.service=controller(call,send);
      if(worker)entry.search=controller(testClient(entry.id,'searchfix'),value=>send({searchfix:value}),true);
    }
    if(!entry.service)throw Error('Request access first');
    if(entry.search && action==='register'){
      await Promise.all([entry.service.command('refresh'),entry.search.command('refresh')]);
      return;
    }
    if(entry.search && ['sf:review','sf:configure','sf:check'].includes(action))
      return entry.search.command(action.slice(3),data);
    return entry.service.command(action==='register'?'refresh':action,data);
  });
  if(paired){
    // Both profiles are ready for the first admin list, even on a slow startup.
    await local.client(2)('register');
    open(2);
    focus(open(1));
  } else open();
  app.on('window-all-closed',()=>app.quit());
}
