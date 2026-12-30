import {test,expect} from '@playwright/test';
import {readFile} from 'node:fs/promises';
import {read,utils,CFB} from '../../eta/vendor/xlsx.mjs';
import {workspaceFixture} from './workspace-fixture.js';

test('SearchFix saves settings, lists the active order and restores history across navigation',async({page})=>{
  const fixture=workspaceFixture(3);
  await page.route('**/api/**',route=>route.fulfill({json:fixture.response(new URL(route.request().url()).pathname)}));
  await page.addInitScript(()=>{
    const orders=['ACCEPTED','DISPUTED','REVIEW_REQUIRED','QUEUED','QUEUED','QUEUED'].map((status,i)=>({
      arrivalTime:i?'':'12/14/2026 8:40 AM',firstSeen:1797220800000,orderNumber:'DEMO-'+(1042+i),status,id:String(i),finished:1797220800000,ready:i<3,
      county:['Lake','Fresno','Marion','Cook','Orange','King'][i],state:['IL','CA','IN','IL','FL','WA'][i],
      categories:[['MISSING_DEED'],['TAX_DISCREPANCY'],['VESTING_DISCREPANCY']][i]
    }));
    const current={id:'1',created:1797220800000,state:'running',current:3,orders,message:'Checking evidence with Gemini'};
    const data={runs:[],watch:{enabled:false,minutes:15},connected:true,hasKey:false,config:{rpm:5,tpm:150000,rpd:100},
      caps:{rpm:4,tpm:120000,rpd:80},usage:{rpm:2,tpm:11450,rpd:23},today:'2026-12-14',trend:[]};
    let badge={unread:3},listener;
    window.desktop={openWorkerSample:async()=>{window.workerLaunches=(window.workerLaunches||0)+1;},
      onSearchFix:fn=>{listener=fn;return ()=>{listener=null;};},onCommand:()=>()=>{},getSettings:async()=>({}),searchFix:async(action,input)=>{
      if(action==='badge')return badge;
      if(action==='seen'){badge={unread:0};listener?.(badge);return badge;}
      if(action==='watch')data.watch=input;
      if(action==='get-key')window.keyPageRequested=true;
      if(action==='test-key') {
        if(input.key==='rejected-key-for-test-only') throw new Error('Gemini rejected this API key.');
        if(input.key==='delayed-key-for-test-only') return new Promise(resolve=>{window.finishGeminiCheck=resolve;});
        if(input.key!=='synthetic-key-for-test-only') throw new Error('Unexpected key');
        return;
      }
      if(action==='save')data.hasKey=input.clear?false:!!input.key||data.hasKey;
      if(action==='start'){
        window.starts=(window.starts||0)+1;
        current.state='running';current.current=3;
        data.lastCheck={at:current.created,total:7,added:6,skipped:1};
        data.history=[...orders.map((o,index)=>({...o,runId:'1',index})),{...orders[0],orderNumber:'OLD-987',runId:'2',index:0}];
        data.active=current.id;data.current=current;data.runs=[{id:'1',created:current.created,count:6}];
        data.trend=[3,5,2,4,3,2,1].map((accepted,i)=>({date:'2026-12-'+String(8+i).padStart(2,'0'),total:6,accepted,disputed:[1,2,1,2,3,2,1][i],review:1}));
      }
      if(action==='recheck') {
        window.rechecked={id:input.id,index:input.index};
        data.active=current.id;current.state='running';current.current=2;
      }
      if(action==='details'){
        const issues=[{claim:'Check deed',issueType:'MISSING_DEED',decision:input.index===1?'DISPUTED':'ACCEPTED',requiredDocuments:['SEARCH_PACKAGE'],
          context:[{author:'Client',date:'2026-12-11',time:'12:00',text:'Original parcel instruction'}],
          evidence:[{document:'Search package.pdf',page:7,location:'Shared',timing:'before',verification:'matched',finding:'Instrument found.',evidenceStatus:'CITED'}]}];
        if(input.index===2) issues.push({claim:'Check the report comment',issueType:'REPORT_COMMENT_DISCREPANCY',
          decision:'REVIEW_REQUIRED',requiredDocuments:['TYPED_REPORT','SEARCH_PACKAGE'],reason:'Missing Typed Report',evidence:[{document:'Typed Report',field:'documentAnalysisStatus',
            finding:'TitleVision denied access to the Typing Module (HTTP 403).'}]});
        const extra=[];
        if(input.index===1) {
          issues[0].evidence[0].verificationMethod='embedded';
          issues[0].evidence[0].rechecked=true;
          issues[0].evidence.push(
            {document:'Tax.pdf',field:'documentAnalysisStatus',failureKind:'verification',page:5,finding:'The quote differs from the page text.'},
            {document:'Map.pdf',field:'documentAnalysisStatus',failureKind:'unreadable',finding:'Could not read the source.'});
          extra.push({name:'Tax.pdf',type:'TAX'},{name:'Map.pdf',type:'MAP'},{name:'Index.pdf',type:'INDEX'});
        }
        const reasons=['Page 7 of Search package.pdf shows the recorded deed was omitted.',
          'Page 7 of Search package.pdf confirms the deed is present.','The supplied evidence could not be processed.'];
        return {reason:input.id==='2'?'A previous assessment':reasons[input.index],
          status:orders[input.index].status,issues,documentCheck:{mode:'files',missing:input.index===2?['TYPED_REPORT']:[]},
          documents:[{name:'Search package.pdf',type:'SEARCH_PACKAGE'},...extra,...(input.index===2?[{name:'Report.docx',type:'TYPED_REPORT',unavailable:true}]:[])]};
      }
      if(action==='pause'){data.active=null;current.state='paused';current.current=null;current.message='Paused';}
      if(action==='resume'){data.active=current.id;current.state='running';current.current=3;}
      return structuredClone(data);
    }};
  });
  await page.goto('/');
  const button=name=>page.getByRole('button',{name,exact:true});
  await expect(page.locator('.sf-count')).toHaveText('3');
  await button('SearchFix').click();
  await button('Shared Worker sample').click();
  await expect.poll(()=>page.evaluate(()=>window.workerLaunches)).toBe(1);
  expect(await page.evaluate(()=>window.starts||0)).toBe(0);
  await expect(button('Check now')).toBeEnabled();
  await button('Auto trigger').click();
  await page.getByRole('switch',{name:'Automatic checks'}).click();
  await page.getByLabel('Check every (minutes)').fill('30');
  await page.screenshot({path:'../../desktop/test-output/searchfix-trigger.png'});
  await button('Save trigger').click();
  await expect(button('Auto trigger')).toContainText('Every 30 min');
  await expect(page.getByRole('switch',{name:'Headless'})).toHaveCount(0);
  await expect(page.getByText('Chrome starts minimized',{exact:true})).toBeVisible();
  await button('Add Gemini key').click();
  await expect(button('Save key')).toBeDisabled();
  await expect(button('Test connection')).toBeDisabled();
  await expect(page.getByText(/Gemini 3.5 Flash-Lite handles text and documents/)).toBeVisible();
  await expect(page.getByText('Project limits')).toHaveCount(0);
  const getKey=page.getByRole('link',{name:'Get Gemini API key'});
  await expect(getKey).toHaveAttribute('href','https://aistudio.google.com/api-keys');
  await getKey.click();
  expect(await page.evaluate(()=>window.keyPageRequested)).toBe(true);
  await page.screenshot({path:'../../desktop/test-output/searchfix-settings.png'});
  const keyInput=page.getByLabel('Gemini API key');
  const gemini=page.getByRole('dialog',{name:'Gemini settings'});
  await keyInput.fill('rejected-key-for-test-only');
  await button('Test connection').click();
  await expect(gemini.getByRole('alert')).toHaveText('Gemini rejected this API key.');
  await keyInput.fill('delayed-key-for-test-only');
  await expect(gemini.getByRole('alert')).toHaveCount(0);
  await button('Test connection').click();
  await expect(gemini.getByRole('status')).toHaveText('Checking connection…');
  await keyInput.fill('synthetic-key-for-test-only');
  await page.evaluate(()=>window.finishGeminiCheck());
  await expect(gemini.getByRole('status')).toHaveCount(0);
  await button('Test connection').click();
  await expect(gemini.getByRole('status')).toHaveText('Gemini accepted this key. No tokens used.');
  await page.keyboard.press('Escape');
  await button('Add Gemini key').click();
  await expect(keyInput).toHaveValue('');
  await keyInput.fill('synthetic-key-for-test-only');
  await button('Save key').click();
  await button('Gemini settings').click();
  await expect(page.getByLabel('Gemini API key')).toHaveAttribute('placeholder',/Saved/);
  await page.keyboard.press('Escape');
  await page.getByLabel('Filter SearchFix orders').selectOption('yesterday');
  await button('Start analysis').click();
  await expect(page.getByLabel('Filter SearchFix orders')).toHaveValue('today');
  await expect(button('Start analysis')).toHaveCount(0);
  await expect(page.getByText('3 of 6 processed')).toBeVisible();
  await expect(page.locator('.sf-now')).toContainText('DEMO-1045');
  await expect(page.locator('.sf-now td:first-child svg')).toHaveCount(0);
  await page.screenshot({path:'../../desktop/test-output/searchfix-preview.png'});
  await expect(page.getByText('6 new')).toBeVisible();
  await expect(page.getByRole('table',{name:'SearchFix orders'})).toContainText('12/14/2026 8:40 AM');
  await expect(page.getByRole('table',{name:'SearchFix orders'})).toContainText('First seen');
  await expect(page.getByText('Local budget')).toHaveCount(0);
  await page.getByRole('searchbox',{name:'Search orders'}).fill('OLD-987');
  await button('OLD-987').click();
  await expect(page.getByRole('dialog')).toContainText('A previous assessment');
  await page.keyboard.press('Escape');
  await page.getByRole('searchbox',{name:'Search orders'}).fill('');
  const detailsButton=button('DEMO-1042');
  await expect(detailsButton).toHaveAttribute('title','View order details');
  const eye=detailsButton.locator('svg');
  await expect(eye).toBeVisible();
  await eye.click();
  await expect(page.getByRole('dialog',{name:'Order DEMO-1042'})).toBeVisible();
  await expect(page.locator('.sf-reason')).toContainText('Page 7 of Search package.pdf shows the recorded deed was omitted.');
  await expect(page.getByText('Search package.pdf · Page 7',{exact:true})).toBeHidden();
  await page.getByText('Supporting details',{exact:true}).click();
  await expect(page.getByRole('dialog')).toContainText('Search package.pdf · Page 7');
  await expect(page.getByText('Shared · Before request · OCR matched')).toBeVisible();
  const docs=page.locator('.sf-documents');
  await docs.locator('summary').click();
  await expect(docs).toContainText('1 of 1 source analyzed');
  await expect(docs).toContainText('Analyzed by Gemini (1)');
  await expect(docs.getByRole('listitem')).toContainText('Search package.pdf');
  await expect(page.getByText('Original parcel instruction')).toBeHidden();
  await page.getByText('Related comments (1)').click();
  await expect(page.getByText('Original parcel instruction')).toBeVisible();
  await page.keyboard.press('Escape');
  await button('DEMO-1043').click();
  await expect(page.locator('.sf-reason')).toContainText('Page 7 of Search package.pdf confirms the deed is present.');
  await page.getByText('Supporting details',{exact:true}).click();
  await expect(page.getByText('Shared · Before request · PDF text matched · Rechecked')).toBeVisible();
  await docs.locator('summary').click();
  await expect(docs).toContainText('Required types (1) Search Package');
  await expect(docs).toContainText('Analyzed by Gemini (1)');
  await expect(docs).toContainText('Verification failed (1)');
  await expect(docs).toContainText('Page 5 · The quote differs from the page text.');
  await expect(docs).toContainText('Unreadable (1)');
  await expect(docs).toContainText('Not analyzed (1)');
  await page.keyboard.press('Escape');
  await button('SLA Status').click();
  await button('SearchFix').click();
  await page.getByLabel('Filter by status').selectOption('DISPUTED');
  await expect(page.getByRole('table',{name:'SearchFix orders'}).locator('tbody tr')).toHaveCount(1);
  await button('Pause').click();
  await button('Resume').click();
  await button('Pause').click();
  await button('Start analysis').click();
  await expect(page.locator('.sf-now')).toContainText('DEMO-1045');
  expect(await page.evaluate(()=>window.starts)).toBe(2);
  await button('Pause').click();
  await button('DEMO-1044').click();
  const claims=page.locator('.sf-claims > details');
  await expect(claims).toHaveCount(2);
  await expect(claims.last().getByText('Check the report comment')).toBeVisible();
  await expect(claims.last().getByText('Missing Typed Report')).toBeVisible();
  await expect(claims.first().getByText('Check deed')).toBeHidden();
  await claims.first().locator('summary').first().click();
  await claims.first().getByText('Evidence and context').click();
  await expect(claims.first().getByText('Search package.pdf · Page 7')).toBeVisible();
  await expect(page.locator('.sf-reason')).toHaveText(/Could not verify Typed Report.*HTTP 403/);
  await expect(button('Recheck with local Typed Report')).toBeHidden();
  await page.getByText('Supporting details',{exact:true}).click();
  await expect(page.getByRole('dialog').getByLabel('Claim outcomes')).toHaveText('1 accepted · 1 needs review');
  await docs.locator('summary').click();
  await expect(docs).toContainText('1 of 2 sources analyzed');
  await expect(docs).toContainText('Required types (2)');
  await expect(docs).toContainText('Missing or unverified (1) Typed Report');
  await expect(docs).toContainText('Not analyzed (1)');
  await expect(docs).toContainText('Report.docx');
  await expect(button('Recheck with local Typed Report')).toBeVisible();
  await button('Recheck this order').click();
  await expect(page.locator('.sf-now')).toContainText('DEMO-1044');
  expect(await page.evaluate(()=>window.rechecked)).toEqual({id:'1',index:2});
  await expect(button('Pause')).toBeVisible();
  await page.setViewportSize({width:980,height:680});
  expect(await page.locator('.sf').evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBeTruthy();
});

test('manual restart separates old results, filtered saved orders and the live queue',async({page})=>{
  const fixture=workspaceFixture(3);
  await page.route('**/api/**',route=>route.fulfill({json:fixture.response(new URL(route.request().url()).pathname)}));
  await page.addInitScript(()=>{
    localStorage.setItem('tv-tracker-theme',JSON.stringify('dark'));
    const created=1797220800000;
    const orders=['REVIEW_REQUIRED','IGNORED','ACCEPTED','DISPUTED','REVIEW_REQUIRED'].map((status,index)=>({
      status,index,runId:'1',id:String(index),ready:true,linked:true,orderNumber:'SAMPLE-100'+index,
      firstSeen:created,finished:created+60000,county:'Lake',state:'IL',categories:['NAME_SEARCH'],
      ...(index===2?{decisionBasis:'CLIENT_TASK',categories:[]}:{}),
      ...(index===0?{commentCount:2,commentPreview:'Please check the name in PACER and Patriot.'}:{})
    }));
    const data={connected:true,hasKey:true,today:'2026-12-14',trend:[{date:'2026-12-14',total:5,review:2,accepted:1,disputed:1}],history:orders,
      current:{id:'2',state:'paused',created:created+300000,orders:[],message:'The queue could not be opened.'},
      runs:[{id:'2',state:'paused',created:created+300000,count:0},{id:'1',state:'complete',created,count:orders.length}]};
    window.restarts=[];
    window.desktop={onCommand:()=>()=>{},getSettings:async()=>({}),searchFix:async(action,input)=>{
      if(action==='badge'||action==='seen')return {unread:0};
      if(action==='details')return {reason:'Earlier result',status:orders[input.index].status,
        decisionBasis:orders[input.index].decisionBasis,
        ...(input.index===0?{documentCheck:{mode:'files',missing:['PACER'],emptyManifest:true},documents:[],
          issues:[{issueType:'NAME_SEARCH_MISSING',decision:'REVIEW_REQUIRED',requiredDocuments:['PACER']}]}:{})};
      if(action==='comments')return {captured:created+10000,comments:[
        {author:'Client',date:'2026-12-14',time:'09:25:00',text:'Please check the name in PACER and Patriot.'},
        {author:'Search team',date:'2026-12-13',time:'08:14:00',text:'The recorded deed is in the Search Package.'}
      ]};
      if(action==='restart'){
        window.restarts.push(input);
        const id=String(2+window.restarts.length);
        const pending=(input.rows||[]).map((row,index)=>({...orders[row.index],index,runId:id,status:'QUEUED',ready:false,finished:null}));
        data.current={id,state:'paused',created:created+600000,orders:pending,message:'Paused',restart:input.scope};
        data.runs.unshift({...data.current,count:pending.length});
      }
      return structuredClone(data);
    }};
  });
  await page.goto('/');
  const button=name=>page.getByRole('button',{name,exact:true});
  const dialog=page.getByRole('dialog');
  const history=page.getByLabel('Run history');
  await button('SearchFix').click();
  await expect(page.getByText(/Saved results below are from earlier runs/)).toBeVisible();
  await expect(page.locator('.sf tbody tr').first()).toContainText('Saved');
  await expect(page.getByRole('columnheader',{name:'Comments'})).toBeVisible();
  await expect(button('View comments for SAMPLE-1000')).toContainText('Please check the name');
  await button('SAMPLE-1000').click();
  await dialog.getByText('Supporting details',{exact:true}).click();
  await dialog.locator('.sf-documents summary').click();
  await expect(dialog).toContainText('No files found. Gemini analyzed no documents.');
  await expect(dialog).toContainText('Missing or unverified (1) PACER');
  await page.keyboard.press('Escape');
  await page.screenshot({path:'../../desktop/test-output/searchfix-comments.png'});
  await button('View comments for SAMPLE-1000').click();
  await expect(dialog).toContainText('The recorded deed is in the Search Package.');
  await expect(dialog).toContainText('2026-12-14 09:25:00');
  await expect(dialog).toContainText('Client');
  await page.screenshot({path:'../../desktop/test-output/searchfix-comment-thread.png'});
  await page.keyboard.press('Escape');
  await button('Restart SAMPLE-1001').click();
  await expect(dialog).toContainText('SAMPLE-1001');
  await button('Cancel').click();
  expect(await page.evaluate(()=>window.restarts.length)).toBe(0);
  await expect(page.locator('.sf-accepted')).toContainText('Includes 1 client instruction');
  await expect(page.locator('.sf tbody tr').nth(2)).toContainText('Client instruction');
  await expect(page.getByRole('table',{name:'Error findings'}).locator('tbody td')).toHaveText(['Name search','3','0','1','2']);
  const exportReady=page.waitForEvent('download');
  await button('Export (5)').click();
  const workbook=read(await readFile(await (await exportReady).path()),{type:'buffer'});
  const instruction=utils.sheet_to_json(workbook.Sheets.Orders,{header:1}).find(row=>row[0]==='SAMPLE-1002');
  expect(instruction.slice(5,8)).toEqual(['Accepted','Client instruction','Earlier result']);
  expect(utils.sheet_to_json(workbook.Sheets.Findings,{header:1})[1]).toEqual(['Name search',3,0,1,2]);
  await page.locator('.sf tbody tr').nth(2).locator('.sf-assessment').click();
  await expect(dialog).toContainText('Earlier result');
  await expect(dialog).toContainText('Client instruction');
  await expect(dialog).toContainText('No document error was verified.');
  await page.screenshot({path:'../../desktop/test-output/searchfix-restart-order.png'});
  await dialog.getByRole('button',{name:'Restart analysis'}).click();
  await expect(dialog).toContainText('SAMPLE-1002');
  await button('Restart 1 order').click();
  await expect(history).toHaveValue('3');
  const table=page.getByRole('table',{name:'SearchFix orders'});
  await expect(table.locator('tbody tr')).toHaveCount(1);
  await expect(table.locator('tbody')).toContainText('Queued');
  await expect(table.locator('tbody')).not.toContainText('Saved');
  expect(await page.evaluate(()=>window.restarts[0].rows)).toEqual([{id:'1',index:2}]);
  await history.selectOption('');
  await page.getByLabel('Filter by status').selectOption('REVIEW_REQUIRED');
  await button('Restart analysis').click();
  await expect(dialog.getByRole('radio',{name:/Saved results/})).toBeChecked();
  await page.screenshot({path:'../../desktop/test-output/searchfix-restart.png'});
  await button('Restart 2 orders').click();
  await expect(history).toHaveValue('4');
  await expect(table.locator('tbody tr')).toHaveCount(2);
  expect(await page.evaluate(()=>window.restarts[1].rows)).toEqual([{id:'1',index:0},{id:'1',index:4}]);
  await history.selectOption('');
  await button('Restart analysis').click();
  await expect(dialog.getByRole('radio',{name:/All active orders/})).toBeChecked();
  await button('Restart active orders').click();
  await expect(history).toHaveValue('5');
  await expect(page.locator('.sf-progress')).toContainText('Manual restart');
  expect(await page.evaluate(()=>window.restarts[2].scope)).toBe('active');
  await page.setViewportSize({width:980,height:680});
  expect(await page.locator('.sf').evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBeTruthy();
});

test('SearchFix shows the full active queue and keeps first seen IST filters, reviews, findings and exports',async({page})=>{
  const fixture=workspaceFixture(3);
  await page.route('**/api/**',route=>route.fulfill({json:fixture.response(new URL(route.request().url()).pathname)}));
  await page.addInitScript(()=>{
    const firstSeen=Date.parse('2026-12-14T20:45:00Z'); // Dec 15 in IST.
    const history=[
      {orderNumber:'TODAY-OLD',arrivalTime:'12/15/2026 6:00 AM',presence:'absent'},
      {orderNumber:'YESTERDAY-ACTIVE',arrivalTime:'12/14/2026 5:50 PM',presence:'active'},
      {orderNumber:'TODAY-ACTIVE',arrivalTime:'12/08/2026 4:30 PM',presence:'active'},
      {orderNumber:'HISTORY-ONLY',arrivalTime:'12/07/2026 2:00 PM',presence:'active'},
      {orderNumber:'FIRST-SEEN-ONLY'}
    ].map((row,index)=>({...row,firstSeen:firstSeen-(index===1?1:index===3?8:0)*86400000,index,id:String(index),
      runId:'1',ready:true,linked:true,status:'ACCEPTED',categories:['MISSING_DEED','MISSING_DEED']}));
    const lastCheck={at:firstSeen+60000,total:3,added:0,updated:1,skipped:2};
    const data={connected:true,hasKey:true,today:'2026-12-15',trend:[],runs:[],history,lastQueueAt:lastCheck.at,lastCheck};
    window.desktop={onCommand:()=>()=>{},getSettings:async()=>({}),
      onSearchFix:fn=>{
        window.nextQueue=()=>{
          const order=history[3];
          order.presence='absent';
          const seen=firstSeen+120000;
          history.push({id:'5',index:5,runId:'2',orderNumber:'NEW-ORDER',firstSeen:seen,presence:'active',status:'QUEUED'});
          data.lastQueueAt=seen;
          data.lastCheck={at:seen,total:3,added:1,skipped:2,pending:1};
          data.current={id:'2',created:seen,finished:seen,state:'complete',orders:[],analysisWaiting:true,scan:data.lastCheck,
            message:'1 order awaiting analysis. Gemini daily quota used up. Resume after midnight Pacific time.'};
          fn({unread:1});
        };
        return ()=>{};
      },
      searchFix:async (action,input)=>{
        if(action==='badge'||action==='seen') return {unread:0};
        const order=history[input.index];
        if(action==='review') Object.assign(order,{analysisStatus:'ACCEPTED',status:input.status,reviewCount:1,
          review:{status:input.status,at:firstSeen,reason:input.reason}});
        if(action==='details') return {status:'ACCEPTED',reason:'Original finding <verified> & saved',checks:[order.firstSeen],
          modelStages:[{stage:'Verdict',model:'gemini-3.6-flash',cached:false}],
          reviews:order.review?[order.review]:[],issues:[{issueType:'MISSING_DEED',claim:'Check deed',decision:'ACCEPTED'}]};
        if(action==='comments') return {captured:firstSeen,comments:[{author:'Client',text:'=SUM(1,2) <test> & evidence'},
          {author:'Client',text:'Extended comment '+ 'a'.repeat(34000)+' end of comment'}]};
        return structuredClone(data);
      }};
  });
  await page.goto('/');
  await page.getByRole('button',{name:'SearchFix',exact:true}).click();
  const rows=page.getByRole('table',{name:'SearchFix orders'}).locator('tbody tr');
  const filter=page.getByLabel('Filter SearchFix orders');
  await expect(filter).toHaveValue('queue');
  await expect(page.getByRole('heading',{name:'Active orders (3)'})).toBeVisible();
  await expect(page.getByText(/3 found.*1 updated/)).toBeVisible();
  await expect(rows).toHaveCount(3);
  await expect(rows.last()).toContainText('HISTORY-ONLY');
  await expect(rows.last()).toContainText('Active in TitleVision');
  await filter.selectOption('today');
  await expect(rows).toHaveCount(3);
  await expect(rows.first()).toContainText('TODAY-ACTIVE');
  await expect(rows.first()).toContainText('Active in TitleVision');
  await expect(rows.nth(1)).toContainText('Not in last queue check');
  await expect(rows.last()).toContainText('FIRST-SEEN-ONLY');
  await expect(page.locator('.sf-total strong')).toHaveText('3');
  const findings=page.getByRole('table',{name:'Error findings'}).locator('tbody td');
  await expect(findings).toHaveText(['Missing deed','3','3','0','0']);
  await filter.selectOption('yesterday');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('YESTERDAY-ACTIVE');
  await filter.selectOption('custom');
  await page.getByLabel('Choose first seen date').fill('2026-12-07');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('HISTORY-ONLY');
  await page.getByRole('button',{name:'Edit status for HISTORY-ONLY'}).click();
  await page.getByLabel('Final status').selectOption('DISPUTED');
  await page.getByLabel('Review note').fill('Verified locally');
  await page.getByRole('button',{name:'Save status'}).click();
  await expect(rows.first()).toContainText('Disputed');
  await expect(page.locator('.sf-disputed strong')).toHaveText('1');
  await expect(findings).toHaveText(['Missing deed','1','0','1','0']);
  await page.getByRole('button',{name:'HISTORY-ONLY',exact:true}).click();
  await expect(page.locator('.sf-reason')).toContainText('Verified locally');
  await page.getByText('Supporting details',{exact:true}).click();
  await expect(page.getByRole('dialog')).toContainText('Original analysis · Accepted');
  await expect(page.getByRole('dialog')).toContainText('Verified locally');
  await page.getByText('Gemini models used').click();
  await expect(page.getByText('Verdict · gemini-3.6-flash')).toBeVisible();
  await page.keyboard.press('Escape');
  // Simulate the portable engine losing access to assets after the view loaded.
  await page.route('**/assets/**',route=>route.abort());
  for(const ext of ['txt','docx','xlsx']) {
    await page.getByLabel('Export format').selectOption(ext);
    const pending=page.waitForEvent('download',{timeout:8000});
    await page.getByRole('button',{name:'Export (1)'}).click();
    const file=await pending;
    expect(file.suggestedFilename()).toBe('SearchFix-2026-12-07.'+ext);
    const bytes=await readFile(await file.path());
    if(ext==='xlsx') {
      const book=read(bytes,{type:'buffer'});
      const sheet=name=>utils.sheet_to_json(book.Sheets[name],{header:1});
      expect(book.SheetNames).toEqual(['Summary','Orders','Findings']);
      expect(sheet('Summary').slice(1)).toEqual([
        ['Selection total',1,0,1,0,0,0,0],['2026-12-07',1,0,1,0,0,0,0]]);
      expect(sheet('Orders')).toHaveLength(2);
      expect(sheet('Orders')[1]).toEqual(expect.arrayContaining(['HISTORY-ONLY','Disputed','Active in TitleVision']));
      expect(sheet('Orders')[1][7]).toContain('Review note · Verified locally');
      expect(sheet('Orders')[1][7]).toContain('Original analysis · Accepted · Original finding <verified> & saved');
      expect(sheet('Findings')[1]).toEqual(['Missing deed',1,0,1,0]);
      expect(book.Sheets.Orders.H2.t).toBe('s');
      expect(book.Sheets.Orders.H2.f).toBeUndefined();
    } else {
      const text=ext==='txt'?bytes.toString('utf8'):Buffer.from(CFB.find(CFB.read(bytes,{type:'buffer'}),'/word/document.xml').content).toString('utf8');
      for(const value of ['HISTORY-ONLY','Verified locally','Original finding','Disputed','Missing deed','2026-12-07']) expect(text).toContain(value);
      expect(text).not.toContain('TODAY-ACTIVE');
      expect(text).not.toContain('Extended comment');
      if(ext==='docx') {
        expect(text.match(/<w:tbl>/g)).toHaveLength(3);
        expect(text).toContain('&lt;verified&gt; &amp; saved');
      } else {
        expect(text).toMatch(/\| Order number\s+\|/);
        expect(text).toMatch(/\| HISTORY-ONLY\s+\|/);
      }
    }
    await file.saveAs('../../desktop/test-output/'+file.suggestedFilename());
  }
  await filter.selectOption('all');
  await expect(rows).toHaveCount(5);
  await expect(rows.first()).toContainText('TODAY-ACTIVE');
  await expect(rows.nth(1)).toContainText('YESTERDAY-ACTIVE');
  await expect(findings).toHaveText(['Missing deed','5','4','1','0']);
  await filter.selectOption('queue');
  await page.evaluate(()=>window.nextQueue());
  await expect(page.getByText('1 new',{exact:true})).toBeVisible();
  await expect(page.locator('.sf-progress.sf-warn')).toContainText('1 order awaiting analysis. Gemini daily quota used up.');
  await expect(rows).toHaveCount(3);
  await expect(rows.first()).toContainText('NEW-ORDER');
  await expect(rows.first()).toContainText('Queued');
  await expect(rows.filter({hasText:'HISTORY-ONLY'})).toHaveCount(0);
  await filter.selectOption('all');
  await expect(rows.filter({hasText:'HISTORY-ONLY'})).toContainText('Not in last queue check');
});

test('live IST counts update on checks and export includes rows beyond Show more',async({page})=>{
  const fixture=workspaceFixture(3);
  await page.route('**/api/**',route=>route.fulfill({json:fixture.response(new URL(route.request().url()).pathname)}));
  await page.addInitScript(()=>{
    const firstSeen=Date.parse('2026-12-15T18:30:00Z');
    const history=Array.from({length:51},(_,index)=>({id:String(index),index,runId:'1',orderNumber:'CHECK-'+index,
      firstSeen,arrivalTime:'12/14/2026 5:45 PM',ready:false,status:'QUEUED'}));
    const data={today:'2026-12-16',history,runs:[],connected:true,hasKey:true,trend:[]};
    window.desktop={onCommand:()=>()=>{},getSettings:async()=>({}),onSearchFix:fn=>{
      window.finishOrder=()=>{Object.assign(history[0],{status:'ACCEPTED',ready:true,categories:['NAME_SEARCH']});fn({unread:0});};
      return ()=>{};
    },searchFix:async(action,input)=>{
      if(action==='badge'||action==='seen')return {unread:0};
      if(action==='details')return {status:history[input.index].status};
      if(action==='comments')return null;
      return structuredClone(data);
    }};
  });
  await page.goto('/');
  await page.getByRole('button',{name:'SearchFix',exact:true}).click();
  await expect(page.locator('.sf-total strong')).toHaveText('51');
  await expect(page.locator('.sf-accepted strong')).toHaveText('0');
  await page.evaluate(()=>window.finishOrder());
  await expect(page.locator('.sf-accepted strong')).toHaveText('1');
  await expect(page.getByRole('table',{name:'SearchFix orders'}).locator('tbody tr')).toHaveCount(50);
  await page.getByLabel('Export format').selectOption('txt');
  const pending=page.waitForEvent('download',{timeout:8000});
  await page.getByRole('button',{name:'Export (51)'}).click();
  const file=await pending;
  const report=await readFile(await file.path(),'utf8');
  expect(report).toMatch(/\| CHECK-50\s+\|/);
  expect(report).toContain('Awaiting analysis');
});
