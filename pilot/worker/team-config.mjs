import {readFileSync,writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {createInterface} from 'node:readline/promises';

export function provision(id){
  if(!/^[0-9a-f]{64}$/.test(id))throw Error('Expected the public team ID of the Super Admin.');
  const sql=readFileSync(new URL('team.sql',import.meta.url),'utf8');
  if(!/commit;\s*$/.test(sql))throw Error('Invalid schema file.');
  const merge=readFileSync(new URL('clarifications-2.1.4.sql',import.meta.url),'utf8');
  const shared=readFileSync(new URL('clarifications-2.1.5.sql',import.meta.url),'utf8');
  return sql.replace(/commit;\s*$/,()=>[
    "insert into tv_live.people(id,label,role,state) values ('"+id+"','Team owner','owner','approved');",
    "update tv_live.workspace set publisher='"+id+"';",
    'commit;',merge,shared
  ].join('\n'));
}
export function config(id){
  if(!/^[0-9a-f]{32}$/.test(id))throw Error('Enter the 32-character Hyperdrive configuration ID.');
  return {name:'tv-tracker-live',main:'team.mjs',compatibility_date:'2026-07-01',
    compatibility_flags:['nodejs_compat'],workers_dev:true,preview_urls:false,
    observability:{enabled:false},hyperdrive:[{binding:'HYPERDRIVE',id}]};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const cli=createInterface({input:process.stdin,output:process.stdout});
  try{
    const worker=process.argv[2]==='worker';
    const id=(await cli.question(worker?'Hyperdrive configuration ID: ':'Super Admin public team ID: ')).trim().toLowerCase();
    const name=worker?'wrangler.jsonc':'install-team.sql';
    writeFileSync(new URL(name,import.meta.url),worker?JSON.stringify(config(id),null,2)+'\n':provision(id),{flag:'wx'});
    console.log('Prepared '+name+' locally. No cloud changes made.');
  }catch(error){console.error(error.code==='EEXIST'?'Configuration already exists. Review it before continuing.':error.message);process.exitCode=1;}
  finally{cli.close();}
}
