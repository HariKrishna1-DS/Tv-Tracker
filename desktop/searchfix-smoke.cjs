// Test a packaged Electron worker with a deliberately invalid queue ID.
// It must pause before portal navigation. No live credentials or model calls.
const {_electron}=require('../gsheet_dashboard/frontend/node_modules/playwright');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');

(async()=>{
  const profile=fs.mkdtempSync(path.join(os.tmpdir(),'tv-searchfix-'));
  const launch=()=>_electron.launch({executablePath:process.env.DESKTOP_EXE,
    env:{...process.env,DATATRACE_TEST_USER_DATA:profile},timeout:60000});
  const quit=async app=>{
    const closed=app.waitForEvent('close',{timeout:35000});
    console.log('Closing fixture instance');
    await app.evaluate(({Menu})=>Menu.getApplicationMenu().items[0].submenu.items.find(item=>item.label==='Quit Tv Tracker').click());
    await closed;
  };
  let app=await launch();
  try {
    const page=await app.firstWindow();
    page.setDefaultTimeout(30000);
    const button=name=>page.getByRole('button',{name,exact:true});
    await button('SearchFix').waitFor();
    // Simulate an older preview in a new temporary test profile, including
    // the previous completed-rows format, which did not have a linked flag.
    const {store,digest}=require('./extractor/searchfix/storage.cjs');
    const folder=path.join(profile,'searchfix');
    assert.equal(await app.evaluate(({app})=>app.getPath('userData')),profile);
    const secret=Buffer.alloc(32,7).toString('base64');
    const encrypted=await app.evaluate(({safeStorage},key)=>safeStorage.encryptString(key).toString('base64'),secret);
    fs.mkdirSync(folder,{recursive:true});
    fs.writeFileSync(path.join(folder,'searchfix.key'),Buffer.from(encrypted,'base64'),{flag:'wx'});
    const db=store(path.join(folder,digest('fixture-user')),secret);
    const created=Date.now()-3600000,id=String(created);
    const row={id:'fixture',orderNumber:'SAMPLE-123',status:'REVIEW_REQUIRED',finished:created,
      url:'https://tv.datatracetitle.com/OrderOverview.aspx?PublicOrderId=fixture',record:'result-'+id+'-0'};
    db.write(row.record,{status:row.status,reason:'Original test assessment',
      commentAnalysis:{selectedComment:{author:'Client',date:'2026-12-14',time:'10:00:00',text:'Please confirm the vesting.'}}});
    db.write('run-'+id,{id,created,state:'complete',orders:[row],scanned:true});
    db.write('completed-rows',[[id,{id,created,state:'complete',orders:[{id:row.id,status:row.status,ready:true,runId:id,index:0}]}]]);
    const old=page.url();
    await page.evaluate(()=>window.desktop.saveSettings({username:'fixture-user',password:'fixture-password',
      queueUrl:'https://tv.datatracetitle.com/Queues.aspx?qid=0'}));
    await page.waitForURL(url=>url.origin!==new URL(old).origin);
    // The ETA panel holds in-progress review state across workspace navigation.
    await button('SLA/ETA Update').click();
    const etaPanel=page.locator('iframe[title="SLA/ETA Update"]');
    const etaHistory=await etaPanel.contentFrame().locator('[data-view="history"]').first().elementHandle();
    await button('SearchFix').click();
    await button('Add Gemini key').waitFor();
    await button('SLA/ETA Update').click();
    await etaPanel.waitFor({state:'visible'});
    assert.ok(await etaHistory.evaluate(button=>button.isConnected));
    await button('SearchFix').click();
    await button('Add Gemini key').click();
    const testKey='AQ.TEST_ONLY.'+'aB0_-'.repeat(8);
    await page.getByLabel('Gemini API key').fill(testKey);
    await button('Save settings').click();
    await page.getByText('Chrome starts minimized',{exact:true}).waitFor();
    assert.equal(await page.getByRole('switch',{name:'Headless',exact:true}).count(),0);
    await button('Start analysis').click();
    await button('Resume').waitFor();
    const data=await page.evaluate(()=>window.desktop.searchFix('state'));
    assert.equal(data.current.state,'paused');
    assert.match(data.current.message,/All Active and Available Tasks/);
    assert.equal(data.usage.rpd,0);
    assert.equal(JSON.stringify(data).includes(testKey),false);
    await button('Restart analysis').click();
    await button('Restart active orders').click();
    await page.waitForFunction(async previous=>{
      const state=await window.desktop.searchFix('state');
      return state.current?.id!==previous && state.current?.state==='paused' && !state.active;
    },data.current.id,{timeout:30000});
    const restarted=await page.evaluate(()=>window.desktop.searchFix('state'));
    assert.equal(restarted.current.restart,'active');
    assert.equal(restarted.runs.length,3);
    assert.equal(restarted.usage.rpd,0);
    await page.reload();
    await button('SearchFix').click();
    await button('Resume').waitFor();
    await button('View comments for SAMPLE-123').click();
    const comments=page.getByRole('dialog',{name:'Comments · SAMPLE-123'});
    await comments.getByText('Please confirm the vesting.').waitFor();
    await comments.getByText(/Comment saved with the earlier assessment/).waitFor();
    assert.equal((await page.evaluate(()=>window.desktop.searchFix('state'))).usage.rpd,0);
    await page.keyboard.press('Escape');
    await button('SAMPLE-123').click();
    await page.getByText('Original test assessment').waitFor();
    await page.getByRole('dialog').getByRole('button',{name:'Restart analysis',exact:true}).click();
    await button('Restart 1 order').click();
    await page.waitForFunction(async ()=>{
      const state=await window.desktop.searchFix('state');
      return state.current?.restart==='saved' && state.current.state==='paused' && !state.active;
    },null,{timeout:30000});
    const fresh=await page.evaluate(()=>window.desktop.searchFix('state'));
    assert.equal(fresh.current.orders.length,1);
    assert.equal(fresh.current.orders[0].orderNumber,row.orderNumber);
    assert.equal(fresh.current.orders[0].ready,false);
    assert.equal(fresh.current.orders[0].status,'QUEUED');
    assert.equal(fresh.history[0].runId,id);
    assert.equal(db.read(row.record).reason,'Original test assessment');
    assert.equal(fresh.usage.rpd,0);
    await button('Gemini settings').click();
    assert.equal(await page.getByLabel('Gemini API key').inputValue(),'');
    await page.keyboard.press('Escape');
    assert.equal(Object.hasOwn(data.watch,'headless'),false);
    assert.equal(data.watch.enabled,true);
    await button('Auto trigger').click();
    await page.getByLabel('Check every (minutes)').fill('47');
    await button('Save trigger').click();
    await page.getByText('Every 47 min').waitFor();
    await quit(app);
    console.log('Reopening test profile');
    app=await launch();
    const startup=await app.firstWindow();
    await startup.getByRole('button',{name:'SearchFix',exact:true}).waitFor();
    // Leave SearchFix unopened. Its main-process startup check should still run.
    let restored;
    for(let i=0;i<80;i++) {
      restored=await startup.evaluate(()=>window.desktop.searchFix('state'));
      if(i%10===0) console.log('Startup',restored.runs.length,restored.current?.automatic,restored.current?.state);
      if(!restored.active && restored.current?.automatic && restored.current?.state==='paused') break;
      await new Promise(resolve=>setTimeout(resolve,500));
    }
    assert.equal(restored.current.automatic,true);
    assert.equal(restored.current.state,'paused');
    assert.equal(restored.runs.length,5);
    assert.ok(restored.runs.some(run=>run.restart==='active'));
    assert.equal(restored.watch.minutes,47);
    assert.equal(restored.hasKey,true);
    assert.equal(Object.hasOwn(restored.watch,'headless'),false);
    assert.equal(restored.usage.rpd,0);
    assert.ok(restored.watch.nextCheck>Date.now());
    assert.ok(!JSON.stringify(restored).includes(testKey));
    console.log('PASS: local comments, packaged settings, manual restart, minimized Chrome startup before opening SearchFix, saved interval, history and zero Gemini requests.');
  } catch(error) {
    console.error('Fixture assertion failed',error);
    throw error;
  } finally {
    try {await quit(app);}
    catch(error) {app.process().kill();throw error;}
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
