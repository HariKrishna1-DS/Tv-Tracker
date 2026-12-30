// Never accept a remote database or API URL in the local demonstration.
export function apiClient({origin,key},credential,module){
  if(!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin))throw Error('Loopback required');
  if(!['clarifications','searchfix'].includes(module))throw Error('Unknown module');
  return async(action,payload={})=>{
    if(!/^[a-z]+$/.test(action))throw Error('Invalid action');
    const response=await fetch(origin+'/v1/'+module+'/'+action,{
      method:'POST',headers:{'Authorization':'Bearer '+credential,'Content-Type':'application/json','X-Pilot-Key':key},
      redirect:'error',signal:AbortSignal.timeout(12000),body:JSON.stringify(payload)
    });
    const value=await response.json();
    if(!response.ok)throw Error(value.error||'Sample API unavailable');
    return value;
  };
}
