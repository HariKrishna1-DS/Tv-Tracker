// All browser requests are answered locally, including the authenticated queue.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {mkdtempSync,rmSync} = require('node:fs');
const {join} = require('node:path');
const {tmpdir} = require('node:os');

process.env.DATATRACE_DESKTOP = '1';
process.env.DATATRACE_HEADLESS = 'true';
process.env.DATATRACE_USERNAME = 'fixture';
process.env.DATATRACE_PASSWORD = 'fixture';
// Hosted Windows can take longer to start Edge while other fixtures launch.
process.env.DATATRACE_TIMEOUT_MS = '45000';
const url = process.env.DATATRACE_QUEUE_URL = 'https://tv.datatracetitle.com/Queues.aspx?qid=23656';

test('compatible preview and capture share one fresh traversal, without sharing later verification', async t => {
  const {session} = await import('./eta/session.js');
  const {Site} = await import('./eta/lib/site.js');
  t.after(() => session.close());
  const site = new Site();
  const page = session.page.bind(session);
  let refreshes = 0;
  const headers = ['Arrival Time','Task Status','Order Number','Product','SLA Expiration*','ETA','ETA Comments','Online/ Ground','St','County','Client'];
  const orderLink = '<a title="Order Overview" href="/OrderOverview.aspx?PublicOrderId=11111111-1111-1111-1111-111111111111">TPS-TEST-001</a>';
  const cells = ['09/10/2026 10:20 AM','Available',orderLink,'Full Title','<span style="color:red">-1d</span>','','','Online','NJ','Passaic','ACME'];
  session.page = async () => {
    const tab = await page();
    await tab.setRequestInterception(true);
    tab.on('request', request => {
      if (request.url() !== url) return request.abort();
      if (request.method() === 'POST') refreshes++;
      return request.respond({contentType:'text/html',body:`
        <div id="pageHeader_tdLinks">Currently Logged in as: ADS SP2 - Fixture</div><p>You are currently logged in as Tester.</p>
        <form method="POST"><input name="refresh" type="submit" value="Refresh View"></form>
        <span id="ctl00_ContentPlaceHolder1_lblTaskRecordCount">1 Record</span>
        <div id="ctl00_ContentPlaceHolder1_pnlResults">
        <table id="ctl00_ContentPlaceHolder1_rdgTaskSummary_ctl00">
        <thead><tr><th>${headers.join('</th><th>')}</th></tr></thead>
        <tbody><tr><td>${cells.join('</td><td>')}</td></tr></tbody></table></div>`});
    });
    return tab;
  };
  await session.ensureLogin();
  site.generation = session.generation;
  site.slaQueue = url;
  const [rows,preview] = await Promise.all([session.captureRows(),site.queue('sla',false,true)]);
  assert.equal(refreshes,1);
  assert.equal(rows.length,1);
  assert.equal(rows[0]['Order Number'],'TPS-TEST-001');
  assert.equal(preview.account,'Tester');
  assert.equal(preview.orders[0].number,rows[0]['Order Number']);
  assert.equal(preview.orders[0].sla_red,true);
  assert.equal(await session.previewPages(url+'1'),null);
  assert.equal((await site.queue('sla')).rawTotal,1);
  await session.captureRows();
  assert.equal(refreshes,2);
});

test('a reserved save survives restart and blocks duplicates and conflicting imports', async t => {
  const {Journal} = await import('./eta/lib/journal.js');
  const {demoState} = await import('./eta/lib/demo.js');
  const folder = mkdtempSync(join(tmpdir(),'eta-journal-'));
  const file = join(folder,'test.sqlite');
  let journal = new Journal(file);
  t.after(() => {journal.db.close(); rmSync(folder,{recursive:true,force:true});});
  const {plan} = (await demoState('ground')).rows.find(r => r.plan);
  assert.deepEqual(await Promise.all([journal.reserve(plan),journal.reserve(plan)]),[true,false]);
  journal.db.close();
  journal = new Journal(file);
  assert.equal(await journal.reserve(plan),false);
  await journal.record(plan.operation_key,'uncertain','Interrupted');
  await assert.rejects(journal.record(plan.operation_key,'not_submitted',''), /uncertain/);
  assert.equal(await journal.reserve({...plan,operation_key:'other'}),false);
  const [record] = journal.all();
  assert.equal(await journal.import([record]),0);
  await assert.rejects(journal.import([{...record,key:'other'},{...record,status:'saved'}]), /conflict/);
  assert.deepEqual(journal.all(),[record]);
});


