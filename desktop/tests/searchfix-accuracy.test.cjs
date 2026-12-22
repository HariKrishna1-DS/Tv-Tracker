const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const {PDFDocument}=require('../extractor/node_modules/pdf-lib');
const sf='../extractor/searchfix/';
const service=name=>import(sf+'services/'+name+'.js');
const comment={date:'2026-12-22',time:'15:07:00',author:'Client',text:'Check the parcel and chain.'};
const before=Date.parse('2026-12-22T12:38:00'),after=Date.parse('2026-12-22T22:30:00');
const classification=issues=>({selectedRole:'CLIENT',selectedCommentId:'C1',roleReason:'Client',selectionReason:'Current',
  contextCommentIds:[],disposition:'ANALYZE',issues});
const sample=(fileType,fileName,inlineText,timestamp=before)=>({fileType,fileName,inlineText,timestamp});
const syntheticPortal=(uploaded,extra={})=>({open:async()=>({comments:[comment]}),unchanged(){},files:uploaded.map(f=>({name:f.fileName})),
  manifestVerified:true,documents:async()=>({uploaded,failed:[]}),...extra});
async function mock(t,handlers) {
  const {geminiService}=await service('gemini.service');
  const original={...geminiService};
  Object.assign(geminiService,handlers);
  t.after(()=>{for(const k of Object.keys(handlers)) delete geminiService[k];Object.assign(geminiService,original);});
}

test('manager reads loaded Shared rows and checklists without running links, rejects wrong orders and actions',async()=>{
  const {readSupportingView}=await import(sf+'page-reader.js');
  const orderId='00000000-0000-0000-0000-000000000001';
  const origin='https://tv.datatracetitle.com';
  const location=new URL(origin+'/Orders/attachment/Manager/'+orderId);
  function row(n,name,action='openAttachment') {
    const id='10000000-0000-0000-0000-'+String(n).padStart(12,'0');
    const body={id,querySelector:s=>s.includes('lastrow')?{textContent:'Attached by Viewer on 12/22/2026 @ 12:38:00 PM'}:null};
    return {getAttribute:key=>({href:'javascript:void(0)',onclick:action+"('"+id+"')"}[key]),textContent:name,
      getClientRects:()=>[],click(){assert.fail('Never click a filename');},
      closest:s=>s==='tbody'?body:s.includes('#tblSharedAttachments')||s==='td.filenameCell'?{}:null};
  }
  const links=[row(1,'Example_TypedReport.pdf'),row(2,'Checklist.xlsx')];
  const document={title:'Attachment Manager',body:{innerText:''},querySelectorAll:q=>q==='a[href]'?links:[],querySelector:()=>null};
  const read=vm.runInNewContext('('+readSupportingView.toString()+')',{URL,location,document});
  const view=read('Demo',orderId,'attachments');
  assert.equal(view.complete,true);
  assert.equal(view.attachments.length,2);
  assert.equal(view.attachments[0].location,'Shared');
  assert.equal(view.attachments[0].timestamp,before);
  assert.match(view.attachments[1].url,/AttachmentViewer\.aspx\?PublicAttachmentId=/);
  links.push(row(3,'Bad.pdf','editAttachment'));
  const bad=read('Demo',orderId,'attachments');
  assert.equal(bad.attachments.length,2);
  assert.equal(bad.complete,false);
  assert.throws(()=>read('Demo','other','attachments'),/Cannot confirm/);
});

test('retains earlier report and same-name revisions, deduplicates bytes, and does not open TA for optional notes',async()=>{
  const {Portal}=await import(sf+'portal.js');
  const {prepareSources}=await import(sf+'analysis.js');
  const doc=await PDFDocument.create();
  doc.addPage().drawText('Section 12',{x:50,y:400});
  const old=Buffer.from(await doc.save());
  doc.addPage().drawText('Section 22',{x:50,y:400});
  const changed=Buffer.from(await doc.save());
  const portal=new Portal({},()=>{},()=>{});
  portal.files=[{url:'1',name:'Test_TypedReport.pdf',timestamp:before,location:'Shared'},
    {url:'2',name:'Test_TypedReport.pdf',timestamp:after,location:'Attachments'},
    {url:'3',name:'copy_TypedReport.pdf',timestamp:after}];
  portal.attachment=async file=>file.url==='2'?changed:old;
  portal.support=portal.typingAssistant=()=>assert.fail('Unnecessary portal action');
  const {uploaded,failed}=await portal.documents([{requiredDocuments:['TYPED_REPORT'],supportingDocuments:['TA']}]);
  const sources=prepareSources(uploaded,comment,failed);
  assert.equal(failed.length,0);
  assert.equal(sources.length,2);
  assert.equal(new Set(sources.map(s=>s.fileName)).size,2);
  assert.equal(sources.find(s=>s.timing==='before').location,'Shared');
  assert.equal(sources.find(s=>s.timing==='after').location,'Attachments');
  assert.deepEqual(sources.find(s=>s.timing==='before').bytes,old);
});

