const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {EventEmitter}=require('node:events');
const {createSearchFix}=require('../searchfix.cjs');
const {store,geminiBudget,defaults,usage}=require('../extractor/searchfix/storage.cjs');
const workspace=t=>{
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),'tv-searchfix-test-'));
  t.after(()=>fs.rmSync(folder,{recursive:true,force:true}));
  return folder;
};
const secret=Buffer.alloc(32,8).toString('base64');

test('Gemini reservations survive restart, throttle RPM/TPM, respect daily budget and reuse identical input',async t=>{
  const {client}=await import('../extractor/searchfix/services/gemini.service.js');
  const folder=workspace(t);
  const db=store(folder,secret);
  let now=Date.parse('2026-12-14T07:30Z'),calls=0;
  const config={key:'fake',order:'12',rpm:5,tpm:2000,rpd:4};
  const send=async(url,options)=>{
    calls++;
    assert.equal(url,'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent');
    assert.equal(options.headers['x-goog-api-key'],'fake');
    assert.equal(usage(db.read('usage'),now).rpd,calls);
    return Response.json({candidates:[{finishReason:'STOP',content:{parts:[{text:'{"ok":true}'}]}}],usageMetadata:{promptTokenCount:1200}});
  };
  const options={db,config,now:()=>now,send,progress(){},check(){},wait:async ms=>{now+=ms;}};
  const api=client(options);
  await api.generateJSON('system','prompt');
  const start=now;
  const restarted=client({...options,db:store(folder,secret)});
  assert.deepEqual(await restarted.generateJSON('system','prompt'),{ok:true});
  assert.equal(calls,1);
  await restarted.generateJSON('system','next');
  assert.ok(now-start>=61000);
  config.order='13';
  await restarted.generateJSON('system','next');
  await assert.rejects(restarted.generateJSON('system','more'),/Daily/);
  assert.equal(calls,3);
  assert.equal(usage(db.read('usage'),Date.parse('2026-12-14T08:01Z')).rpd,0);
  assert.equal(usage(db.read('usage'),Date.parse('2026-12-14T07:59Z')).rpd,3);
});

test('a 429 cools down, never changes models, and stops after bounded attempts',async t=>{
  const {client}=await import('../extractor/searchfix/services/gemini.service.js');
  const db=store(workspace(t),secret);
  const at=[];let time=Date.now();
  const api=client({db,config:defaults,now:()=>time,wait:async ms=>{time+=ms;},progress(){},check(){},
    send:async()=>{at.push(time);return Response.json({error:{}},{status:429,headers:{'Retry-After':'90'}});}});
  await assert.rejects(api.generateJSON('test','test'),e=>e.pause);
  assert.equal(at.length,3);
  assert.ok(at[1]-at[0]>=90000 && at[2]-at[1]>=130000);
  assert.equal(db.read('usage').rpd,3);
});

test('SearchFix accepts standard and dotted Gemini keys, preserves saved keys and rejects unsafe pastes',t=>{
  const folder=workspace(t);
  const safeStorage={isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s),decryptString:b=>b.toString()};
  const options={folder,settings:()=>({username:'tester'}),safeStorage,workerRoot:path.resolve(__dirname,'../extractor/searchfix')};
  const app=createSearchFix(options);
  const save=key=>app.handle('save',{...defaults,key});
  assert.equal(Object.hasOwn(app.handle('state').watch,'headless'),false);
  assert.throws(()=>save(''),/complete Gemini API key/);
  const dotted='AQ.TEST_ONLY.'+'aB0_-'.repeat(70);
  for (const key of ['AIza'+'X'.repeat(35),'AQ.'+'a'.repeat(50),dotted]) {
    const state=save(' \t'+key+'\n');
    assert.equal(state.hasKey,true);
    assert.equal(JSON.stringify(state).includes(key),false);
  }
  for (const invalid of [null,'short','x'.repeat(4097),dotted+' x',dotted+'\r\nInjected: bad',
    '"'+dotted+'"','GEMINI_API_KEY='+dotted,dotted+'\u200b']) {
    assert.throws(()=>save(invalid),err=>/key/.test(err.message) && !err.message.includes(dotted));
  }
  assert.equal(createSearchFix(options).handle('save',{...defaults,key:''}).hasKey,true);
  assert.equal(app.handle('save',{...defaults,clear:true}).hasKey,false);
});

test('SearchFix tests an entered Gemini key with a metadata request and no local changes',async t=>{
  const folder=path.join(workspace(t),'unused');
  const key='AQ.connection-test-fixture';
  let calls=0, respond;
  const app=createSearchFix({folder,workerRoot:path.resolve(__dirname,'../extractor/searchfix'),
    launch:()=>assert.fail('A key check must not start a SearchFix run'),
    sendGeminiCheck:async (url,options)=>{
      calls++;
      assert.equal(url,'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite');
      assert.equal(options.method,'GET');
      assert.equal(options.redirect,'error');
      assert.deepEqual(options.headers,{'x-goog-api-key':key});
      assert.equal(options.body,undefined);
      assert.ok(options.signal instanceof AbortSignal);
      return respond();
    }});
  const check=()=>app.handle('test-key',{key:' '+key+' '});
  await assert.rejects(app.handle('test-key',{key:'short'}),/complete Gemini API key/);
  assert.equal(calls,0);
  respond=()=>Response.json({name:'models/gemini-3.5-flash-lite',supportedGenerationMethods:['generateContent']});
  await check();
  for(const [status,reason,message] of [
    [400,'API_KEY_INVALID',/rejected this API key/],
    [401,'',/rejected this API key/],
    [403,'API_KEY_SERVICE_BLOCKED',/project permissions/],
    [404,'',/Check model access/],
    [429,'',/rate-limited/],
    [503,'',/temporarily unavailable/]
  ]) {
    respond=()=>Response.json({error:{message:key,details:[{reason}]}},{status});
    await assert.rejects(check(),error=>message.test(error.message) && !error.message.includes(key));
  }
  respond=()=>{throw new Error(key);};
  await assert.rejects(check(),error=>/Could not reach Gemini/.test(error.message) && !error.message.includes(key));
  respond=()=>{throw new DOMException('asynchronous timeout','TimeoutError');};
  await assert.rejects(check(),/connection check timed out/);
  assert.equal(calls,9);
  assert.equal(fs.existsSync(folder),false);
});