test('desktop approval requires current review and submits once across duplicate deliveries', async t => {
  const {session} = await import('./eta/session.js');
  const {Site} = await import('./eta/lib/site.js');
  const {BUILD} = await import('./eta/lib/runtime-client.js');
  const {encodeWorkbook,decodeWorkbook} = await import('./eta/lib/excel.js');
  const {fixture,FakeSite,NOW} = await import('./eta_tests/fixtures.mjs');
  const folder = mkdtempSync(join(tmpdir(),'eta-worker-'));
  process.env.DATATRACE_DATA_DIR = folder;
  process.env.DATATRACE_ETA_WRITES = '1';
  let now = NOW;
  t.mock.method(Date,'now',() => now);
  t.mock.method(session,'page',async () => {throw Error('Unexpected portal access');});
  const fake = new FakeSite(await fixture('ground'));
  session.connected = true;
  for (const name of ['queue','inspect','prepare','submit','verify','verifyQueueETA','cancel']) {
    t.mock.method(Site.prototype,name,function(...args) {
      this.generation = session.generation;
      return fake[name](...args);
    });
  }
  const worker = await import('./eta/background.js');
  t.after(() => { worker.close(); rmSync(folder,{recursive:true,force:true}); });
  const request = (type,options={}) => worker.dispatch({clientVersion:BUILD,type,...options});
  const idle = async () => {
    for (let i=0;i<200;i++) {
      const {data} = await request('state');
      if (!data.busy) { assert.equal(data.error,''); return data; }
      await new Promise(resolve => setTimeout(resolve,10));
    }
    assert.fail('Worker did not settle');
  };
  // Background runs read only. Neither a claimed selection nor a manual review
  // can be superseded by a timer, even across sidebar navigation.
  assert.equal(await worker.previewIfIdle('ground'),'started');
  const first = await idle();
  assert.equal(first.automatic,true);
  assert.equal(fake.clicks,0);
  await request('state',{visible:true});
  assert.equal(await worker.previewIfIdle('ground'),'held');
  now += 6000; // No visibility heartbeat while the app is in the tray.
  assert.equal(await worker.previewIfIdle('ground'),'started');
  const second = await idle();
  assert.notEqual(second.previewId,first.previewId);
  await request('state',{hold:second.previewId});
  now += 6000;
  assert.equal(await worker.previewIfIdle('ground'),'held');
  assert.ok((await request('release-preview',{previewId:second.previewId})).ok);
  assert.equal(await worker.previewIfIdle('ground'),'started');
  await idle();
  assert.equal(fake.clicks,0);
  assert.equal((await request('preview',{mode:'ground'})).ok,true);
  await idle();
  assert.equal(await worker.previewIfIdle('ground'),'held');
  let state = await idle();
  const ids = state.rows.filter(row => row.status === 'Proposed').map(row => row.id);
  assert.equal(ids.length,1);
  const {etaFields} = await import('./eta/lib/eta.js');
  const proposal = state.rows.find(row => row.id === ids[0]).plan;
  const {date,time} = etaFields(proposal.target);
  const draft = {id:ids[0], previewId:state.previewId, revision:state.revision, date,time, comment:'Standalone draft kept for review.'};
  const drafted = await request('draft-eta',draft);
  assert.equal(drafted.ok,true,drafted.error);
  state = drafted.data;
  assert.equal(state.rows.find(row=>row.id===draft.id).plan.comment,draft.comment);
  assert.equal(state.excelSession,null,'A standalone draft must not create an approved batch.');
  assert.equal(fake.clicks,0);
  assert.equal((await request('draft-eta',draft)).ok,false,'A stale editor must not replace the current draft.');
  const context = {ids,previewId:state.previewId,revision:state.revision};
  const {model} = (await request('excel-export',context)).data;
  const workbook = await decodeWorkbook(await encodeWorkbook(model),model.filename);
  const sheet = workbook.sheets.find(item => item.name === 'Orders');
  const comment = 'Reviewed by the fixture operator.';
  sheet.rows[1][sheet.rows[0].indexOf('ETA Comment')] = comment;
  const review = await request('excel-review',{...context,filename:model.filename,workbook});
  assert.ok(review.data?.valid,review.error);
  assert.equal(await worker.previewIfIdle('ground'),'held');
  assert.equal(fake.clicks,0);
  const approval = {...context,reviewId:review.data.reviewId,confirmed:true,approvalRequestId:crypto.randomUUID()};
  assert.equal((await request('excel-apply',{...approval,revision:-1})).ok,false);
  assert.equal(fake.clicks,0);
  const response = await request('excel-apply',approval);
  assert.ok(response.ok,response.error);
  await idle();
  assert.ok((await request('excel-apply',approval)).ok);
  assert.equal(fake.clicks,1);
  const [entry] = (await request('history')).data;
  assert.equal(entry.status,'saved');
  assert.equal(entry.comment,comment);
  assert.equal(await worker.previewIfIdle('ground'),'started');
  await idle();
  assert.equal(fake.clicks,1);
});

