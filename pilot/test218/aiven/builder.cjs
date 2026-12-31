// Isolated local NSIS target. Use the prebuilt desktop engine and current Vite bundles.
const path=require('node:path');
const fs=require('node:fs');
const {buildSync}=require('../../worker/node_modules/esbuild');
const pilot=path.resolve(__dirname,'../..'),repo=path.resolve(pilot,'..');
const desktop=path.join(repo,'desktop');
const base=require('../../../desktop/package.json').build;
module.exports={
  appId:'com.datatrace.tracker.sample218',productName:'TV Tracker Test',
  extraMetadata:{version:'2.1.8',name:'tv-tracker-test-218',productName:'TV Tracker Test',sharedTest:true},
  directories:{output:'../release/2.1.8-aiven',buildResources:'assets'},
  asar:true,files:base.files,
  extraResources:base.extraResources.map(item=>item.to==='backend'?{...item,filter:['**/*','!_internal/frontend/dist/**/*']}:item),
  electronDist:path.join(desktop,'node_modules/electron/dist'),
  win:{target:['nsis'],icon:'assets/icon.ico',executableName:'TV Tracker Test',signAndEditExecutable:true},
  nsis:{oneClick:false,perMachine:false,allowElevation:false,allowToChangeInstallationDirectory:false,
    shortcutName:'TV Tracker Test 2.1.8',createDesktopShortcut:true,createStartMenuShortcut:true,
    deleteAppDataOnUninstall:false,runAfterFinish:true},
  artifactName:'TV-Tracker-Test-Aiven-Setup-2.1.8-x64.exe',
  publish:null,compression:'normal',
  afterPack:async({appOutDir})=>{
    const resources=path.join(appOutDir,'resources'),out=path.join(resources,'sample');
    const copy=(from,to,options={})=>fs.cpSync(from,to,{recursive:true,...options});
    const fromPilot=(a,b=a)=>copy(path.join(pilot,a),path.join(out,b));
    copy(path.join(repo,'gsheet_dashboard/frontend/dist'),path.join(resources,'backend/_internal/frontend/dist'));

    fromPilot('dist','dist');
    fromPilot('preload.cjs','preload.cjs');
    fromPilot('test218/setup-preload.cjs','setup-preload.cjs');
    for(const file of ['setup.html','setup.js'])fromPilot('test218/aiven/'+file,file);
    copy(path.join(desktop,'aiven','ca.pem'),path.join(out,'ca.pem'));
    buildSync({entryPoints:[path.join(__dirname,'session.mjs')],platform:'node',format:'esm',bundle:true,
      external:['pg-native'],banner:{js:"import {createRequire} from 'node:module';const require=createRequire(import.meta.url);"},
      outfile:path.join(out,'session.mjs')});
  }
};
