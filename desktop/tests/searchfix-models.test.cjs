const {test}=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs');
const os=require('node:os');
const {store,usage,defaults,digest}=require('../extractor/searchfix/storage.cjs');
const gemini=()=>import('../extractor/searchfix/services/gemini.service.js');
const lite='gemini-3.5-flash-lite';
const answer=data=>Response.json({candidates:[{finishReason:'STOP',content:{parts:[{text:JSON.stringify(data)}]}}]});
const unavailable=()=>Response.json({error:{status:'UNAVAILABLE'}},{status:503});
const limited=(model,period='Day',delay=0,other={})=>Response.json({error:{status:'RESOURCE_EXHAUSTED',details:[
  {violations:[{quotaId:'GenerateRequestsPer'+period+'PerProject'+(model?'PerModel':''),quotaDimensions:model?{model}:{},...other}]},
  {retryDelay:delay+'s'}
]}},{status:429});

async function harness(t,respond,extra={}) {
  const {client}=await gemini();
  let time=Date.parse('2026-12-14T10:00:00Z');
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),'sf-routing-'));
  t.after(()=>fs.rmSync(folder,{recursive:true,force:true}));
  const secret=Buffer.alloc(32,3).toString('base64');
  const calls=[],stages=[],waiting=[],db=store(folder,secret);
  const config={...defaults,rpm:250,key:'fixture-only',order:'synthetic',...extra};
  const options=()=>({db:store(folder,secret),config,now:()=>time,
    progress(label,until){waiting.push({label,delay:until-time});},check(){},
    wait:async ms=>{time+=ms;},onStage:entry=>stages.push(entry),
    send:async(url,opts)=>{
      assert.equal(opts.headers['x-goog-api-key'],'fixture-only');
      const [model,method]=url.split('/').pop().split(':');
      assert.equal(usage(db.read('usage'),time).rpd,calls.length+1);
      const request={model,method,body:JSON.parse(opts.body),at:time};
      calls.push(request);
      return respond(request,calls.length);
    }});
  return {db,stages,waiting,config,calls,options,api:()=>client(options()),advance:ms=>time+=ms};
}

test('comments, PDF evidence and verdicts all use Flash-Lite with the same key',async t=>{
  const h=await harness(t,({model,method})=>method==='countTokens'?Response.json({totalTokens:10}):answer({model}),
    {modelFallback:false,hydrogen:true});
  const api=h.api();
  assert.equal((await api.generateJSON('s','comment')).model,lite);
  assert.equal((await api.generateContentWithFiles('s','pdf',[{inlineData:{mimeType:'application/pdf',data:'AA=='}}],1)).model,lite);
  assert.equal((await api.generateJSON('s','decision','documents')).model,lite);
  assert.deepEqual(h.calls.map(r=>[r.model,r.method]),[
    [lite,'generateContent'],[lite,'countTokens'],[lite,'generateContent'],[lite,'generateContent']]);
  assert.deepEqual(h.stages.map(r=>r.stage),['Comments','Evidence','Verdict']);
  assert.equal(h.waiting.find(r=>r.label.startsWith('Checking document token count')).delay,30000);
  assert.equal(h.waiting.find(r=>r.label.startsWith('Evidence')).delay,120000);
});

test('a timed-out evidence response pauses while preserving completed comments',async t=>{
  let stall=true;
  const h=await harness(t,({model})=>{
    if(stall) return {ok:true,json:async()=>{throw new DOMException('Response timed out','TimeoutError');}};
    return answer({model});
  });
  const api=h.api();
  stall=false;
  await api.generateJSON('s','comment');
  stall=true;
  await assert.rejects(api.generateContentWithFiles('s','evidence'),/response timed out/);
  assert.deepEqual(h.calls.map(r=>r.model),[lite,lite]);
  assert.equal(h.db.read('usage').models[lite].kind,'timeout');
  stall=false;
  h.advance(61000);
  assert.equal((await h.api().generateContentWithFiles('s','evidence')).model,lite);
  await h.api().generateJSON('s','comment');
  assert.equal(h.calls.length,3);
  assert.deepEqual(h.stages.slice(-2),[
    {stage:'Evidence',model:lite,cached:false},{stage:'Comments',model:lite,cached:true}]);
});

test('a network failure pauses without switching models',async t=>{
  const h=await harness(t,()=>{throw new TypeError('fetch failed',{cause:{code:'ENOTFOUND'}});});
  await assert.rejects(h.api().generateContentWithFiles('s','network'),e=>e.pause && /connection interrupted/.test(e.message));
  assert.deepEqual(h.calls.map(r=>r.model),[lite]);
});