test('Tracker resolves a verified Ground reminder and requires a new approval if the source changes', async t => {
  const {session} = await import('./eta/session.js');
  const {Site} = await import('./eta/lib/site.js');
  const {BUILD} = await import('./eta/lib/runtime-client.js');
  const {etaFields} = await import('./eta/lib/eta.js');
  const {related} = await import('./eta/lib/rules.js');
  const {fixture,FakeSite,NOW} = await import('./eta_tests/fixtures.mjs');
  const folder = mkdtempSync(join(tmpdir(),'tv-reminder-review-'));
  process.env.DATATRACE_DATA_DIR = folder;
  process.env.DATATRACE_ETA_WRITES = '1';
  t.mock.method(Date,'now',() => NOW);
  t.mock.method(session,'page',async () => { throw Error('Unexpected portal access'); });
  const f = await fixture('ground');
  f.snapshot.reminders.push({due:'09/24/2026 05:00 PM', description:'(ETA) Original reminder.', related:related(f.snapshot.workflows[0])});
  const fake = new FakeSite(f);
  session.connected = true;
  for (const name of ['queue','inspect','prepare','submit','verify','verifyQueueETA','cancel']) {
    t.mock.method(Site.prototype,name,function(...args) {
      this.generation = session.generation;
      return fake[name](...args);
    });
  }
  const worker = await import('./eta/background.js?reminder-resolution');
  t.after(() => { worker.close(); rmSync(folder,{recursive:true,force:true}); });
  const request = async (type,options={}) => {
    const response = await worker.dispatch({clientVersion:BUILD,type,...options});
    assert.ok(response.ok,response.error);
    return response.data;
  };
  const idle = async () => {
    for (let attempt=0;attempt<200;attempt++) {
      const state = await request('state');
      if (!state.busy) { assert.equal(state.error,''); return state; }
      await new Promise(resolve => setTimeout(resolve,10));
    }
    assert.fail('Worker did not settle');
  };
  const id = f.order.key;
  const product = state => state.rows.find(row => row.id === id);
  const context = state => ({ id, previewId:state.previewId, revision:state.revision });
  const apply = state => request('apply', {previewId:state.previewId, revision:state.revision, approved:[{id}], confirmed:true, approvalRequestId:crypto.randomUUID()});
  await request('preview',{mode:'ground'});
  let state = await idle();
  assert.equal(product(state).status,'Needs review');
  assert.equal(product(state).reminder_review.comment,'Original reminder.');
  assert.equal(product(state).plan,null);
  state = await request('prepare-manual',context(state));
  assert.ok(product(state).plan.reconcile_reminder);
  const workbook = await request('excel-export',{previewId:state.previewId,revision:state.revision});
  assert.ok(workbook.model.entries.every(entry => !entry.editable));
  state = await request('keep-existing-eta',context(state));
  assert.ok(product(state).reminder_review.kept);
  assert.equal(fake.clicks,0);
  assert.deepEqual(await request('history'),[]);
  await request('preview',{mode:'ground'});
  state = await idle();
  assert.ok(product(state).reminder_review.kept);
  fake.snapshot.reminders[0].description = '(ETA) Changed before a new scan.';
  await request('preview',{mode:'ground'});
  state = await idle();
  assert.equal(product(state).status,'Needs review');
  assert.ok(!product(state).reminder_review.kept);
  state = await request('prepare-manual',context(state));
  const comment = 'Reviewed revised ETA from Tracker.';
  state = await request('draft-eta',{...context(state), ...etaFields(product(state).plan.target), date:'2026-09-26',comment});
  fake.snapshot.reminders[0].due = '09/25/2026 05:00 PM';
  state = await apply(state);
  assert.equal(state.refreshedCorrection,id);
  assert.equal(product(state).plan.reminder_review.eta,Date.parse('2026-09-25T17:00:00-04:00'));
  assert.equal(product(state).plan.comment,comment);
  assert.equal(fake.clicks,0);
  assert.deepEqual(await request('history'),[]);
  await apply(state);
  await idle();
  assert.equal(fake.clicks,1);
  assert.equal(fake.snapshot.reminders.length,2);
  assert.equal((await request('history'))[0].status,'saved');
});

