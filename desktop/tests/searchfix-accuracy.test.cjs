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
const fileIssue=(claim,name)=>({issueType:'MISSING_DOCUMENT',claim,reason:name?'Listed':'Not listed',
  decision:name?'DISPUTED':'ACCEPTED',requiredDocuments:[],targetAttachmentNames:name?[name]:[]});
const fileRoute=(...issues)=>({...classification(issues),disposition:issues.some(i=>i.decision==='ACCEPTED')?'ACCEPTED':'DISPUTED'});
async function mock(t,handlers) {
  const {geminiService}=await service('gemini.service');
  const original={...geminiService};
  Object.assign(geminiService,handlers);
  t.after(()=>{for(const k of Object.keys(handlers)) delete geminiService[k];Object.assign(geminiService,original);});
}

test('list punctuation separates section and acreage while preserving decimals, references and thousands',async()=>{
  const {quoteMatches}=await service('pageQuotes');
  for(const sep of [', ','. ','; ']) {
    const text='Section 20'+sep+'7.83 acres';
    assert.ok(quoteMatches(text,'7.83 acres'));
    assert.ok(quoteMatches(text,'Section 20'));
    assert.ok(!quoteMatches(text,'83 acres'));
    assert.ok(!quoteMatches(text,'20.7'));
  }
  for(const id of ['62433','50706']) assert.ok(quoteMatches('Instruments 62433, 50706',id));
  assert.equal(quoteMatches('Amount 1,234.56','234.56'),false);
  assert.equal(quoteMatches('Reference I50706','150706'),false);
});

async function testPDF(...texts) {
  const pdf=await PDFDocument.create();
  for(const line of texts) {
    const page=pdf.addPage([600,800]);
    if(line) page.drawText(line,{x:40,y:510,size:10});
  }
  return Buffer.from(await pdf.save());
}

test('original PDF reaches Gemini before embedded text is verified and no OCR transcript is uploaded',async t=>{
  const {documentAnalysisService}=await service('documentAnalysis.service');
  const file={fileName:'Legal.pdf',fileType:'LEGAL_DESCRIPTION',bytes:await testPDF('Section 20, 7.83 acres')};
  const copy=Buffer.from(file.bytes);
  const issue={claim:'Check area',requiredDocuments:['LEGAL_DESCRIPTION']};
  await mock(t,{generateContentWithFiles:async(_,prompt,parts)=>{
    assert.deepEqual(Buffer.from(parts[1].inlineData.data,'base64'),copy);
    assert.doesNotMatch(prompt,/7\.83/);
    return {evidence:[{sourceId:'S1',document:'legal.PDF',page:1,quotedText:'7.83 acres',finding:'Area'}]};
  }});
  const evidence=await documentAnalysisService.analyzeForIssues([issue],[file],{read:()=>assert.fail('Embedded text already matched')});
  const [row]=evidence.get(issue);
  assert.equal(row.verificationMethod,'embedded');
  assert.equal(row.document,'Legal.pdf');
  assert.deepEqual(file.bytes,copy);
});

test('visual recheck sends only the original page and rendering, never local readings or the previous answer',async t=>{
  const {documentAnalysisService}=await service('documentAnalysis.service');
  const file={fileName:'Scan.pdf',fileType:'PA',bytes:await testPDF('','','')};
  const issue={claim:'Verify instrument number',requiredDocuments:['PA']};
  const box=[240,120,380,760];
  let calls=0;
  await mock(t,{generateContentWithFiles:async(_,prompt,parts,count)=>{
    calls++;
    assert.doesNotMatch(JSON.stringify([prompt,parts.map(p=>p.text)]),/SECRET|150706|I50706|150776/);
    if(calls===2) {
      assert.equal(count,1);
      assert.equal(parts[1].inlineData.mimeType,'application/pdf');
      assert.equal(parts[3].inlineData.mimeType,'image/jpeg');
      assert.equal(parts[3].inlineData.data,'aW1hZ2U=');
    }
    return {evidence:[{sourceId:'S1',page:calls===1?2:1,box,field:'instrumentNumber',
      quotedText:calls===1?'Instrument 150776':'Instrument I50706',finding:'Instrument'}]};
  }});
  const result=await documentAnalysisService.analyzeForIssues([issue],[file],{
    read:async(_,pages)=>Object.fromEntries(pages.map(n=>[n,'SECRET Instrument 150706'])),
    render:async(_,page,region)=>{
      assert.equal(page,1);
      assert.deepEqual(region,box);
      return {image:'aW1hZ2U=',text:'SECRET Instrument I50706'};
    }
  });
  assert.equal(calls,2);
  const [row]=result.get(issue);
  assert.equal(row.verificationMethod,'detail');
  assert.equal(row.page,2);
  assert.equal(row.rechecked,true);
  assert.doesNotMatch(JSON.stringify(row),/SECRET|aW1hZ2U=/);
});

test('a repeat from the same model cannot settle a disputed ID without independent pre-request evidence',async t=>{
  const {documentAnalysisService}=await service('documentAnalysis.service');
  const {checkVerdict}=await service('verdictChecks');
  const scan={fileName:'Scan.pdf',fileType:'PA',bytes:await testPDF(''),digest:'one',timing:'before'};
  const tax={fileName:'Tax.pdf',fileType:'TAX',bytes:await testPDF('Instrument I50706'),digest:'two',timing:'before'};
  const issue={claim:'Verify instrument',requiredDocuments:['PA','TAX']};
  await mock(t,{generateContentWithFiles:async(_,prompt,parts)=>({evidence:[scan,tax]
    .filter(file=>parts.some(p=>p.text?.includes(file.fileName)))
    .map(file=>({document:file.fileName,page:1,field:'instrumentNumber',quotedText:'Instrument I50706',finding:'Reference'}))})});
  const inspect=async files=>(await documentAnalysisService.analyzeForIssues([issue],files,{
    read:async()=>({1:'Instrument 150706'}),render:async()=>({image:'aW1hZ2U=',text:'Instrument 150706'})
  })).get(issue);
  for(const files of [[scan],[scan,{...tax,timing:'after'}],[scan,{...tax,digest:'one'}]]) {
    const rows=await inspect(files);
    assert.equal(rows.find(r=>r.document===scan.fileName).failureKind,'verification');
  }
  const rows=await inspect([scan,tax]);
  const reference=rows.find(r=>r.document===scan.fileName);
  assert.equal(reference.verification,'corroborated');
  assert.match(checkVerdict(issue,rows,[reference],'DISPUTED','Check'),/Tax.pdf/);
  assert.equal(checkVerdict(issue,rows,rows,'DISPUTED','Instrument I50706'),undefined);
});

