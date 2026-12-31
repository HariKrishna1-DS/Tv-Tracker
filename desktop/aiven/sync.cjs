const {spawn}=require('node:child_process');
const {createHash,randomUUID}=require('node:crypto');
const path=require('node:path');
const fs=require('node:fs');

function connect(packaged,password,queue,request){
  return new Promise((resolve,reject)=>{
    const args=packaged?[]:[path.resolve(__dirname,'..')];
    const child=spawn(process.execPath,[...args,'--aiven-queue'],{
      windowsHide:true,stdio:['ignore','ignore','ignore','ipc']
    });
    const fail=()=>reject(Error('Aiven connection interrupted. Please retry.'));
    const timeout=setTimeout(()=>{child.kill();fail();},90000);
    child.once('exit',()=>{clearTimeout(timeout);fail();});
    child.once('error',()=>{clearTimeout(timeout);fail();});
    child.once('message',reply=>reply.error?reject(Object.assign(Error(reply.error),{denied:reply.denied})):resolve(reply));
    child.send({password,queue,request},err=>{if(err)fail();});
  });
}

function createSync({directory,safeStorage,account,snapshot,send}){
  let owner,info={},busy=false,reading=false;
  function file(){
    const login=account().trim().toLowerCase();
    if(login!==owner){owner=login;info={};}
    return path.join(directory,login ? createHash('sha256').update(login).digest('hex')+'.vault' : 'viewer.vault');
  }
  function status(){
    const target=file();
    const enabled=!!target && fs.existsSync(target);
    if(!enabled && info.rows)info={};
    return {enabled,busy,...info};
  }
  let idle=Promise.resolve();
  async function run({action,password,last}){
    const target=file();
    if(action==='status')return status();
    const refresh=action==='refresh';
    if(refresh && (busy || !status().enabled))return status();
    // A manual check can finish during a shared refresh.
    while(busy && (action==='publish' || reading)){
      await idle;
      if(target!==file())return status();
    }
    if(busy)throw Error('Wait for the current Aiven sync to finish.');
    if(action==='disconnect'){
      fs.rmSync(target,{force:true});
      info={};
      return status();
    }
    const setup=action==='connect';
    if(!setup && !refresh && action!=='publish' && action!=='retry')throw Error('Unknown Aiven operation.');
    if(!setup && !status().enabled)return status();
    if(setup && (typeof password!=='string'||!password||password.length>1024))throw Error('Enter the tv_live_worker password.');
    if(action==='retry')last=info.pending;
    busy=true;
    reading=refresh;
    let finish;
    idle=new Promise(resolve=>{finish=resolve;});
    if(!refresh)info={...info,error:'',pending:setup?info.pending:last};
    try{
      if(!safeStorage.isEncryptionAvailable())throw Error('Windows credential storage is unavailable.');
      let queue;
      if(!setup){
        if(!refresh){
          const {manualQueue}=await import('./queue.mjs');
          queue=manualQueue(await snapshot(),last);
        }
        try{password=safeStorage.decryptString(fs.readFileSync(target));}
        catch{throw Error('Reconnect to Aiven on this PC.');}
      }
      if(file()!==target)throw Error('TitleVision account changed.');
      const request=refresh?{action,revision:info.revision}:undefined;
      const result=await send(password,queue,request);
      if(file()!==target)return status();
      if(setup){
        fs.mkdirSync(directory,{recursive:true});
        const temp=target+'.'+randomUUID();
        fs.writeFileSync(temp,safeStorage.encryptString(password),{flag:'wx'});
        fs.renameSync(temp,target);
      }
      if(refresh){
        // Refresh must never acknowledge or erase a failed manual upload.
        const {refreshError,...previous}=info;
        info={...previous,...result};
      }else info=result;
    }catch(error){
      const message=error.code?'Could not access the Aiven connection on this PC.':error.message;
      if(file()===target){
        if(error.denied)info={pending:info.pending};
        if(refresh)info={...info,refreshError:message};
        else info={...info,error:message};
      }
    }finally{busy=false;reading=false;finish();}
    return status();
  }
  return {status,run};
}
module.exports={createSync,connect};
