import {test,expect} from '@playwright/test';
import {workspaceFixture} from './workspace-fixture.js';

test('Aiven connection and retry operate independently of TitleVision checks',async({page})=>{
  const fixture=workspaceFixture(10);
  const data={available:true,last:Date.now(),rows:[],running:false,config:{mode:'off',minutes:10,headless:true,times:[]}};
  let posts=0;
  await page.route('**/api/**',route=>{
    const name=new URL(route.request().url()).pathname;
    if(name==='/api/desktop/clarifications'){
      if(route.request().method()==='POST')posts++;
      return route.fulfill({json:data});
    }
    const response=fixture.response(name);
    if(name==='/api/state')response.capabilities={desktop:true,titlevision_configured:true};
    return route.fulfill({json:response});
  });
  await page.goto('/');
  await page.evaluate(last=>{
    let state={enabled:false};
    window.desktop={...window.desktop,aiven:async(action,password)=>{
      if(action==='members')return {members:null};
      if(action==='connect' && password==='fixture')state={enabled:true,pending:last,error:'Offline'};
      if(action==='retry')state={enabled:true,last,count:83};
      if(action==='disconnect')state={enabled:false};
      return state;
    }};
  },data.last);
  const click=name=>page.getByRole('button',{name,exact:true}).click();
  await click('Clarification Orders');
  await click('Connect Aiven');
  const field=page.getByLabel('tv_live_worker password');
  await expect(field).toHaveAttribute('type','password');
  await field.fill('fixture');
  await click('Enable sync');
  await expect(page.getByText('Offline',{exact:true})).toBeVisible();
  await click('Retry sync');
  await expect(page.getByRole('status').filter({hasText:'Aiven sync on'})).toContainText('83 orders');
  await click('Manage sync');
  await expect(field).toHaveValue('');
  await page.evaluate(()=>{
    const old=window.desktop.aiven;
    let denied;
    window.desktop.aiven=async(action,password,member)=>{
      if(action==='members')return {members:[]};
      if(action==='approve' && member.id==='a'.repeat(64))return {members:[{...member,access:'approved',role:'employee',canRevoke:true}]};
      if(action==='revoke')return {members:[{...member,access:'revoked',role:'employee'}]};
      if(action==='teamID')return {teamID:'b'.repeat(64)};
      if(action==='connect')denied={enabled:false,teamID:'b'.repeat(64),error:'Approval required'};
      if(denied && ['status','connect'].includes(action))return denied;
      return old(action,password);
    };
  });
  await click('Cancel');
  await click('Manage sync');
  await page.getByText('Manage team access').click();
  await page.getByLabel('Employee name').fill('Second user');
  await page.getByLabel('Public team ID').fill('a'.repeat(64));
  await click('Add user');
  await click('Confirm approval');
  await expect(page.getByText('Second user · employee · approved')).toBeVisible();
  await click('Revoke access');
  await click('Confirm revocation');
  await expect(page.getByText(/employee · revoked/)).toBeVisible();
  await click('Disconnect');
  await expect(page.getByText('Aiven sync off')).toBeVisible();
  await click('Connect Aiven');
  await click('Show team ID');
  await expect(page.getByLabel('Public team ID')).toHaveValue('b'.repeat(64));
  await field.fill('unapproved');
  await click('Enable sync');
  await expect(page.getByText('Approval required',{exact:true})).toBeVisible();
  await expect(field).toHaveValue('');
  expect(posts).toBe(0);
});

test('scheduled runs show Checking and a live timer without posting a second check',async({page})=>{
  const fixture=workspaceFixture(10);
  const data={available:true,rows:[],running:false,config:{mode:'interval',minutes:10,headless:true,times:[]}};
  let posts=0;
  await page.route('**/api/**',route=>{
    const name=new URL(route.request().url()).pathname;
    if(name==='/api/desktop/clarifications'){
      if(route.request().method()==='POST') posts++;
      return route.fulfill({json:data});
    }
    const response=fixture.response(name);
    if(name==='/api/state') response.capabilities={desktop:true,titlevision_configured:true};
    return route.fulfill({json:response});
  });
  await page.goto('/');
  await page.getByRole('button',{name:'Clarification Orders',exact:true}).waitFor();
  await page.evaluate(()=>{
    window.desktop={...window.desktop,openClarificationSample:async()=>{},openWorkerSample:async()=>{}};
  });
  data.due=Date.now()+500;
  await page.getByRole('button',{name:'Clarification Orders',exact:true}).click();
  await expect(page.getByRole('button',{name:'Check now'})).toBeEnabled();
  await expect(page.getByText(/Try approvals and shared checks/)).toHaveCount(0);
  await expect(page.getByRole('button',{name:/Two-user test|Shared Worker sample/})).toHaveCount(0);
  Object.assign(data,{running:true,automatic:true,started:Date.now(),due:Date.now()+600000});
  await expect(page.getByRole('button',{name:'Checking…'})).toBeDisabled();
  const timer=page.getByRole('timer');
  await expect(timer).toHaveText(/^00:00:\d\d$/);
  await expect(timer).not.toHaveText(await timer.textContent());
  Object.assign(data,{running:false,started:null,last:Date.now(),duration:14000});
  await expect(timer).toHaveText('00:00:14');
  await expect(page.getByRole('button',{name:'Check now'})).toBeEnabled();
  expect(posts).toBe(0);
});