test('isolated desktop bridge encrypts the key and results, prevents overlapping runs and resumes pending orders',async t=>{
  const folder=workspace(t);
  const safeStorage={isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s),decryptString:b=>b.toString()};
  let payload,child;
  const options={folder,settings:()=>({username:'tester',password:'mock',browserPath:process.execPath}),
    safeStorage,workerRoot:path.resolve(__dirname,'../extractor/searchfix'),
    launch:()=>{child=new EventEmitter();child.send=data=>{payload=data;};return child;}};
  const app=createSearchFix(options);
  const key='AQ.TEST_ONLY.'+'aB0_-'.repeat(70);
  const state=app.handle('save',{key:' '+key+' ',...defaults});
  assert.equal(state.hasKey,true);
  assert.ok(!JSON.stringify(state).includes(key));
  assert.throws(()=>app.handle('save',{rpm:Infinity}),/RPM/);
  const id=app.handle('start').active;
  assert.equal(payload.config.key,undefined);
  const scanPayload=payload;
  child.emit('message',{type:'analysis-key'});
  assert.equal(payload.key,key);
  payload=scanPayload;
  assert.throws(()=>app.handle('start'),/current SearchFix/);
  const db=store(payload.folder,payload.secret);
  const run=db.read('run-'+id);
  run.orders=['a','b'].map(id=>({id,status:'QUEUED',url:'https://example.invalid/'+id}));
  run.scanned=true;
  const {processQueue}=await import('../extractor/searchfix/worker.js');
  const processed=[];
  const args={db,run,portal:{cleanup(){}},config:{},save:()=>db.write('run-'+id,run),progress(){},check(){},
    analyzeOrder:async(_,task)=>{
      if(task.id==='b' && processed.length===1) throw Object.assign(Error('pause'),{pause:true});
      processed.push(task.id);
      return {status:'DISPUTED',reason:'synthetic confidential text'};
    }};
  await assert.rejects(processQueue(args),/pause/);
  child.emit('close',1);
  const restarted=createSearchFix(options);
  const restored=restarted.handle('state');
  assert.equal(restored.current.state,'paused');
  assert.ok(!JSON.stringify(restored).includes('example.invalid'));
  restarted.handle('resume',{id});
  await processQueue({...args,run:db.read('run-'+id),analyzeOrder:async(_,task)=>{processed.push(task.id);return {status:'ACCEPTED'};}});
  assert.deepEqual(processed,['a','b']);
  assert.equal(restarted.handle('details',{id,index:0}).status,'DISPUTED');
  for(const file of fs.readdirSync(payload.folder)){
    const bytes=fs.readFileSync(path.join(payload.folder,file));
    assert.ok(!bytes.includes('synthetic'));
  }
});

test('real PDF chunking and comment to evidence to decision preserve page references',async()=>{
  const {analyze}=await import('../extractor/searchfix/analysis.js');
  const {geminiService}=await import('../extractor/searchfix/services/gemini.service.js');
  const {PDFDocument}=require('../extractor/node_modules/pdf-lib');
  const doc=await PDFDocument.create();
  doc.addPage().drawText('Tax due is 20',{x:40,y:500});
  const bytes=Buffer.from(await doc.save());
  const comments=[{date:'2026-12-14',time:'08:30',text:'Check the tax amount',author:'Outsource'}];
  const portal={open:async()=>({comments}),unchanged(){},files:[],manifestVerified:true,
    documents:async()=>({uploaded:[{fileName:'tax.pdf',fileType:'TAX',bytes}],failed:[]})};
  geminiService.generateJSON=async(_,prompt,stage)=>stage==='documents'?{decision:'DISPUTED',supportingIds:['E1'],reason:'Tax matches',
    pageChecks:[{id:'E1',page:1,quotedText:'20'}]}:
    {selectedRole:'CLIENT',selectedCommentId:'C1',roleReason:'Client',selectionReason:'Latest',contextCommentIds:[],disposition:'ANALYZE',
      issues:[{issueType:'TAX_DISCREPANCY',claim:comments[0].text,requiredDocuments:['TAX']}]};
  geminiService.generateContentWithFiles=async(_,prompt,parts)=>{
    assert.equal(parts[1].inlineData.mimeType,'application/pdf');
    return {evidence:[{document:'tax.pdf',page:1,quotedText:'20',finding:'Tax due is 20'}]};
  };
  const result=await analyze(portal,{},()=>{},()=>{});
  assert.equal(result.status,'DISPUTED');
  assert.equal(result.issues[0].evidence[0].page,1);
  portal.documents=async()=>({uploaded:[],failed:['tax.pdf']});
  assert.equal((await analyze(portal,{},()=>{},()=>{})).status,'REVIEW_REQUIRED');
});

test('count and generation share one rolling budget and the count survives a pause',async t=>{
  const {client}=await import('../extractor/searchfix/services/gemini.service.js');
  const db=store(workspace(t),secret);
  const calls=[];
  let time=Date.now();
  const options={db,config:{...defaults,tpm:1000},now:()=>time,wait:async ms=>{time+=ms;},progress(){},check(){},
    send:async url=>{
      calls.push(url.split(':').at(-1));
      return url.endsWith(':countTokens')?Response.json({totalTokens:10000}):
        Response.json({candidates:[{finishReason:'STOP',content:{parts:[{text:'{"evidence":[]}'}]}}]});
    }};
  const request=()=>client(options).generateContentWithFiles('system','prompt',[{inlineData:{mimeType:'application/pdf',data:'Zg=='}}],1);
  await assert.rejects(request(),/token budget/);
  assert.deepEqual(calls,['countTokens']);
  options.config.tpm=150000;
  await request();
  assert.deepEqual(calls,['countTokens','generateContent']);
  assert.equal(db.read('usage').rpd,2);
  assert.ok(usage(db.read('usage'),time).tpm>=11000);
});