test('reads real Excel shared strings and cells with row references, never evaluates formulas',async()=>{
  const {utils,write}=await import('../../gsheet_dashboard/eta/vendor/xlsx.mjs');
  const {checklistText}=await service('checklist');
  const {sourceChunks,attachmentFormat}=await service('documentSources.service');
  const book=utils.book_new(),sheet=utils.aoa_to_sheet([['Document','Rule'],['THR','If unavailable, add a note'],[123,'Name']]);
  sheet.B3={t:'s',v:'UNTRUSTED_CACHE',f:'CONCAT("A","B")'};
  utils.book_append_sheet(book,sheet,'Rules');
  const file={fileName:'Checklist.xlsx',fileType:'CHECKLIST',bytes:Buffer.from(write(book,{bookType:'xlsx',type:'buffer',bookSST:true}))};
  file.format=attachmentFormat(file);
  assert.equal(file.format,'xlsx');
  const [chunk]=await Array.fromAsync(sourceChunks(file));
  assert.match(chunk.text,/sheet1.xml row 2 \| THR \| If unavailable, add a note/);
  assert.match(chunk.text,/formula omitted/);
  assert.doesNotMatch(chunk.text,/UNTRUSTED_CACHE|CONCAT/);
  await assert.rejects(checklistText(Buffer.from('invalid workbook')));
});

test('a broken PDF cannot suppress its Word counterpart or the authorized report reader',async()=>{
  const {Portal}=await import(sf+'portal.js');
  const portal=new Portal({},()=>{},()=>{});
  const word=require('node:fs').readFileSync(require('node:path').join(__dirname,'fixtures','typed-report.docx'));
  portal.files=['pdf','docx'].map(ext=>({name:'Example_TypedReport.'+ext,timestamp:before,location:'Shared',url:ext}));
  const calls=[];
  portal.attachment=async file=>{
    calls.push(file.url);
    return file.url==='pdf'?Buffer.from('%PDF-broken'):word;
  };
  portal.support=async kind=>{
    calls.push(kind);
    return kind==='tasks'?{typingModuleUrl:'fixture'}:sample('TYPED_REPORT','Report preview','Preview text');
  };
  const run=()=>portal.documents([{requiredDocuments:['TYPED_REPORT']}]);
  const first=await run();
  assert.deepEqual(calls,['pdf','docx']);
  assert.equal(first.uploaded[0].format,'docx');
  assert.ok(first.uploaded[0].inlineText);
  assert.equal(first.failures.length,0);
  portal.files.pop();
  const second=await run();
  assert.deepEqual(calls.slice(2),['pdf','tasks','exam']);
  assert.equal(second.uploaded[0].inlineText,'Preview text');
});

test('an unrelated text file cannot substitute for Typing Assistant, and optional notes never open TA',async()=>{
  const {Portal}=await import(sf+'portal.js');
  const portal=new Portal({},()=>{},()=>{});
  portal.files=[{isTxt:true,name:'Chat.txt',timestamp:after}];
  portal.attachment=async file=>Buffer.from(file.name==='Chat.txt'?'Unrelated note':'--NAME SEARCHED--');
  assert.equal(await portal.typingAssistant(true),'');
  portal.files.push({isTxt:true,name:'Example_TA.txt',timestamp:before});
  assert.equal(await portal.typingAssistant(true),'--NAME SEARCHED--');
});

