import {join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {mkdirSync} from 'node:fs';
import {databaseProfile,destination} from './database.mjs';
import {teamSession} from '../team.mjs';
import {createLiveRoom} from '../live.mjs';
import {localAccess} from '../access.mjs';

const root=dirname(fileURLToPath(import.meta.url));
export function createSample({app,ipcMain,session,BrowserWindow,safeStorage,clipboard},icon,source){
  const dir=join(app.getPath('userData'),'sample');
  mkdirSync(dir,{recursive:true});
  const database=databaseProfile(dir,safeStorage);
  const clients=new Map();
  const partition='test218';
  const isolated=session.fromPartition(partition);
  isolated.webRequest.onBeforeRequest((req,done)=>done({cancel:!/^file:|^blob:|^data:/.test(req.url)}));
  isolated.setPermissionRequestHandler((_wc,_perm,cb)=>cb(false));
  let setup,live,directory,team,launching=false;
  const focus=win=>{if(win.isMinimized())win.restore();win.show();win.focus();};
  function make(preload,width,height){
    const win=new BrowserWindow({width,height,minWidth:680,minHeight:550,icon,autoHideMenuBar:true,
      webPreferences:{partition,preload:join(root,preload),contextIsolation:true,nodeIntegration:false,sandbox:true,backgroundThrottling:false}});
    win.setMenu(null);
    win.webContents.setWindowOpenHandler(()=>({action:'deny'}));
    win.webContents.on('will-navigate',event=>event.preventDefault());
    return win;
  }
  function open(){
    if(setup&&!setup.isDestroyed()){focus(setup);return;}
    setup=make('setup-preload.cjs',820,800);
    setup.loadFile(join(root,'setup.html'));
  }

  function stop(){
    live?.close();live=null;directory=null;team=null;
  }
  app.on('will-quit',stop);
  function show(id){
    const existing=[...clients.values()].find(c=>c.id===id);
    if(existing){focus(existing.win);return;}
    const win=make('preload.cjs',1510,935);
    const key=win.webContents.id;
    const entry={id,win};
    clients.set(key,entry);
    win.on('closed',()=>{
      entry.shared?.close();clients.delete(key);
      if(!clients.size)stop();
    });
    win.loadFile(join(root,'dist','index.html'),{query:live?{user:String(id),paired:'1'}:{}});
  }
  ipcMain.handle('test218:setup',async(event,action,options)=>{
    if(!setup||setup.isDestroyed()||event.sender!==setup.webContents||event.senderFrame!==event.sender.mainFrame)throw Error('Unknown window');

    if(action==='saved')return database.saved();
    if(action==='teamID'||action==='copyTeam'){
      const id=database.publicID();
      if(action==='copyTeam')clipboard.writeText(id);
      return id;
    }
    if(launching)throw Error('Wait for the connection to finish.');
    if(action==='forget'){
      if(clients.size)throw Error('Close the shared windows first.');
      database.forget();return;
    }
    if(action!=='team'&&action!=='live')throw Error('Unknown connection type.');
    if(clients.size){
      if(action!==(team?'team':'live'))throw Error('Close the shared windows before switching modes.');
      show(1);setup.hide();return;
    }
    launching=true;
    try{
      if(action==='team'){
        team=await database.connect(options);
      }else{
        directory=localAccess(dir,source.account(),safeStorage);
        live=createLiveRoom(source,directory);
        if(directory(1)('list').some(p=>p.id===2))show(2);
      }
      show(1);
      if(!setup.isDestroyed())setup.hide();
    }catch(e){if(!clients.size)stop();throw e;}
    finally{launching=false;}
  });
  ipcMain.handle('pilot:command',async(event,action,payload)=>{
    const entry=clients.get(event.sender.id);
    if(!entry||event.senderFrame!==event.sender.mainFrame)throw Error('Unknown sample window');
    if(action==='mode')return team?'Live team':'Live TitleVision';
    if(team){
      if(!entry.shared&&action==='register'){
        entry.shared=teamSession(source,team,value=>{
          if(!entry.win.isDestroyed())entry.win.webContents.send('pilot:state',value);
        },destination);
      }
      if(!entry.shared)throw Error('Connect to the team first.');
      return entry.shared.command(action,payload);
    }
    if(live){
      if(!entry.shared&&action==='register'){
        entry.shared=live.attach(entry.id,value=>{
          if(!entry.win.isDestroyed())entry.win.webContents.send('pilot:state',value);
        });
      }
      if(!entry.shared)throw Error('Open live sharing first.');
      if(action==='openUser'){
        const profiles=await entry.shared.command('list');
        const target=profiles.find(p=>p.id===payload?.id);
        if(!target||target.id===entry.id||target.role==='owner'||(target.role==='admin'&&entry.id!==1))throw Error('Select an employee.');
        show(target.id);
        return;
      }
      const room=live;
      const result=await entry.shared.command(action,payload);
      if(room===live){
        if(action==='remove')[...clients.values()].find(c=>c.id===payload.id)?.win.destroy();
        if(action==='add')show(result);
        if(action==='invite'||action==='approve')show(payload.id);
        if(action==='confirm'&&directory(entry.id)('identity').requested){
          const admin=[...clients.values()].find(c=>c.id===1);
          if(admin)admin.win.flashFrame(true);
        }
      }
      return result;
    }

    throw Error('Open shared orders first.');
  });
  return {open,closeLive(){
    for(const entry of [...clients.values()])entry.win.destroy();
  }};
}