test('unfinished work from an earlier model is regenerated with Flash-Lite',async t=>{
  const h=await harness(t,({model})=>answer({model}));
  const previousModel='gemini-3.6-flash';
  const payload=JSON.stringify({systemInstruction:{parts:[{text:'s'}]},
    contents:[{role:'user',parts:[{text:'p'}]}],generationConfig:{responseMimeType:'application/json'}});
  const input=digest(JSON.stringify(['Evidence',h.config.order,payload]));
  h.db.write('step-'+digest(previousModel+':'+input),{model:previousModel});
  assert.equal((await h.api().generateContentWithFiles('s','p')).model,lite);
  assert.deepEqual(h.calls.map(c=>c.model),[lite]);
  assert.deepEqual(h.stages,[{stage:'Evidence',model:lite,cached:false}]);
});

test('503 uses increasing backoff and then pauses',async t=>{
  const h=await harness(t,unavailable);
  await assert.rejects(h.api().generateJSON('s','p'),/Gemini is unavailable/);
  assert.deepEqual(h.calls.map(r=>r.model),[lite,lite,lite]);
  const [a,b,c]=h.calls.map(r=>r.at);
  assert.ok(b-a>=2000 && c-b>b-a);
  await assert.rejects(h.api().generateJSON('s','another'),/Gemini is unavailable/);
  assert.equal(h.calls.length,3);
});

test('temporary RPM limit honors RetryInfo and Retry-After, stays on the same model',async t=>{
  const h=await harness(t,({model},n)=>{
    if(n>1) return answer({ok:true});
    const response=limited(model,'Minute',1.5);
    response.headers.set('retry-after','4');
    return response;
  });
  await h.api().generateJSON('s','p');
  assert.deepEqual(h.calls.map(r=>r.model),[lite,lite]);
  assert.ok(h.calls[1].at-h.calls[0].at>=4000);
});

test('the Flash-Lite daily limit pauses analysis and survives reopening',async t=>{
  const h=await harness(t,({model})=>limited(model));
  const run=()=>h.api().generateJSON('s','p','documents');
  for(let i=0;i<2;i++) await assert.rejects(run(),e=>e.pause && /Gemini daily quota used up/.test(e.message));
  assert.deepEqual(h.calls.map(r=>r.model),[lite]);
  assert.ok(h.db.read('usage').models[lite].blocked-h.calls[0].at>12*3600000);
  assert.equal(h.db.read('usage').blocked,0);
});

test('project limit stops all routes, even alongside a model violation',async t=>{
  const h=await harness(t,({model})=>Response.json({error:{details:[{violations:[
    {quotaId:'GenerateRequestsPerDayPerProjectPerModel',quotaDimensions:{model}},
    {quotaId:'GenerateRequestsPerDayPerProject'}]}]}},{status:429}));
  await assert.rejects(h.api().generateJSON('s','p'),/Gemini daily quota used up/);
  await assert.rejects(h.api().generateContentWithFiles('s','another'),/Gemini daily quota used up/);
  assert.equal(h.calls.length,1);
});

test('a shared project cap with a message-only delay stops immediately and persists across clients',async t=>{
  const h=await harness(t,(_request,n)=>n===1?Response.json({error:{
    message:'Project-wide limit reached across all models. Please retry in 180.5s.'
  }},{status:429}):answer({ok:true}));
  await assert.rejects(h.api().generateJSON('s','p'),/Gemini quota exhausted/);
  await assert.rejects(h.api().generateJSON('s','v','documents'),/Gemini quota exhausted/);
  assert.equal(h.calls.length,1);
  assert.equal(h.db.read('usage').blocked,h.calls[0].at+180500);
  h.advance(180500);
  assert.deepEqual(await h.api().generateJSON('s','v','documents'),{ok:true});
  assert.deepEqual(h.calls.map(c=>c.model),[lite,lite]);
});

test('standard billing advice on a model limit stays scoped to the model',async t=>{
  const h=await harness(t,({model})=>Response.json({error:{
    message:'You exceeded your current quota, please check your plan and billing details.',
    details:[{violations:[{quotaId:'GenerateRequestsPerDayPerProjectPerModel-FreeTier',quotaDimensions:{model}}]}]
  }},{status:429}));
  await assert.rejects(h.api().generateJSON('s','comment'),/Gemini daily quota used up/);
  assert.deepEqual(h.calls.map(c=>c.model),[lite]);
  assert.equal(h.db.read('usage').blocked,0);
});

