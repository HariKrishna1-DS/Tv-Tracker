const {test}=require('node:test');
const assert=require('node:assert/strict');
const sf='../extractor/searchfix/';
const service=name=>import(sf+'services/'+name+'.js');
const client=(time,text)=>({author:'RVSI-Outsource: Example_FAI',date:'2026-12-22',time,text});
const employee=(time,text)=>({...client(time,text),author:'Example_ADSSearchType'});
const eta=(time,text)=>employee(time,'ETA added by Example_ADSSearchType <br/>Product: Current Owner <br/>Description: '+text+'<br/>Send email notification: unchecked');
const waiting=eta('10:30','ON HOLD - Awaiting response to inquiry - Cannot Complete Order - The effective dates match. Please advise how to proceed.');
const dateRequest=client('09:05','Product [Current Owner] (WFID:1234) Prior update report and new update report, please advise');
const reply=client('11:00','Product [Current Owner] (WFID:1234) Continue - Proceed as ground abstractor advised. Include notes as to any inconsistencies.');
const mirrored={...reply,text:reply.text.replace('1234','4321')};
const progress=eta('11:15','ETA: We have received the clarification. This order is being reviewed in progress. We will have it delivered by EOB.');
const old=client('09:10','Product [Current Owner] (WFID:1234) Vesting: Check both owners. Legal Description: Verify acreage.');
const noise=employee('11:17','SUSPEND: Product [Current Owner] - TV Auto Suspend');
const thread=[noise,progress,reply,mirrored,waiting,old];
const instruction={selectedCommentId:'C3',selectionReason:'Client replied after a hold.',roleReason:'Outsource',selectedRole:'CLIENT',
  disposition:'TASK_ACCEPTED',reason:'Proceed as advised.',nextSteps:['Include notes.'],contextCommentIds:['C2','C5'],issues:[]};
const portal=(comments,files=[])=>({open:async()=>({comments}),unchanged(){},cleanup(){},files:files.map(file=>({name:file.fileName})),
  manifestVerified:true,documents:async()=>({uploaded:files})});
const fixtureDB=()=>{const cache=new Map();return {read:k=>cache.get(k),write:(k,v)=>cache.set(k,v)};};
async function mock(t,generateJSON,generateContentWithFiles=async()=>assert.fail('Unexpected document request')) {
  const {geminiService,MODEL}=await service('gemini.service');
  assert.equal(MODEL,'gemini-3.5-flash-lite');
  const saved={...geminiService};
  Object.assign(geminiService,{generateJSON,generateContentWithFiles});
  t.after(()=>{delete geminiService.generateJSON;delete geminiService.generateContentWithFiles;Object.assign(geminiService,saved);});
}

test('A hold inside an ETA and an explicit correction stop the old request without a model call',async t=>{
  const {analyze}=await import(sf+'analysis.js');
  await mock(t,async()=>assert.fail('Explicit hold and completion are local checks'));
  for(const [row,pattern] of [
    [waiting,/Awaiting client clarification/],
    [employee('10:15','Cannot Complete Order - Please advise how to proceed'),/Awaiting client clarification/],
    [eta('10:16','On hold. We have not received the clarification.'),/Awaiting client clarification/],
    [employee('10:20','All corrections have been completed.'),/Already addressed/]
  ]) {
    const result=await analyze(portal([noise,row,row===waiting?dateRequest:old]),{},()=>{},()=>{});
    assert.equal(result.status,'IGNORED');
    assert.match(result.reason,pattern);
    assert.equal(result.commentAnalysis.selectedComment.id,'C2');
    assert.equal(result.documentCheck.mode,'comment');
  }
});