test('old instructions are contextual, bad comment IDs get one repair, independent claims cannot silently disappear',async t=>{
  const {issueClassificationService}=await service('issueClassification.service');
  const {claimContext}=await service('claimContext');
  const comments=[{...comment,text:'1. Check parcel acreage. 2. Check chain.'},
    ...Array.from({length:17},(_,i)=>({...comment,date:'2026-12-21',text:'Auto-suspend '+i})),
    {...comment,date:'2026-12-05',text:'Original instructions: use parcel ID 6789.'}];
  const issues=[{issueType:'PARCEL_MISMATCH',claim:'Check parcel acreage'},{issueType:'CHAIN_BREAK',claim:'Check chain'}];
  let calls=0;
  await mock(t,{generateJSON:async(_,prompt)=>{
    calls++;
    assert.doesNotMatch(prompt,/6789/);
    if(calls===1) return {...classification(issues),contextCommentIds:['C19']};
    return classification(calls===2?issues:issues.slice(0,1));
  }});
  const result=await issueClassificationService.analyzeComments(comments,[]);
  assert.equal(result.issues.length,2);
  assert.equal(calls,2);
  const older=claimContext(issues[0],result.commentAnalysis,comments);
  assert.equal(older.length,1);
  assert.equal(older[0].timing,'before');
  assert.match(older[0].text,/6789/);
  const missed=await issueClassificationService.analyzeComments(comments);
  assert.equal(missed.issues[0].issueType,'PARCEL_MISMATCH');
  assert.equal(missed.issues[1].decision,'REVIEW_REQUIRED');
  assert.match(missed.issues[1].claim,/Check chain/);
  assert.match(missed.issues[1].reason,/omitted/);
  assert.equal(calls,4);
});

test('required sources follow the claim, preserving explicit draft, map, VM and THR requirements',async()=>{
  const {documentSelectionService:s}=await service('documentSelection.service');
  const [chain,parcel,explicit,missing,vm]=s.selectRequiredDocuments([
    {issueType:'CHAIN_BREAK',claim:'Check deed and chain',requiredDocuments:['SEARCH_PACKAGE','THR']},
    {issueType:'PARCEL_MISMATCH',claim:'Check acreage in the typed report',requiredDocuments:['PA','SEARCH_PACKAGE','MAP','TA']},
    {issueType:'PARCEL_MISMATCH',claim:'Check TA and parcel map',requiredDocuments:['SEARCH_PACKAGE','MAP']},
    {issueType:'THR_DISCREPANCY',claim:'THR missing',requiredDocuments:['THR']},
    {issueType:'VENDOR_REQUIREMENT_DISCREPANCY',claim:'VM requires Patriot',requiredDocuments:['PATRIOT']}
  ],[{name:'NO OPEN MORTGAGE CHECKLIST.pdf'}]);
  assert.deepEqual(chain.requiredDocuments,['SEARCH_PACKAGE']);
  assert.deepEqual(parcel.requiredDocuments,['PA','SEARCH_PACKAGE','TYPED_REPORT']);
  assert.ok(explicit.requiredDocuments.includes('MAP') && explicit.requiredDocuments.includes('TA'));
  assert.equal(missing.conditionalTHR,true);
  assert.deepEqual(missing.requiredDocuments,['CHECKLIST','TYPED_REPORT']);
  assert.ok(vm.requiredDocuments.includes('VENDOR_MANAGEMENT'));
});

test('shared evidence is read once and an automatic retry retains only verified, unchanged issues',async t=>{
  const {analyze}=await import(sf+'analysis.js');
  const files=[sample('SEARCH_PACKAGE','Package','Recorded deed 4477. Book 325.')];
  const portal=syntheticPortal(files);
  const issues=[{issueType:'CHAIN_BREAK',claim:'Check chain',requiredDocuments:['SEARCH_PACKAGE']},
    {issueType:'DEED_DISCREPANCY',claim:'Check deed',requiredDocuments:['SEARCH_PACKAGE']}];
  let calls=0,verdicts=0;
  const cache=new Map(),db={read:k=>cache.get(k),write:(k,v)=>cache.set(k,v)};
  await mock(t,{generateJSON:async(_,prompt,stage)=>{
    if(!stage) return classification(issues);
    verdicts++;
    assert.equal(JSON.parse(prompt).evidence[0].quotedText,'Recorded deed 4477');
    return {decision:verdicts===2?'REVIEW_REQUIRED':'DISPUTED',reason:'Recorded deed 4477.',supportingIds:['E1']};
  },generateContentWithFiles:async(_,prompt,parts)=>{
    calls++;
    assert.equal(parts.length,1);
    assert.equal(prompt.includes('Check chain'),calls!==2);
    return {evidence:[{document:'Package',issueIds:calls===2?['I1']:['I1','I2'],quotedText:'Recorded deed 4477',finding:'Document 4477'}]};
  }});
  const run=task=>analyze(portal,{id:'abc',...task},()=>{},()=>{},db);
  const first=await run({});
  assert.equal(first.status,'REVIEW_REQUIRED');
  assert.equal(calls,1);
  assert.equal(verdicts,2);
  const second=await run({reviewRetryId:'run-2'});
  assert.equal(second.status,'DISPUTED');
  assert.equal(second.issues[0].reused,true);
  assert.equal(verdicts,3);
  files[0].inlineText+=' Updated page.';
  await run({reviewRetryId:'run-3'});
  assert.equal(verdicts,5);
  await run({});
  assert.equal(verdicts,7);
});

