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
    child.once('message',reply=>reply.error?reject(Object.assign(Error(reply.error),{teamID:reply.teamID})):resolve(reply));
    child.send({password,queue,request},err=>{if(err)fail();});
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
  let idle=Promise.resolve();
  async function run({action,password,last,member}){
    const target=file();
    if(action==='status')return status();
    if(!target)throw Error('Save the TitleVision login first.');
    // A manual check may finish while the administrator is managing profiles.
    while(busy && action==='publish'){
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
    const admin=['members','approve','revoke'].includes(action);
    const identify=action==='teamID';
    if(!setup && !admin && !identify && action!=='publish' && action!=='retry')throw Error('Unknown Aiven operation.');
    if(!setup && !identify && !status().enabled)return status();
    if(setup && (typeof password!=='string'||!password||password.length>1024))throw Error('Enter the tv_live_worker password.');
    if(action==='retry')last=info.pending;
    busy=true;
    let finish;
    idle=new Promise(resolve=>{finish=resolve;});
    if(!admin && !identify)info={...info,error:'',pending:setup?info.pending:last};
    try{
      if(!safeStorage.isEncryptionAvailable())throw Error('Windows credential storage is unavailable.');
      let queue;
      if(!setup && !identify){
        if(!admin){
          const {manualQueue}=await import('./queue.mjs');
          queue=manualQueue(await snapshot(),last);
        }
        try{password=safeStorage.decryptString(fs.readFileSync(target));}
        catch{throw Error('Reconnect to Aiven on this PC.');}
      }
      if(file()!==target)throw Error('TitleVision account changed.');
      const result=await send(password,queue,admin||identify?{action,member}:undefined);
      if(file()!==target)return;
      if(admin || identify)return result;
      if(setup){
        fs.mkdirSync(directory,{recursive:true});
        const temp=target+'.'+randomUUID();
        fs.writeFileSync(temp,safeStorage.encryptString(password),{flag:'wx'});
        fs.renameSync(temp,target);
      }
      info=result;
    }catch(error){
      const message=error.code?'Could not access the Aiven connection on this PC.':error.message;
      if(admin || identify)return {error:message};
      if(file()===target)info={...info,error:message,teamID:error.teamID};
    }finally{busy=false;finish();}
    return status();
  }
  return {status,run};
}
module.exports={createSync,connect};