test('embedded text, Windows full page and detailed crop agree on synthetic acreage',{skip:process.env.SEARCHFIX_TEST_OCR!=='1'},async()=>{
  const {renderDetail,readPages,quoteMatches}=await service('pageQuotes');
  const doc=await PDFDocument.create();
  const page=doc.addPage([600,800]);
  page.drawText('Section 20, 7.83 acres',{x:80,y:510});
  page.drawText('OTHER LINE',{x:80,y:155});
  const bytes=await doc.save();
  const original=await readPages(bytes,[1]);
  assert.ok(quoteMatches(original[1],'7.83 acres'));
  const detail=await renderDetail(bytes,1,[320,100,390,540]);
  assert.ok(quoteMatches(detail.text,'7.83 acres'));
  assert.doesNotMatch(detail.text,/OTHER/i);
  assert.equal(Buffer.from(detail.image,'base64').readUInt16BE(0),0xffd8);
});

test('retry allowance is independent for every omitted source and bad source IDs never cross files',async t=>{
  const {documentAnalysisService}=await service('documentAnalysis.service');
  const files=Array.from({length:6},(_,i)=>sample('TAX','Tax '+i,'Reference '+(i+1000)));
  const issue={claim:'Check references',requiredDocuments:['TAX']};
  let attempts=0;
  await mock(t,{generateContentWithFiles:async(_,prompt,parts)=>{
    if(++attempts===1) return {evidence:[{sourceId:'S2',document:'Tax 0',quotedText:'Reference 1000',finding:'Wrong source'}]};
    assert.equal(parts.length,1);
    const i=attempts-2;
    return {evidence:[{sourceId:'S'+(i+1),issueIds:['I1'],quotedText:files[i].inlineText,finding:'Reference'}]};
  }});
  const evidence=await documentAnalysisService.analyzeDocumentsForIssue(issue,files);
  assert.equal(attempts,7);
  assert.deepEqual(evidence.map(e=>e.document),files.map(f=>f.fileName));
  assert.ok(evidence.every(e=>e.rechecked && e.verification==='text'));
});

test('merged instrument and checklist requests remain five independent questions even after a repeated merge',async t=>{
  const {issueClassificationService}=await service('issueClassification.service');
  const {documentSelectionService}=await service('documentSelection.service');
  const {requestParts}=await service('claimContext');
  const issues=[
    {issueType:'VESTING_DISCREPANCY',claim:'Vesting: Check owners.'},
    {issueType:'LEGAL_DESCRIPTION_MISMATCH',claim:'Legal Description: Verify 7.83 acres in Section 20.'},
    {issueType:'CHAIN_BREAK',claim:'Chain of Title: Inspect probate G/17 and the affidavit.'},
    {issueType:'MISSING_DOCUMENT',claim:'Missing Documents: Investigate instrument references 62433 and I50706 in the Tax Sheet and provide recorded documents For NO MORTGAGE CHECKLIST THR is Not available in Attatments Please Advice.'}
  ];
  const text='Product [Test] (WFID:123) '+issues.map(i=>i.claim).join(' ');
  assert.equal(requestParts(text).length,5);
  let calls=0;
  await mock(t,{generateJSON:async()=>{calls++;return classification(issues);}});
  const route=await issueClassificationService.analyzeComments([{...comment,text}]);
  const result=documentSelectionService.selectRequiredDocuments(route.issues,[{name:'No mortgage checklist.pdf'}]);
  assert.equal(calls,2);
  assert.equal(result.length,5);
  assert.deepEqual(result[3].requiredDocuments,['TAX','SEARCH_PACKAGE']);
  assert.doesNotMatch(result[3].claim,/THR/i);
  assert.ok(result[4].conditionalTHR);
  assert.deepEqual(result[4].requiredDocuments,['CHECKLIST','TYPED_REPORT']);
  assert.doesNotMatch(result[4].claim,/62433/);
});

test('each asserted instrument and date must be backed by full identifiers in the quotes',async()=>{
  const {checkVerdict}=await service('verdictChecks');
  const issue={issueType:'MISSING_DOCUMENT',claim:'Check instrument references 62433 and I50706.',requiredDocuments:['TAX']};
  const check=(quote,reason='Complete')=>{
    const rows=[{document:'Tax',sourceType:'TAX',quotedText:quote}];
    return checkVerdict(issue,rows,rows,'DISPUTED',reason);
  };
  assert.match(check('62433 and 150706'),/I50706/);
  assert.match(check('62433 and I50706','Instrument 50706'),/50706/);
  assert.match(check('62433 and I50706','Recorded 12/12/2026'),/date/);
  assert.equal(check('62433 and I50706 recorded 12/12/2026','Recorded 12/12/2026'),undefined);
});

test('a verdict cannot use omitted, invented, duplicate or wrongly numbered PDF confirmations',async t=>{
  const {decisionEngine}=await service('decision.service');
  const issue={issueType:'TAX_DISCREPANCY',claim:'Confirm tax',requiredDocuments:['TAX']};
  const file={fileType:'TAX',fileName:'Tax.pdf',bytes:await testPDF('','Tax 200')};
  const item={document:file.fileName,page:2,sourceType:'TAX',evidenceStatus:'CITED',quotedText:'Tax 200',finding:'Tax amount'};
  const correct={id:'E1',page:2,quotedText:'Tax 200'};
  let checks;
  await mock(t,{generateJSON:async(_,prompt,stage,parts,pages)=>{
    assert.equal(stage,'documents');
    assert.equal(pages,1);
    assert.equal(parts[1].inlineData.mimeType,'application/pdf');
    assert.match(parts[0].text,/"originalPages":\[2\]/);
    assert.deepEqual(JSON.parse(prompt).attachedPageIds,['E1']);
    return {decision:'DISPUTED',reason:'Tax confirmed.',supportingIds:['E1'],pageChecks:checks};
  }});
  for(checks of [undefined,[{...correct,id:'E2'}],[{...correct,page:1}],[{...correct,quotedText:'Tax 20'}],[correct,correct],[correct]]) {
    const response=await decisionEngine.evaluateIssueDecision(issue,[item],[file]);
    assert.equal(response.decision,checks?.length===1 && checks[0]===correct?'DISPUTED':'REVIEW_REQUIRED');
  }
  const missing=await decisionEngine.evaluateIssueDecision(issue,[item],[]);
  assert.equal(missing.decision,'REVIEW_REQUIRED');
  assert.match(missing.reason,/Tax\.pdf/);
});

