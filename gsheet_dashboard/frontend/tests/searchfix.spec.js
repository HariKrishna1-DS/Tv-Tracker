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
    window.desktop={onSearchFix:fn=>{listener=fn;return ()=>{listener=null;};},onCommand:()=>()=>{},getSettings:async()=>({}),searchFix:async(action,input)=>{
      if(action==='badge')return badge;
      if(action==='seen'){badge={unread:0};listener?.(badge);return badge;}
      if(action==='watch')data.watch=input;
      if(action==='get-key')window.keyPageRequested=true;
      if(action==='save') data.hasKey=!!input.key;
      if(action==='start'){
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
        const issues=[{claim:'Check deed',issueType:'MISSING_DEED',decision:'ACCEPTED',evidence:[{document:'Search package.pdf',page:7,finding:'Instrument found.'}]}];
        if(input.index===2) issues.push({claim:'Check the report comment',issueType:'REPORT_COMMENT_DISCREPANCY',
          decision:'REVIEW_REQUIRED',reason:'Missing Typed Report'});
        return {reason:input.id==='2'?'A previous assessment':input.index===2?'Typed Report · TitleVision denied access to the Typing Module (HTTP 403).':'The cited instrument needs review.',
          status:orders[input.index].status,issues};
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
  await expect(page.getByText('Project limits')).toHaveCount(0);
  const getKey=page.getByRole('link',{name:'Get Gemini API key'});
  await expect(getKey).toHaveAttribute('href','https://aistudio.google.com/api-keys');
  await getKey.click();
  expect(await page.evaluate(()=>window.keyPageRequested)).toBe(true);
  await page.screenshot({path:'../../desktop/test-output/searchfix-settings.png'});
  await page.getByLabel('Gemini API key').fill('synthetic-key-for-test-only');
  await button('Save settings').click();
  await button('Start analysis').click();
  await expect(page.getByText('3 of 6 processed')).toBeVisible();
  await expect(page.locator('.sf-now')).toContainText('DEMO-1045');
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
  await button('DEMO-1042').click();
  await expect(page.getByRole('dialog')).toContainText('Search package.pdf · Page 7');
  await page.keyboard.press('Escape');
  await button('SLA Status').click();
  await button('SearchFix').click();
  await page.getByLabel('Filter by status').selectOption('DISPUTED');
  await expect(page.getByRole('table',{name:'SearchFix orders'}).locator('tbody tr')).toHaveCount(1);
  await button('Pause').click();
  await button('Resume').click();
  await button('Pause').click();
  await button('DEMO-1044').click();
  await expect(page.getByRole('dialog').getByLabel('Claim outcomes')).toHaveText('1 accepted · 1 needs review');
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
      ...(index===0?{commentCount:2,commentPreview:'Please check the name in PACER and Patriot.'}:{})
    }));
    const data={connected:true,hasKey:true,today:'2026-12-14',trend:[{date:'2026-12-14',total:5,review:2,accepted:1,disputed:1}],history:orders,
      current:{id:'2',state:'paused',created:created+300000,orders:[],message:'The queue could not be opened.'},
      runs:[{id:'2',state:'paused',created:created+300000,count:0},{id:'1',state:'complete',created,count:orders.length}]};
    window.restarts=[];
    window.desktop={onCommand:()=>()=>{},getSettings:async()=>({}),searchFix:async(action,input)=>{
      if(action==='badge'||action==='seen')return {unread:0};
      if(action==='details')return {reason:'Earlier result',status:orders[input.index].status};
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
  await page.locator('.sf tbody tr').nth(2).locator('.sf-assessment').click();
  await expect(dialog).toContainText('Earlier result');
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

test('SearchFix uses first seen IST for filters, reviews, findings and saved exports',async({page})=>{
  const fixture=workspaceFixture(3);
  await page.route('**/api/**',route=>route.fulfill({json:fixture.response(new URL(route.request().url()).pathname)}));
  await page.addInitScript(()=>{
    const firstSeen=Date.parse('2026-12-14T20:45:00Z'); // Dec 15 in IST.
    const history=[
      {orderNumber:'TODAY-OLD',arrivalTime:'12/15/2026 6:00 AM',presence:'absent'},
      {orderNumber:'YESTERDAY-ACTIVE',arrivalTime:'12/14/2026 5:50 PM',presence:'active'},
      {orderNumber:'TODAY-ACTIVE',arrivalTime:'12/08/2026 4:30 PM',presence:'active'},
      {orderNumber:'HISTORY-ONLY',arrivalTime:'12/07/2026 2:00 PM',presence:'absent'},
      {orderNumber:'FIRST-SEEN-ONLY'}
    ].map((row,index)=>({...row,firstSeen:firstSeen-(index===1?1:index===3?8:0)*86400000,index,id:String(index),
      runId:'1',ready:true,linked:true,status:'ACCEPTED',categories:['MISSING_DEED','MISSING_DEED']}));
    const data={connected:true,hasKey:true,today:'2026-12-15',trend:[],runs:[],history};
    window.desktop={onCommand:()=>()=>{},getSettings:async()=>({}),
      searchFix:async (action,input)=>{
        if(action==='badge'||action==='seen') return {unread:0};
        const order=history[input.index];
        if(action==='review') Object.assign(order,{analysisStatus:'ACCEPTED',status:input.status,reviewCount:1,
          review:{status:input.status,at:firstSeen,reason:input.reason}});
        if(action==='details') return {status:'ACCEPTED',reason:'Original finding',checks:[order.firstSeen],
          reviews:order.review?[order.review]:[],issues:[{issueType:'MISSING_DEED',claim:'Check deed',decision:'ACCEPTED'}]};
        if(action==='comments') return {captured:firstSeen,comments:[{author:'Client',text:'=SUM(1,2) <test> & evidence'},
          {author:'Client',text:'Extended comment '+ 'a'.repeat(34000)+' end of comment'}]};
        return structuredClone(data);
      }};
  });
  await page.goto('/');
  await page.getByRole('button',{name:'SearchFix',exact:true}).click();
  const rows=page.getByRole('table',{name:'SearchFix orders'}).locator('tbody tr');
  const filter=page.getByLabel('Filter by first seen date');
  await expect(filter).toHaveValue('today');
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
  await expect(page.getByRole('dialog')).toContainText('Original analysis · Accepted');
  await expect(page.getByRole('dialog')).toContainText('Verified locally');
  await page.keyboard.press('Escape');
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
      expect(sheet('Orders')).toHaveLength(2);
      expect(sheet('Orders')[1]).toEqual(expect.arrayContaining(['HISTORY-ONLY','Disputed','Verified locally','Accepted','Original finding']));
      expect(sheet('Findings')[1]).toEqual(['Missing deed',1,0,1,0]);
      expect(book.Sheets.Comments.E2.t).toBe('s');
      expect(book.Sheets.Comments.E2.f).toBeUndefined();
      expect(sheet('Comments').slice(2).map(row=>row[4]).join('')).toBe('Extended comment '+ 'a'.repeat(34000)+' end of comment');
    } else {
      const text=ext==='txt'?bytes.toString('utf8'):Buffer.from(CFB.find(CFB.read(bytes,{type:'buffer'}),'/word/document.xml').content).toString('utf8');
      for(const value of ['HISTORY-ONLY','Verified locally','Original finding','Disputed','Missing deed','2026-12-07']) expect(text).toContain(value);
      expect(text).not.toContain('TODAY-ACTIVE');
      expect(text).toContain('end of comment');
    }
    await file.saveAs('../../desktop/test-output/'+file.suggestedFilename());
  }
  await filter.selectOption('all');
  await expect(rows).toHaveCount(5);
  await expect(rows.first()).toContainText('TODAY-ACTIVE');
  await expect(rows.nth(1)).toContainText('YESTERDAY-ACTIVE');
  await expect(findings).toHaveText(['Missing deed','5','4','1','0']);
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
  expect(await readFile(await file.path(),'utf8')).toContain('Order · CHECK-50');
});