test('bad citation is repaired only for that source, and a quota pause propagates unchanged',async t=>{
  const {documentAnalysisService}=await service('documentAnalysis.service');
  const files=[sample('TAX','tax','Tax 200'),sample('PA','pa','Parcel 99')];
  let calls=0;
  await mock(t,{generateContentWithFiles:async(_,prompt,parts)=>{
    calls++;
    if(calls===1) return {evidence:[{document:'tax',quotedText:'Tax 200',finding:'Amount'},
      {document:'pa',quotedText:'not in source',finding:'Wrong'}]};
    if(calls===2) {
      assert.equal(parts.length,1);
      assert.match(parts[0].text,/Parcel 99/);
      return {evidence:[{document:'pa',quotedText:'Parcel 99',finding:'Parcel'}]};
    }
    throw Object.assign(Error('Gemini rate limit'),{pause:true});
  }});
  const issue={claim:'Check parcel',requiredDocuments:['PA','TAX']};
  const evidence=await documentAnalysisService.analyzeDocumentsForIssue(issue,files);
  assert.deepEqual(evidence.map(item=>item.quotedText),['Tax 200','Parcel 99']);
  await assert.rejects(documentAnalysisService.analyzeDocumentsForIssue(issue,files),e=>e.pause);
});

test('a deed found for one claim is visible to the chain check without transferring conclusions or unrelated records',async t=>{
  const {documentAnalysisService}=await service('documentAnalysis.service');
  const files=[sample('SEARCH_PACKAGE','Package','Warranty Deed 1234. Mortgage 5678.')];
  const issues=['VESTING_DISCREPANCY','CHAIN_BREAK'].map(issueType=>({issueType,claim:'Check chain',requiredDocuments:['SEARCH_PACKAGE']}));
  await mock(t,{generateContentWithFiles:async()=>({evidence:[
    {document:'Package',issueIds:['I1'],quotedText:'Warranty Deed 1234',finding:'Names in deed'},
    {document:'Package',issueIds:['I1'],quotedText:'Mortgage 5678',finding:'Mortgage recorded'},
    {document:'Package',issueIds:['I2'],evidenceStatus:'NO_MATCH',finding:'No entries found'}
  ]})});
  const evidence=(await documentAnalysisService.analyzeForIssues(issues,files)).get(issues[1]);
  assert.deepEqual(evidence.filter(item=>item.relatedClaim).map(item=>item.quotedText),['Warranty Deed 1234']);
});

test('page cross-check detects adjacent-page quotes and distinguishes unavailable OCR',async()=>{
  const {checkPages,pageMatch}=await service('pageQuotes');
  const source={pageCount:3};
  const item={quotedText:'9.45 chains',page:1};
  await checkPages(source,[item],async()=>({1:'9.50 chains',2:'9.45 chains'}));
  assert.equal(pageMatch(source,item),'neighbor');
  assert.equal(pageMatch(source,{...item,page:2}),'matched');
  assert.equal(pageMatch(source,{...item,page:3}),'unverified');
  assert.equal(pageMatch(source,{...item,quotedText:'9.5 chains'}),'mismatch');
});

test('real Windows OCR of synthetic pages preserves the original page number',{skip:process.env.SEARCHFIX_TEST_OCR!=='1'},async()=>{
  const {readPages}=await service('pageQuotes');
  const pdf=await PDFDocument.create();
  for(const number of [123456,654321])pdf.addPage().drawText('Parcel '+number+', Section 20',{x:80,y:480});
  const text=await readPages(await pdf.save(),[2]);
  assert.match(text[2],/654321/);
  assert.equal(text[1],undefined);
});

