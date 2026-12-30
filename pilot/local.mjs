// Test-only identity shim. No network or Supabase credentials. Never deploy to a server.
import {PGlite} from '@electric-sql/pglite';
import {readFile} from 'node:fs/promises';

export const localID = n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
export async function localDatabase() {
  const db=new PGlite();
  await db.exec('create role anon; create role authenticated;');
  await db.exec(await readFile(new URL('./schema.sql', import.meta.url),'utf8'));
  const client=n=>(action,payload={})=>db.transaction(async tx=>{
    const credential=String(n).padStart(64,'0');
    if(action==='register') await tx.query("insert into tv_pilot.registrations values(sha256(convert_to($1,'UTF8')),$2) on conflict do nothing",[credential,localID(n)]);
    await tx.exec('set local role anon');
    const result=await tx.query('select public.tv_sample($1,$2,$3::jsonb) as response',[credential,action,JSON.stringify(payload)]);
    return result.rows[0].response;
  });
  await client(1)('register');
  await db.exec("update tv_pilot.devices set state='approved',role='owner',label='Sample owner' where id='"+localID(1)+"'");
  return {db,client};
}