test('exhausted per-minute retries pause without blocking the project',async t=>{
  const h=await harness(t,({model})=>limited(model,'Minute',8));
  await assert.rejects(h.api().generateJSON('s','v','documents'),/Gemini rate limit reached/);
  assert.deepEqual(h.calls.map(c=>c.model),[lite,lite]);
  assert.equal(h.calls[1].at-h.calls[0].at,8000);
  assert.equal(h.db.read('usage').blocked,0);
});

test('a missing model pauses promptly without retrying it',async t=>{
  const h=await harness(t,()=>new Response(null,{status:404}));
  await assert.rejects(h.api().generateJSON('s','v','documents'),/Flash-Lite unavailable/);
  assert.deepEqual(h.calls.map(c=>c.model),[lite]);
});

test('overload, rate, exhausted and unavailable notices are short and survive cooldown',async t=>{
  for(const [status,error,expected] of [
    [503,{message:'High demand. Private error text.'},'Gemini is busy. Resume shortly.'],
    [502,{message:'Private error text.'},'Gemini is unavailable. Resume later.'],
    [429,{message:'You exceeded your current quota.',details:[{violations:[{quotaId:'RequestsPerMinutePerProjectPerModel'}]}]},'Gemini rate limit reached. Resume shortly.'],
    [429,{message:'Project-wide quota exhausted. limit: 0'},'Gemini quota exhausted. Check your project limits.'],
    [429,{message:'Daily quota exceeded'},'Gemini daily quota used up. Resume after midnight Pacific time.']
  ]) {
    const h=await harness(t,()=>Response.json({error},{status}));
    await assert.rejects(h.api().generateJSON('s','prompt'),e=>e.pause && e.message===expected);
    const count=h.calls.length;
    await assert.rejects(h.api().generateJSON('s','next'),e=>e.pause && e.message===expected);
    assert.equal(h.calls.length,count);
    if(status===503) assert.ok(h.waiting.some(row=>row.label==='Gemini is busy. Retrying'));
    assert.ok(h.calls.every(c=>c.model===lite));
  }
});

test('connection checks distinguish temporary demand from a daily quota without generating content',async()=>{
  const {testConnection}=await gemini();
  for(const [status,message,pattern] of [[503,'high demand',/busy/],[429,'daily quota',/daily quota used up/]]) {
    await assert.rejects(testConnection('fixture',async(url,init)=>{
      assert.equal(init.method,'GET');
      assert.ok(url.endsWith('/'+lite));
      return Response.json({error:{message}},{status});
    }),pattern);
  }
});

test('authentication, bad input and incomplete answers cannot trigger a fallback',async t=>{
  for(const [respond,reason] of [
    [()=>Response.json({error:{status:'UNAUTHENTICATED'}},{status:401}),/could not use this key/],
    [()=>Response.json({error:{status:'INVALID_ARGUMENT'}},{status:400}),/rejected the request/],
    [()=>Response.json({candidates:[{finishReason:'MAX_TOKENS'}]}),/did not return a complete assessment/]
  ]) {
    const h=await harness(t,respond);
    await assert.rejects(h.api().generateJSON('s','v','documents'),reason);
    assert.deepEqual(h.calls.map(c=>c.model),[lite]);
  }
});

test('a classifier cannot invent a file or decide a substantive claim from comments alone',async t=>{
  const {configureGemini}=await gemini();
  const {issueClassificationService}=await import('../extractor/searchfix/services/issueClassification.service.js');
  const h=await harness(t,()=>answer({selectedRole:'CLIENT',selectedCommentId:'C1',roleReason:'Client',selectionReason:'Latest',
    contextCommentIds:[],disposition:'DISPUTED',reason:'Present',
    issues:[{issueType:'MISSING_DOCUMENT',claim:'Missing tax attachment',decision:'DISPUTED',reason:'Listed',targetAttachmentNames:['tax.pdf']}]}));
  configureGemini(h.options());
  const comments=[{date:'2026-12-14',time:'09:00',text:'Missing tax attachment',author:'Client'}];
  assert.equal((await issueClassificationService.analyzeComments(comments,[])).terminal,'REVIEW_REQUIRED');
  assert.equal((await issueClassificationService.analyzeComments(comments,[{name:'tax.pdf'}])).terminal,'DISPUTED');
});