test('large verdicts verify all distinct cited pages in bounded groups and propagate quota pauses',async t=>{
  const {decisionEngine}=await service('decision.service');
  const issue={issueType:'TAX_DISCREPANCY',claim:'Check records',requiredDocuments:['TAX']};
  const evidence=Array.from({length:18},(_,i)=>({document:'Tax.pdf',sourceType:'TAX',page:Math.min(i+1,17),
    evidenceStatus:'CITED',finding:'Recorded',quotedText:'Record '+Math.min(i+1,17)}));
  const file={fileType:'TAX',fileName:'Tax.pdf',bytes:await testPDF(...evidence.slice(0,17).map(row=>row.quotedText))};
  const checks=evidence.map((row,i)=>({page:row.page,id:'E'+(i+1),quotedText:row.quotedText}));
  let blocked=true;
  await mock(t,{generateContentWithFiles:async(_,prompt,parts,pages)=>{
    if(blocked) throw Object.assign(Error('Daily quota'),{pause:true});
    assert.equal(pages,16);
    assert.equal((await PDFDocument.load(Buffer.from(parts[1].inlineData.data,'base64'))).getPageCount(),16);
    assert.equal(JSON.parse(prompt).references.length,16);
    return {pageChecks:checks.slice(0,16)};
  },generateJSON:async(_,prompt,stage,parts,pages)=>{
    assert.equal(pages,1);
    assert.equal(JSON.parse(prompt).previouslyChecked.length,16);
    assert.deepEqual(JSON.parse(prompt).attachedPageIds,['E17','E18']);
    return {decision:'DISPUTED',reason:'Recorded',supportingIds:['E1','E17'],pageChecks:checks.slice(16)};
  }});
  await assert.rejects(decisionEngine.evaluateIssueDecision(issue,evidence,[file]),e=>e.pause);
  blocked=false;
  assert.equal((await decisionEngine.evaluateIssueDecision(issue,evidence,[file])).decision,'DISPUTED');
});

test('a verified quotation does not validate a different extracted instrument value',async t=>{
  const {documentAnalysisService}=await service('documentAnalysis.service');
  const file=sample('TAX','Tax','Instrument I50706');
  const issue={claim:'Check instrument',requiredDocuments:['TAX']};
  let reads=0;
  await mock(t,{generateContentWithFiles:async()=>{
    reads++;
    return {evidence:[{document:'Tax',quotedText:'Instrument I50706',field:'instrumentNumber',
      value:'150706',finding:'Instrument'}]};
  }});
  const [failure]=await documentAnalysisService.analyzeDocumentsForIssue(issue,[file]);
  assert.equal(reads,2);
  assert.match(failure.finding,/value differs/);
  assert.equal(failure.failureKind,'verification');
});

test('standalone probate and affidavit are supplemental only for the claims that reference them',async()=>{
  const {selectEvidenceAttachments}=await import(sf+'core.js');
  const {documentSelectionService}=await service('documentSelection.service');
  const {relevantEvidenceFiles}=await service('evidenceCoverage.service');
  const {checkVerdict}=await service('verdictChecks');
  const attachments=['a_Probate.pdf','b_affidavit.pdf','Search package.pdf','c_cost.pdf'].map((name,i)=>({name,url:String(i)}));
  const issues=documentSelectionService.selectRequiredDocuments(['Check Probate G/17','Check Affidavit 2010/526']
    .map(claim=>({claim,issueType:'CHAIN_BREAK',requiredDocuments:['SEARCH_PACKAGE']})),attachments);
  const files=selectEvidenceAttachments(attachments,['RECORDED_DOCUMENT','SEARCH_PACKAGE'],issues)
    .map(f=>({fileName:f.name,fileType:f.type}));
  assert.equal(files.length,3);
  for(const [i,issue] of issues.entries()) {
    const relevant=relevantEvidenceFiles(issue,files);
    assert.deepEqual(relevant.map(f=>f.fileName),['Search package.pdf',attachments[i].name]);
    const unrelated=[{document:'Search package.pdf',sourceType:'SEARCH_PACKAGE',quotedText:'Name A'}];
    assert.match(checkVerdict(issue,unrelated,unrelated,'DISPUTED','Verified'),/cited record/);
  }
});