test('auto trigger checks on launch, never overlaps, skips restored results and requests a saved key only for new work',async t=>{
  const {planCheck,saveOrderComments}=await import('../extractor/searchfix/worker.js');
  const folder=workspace(t);
  const safeStorage={isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s),decryptString:b=>b.toString()};
  const timers=new Set(),jobs=[],changes=[];
  let now=Date.parse('2026-12-14T09:00Z');
  const options={folder,settings:()=>({username:'tester',password:'mock',browserPath:process.execPath}),
    safeStorage,workerRoot:path.resolve(__dirname,'../extractor/searchfix'),clock:()=>now,
    after:(fn,wait)=>{const timer={fn,wait};timers.add(timer);return timer;},cancel:timer=>timers.delete(timer),
    notify:badge=>changes.push(badge),
    launch:()=>{const child=new EventEmitter();child.sent=[];child.send=value=>child.sent.push(value);jobs.push(child);return child;}};
  function tick(delay) {
    assert.equal(timers.size,1);
    const [timer]=timers;
    assert.equal(timer.wait,delay);
    timers.delete(timer);
    now+=delay;
    timer.fn();
    assert.equal(timers.size,0);
    return jobs.at(-1);
  }
  function finish(child,tasks,key) {
    const [input]=child.sent;
    assert.equal(input.config.key,undefined);
    const db=store(input.folder,input.secret);
    const run=db.read('run-'+input.id);
    const {orders,scan,activeIds,commentOrders}=planCheck(tasks,input.known,input.canAnalyze,now);
    Object.assign(run,{orders,scanned:true,scan,day:'2026-12-14'});
    db.write('run-'+run.id,run);
    child.emit('message',{type:'scan',scan,activeIds});
    const commentIndex=new Map(db.read('comment-index',[]));
    for(const task of commentOrders) {
      const snapshot={commentsVisible:true,comments:[
        {author:'Service User',date:'2026-12-14',time:'11:00:00',text:'TV Auto Suspend'},
        {author:'Client',date:'2026-12-14',time:'10:00:00',text:'Check '+task.orderNumber+' '+task.id}
      ]};
      if(saveOrderComments(db,commentIndex,task,snapshot)) child.emit('message','comments');
    }
    if(orders.length && key) {
      child.emit('message',{type:'analysis-key'});
      assert.equal(child.sent.at(-1).key,key);
      for (const [index,row] of orders.entries()) {
        row.status='ACCEPTED';
        row.record='result-'+run.id+'-'+index;
        db.write(row.record,{status:'ACCEPTED',reason:row.orderNumber});
      }
    } else assert.equal(child.sent.length,1);
    run.state=orders.length&&!key?'paused':'complete';
    run.message=run.state;
    db.write('run-'+run.id,run);
    child.emit('close',0);
    return run;
  }
  const a={id:'abc',orderNumber:'ONE',arrivalTime:'8:42 am',url:'https://example.invalid/one'};
  const b={id:'other',orderNumber:'TWO',url:'https://example.invalid/two'};
  const key='AQ.TEST_ONLY.'+'x'.repeat(40);
  const first=createSearchFix(options);
  first.activate();
  assert.equal(timers.size,0);
  first.handle('save',{key,rpm:2});
  first.handle('watch',{minutes:9,enabled:true});
  first.stop();
  const savedAccount=path.join(folder,require('../extractor/searchfix/storage.cjs').digest('tester'));
  const savedKey=fs.readFileSync(path.join(folder,'searchfix.key'),'utf8');
  const savedStore=store(savedAccount,savedKey);
  savedStore.write('config',{...savedStore.read('config'),headless:true});
  const app=createSearchFix(options);
  app.activate();
  const initial=tick(0);
  assert.equal(Object.hasOwn(initial.sent[0].settings,'headless'),false);
  assert.equal(app.handle('state').watch.minutes,9);
  assert.equal(initial.sent[0].config.rpm,2);
  assert.throws(()=>app.handle('start'),/Wait/);
  const old=finish(initial,[a,a],key);
  assert.equal(old.orders.length,1);
  assert.equal(app.handle('badge').unread,1);
  app.handle('seen');
  assert.equal(changes.at(-1).unread,0);
  app.stop();
  const restart=createSearchFix(options);
  restart.activate();
  const restored=restart.handle('state');
  assert.equal(restored.history[0].arrivalTime,'8:42 am');
  assert.equal(restored.history[0].commentPreview,'Check ONE abc');
  assert.equal(restored.history[0].commentCount,2);
  assert.deepEqual(restart.handle('comments',{id:old.id,index:0}).comments.map(c=>c.text),['TV Auto Suspend','Check ONE abc']);
  assert.equal(restart.handle('state',{since:restored.version}).history,undefined);
  assert.ok(!JSON.stringify(restored).includes(key));
  assert.equal(finish(tick(0),[{...a,id:'ABC'}],key).orders.length,0);
  assert.equal(restart.handle('state').history[0].commentPreview,'Check ONE ABC');
  assert.equal(restart.handle('comments',{id:old.id,index:0}).comments[1].text,'Check ONE ABC');
  assert.equal(restart.handle('state').runs.length,1);
  assert.equal(restart.handle('badge').unread,0);
  const mixed=finish(tick(9*60000),[a,b],key);
  assert.deepEqual(mixed.orders.map(row=>row.id),['other']);
  assert.equal(restart.handle('state').lastCheck.skipped,1);
  assert.equal(restart.handle('badge').unread,1);
  assert.equal(restart.handle('state').history.length,2);
  assert.equal(restart.handle('details',{id:old.id,index:0}).reason,'ONE');
  const replacement=key+'2';
  restart.handle('save',{key:replacement});
  restart.handle('watch',{minutes:4,enabled:true});
  finish(tick(4*60000),[{...a,id:'third'}],replacement);
  restart.handle('watch',{minutes:10,enabled:false});
  restart.activate();
  assert.equal(timers.size,0);
  restart.handle('save',{clear:true});
  restart.handle('watch',{minutes:10,enabled:true});
  const lookup=tick(0);
  assert.equal(lookup.sent[0].canAnalyze,false);
  const newTask={...b,id:'pending'};
  const checkedWithoutKey=finish(lookup,[newTask],null);
  assert.equal(checkedWithoutKey.orders.length,1);
  assert.equal(restart.handle('comments',{id:checkedWithoutKey.id,index:0}).comments[1].text,'Check TWO pending');
  assert.equal(finish(tick(600000),[newTask],null).orders.length,0);
  restart.handle('save',{key});
  const pending=finish(tick(0),[newTask],key);
  assert.equal(pending.orders.length,1);
  assert.equal(pending.scan.added,0);
  assert.equal(restart.handle('state').history.length,4);
});

test('replacing an exhausted key retries every active queued order using the saved replacement',async t=>{
  const {planCheck,processQueue}=await import('../extractor/searchfix/worker.js');
  const {client}=await import('../extractor/searchfix/services/gemini.service.js');
  const folder=workspace(t);
  const oldKey='synthetic-gemini-key-first',newKey='synthetic-gemini-key-replacement';
  let now=Date.parse('2026-12-16T10:00:00Z'),timer,child;
  const app=createSearchFix({folder,clock:()=>now,settings:()=>({username:'tester',password:'fixture',browserPath:process.execPath}),
    safeStorage:{isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s),decryptString:b=>b.toString()},
    workerRoot:path.resolve(__dirname,'../extractor/searchfix'),
    after(fn,wait){return timer={fn,wait};},cancel(){timer=null;},
    launch(){child=new EventEmitter();child.sent=[];child.send=data=>child.sent.push(data);return child;}});
  t.after(()=>app.stop());
  const rows=['done','pending-1','pending-2'].map(id=>({id,orderNumber:id,url:'https://example.invalid/'+id}));
  function scan() {
    const input=child.sent[0];
    const db=store(input.folder,input.secret);
    const run=db.read('run-'+input.id);
    const plan=planCheck(rows,input.known,input.canAnalyze,now,false,run.id);
    Object.assign(run,{orders:plan.orders,scanned:true,scan:plan.scan});
    db.write('run-'+run.id,run);
    child.emit('message',{type:'scan',scan:plan.scan,activeIds:plan.activeIds});
    return {db,run,input};
  }
  function finish(db,run,state='complete') {
    Object.assign(run,{state,message:state,finished:now});
    db.write('run-'+run.id,run);
    child.emit('close',0);
  }
  app.handle('save',{key:oldKey});
  const secret=fs.readFileSync(path.join(folder,'searchfix.key'),'utf8');
  const legacy=store(folder,secret);
  legacy.write('usage',{...usage(null,now),rpd:80});
  assert.equal(app.handle('state').usage.rpd,0);
  app.handle('start');
  const initial=scan();
  const done=initial.run.orders[0];
  Object.assign(done,{record:'result-'+initial.run.id+'-0',status:'ACCEPTED'});
  initial.db.write(done.record,{status:'ACCEPTED'});
  finish(initial.db,initial.run,'paused');
  const used={...usage(null,now),rpd:80,blocked:now+3600000,
    models:{'gemini-3.5-flash-lite':{blocked:now+3600000,kind:'quota'}}};
  geminiBudget(folder,secret,oldKey).write('usage',used);

  app.handle('start');
  const waiting=scan();
  assert.equal(waiting.input.canAnalyze,false);
  assert.equal(waiting.run.orders.length,0);
  assert.equal(waiting.run.scan.pending,2);
  finish(waiting.db,waiting.run);
  const held=app.handle('state');
  assert.equal(held.current.analysisWaiting,true);
  assert.match(held.current.message,/2 orders awaiting analysis.*Daily safety limit reached/);
  assert.ok(held.warning.includes('Daily safety limit'));
  assert.equal(held.history.filter(row=>row.status==='QUEUED').length,2);
  assert.equal(app.handle('save',{key:oldKey}).usage.rpd,80);
  assert.equal(timer.wait,15*60000);

  const changed=app.handle('save',{key:' '+newKey+' '});
  assert.equal(changed.usage.rpd,0);
  assert.equal(timer.wait,0);
  app.handle('start');
  assert.equal(timer,null);
  const ready=scan();
  assert.equal(ready.input.canAnalyze,true);
  assert.equal(ready.run.scan.added,0);
  assert.deepEqual(ready.run.orders.map(row=>row.id),['pending-1','pending-2']);
  assert.equal(ready.input.config.key,undefined);
  child.emit('message',{type:'analysis-key'});
  const {key}=child.sent.at(-1);
  assert.equal(key,newKey);
  const config={...ready.input.config,key};
  const budget=geminiBudget(folder,secret,key);
  const seen=[];
  const api=client({db:ready.db,budget,config,now:()=>now,wait:async delay=>{now+=delay;},check(){},progress(){},
    send:async(_url,options)=>{
      assert.equal(options.headers['x-goog-api-key'],newKey);
      seen.push(config.order);
      return Response.json({candidates:[{finishReason:'STOP',content:{parts:[{text:'{"decision":"DISPUTED"}'}]}}]});
    }});
  await processQueue({...ready,config,portal:{async cleanup(){}},check(){},progress(){},save(){},async analyzeOrder(){
    return {status:(await api.generateJSON('fixture system','fixture comment')).decision};
  }});
  finish(ready.db,ready.run);
  assert.deepEqual(seen,['pending-1','pending-2']);
  assert.deepEqual(app.handle('state').history.map(row=>row.status).sort(),['ACCEPTED','DISPUTED','DISPUTED']);
  assert.equal(app.handle('state').usage.rpd,2);
  assert.equal(app.handle('save',{key:oldKey}).usage.rpd,80);
  assert.equal(legacy.read('usage').rpd,80);
});