test('all services unavailable leaves the task queued with no saved verdict',async t=>{
  const {configureGemini,geminiService}=await gemini();
  const {processQueue}=await import('../extractor/searchfix/worker.js');
  const h=await harness(t,unavailable);
  configureGemini(h.options());
  const run={id:'1234567891111',orders:[{id:'synthetic',url:'fixture',status:'QUEUED'}]};
  await assert.rejects(processQueue({run,config:h.config,db:h.db,portal:{async cleanup(){}},
    check(){},save(){},progress(){},analyzeOrder:()=>geminiService.generateJSON('s','p','documents')}),
    e=>e.pause && /Gemini is unavailable/.test(e.message));
  assert.deepEqual(h.calls.map(c=>c.model),[lite,lite,lite]);
  assert.equal(run.orders[0].status,'QUEUED');
  assert.equal(h.db.read('result-'+run.id+'-0'),null);
});

test('resuming a paused verdict reuses completed comments and evidence',async t=>{
  let down=true;
  const h=await harness(t,({body})=>{
    const prompt=body.contents[0].parts[0].text;
    if(prompt==='verdict' && down) return unavailable();
    return answer({prompt});
  },{restartId:'fresh-123'});
  const run=async()=>{
    const api=h.api();
    await api.generateJSON('s','comment');
    await api.generateContentWithFiles('s','batch',[{text:'exact source'}]);
    return api.generateJSON('s','verdict','documents');
  };
  await assert.rejects(run(),/Gemini is unavailable/);
  const before=h.calls.length;
  down=false;
  h.advance(90000);
  assert.equal((await run()).prompt,'verdict');
  assert.equal(h.calls.length,before+1);
  assert.equal(h.calls.at(-1).model,lite);
  assert.deepEqual(h.stages.slice(-3).map(r=>[r.stage,r.model,r.cached]),[
    ['Comments',lite,true],['Evidence',lite,true],['Verdict',lite,false]]);
  await h.api().generateContentWithFiles('s','batch',[{text:'changed source'}]);
  assert.equal(h.calls.length,before+2);
});

