export function withNotifications(rpc,listen,notify) {
  const call=async(action,payload)=>{
    const data=await rpc(action,payload);
    if(data && ['manual','automatic','publish','fail','approve','revoke','reject','promote','demote','configure','review','activate'].includes(action))notify();
    return data;
  };
  call.listen=listen;
  return call;
}