test('latest request per order wins before SLA priority, completed files, pagination and export',async({page})=>{
  const fixture=workspaceFixture(10);
  const out=Date.parse('2026-12-28T09:00:00-05:00');
  await page.clock.setFixedTime(new Date(out+3600000));
  const cycle={number:'REPEAT',product:'Full Title',out,received:out+60000,completed:null,remainingMs:0};
  const rows=[
    {...cycle,number:'WAITING',received:null,remainingMs:null,waiting:true},
    {...cycle,out:out-3600000,received:out-120000,completed:out-60000,remainingMs:-900000},
    ...Array.from({length:49},(_,i)=>({...cycle,number:'OPEN-'+i,remainingMs:(49-i)*60000})),
    cycle,
    {...cycle,number:'OVERDUE',remainingMs:-60000}
  ];
  await page.route('**/api/**',route=>{
    const name=new URL(route.request().url()).pathname;
    if(name==='/api/desktop/clarifications') return route.fulfill({json:{
      available:true,rows,config:{mode:'off',minutes:10,headless:true,times:[]}
    }});
    const response=fixture.response(name);
    if(name==='/api/state') response.capabilities={desktop:true,titlevision_configured:true};
    return route.fulfill({json:response});
  });
  await page.goto('/');
  const button=name=>page.getByRole('button',{name,exact:true});
  await button('Clarification Orders').click();
  const orders=page.locator('.cl-order');
  const toggle=page.getByRole('checkbox',{name:'Include Completed Files'});
  await expect(toggle).not.toBeChecked();
  await expect(page.getByRole('columnheader',{name:/SLA Remaining/})).toHaveAttribute('aria-sort','ascending');
  await expect(orders).toHaveCount(50);
  await expect(orders.nth(0)).toHaveText('OVERDUE');
  await expect(orders.nth(1)).toHaveText('REPEAT');
  await expect(orders.nth(2)).toHaveText('OPEN-48');
  const download=page.waitForEvent('download');
  await button('Export').click();
  const csv=await (await import('node:fs/promises')).readFile(await (await download).path(),'utf8');
  expect(csv.match(/"REPEAT"/g)).toHaveLength(1);
  expect(csv.indexOf('"OVERDUE"')).toBeLessThan(csv.indexOf('"REPEAT"'));
  expect(csv).toContain('"WAITING"');
  await button('Next page').click();
  await expect(orders).toHaveText(['OPEN-0','WAITING']);
  await toggle.check();
  await expect(orders.nth(0)).toHaveText('OVERDUE');
  await expect(orders.nth(1)).toHaveText('REPEAT');
  await expect(orders.filter({hasText:'REPEAT'})).toHaveCount(1);
  const allDownload=page.waitForEvent('download');
  await button('Export').click();
  const allCsv=await (await import('node:fs/promises')).readFile(await (await allDownload).path(),'utf8');
  expect(allCsv).toEqual(csv);
  await button('SLA Remaining').click();
  await expect(orders.first()).toHaveText('OPEN-0');
  await button('Next page').click();
  await expect(orders.last()).toHaveText('WAITING');
  await toggle.uncheck();
  await expect(orders.first()).toHaveText('OPEN-0');
});