test('portable SearchFix recipe uses a unique NSIS directory per launch without publishing',()=>{
  const options=require('../searchfix-preview.cjs');
  assert.equal(options.publish,'never');
  const source=fs.readFileSync(path.join(__dirname,'../node_modules/app-builder-lib/out/targets/nsis/NsisTarget.js'),'utf8');
  assert.match(source,/if \(typeof unpackDirName === "string" \|\| !unpackDirName\) \{\s*defines.UNPACK_DIR_NAME/);
  assert.equal(options.config.portable.unpackDirName,true);
  const template=fs.readFileSync(path.join(__dirname,'../node_modules/app-builder-lib/templates/nsis/portable.nsi'),'utf8');
  assert.match(template,/StrCpy \$INSTDIR "\$PLUGINSDIR\\app"\s*!ifdef UNPACK_DIR_NAME/);
});

test('Flash-Lite returns the evidence reason and original PDF page for Accepted and Disputed',async t=>{
  const {configureGemini}=await gemini();
  const {analyze}=await import('../extractor/searchfix/analysis.js');
  const {PDFDocument}=require('../extractor/node_modules/pdf-lib');
  const pdf=await PDFDocument.create();
  for(let i=0;i<60;i++) pdf.addPage();
  pdf.addPage().drawText('Tax due: 20');
  const bytes=Buffer.from(await pdf.save()),copy=Buffer.from(bytes);
  const portal={open:async()=>({comments:[{date:'2026-12-14',time:'09:00',author:'Client',text:'Tax due should be 20.'}]}),
    files:[{name:'tax.pdf'}],manifestVerified:true,unchanged(){},
    documents:async()=>({uploaded:[{fileName:'tax.pdf',fileType:'TAX',bytes}],failed:[]})};
  const baseline={document:'tax.pdf',page:61,quotedText:'Tax due: 20'};
  for(const expected of ['ACCEPTED','DISPUTED']) {
    const claimed=expected==='ACCEPTED'?30:20;
    const claim='Tax due should be '+claimed+'.';
    portal.open=async()=>({comments:[{date:'2026-12-14',time:'09:00',author:'Client',text:claim}]});
    const reason='Page 61 of tax.pdf shows tax due of 20. '+(expected==='ACCEPTED'?
      'The typed amount of 30 needs correction.':'The documented amount matches the report.');
    const h=await harness(t,async ({model,body,method})=>{
      const parts=body.contents[0].parts;
      const isVerdict=parts[0].text.startsWith('{"issueType":');
      if(!isVerdict && parts.length===1) {
        assert.equal(model,lite);
        return answer({selectedRole:'CLIENT',selectedCommentId:'C1',roleReason:'Client',selectionReason:'Latest',
          contextCommentIds:[],disposition:'ANALYZE',issues:[{issueType:'TAX_DISCREPANCY',claim,requiredDocuments:['TAX']}]});
      }
      assert.equal(model,lite);
      if(method==='countTokens') return Response.json({totalTokens:1000});
      if(isVerdict) {
        const {evidence}=JSON.parse(parts[0].text);
        const citation=evidence.find(e=>e.page===61);
        assert.equal(citation.quotedText,baseline.quotedText);
        assert.match(parts[1].text,/"originalPages":\[61\]/);
        const pages=await PDFDocument.load(Buffer.from(parts[2].inlineData.data,'base64'));
        assert.equal(pages.getPageCount(),1);
        return answer({decision:expected,reason,supportingIds:[citation.id],
          pageChecks:[{id:citation.id,page:61,quotedText:baseline.quotedText}]});
      }
      const start=Number(parts[1].text.match(/beginning at original page (\d+)/)[1]);
      const count=Number(parts[1].text.match(/batch contains (\d+)/)[1]);
      const end=start+count-1===61;
      return answer({evidence:[{document:'tax.pdf',page:end?61-start+1:null,quotedText:end?'Tax due: 20':'',
        finding:end?'Tax due is 20':'No relevant facts',evidenceStatus:end?'CITED':'NO_MATCH'}]});
    });
    configureGemini(h.options());
    const result=await analyze(portal,{},()=>{},()=>{});
    assert.equal(result.status,expected,result.reason);
    assert.equal(result.reason,reason);
    const {document,page,quotedText}=result.issues[0].evidence.find(e=>e.page===61);
    assert.deepEqual({document,page,quotedText},baseline);
    assert.deepEqual(h.stages.map(s=>s.model),[lite,lite,lite,lite,lite,lite]);
    assert.deepEqual(h.stages.map(s=>s.stage),['Comments','Evidence','Evidence','Evidence','Evidence','Verdict']);
    assert.deepEqual(bytes,copy);
  }
});

test('no model may decide without a valid source quote, resolvable citations and consistent evidence',async t=>{
  const {configureGemini}=await gemini();
  const {decisionEngine}=await import('../extractor/searchfix/services/decision.service.js');
  const {documentAnalysisService}=await import('../extractor/searchfix/services/documentAnalysis.service.js');
  const issue={issueType:'TAX_DISCREPANCY',requiredDocuments:['TAX'],claim:'Check tax'};
    const h=await harness(t,({model,body})=>{
      assert.equal(model,lite);
      if(body.contents[0].parts.length>1)return answer({evidence:[
        {document:'Tax text',quotedText:'invented',finding:'This is not in the source.'}]});
      return answer({decision:'ACCEPTED',reason:'Unsupported claim',supportingIds:['E9']});
    });
    configureGemini(h.options());
    const bad=await documentAnalysisService.analyzeDocumentsForIssue(issue,[{fileName:'Tax text',fileType:'TAX',inlineText:'Tax due: 20'}]);
    const item={document:'Tax text',sourceType:'TAX',finding:'Tax due',quotedText:'20',evidenceStatus:'CITED'};
    for(const [evidence,reason] of [
      [[],/tax document/], [bad,/Tax text.*quoted text could not be found/],[[{...item,quotedText:''}],/quotation.*tax document/],
      [[{...item,evidenceStatus:'CONFLICTING'}],/conflicts.*Tax text/],[[{...item,evidenceStatus:'UNREADABLE'}],/read.*Tax text/],
      [[item],/verified quotation.*Tax text/]
    ]) {
      const result=await decisionEngine.evaluateIssueDecision(issue,evidence);
      assert.equal(result.decision,'REVIEW_REQUIRED');
      assert.match(result.reason,reason);
    }
    assert.deepEqual(h.stages.map(s=>s.stage),['Evidence','Evidence','Verdict','Verdict']);
  assert.equal(decisionEngine.calculateOverallDecision([{decision:'ACCEPTED'},{decision:'REVIEW_REQUIRED'}]),'REVIEW_REQUIRED');
});
