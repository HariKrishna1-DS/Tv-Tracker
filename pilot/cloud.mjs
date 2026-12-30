import {createClient} from '@supabase/supabase-js';
import {readFileSync,writeFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {withNotifications} from './notifications.mjs';

export async function cloudClient(ref,key,dir,safeStorage) {
  if(!/^[a-z0-9]{20}$/.test(ref)||!/^sb_publishable_[\w-]+$/.test(key)) throw Error('Use a pilot project ref and publishable key');
  if(process.platform!=='win32'||!safeStorage.isEncryptionAvailable()) throw Error('Windows credential storage required');
  const path=join(dir,'profile.vault');
  if(!existsSync(path))writeFileSync(path,safeStorage.encryptString(randomBytes(32).toString('hex')),{flag:'wx'});
  const credential=safeStorage.decryptString(readFileSync(path));
  return sampleApi(ref,key,credential);
}

export function sampleApi(ref,key,credential,request=fetch) {
  const client=createClient('https://'+ref+'.supabase.co',key,{
    auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false},
    global:{fetch:(url,args)=>request(url,{...args,redirect:'error',signal:AbortSignal.timeout(15000)})}
  });
  const rpc=async(action,payload={})=>{
    const {data,error}=await client.rpc('tv_sample',{credential,action,payload});
    if(error) throw Error(error.message);
    return data;
  };
  // No data on the public channel. Always recheck permissions and state via RPC.
  let channel;
  return withNotifications(rpc,handler=>{
    channel=client.channel('pilot-refresh').on('broadcast',{event:'refresh'},handler).subscribe();
    return ()=>client.removeChannel(channel);
  },()=>channel?.send({type:'broadcast',event:'refresh',payload:{}}).catch(()=>{}));
}