test('Gemini key rejection gives actionable advice without exposing the key or retrying',async t=>{
  const {client}=await import('../extractor/searchfix/services/gemini.service.js');
  const db=store(workspace(t),secret);
  const key='AQ.TEST_ONLY.'+'x'.repeat(40);
  let calls=0;
  const api=client({db,config:{...defaults,key},progress(){},check(){},send:async()=>{
    calls++;
    return Response.json({error:{message:'Invalid API key '+key}},{status:400});
  }});
  await assert.rejects(api.generateJSON('system','prompt'),e=>e.pause && e.keyRejected &&
    e.message.includes('Gemini settings') && !e.message.includes(key));
  assert.equal(calls,1);
});

test('a missing typed report is saved for review and the next order is still processed',async t=>{
  const {processQueue}=await import('../extractor/searchfix/worker.js');
  const {analyze}=await import('../extractor/searchfix/analysis.js');
  const {geminiService}=await import('../extractor/searchfix/services/gemini.service.js');
  const db=store(workspace(t),secret);
  const run={id:'1234567890000',orders:['a','b'].map(id=>({id,status:'QUEUED',url:'https://example.invalid/'+id}))};
  const comments=[{date:'2026-12-14',time:'08:30',text:'Check typed report vesting',author:'Client'}];
  const portal={open:async()=>({comments}),unchanged(){},files:[],manifestVerified:true,cleanup(){},
    documents:async()=>({uploaded:[],failed:['Typed Report unavailable in attachments and the Typing Module']})};
  geminiService.generateJSON=async()=>({selectedRole:'CLIENT',selectedCommentId:'C1',roleReason:'Client',selectionReason:'Latest',
    contextCommentIds:[],disposition:'ANALYZE',issues:[{issueType:'VESTING_DISCREPANCY',claim:comments[0].text,requiredDocuments:['TYPED_REPORT']}]});
  await processQueue({run,portal,config:{},db,save(){},progress(){},check(){},
    analyzeOrder:(p,task,...rest)=>task.id==='a'?analyze(p,task,...rest):{status:'ACCEPTED'}});
  assert.deepEqual(run.orders.map(o=>o.status),['REVIEW_REQUIRED','ACCEPTED']);
  assert.match(run.orders[0].reason,/Typed Report unavailable/);
});

test('manual recheck targets one verified Needs review row, retaining the first result and automatic deduplication',async t=>{
  const folder=workspace(t);
  const safeStorage={isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s),decryptString:b=>b.toString()};
  let child,input;
  const app=createSearchFix({folder,settings:()=>({username:'one',password:'mock',browserPath:process.execPath}),
    safeStorage,workerRoot:path.resolve(__dirname,'../extractor/searchfix'),
    launch(){child=new EventEmitter();child.send=data=>{input=data;};return child;}});
  app.handle('save',{key:'synthetic-key-for-order-recheck'});
  const id=app.handle('start').active;
  const db=store(input.folder,input.secret);
  const run=db.read('run-'+id);
  run.scanned=true;
  run.state='complete';
  run.orders=['REVIEW_REQUIRED','IGNORED'].map((status,i)=>({
    id:'item'+i,url:'https://tv.datatracetitle.com/OrderOverview.aspx?PublicOrderId=item'+i,
    orderNumber:'NUMBER-'+i,status,record:'result-'+id+'-'+i,firstSeen:1234567890000
  }));
  db.write(run.orders[0].record,{status:'REVIEW_REQUIRED',reason:'Original assessment'});
  db.write('run-'+id,run);
  child.emit('close',0);
  assert.throws(()=>app.handle('recheck',{id,index:1}),/Needs review/);
  const next=app.handle('recheck',{id,index:0,url:'https://example.invalid/'});
  const retry=db.read('run-'+next.active);
  assert.equal(retry.scanned,true);
  assert.equal(retry.orders.length,1);
  assert.equal(retry.orders[0].url,run.orders[0].url);
  assert.equal(retry.orders[0].status,'QUEUED');
  assert.equal(retry.orders[0].record,undefined);
  assert.deepEqual(input.known,[]);
  retry.state='complete';
  Object.assign(retry.orders[0],{record:'result-'+retry.id+'-0',status:'ACCEPTED'});
  db.write('run-'+retry.id,retry);
  child.emit('close',0);
  assert.equal(app.handle('details',{id,index:0}).reason,'Original assessment');
  assert.equal(app.handle('state').history.find(o=>o.id==='item0').status,'ACCEPTED');
  assert.throws(()=>app.handle('recheck',{id,index:0}),/Needs review/);
  app.handle('start');
  assert.equal(new Map(input.known).get('item0').ready,true);
});

test('a blocked report skips Gemini for that claim while a separate supported issue still gets a decision',async()=>{
  const {analyze}=await import('../extractor/searchfix/analysis.js');
  const {geminiService}=await import('../extractor/searchfix/services/gemini.service.js');
  const comments=[{date:'2026-12-14',time:'08:30',text:'Check vesting and a tax issue',author:'Client'}];
  const {PDFDocument}=require('../extractor/node_modules/pdf-lib');
  const doc=await PDFDocument.create();
  doc.addPage().drawText('Tax due is 20',{x:40,y:500});
  const bytes=Buffer.from(await doc.save());
  const calls=[];
  const portal={open:async()=>({comments}),unchanged(){},files:[],manifestVerified:true,
    documents:async()=>({uploaded:[{fileName:'tax.pdf',fileType:'TAX',bytes},{fileName:'Typing Assistant text',fileType:'TA',inlineText:'fixture notes'}],
      failed:['Typed Report blocked (HTTP 403)']})};
  geminiService.generateJSON=async(_,prompt,stage)=>{
    if(stage==='documents'){calls.push('decide');return {decision:'ACCEPTED',supportingIds:['E1'],reason:'Mismatch',
      pageChecks:[{id:'E1',page:1,quotedText:'20'}]};}
    calls.push('claim');
    return {selectedRole:'CLIENT',selectedCommentId:'C1',roleReason:'Client',selectionReason:'Latest',contextCommentIds:[],disposition:'ANALYZE',
      issues:[{issueType:'VESTING_DISCREPANCY',claim:'Check vesting',requiredDocuments:['TYPED_REPORT']},
        {issueType:'TAX_DISCREPANCY',claim:'Check tax',requiredDocuments:['TAX']}]};
  };
  geminiService.generateContentWithFiles=async(_,prompt,parts)=>{
    calls.push('evidence');
    assert.equal(parts[1].inlineData.mimeType,'application/pdf');
    return {evidence:[{document:'tax.pdf',page:1,quotedText:'20',finding:'Tax due is 20'}]};
  };
  const result=await analyze(portal,{},()=>{},()=>{});
  assert.deepEqual(calls,['claim','evidence','decide']);
  assert.equal(result.status,'REVIEW_REQUIRED');
  assert.equal(result.issues[1].decision,'ACCEPTED');
  assert.match(result.issues[0].reason,/Could not obtain.*Typed Report/);
});