test('Only a clear, matching team response can set aside a visible client request',async()=>{
  const {conversation,threadHead}=await service('commentSelection.service');
  const request=client('10:00','Product [Current Owner] (WFID:1234) Please check the missing vesting deed.');
  const correction=employee('10:35','Product [Current Owner] (WFID:1234) We have corrected the vesting deed.');
  const cases=[
    employee('10:35','Product [Current Owner] (WFID:1234) We have corrected the tax report.'),
    eta('10:35','We have corrected the tax report.'),
    eta('10:35','Legal description: We corrected the tax report.'),
    employee('10:35','We corrected the tax report but the vesting deed is still missing.'),
    employee('10:35','We have corrected the vesting deed but still need confirmation.'),
    employee('10:35','We have not corrected the vesting deed.'),
    employee('10:35','The client wrote "We have corrected the vesting deed."'),
    employee('10:35','Report corrected.'),
    employee('10:35','All tax corrections have been completed.'),
    employee('10:35','Checked the sources.'),
    employee('10:35','Cannot Complete Order - Please advise about the tax report.'),
    waiting,
    {...correction,time:request.time},
    {...correction,text:correction.text.replace('1234','2222')},
    {...correction,text:correction.text.replace('Current Owner','Quality Control Rejection').replace('1234','2222')}
  ];
  for(const row of cases) {
    const comments=[progress,row,request];
    assert.equal(conversation(comments).first.id,'C3',row.text);
    assert.equal(threadHead(comments).key,threadHead([request]).key,row.text);
  }
  for(const row of [correction,eta('10:40','We have corrected the vesting deed.')]) {
    assert.equal(conversation([row,request]).kind,'addressed');
  }
  assert.equal(conversation([employee('10:40','Cannot Complete Order - Please advise about the missing vesting deed.'),request]).kind,'waiting');
  assert.equal(conversation([waiting,dateRequest]).kind,'waiting');
  assert.equal(conversation([progress,waiting,dateRequest]).first.id,'C3');
});

test('Specific names, instruments and multiple subjects cannot be closed by a partial reply',async()=>{
  const {conversation}=await service('commentSelection.service');
  for(const [request,answer] of [
    ['Check deed 12345.','We corrected deed 98765.'],
    ['Check deed 12345.','We corrected the deed.'],
    ['Check deed MM/280.','We corrected deed GG/280.'],
    ['Check PACER for Alice Gray.','We corrected PACER for Alice Green.'],
    ['Check the vesting deed and the tax sheet.','We have corrected the vesting deed.'],
    ['Check vesting in the typed report.','We have corrected the typed report.'],
    ['Check the tax amount.','We corrected the tax date.'],
    ['1. Check vesting. 2. Check the deed. 3. Check taxes.','Both corrections have been completed.'],
    ['1. Check vesting. 2. Check the deed.','We corrected all issues with the deed.']
  ]) {
    const result=conversation([employee('10:15',answer),client('10:00',request)]);
    assert.equal(result.first.id,'C2',request);
    assert.equal(result.partialReply.id,'C1');
  }
  assert.equal(conversation([employee('10:15','We corrected deed MM/280.'),client('10:00','Check deed MM/280.')]).kind,'addressed');
});

