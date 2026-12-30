const el=id=>document.getElementById(id);
const run=window.sampleSetup.run;
const statusBox=el('status');
let busy=false;
async function refresh(){
  const saved=await run('saved');
  el('credentials').hidden=saved;
  el('forget').hidden=el('saved').hidden=!saved;
  el('password').required=!saved;
}
async function perform(action){
  if(busy)return;
  busy=true;
  const options=action==='team'?{password:el('password').value,remember:el('remember').checked}:undefined;
  if(action==='team')el('password').value='';
  statusBox.className='';
  statusBox.textContent=action==='team'?'Connecting to Aiven…':'';
  document.querySelectorAll('button,input').forEach(b=>b.disabled=true);
  try{
    const result=await run(action,options);
    if(action==='teamID'||action==='copyTeam'){
      el('teamProfile').textContent=result;
      el('copyTeam').hidden=false;
    }
    if(action==='forget'||action==='team')await refresh();
    statusBox.textContent=action==='copyTeam'?'Public ID copied.':action==='forget'?'Saved database login removed. Your team ID is unchanged.':'';
  }catch(e){
    statusBox.className='error';
    statusBox.textContent=e.message.split('Error: ').at(-1);
    statusBox.scrollIntoView({block:'nearest'});
  }finally{
    busy=false;
    document.querySelectorAll('button,input').forEach(b=>b.disabled=false);
  }
}
el('connection').onsubmit=e=>{e.preventDefault();perform('team');};
for(const action of ['teamID','copyTeam','forget','live'])el(action).onclick=()=>perform(action);
refresh();
