// Packaged Windows test with real IPC, engine, Chromium, queue DOM and SQLite.
// The temporary copy's worker installs the offline site before loading worker.js.
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const assert=require('node:assert/strict');
const {setTimeout:delay}=require('node:timers/promises');
const {_electron:electron}=require('../gsheet_dashboard/frontend/node_modules/playwright');
async function until(fn,label,timeout=30000) {
  const end=Date.now()+timeout;
  do { const value=await fn(); if(value)return value; await delay(250); } while(Date.now()<end);
  throw Error('Timed out waiting for '+label);
}
async function run(){
  const exe=process.env.DESKTOP_EXE;
  assert.ok(exe && path.basename(path.dirname(exe))==='win-unpacked');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'tv-offline-eta-'));
  const appDir=path.join(dir,'app');
  const profile=path.join(dir,'profile');
  const scenario=value=>fs.writeFileSync(path.join(dir,'scenario'),value);
  const file=path.join(profile,'workspace','receipts.jsonl');
  const receipts=()=>fs.existsSync(file)?fs.readFileSync(file,'utf8').trim().split('\n').map(JSON.parse):[];
  const env={...process.env,DATATRACE_TEST_USER_DATA:profile,ETA_TEST_ROOT:dir};
  delete env.DATATRACE_ETA_WRITES;
  delete env.ELECTRON_RUN_AS_NODE;
  let app,page,frame;
  const errors=[];
  const X=await import('../gsheet_dashboard/eta/vendor/xlsx.mjs');
  const snapshots=process.env.ETA_UI_SCREENSHOTS;
  const snapshot=async name=>{
    if (!snapshots) return;
    fs.mkdirSync(snapshots,{recursive:true});
    await page.screenshot({path:path.join(snapshots,name+'.png')});
  };
  const button=name=>page.getByRole('button',{name,exact:true}).first();
  const start=async()=>{
    app=await electron.launch({executablePath:path.join(appDir,path.basename(exe)),env,timeout:60000});
    page=await app.firstWindow();
    page.on('pageerror',e=>errors.push(e.message));
    page.setDefaultTimeout(15000);
    await button('SLA Status').waitFor();
    frame=page.frameLocator('iframe[title="SLA/ETA Update"]');
  };
  const quit=async()=>{
    const closed=app.waitForEvent('close',{timeout:60000});
    await app.evaluate(({Menu})=>Menu.getApplicationMenu().items[0].submenu.items.find(item=>item.label==='Quit Tv Tracker').click());
    await closed;
    app=null;
  };
  const eta=async(type,values={})=>page.evaluate(async body=>{
    const response=await fetch('/api/desktop/eta',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    const reply=await response.json();
    if(!reply.ok) throw Error(reply.error);
    return reply.data;
  },{type,...values});
  const ready=async mode=>until(async()=>{
    const s=await eta('state');
    if(s.busy || s.mode!==mode || !s.previewId)return false;
    assert.equal(s.error,'');
    assert.equal(s.rows[0]?.status,'Proposed',s.rows[0]?.detail||'missing proposal');
    return s;
  },mode+' preview',60000);
  const open=()=>button('SLA/ETA Update').click();
  const downloadWorkbook=async (savePath, control='#export-excel')=>{
    await app.evaluate(({BrowserWindow},target)=>{
      BrowserWindow.getAllWindows()[0].webContents.session.once('will-download',(_,item)=>item.setSavePath(target));
    },savePath);
    const mime = await frame.locator('body').evaluate(async()=>{
      const response = await fetch('./vendor/xlsx.mjs',{method:'HEAD'});
      return [response.status,response.headers.get('Content-Type')];
    });
    assert.equal(mime[0],200);
    assert.match(mime[1],/^(text|application)\/javascript\b/i);
    await frame.locator(control).click();
    await until(async()=>{
      const feedback = frame.locator('#excel-feedback');
      if(await feedback.isVisible())throw Error(await feedback.innerText());
      return fs.existsSync(savePath)&&fs.statSync(savePath).size>0;
    },'Excel download',60000);
  };
  const hide=async()=>{await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].close());
    await page.waitForFunction(()=>document.documentElement.hasAttribute('data-window-hidden'),undefined,{polling:100});};
  const show=async()=>{await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].show());
    await page.waitForFunction(()=>!document.documentElement.hasAttribute('data-window-hidden'),undefined,{polling:100});};
  const selectProduct=async()=>{
    await frame.locator('#live-mode').waitFor();
    const row=frame.locator('#order-list input[type=checkbox]:enabled').first();
    await row.waitFor();
    assert.equal(await row.isChecked(),false);
    assert.match(await frame.locator('#selection-count').innerText(),/Select ready products/);
    await row.check();
    await frame.locator('#order-list tr.selected').first().waitFor();
  };
  const approve=async(count=1)=>{
    assert.equal(await frame.locator('#apply').innerText(),'Send '+count+(count===1?' update':' updates')+' to TitleVision');
    assert.match(await frame.locator('#approval-note').innerText(),/TitleVision/);
    assert.ok(await frame.locator('#apply').isDisabled());
    await frame.locator('#approval').check();
    await frame.locator('#apply').click();
    await frame.locator('#batch-dialog').waitFor({state:'hidden'});
  };
  try{
    fs.cpSync(path.dirname(exe),appDir,{recursive:true});
    const worker=path.join(appDir,'resources','extractor','eta');
    fs.renameSync(path.join(worker,'worker.js'),path.join(worker,'entry.js'));
    fs.copyFileSync(path.join(__dirname,'eta-fixture.mjs'),path.join(worker,'eta-fixture.mjs'));
    fs.writeFileSync(path.join(worker,'worker.js'),`
      import { appendFileSync } from 'node:fs';
      import { join } from 'node:path';
      const report = error => appendFileSync(join(process.env.ETA_TEST_ROOT, 'worker-errors.log'), String(error?.stack || error) + '\\n');
      process.on('uncaughtExceptionMonitor', report);
      await import('./eta-fixture.mjs');
      await import('./entry.js');
    `);
    scenario('drop-frame');
    await start();
    const base=new URL(page.url()).origin;
    assert.equal((await page.evaluate(()=>window.desktop.getSettings())).etaWrites,false);
    await app.evaluate(({dialog})=>{
      const original=dialog.showMessageBox;
      let prompted=false;
      dialog.showMessageBox=async (window,config)=>{
        if(config.message!=='Allow approved SLA/ETA updates on TitleVision?')throw Error('Unexpected confirmation');
        if(!prompted){prompted=true;return {response:0};}
        dialog.showMessageBox=original;
        return {response:1};
      };
    });
    const enable=()=>page.evaluate(browserPath=>window.desktop.saveSettings({username:'isolated-fixture',password:'isolated-fixture',
      etaWrites:true,browserPath,headless:true,closeToTray:true}),process.env.PUPPETEER_EXECUTABLE_PATH||'');
    await assert.rejects(enable(),/Settings unchanged/);
    assert.equal((await page.evaluate(()=>window.desktop.getSettings())).etaWrites,false);
    await enable();
    await page.waitForURL(url=>url.origin!==base,{timeout:30000});
    await open();
    await frame.locator('[data-view=settings]').click();
    await frame.getByText('Automatic preview is off.').waitFor();
    await snapshot('refresh-settings');
    await frame.locator('#auto-mode').selectOption('ground');
    await frame.locator('#auto-minutes').selectOption('15');
    await frame.locator('#save-auto').click();
    await frame.getByText(/Schedule saved/).waitFor();
    await button('SLA Status').click();
    await hide();
    const first=await ready('ground');
    assert.ok(first.automatic);
    assert.ok(fs.existsSync(path.join(dir,'dropped')));
    scenario('normal');
    console.log('PASS recovered a closed queue frame before approval');
    assert.deepEqual(receipts(),[]);
    await show();
    await open();
    await frame.locator('#back-to-orders').click();
    if(snapshots)await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(1180,760));
    await frame.locator('#count-proposed').waitFor();
    await snapshot('queue');
    await frame.locator('#open-report').click();
    await frame.getByRole('heading',{name:'Ground scan report'}).waitFor();
    await snapshot('scan-report');
    const reportFile=path.join(dir,'scan-report.xlsx');
    const reportModel=await eta('excel-export',{clientVersion:(await import('../gsheet_dashboard/eta/lib/runtime-client.js')).BUILD,
      readOnly:true,previewId:first.previewId,revision:first.revision});
    await downloadWorkbook(reportFile,'#download-report');
    const reportBook=X.read(fs.readFileSync(reportFile),{type:'buffer'});
    const exported=reportBook.SheetNames.filter(name=>!reportBook.Workbook?.Sheets.find(sheet=>sheet.name===name)?.Hidden)
      .flatMap(name=>X.utils.sheet_to_json(reportBook.Sheets[name],{header:1}).slice(1).map(row=>row[0]));
    assert.deepEqual(exported,reportModel.model.entries.map(entry=>entry.number));
    assert.equal(await frame.locator('#batch-dialog').isVisible(),false);
    await frame.locator('#back-to-orders').click();
    await frame.locator('#order-list .review-edit-button').first().click();
    const firstDraft='Fixture draft kept before any product was selected.';
    await frame.locator('#review-edit-comment').fill(firstDraft);
    await snapshot('edit-draft');
    await frame.locator('#review-edit-keep').click();
    await frame.locator('#batch-dialog').waitFor({state:'hidden'});
    assert.equal((await eta('state')).rows[0].plan.comment,firstDraft);
    assert.equal(await frame.locator('#order-list input[type="checkbox"]').first().isChecked(),false);
    assert.deepEqual(receipts(),[]);
    console.log('PASS scan report Excel matches the report scope, editing a draft does not select or submit it');
    await selectProduct();
    const activity=page.getByRole('complementary',{name:'Workspace activity'});
    assert.equal(await activity.count(),0,'Floating activity must not cover SLA/ETA controls.');
    assert.equal(await frame.locator('#count-proposed').innerText(),'1');
    assert.equal(await page.locator('.nav-item .eta-status').count(),0);
    console.log('PASS scheduled Ground preview while hidden, no writes');
    await frame.locator('#review-batch').click();
    await snapshot('batch-review');
    await frame.locator('.review-grid .review-edit-button').first().click();
    const note='Waiting for county records. Follow-up scheduled.';
    const {etaFields}=await import('../gsheet_dashboard/eta/lib/eta.js');
    const future=days=>etaFields(Math.floor(Date.now()/60000)*60000+days*86400000);
    const manual=future(6);
    await frame.locator('#review-edit-date').fill(manual.date);
    await frame.locator('#review-edit-comment').fill(note);
    await frame.locator('#review-edit-time').fill('14:30');
    await frame.locator('#review-edit-keep').click();
    await frame.locator('#batch-list').getByText(note,{exact:true}).waitFor();
    await frame.getByRole('button',{name:'Back to workspace'}).click();
    const switchTo=async mode=>{
      await frame.locator('[data-mode='+mode+']').click();
      await frame.locator('[data-mode='+mode+'][aria-pressed=true]').waitFor();
      const current=await eta('state');
      assert.equal(current.mode,mode);
      assert.equal(current.busy,false);
      return current;
    };
    const sibling=await switchTo('sla');
    assert.equal(sibling.scanId,first.scanId);
    assert.notEqual(sibling.previewId,first.previewId);
    assert.equal(sibling.rows[0].order.number,'TPS-QA-ONLINE');
    assert.match(await frame.locator('#selection-count').innerText(),/Select ready products/);
    await frame.locator('#preview-only').click();
    await frame.locator('#discard-dialog').waitFor();
    await frame.locator('#discard-cancel').click();
    assert.equal((await switchTo('ground')).previewId,first.previewId);
    assert.equal(await frame.locator('#selection-count').innerText(),'1 selected');
    await frame.locator('#review-batch').click();
    await frame.locator('#batch-list').getByText(note,{exact:true}).waitFor();
    console.log('PASS one scheduled preview filled both tabs, hidden edits protected and restored');
    scenario('queue-alert');
    await approve();
    await button('SLA Status').click();
    await hide();
    await until(async()=>!(await eta('state')).busy,'Ground submission',60000);
    await show();
    const saved=await eta('history');
    assert.ok(fs.existsSync(path.join(dir,'queue-alert')));
    scenario('normal');
    assert.equal(saved.length,1);
    assert.equal(saved[0].status,'saved');
    assert.equal(saved[0].eta_state,'queue_confirmed');
    assert.equal(saved[0].comment,note);
    assert.equal(receipts().length,1);
    assert.ok(receipts()[0].ground);
    assert.equal(receipts()[0].comment,note);
    assert.equal(receipts()[0].due,manual.displayDate+' 02:30 PM');
    console.log('PASS recovered a queue alert and verified exactly one Ground reminder in tray');
    await open();
    const onlineTab=await switchTo('sla');
    assert.equal(onlineTab.previewId,sibling.previewId);
    assert.equal(await frame.locator('#count-proposed').innerText(),'1');
    await selectProduct();
    await frame.locator('#review-batch').click();
    await frame.locator('.review-grid .review-edit-button').first().click();
    await frame.locator('#review-edit-date').fill(manual.date);
    await frame.locator('#review-edit-time').fill('14:30');
    assert.ok((await frame.locator('#review-edit-comment').inputValue()).includes(manual.displayDate+' at 2:30 PM Eastern'));
    await frame.locator('#review-edit-comment').fill(note);
    await frame.locator('#review-edit-time').fill('13:00');
    assert.equal(await frame.locator('#review-edit-comment').inputValue(),note);
    await frame.locator('#review-edit-cancel').click();
    await frame.getByRole('button',{name:'Back to workspace'}).click();
    assert.equal(receipts().length,1);
    console.log('PASS retimed automatic wording, preserved typed text, cancelled without a receipt');
    await frame.locator('#open-excel').click();
    const workbook=path.join(dir,'preview.xlsx');
    await downloadWorkbook(workbook);
    const book=X.read(fs.readFileSync(workbook),{type:'buffer'});
    const sheet=book.Sheets.Orders;
    const column=X.utils.sheet_to_json(sheet,{header:1})[0].indexOf('ETA Comment');
    assert.ok(column>=0);
    const onlineNote='Online review updated from the exported workbook.';
    sheet[X.utils.encode_cell({r:1,c:column})]={t:'s',v:onlineNote};
    const upload=(buffer)=>frame.locator('#excel-file').setInputFiles({name:'preview.xlsx',mimeType:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',buffer});
    await upload(Buffer.from('invalid workbook'));
    await frame.locator('#excel-feedback').waitFor();
    assert.ok(await frame.locator('#approval').isDisabled());
    assert.equal(receipts().length,1);
    await upload(Buffer.from(X.write(book,{type:'array',bookType:'xlsx'})));
    await frame.locator('#batch-list').getByText(onlineNote,{exact:true}).waitFor();
    console.log('PASS Excel export, damaged workbook blocked, edited replacement review');
    scenario('disconnect');
    await approve();
    await until(async()=>!(await eta('state')).busy,'Online confirmation',60000);
    assert.equal(receipts().length,2);
    assert.equal(receipts()[1].ground,false);
    const online=(await eta('history')).find(x=>x.mode==='sla');
    assert.equal(online?.status,'saved');
    assert.equal(online.eta_state,'queue_confirmed');
    assert.equal(online.comment,onlineNote);
    assert.equal(online.comment,receipts()[1].comment);
    const {exportHistory}=await import('../gsheet_dashboard/eta/lib/history-csv.js');
    const csv=exportHistory(await eta('history'));
    const build=(await import('../gsheet_dashboard/eta/lib/runtime-client.js')).BUILD;
    const result=await eta('import',{clientVersion:build,filename:'history.csv',text:csv});
    assert.equal(result.count,0);
    console.log('PASS lost Online confirmation recovered from fresh order and queue without resending');
    await quit();
    await start();
    assert.deepEqual(await eta('history'),[...saved,online].sort((a,b)=>a.key<b.key?-1:1));
    const history=await eta('history');
    assert.equal(history.length,2);
    assert.ok(history.every(x=>x.status==='saved'&&x.eta_state==='queue_confirmed'));
    const status=await page.evaluate(()=>fetch('/api/desktop/eta/status').then(r=>r.json()));
    assert.deepEqual(status.schedule,{minutes:15,mode:'ground'});
    assert.equal(receipts().length,2);
    console.log('PASS history and schedule persisted through restart');
    scenario('interrupt');
    await open();
    await frame.locator('[data-mode=ground]').click();
    await frame.locator('#first-preview').click();
    const third=await ready('ground');
    assert.equal(third.rows[0].order.number,'TPS-QA-INTERRUPTED');
    await selectProduct();
    await frame.locator('#review-batch').click();
    await approve();
    await until(()=>receipts().length===3,'remote receipt before interruption');
    await until(async()=>{try{return (await eta('state')).workerContext!==third.workerContext;}catch{return false;}},'worker replacement');
    const pending=async()=> (await eta('history')).find(r=>r.number==='TPS-QA-INTERRUPTED');
    assert.equal((await pending()).status,'submitting');
    assert.equal((await eta('state')).runSummary.uncertain,1);
    await frame.locator('[data-view=history]').first().click();
    const beforeCheck=await eta('state');
    await frame.locator('#history-list .recheck-button').click();
    await until(async()=>{
      const s=await eta('state');
      return s.revision>beforeCheck.revision && !s.busy;
    },'cold history verification');
    assert.equal((await pending()).eta_state,'queue_confirmed');
    assert.equal((await pending()).status,'saved');
    await frame.locator('#history-list .recheck-button').waitFor({state:'hidden'});
    const recovered=await eta('state');
    assert.equal(recovered.runSummary.uncertain,0);
    assert.ok(recovered.runLog.ended);
    assert.equal(receipts().length,3);
    assert.deepEqual(errors,[]);
    if(snapshots) {
      await snapshot('verified-history');
      await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(1420,900));
      const theme=page.getByRole('switch',{name:'Dark mode'});
      if(await theme.getAttribute('aria-checked')==='false')await theme.click();
      await frame.locator('html[data-theme="dark"]').waitFor();
      await snapshot('verified-history-dark');
    }
    console.log('PASS worker interrupted after commit, durable reservation reconciled with zero replay');
    await frame.locator('#back-to-orders').click();
    for (const mode of ['ground','sla']) {
      const bulk=mode==='ground';
      scenario(bulk?'bulk':'workbook');
      const startCount=receipts().length;
      const expected=new Map();
      const prefix=bulk?'TPS-QA-BULK-':'TPS-QA-BOOK-';
      const current=await switchTo(mode);
      await frame.locator('#first-preview:visible, #preview-only:visible').click();
      await until(async()=> (await eta('state')).previewId!==current.previewId,'new unified preview');
      const preview=await ready(mode);
        assert.ok(fs.existsSync(path.join(dir,bulk?'renewed-session':'network-changed')));
        assert.equal(receipts().length,startCount);
        console.log('PASS',bulk?'expired sign-in':'interrupted network','recovered during paired read without submitting');
      assert.equal(preview.rows.length,3);
      for (const i of [1,3]) {
        const include=frame.getByRole('checkbox',{name:new RegExp('Include '+prefix+i)});
        assert.equal(await include.isChecked(),false);
        await include.check();
      }
      assert.equal(await frame.locator('#selection-count').innerText(),'2 selected');
      if(bulk){
        const date=future(5);
        await frame.locator('#bulk-edit').click();
        await frame.locator('#batch-eta-date').fill('2001-01-01');
        await frame.locator('#batch-eta-time').fill('14:30');
        await frame.locator('#batch-eta-apply').click();
        await frame.locator('#excel-feedback, #batch-error').filter({hasText:/future/i}).first().waitFor();
        assert.equal(receipts().length,startCount);
        await frame.locator('#batch-eta-date').fill(date.date);
        await frame.locator('#batch-eta-apply').click();
        await until(async()=> (await frame.locator('#batch-list').innerText()).match(/2:30 PM/g)?.length===2,'two reviewed dates');
        assert.equal(await frame.locator('#batch-error').isVisible(),false);
        assert.equal(await frame.locator('#batch-list .eta-caution').count(),2);
        for(const i of [1,3])expected.set(prefix+i,{due:date.displayDate+' 02:30 PM',comment:preview.rows.find(r=>r.order.number===prefix+i).plan.comment});
      }else{
        const savedFile=path.join(dir,'multi.xlsx');
        await frame.locator('#open-excel').click();
        await downloadWorkbook(savedFile);
        const edited=X.read(fs.readFileSync(savedFile),{type:'buffer'}),orders=edited.Sheets.Orders;
        const [headers,...data]=X.utils.sheet_to_json(orders,{header:1});
        assert.deepEqual(data.map(row=>row[0]).sort(),[prefix+1,prefix+3]);
        data.forEach(([order],index)=>{
          const date=future(7+index),comment='Expected completion on '+date.displayDate+' at '+(index?'5:00':'2:30')+' PM Eastern.';
          const put=(key,cell)=>{const col=headers.indexOf(key);assert.ok(col>=0);orders[X.utils.encode_cell({r:index+1,c:col})]=cell;};
          put('ETA Date',{t:'n',v:Date.parse(date.date+'T00:00:00Z')/86400000+25569,z:'mm/dd/yyyy'});
          put('ETA Time',{t:'n',v:(index?1020:870)/1440,z:'h:mm AM/PM'});
          put('ETA Comment',{t:'s',v:comment});
          expected.set(order,{due:date.displayDate+(index?' 05:00 PM':' 02:30 PM'),comment});
        });
        await upload(Buffer.from(X.write(edited,{type:'array',bookType:'xlsx'})));
        for(const entry of expected.values())await frame.locator('#batch-list').getByText(entry.comment,{exact:true}).waitFor();
      }
      assert.equal(receipts().length,startCount);
      await approve(2);
      await until(async()=>!(await eta('state')).busy,'two-product verification',90000);
      const actual=receipts().slice(startCount);
      assert.equal(fs.existsSync(path.join(dir,'aborted-first-save')),false);
      assert.equal(actual.length,2);
      const records=await eta('history');
      for(const [order,fields] of expected){
        assert.deepEqual(actual.find(r=>r.order===order),{ground:bulk,order,...fields});
        const matches=records.filter(r=>r.number===order);
        assert.equal(matches.length,1);
        assert.equal(matches[0].eta_state,'queue_confirmed');
        assert.equal(matches[0].comment,fields.comment);
      }
      assert.ok(!records.some(r=>r.number===prefix+2));
      console.log('PASS',mode,'verified both edited products, one receipt each, unselected product untouched');
    }
    assert.deepEqual(errors,[]);
  }catch(error){
    const workerErrors=path.join(dir,'worker-errors.log');
    if(fs.existsSync(workerErrors))console.error(fs.readFileSync(workerErrors,'utf8').slice(-5000));
    if(app){
      await show().catch(()=>{});
      const s=await eta('state').catch(e=>({error:e.message}));
      console.error({phase:s.phase,error:s.error,summary:s.runSummary,rows:s.rows?.map(r=>[r.status,r.detail]),errors,receipts:receipts()});
      console.error(await frame.locator('body').innerText({timeout:1000}).then(t=>t.slice(-700)).catch(()=>'No ETA UI'));
    }
    throw error;
  }finally{
    if(app){
      // A failed assertion may leave a test job running. Only this disposable copy may cancel it.
      await app.evaluate(({dialog})=>{ dialog.showMessageBox=async()=>({response:1}); }).catch(()=>{});
      await quit();
    }
    fs.rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:250});
  }
}
run().catch(e=>{console.error(e);process.exitCode=1;});