test('A new client complaint behind a tax correction reaches the original deed and typed report once',async t=>{
  const {processQueue,planCheck,queueChangedRequest}=await import(sf+'worker.js');
  const {threadHead}=await service('commentSelection.service');
  const {PDFDocument}=require('../extractor/node_modules/pdf-lib');
  const request=client('10:00','Please verify the vesting deed against the Typed Report.');
  const corrected=eta('10:20','We have corrected the tax report.');
  const comments=[noise,progress,corrected,request,old];
  const db=fixtureDB();
  const task={id:'example',url:'https://example.invalid/sample',orderNumber:'SAMPLE-1'};
  const previous={ready:true,status:'IGNORED',firstSeen:100,record:'prior'};
  db.write('prior',{threadHead:threadHead([old]),status:'IGNORED'});
  const run={id:'200',...planCheck([task],[[task.id,previous]],true,200,false,'200')};
  assert.ok(queueChangedRequest(run,task,{comments},previous,db));
  assert.equal(run.orders[0].newRequest,true);
  const pdf=await PDFDocument.create();
  const quotedText='Grantees are A and B.';
  pdf.addPage().drawText(quotedText);
  const sources=[
    {fileType:'SEARCH_PACKAGE',fileName:'Deed.pdf',bytes:Buffer.from(await pdf.save())},
    {fileType:'TYPED_REPORT',fileName:'Report.docx',inlineText:'Vesting A only.'}
  ];
  const page=portal(comments,sources);
  page.page={isClosed:()=>false};
  page.documents=async issues=>{
    assert.deepEqual(issues.map(i=>i.requiredDocuments),[['SEARCH_PACKAGE','TYPED_REPORT']]);
    return {uploaded:sources};
  };
  let selections=0,extractions=0,verdicts=0;
  await mock(t,async(_,prompt,stage,parts)=>{
    if(!stage) {
      const data=JSON.parse(prompt.split('\n')[1]);
      assert.equal(data.currentClientId,'C4');
      assert.equal(data.possiblePartialReplyId,'C3');
      const issue=++selections===1 ?
        {issueType:'TAX_DISCREPANCY',claim:'We have corrected the tax report.',requiredDocuments:['TAX']} :
        {issueType:'VESTING_DISCREPANCY',claim:request.text,requiredDocuments:['SEARCH_PACKAGE','TYPED_REPORT']};
      return {...instruction,selectedCommentId:'C4',contextCommentIds:[],disposition:'ANALYZE',issues:[issue]};
    }
    verdicts++;
    const {evidence}=JSON.parse(prompt);
    assert.deepEqual(Buffer.from(parts.find(p=>p.inlineData).inlineData.data,'base64'),sources[0].bytes);
    return {decision:'ACCEPTED',reason:'The report omits grantee B.',supportingIds:evidence.map(e=>e.id),
      pageChecks:evidence.filter(e=>e.page).map(({id,page,quotedText})=>({id,page,quotedText}))};
  },async(_,prompt,parts)=>{
    extractions++;
    const pdfPart=parts.find(p=>p.inlineData);
    if(pdfPart) {
      assert.deepEqual(Buffer.from(pdfPart.inlineData.data,'base64'),sources[0].bytes);
      return {evidence:[{document:'Deed.pdf',page:1,quotedText,finding:'Both names.'}]};
    }
    assert.ok(parts.some(p=>p.text?.includes(sources[1].inlineText)));
    return {evidence:[{document:'Report.docx',quotedText:sources[1].inlineText,finding:'Only A.'}]};
  });
  await processQueue({run,db,portal:page,config:{},check(){},progress(){},save(){}});
  const row=run.orders[0],result=db.read(row.record);
  assert.equal(result.status,'ACCEPTED',result.reason);
  assert.deepEqual([selections,extractions,verdicts],[2,2,1]);
  assert.equal(result.commentAnalysis.selectedComment.text,request.text);
  assert.equal(result.documentCheck.mode,'files');
  assert.equal(result.issues[0].evidence.find(e=>e.document==='Deed.pdf').verificationMethod,'embedded');
  assert.equal(db.read('prior').status,'IGNORED');
  assert.equal(queueChangedRequest({orders:[],scan:{}},task,{comments}, {...previous,record:row.record},db),false);
});

test('Workflow mirrors and scheduling messages do not hide a new client reply, even outside 15 raw rows',async()=>{
  const {conversation,nextClientRequest,threadHead}=await service('commentSelection.service');
  const baseline=threadHead([waiting,old]);
  const current=nextClientRequest({comments:thread},baseline);
  assert.equal(current.key,threadHead([reply]).key);
  assert.equal(nextClientRequest({comments:thread},current),null);
  assert.equal(nextClientRequest({comments:[noise,progress,waiting,old]},baseline),null);
  const many=[...Array.from({length:20},(_,i)=>eta('12:'+String(59-i),'In progress, delivery expected tomorrow.')),...thread];
  assert.equal(nextClientRequest({comments:many},baseline).key,current.key);
  assert.equal(conversation(many).first.id,'C23');
  assert.equal(conversation(many).candidates.filter(row=>row.time===reply.time).length,1);
  assert.equal(conversation([eta('11:19','We will correct the report tomorrow.'),reply]).first.id,'C2');
  assert.equal(conversation([eta('11:19','Correction not completed.'),reply]).first.id,'C2');
  assert.equal(conversation([progress,{...reply,date:'2026-02-09'}]).kind,'update');
  assert.equal(conversation([progress],thread).first.id,'C1');
  assert.equal(conversation([noise,employee('11:16','SoftRejectManagerInsertTaskType inserted manager task'),reply]).first.id,'C3');
});