test('period, SLA cards, search, sorting, export and schedule settings',async({page})=>{
  await page.clock.setFixedTime(new Date('2026-12-28T19:40:00Z'));
  await page.setViewportSize({width:1720,height:1140});
  const fixture=workspaceFixture(10);
  const hour=3600000;
  const start=Date.parse('2026-12-28T09:00:00-05:00');
  const first={number:'TPS-AD-10972004',product:'Foreclosure Certificate',arrival:start-24*hour,
    sla:start+8*hour,out:start,received:start+3*hour,completed:start+4*hour,receiptStatus:'SLA Positive',
    completionStatus:'SLA Positive',completedWithin:true,remainingMs:5*hour,reason:'Blocked'};
  const rows=[
    {...first,firstComment:{timestamp:'2026-12-28 09:00',user:'Requester',text:'Cannot Complete Order - site unavailable.'},
      replyComment:{timestamp:'2026-12-28 12:00',user:'Client reviewer',text:'Continue - use the county website.'}},
    {...first,number:'TPS-AD-10971966',arrival:start-33*hour,out:start+hour,remainingMs:hour+900000,
      received:start+7*hour,completed:start+10*hour,sla:start+8*hour+900000,completionStatus:'SLA Negative',completedWithin:false,missed:true},
    {...first,number:'TPS-AD-1264254',product:'Two Owner',arrival:start-2*hour,out:start+2*hour,received:start+5*hour,
      completed:start+6*hour,sla:start+4*hour+1080000,remainingMs:-2520000,receiptStatus:'SLA Negative',completionStatus:'SLA Negative',completedWithin:false},
    {...first,number:'TPS-AD-10971810',product:'External Update',out:start+3*hour,received:null,completed:null,remainingMs:null,active:true,
      receiptStatus:null,completionStatus:null,waiting:true,completedWithin:false,runGroup:'new',
      firstComment:{timestamp:'2026-12-28 12:00',user:'QA_Reviewer',text:'Cannot Complete Order - need a deed.'}},
    {...first,number:'TPS-AD-76533678',product:'Two Owner',out:start-3*hour},
    {...first,number:'TPS-AD-76533678',out:start-2*hour,received:null,completed:null,waiting:true,remainingMs:null,active:true,runGroup:'existing',
      receiptStatus:null,completionStatus:null,completedWithin:false},
    {...first,number:'PREVIOUS-DAY',out:Date.parse('2026-12-28T04:59:59Z'),reason:'Workflow Suspended',active:true,runGroup:'existing',
      completed:null,completionStatus:null,completedWithin:false},
    {...first,number:'OLD-MONTH',out:Date.parse('2026-11-30T23:00:00-05:00'),active:false,cancelled:true,
      issue:'Missing reply',received:null,completed:null,remainingMs:null,receiptStatus:null,completionStatus:null,completedWithin:false}
  ];
  const data={available:true,running:false,rows,last:start+5*hour+38*60000,due:start+5*hour+48*60000,duration:76000,automatic:true,
    config:{mode:'interval',minutes:10,headless:true,times:[]}};
  await page.route('**/api/**',route=>{
    const request=route.request();
    const name=new URL(request.url()).pathname;
    if(name==='/api/desktop/clarifications'){
      if(request.method()==='POST') {
        const body=request.postDataJSON();
        if(body.action!=='check') data.config=body;
      }
      return route.fulfill({json:data});
    }
    const response=fixture.response(name);
    if(name==='/api/state') response.capabilities={desktop:true,titlevision_configured:true};
    return route.fulfill({json:response});
  });
  await page.goto('/');
  const button=name=>page.getByRole('button',{name,exact:true});
  await button('Clarification Orders').click();
  const table=page.getByRole('table',{name:'Clarification orders'});
  const list=table.locator('tbody tr');
  const toggle=page.getByRole('checkbox',{name:'Include Completed Files'});
  await expect(list).toHaveCount(2);
  await expect(table).not.toContainText('from Title Vision');
  await expect(table).not.toContainText('Queue Date');
  await expect(page.locator('.cl-meta')).toContainText('3 completed hidden');
  await toggle.check();
  await expect(list).toHaveCount(5);
  await expect(list.first()).toContainText('TPS-AD-1264254');
  await button(first.number).click();
  const details=table.locator('.cl-detail');
  await expect(details).toContainText('Out Time · Clarification Sent');
  await expect(details).toContainText('Requester');
  await expect(details).toContainText('site unavailable.');
  await expect(details).toContainText('In Time · Clarification Received');
  await expect(details).toContainText('2026-12-28 12:00 · Client reviewer');
  await expect(details).toContainText('Continue - use the county website.');
  await button(first.number).click();
  await page.getByLabel('Search clarifications').fill('county website');
  await expect(list).toHaveCount(1);
  await expect(list).toContainText(first.number);
  await page.getByLabel('Search clarifications').fill('');
  await expect(button('Total Clarifications 5')).toContainText('5 unique orders');
  for (const label of ['Total Clarifications 5','Within SLA 2','Outside SLA 1','Waiting for Clarification 2','Missed SLA 1','Completed Within SLA 1'])
    await expect(button(label)).toBeVisible();
  await expect(table.locator('thead th')).toHaveCount(9);
  await expect(table.locator('thead th').first()).toContainText('Order / Product');
  await expect(list.first().locator('td')).toHaveCount(9);
  await expect(table).toContainText('−42 min');
  await expect(table).toContainText('+1 hr 15 min');
  await expect(page.getByRole('timer')).toHaveText('00:01:16');
  await page.locator('.clarification-view').screenshot({path:test.info().outputPath('dashboard.png')});
  expect((await page.locator('.cl-cards').boundingBox()).height).toBeLessThan(82);
  await button('Active Queue (3)').click();
  await expect(list).toHaveCount(3);
  await button('Out Time').click();
  await expect(list.first().locator('td').nth(3)).toContainText('Dec 27, 2026');
  await expect(list.first().locator('td').first()).toContainText('PREVIOUS-DAY');
  await button('Out Time').click();
  await expect(list.first().locator('td').nth(3)).toContainText('Dec 28, 2026');
  await button('Workflow Suspended 1').click();
  await expect(list).toHaveCount(1);
  await expect(table).toContainText('PREVIOUS-DAY');
  await expect(button('Total Clarifications 1')).toBeVisible();
  await button('1 Day').click();
  await expect(list).toHaveCount(2);
  await button('Completed Within SLA 1').click();
  await expect(toggle).toBeChecked();
  await expect(table).toContainText('TPS-AD-10972004');
  await toggle.uncheck();
  await expect(table).not.toContainText('TPS-AD-10972004');
  await button('New 1').click();
  await expect(list).toHaveCount(1);
  await button('TPS-AD-10971810').click();
  await expect(table.locator('.cl-detail td')).toHaveAttribute('colspan','9');
  await expect(table).toContainText('QA_Reviewer');
  await expect(details).not.toContainText('In Time · Clarification Received');
  await button('Existing 1').click();
  await expect(list).toHaveCount(1);
  await button('Missed SLA 1').click();
  await expect(list).toHaveCount(1);
  await expect(table).toContainText('TPS-AD-10971966');
  const download=page.waitForEvent('download');
  await button('Export').click();
  const file=await download;
  expect(file.suggestedFilename()).toBe('Clarifications-2026-12-28-to-2026-12-28.csv');
  const csv=await (await import('node:fs/promises')).readFile(await file.path(),'utf8');
  expect(csv.trimStart()).toMatch(/^"Queue Date \(ET\)","Order Number"/);
  expect(csv).toContain('"2026-12-28","TPS-AD-10971966"');
  expect(csv).toContain('TPS-AD-10971966');
  expect(csv).not.toContain('TPS-AD-1264254');
  await button('Total Clarifications 5').click();
  await toggle.check();
  await button('Arrival Time').click();
  await expect(list.first()).toContainText('TPS-AD-10971966');
  await button('SLA / NB').click();
  await expect(list.first()).toContainText('TPS-AD-1264254');
  const search=page.getByLabel('Search clarifications');
  await search.fill('two owner');
  await expect(list).toHaveCount(1);
  await search.fill('TPS-AD-76533678');
  await expect(list).toHaveCount(1);
  await expect(list).toContainText('Waiting for Clarification');
  await expect(list.locator('td').nth(4)).toHaveText('—');
  await search.fill('');
  await button('This Month').click();
  await toggle.check();
  await expect(list).toHaveCount(6);
  await button('Last Month').click();
  await expect(list).toHaveCount(1);
  await expect(list).toContainText('OLD-MONTH');
  await button('Needs review 1').click();
  await expect(table).toContainText('Cancelled');
  await button('Custom Date').click();
  await page.getByLabel('From date').fill('2026-12-27');
  await page.getByLabel('To date').fill('2026-12-27');
  await button('Apply').click();
  await expect(list).toHaveCount(1);
  await expect(list).toContainText('PREVIOUS-DAY');
  const schedule=page.getByLabel('Automatic Check Interval');
  for (const n of [5,10,15,30,60]) {
    await schedule.selectOption(String(n));
    await expect.poll(()=>data.config.minutes).toBe(n);
  }
  await page.getByRole('switch',{name:'Headless'}).click();
  await expect.poll(()=>data.config.headless).toBe(false);
  await schedule.selectOption('daily');
  await page.getByLabel('Check time 1 IST').fill('16:30');
  await button('Save settings').click();
  await expect.poll(()=>data.config.times).toEqual(['16:30']);
  await page.setViewportSize({width:390,height:844});
  await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
});
