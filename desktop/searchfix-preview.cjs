// Run only on an explicit preview request after building frontend and engine.
// Keep the installed app's packaging and startup registration independent.
const path=require('node:path');
const {build,Platform,Arch}=require('electron-builder');
const {version,build:base}=require('./package.json');

const options={
  targets:Platform.WINDOWS.createTarget(['portable'],Arch.x64),
  publish:'never',
  config:{
    electronDist:path.join(__dirname,'node_modules/electron/dist'),
    directories:{output:'../release/searchfix-preview-'+version},
    files:[...base.files,'searchfix-preview-entry.cjs'],
    extraMetadata:{main:'searchfix-preview-entry.cjs'},
    win:{signAndEditExecutable:false},
    // In pinned app-builder-lib 26.15.3, true omits UNPACK_DIR_NAME.
    // NSIS then uses a private $PLUGINSDIR per launch. False reuses a
    // per-build directory that a second instance can delete on exit.
    portable:{unpackDirName:true,artifactName:'Tv-Tracker-'+version+'-SearchFix-Preview-x64.exe'}
  }
};
module.exports=options;
if(require.main===module) {
  process.chdir(__dirname);
  process.env.CSC_IDENTITY_AUTO_DISCOVERY='false';
  build(options).catch(error=>{console.error(error);process.exitCode=1;});
}
