const {app}=require('electron');
const path=require('node:path');
app.setPath('userData',path.join(process.env.DATATRACE_TEST_USER_DATA || app.getPath('appData'),'TV Tracker Aiven'));
app.disableHardwareAcceleration();
process.on('disconnect',()=>app.exit());
process.once('message',async ({password,queue,request})=>{
  let reply;
  try{
    await app.whenReady();
    const {sharedOrders}=await import('./database.mjs');
    const {sharedResult}=await import('./queue.mjs');
    reply=sharedResult(await sharedOrders(password,queue,request?.revision),queue);
  }catch(error){
    const known=error.status || /^Aiven did not confirm/.test(error.message);
    reply={error:known?error.message:'Could not start the Aiven connection.',denied:[401,403].includes(error.status)};
  }
  if(process.connected)process.send(reply,()=>app.exit());
});