test('A first request after only system events and a repeated request after a real hold each reopen exactly once',async()=>{
  const {threadHead,nextClientRequest}=await service('commentSelection.service');
  const original=client('09:00','Please check the deed.');
  const renewed={...original,time:'11:00'};
  const initial=threadHead([{...noise,time:'08:59'}]);
  const first=nextClientRequest({comments:[original]},initial);
  assert.ok(first?.client);
  assert.equal(nextClientRequest({comments:[renewed,original]},first),null);
  assert.equal(nextClientRequest({comments:[renewed,eta('10:30','Working on the request.'),original]},first),null);
  const hold=employee('10:30','Cannot Complete Order - Please advise about the deed.');
  assert.equal(nextClientRequest({comments:[progress,renewed,waiting,original]},first),null);
  const again=nextClientRequest({comments:[progress,renewed,hold,original]},first);
  assert.ok(again?.client);
  assert.equal(nextClientRequest({comments:[progress,renewed,hold,original]},again),null);
  const partial=employee('10:42','We corrected the vesting.');
  assert.equal(threadHead([progress,partial,old]).key,threadHead([old]).key);
});

test('Queued follow-up, selection repair, instruction result and next check share one current comment',async t=>{
  const {processQueue,planCheck,queueChangedRequest}=await import(sf+'worker.js');
  const {threadHead}=await service('commentSelection.service');
  const db=fixtureDB();
  db.write('old',{threadHead:threadHead([waiting,old]),status:'IGNORED'});
  const previous={firstSeen:100,record:'old',ready:true,status:'IGNORED'};
  const task={id:'abc',url:'https://example.invalid/',orderNumber:'TEST'};
  const run={id:'123',...planCheck([task],[['abc',previous]],true,200,false,'123')};
  assert.equal(run.orders.length,0);
  const snapshot={comments:thread,commentsVisible:true};
  assert.equal(queueChangedRequest(run,task,snapshot,previous,db),true);
  let count=0;
  await mock(t,async(_,prompt)=>{
    const input=JSON.parse(prompt.split('\n')[1]);
    assert.deepEqual(input.recentComments.map(row=>row.id),['C2','C3','C5','C6']);
    assert.equal(input.currentClientId,'C3');
    assert.equal(input.progressUpdateId,'C2');
    return ++count===1?{...instruction,selectedRole:'INTERNAL',selectedCommentId:'C2'}:instruction;
  });
  const page=portal(thread);
  page.documents=()=>assert.fail('An instruction needs no document evidence');
  await processQueue({run,db,config:{},portal:page,progress(){},save(){},check(){}});
  assert.equal(count,2);
  const row=run.orders[0],result=db.read(row.record);
  assert.equal(row.decisionBasis,'CLIENT_TASK');
  assert.equal(row.status,'ACCEPTED');
  assert.equal(result.commentAnalysis.selectedComment.text,reply.text);
  assert.deepEqual(result.documents,[]);
  assert.equal(queueChangedRequest({orders:[],scan:{}},task,snapshot,{...previous,record:row.record},db),false);
  const {totals,findings}=await import('../../gsheet_dashboard/frontend/src/searchfixReport.js');
  assert.equal(totals([row]).instructions,1);
  assert.equal(totals([{...row,review:{status:'ACCEPTED'}}]).instructions,0);
  assert.deepEqual(findings([{...row,categories:['TEST']}]),[]);
});