test('five independent questions use the original PDFs through classification, evidence, verification and verdict',async t=>{
  const {analyze}=await import(sf+'analysis.js');
  const requests=[
    {issueType:'VESTING_DISCREPANCY',claim:'Vesting: Compare the Tax Sheet and PA to the Typed Report and recorded documents.',requiredDocuments:['TYPED_REPORT']},
    {issueType:'LEGAL_DESCRIPTION_MISMATCH',claim:'Legal Description: Check deed acreage against the complete recorded legal description.',requiredDocuments:['SEARCH_PACKAGE']},
    {issueType:'CHAIN_BREAK',claim:'Chain of Title: Check Probate B/34 and Affidavit 2017/86.',requiredDocuments:['SEARCH_PACKAGE']},
    {issueType:'MISSING_DOCUMENT',claim:'Missing Documents: Check instrument references 72531 and I41209 in Tax Sheet owner history. For NO OPEN MORTGAGE CHECKLIST THR not available in attachments.'}
  ];
  const records=[
    ['TAX','Owners A and B. Instruments 72531 and I41209.'],
    ['PA','Owners A and B.'],
    ['TYPED_REPORT','Owner A. THR not available.'],
    ['SEARCH_PACKAGE','Acquisition deed to A and B. Section 20, 7.83 acres. Instruments 72531 and I41209. Probate B/34.'],
    ['LEGAL_DESCRIPTION','Section 20, 7.83 acres.'],
    ['CHECKLIST','If THR is not available, note it on the original report.']
  ];
  const sources=await Promise.all(records.map(async ([fileType,text])=>({
    fileType,fileName:fileType+'.pdf',bytes:await testPDF(text),timestamp:before
  })));
  const portal=syntheticPortal(sources,{open:async()=>({comments:[{...comment,text:requests.map(i=>i.claim).join(' ')}]})});
  const expected=['ACCEPTED','DISPUTED','REVIEW_REQUIRED','DISPUTED','DISPUTED'];
  const observed=new Set();
  await mock(t,{generateContentWithFiles:async(_,prompt,parts)=>{
    const checklist=JSON.parse(prompt.split('Source checklist: ')[1]);
    const evidence=checklist.flatMap(({sourceId,document,issueIds},i)=>{
      const index=sources.findIndex(s=>s.fileName===document);
      assert.deepEqual(Buffer.from(parts[i*2+1].inlineData.data,'base64'),sources[index].bytes);
      return issueIds.map(id=>({sourceId,document,page:1,issueIds:[id],field:'reference',
        quotedText:records[index][1],finding:records[index][1]}));
    });
    return {evidence};
  },generateJSON:async(_,prompt,stage,parts,count)=>{
    if(!stage) return classification(requests);
    const {issueType,evidence}=JSON.parse(prompt);
    const i=[...requests.map(q=>q.issueType),'THR_DISCREPANCY'].indexOf(issueType);
    assert.ok(i>=0);
    observed.add(i);
    const cited=evidence.filter(row=>!row.relatedClaim);
    assert.equal(count,cited.length);
    for(let j=0;j<parts.length;j+=2) {
      const original=sources.find(s=>parts[j].text.includes('"'+s.fileName+'"'));
      assert.deepEqual(Buffer.from(parts[j+1].inlineData.data,'base64'),original.bytes);
    }
    // Simulate a confident but unsupported chain decision. The application
    // must withhold that one result, even if Gemini repeats it.
    return {decision:i===0?'ACCEPTED':'DISPUTED',supportingIds:cited.map(r=>r.id),
      reason:['The report omitted owner B.','The deed matches at 7.83 acres.','Chain verified.',
        'Both instruments were found.','The pre-request note satisfies the checklist.'][i],
      pageChecks:cited.map(({id,page,quotedText})=>({id,page,quotedText}))};
  }});
  const result=await analyze(portal,{id:'fixture',state:'AL'},()=>{},()=>{});
  assert.deepEqual([...observed],[0,1,2,3,4],JSON.stringify(result.issues.map(i=>[i.claim,i.reason])));
  assert.deepEqual(result.issues.map(i=>i.decision),expected);
  assert.equal(result.status,'REVIEW_REQUIRED');
  assert.match(result.reason,/Affidavit 2017\/86/);
  assert.doesNotMatch(JSON.stringify(result),/inlineData|application\/pdf/);
});

test('quote matching tolerates layout and printing differences, never edited names, dates or identifiers',async()=>{
  const {quoteMatches}=await service('pageQuotes');
  assert.equal(quoteMatches('John T. O’Neil\nParcel: MM / 280 – 7 . 83 acres',"John T O'Neil Parcel: MM/280 - 7.83 acres"),true);
  for(const [source,quote] of [
    ['John T. Knight','John F Knight'],['Jane Smith','Jane Smit'],['7.83 acres','7.8'],['17.83 acres','7.83 acres'],
    ['17.83 acres','83 acres'],['1,234.00','234'],['09/15/2026','09/15/2025'],['09/15/2026','15/2026'],
    ['Instrument I50706','Instrument 150706'],['I50706','50706'],['624337','62433'],['MM/280','MM/28'],
    ['Parcel 22-510-02','22-510'],['Page 2','...']
  ]) assert.equal(quoteMatches(source,quote),false,quote);
});

test('OCR retries only unresolved pages at another resolution, caches both passes and covers long batches',async()=>{
  const {checkPages,pageMatch}=await service('pageQuotes');
  const source={pageCount:16},calls=[];
  const items=Array.from({length:16},(_,i)=>({page:i+1,quotedText:'Parcel '+(100+i)}));
  const read=async(_,pages,size)=>{
    calls.push({pages,size});
    return Object.fromEntries(pages.map(p=>[p,p===14&&size===2200?'Parcel 999':'Parcel '+(99+p)]));
  };
  await checkPages(source,items,read);
  await checkPages(source,items,read);
  assert.equal(calls.length,3);
  assert.deepEqual(calls.at(-1),{pages:[14],size:3100});
  assert.ok(items.every(item=>pageMatch(source,item)==='matched'));
  assert.equal(pageMatch(source,{page:14,quotedText:'999 Parcel 113'}),'mismatch');
});

test('only failed PDF pages and claims are retried, retaining valid findings and original page numbers',async t=>{
  const {documentAnalysisService}=await service('documentAnalysis.service');
  const pdf=await PDFDocument.create();
  for(let n=1;n<=6;n++) pdf.addPage([400+n,600]);
  const file={fileType:'PA',fileName:'Snapshot.pdf',format:'pdf',bytes:Buffer.from(await pdf.save())};
  const issue={claim:'Check parcel',requiredDocuments:['PA']},other={claim:'Check owner',requiredDocuments:['PA']};
  let calls=0;
  const row=(page,quotedText,props={})=>({document:file.fileName,issueIds:['I1'],page,quotedText,field:'parcelId',finding:'Reference',...props});
  await mock(t,{generateContentWithFiles:async(_,prompt,parts,count)=>{
    if(++calls===1) return {evidence:[row(1,'Parcel 101'),row(3,'Parcel 303'),row(6,'Parcel 606'),
      row(1,'Jane Smith',{issueIds:['I2'],field:'owner'})]};
    assert.equal(count,2);
    assert.doesNotMatch(prompt,/Check owner|Parcel 101/);
    const subset=await PDFDocument.load(Buffer.from(parts[1].inlineData.data,'base64'));
    assert.deepEqual(subset.getPages().map(p=>p.getWidth()),[403,406]);
    return {evidence:[row(1,'Parcel 103',{repairId:'R1'}),row(2,'Parcel 106',{repairId:'R2',completeList:true})]};
  }});
  const read=async(_,pages)=>Object.fromEntries(pages.map(p=>[p,'Parcel '+(100+p)+' Jane Smith']));
  const result=await documentAnalysisService.analyzeForIssues([issue,other],[file],{read});
  assert.equal(calls,2);
  assert.deepEqual(result.get(issue).map(f=>[f.page,f.quotedText,f.verification]),[
    [1,'Parcel 101','matched'],[3,'Parcel 103','matched'],[6,'Parcel 106','matched']]);
  assert.equal(result.get(issue)[2].completeList,false);
  assert.equal(result.get(other)[0].quotedText,'Jane Smith');
});

