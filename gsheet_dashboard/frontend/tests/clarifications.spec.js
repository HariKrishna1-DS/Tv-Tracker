import {test,expect} from '@playwright/test';
import {workspaceFixture} from './workspace-fixture.js';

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
    window.desktop={...window.desktop,openClarificationSample:async()=>{window.sampleLaunches=(window.sampleLaunches||0)+1;},
      openWorkerSample:async()=>{window.workerLaunches=(window.workerLaunches||0)+1;}};
  });
  data.due=Date.now()+500;
  await page.getByRole('button',{name:'Clarification Orders',exact:true}).click();
  await expect(page.getByRole('button',{name:'Check now'})).toBeEnabled();
  await page.getByRole('button',{name:'Two-user test'}).click();
  await expect.poll(()=>page.evaluate(()=>window.sampleLaunches)).toBe(1);
  await page.getByRole('button',{name:'Shared Worker sample'}).click();
  await expect.poll(()=>page.evaluate(()=>window.workerLaunches)).toBe(1);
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
    first,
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
    {...first,number:'PREVIOUS-DAY',out:Date.parse('2026-12-28T04:59:59Z'),reason:'Workflow Suspended',active:true,runGroup:'existing'},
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
  await expect(list).toHaveCount(6);
  await expect(button('Total Clarifications 6')).toContainText('5 unique orders');
  for (const label of ['Total Clarifications 6','Within SLA 3','Outside SLA 1','Waiting for Clarification 2','Missed SLA 1','Completed Within SLA 2'])
    await expect(button(label)).toBeVisible();
  await expect(table.locator('thead th')).toHaveCount(10);
  await expect(table.locator('thead th').nth(0)).toContainText('Queue Date');
  await expect(table.locator('thead th').nth(1)).toContainText('Order / Product');
  await expect(list.first().locator('td').first()).toHaveText('Dec 28, 2026');
  await expect(table).toContainText('−42 min');
  await expect(table).toContainText('+1 hr 15 min');
  await expect(page.getByRole('timer')).toHaveText('00:01:16');
  await page.locator('.clarification-view').screenshot({path:test.info().outputPath('dashboard.png')});
  expect((await page.locator('.cl-cards').boundingBox()).height).toBeLessThan(82);
  await button('Active Queue (3)').click();
  await expect(list).toHaveCount(3);
  await button('Queue Date').click();
  await expect(list.first().locator('td').first()).toHaveText('Dec 27, 2026');
  await expect(list.first().locator('td').nth(1)).toContainText('PREVIOUS-DAY');
  await button('Queue Date').click();
  await expect(list.first().locator('td').first()).toHaveText('Dec 28, 2026');
  await button('Workflow Suspended 1').click();
  await expect(list).toHaveCount(1);
  await expect(table).toContainText('PREVIOUS-DAY');
  await expect(button('Total Clarifications 1')).toBeVisible();
  await button('1 Day').click();
  await expect(list).toHaveCount(6);
  await button('New 1').click();
  await expect(list).toHaveCount(1);
  await button('TPS-AD-10971810').click();
  await expect(table.locator('.cl-detail td')).toHaveAttribute('colspan','10');
  await expect(table).toContainText('QA_Reviewer');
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
  await button('Total Clarifications 6').click();
  await button('Arrival Time').click();
  await expect(list.first()).toContainText('TPS-AD-10971966');
  await button('SLA / NB').click();
  await expect(list.first()).toContainText('TPS-AD-1264254');
  const search=page.getByLabel('Search clarifications');
  await search.fill('two owner');
  await expect(list).toHaveCount(2);
  await search.fill('');
  await button('This Month').click();
  await expect(list).toHaveCount(7);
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
