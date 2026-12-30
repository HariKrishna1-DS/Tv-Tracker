const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('pilot',{
  command:(action,data)=>ipcRenderer.invoke('pilot:command',action,data),
  subscribe(fn){const receive=(_,value)=>fn(value);ipcRenderer.on('pilot:state',receive);return()=>ipcRenderer.off('pilot:state',receive);}
});
