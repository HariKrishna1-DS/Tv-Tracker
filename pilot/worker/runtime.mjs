// Windows local test host. Start one disposable, password-protected PostgreSQL
// cluster and one workerd instance. Only the latter is visible to the desktop.
import {initdb,pg_ctl} from '@embedded-postgres/windows-x64';
import {build} from 'esbuild';
import {Miniflare} from 'miniflare';
import pg from 'pg';
import {execFile,execFileSync} from 'node:child_process';
import {promisify} from 'node:util';
import {randomBytes} from 'node:crypto';
import {createServer} from 'node:net';
import {mkdtemp,readFile,writeFile,unlink,rm,mkdir} from 'node:fs/promises';
import {join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {once} from 'node:events';

const root=dirname(fileURLToPath(import.meta.url));
const exec=promisify(execFile);
const token=()=>randomBytes(32).toString('hex');
async function portNumber(){
  const server=createServer().listen(0,'127.0.0.1');
  await once(server,'listening');
  const {port}=server.address();
  await new Promise(resolve=>server.close(resolve));
  return port;
}
export async function startLocal(scratch=join(root,'.local-runs'),teamOwner,{direct=false}={}){
  await mkdir(scratch,{recursive:true});
  const dir=await mkdtemp(join(scratch,'sample-'));
  const cluster=join(dir,'pg');
  const opts={cwd:dir,windowsHide:true,timeout:30000};
  const password=token(),servicePassword=token();
  let running=false,db,worker,closing;
  const stop=()=>closing??=(async()=>{
    if(worker)await worker.dispose().catch(()=>{});
    if(db)await db.end();
    if(running)await exec(pg_ctl,['-D',cluster,'-m','fast','-w','stop'],opts);
    // Only the session directory just created by this process, never a caller-supplied path.
    if(dirname(dir)===scratch)await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:250});
  })();
  try{
    const port=await portNumber();
    const passwordFile=join(dir,'init.pw');
    await writeFile(passwordFile,password+'\n',{flag:'wx',mode:0o600});
    await exec(initdb,['-D',cluster,'-U','postgres','--auth=scram-sha-256',
      '--encoding=UTF8','--locale=C','--no-sync','--pwfile='+passwordFile],opts);
    await unlink(passwordFile);
    execFileSync(pg_ctl,['-D',cluster,'-l',join(dir,'server.log'),'-o',
      '-h 127.0.0.1 -p '+port+' -c max_connections=20 -c log_min_error_statement=panic','-w','start'],{...opts,stdio:'ignore'});
    running=true;
    db=new pg.Client({user:'postgres',database:'postgres',host:'127.0.0.1',port,password});
    await db.connect();
    // Password is fresh, locally generated hex. Never use external input for role DDL.
    const role=teamOwner?'tv_live_worker':'tv_worker';
    await db.query("create role "+role+" login password '"+servicePassword+"' connection limit 10");
    if(teamOwner){
      const {provision}=await import('./team-config.mjs');
      await db.query(provision(teamOwner));
      if(direct)return {stop,db,options:{user:role,password:servicePassword,host:'127.0.0.1',port,database:'postgres',ssl:false}};
    }else{
      await db.query(await readFile(join(root,'../schema.sql'),'utf8'));
      await db.query(await readFile(join(root,'verify-aiven.sql'),'utf8'));
    }
    const key=token();
    const bundle=await build({entryPoints:[join(root,teamOwner?'team.mjs':'index.mjs')],platform:'node',conditions:['workerd'],format:'esm',
      external:['pg-native','cloudflare:*'],bundle:true,write:false,
      banner:{js:"import {createRequire} from 'node:module';const require=createRequire('file:///worker.mjs');"}});
    worker=new Miniflare({cf:false,host:'127.0.0.1',port:0,modules:true,script:bundle.outputFiles[0].text,
      compatibilityDate:'2026-07-01',compatibilityFlags:['nodejs_compat'],bindings:{PILOT_KEY:key},
      hyperdrives:{HYPERDRIVE:'postgresql://'+role+':'+servicePassword+'@127.0.0.1:'+port+'/postgres'}});
    const origin=(await worker.ready).origin;
    if(teamOwner)return {origin,stop,db};
    const options={origin,key,profiles:[token(),token()]};
    // Only the test host provisions synthetic identities. There is no API for owner creation.
    for(const [i,secret] of options.profiles.entries()){
      await db.query("insert into tv_pilot.registrations(digest,profile_id) values(sha256(convert_to($1,'UTF8')),$2)",
        [secret,'00000000-0000-4000-8000-00000000000'+(i+1)]);
      await db.query("select public.tv_sample($1,'register')",[secret]);
    }
    await db.query("update tv_pilot.devices set state='approved',role='owner',label='Sample owner' where id='00000000-0000-4000-8000-000000000001'");
    await db.query("update tv_pilot.devices set label='User 2' where id='00000000-0000-4000-8000-000000000002'");
    return {options,stop,db};
  }catch(e){await stop();throw e;}
}