test('one scan serves both workspaces without crossing reviews, accounts or cancelled scans', async t => {
  const {session}=await import('./eta/session.js');
  const {Site}=await import('./eta/lib/site.js');
  const {BUILD}=await import('./eta/lib/runtime-client.js');
  const {fixture,FakeSite,NOW}=await import('./eta_tests/fixtures.mjs');
  const folder=mkdtempSync(join(tmpdir(),'tv-paired-'));
  process.env.DATATRACE_DATA_DIR=folder;
  t.mock.method(Date,'now',()=>NOW);
  const fakes={sla:new FakeSite(await fixture()),ground:new FakeSite(await fixture('ground'))};
  const reads=[];
  let mismatch=false,gate;
  session.connected=true;
  t.mock.method(Site.prototype,'queue',async function(mode,finish,preview){
    this.generation=session.generation;
    assert.equal(preview,true);
    reads.push(mode);
    if(mode==='sla' && gate) await gate.promise;
    const result=await fakes[mode].queue();
    if(mode==='sla' && mismatch)result.account='different';
    return result;
  });
  t.mock.method(Site.prototype,'inspect',async (order,account,mode)=>fakes[mode].inspect());
  t.mock.method(session,'page',async()=>{throw Error('unexpected navigation');});
  const worker=await import('./eta/background.js?paired');
  t.after(()=>{worker.close();rmSync(folder,{recursive:true,force:true});});
  const send=(type,opts={})=>worker.dispatch({type,clientVersion:BUILD,...opts});
  const ok=async(type,opts)=>{const r=await send(type,opts);assert.ok(r.ok,r.error);return r.data;};
  const idle=async()=>{
    for(let i=0;i<100;i++){
      const s=await ok('state');
      if(!s.busy)return s;
      await new Promise(r=>setImmediate(r));
    }
    assert.fail('scan did not finish');
  };
  await ok('preview',{mode:'sla'});
  const online=await idle();
  assert.equal(online.phase,'ready',online.error);
  assert.equal(online.rows[0].order.mode,'Online');
  assert.equal(online.stats.total,1);
  const ground=await ok('switch-mode',{mode:'ground'});
  assert.equal(ground.rows[0].order.mode,'Ground');
  assert.equal(ground.scanId,online.scanId);
  assert.notEqual(ground.previewId,online.previewId);
  const ids=[ground.rows[0].id];
  const context={ids,previewId:ground.previewId,revision:ground.revision};
  const draft=await ok('review-comment',{...context,id:ids[0],comment:'Kept in the Ground review.'});
  const again=await ok('switch-mode',{mode:'sla'});
  assert.equal(again.previewId,online.previewId);
  assert.equal(again.excelSession,null);
  assert.equal(again.otherEdits,true);
  assert.equal((await send('preview',{mode:'sla'})).ok,false);
  assert.equal((await send('excel-export',context)).ok,false);
  assert.equal(await worker.previewIfIdle('sla'),'held');
  const restored=await ok('switch-mode',{mode:'ground'});
  assert.deepEqual(restored.excelSession,draft.excelSession);
  assert.deepEqual(reads,['ground','sla']);
  await ok('excel-reset',{previewId:restored.previewId,revision:restored.revision});
  await ok('preview',{mode:'ground'});
  const refreshed=await idle();
  assert.notEqual(refreshed.previewId,ground.previewId);
  assert.notEqual((await ok('switch-mode',{mode:'sla'})).previewId,online.previewId);
  assert.deepEqual(reads,['ground','sla','ground','sla']);
  mismatch=true;
  await ok('preview',{mode:'sla'});
  const failed=await idle();
  assert.match(failed.error,/account or session changed/);
  assert.equal(failed.rows.length,0);
  assert.equal((await ok('switch-mode',{mode:'ground'})).previewId,'');
  mismatch=false;
  gate=Promise.withResolvers();
  await ok('preview',{mode:'ground'});
  for(let i=0;i<100 && reads.length<8;i++)await new Promise(r=>setImmediate(r));
  assert.equal(reads.length,8);
  assert.equal((await send('switch-mode',{mode:'sla'})).ok,false);
  await ok('stop');gate.resolve();
  const stopped=await idle();
  assert.equal(stopped.phase,'stopped');
  assert.equal(stopped.previewId,'');
  assert.equal((await ok('switch-mode',{mode:'sla'})).rows.length,0);

  // A persistent network fault may restart the pair once, never publish a
  // partial queue, and never reach the submit path.
  reads.length=0;
  t.mock.method(Site.prototype,'queue',async function(mode,finish,preview){
    assert.equal(preview,true);
    reads.push(mode);
    if(mode==='sla') throw Object.assign(Error('still offline'),{code:'TV_NETWORK_LOSS'});
    return fakes.ground.queue();
  });
  await ok('preview',{mode:'ground'});
  await new Promise(resolve=>setTimeout(resolve,1700));
  const disconnected=await idle();
  assert.deepEqual(reads,['ground','sla','ground','sla']);
  assert.equal(disconnected.error,'still offline');
  assert.equal(disconnected.previewId,'');
  assert.equal(disconnected.rows.length,0);
  assert.equal((await ok('switch-mode',{mode:'sla'})).rows.length,0);
  assert.equal(fakes.ground.clicks+fakes.sla.clicks,0);
});

