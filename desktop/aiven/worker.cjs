// Electron safeStorage uses the Windows key of the profile that created the
// approved team identity. Run in that profile without moving or exporting it.
const {app,safeStorage}=require('electron');
const path=require('node:path');
const fs=require('node:fs');
const profile=process.env.DATATRACE_TEST_USER_DATA || path.join(app.getPath('appData'),'TV Tracker Test 2.1.8');
app.setPath('userData',profile);
app.disableHardwareAcceleration();
process.on('disconnect',()=>app.exit());
process.once('message',async ({password,queue,request})=>{
  let reply;
  try{
    await app.whenReady();
    const {databaseProfile}=await import('./database.mjs');
    const {publishQueue,manageTeam}=await import('./queue.mjs');
    const dir=path.join(profile,'sample');
    fs.mkdirSync(dir,{recursive:true});
    const database=databaseProfile(dir,safeStorage);
    if(request?.action==='teamID'){
      reply={teamID:database.publicID()};
    }else{
      let state;
      const call=await database.connect({password,onSync:value=>{state=value;}});
      if(state.profile.state!=='approved'){
        reply={teamID:state.profile.id,error:'Ask an administrator to approve this public team ID, then enable sync again.'};
      }else if(request){
        reply=await manageTeam(call,state,request.action,request.member);
      }else{
        reply=await publishQueue(call,state,queue);
      }
    }
  }catch(error){
    const known=error.status || /^(Approval required|Administrator required|Invalid team ID|Role change denied|Aiven did not confirm)/.test(error.message);
    reply={error:known?error.message:'Could not start the Aiven connection.'};
  }
  if(process.connected)process.send(reply,()=>app.exit());
});