test('the original report and exact checklist exception can establish compliance, a later explanation cannot',async t=>{
  const {analyze}=await import(sf+'analysis.js');
  const issue={issueType:'THR_DISCREPANCY',claim:'THR missing',requiredDocuments:['THR']};
  const files=[sample('CHECKLIST','Mortgage checklist.pdf','If THR unavailable, add a note'),
    sample('TYPED_REPORT','Typed Report.pdf','THR not available'),sample('TYPED_REPORT','Revised Typed Report.pdf','Revised report',after)];
  const portal=syntheticPortal(files);
  await mock(t,{generateJSON:async(_,prompt,stage)=>{
    if(!stage) return classification([issue]);
    const payload=JSON.parse(prompt);
    assert.deepEqual(payload.requiredDocuments,['CHECKLIST','TYPED_REPORT']);
    return {decision:'DISPUTED',reason:'The original report records the permitted exception.',supportingIds:['E1','E2']};
  },generateContentWithFiles:async()=>({evidence:files.map(f=>({document:f.fileName,quotedText:f.inlineText,finding:f.inlineText}))})});
  const run=()=>analyze(portal,{},()=>{},()=>{});
  assert.equal((await run()).status,'DISPUTED');
  files[1].timestamp=after;
  assert.equal((await run()).status,'REVIEW_REQUIRED');
  files[1].timestamp=before;
  files[0].inlineText='Verify checklist';
  assert.equal((await run()).status,'REVIEW_REQUIRED');
});

test('unsupported IDs, later revisions, incomplete name lists and tax snapshots cannot settle a claim',async t=>{
  const {decisionEngine}=await service('decision.service');
  let decision='DISPUTED',reason='The cited page matches.';
  await mock(t,{generateJSON:async()=>({decision,reason,supportingIds:['E1']})});
  const evaluate=(claim,type,quote,extra={})=>decisionEngine.evaluateIssueDecision({
    claim,issueType:type==='INDEX'?'NAME_SEARCH_MISSING':'MISSING_DOCUMENT',requiredDocuments:[type]},
    [{evidenceStatus:'CITED',sourceType:type,document:'Source',finding:quote,quotedText:quote,...extra}]);
  assert.equal((await evaluate('Tax certificate missing','TAX','Tax year 2026')).decision,'REVIEW_REQUIRED');
  assert.equal((await evaluate('Tax certificate missing','TAX','Tax certificate 2026')).decision,'DISPUTED');
  assert.equal((await evaluate('Verify name in typed report','TYPED_REPORT','Example',{timing:'after'})).decision,'REVIEW_REQUIRED');
  decision='ACCEPTED';
  reason='Map 4393 is incorrect.';
  assert.equal((await evaluate('Incorrect map 4393','MAP','Map 4421')).decision,'REVIEW_REQUIRED');
  reason='The quoted list omits the requested name.';
  assert.equal((await evaluate('Name missing from index','INDEX','Names: A, B')).decision,'REVIEW_REQUIRED');
  assert.equal((await evaluate('Name missing from index','INDEX','Names: A, B',{completeList:true})).decision,'ACCEPTED');
});

test('conflicting parcel snapshots stop a verdict, identical snapshots do not',async()=>{
  const {conflictingCopies}=await service('verdictChecks');
  const entry=(file,value)=>({document:file,field:'parcelId',value,quotedText:'Parcel '+value,sourceType:'PA'});
  assert.match(conflictingCopies([entry('A','123-2'),entry('B','123-3')]),/Different parcelId/);
  assert.equal(conflictingCopies([entry('A','123-2'),entry('B','1232')]),undefined);
});