test('A correct current ID cannot authorize a copied historical discrepancy after a direction to proceed',async t=>{
  const {analyze}=await import(sf+'analysis.js');
  let calls=0;
  await mock(t,async()=>++calls===1?{...instruction,disposition:'ANALYZE',issues:[
    {issueType:'VESTING_DISCREPANCY',claim:'Check both owners.',requiredDocuments:['TYPED_REPORT']}]}:instruction);
  const result=await analyze(portal(thread),{},()=>{},()=>{});
  assert.equal(calls,2);
  assert.equal(result.decisionBasis,'CLIENT_TASK');
  assert.equal(result.issues.length,0);
});

test('Only related historical context can clarify a reply, and archived comments cannot be selected',async t=>{
  const {issueClassificationService:s}=await service('issueClassification.service');
  const prior=client('09:00','Product [Current Owner] (WFID:1234) Earlier instruction on the parcel.');
  const archive=[prior,{...prior,text:prior.text.replace('1234','4567')},
    client('08:00','Product [Other] (WFID:9087) Unrelated issue.'),
    {...client('08:00','Months ago'),date:'2026-07-01'},client('12:00','Stale local snapshot from a later run')];
  let calls=0;
  await mock(t,async(_,prompt)=>{
    const input=JSON.parse(prompt.split('\n')[1]);
    assert.deepEqual(input.earlierContext,[prior]);
    calls++;
    return {...instruction,selectedCommentId:'C99',contextCommentIds:[]};
  });
  const result=await s.analyzeComments([reply],[],false,archive);
  assert.equal(calls,2);
  assert.equal(result.terminal,'REVIEW_REQUIRED');
  assert.equal(result.commentAnalysis.selectedComment.text,reply.text);
});

test('A mixed instruction and complaint cannot be accepted as a task, and a partial correction does not close all claims',async t=>{
  const {issueClassificationService:s}=await service('issueClassification.service');
  const mixed=client('11:00','Proceed, but the deed is missing. Please verify the deed.');
  let calls=0;
  await mock(t,async(_,prompt)=>{
    calls++;
    const input=JSON.parse(prompt.split('\n')[1]);
    if(input.possiblePartialReplyId) {
      assert.equal(input.currentClientId,'C2');
      return {...instruction,selectedCommentId:'C2',contextCommentIds:['C1'],disposition:'ANALYZE',issues:[
        {issueType:'VESTING_DISCREPANCY',claim:'Check both owners.'},{issueType:'LEGAL_DESCRIPTION_MISMATCH',claim:'Verify acreage.'}]};
    }
    return {...instruction,selectedCommentId:'C2',contextCommentIds:[]};
  });
  const result=await s.analyzeComments([progress,mixed]);
  assert.equal(calls,2);
  assert.equal(result.terminal,'REVIEW_REQUIRED');
  const partial=await s.analyzeComments([employee('10:59','We have corrected the vesting.'),old]);
  assert.equal(partial.terminal,undefined);
  assert.equal(partial.issues.length,2);
});

test('An unnumbered second check stays visible when the classifier only returns the corrected claim',async t=>{
  const {issueClassificationService:s}=await service('issueClassification.service');
  const {requestParts}=await service('claimContext');
  const request=client('10:00','Check the vesting and verify the tax amount.');
  const comments=[employee('10:15','We have corrected the vesting.'),request];
  const first={issueType:'VESTING_DISCREPANCY',claim:'Check the vesting'};
  const second={issueType:'TAX_DISCREPANCY',claim:'verify the tax amount.'};
  let calls=0;
  await mock(t,async(_,prompt)=>{
    calls++;
    if(calls%2===0) assert.match(prompt,/Separate the following client requests/);
    return {...instruction,selectedCommentId:'C2',disposition:'ANALYZE',contextCommentIds:['C1'],
      issues:calls===2?[first,second]:[first]};
  });
  const repaired=await s.analyzeComments(comments);
  assert.deepEqual(repaired.issues.map(i=>i.issueType),[first.issueType,second.issueType]);
  const incomplete=await s.analyzeComments(comments);
  assert.equal(calls,4);
  assert.equal(incomplete.issues[0].issueType,first.issueType);
  assert.equal(incomplete.issues[1].claim,second.claim);
  assert.equal(incomplete.issues[1].decision,'REVIEW_REQUIRED');
  assert.deepEqual(requestParts('Check and verify the tax amount.'),[]);
  assert.deepEqual(requestParts('Check the vesting and verify the vesting.'),[]);
  assert.deepEqual(requestParts('Check the deed and mortgage together.'),[]);
});

