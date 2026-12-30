const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('sampleSetup',{run:(action,url)=>ipcRenderer.invoke('test218:setup',action,url)});