test('a written parcel mismatch can be established without a map or draft, but a different final digit cannot be invented',async t=>{
  const {analyze}=await import(sf+'analysis.js');
  const issue={issueType:'LEGAL_DESCRIPTION_MISMATCH',claim:'Check the acreage and parcel ID in the typed report',
    requiredDocuments:['TYPED_REPORT','TA','PA','SEARCH_PACKAGE','MAP','LEGAL_DESCRIPTION']};
  const files=[sample('PA','Assessment','Parcel 22-510-02, 7.11 acres'),
    sample('SEARCH_PACKAGE','Records','Warranty Deed, 9.12 acres'),
    sample('TYPED_REPORT','Report','Exhibit A, 9.12 acres')];
  const portal=syntheticPortal(files);
  let reason='Parcel 22-510-02 shows 7.11 acres in Assessment, while Records and Report show 9.12 acres.';
  await mock(t,{generateJSON:async(_,prompt,stage)=>{
    if(!stage) return classification([issue]);
    assert.deepEqual(JSON.parse(prompt).requiredDocuments,['TYPED_REPORT','PA','SEARCH_PACKAGE']);
    return {decision:'ACCEPTED',reason,supportingIds:['E1','E2','E3']};
  },generateContentWithFiles:async()=>({evidence:files.map(f=>({document:f.fileName,quotedText:f.inlineText,finding:f.inlineText}))})});
  const run=()=>analyze(portal,{},()=>{},()=>{});
  assert.equal((await run()).status,'ACCEPTED');
  reason=reason.replace('510-02','510-03');
  assert.match((await run()).reason,/full parcel number/);
  reason='The recorded area is 11.9 acres.';
  assert.equal((await run()).status,'REVIEW_REQUIRED');
});

test('wrong-page PDF finding gets one focused retry and is never silently renumbered',{skip:process.env.SEARCHFIX_TEST_OCR!=='1'},async t=>{
  const {documentAnalysisService}=await service('documentAnalysis.service');
  const pdf=await PDFDocument.create();
  for(const number of [123456,654321])pdf.addPage().drawText('Parcel '+number+', Section 20',{x:80,y:480});
  const file={fileType:'PA',fileName:'Snapshot.pdf',bytes:Buffer.from(await pdf.save()),format:'pdf'};
  let calls=0;
  await mock(t,{generateContentWithFiles:async(_,prompt)=>{
    calls++;
    if(calls===2) assert.match(prompt,/different page/);
    return {evidence:[{document:file.fileName,page:calls,quotedText:'Parcel 654321',finding:'Parcel number'}]};
  }});
  const [finding]=await documentAnalysisService.analyzeDocumentsForIssue({issueType:'PARCEL_MISMATCH',claim:'Parcel ID',requiredDocuments:['PA']},[file]);
  assert.equal(calls,2);
  assert.equal(finding.page,2);
  assert.equal(finding.verification,'matched');
});

test('a wrong attachment type cannot prove a missing attachment dispute',async t=>{
  const {issueClassificationService}=await service('issueClassification.service');
  await mock(t,{generateJSON:async()=>({...classification([{issueType:'MISSING_DOCUMENT',
    claim:'Missing PACER attachment',decision:'DISPUTED',targetAttachmentNames:['Tax.pdf'],reason:'Present'}]),disposition:'DISPUTED'})});
  const result=await issueClassificationService.analyzeComments([comment],[{name:'Tax.pdf'}]);
  assert.equal(result.terminal,'REVIEW_REQUIRED');
});

test('an unclassified client request cannot cancel the other claims or select evidence',async t=>{
  const {analyze}=await import(sf+'analysis.js');
  const files=[sample('SEARCH_PACKAGE','Package','Recorded deed 4477')];
  const portal=syntheticPortal(files);
  const issues=[{issueType:'CHAIN_BREAK',claim:'Check chain',requiredDocuments:['SEARCH_PACKAGE']},
    {issueType:'UNSUPPORTED',claim:'Explain the exception',requiredDocuments:['TA'],decision:'DISPUTED'},
    {issueType:'TAX_DISCREPANCY',claim:'Check tax',requiredDocuments:['TAX']}];
  const calls=[];
  portal.documents=async selected=>{
    assert.deepEqual(selected.map(i=>i.issueType),['CHAIN_BREAK','TAX_DISCREPANCY']);
    return {uploaded:files};
  };
  await mock(t,{generateJSON:async(_,prompt,stage)=>{
    if(!stage) return classification(issues);
    calls.push(JSON.parse(prompt).issueType);
    return {decision:'DISPUTED',reason:'Recorded deed 4477.',supportingIds:['E1']};
  },generateContentWithFiles:async(_,prompt)=>{
    assert.doesNotMatch(prompt,/Explain the exception/);
    return {evidence:[{document:'Package',issueIds:['I1'],quotedText:'Recorded deed 4477',finding:'Recorded deed 4477'},
      {document:'Package',issueIds:['I2'],evidenceStatus:'NO_MATCH',finding:'No tax document.'}]};
  }});
  const result=await analyze(portal,{},()=>{},()=>{});
  assert.deepEqual(calls,['CHAIN_BREAK']);
  assert.equal(result.status,'REVIEW_REQUIRED');
  assert.equal(result.suggestion,null);
  assert.deepEqual(result.issues.map(i=>i.decision),['DISPUTED','REVIEW_REQUIRED','REVIEW_REQUIRED']);
  assert.equal(result.issues[1].claim,'Explain the exception');
  assert.deepEqual(result.issues[1].evidence,[]);
  assert.deepEqual(result.documentCheck.missing,['TAX']);
});