test('A mismatched employee response cannot be used to ignore a client on either classification attempt',async t=>{
  const {issueClassificationService:s}=await service('issueClassification.service');
  const request=client('10:00','Please check deed 12345.');
  const comments=[employee('10:20','We fixed deed 98765.'),request];
  let calls=0;
  await mock(t,async()=>({...instruction,selectedCommentId:++calls===1?'C1':'C2',
    selectedRole:calls===1?'INTERNAL':'CLIENT',disposition:'IGNORED',contextCommentIds:[]}));
  const result=await s.analyzeComments(comments);
  assert.equal(calls,2);
  assert.equal(result.terminal,'REVIEW_REQUIRED');
  assert.equal(result.commentAnalysis.selectedComment.text,request.text);
});

test('Transient attachment failures retry only the affected read, never access denial or a changed listing',async()=>{
  const {Portal}=await import(sf+'portal.js');
  const page=new Portal({},()=>{},()=>{});
  page.files=['Tax.pdf','PA Snapshot.pdf','Index.pdf','PACER.pdf'].map(name=>({name,url:name}));
  const calls=[];
  page.attachment=async file=>{
    calls.push(file.name);
    if(file.name==='Index.pdf') throw Error('Attachment download failed (403).');
    if(file.name==='PACER.pdf') throw Error('Attachment listing changed.');
    if(file.name==='Tax.pdf' && calls.filter(name=>name===file.name).length===1) throw Error('Attachment download failed (503).');
    return Buffer.from('%PDF-1.6');
  };
  const result=await page.documents([{claim:'Check files',requiredDocuments:['TAX','PA','INDEX','PACER']}]);
  assert.deepEqual(calls.sort(),['Index.pdf','PA Snapshot.pdf','PACER.pdf','Tax.pdf','Tax.pdf']);
  assert.equal(result.uploaded.length,2);
  assert.equal(result.failures.length,2);
});

test('One unsuccessful document keeps the other verified file for an automatic retry, but never after an edit or restart',async t=>{
  const {analyze}=await import(sf+'analysis.js');
  const db=fixtureDB();
  const files=[{fileType:'TAX',fileName:'Tax',inlineText:'Tax 200'},{fileType:'PA',fileName:'PA',inlineText:'Parcel 5566'}];
  const page=portal([client('10:00','Check the parcel.')],files);
  const calls=[];
  let fail=true;
  await mock(t,async(_,prompt,stage)=>!stage?{...instruction,selectedCommentId:'C1',contextCommentIds:[],disposition:'ANALYZE',
    issues:[{issueType:'PARCEL_MISMATCH',claim:'Check the parcel.',requiredDocuments:['TAX','PA']}]}:
    {decision:'DISPUTED',supportingIds:['E1','E2'],reason:'The records agree.'},async(_,prompt,parts)=>{
    const targets=files.filter(f=>parts.some(p=>p.text.includes(f.inlineText)));
    calls.push(targets.map(f=>f.fileName));
    if(targets.length===1 && fail) throw Error('Local failure');
    return {evidence:targets.filter(f=>!fail || f.fileName!=='PA').map(f=>({
      document:f.fileName,quotedText:f.inlineText,finding:'Record read'}))};
  });
  const execute=retry=>analyze(page,{id:'example',reviewRetryId:retry},()=>{},()=>{},db);
  const first=await execute();
  assert.equal(first.status,'REVIEW_REQUIRED');
  assert.match(first.reason,/PA/);
  assert.equal(first.issues[0].evidence[0].quotedText,'Tax 200');
  assert.deepEqual(calls,[['Tax','PA'],['PA']]);
  fail=false;
  const result=await execute('1');
  assert.deepEqual(calls[2],['PA']);
  assert.ok(result.issues[0].evidence.some(e=>e.document==='Tax' && e.reused));
  assert.equal(result.status,'DISPUTED');
  fail=true;
  await execute();
  assert.deepEqual(calls.at(-2),['Tax','PA']);
  files[0].inlineText='Tax 201';
  await execute('2');
  assert.deepEqual(calls.at(-2),['Tax','PA']);
});

