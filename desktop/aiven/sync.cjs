const {spawn}=require('node:child_process');
const {createHash,randomUUID}=require('node:crypto');
const path=require('node:path');
const fs=require('node:fs');

function connect(packaged,password,queue){
  return new Promise((resolve,reject)=>{
    const args=packaged?[]:[path.resolve(__dirname,'..')];
    const child=spawn(process.execPath,[...args,'--aiven-queue'],{
      windowsHide:true,stdio:['ignore','ignore','ignore','ipc']
    });
    const fail=()=>reject(Error('Aiven connection interrupted. Please retry.'));
    const timeout=setTimeout(()=>{child.kill();fail();},90000);
    child.once('exit',()=>{clearTimeout(timeout);fail();});
    child.once('error',()=>{clearTimeout(timeout);fail();});
    child.once('message',reply=>reply.error?reject(Error(reply.error)):resolve(reply));
    child.send({password,queue},err=>{if(err)fail();});
  });
}

function createSync({directory,safeStorage,account,snapshot,send}){
  let owner,info={},busy=false;
  function file(){
    const login=account().trim().toLowerCase();
    if(login!==owner){owner=login;info={};}
    return login && path.join(directory,createHash('sha256').update(login).digest('hex')+'.vault');
  }
  function status(){
    const target=file();
    return {enabled:!!target && fs.existsSync(target),busy,...info};
  }
  async function run({action,password,last}){
    const target=file();
    if(action==='status')return status();
    if(!target)throw Error('Save the TitleVision login first.');
    if(busy)throw Error('Wait for the current Aiven sync to finish.');
    if(action==='disconnect'){
      fs.rmSync(target,{force:true});
      info={};
      return status();
    }
    const setup=action==='connect';
    if(!setup && action!=='publish' && action!=='retry')throw Error('Unknown Aiven operation.');
    if(!setup && !status().enabled)return status();
    if(setup && (typeof password!=='string'||!password||password.length>1024))throw Error('Enter the tv_live_worker password.');
    if(action==='retry')last=info.pending;
    busy=true;
    info={...info,error:'',pending:setup?info.pending:last};
    try{
      if(!safeStorage.isEncryptionAvailable())throw Error('Windows credential storage is unavailable.');
      let queue;
      if(!setup){
        const {manualQueue}=await import('./queue.mjs');
        queue=manualQueue(await snapshot(),last);
        try{password=safeStorage.decryptString(fs.readFileSync(target));}
        catch{throw Error('Reconnect to Aiven on this PC.');}
      }
      if(file()!==target)throw Error('TitleVision account changed.');
      const result=await send(password,queue);
      if(file()!==target)return;
      if(setup){
        fs.mkdirSync(directory,{recursive:true});
        const temp=target+'.'+randomUUID();
        fs.writeFileSync(temp,safeStorage.encryptString(password),{flag:'wx'});
        fs.renameSync(temp,target);
      }
      info=result;
    }catch(error){
      if(file()===target)info={...info,error:error.code?'Could not access the Aiven connection on this PC.':error.message};
    }finally{busy=false;}
    return status();
  }
  return {status,run};
}
module.exports={createSync,connect};
