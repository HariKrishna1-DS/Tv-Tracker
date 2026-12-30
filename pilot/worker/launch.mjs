import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {startLocal} from './runtime.mjs';

const require=createRequire(import.meta.url);
const executablePath=require('../../desktop/node_modules/electron');
const args=[fileURLToPath(new URL('../main.mjs',import.meta.url)),'--two-users','--worker-sample'];
let child;
console.log('Starting the local Worker and temporary PostgreSQL database…');
const {options,stop}=await startLocal();
try {
  const env={...process.env,TV_LOCAL_SAMPLE:JSON.stringify(options)};
  delete env.ELECTRON_RUN_AS_NODE;
  if(process.argv.includes('--smoke')){
    const {testDesktop}=await import('./smoke.mjs');
    await testDesktop({executablePath,args,env});
  }else{
    child=spawn(executablePath,args,{env,stdio:'inherit'});
    process.once('SIGINT',()=>child.kill());
    process.once('SIGTERM',()=>child.kill());
    const [code]=await once(child,'exit');
    process.exitCode=code??1;
  }
}finally{
  await stop();
}