test('an unresolved quote preserves good evidence and cannot be cleared with a duplicate or NO_MATCH',async t=>{
  const {documentAnalysisService}=await service('documentAnalysis.service');
  const {decisionEngine}=await service('decision.service');
  const {documentReport}=await import('../../gsheet_dashboard/frontend/src/searchfixReport.js');
  const issue={claim:'Check tax',requiredDocuments:['TAX']};
  const good={document:'Tax.txt',quotedText:'Amount 12',field:'amount',finding:'Tax amount'};
  let calls=0;
  await mock(t,{generateContentWithFiles:async()=>({evidence:++calls===1?[good,
    {...good,quotedText:'Amount 120'},{...good,field:'parcel',quotedText:'Parcel 555'}]:
    [{...good,repairId:'R1'},{...good,repairId:'R2',field:'parcel',quotedText:'',evidenceStatus:'NO_MATCH'}]}),
    generateJSON:async()=>assert.fail('A necessary quote could not be verified')});
  const evidence=await documentAnalysisService.analyzeDocumentsForIssue(issue,[sample('TAX','Tax.txt','Amount 12')]);
  assert.equal(evidence[0].quotedText,'Amount 12');
  assert.deepEqual(evidence.slice(1).map(item=>item.failureKind),['verification','verification']);
  assert.equal((await decisionEngine.evaluateIssueDecision(issue,evidence)).decision,'REVIEW_REQUIRED');
  const report=documentReport({documents:[{name:'Tax.txt',type:'TAX'}],issues:[{...issue,evidence}]});
  assert.equal(report.groups.partial.length,1);
  assert.equal(report.groups.skipped.length,0);
});

test('explicit references keep tax, PA, recorded evidence and checklist requirements stable',async()=>{
  const {documentSelectionService:s}=await service('documentSelection.service');
  const {selectEvidenceAttachments}=await import(sf+'core.js');
  const files=['Map.pdf','Tax.pdf','B_Search Package.pdf','A_Search Package.pdf','No Open Mortgage Checklist.pdf']
    .map((name,i)=>({name,url:String(i),timestamp:1234}));
  const [vesting,missing,legal,checklist,index]=s.selectRequiredDocuments([
    {issueType:'VESTING_DISCREPANCY',claim:'Tax Sheet and PA differ from typed report. Verify with recorded documents.',requiredDocuments:['TYPED_REPORT']},
    {issueType:'MISSING_DOCUMENT',claim:'Investigate instrument references in tax sheet owner history.',requiredDocuments:['INDEX','TAX']},
    {issueType:'LEGAL_DESCRIPTION_MISMATCH',claim:'Verify 7.83 acres against deed and recorded legal description.',requiredDocuments:['PA']},
    {issueType:'THR_DISCREPANCY',claim:'THR not available for mortgage checklist.',requiredDocuments:['CHECKLIST']},
    {issueType:'CHAIN_BREAK',claim:'Check both probates against the index.',requiredDocuments:['SEARCH_PACKAGE']}
  ],files);
  assert.deepEqual(vesting.requiredDocuments.sort(),['PA','SEARCH_PACKAGE','TAX','TYPED_REPORT']);
  assert.deepEqual(missing.requiredDocuments.sort(),['SEARCH_PACKAGE','TAX']);
  assert.ok(missing.supportingDocuments.includes('INDEX'));
  assert.ok(index.requiredDocuments.includes('INDEX'));
  assert.ok(legal.requiredDocuments.includes('LEGAL_DESCRIPTION') && legal.supportingDocuments.includes('MAP'));
  assert.equal(checklist.conditionalTHR,true);
  assert.deepEqual(selectEvidenceAttachments(files,['SEARCH_PACKAGE']),selectEvidenceAttachments([...files].reverse(),['SEARCH_PACKAGE']));
});

test('a text repair uses a continuous excerpt, without claiming list completeness',async t=>{
  const {documentAnalysisService}=await service('documentAnalysis.service');
  const file=sample('TA','Notes','Other facts\n'.repeat(500)+'Recording reference 62433\n'+'End of notes\n'.repeat(400));
  const issue={claim:'Check recording',requiredDocuments:['TA']};
  let calls=0;
  await mock(t,{generateContentWithFiles:async(_,prompt,parts)=>{
    if(++calls===2) {
      assert.doesNotMatch(parts[0].text,/character 0\./);
      assert.ok(parts[0].text.length<3000);
      assert.match(parts[0].text,/Recording reference 62433/);
    }
    return {evidence:[{document:'Notes',field:'instrument',finding:'Reference',completeList:true,
      quotedText:'Recording reference '+(calls===1?'62434':'62433')}]};
  }});
  const [finding]=await documentAnalysisService.analyzeDocumentsForIssue(issue,[file]);
  assert.equal(calls,2);
  assert.equal(finding.quotedText,'Recording reference 62433');
  assert.equal(finding.completeList,false);
});

test('a blank scan cannot corroborate a quote or turn into a successful empty retry',async t=>{
  const {documentAnalysisService}=await service('documentAnalysis.service');
  const issue={claim:'Check amount',requiredDocuments:['TAX']};
  const pdf=await PDFDocument.create();
  pdf.addPage();
  const file={fileType:'TAX',fileName:'Blank.pdf',format:'pdf',bytes:Buffer.from(await pdf.save())};
  let calls=0;
  await mock(t,{generateContentWithFiles:async()=>({evidence:[{
    document:file.fileName,finding:'Amount',quotedText:++calls===1?'Tax 300':'',page:1}]})});
  const result=await documentAnalysisService.analyzeForIssues([issue],[file],{read:async()=>({1:' '})});
  assert.equal(calls,2);
  assert.equal(result.get(issue)[0].failureKind,'unreadable');
  assert.equal(result.get(issue)[0].quotedText,'');
});

