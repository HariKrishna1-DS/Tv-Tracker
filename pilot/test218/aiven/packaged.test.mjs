// Run after packaging. Exercise the installed resources without touching real profiles or networks.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,basename} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';

const pkg=new URL('../../../release/2.1.8-aiven/win-unpacked/resources/sample/',import.meta.url);

test('packaged 2.1.8 uses Aiven and keeps distinct Windows identities across restarts',async t=>{
  const {createSample}=await import(new URL('session.mjs',pkg));
  const config=createRequire(import.meta.url)('../builder.cjs');
  assert.match(config.artifactName,/Aiven/);
  assert.equal(config.publish,null);
  const dir=mkdtempSync(join(tmpdir(),'tracker-identity-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const html=readFileSync(new URL('setup.html',pkg),'utf8');
  assert.match(html,/tv_live_worker/);
  assert.match(html,/type="password"/);
  assert.doesNotMatch(html,/workers\.dev|Hyperdrive/i);
  assert.doesNotMatch(readFileSync(new URL('session.mjs',pkg),'utf8'),/workers\.dev/);
  assert.deepEqual(readFileSync(new URL('ca.pem',pkg)),readFileSync(new URL('../../../desktop/aiven/ca.pem',import.meta.url)));
  const open=name=>{
    const handlers={};
    let current,copied;
    const api={
      app:{getPath:()=>join(dir,name),on(){}},
      ipcMain:{handle:(key,handler)=>handlers[key]=handler},
      session:{fromPartition:()=>({webRequest:{onBeforeRequest(){}},setPermissionRequestHandler(){}})},
      safeStorage:{isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s),decryptString:b=>b.toString()},
      clipboard:{writeText:s=>copied=s},
      BrowserWindow:class{
        constructor(opts){
          current=this;
          this.webContents={mainFrame:{},setWindowOpenHandler(){},on(){}};
          assert.equal(opts.webPreferences.nodeIntegration,false);
          assert.equal(opts.webPreferences.sandbox,true);
          assert.equal(basename(opts.webPreferences.preload),'setup-preload.cjs');
        }
        setMenu(){}
        isDestroyed(){return false;}
        loadFile(file){assert.equal(file,fileURLToPath(new URL('setup.html',pkg)));}
      }
    };
    createSample(api,undefined,{}).open();
    const sender=current.webContents;
    const call=(op,frame=sender.mainFrame)=>handlers['test218:setup']({sender,senderFrame:frame},op);
    return {call,clipboard:()=>copied};
  };
  const a=open('one'),id=await a.call('teamID');
  assert.match(id,/^[0-9a-f]{64}$/);
  await a.call('copyTeam');
  assert.equal(a.clipboard(),id);
  assert.equal(await a.call('saved'),false);
  await assert.rejects(a.call('team'),/database password/);
  await assert.rejects(a.call('teamID',{}),/Unknown window/);
  await a.call('forget');
  assert.equal(await open('one').call('teamID'),id);
  assert.notEqual(await open('two').call('teamID'),id);
});