test('an omitted heading stays visible, with no guesses about which evidence supports it',async t=>{
  const {issueClassificationService}=await service('issueClassification.service');
  const comments=[{...comment,text:'Product (WFID:123) Vesting: Confirm grantees. Legal Description: Check 7.83 acres. Chain of Title: Find the deed. Missing Documents: Check instrument 12345.'}];
  const issues=[{issueType:'VESTING_DISCREPANCY',claim:'Confirm grantees'},
    {issueType:'CHAIN_BREAK',claim:'Find the deed'},{issueType:'MISSING_DOCUMENT',claim:'Check instrument 12345'}];
  let calls=0;
  await mock(t,{generateJSON:async()=>{calls++;return classification(issues);}});
  const route=await issueClassificationService.analyzeComments(comments);
  assert.equal(calls,2);
  assert.equal(route.issues.length,4);
  assert.equal(route.issues[1].decision,'REVIEW_REQUIRED');
  assert.match(route.issues[1].claim,/Legal Description: Check 7.83 acres/);
});

test('partial attachment claims keep only independently verified file decisions',async t=>{
  const {analyze}=await import(sf+'analysis.js');
  const portal=syntheticPortal([],{files:[{name:'PACER.pdf'}]});
  const claims=['PACER','Patriot'].map(name=>({issueType:'MISSING_DOCUMENT',claim:'Missing '+name+' attachment',
    targetAttachmentNames:['PACER.pdf'],decision:'DISPUTED',reason:'File listed'}));
  await mock(t,{generateJSON:async()=>({...classification(claims),disposition:'DISPUTED'})});
  const run=()=>analyze(portal,{},()=>{},()=>{});
  const result=await run();
  assert.equal(result.status,'REVIEW_REQUIRED');
  assert.equal(result.documentCheck.mode,'list');
  assert.deepEqual(result.issues.map(i=>i.decision),['DISPUTED','REVIEW_REQUIRED']);
  portal.manifestVerified=false;
  assert.ok((await run()).issues.every(i=>i.decision==='REVIEW_REQUIRED'));
});

test('a failed supporting source has no veto over a verified claim, failure of a required source does',async t=>{
  const {analyze}=await import(sf+'analysis.js');
  const {documentReport}=await import('../../gsheet_dashboard/frontend/src/searchfixReport.js');
  const issue={issueType:'CHAIN_BREAK',claim:'Compare deeds in chain',requiredDocuments:['SEARCH_PACKAGE','THR']};
  const failures=[{name:'THR.pdf',type:'THR'}];
  const portal=syntheticPortal([],{documents:async()=>({uploaded:[sample('SEARCH_PACKAGE','Deeds','Recorded deed')],failures})});
  await mock(t,{generateJSON:async(_,prompt,stage)=>stage?{decision:'DISPUTED',reason:'Chain supported.',supportingIds:['E1']}:classification([issue]),
    generateContentWithFiles:async()=>({evidence:[{document:'Deeds',quotedText:'Recorded deed',finding:'Recorded deed'}]})});
  const run=()=>analyze(portal,{},()=>{},()=>{});
  const disputed=await run();
  assert.equal(disputed.status,'DISPUTED');
  const report=documentReport(disputed);
  assert.deepEqual(report.required,['SEARCH_PACKAGE']);
  assert.deepEqual(report.groups.analyzed.map(f=>f.name),['Deeds']);
  assert.deepEqual(report.groups.skipped.map(f=>f.name),['THR.pdf']);
  failures.push({name:'Second package.pdf',type:'SEARCH_PACKAGE'});
  const review=await run();
  assert.equal(review.status,'REVIEW_REQUIRED');
  assert.equal(documentReport(review).groups.skipped.length,3);
  assert.equal(documentReport(review).groups.analyzed.length,0);
});

