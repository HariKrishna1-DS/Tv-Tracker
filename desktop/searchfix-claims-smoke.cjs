// Run against an unpacked preview. The packaged worker receives only sample
// documents and model responses. The desktop profile has no key or auto trigger.
const {_electron}=require('../gsheet_dashboard/frontend/node_modules/playwright');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {pathToFileURL}=require('node:url');
const {randomBytes}=require('node:crypto');

async function main(){
  const executablePath=path.resolve(process.env.DESKTOP_EXE);
  const root=path.join(path.dirname(executablePath),'resources','extractor','searchfix');
  const load=file=>import(pathToFileURL(path.join(root,file)).href);
  const {processQueue}=await load('worker.js');
  const {geminiService}=await load('services/gemini.service.js');
  const {store,digest}=require(path.join(root,'storage.cjs'));
  const profile=fs.mkdtempSync(path.join(__dirname,'test-output','claims-'));
  const folder=path.join(profile,'searchfix');
  const secret=randomBytes(32).toString('base64');
  const db=store(path.join(folder,digest('fixture-user')),secret);
  db.write('config',{enabled:false,minutes:15});
  const created=Date.now(),id=String(created);
  const row={id:'sample',orderNumber:'SAMPLE-400',status:'QUEUED',url:'https://example.invalid/sample'};
  const run={id,created,state:'running',orders:[row],scanned:true};
  const issues=[
    {issueType:'VESTING_DISCREPANCY',claim:'Vesting: A grantee was omitted.',requiredDocuments:['SEARCH_PACKAGE','TYPED_REPORT']},
    {issueType:'UNSUPPORTED',claim:'Legal Description: Clarify the exception in the survey.'},
    {issueType:'CHAIN_BREAK',claim:'Chain of Title: Verify the acquisition deed.',requiredDocuments:['SEARCH_PACKAGE']},
    {issueType:'MISSING_DOCUMENT',claim:'Missing Documents: Check the PACER results.',requiredDocuments:['PACER']}
  ];
  const comment={author:'Client',date:'2026-12-22',time:'10:00:00',text:issues.map(i=>i.claim).join(' ')};
  const uploaded=[
    {fileName:'Package',fileType:'SEARCH_PACKAGE',inlineText:'Acquisition deed. Grantees A and B.'},
    {fileName:'Report',fileType:'TYPED_REPORT',inlineText:'Vesting A only.'}
  ];
  const portal={open:async()=>({comments:[comment]}),unchanged(){},cleanup(){},manifestVerified:true,
    files:uploaded.map(f=>({name:f.fileName})),documents:async()=>({uploaded,failures:[{name:'PACER.pdf',type:'PACER'}]})};
  geminiService.generateJSON=async(_,prompt,stage)=>{
    if(!stage) return {selectedRole:'CLIENT',selectedCommentId:'C1',selectionReason:'Current',roleReason:'Client',
      contextCommentIds:[],disposition:'ANALYZE',issues};
    const vesting=JSON.parse(prompt).issueType==='VESTING_DISCREPANCY';
    return vesting?{decision:'ACCEPTED',supportingIds:['E1','E2'],reason:'The report omitted grantee B.'}:
      {decision:'DISPUTED',supportingIds:['E1'],reason:'The package includes the acquisition deed.'};
  };
  geminiService.generateContentWithFiles=async()=>({evidence:uploaded.map((file,i)=>({
    document:file.fileName,issueIds:i?['I1']:['I1','I2'],quotedText:file.inlineText,finding:file.inlineText
  }))});
  await processQueue({run,portal,config:{},db,check(){},progress(){},save(){}});
  const result=db.read(row.record);
  assert.equal(result.status,'REVIEW_REQUIRED');
  assert.deepEqual(result.issues.map(i=>i.decision),['ACCEPTED','REVIEW_REQUIRED','DISPUTED','REVIEW_REQUIRED']);
  db.write('run-'+id,{...run,state:'complete'});
  const app=await _electron.launch({executablePath,env:{...process.env,DATATRACE_TEST_USER_DATA:profile},timeout:60000});
  try {
    const page=await app.firstWindow();
    page.setDefaultTimeout(18000);
    const button=name=>page.getByRole('button',{name,exact:true});
    await button('SearchFix').waitFor();
    assert.equal(await app.evaluate(({app})=>app.getPath('userData')),profile);
    const encrypted=await app.evaluate(({safeStorage},key)=>safeStorage.encryptString(key).toString('base64'),secret);
    fs.writeFileSync(path.join(folder,'searchfix.key'),Buffer.from(encrypted,'base64'),{flag:'wx'});
    const old=page.url();
    await page.evaluate(()=>window.desktop.saveSettings({username:'fixture-user',password:'fixture-password',
      queueUrl:'https://tv.datatracetitle.com/Queues.aspx?qid=0'}));
    await page.waitForURL(url=>url.origin!==new URL(old).origin);
    for(const pass of [1,2]){
      if(pass===2) await page.reload();
      await button('SearchFix').click();
      await button(row.orderNumber).locator('svg').click();
      const claims=page.locator('.sf-claims > details');
      await page.getByText('1 accepted · 1 disputed · 2 needs review',{exact:true}).waitFor();
      assert.deepEqual(await claims.evaluateAll(list=>list.map(d=>d.open)),[false,true,false,true]);
      await claims.nth(1).getByText(issues[1].claim,{exact:true}).waitFor();
      await claims.nth(3).getByText(/Could not (obtain|read)/).waitFor();
      if(pass===1) {
        await claims.first().locator('summary').first().click();
        await claims.first().getByText('Evidence and context').click();
        await claims.first().getByText('“Vesting A only.”').waitFor();
        await page.getByText('Supporting details',{exact:true}).click();
        const docs=page.locator('.sf-documents');
        await docs.locator('summary').click();
        await docs.getByText('Analyzed by Gemini (2)').waitFor();
        await docs.getByText('Not analyzed (1)').waitFor();
        await docs.getByText(/PACER.pdf/).waitFor();
      }
      const state=await page.evaluate(()=>window.desktop.searchFix('state'));
      assert.equal(state.usage.rpd,0);
      assert.equal(state.watch.enabled,false);
      console.log('PASS: packaged SearchFix mixed claims, pass '+pass);
    }
    if(process.env.SEARCHFIX_VISUAL_CHECK==='1'){
      await page.evaluate(()=>{document.title='SearchFix isolated sample';});
      console.log('Visual check ready');
      await page.waitForTimeout(30000);
    }
  } finally {
    const closed=app.waitForEvent('close',{timeout:35000});
    await app.evaluate(({Menu})=>Menu.getApplicationMenu().items[0].submenu.items.find(item=>item.label==='Quit Tv Tracker').click());
    await closed;
  }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