test('desktop History CSV preserves exact identity, Eastern time and uncertain receipts', async t => {
  const {Journal,readImport,blocked} = await import('./eta/lib/journal.js');
  const {exportHistory} = await import('./eta/lib/history-csv.js');
  const {demoState} = await import('./eta/lib/demo.js');
  const {NOW} = await import('./eta_tests/fixtures.mjs');
  t.mock.method(Date,'now',() => NOW);
  const source = new Journal(':memory:'), restored = new Journal(':memory:');
  t.after(()=>{source.db.close();restored.db.close();});
  for (const mode of ['ground','sla']) {
    const {plan} = (await demoState(mode)).rows.find(r => r.plan && !blocked(source.all(),r.plan));
    assert.ok(await source.reserve(plan));
    await source.record(plan.operation_key,'uncertain',"'Awaiting verification",{
      observed_comment:'First line, "quoted"\nSecond line',verificationPending:true
    });
    const row = source.read(plan.operation_key);
    source.write({...row,reason:'  =literal',comment:"'@literal"});
  }
  const original=source.all(), csv=exportHistory(original);
  const rows=await readImport(csv,'history.csv');
  assert.deepEqual(rows,original);
  assert.equal(await restored.import(rows),2);
  assert.equal(await restored.import(rows),0);
  for (const record of restored.all()) assert.ok(blocked(restored.all(),record.before));
  await assert.rejects(readImport(csv.replace('"uncertain"','"saved"'),'changed.csv'),/do not match/);
  await assert.rejects(readImport('Order,Source snapshot','old.csv'),/JSON history/);
});