test('a partial read does not block a different verified claim on the same file',async t=>{
  const {analyze}=await import(sf+'analysis.js');
  const {documentReport}=await import('../../gsheet_dashboard/frontend/src/searchfixReport.js');
  const portal=syntheticPortal([sample('SEARCH_PACKAGE','Records','Deed 62433. Parcel 12345.')]);
  const issues=[{issueType:'DEED_DISCREPANCY',claim:'Check recorded deed',requiredDocuments:['SEARCH_PACKAGE']},
    {issueType:'PARCEL_MISMATCH',claim:'Check parcel',requiredDocuments:['SEARCH_PACKAGE']}];
  let calls=0,verdicts=0;
  await mock(t,{generateJSON:async(_,prompt,stage)=>{
    if(!stage) return classification(issues);
    verdicts++;
    assert.equal(JSON.parse(prompt).clientClaim,issues[0].claim);
    assert.doesNotMatch(prompt,/12346/);
    return {decision:'DISPUTED',supportingIds:['E1'],reason:'Deed 62433 is present.'};
  },generateContentWithFiles:async()=>({evidence:++calls===1?[
    {document:'Records',issueIds:['I1'],quotedText:'Deed 62433',finding:'Deed'},
    {document:'Records',issueIds:['I2'],quotedText:'Parcel 12346',finding:'Wrong reference'}
  ]:[]})});
  const result=await analyze(portal,{},()=>{},()=>{});
  assert.equal(verdicts,1);
  assert.equal(result.status,'REVIEW_REQUIRED');
  assert.deepEqual(result.issues.map(i=>i.decision),['DISPUTED','REVIEW_REQUIRED']);
  assert.equal(documentReport(result).groups.partial.length,1);
});

test('missing, inaccessible, unreadable and unverified bundle contents are distinct',async t=>{
  const {analyze}=await import(sf+'analysis.js');
  const {documentReport}=await import('../../gsheet_dashboard/frontend/src/searchfixReport.js');
  const portal=syntheticPortal([],{documents:async()=>({uploaded:[],failures:[
    {name:'Index.pdf',type:'INDEX',failureKind:'unreadable'},
    {name:'Tax.pdf',type:'TAX',failureKind:'unavailable'}]})});
  await mock(t,{generateJSON:async()=>classification([{claim:'Check records',issueType:'TAX_DISCREPANCY',
    requiredDocuments:['INDEX','TAX','PA']}])});
  const result=await analyze(portal,{},()=>{},()=>{});
  const report=documentReport(result);
  assert.deepEqual(report.absent,['PA']);
  assert.deepEqual(report.unverified,[]);
  assert.equal(report.groups.unavailable[0].name,'Tax.pdf');
  assert.equal(report.groups.unreadable[0].name,'Index.pdf');
  assert.equal(report.groups.skipped.length,0);
  assert.deepEqual(documentReport({documentCheck:{mode:'files',missing:['PA'],absentTypes:[]}}).unverified,['PA']);
});

test('five parcel claims keep independent verdicts, stable source selection and a specific unresolved quote',async t=>{
  const {analyze}=await import(sf+'analysis.js');
  const {documentReport}=await import('../../gsheet_dashboard/frontend/src/searchfixReport.js');
  const issues=[
    {issueType:'VESTING_DISCREPANCY',claim:'Tax sheet and PA show two owners but the typed report shows one. Check recorded documents.',requiredDocuments:['TYPED_REPORT']},
    {issueType:'LEGAL_DESCRIPTION_MISMATCH',claim:'Confirm 7.83 acres against the deed and complete recorded legal description.',requiredDocuments:['SEARCH_PACKAGE']},
    {issueType:'CHAIN_BREAK',claim:'Verify both probates in the chain.',requiredDocuments:['SEARCH_PACKAGE']},
    {issueType:'MISSING_DOCUMENT',claim:'Investigate instrument references 62433 in the tax sheet.',requiredDocuments:['TAX','INDEX']},
    {issueType:'THR_DISCREPANCY',claim:'THR not available for mortgage checklist.',requiredDocuments:['THR']}
  ];
  const files=[
    sample('TAX','Tax sheet','Owners A and B. Instrument 62433.'),
    sample('PA','PA snapshot','Owners A and B.'),
    sample('TYPED_REPORT','Typed report','Owner A. THR not available.'),
    sample('SEARCH_PACKAGE','Search package','Deed to A and B, 7.83 acres. Probate G/17. Instrument 62433.'),
    sample('LEGAL_DESCRIPTION','Legal','7.83 acres.'),
    sample('CHECKLIST','Mortgage checklist','If THR is unavailable, add a note.'),
    sample('MAP','Map','Parcel map.')
  ];
  const portal=syntheticPortal(files,{open:async()=>({comments:[{...comment,text:issues.map((issue,i)=>(i+1)+'. '+issue.claim).join(' ')}]})});
  const decisions=['ACCEPTED','DISPUTED','REVIEW_REQUIRED','DISPUTED','DISPUTED'];
  let reads=0,verdicts=0;
  await mock(t,{generateJSON:async(_,prompt,stage)=>{
    if(!stage) return classification(issues);
    const {clientClaim,evidence}=JSON.parse(prompt);
    const i=issues.findIndex(issue=>issue.claim===clientClaim);
    assert.notEqual(i,2);
    assert.doesNotMatch(prompt,/G\/71/);
    verdicts++;
    return {decision:decisions[i],reason:['The deed names both owners and the typed report names one.',
      'The deed matches the legal description at 7.83 acres.','','Instrument 62433 is present.',
      'The original note meets the checklist rule.'][i],supportingIds:evidence.filter(f=>f.evidenceStatus==='CITED').map(f=>f.id)};
  },generateContentWithFiles:async(_,prompt,parts)=>{
    if(++reads===2) {
      assert.equal(parts.length,1);
      assert.match(prompt,/Verify both probates/);
      assert.doesNotMatch(prompt,/Confirm 7.83/);
      return {evidence:[]};
    }
    const row=(index,...ids)=>({document:files[index].fileName,issueIds:ids.map(n=>'I'+n),
      quotedText:files[index].inlineText,finding:files[index].inlineText});
    return {evidence:[row(0,1,4),row(1,1),row(2,1,5),row(3,1,2,3,4),row(4,2),row(5,5),row(6,2),
      {...row(3,3),quotedText:'Probate G/71',finding:'Second probate'}]};
  }});
  const result=await analyze(portal,{},()=>{},()=>{});
  assert.deepEqual(result.issues.map(i=>i.decision),decisions);
  assert.equal(result.status,'REVIEW_REQUIRED');
  assert.equal(verdicts,4);
  assert.equal(reads,2);
  const report=documentReport(result);
  assert.equal(report.required.length,6);
  assert.deepEqual(report.missing,[]);
  assert.equal(report.groups.analyzed.length,6);
  assert.equal(report.groups.partial[0].name,'Search package');
  assert.match(report.groups.partial[0].note,/quoted text/);
});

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