test('a plat attachment page-count claim uses the map even if the classifier asks for the blocked Typed Report',async t=>{
  const {analyze}=await import('../extractor/searchfix/analysis.js');
  const {documentSelectionService}=await import('../extractor/searchfix/services/documentSelection.service.js');
  const {geminiService}=await import('../extractor/searchfix/services/gemini.service.js');
  const {PDFDocument}=require('../extractor/node_modules/pdf-lib');
  const mapIssue={issueType:'PLAT_MAP_DISCREPANCY',
    claim:'Plat map copy shows sheet 1 of 2 but only one page was provided.',
    requiredDocuments:['MAP','SEARCH_PACKAGE','TYPED_REPORT','TA']};
  const reportIssue={issueType:'REPORT_COMMENT_DISCREPANCY',claim:'Check the unsupported alias in the Typed Report.',
    requiredDocuments:['SEARCH_PACKAGE','TYPED_REPORT','TA']};
  const comments=[{date:'2026-12-15',time:'09:30',text:mapIssue.claim+' '+reportIssue.claim,author:'Client'}];
  const files=[{name:'Plat Map.pdf'},{name:'Search Package.pdf'}];
  const pdf=async text=>{
    const doc=await PDFDocument.create();
    doc.addPage().drawText(text);
    return Buffer.from(await doc.save());
  };
  const mapBytes=await pdf('SHEET 1 OF 2');
  const packageBytes=await pdf('Reference: Plat Book 5');
  const portal={open:async()=>({comments}),unchanged(){},files,manifestVerified:true,
    documents:async issues=>{
      assert.deepEqual(issues.map(issue=>issue.requiredDocuments),[
        ['MAP','SEARCH_PACKAGE'],['SEARCH_PACKAGE','TYPED_REPORT']]);
      return {uploaded:[
        {fileName:'Plat Map.pdf',fileType:'MAP',bytes:mapBytes},
        {fileName:'Search Package.pdf',fileType:'SEARCH_PACKAGE',bytes:packageBytes},
        {fileName:'Typing Assistant text',fileType:'TA',inlineText:'Draft notes only.'}
      ],failed:['Typed Report · TitleVision denied access to the Typing Module (HTTP 403).']};
    }};
  const previousMethods={...geminiService};
  t.after(()=>{
    for(const key of ['generateJSON','generateContentWithFiles']) delete geminiService[key];
    Object.assign(geminiService,previousMethods);
  });
  geminiService.generateJSON=async(_,prompt,stage)=>{
    if(stage==='documents'){
      const {issueType,requiredDocuments,evidence}=JSON.parse(prompt);
      assert.equal(issueType,'PLAT_MAP_DISCREPANCY');
      assert.deepEqual(requiredDocuments,['MAP','SEARCH_PACKAGE']);
      assert.equal(evidence[0].sourcePageCount,1);
      return {decision:'ACCEPTED',supportingIds:['E1','E2'],reason:'The attached PDF has one page labeled sheet 1 of 2.',
        pageChecks:[{id:'E1',page:1,quotedText:'SHEET 1 OF 2'},{id:'E2',page:1,quotedText:'Plat Book 5'}]};
    }
    return {selectedRole:'CLIENT',selectedCommentId:'C1',roleReason:'Client',selectionReason:'Latest',
      contextCommentIds:[],disposition:'ANALYZE',issues:[mapIssue,reportIssue]};
  };
  geminiService.generateContentWithFiles=async(_,prompt,parts)=>{
    assert.match(prompt,/PLAT_MAP_DISCREPANCY/);
    assert.equal(parts.length,4);
    assert.match(parts[0].text,/original PDF contains 1 pages/);
    assert.match(parts[2].text,/Search Package\.pdf/);
    return {evidence:[
      {document:'Plat Map.pdf',page:1,quotedText:'SHEET 1 OF 2',finding:'The supplied sheet is labeled SHEET 1 OF 2.'},
      {document:'Search Package.pdf',page:1,quotedText:'Plat Book 5',finding:'This page references the plat.'}
    ]};
  };
  const result=await analyze(portal,{},()=>{},()=>{});
  assert.equal(result.status,'REVIEW_REQUIRED');
  assert.deepEqual(result.issues.map(issue=>issue.decision),['ACCEPTED','REVIEW_REQUIRED']);
  assert.equal(result.issues[0].evidence[0].page,1);
  assert.match(result.issues[1].reason,/Typed Report/);
  assert.match(result.reason,/403/);

  const comparingReport={...mapIssue,claim:mapIssue.claim+' Check the legal description in the Typed Report.'};
  const vmClaim={...mapIssue,requiredDocuments:['MAP','VENDOR_MANAGEMENT','TYPED_REPORT']};
  const [standalone,reportComparison,vendorComparison]=documentSelectionService.selectRequiredDocuments(
    [mapIssue,comparingReport,vmClaim],[files[0]]);
  assert.deepEqual(standalone.requiredDocuments,['MAP']);
  assert.ok(reportComparison.requiredDocuments.includes('TYPED_REPORT'));
  assert.ok(vendorComparison.requiredDocuments.includes('VENDOR_MANAGEMENT'));
});

test('an approved local Typed Report is read only, used for its one issue and skips remote module retrieval',async()=>{
  const {Portal,localTypedReport}=await import('../extractor/searchfix/portal.js');
  const doc=path.join(__dirname,'fixtures','typed-report.docx');
  const original=fs.readFileSync(doc);
  const portal=new Portal({},()=>{},()=>{},doc);
  portal.files=[];
  portal.support=()=>assert.fail('Should not open the module');
  const {uploaded,failed}=await portal.documents([{requiredDocuments:['TYPED_REPORT']}]);
  assert.equal(failed.length,0);
  assert.equal(uploaded[0].format,'docx');
  assert.equal(uploaded[0].fileType,'TYPED_REPORT');
  assert.ok(!JSON.stringify(uploaded).includes(doc));
  assert.deepEqual(fs.readFileSync(doc),original);
  await assert.rejects(localTypedReport(__filename),/Word or PDF/);
});

test('fresh Gemini answers are isolated per manual run and resume still respects shared limits',async t=>{
  const {client}=await import('../extractor/searchfix/services/gemini.service.js');
  const db=store(workspace(t),secret);
  let calls=0,now=Date.parse('2026-12-14T11:00:00Z');
  const send=async()=>Response.json({candidates:[{finishReason:'STOP',content:{parts:[{text:JSON.stringify({answer:++calls})}]}}]});
  const analyze=restartId=>client({db,send,config:{...defaults,rpd:4,key:'fixture',order:'test1',restartId},
    now:()=>now,wait:async n=>{now+=n;},progress(){},check(){}}).generateJSON('system','unchanged input');
  assert.deepEqual(await analyze(),{answer:1});
  assert.deepEqual(await analyze('101'),{answer:2});
  assert.deepEqual(await analyze('101'),{answer:2});
  assert.deepEqual(await analyze('102'),{answer:3});
  await assert.rejects(analyze('103'),/Daily/);
  assert.equal(calls,3);
  assert.equal(usage(db.read('usage'),now).rpd,3);
});