test('A PDF verification failure retries the affected file once and preserves a verified sibling from the same batch',async t=>{
  const {PDFDocument}=require('../extractor/node_modules/pdf-lib');
  const {documentAnalysisService:s}=await service('documentAnalysis.service');
  const make=async(fileName,text)=>{
    const pdf=await PDFDocument.create();
    const page=pdf.addPage();
    if(text) page.drawText(text);
    return {fileName,fileType:'TAX',bytes:Buffer.from(await pdf.save()),format:'pdf'};
  };
  const files=[await make('A.pdf','Tax paid 88'),await make('B.pdf','')];
  const calls=[];
  await mock(t,async()=>assert.fail('No verdict here'),async(_,prompt,parts)=>{
    calls.push(parts.filter(p=>p.inlineData).length);
    return {evidence:files.map(f=>({document:f.fileName,quotedText:'Tax paid 88',page:1,finding:'Amount paid'}))};
  });
  const issue={claim:'Check tax',requiredDocuments:['TAX']};
  const result=await s.analyzeForIssues([issue],files,{read:async()=>{throw Error('Local PDF reader failed');}});
  const rows=result.get(issue);
  assert.deepEqual(calls,[2,1]);
  assert.equal(rows.length,2);
  assert.equal(rows[0].document,'A.pdf');
  assert.equal(rows[0].verificationMethod,'embedded');
  assert.equal(rows[1].document,'B.pdf');
  assert.equal(rows[1].failureKind,'verification');
});

test('An interrupted comparison keeps independent verified claims and their quotes, and a quota hold still pauses',async t=>{
  const {analyze}=await import(sf+'analysis.js');
  const page=portal([client('10:00','Check tax and deed.')],[{fileName:'Tax',fileType:'TAX',inlineText:'Tax 25'},
    {fileName:'Package',fileType:'SEARCH_PACKAGE',inlineText:'Recorded deed 4477'}]);
  let pause=false,failedCalls=0,goodCalls=0;
  await mock(t,async(_,prompt,stage)=>{
    if(!stage) return {...instruction,selectedCommentId:'C1',contextCommentIds:[],disposition:'ANALYZE',issues:[
      {issueType:'TAX_DISCREPANCY',claim:'Check tax',requiredDocuments:['TAX']},
      {issueType:'DEED_DISCREPANCY',claim:'Check deed',requiredDocuments:['SEARCH_PACKAGE']}]};
    if(prompt.includes('Tax 25')) {
      failedCalls++;
      throw Object.assign(Error('Private error details'),{pause});
    }
    goodCalls++;
    return {decision:'DISPUTED',supportingIds:['E1'],reason:'The recorded deed matches.'};
  },async()=>({evidence:[
    {document:'Tax',issueIds:['I1'],finding:'Tax',quotedText:'Tax 25'},
    {document:'Package',issueIds:['I2'],finding:'Deed',quotedText:'Recorded deed 4477'}]}));
  const run=()=>analyze(page,{},()=>{},()=>{});
  const result=await run();
  assert.equal(failedCalls,2);
  assert.equal(goodCalls,1);
  assert.equal(result.status,'REVIEW_REQUIRED');
  assert.match(result.reason,/Tax/);
  assert.doesNotMatch(result.reason,/Private/);
  assert.equal(result.issues[1].decision,'DISPUTED');
  assert.equal(result.issues[1].evidence[0].quotedText,'Recorded deed 4477');
  pause=true;
  await assert.rejects(run(),error=>error.pause);
  assert.equal(goodCalls,1);
});
