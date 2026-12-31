const {test} = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const semver = require('semver');
const {AppUpdater} = require('electron-updater/out/AppUpdater');
const {GitHubProvider} = require('electron-updater/out/providers/GitHubProvider');
const {createUpdater, PRODUCTION_UPDATE_FEED} = require('../updater.cjs');

const releasePaths = [
  ['1.0.1','1.0.2'],['1.0.2','1.0.3'],['1.0.6','1.0.8'],['1.0.8','1.0.9'],
  ['1.0.9','1.0.10'],['1.0.10','1.0.11'],['1.0.23','2.0.1'],['2.0.3','2.0.4'],
  ...['1.0.1','1.0.23','2.0.1','2.0.6'].map(installed => [installed, '2.0.7']),
  ['2.0.6','2.0.7',125],
  ['2.0.7','2.0.7',125,124],
  ['2.0.7','2.0.7',125,125],
  ['2.0.6','2.0.8'],
  ['2.0.7','2.0.8'],
  ['2.0.8','2.0.9'],
  ['2.0.9','2.0.9'],
  ['2.0.9','2.1.0'],
  ['2.1.0','2.1.0'],
  ['2.1.0','2.1.1'],
  ['2.1.1','2.1.1'],
  ['2.1.1','2.1.2'],
  ['2.1.2','2.1.2'],
  ['2.1.2','2.1.3'],
  ['2.1.3','2.1.3'],
  ['2.1.3','2.1.4'],
  ['2.1.4','2.1.4'],
  ['2.1.4','2.1.5'],
  ['2.1.5','2.1.5'],
];
for (const [installed, latest, publishedBuild = 0, installedBuild = 0] of releasePaths) {
  const reupdate = installed === latest && publishedBuild > installedBuild;
  const shouldOffer = reupdate || semver.gt(latest, installed);
  const installer = `Tv-Tracker-${latest}${publishedBuild ? `-build-${publishedBuild}` : ''}-x64.exe`;
  test(`${installed} build ${installedBuild} checks production ${latest} build ${publishedBuild} through Latest`,async()=>{
    const paths=[];
    const updater=new EventEmitter();let provider,info,downloads=0,installs=0,prepared=0;
    const executor={request:async options=>{
      paths.push(options.path);
      if(options.path.endsWith('.atom'))return `<feed><entry><title>Testing 2.8.1</title><link href="https://github.com/HariKrishna1-DS/Tv-Tracker/releases/tag/v2.8.1"/><content>Testing</content></entry><entry><title>Tv Tracker ${latest}</title><link href="https://github.com/HariKrishna1-DS/Tv-Tracker/releases/tag/v${latest}"/><content>Production</content></entry></feed>`;
      if(options.path.endsWith('/latest'))return JSON.stringify({tag_name:`v${latest}`});
      if(options.path.endsWith(`/v${latest}/latest.yml`))return `version: ${latest}
path: ${installer}
sha512: fixture-checksum
releaseBuild: ${publishedBuild}
files:
  - url: ${installer}
    sha512: fixture-checksum
    size: 123
`;
      throw Error('Unexpected update request: '+options.path);
    }};
    updater.setFeedURL=options=>{assert.deepEqual(options,PRODUCTION_UPDATE_FEED);provider=new GitHubProvider(options,{allowPrerelease:false,currentVersion:semver.parse(installed),fullChangelog:false},{executor,platform:'win32',isUseMultipleRangeRequest:false});};
    updater.currentVersion = installed;
    updater.isUpdateAvailable = AppUpdater.prototype.isUpdateAvailable;
    updater.isUpdateSupported = () => true;
    updater.isUserWithinRollout = () => true;
    updater.checkForUpdates = async () => {
      info = await provider.getLatestVersion();
      const available = await updater.isUpdateAvailable(info);
      updater.emit(available ? 'update-available' : 'update-not-available', info);
    };
    updater.downloadUpdate = async () => {
      downloads++;
      const files = provider.resolveFiles(info);
      assert.equal(files[0].url.href, `https://github.com/HariKrishna1-DS/Tv-Tracker/releases/download/v${latest}/${installer}`);
      assert.equal(updater.disableDifferentialDownload, reupdate);
      updater.emit('update-downloaded', info);
    };
    updater.quitAndInstall=(silent,restart)=>{assert.equal(silent,true);assert.equal(restart,true);installs++;};
    const controller=createUpdater({updater,enabled:true,version:installed,releaseBuild:installedBuild,prepareInstall:async()=>{prepared++;}});
    const state = await controller.check();
    assert.equal(state.status, shouldOffer ? 'available' : 'current');
    assert.equal(state.currentVersion, installed);
    assert.equal(state.reupdate, reupdate);
    assert.equal(downloads,0);assert.equal(installs,0);assert.ok(paths.includes('/HariKrishna1-DS/Tv-Tracker/releases/latest'));assert.ok(!paths.some(p=>p.includes('/download/v2.8.1/')));
    assert.equal(updater.allowPrerelease,false);assert.equal(updater.allowDowngrade,false);
    if (!shouldOffer) return;
    assert.equal(state.version, latest);
    assert.equal((await controller.download()).status, 'downloaded');
    assert.equal(installs, 0);
    await controller.install();
    assert.equal(installs, 1);
    assert.equal(prepared, 1);
  });
}