test('manual restart of saved orders checks only verified references, preserves history and resumes queued work',async t=>{
  const {processQueue}=await import('../extractor/searchfix/worker.js');
  const folder=workspace(t);
  const safeStorage={isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s),decryptString:b=>b.toString()};
  let child,input;
  const app=createSearchFix({folder,settings:()=>({username:'one',password:'mock',browserPath:process.execPath}),
    safeStorage,workerRoot:path.resolve(__dirname,'../extractor/searchfix'),
    launch(){child=new EventEmitter();child.send=data=>{input=data;};return child;}});
  t.after(()=>app.stop());
  assert.throws(()=>app.handle('restart',{scope:'active'}),/Gemini settings/);
  app.handle('save',{key:'synthetic-key-for-order-restart'});
  const id=app.handle('start').active;
  const db=store(input.folder,input.secret);
  const run=db.read('run-'+id);
  run.scanned=true;
  run.state='complete';
  run.orders=['REVIEW_REQUIRED','IGNORED','ACCEPTED','DISPUTED','ACCEPTED'].map((status,i)=>({
    id:'item'+i,url:'https://tv.datatracetitle.com/OrderOverview.aspx?PublicOrderId=item'+i,
    orderNumber:'NUMBER-'+i,status,record:'result-'+id+'-'+i,firstSeen:1234567890000,
    finished:1234567891000,reason:'First run',categories:['OLD']
  }));
  run.orders[4].url+='&publicOrderId=other';
  for(const row of run.orders) db.write(row.record,{status:row.status,reason:row.reason,
    commentAnalysis:{selectedComment:{author:'Client',text:'Review vesting'}}});
  db.write('run-'+id,run);
  child.emit('close',0);
  assert.deepEqual(app.handle('comments',{id,index:0}),{
    comments:[{author:'Client',text:'Review vesting'}],previousAssessment:true});
  const previousReview={id,index:1,orderId:'item1',reviewCount:0,status:'DISPUTED',reason:'Test review of the first assessment'};
  assert.equal(app.handle('review',previousReview).history.find(row=>row.id==='item1').status,'DISPUTED');
  const startSaved=(...indices)=>app.handle('restart',{scope:'saved',rows:indices.map(index=>({id,index,url:'https://invalid.test/'}))});
  assert.throws(()=>app.handle('restart',{}),/Choose which/);
  assert.throws(()=>startSaved(),/at least one/);
  assert.throws(()=>startSaved(9),/saved assessments/);
  assert.throws(()=>startSaved(1,4),/verify this saved/);
  assert.equal(app.handle('state').runs.length,1);
  const next=startSaved(3,1,3);
  assert.throws(()=>startSaved(2),/Wait for/);
  assert.equal(next.current.restart,'saved');
  assert.equal(next.current.scanned,true);
  assert.equal(next.current.orders.length,2);
  assert.equal(next.current.orders[0].ready,false);
  assert.equal(next.current.orders[0].finished,undefined);
  assert.equal(next.current.orders[0].reason,undefined);
  assert.equal(next.current.orders[0].url,undefined);
  assert.equal(next.history.find(o=>o.id==='item3').status,'DISPUTED');
  const retry=db.read('run-'+next.active);
  assert.deepEqual(retry.orders.map(o=>o.url),[run.orders[3].url,run.orders[1].url]);
  assert.equal(retry.orders[0].firstSeen,run.orders[3].firstSeen);
  retry.state='paused';
  Object.assign(retry.orders[0],{status:'ACCEPTED',record:'result-'+retry.id+'-0'});
  db.write(retry.orders[0].record,{status:'ACCEPTED'});
  db.write('run-'+retry.id,retry);
  child.emit('close',0);
  const resumed=app.handle('resume',{id:retry.id});
  assert.equal(resumed.current.restart,'saved');
  const pending=db.read('run-'+retry.id);
  const checked=[];
  await processQueue({run:pending,db,portal:{async cleanup(){}},config:{},progress(){},check(){},save(){},
    async analyzeOrder(portal,task){checked.push(task.id);return {status:'IGNORED'};}});
  assert.deepEqual(checked,['item1']);
  pending.state='complete';
  db.write('run-'+retry.id,pending);
  child.emit('close',0);
  assert.deepEqual(db.read('run-'+id),run);
  assert.equal(app.handle('details',{id,index:1}).status,'IGNORED');
  assert.equal(app.handle('state',{id}).current.orders[1].status,'DISPUTED');
  const result=app.handle('state',{id:retry.id});
  for(const row of [result.current.orders[1],result.history.find(row=>row.id==='item1')]) {
    assert.equal(row.status,'IGNORED');
    assert.equal(row.review,undefined);
  }
  assert.deepEqual(app.handle('details',{id:retry.id,index:1}).reviews.map(edit=>edit.status),['DISPUTED']);
  assert.throws(()=>app.handle('review',previousReview),/result changed/);
  const rereview=app.handle('review',{id:retry.id,index:1,orderId:'item1',reviewCount:0,status:'ACCEPTED',reason:'Latest review'});
  assert.equal(rereview.history.find(row=>row.id==='item1').status,'ACCEPTED');
  assert.equal(app.handle('state',{id}).current.orders[1].status,'DISPUTED');
  const single=startSaved(1);
  assert.equal(single.current.orders.length,1);
  assert.equal(single.current.orders[0].id,'item1');
});

test('a fresh active scan deduplicates within the queue, counts only new arrivals and keeps an empty restart',async t=>{
  const {planCheck}=await import('../extractor/searchfix/worker.js');
  const tasks=[{id:'ABC'},{id:'new'},{id:'abc'}];
  const known=[['abc',{ready:true,firstSeen:100}]];
  const fresh=planCheck(tasks,known,true,200,true);
  assert.deepEqual(fresh.scan,{at:200,total:2,added:1,skipped:0,pending:0});
  assert.deepEqual(fresh.orders.map(row=>row.firstSeen),[100,200]);
  assert.deepEqual(planCheck(tasks,known,true,200).orders.map(o=>o.id),['new']);
  const folder=workspace(t);
  let input;
  const child=new EventEmitter();
  child.send=data=>{input=data;};
  const app=createSearchFix({folder,settings:()=>({username:'one',password:'mock',browserPath:process.execPath}),
    safeStorage:{isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s),decryptString:b=>b.toString()},
    workerRoot:path.resolve(__dirname,'../extractor/searchfix'),launch:()=>child});
  t.after(()=>app.stop());
  app.handle('save',{key:'synthetic-key-for-order-restart'});
  const {active,current}=app.handle('restart',{scope:'active'});
  assert.equal(current.scanned,false);
  const db=store(input.folder,input.secret);
  db.write('run-'+active,{...current,state:'complete',scanned:true});
  child.emit('close',0);
  assert.equal(app.handle('state',{id:active}).current.restart,'active');
  geminiBudget(folder,input.secret,'synthetic-key-for-order-restart').write('usage',{...usage(),rpd:80});
  assert.throws(()=>app.handle('restart',{scope:'active'}),/daily/i);
});

