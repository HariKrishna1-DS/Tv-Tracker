// Run against two local unpacked Windows builds with DATATRACE_TEST_USER_DATA
// support. Never install over the operator's app or open an existing profile.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const asar = require('@electron/asar');
const {_electron:electron} = require('../gsheet_dashboard/frontend/node_modules/playwright');

async function check() {
  const previous = process.env.PREVIOUS_DESKTOP_EXE;
  const candidate = process.env.DESKTOP_EXE;
  assert.ok(previous && candidate && previous !== candidate);
  for (const exe of [previous, candidate]) {
    const source = asar.extractFile(path.join(path.dirname(exe),'resources','app.asar'),'main.cjs').toString();
    assert.match(source,/app\.setPath\('userData', process\.env\.DATATRACE_TEST_USER_DATA \|\|/);
    assert.match(source,/app\.isPackaged && !process\.env\.DATATRACE_TEST_USER_DATA/);
  }
  const {Journal, blocked} = await import('../gsheet_dashboard/eta/lib/journal.js');
  const {demoState} = await import('../gsheet_dashboard/eta/lib/demo.js');
  const {plan} = (await demoState('ground')).rows.find(row => row.plan);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(),'tv-upgrade-'));
  const env = {...process.env, DATATRACE_TEST_USER_DATA:profile, DATATRACE_ETA_WRITES:'0'};
  delete env.ELECTRON_RUN_AS_NODE;
  const file = path.join(profile,'workspace','eta.sqlite');
  for (const [index, executablePath] of [previous,candidate,previous,candidate].entries()) {
    const app = await electron.launch({executablePath,env,timeout:60000});
    try {
      const page = await app.firstWindow();
      await page.getByRole('button',{name:'SLA Status',exact:true}).first().waitFor();
      const settings = await page.evaluate(()=>window.desktop.getSettings());
      assert.equal(settings.dataPath,path.dirname(file));
      if (executablePath===candidate) assert.equal(settings.etaWrites,false);
      if (!index) {
        const origin = new URL(page.url()).origin;
        await page.evaluate(()=>window.desktop.saveSettings({username:'upgrade-fixture',headless:false}));
        await page.waitForURL(url=>url.origin!==origin);
        const code = await page.evaluate(async()=>{
          const form = new FormData();
          form.append('file',new Blob(['Order Number,Task Status,Product,SLA Expiration*,ETA Comments,Arrival Time\nQA-001,Available,Full Title,1d,Test,2026-12-01 10:00\n'],{type:'text/csv'}),'capture.csv');
          return (await fetch('/api/import',{method:'POST',body:form})).status;
        });
        assert.equal(code,201);
      } else assert.equal(settings.username,'upgrade-fixture');
      assert.equal(await page.evaluate(async()=>(await (await fetch('/api/state')).json()).previews.length),1);
    } finally {
      const closed = app.waitForEvent('close',{timeout:30000});
      await app.evaluate(({Menu})=>Menu.getApplicationMenu().items[0].submenu.items.find(item=>item.label==='Quit Tv Tracker').click());
      await closed;
    }
    const ledger = new Journal(file);
    try {
      if (!index) {
        assert.ok(await ledger.reserve(plan));
        await ledger.record(plan.operation_key,'uncertain','Offline interruption fixture');
      }
      const rows = ledger.all();
      assert.equal(rows.length,1);
      assert.equal(rows[0].status,'uncertain');
      assert.ok(blocked(rows,plan));
    } finally { ledger.db.close(); }
    console.log('PASS', ['baseline','upgrade','rollback','re-upgrade'][index], 'capture, profile and outstanding reservation');
  }
}
check().catch(error=>{console.error(error);process.exitCode=1;});