test('document reporting distinguishes an empty search, a filename decision and an unclassified order',async t=>{
  const {analyze}=await import(sf+'analysis.js');
  const {documentReport}=await import('../../gsheet_dashboard/frontend/src/searchfixReport.js');
  let route=classification([{issueType:'TYPING_ERROR',claim:'Check the typed report',requiredDocuments:['TYPED_REPORT']}]);
  await mock(t,{generateJSON:async()=>route,generateContentWithFiles:async()=>assert.fail('Unexpected document request')});
  const portal=syntheticPortal([],{documents:async()=>({uploaded:[],failed:['Typed Report unavailable in attachments and the Typing Module']})});
  const run=()=>analyze(portal,{},()=>{},()=>{});
  const empty=await run();
  assert.equal(empty.documentCheck.emptyManifest,true);
  assert.deepEqual(documentReport(empty).missing,['TYPED_REPORT']);
  assert.equal(documentReport(empty).total,0);
  assert.match(documentReport(empty).warnings[0],/Typed Report unavailable/);
  portal.files=[{name:'PACER.pdf'}];
  route={...classification([{issueType:'MISSING_DOCUMENT',decision:'DISPUTED',claim:'Missing PACER attachment',
    targetAttachmentNames:['PACER.pdf'],reason:'Listed'}]),disposition:'DISPUTED'};
  const list=documentReport(await run());
  assert.equal(list.mode,'list');
  assert.equal(list.listed.length,1);
  assert.equal(list.total,0);
  route=classification([{issueType:'INVALID',claim:'Check documents'}]);
  assert.equal(documentReport(await run()).mode,'unplanned');
});

test('document counts deduplicate claims and distinguish partly read sources, no match, unreadable and unknown history',async()=>{
  const {documentReport}=await import('../../gsheet_dashboard/frontend/src/searchfixReport.js');
  const documents=['A','B','C','D','E'].map(name=>({name,type:'SEARCH_PACKAGE'}));
  const issue={requiredDocuments:['SEARCH_PACKAGE'],evidence:[
    {document:'A',evidenceStatus:'CITED'},{document:'A',evidenceStatus:'UNREADABLE',finding:'One page unreadable'},
    {document:'B',evidenceStatus:'NO_MATCH'},{document:'C',field:'documentAnalysisStatus',finding:'Could not read the source.'},
    {document:'D',evidenceStatus:'CONFLICTING'}]};
  const report=documentReport({documents,issues:[issue,{...issue,reused:true}]});
  assert.equal(report.total,5);
  assert.deepEqual(report.required,['SEARCH_PACKAGE']);
  assert.deepEqual(report.groups.analyzed.map(f=>f.name),['B','D']);
  assert.deepEqual(report.groups.partial.map(f=>f.name),['A']);
  assert.equal(report.groups.partial[0].note,'One page unreadable');
  assert.deepEqual(report.groups.skipped.map(f=>f.name),['C']);
  assert.deepEqual(report.groups.unknown.map(f=>f.name),['E']);
  assert.equal(documentReport({status:'REVIEW_REQUIRED'}).mode,'history');
});

test('a single analyzed package can cover two requirements only with cited component evidence',async t=>{
  const {analyze}=await import(sf+'analysis.js');
  const {documentReport}=await import('../../gsheet_dashboard/frontend/src/searchfixReport.js');
  const issue={issueType:'NAME_SEARCH_MISSING',claim:'Check PACER',requiredDocuments:['PACER','SEARCH_PACKAGE']};
  const portal=syntheticPortal([sample('SEARCH_PACKAGE','Package','PACER search')]);
  let documentTypes=['PACER'];
  await mock(t,{generateJSON:async(_,p,stage)=>stage?{decision:'REVIEW_REQUIRED',reason:'Check details'}:classification([issue]),
    generateContentWithFiles:async()=>({evidence:[{document:'Package',documentTypes,quotedText:'PACER search',finding:'PACER search'}]})});
  const run=async()=>documentReport(await analyze(portal,{},()=>{},()=>{}));
  const covered=await run();
  assert.equal(covered.required.length,2);
  assert.equal(covered.groups.analyzed.length,1);
  assert.deepEqual(covered.missing,[]);
  documentTypes=[];
  assert.deepEqual((await run()).missing,['PACER']);
});