test('only a fresh client request reopens an assessed order, even with duplicated workflow comments',async()=>{
  const {threadHead,nextClientRequest}=await import('../extractor/searchfix/services/commentSelection.service.js');
  const client={author:'RVSI-Outsource: Sample_FAI',text:'(WFID:123) Check the deed.',date:'2026-12-21',time:'10:20'};
  const other={...client,text:'Check the missing PACER attachment.'};
  const latest={...other,time:'11:00'};
  const internal={...latest,time:'11:01',author:'Person_ADSSearchType',text:'Checked the sources.'};
  const base=threadHead([client]);
  const check=(comments,extra={})=>nextClientRequest({comments,...extra},base);
  const resolved={...internal,text:'We corrected the PACER attachment.'};
  for(const rows of [[client],[internal,client],[resolved,latest,client],[{...client,time:'11:00',text:'(WFID:456) Check the deed.'}],
    [{...latest,text:'Thanks!'},client],[{...latest,author:'OWLServiceUser'},client],
    [{...latest,text:'SUSPEND: Product - TV Auto Suspend'},client],[{...other,time:'09:00'}],[other]])
    assert.equal(check(rows),null);
  assert.equal(check([latest,client],{commentsIncomplete:true}),null);
  assert.equal(check([latest,client],{commentsVisible:false}),null);
  assert.ok(check([other,client]));
  assert.equal(nextClientRequest({comments:[client,other]},threadHead([other,client])),null);
  assert.ok(check([latest,client]));
  // A generic staff note does not confirm that the new request was handled.
  const snapshot={comments:[internal,latest,client]};
  const pending=check(snapshot.comments);
  assert.equal(pending.key,threadHead([latest]).key);
  assert.equal(nextClientRequest(snapshot,pending),null);
});

test('a new client request survives a quota hold, refreshes a saved result and has its own bounded retry',async t=>{
  const {planCheck,queueChangedRequest,processQueue}=await import('../extractor/searchfix/worker.js');
  const {geminiService}=await import('../extractor/searchfix/services/gemini.service.js');
  const savedModel=geminiService.generateJSON;
  t.after(()=>{geminiService.generateJSON=savedModel;});
  let now=Date.parse('2026-12-14T04:30Z'),job,input;
  const options={folder:workspace(t),clock:()=>now,settings:()=>({username:'tester',password:'mock',browserPath:process.execPath}),
    safeStorage:{isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s),decryptString:b=>b.toString()},
    workerRoot:path.resolve(__dirname,'../extractor/searchfix'),
    after(){return {};},cancel(){},launch(){job=new EventEmitter();job.send=data=>{input=data;};return job;}};
  let app=createSearchFix(options);
  t.after(()=>app.stop());
  app.handle('save',{key:'synthetic-key-for-new-client-request'});
  const task={id:'abc',orderNumber:'SAMPLE',url:'https://example.invalid/sample'};
  const scan=()=>{
    now+=60000;
    app.handle('start');
    const db=store(input.folder,input.secret);
    const run=db.read('run-'+input.id);
    const {orders,scan,activeIds}=planCheck([task],input.known,true,now,false,run.id);
    Object.assign(run,{orders,scanned:true,scan});
    db.write('run-'+run.id,run);
    job.emit('message',{type:'scan',scan,activeIds});
    return {run,db,previous:new Map(input.known).get('abc')};
  };
  const finish=({run,db})=>{
    db.write('run-'+run.id,{...run,state:'complete'});
    job.emit('close',0);
  };
  const old={author:'Staff_ADSSearchType',date:'2026-12-14',time:'09:00',text:'Completed.'};
  const followup={author:'Client',date:old.date,time:'10:00',text:'Missing PACER attachment'};
  const snapshot={comments:[followup,old],commentsVisible:true};
  const initial=scan();
  const row=initial.run.orders[0];
  const record='result-'+initial.run.id+'-0';
  // Legacy results have no stored thread fingerprint.
  Object.assign(row,{status:'IGNORED',record});
  initial.db.write(record,{status:'IGNORED',commentAnalysis:{selectedComment:old}});
  finish(initial);
  const changed=scan();
  const {run,db,previous}=changed;
  assert.equal(run.orders.length,0);
  assert.equal(previous.record,record);
  const queue=can=>queueChangedRequest(run,task,snapshot,previous,db,can);
  assert.equal(queue(false),false);
  assert.equal(run.scan.pending,1);
  assert.equal(queue(true),true);
  assert.equal(queue(true),false);
  assert.equal(run.orders.length,1);
  assert.equal(run.scan.added,0);
  assert.equal(run.scan.updated,1);
  assert.equal(run.orders[0].firstSeen,row.firstSeen);
  job.emit('message',{type:'request',at:run.scan.at,updated:run.scan.updated});
  let calls=0;
  geminiService.generateJSON=async()=>{
    calls++;
    return {selectedRole:'INTERNAL',selectedCommentId:'C2',selectionReason:'Employee',roleReason:'Internal',contextCommentIds:[]};
  };
  const portal={open:async()=>snapshot,unchanged(){},cleanup(){},files:[],manifestVerified:true};
  await processQueue({run,db,portal,config:{},check(){},progress(){},save(){}});
  assert.equal(calls,2);
  assert.equal(run.orders[0].status,'REVIEW_REQUIRED');
  assert.match(run.orders[0].reason,/new client request/);
  finish(changed);
  app.stop();
  app=createSearchFix(options);
  const restored=app.handle('state');
  assert.equal(restored.lastCheck.updated,1);
  assert.equal(restored.history.length,1);
  assert.equal(restored.history[0].firstSeen,row.firstSeen);
  assert.equal(app.handle('state',{id:initial.run.id}).current.orders[0].status,'IGNORED');
  const retry=scan();
  assert.ok(retry.run.orders[0].reviewRetryId);
  assert.equal(queueChangedRequest(retry.run,task,snapshot,retry.previous,retry.db),false);
  geminiService.generateJSON=async()=>({selectedRole:'CLIENT',selectedCommentId:'C1',selectionReason:'New request',roleReason:'Client',
    contextCommentIds:[],disposition:'DISPUTED',issues:[{issueType:'MISSING_DOCUMENT',claim:followup.text,
      targetAttachmentNames:['PACER.pdf'],decision:'DISPUTED',reason:'Listed.'}]});
  portal.files=[{name:'PACER.pdf'}];
  await processQueue({...retry,portal,config:{},check(){},progress(){},save(){}});
  assert.equal(retry.run.orders[0].status,'DISPUTED');
  finish(retry);
  const repeat=scan();
  assert.equal(repeat.run.orders.length,0);
  assert.equal(queueChangedRequest(repeat.run,task,snapshot,repeat.previous,repeat.db),false);
  finish(repeat);
});