test('native second OCR pass reads text on the page edge without inventing text on blank pages',{skip:process.env.SEARCHFIX_TEST_OCR!=='1'},async()=>{
  const {readPages}=await service('pageQuotes');
  const pdf=await PDFDocument.create();
  pdf.addPage().drawText('SHEET 1 OF 2');
  pdf.addPage();
  const result=await readPages(await pdf.save(),[1,2],3100);
  assert.match(result[1],/SHEET 1 OF 2/i);
  assert.equal(result[2],'');
});

test('the original report and exact checklist exception can establish compliance, a later explanation cannot',async t=>{
  const {analyze}=await import(sf+'analysis.js');
  const issue={issueType:'THR_DISCREPANCY',claim:'THR missing',requiredDocuments:['THR']};
  const files=[sample('CHECKLIST','Mortgage checklist.pdf','If THR unavailable, add a note'),
    sample('TYPED_REPORT','Typed Report.pdf','THR not available'),sample('TYPED_REPORT','Revised Typed Report.pdf','Revised report',after)];
  const portal=syntheticPortal(files);
  let route=classification([issue]);
  await mock(t,{generateJSON:async(_,prompt,stage)=>{
    if(!stage) return route;
    const payload=JSON.parse(prompt);
    assert.deepEqual(payload.requiredDocuments,['CHECKLIST','TYPED_REPORT']);
    return {decision:'DISPUTED',reason:'The original report records the permitted exception.',supportingIds:['E1','E2']};
  },generateContentWithFiles:async()=>({evidence:files.map(f=>({document:f.fileName,quotedText:f.inlineText,finding:f.inlineText}))})});
  const run=()=>analyze(portal,{},()=>{},()=>{});
  assert.equal((await run()).status,'DISPUTED');
  route=fileRoute(fileIssue('Missing THR attachment'));
  portal.open=async()=>({comments:[{...comment,text:'Missing THR attachment'}]});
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

test('twenty unambiguous attachment matches need no document calls, including standalone record types',async t=>{
  const {analyze}=await import(sf+'analysis.js');
  let issue,calls=0;
  await mock(t,{generateJSON:async()=>{calls++;return fileRoute(issue);}});
  for(const kind of ['PACER','Patriot','Tax','Typed Report','THR','PA Snapshot','Search Package','Plat Map',
      'Affidavit','Deed','Probate','No Open Mortgage Checklist','Mortgage','Legal Description','Name Search',
      'Judgment','Index','Vendor Management','Cost Worksheet','Typing Assistant']) {
    const name='101-0001_'+kind+'.pdf';
    issue=fileIssue('Missing '+kind+' attachment',name);
    const portal=syntheticPortal([],{
      open:async()=>({comments:[{...comment,text:'Product [Current Owner] (WFID:1234) '+issue.claim+'. Please advise.'}]}),
      files:[{name,timestamp:before}],documents:()=>assert.fail('Unnecessary download')
    });
    const result=await analyze(portal,{},()=>{},()=>{});
    assert.equal(result.status,'DISPUTED',kind);
    assert.equal(result.documentCheck.mode,'list');
    assert.deepEqual(result.issues[0].targetAttachmentNames,[name]);
  }
  assert.equal(calls,20);
});

test('unsupported shortcuts cannot establish a missing or matching attachment',async t=>{
  const {issueClassificationService:s}=await service('issueClassification.service');
  let answer;
  await mock(t,{generateJSON:async()=>answer});
  for(const [text,name,timestamp=before,summary=text] of [
    ['Missing mortgage attachment','No Open Mortgage Checklist.pdf'],
    ['Missing mortgage attachment','Mortgage Release.pdf'],
    ['Missing deed attachment','Trust Deed.pdf'],
    ['Missing deed attachment','Deed of trust.pdf'],
    ['Missing PACER attachment','PACER.pdf',after],
    ['Missing PACER attachment','PACER.pdf',Date.parse(comment.date+'T'+comment.time)],
    ['Missing PACER attachment','PACER Request.pdf'],
    ['Missing PACER and Patriot attachments','PACER.pdf',before,'Missing PACER attachment'],
    ['Missing tax certificate attachment','Tax Snapshot.pdf',before,'Missing tax attachment'],
    ['As per VM requirement missing Patriot attachment','Patriot.pdf',before,'Missing Patriot attachment'],
    ['Missing signed deed attachment','Deed.pdf',before,'Missing deed attachment'],
    ['Check the parcel and chain.','PACER.pdf',before,'Missing PACER attachment']
  ]) {
    answer=fileRoute(fileIssue(summary,name));
    assert.equal((await s.analyzeComments([{...comment,text}],[{name,timestamp}])).terminal,'REVIEW_REQUIRED',text+' '+name);
  }
  const text='Missing affidavit attachment';
  answer=fileRoute(fileIssue(text));
  for(const name of ['Unknown 421.pdf','Affidavit.pdf'])
    assert.equal((await s.analyzeComments([{...comment,text}],[{name}])).terminal,'REVIEW_REQUIRED');
  assert.equal((await s.analyzeComments([{...comment,text}],[])).terminal,'ACCEPTED');
});

test('multiple attachment types get one focused repair and retain separate supported decisions',async t=>{
  const {issueClassificationService:s}=await service('issueClassification.service');
  const text='Missing Tax and PACER attachments';
  const first=fileIssue('Missing PACER attachment','PACER.pdf');
  let calls=0;
  await mock(t,{generateJSON:async(_,prompt)=>{
    if(!calls++) return fileRoute(first);
    assert.match(prompt,/each requested attachment/);
    return fileRoute(fileIssue('Missing Tax attachment'),first);
  }});
  const result=await s.analyzeComments([{...comment,text}],[{name:'PACER.pdf'}]);
  assert.equal(result.terminal,'ACCEPTED');
  assert.deepEqual(result.issues.map(i=>i.decision),['ACCEPTED','DISPUTED']);
  assert.equal(calls,2);
});

test('specific attachment requests require quoted evidence even when the classifier drops a qualifier',async t=>{
  const {analyze}=await import(sf+'analysis.js');
  let text,summary,source,calls;
  await mock(t,{
    generateJSON:async(_,prompt,stage)=>{
      if(!stage) return fileRoute(fileIssue(summary,source.fileName));
      calls++;
      assert.equal(JSON.parse(prompt).clientClaim,text);
      return {decision:'DISPUTED',reason:'The supplied record covers this request.',supportingIds:['E1']};
    },
    generateContentWithFiles:async()=>({evidence:[{document:source.fileName,quotedText:source.inlineText,finding:'Search results'}]})
  });
  for(const [request,type,wrong,correct] of [
    ['Missing PACER attachment for Smith','PACER','Jones','Smith'],
    ['Missing April tax attachment','TAX','March','April'],
    ['Missing PACER reference 12345','PACER','I12345','12345']
  ]) {
    text=request;
    summary='Missing '+type+' attachment';
    for(const value of [wrong,correct]) {
      calls=0;
      source=sample(type,type+'.pdf','Results for '+value);
      const portal=syntheticPortal([source],{open:async()=>({comments:[{...comment,text}]})});
      const result=await analyze(portal,{},()=>{},()=>{});
      assert.equal(result.status,value===correct?'DISPUTED':'REVIEW_REQUIRED',request+' '+value);
      assert.equal(calls,value===correct?1:2);
      assert.equal(result.issues[0].evidence[0].verification,'text');
    }
  }
});

test('mixed attachment claims keep the list decision separate from the qualified document and verify both manifests',async t=>{
  const {analyze}=await import(sf+'analysis.js');
  const one=fileIssue('Missing Tax attachment','Tax.pdf');
  const two=fileIssue('Missing PACER attachment for Smith','PACER.pdf');
  const source=sample('PACER','PACER.pdf','Name searched: Smith');
  const text='1. '+one.claim+'. 2. '+two.claim+'.';
  const portal=syntheticPortal([source],{open:async()=>({comments:[{...comment,text}]}),
    files:[{name:'Tax.pdf'},{name:'PACER.pdf'}],documents:async issues=>{
      assert.deepEqual(issues.map(i=>i.requiredDocuments),[['PACER']]);
      return {uploaded:[source]};
    }});
  await mock(t,{generateJSON:async(_,p,stage)=>stage?{decision:'DISPUTED',reason:'Smith is included.',supportingIds:['E1']}:fileRoute(one,two),
    generateContentWithFiles:async()=>({evidence:[{document:'PACER.pdf',quotedText:source.inlineText,finding:'Name searched'}]})});
  const run=()=>analyze(portal,{},()=>{},()=>{});
  const checked=await run();
  assert.deepEqual(checked.issues.map(i=>i.decision),['DISPUTED','DISPUTED']);
  const {documentReport}=await import('../../gsheet_dashboard/frontend/src/searchfixReport.js');
  assert.equal(documentReport(checked).total,1);
  assert.deepEqual(documentReport(checked).listed.map(file=>file.name),['Tax.pdf']);
  portal.manifestVerified=false;
  assert.deepEqual((await run()).issues.map(i=>i.decision),['REVIEW_REQUIRED','REVIEW_REQUIRED']);
});

test('a wrong attachment type cannot prove a missing attachment dispute',async t=>{
  const {issueClassificationService}=await service('issueClassification.service');
  await mock(t,{generateJSON:async()=>({...classification([{issueType:'MISSING_DOCUMENT',
    claim:'Missing PACER attachment',decision:'DISPUTED',targetAttachmentNames:['Tax.pdf'],reason:'Present'}]),disposition:'DISPUTED'})});
  const result=await issueClassificationService.analyzeComments([{...comment,text:'Missing PACER attachment'}],[{name:'Tax.pdf'}]);
  assert.equal(result.terminal,'REVIEW_REQUIRED');
});

test('a classification repair can recover only the same quoted question without rewriting its siblings',async t=>{
  const {issueClassificationService:s}=await service('issueClassification.service');
  const chain={issueType:'CHAIN_BREAK',claim:'Check the chain of title.',requiredDocuments:['SEARCH_PACKAGE']};
  const unknown={issueType:'UNCLASSIFIED',claim:'Verify the tax sheet against parcel 12345.'};
  const recovered={...unknown,issueType:'PARCEL_MISMATCH',requiredDocuments:['TAX']};
  const comments=[{...comment,text:chain.claim+' '+unknown.claim}];
  let calls=0,retry;
  await mock(t,{generateJSON:async(_,prompt)=>{
    if(++calls%2) return classification([chain,unknown]);
    assert.match(prompt,/uncategorized document questions/);
    return retry;
  }});
  for(const [reply,expected] of [
    [classification([{...chain,issueType:'TYPING_ERROR'},recovered]),'PARCEL_MISMATCH'],
    [classification([{...recovered,claim:'Verify the tax sheet against parcel 12346.'}]),'UNCLASSIFIED'],
    [{...classification([recovered]),selectedCommentId:'C2'},'UNCLASSIFIED'],
    [{...classification([recovered]),disposition:'DISPUTED'},'UNCLASSIFIED'],
    [null,'UNCLASSIFIED']
  ]) {
    retry=reply;
    const result=await s.analyzeComments(comments);
    assert.deepEqual(result.issues.map(i=>i.issueType),['CHAIN_BREAK',expected]);
    assert.deepEqual(result.issues[0].requiredDocuments,['SEARCH_PACKAGE']);
  }
  assert.equal(calls,10);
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
  const portal=syntheticPortal([],{files:[{name:'PACER.pdf'}],
    open:async()=>({comments:[{...comment,text:'Missing PACER and Patriot attachments'}]})});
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
  portal.open=async()=>({comments:[{...comment,text:'Missing PACER attachment'}]});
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
  assert.deepEqual(report.groups.unreadable.map(f=>f.name),['C']);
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