test('Start analysis and the timer refresh presence and share a single Needs review retry across interruptions',async t=>{
  const {planCheck,processQueue}=await import('../extractor/searchfix/worker.js');
  let now=Date.parse('2026-12-14T04:30Z'),timer,job,input;
  const options={folder:workspace(t),clock:()=>now,
    settings:()=>({username:'tester',password:'mock',browserPath:process.execPath}),
    safeStorage:{isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s),decryptString:b=>b.toString()},
    workerRoot:path.resolve(__dirname,'../extractor/searchfix'),
    after(fn,wait){return timer={fn,wait};},cancel(){timer=null;},
    launch(){job=new EventEmitter();job.send=data=>{input=data;};return job;}};
  const check=()=>{
    const {fn,wait}=timer;
    now+=wait;
    fn();
  };
  function scan(tasks) {
    const db=store(input.folder,input.secret);
    const run=db.read('run-'+input.id);
    const plan=planCheck(tasks,input.known,input.canAnalyze,now,false,run.id);
    Object.assign(run,{orders:plan.orders,scanned:true,scan:plan.scan});
    db.write('run-'+run.id,run);
    job.emit('message',{type:'scan',scan:plan.scan,activeIds:plan.activeIds});
    return {db,run};
  }
  function end({db,run},state='complete') {
    Object.assign(run,{state,message:state});
    db.write('run-'+run.id,run);
    job.emit('close',0);
  }
  const task=id=>({id,orderNumber:id,url:'https://tv.datatracetitle.com/OrderOverview.aspx?PublicOrderId='+id});
  const tasks=['one','two','three','manual'].map(task);
  let app=createSearchFix(options);
  t.after(()=>app.stop());
  app.handle('save',{key:'synthetic-key-for-scheduled-retry'});
  app.handle('start');
  const original=scan(tasks);
  for(const [index,row] of original.run.orders.entries()) {
    Object.assign(row,{status:'REVIEW_REQUIRED',record:'result-'+original.run.id+'-'+index});
    original.db.write(row.record,{status:row.status});
  }
  end(original);
  const presence=()=>Object.fromEntries(app.handle('state').history.map(row=>[row.id,row.presence]));
  assert.deepEqual(presence(),{one:'active',two:'active',three:'active',manual:'active'});
  app.handle('recheck',{id:original.run.id,index:3});
  const direct=original.db.read('run-'+input.id);
  direct.orders[0].status='REVIEW_REQUIRED';
  direct.orders[0].record='result-'+direct.id+'-0';
  original.db.write(direct.orders[0].record,{status:'REVIEW_REQUIRED'});
  end({db:original.db,run:direct});
  app.handle('start');
  // A failure can happen before the worker has a complete list.
  const db=store(input.folder,input.secret);
  end({db,run:db.read('run-'+input.id)},'paused');
  assert.deepEqual(presence(),{one:'active',two:'active',three:'active',manual:'active'});
  app.handle('start');
  // A fresh manual check supersedes the old error even with no new work.
  const manual=scan(tasks.slice(3));
  assert.equal(manual.run.orders.length,0);
  end(manual);
  assert.equal(app.handle('state').lastQueueAt,manual.run.scan.at);
  assert.deepEqual(presence(),{one:'absent',two:'absent',three:'absent',manual:'active'});
  assert.match(app.handle('state').current.message,/Queue checked/);
  assert.equal(app.handle('state').warning,'');
  assert.equal(app.handle('state').current.scan.total,1);
  assert.equal(app.handle('state').watch.nextCheck,now+15*60000);
  const fresh=app.handle('start');
  assert.equal(fresh.current.scanned,false);
  assert.equal(fresh.current.automatic,false);
  assert.equal(timer,null);
  assert.throws(()=>app.handle('start'),/Wait/);
  const interrupted=scan(tasks.slice(0,2));
  assert.equal(interrupted.run.scan.added,0);
  assert.deepEqual(interrupted.run.orders.map(row=>row.reviewRetryId),[interrupted.run.id,interrupted.run.id]);
  end(interrupted,'paused');
  app.stop();
  app=createSearchFix(options);
  app.activate();
  assert.deepEqual(presence(),{one:'active',two:'active',three:'absent',manual:'absent'});
  check();
  const recheck=scan(tasks.slice(0,2));
  assert.equal(recheck.run.automatic,true);
  const config={};
  await processQueue({...recheck,config,portal:{async cleanup(){}},check(){},progress(){},save(){},
    async analyzeOrder(_portal,row) {
      assert.equal(config.restartId,interrupted.run.id);
      return {status:row.id==='one'?'ACCEPTED':'REVIEW_REQUIRED'};
    }});
  end(recheck);
  assert.equal(app.handle('state').history.find(row=>row.id==='one').status,'ACCEPTED');
  assert.equal(app.handle('details',{id:original.run.id,index:0}).status,'REVIEW_REQUIRED');
  now+=30000;
  app.handle('start');
  const next=scan(tasks);
  assert.deepEqual(next.run.orders.map(row=>row.id),['three']);
  end(next,'paused');
  check();
  const empty=scan([]);
  end(empty);
  assert.equal(app.handle('state').lastQueueAt,empty.run.scan.at);
  assert.match(app.handle('state').current.message,/No active SearchFix/);
  assert.deepEqual(presence(),{one:'absent',two:'absent',three:'absent',manual:'absent'});
  const ref={id:original.run.id,index:2,orderId:'three',reviewCount:0};
  const edit={...ref,status:'DISPUTED',reason:' Reviewed locally '};
  assert.throws(()=>app.handle('review',{...edit,status:'UNSUPPORTED'}),/Choose Accepted/);
  assert.throws(()=>app.handle('review',{...edit,orderId:'one'}),/result changed/);
  const updated=app.handle('review',edit);
  assert.equal(updated.trend[0].disputed,1);
  assert.equal(updated.history.find(row=>row.id==='three').review.reason,'Reviewed locally');
  assert.throws(()=>app.handle('review',edit),/result changed/);
  app.handle('review',{...edit,reviewCount:1,status:'ACCEPTED',reason:'Checked evidence'});
  app.stop();
  now+=86400000;
  app=createSearchFix(options);
  app.activate();
  const restored=app.handle('state',{id:original.run.id});
  assert.equal(restored.trend.length,1);
  assert.equal(restored.trend[0].date,'2026-12-14');
  assert.equal(restored.trend[0].accepted,2);
  assert.equal(restored.current.orders[2].status,'ACCEPTED');
  assert.equal(restored.current.orders[2].analysisStatus,'REVIEW_REQUIRED');
  const audit=app.handle('details',ref);
  assert.equal(audit.status,'REVIEW_REQUIRED');
  assert.deepEqual(audit.reviews.map(edit=>edit.status),['DISPUTED','ACCEPTED']);
  assert.deepEqual(audit.checks,[original.run.scan.at,next.run.scan.at]);
  check();
  const final=scan(tasks);
  assert.equal(final.run.orders.length,0);
  end(final);
  assert.equal(app.handle('state').trend[0].total,4);
  assert.equal(app.handle('details',ref).checks.length,3);
  const recent=app.handle('state').history.find(row=>row.id==='one');
  app.handle('review',{id:recent.runId,index:recent.index,orderId:'one',reviewCount:0,status:'DISPUTED',reason:'Later decision'});
  const prior=app.handle('state',{id:original.run.id});
  assert.equal(prior.current.orders[0].status,'REVIEW_REQUIRED');
  assert.equal(prior.history.find(row=>row.id==='one').status,'DISPUTED');
});

test('comment history retains earlier rows and repeated identical entries across partial checks',async t=>{
  const {saveOrderComments}=await import('../extractor/searchfix/worker.js');
  const db=store(workspace(t),secret),index=new Map(),task={id:'one'};
  const key=require('../extractor/searchfix/storage.cjs').commentKey(task);
  const first=Array.from({length:110},(_,i)=>({author:'Client',text:'Check '+i}));
  first.push(first[0]);
  const snapshot={commentsVisible:true,archivedComments:first,comments:first.slice(0,15)};
  assert.equal(saveOrderComments(db,index,task,snapshot),true);
  assert.equal(saveOrderComments(db,index,task,snapshot),false);
  const updated=[{text:'New comment'},first[0]];
  saveOrderComments(db,index,task,{...snapshot,archivedComments:updated,commentsIncomplete:true,commentTotal:112});
  assert.equal(db.read(key).comments.length,112);
  assert.equal(db.read(key).incomplete,true);
  saveOrderComments(db,index,task,{...snapshot,archivedComments:[updated[0],...first]});
  assert.equal(db.read(key).comments.length,112);
  assert.equal(db.read(key).incomplete,false);
  assert.equal(index.get(key).preview,'New comment');
});
