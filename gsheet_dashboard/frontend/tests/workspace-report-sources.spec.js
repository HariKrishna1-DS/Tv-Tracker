import {test, expect} from '@playwright/test';
import {openProductionReport, workspaceFixture} from './workspace-fixture.js';

async function setup(page) {
  const fixture=workspaceFixture(3);
  let mode='tracker';
  const uploads=[];
  await page.route('**/api/**',async route=>{
    const url=new URL(route.request().url()), name=url.pathname;
    let body=fixture.response(name);
    if(name==='/api/state')body={...body,sheet_url:'https://docs.google.com/spreadsheets/d/test-workbook/edit',report_workspace:{mode,row_count:3}};
    if(name==='/api/report-source'){mode=route.request().postDataJSON().mode;body={mode,publication:{synced:true}};}
    if(name==='/api/report-workspace')body={mode,row_count:3};
    if(name==='/api/sla-compare'){
      if(route.request().method()==='POST')uploads.push(route.request().postDataBuffer().toString());
      body={has_production:false,previews:[],orders:[],metrics:{}};
    }
    await route.fulfill({json:body});
  });
  await page.goto('/');
  return uploads;
}

test('SLA actions appear in the reporting bar without a separate page heading',async({page})=>{
  await page.setViewportSize({width:1920,height:1000});
  await setup(page);
  const bar=page.locator('.workspace[data-view="sla"] .workspace-context');
  await expect(bar).toBeVisible();
  await expect(page.locator('.page-heading')).toHaveCount(0);
  const schedule=bar.locator('.sync-schedule summary');
  const sync=bar.getByRole('button',{name:'Sync to Sheets',exact:true});
  const extract=bar.getByRole('button',{name:'Extract Queue',exact:true});
  const status=bar.locator('.context-job');
  for(const control of [sync,schedule,extract,status])await expect(control).toBeVisible();
  expect((await extract.boundingBox()).x).toBeLessThan((await status.boundingBox()).x);
  expect(Math.abs((await extract.boundingBox()).y-(await bar.locator('.context-source').boundingBox()).y)).toBeLessThan(6);
  await bar.screenshot({path:'test-results/sla-actions.png'});
  await schedule.click();
  await expect(bar.getByRole('button',{name:'Save AutoLogin Trigger'})).toBeVisible();
  await schedule.click();
  for(const width of [1280,430]){
    await page.setViewportSize({width,height:900});
    for(const control of [sync,schedule,extract,status]){
      const bounds=await control.boundingBox();
      expect(bounds.x+bounds.width).toBeLessThanOrEqual(width);
    }
  }
});

test('daily and monthly reports require imported report mode',async({page})=>{
  await setup(page);
  for(const section of ['Daily Orders','Monthly Orders','SLA Compare']){
    await expect(page.getByRole('button',{name:section,exact:true})).toHaveCount(0);
  }
  await page.getByRole('button',{name:'Import Excel report',exact:true}).click();
  await expect(page.getByRole('button',{name:'Daily Orders',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Monthly Orders',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Monthly production orders',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Tracker report',exact:true}).click();
  await expect(page.locator('.workspace')).toHaveAttribute('data-view','sla');
});

test('every sidebar workspace has a link to the configured Google Sheet',async({page})=>{
  await setup(page);
  const navigation=page.getByRole('navigation',{name:'Workspace navigation'});
  const captures=navigation.getByRole('button',{name:'Captures',exact:true});
  const changes=navigation.getByRole('button',{name:'Changes',exact:true});
  await expect(changes).toBeVisible();
  expect((await changes.boundingBox()).y).toBeGreaterThan((await captures.boundingBox()).y);
  for(const section of ['SLA Status','Capacity Report','Captures','Changes']){
    await page.getByRole('button',{name:section,exact:true}).click();
    await expect(navigation.getByRole('button',{name:section,exact:true})).toHaveAttribute('aria-current','page');
    const link=page.locator('.workspace-context').getByRole('link',{name:'Google Sheet'});
    await expect(link).toHaveAttribute('href','https://docs.google.com/spreadsheets/d/test-workbook/edit');
    await expect(link).toHaveAttribute('target','_blank');
  }
});

test('SLA Compare accepts dropped report files and rejects other extensions',async({page})=>{
  const uploads=await setup(page);
  await page.getByRole('button',{name:'Saved comparison',exact:true}).click();
  await expect(page.getByText('No Production Report Uploaded')).toBeVisible();
  const workspace=page.getByRole('region',{name:'Production comparison'});
  const transfer=await page.evaluateHandle(()=>{
    const value=new DataTransfer();
    value.items.add(new File(['Order Number,Status\n1,Cancelled'],'production.csv',{type:'text/csv'}));
    return value;
  });
  await workspace.dispatchEvent('dragenter',{dataTransfer:transfer});
  await expect(page.getByText('Drop production reports here to compare')).toBeVisible();
  await workspace.dispatchEvent('drop',{dataTransfer:transfer});
  await expect.poll(()=>uploads.length).toBe(1);
  expect(uploads[0]).toContain('production.csv');
  await expect(page.getByRole('button',{name:'Upload Production Report (Excel)',exact:true})).toBeEnabled();
  const invalid=await page.evaluateHandle(()=>{
    const value=new DataTransfer();value.items.add(new File(['text'],'invalid.txt'));return value;
  });
  await workspace.dispatchEvent('drop',{dataTransfer:invalid});
  await expect(page.getByRole('alert')).toContainText('Choose Excel');
  expect(uploads).toHaveLength(1);
});

test('activity panel stays minimized across pages and shows report loading',async({page})=>{
  await setup(page);
  const panel=page.getByRole('complementary',{name:'Workspace activity'});
  const toggle=panel.getByRole('button');
  await expect(toggle).toHaveAttribute('aria-expanded','false');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded','true');
  await page.getByRole('button',{name:'Captures',exact:true}).click();
  await expect(toggle).toHaveAttribute('aria-expanded','true');
  await toggle.click();
  let release;
  const ready=new Promise(resolve=>{release=resolve;});
  await page.route('**/api/sla-status**',async route=>{await ready;await route.fulfill({status:500,json:{error:'Test report unavailable'}});});
  await page.getByRole('button',{name:'SLA Status',exact:true}).click();
  try {
    await expect(page.locator('.workspace-loading')).toContainText('Loading SLA Status');
    await expect(panel).toContainText('Loading SLA Status');
    await expect(toggle).toHaveAttribute('aria-expanded','false');
    const bounds=await panel.boundingBox();
    expect(bounds.x+bounds.width).toBeLessThanOrEqual(1440);
    expect(bounds.y+bounds.height).toBeLessThanOrEqual(1000);
  } finally {release();}
  await expect(page.locator('.workspace-loading')).toHaveCount(0);
  await expect(panel).toContainText('Workspace ready');
});

test('modern navigation provides settings, theme switch and a capture card archive',async({page})=>{
  await setup(page);
  await expect(page.locator('.sidebar .capture-library')).toHaveCount(0);
  await expect(page.locator('.sidebar-footer')).toHaveCount(0);
  const toggle=page.getByRole('switch',{name:'Dark mode'});
  await toggle.click();
  await expect(page.locator('html')).toHaveAttribute('data-theme','dark');
  await toggle.click();
  await expect(page.locator('html')).toHaveAttribute('data-theme','light');
  await page.getByRole('button',{name:'Captures',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Every capture. One place.'})).toBeVisible();
  await expect(page.locator('.capture-card')).toHaveCount(3);
  await page.getByRole('textbox',{name:'Search saved captures'}).fill('preview32');
  await expect(page.locator('.capture-card')).toHaveCount(1);
  await page.screenshot({path:'test-results/capture-library-light.png',fullPage:true});
  await toggle.click();
  await page.screenshot({path:'test-results/capture-library-dark.png',fullPage:true});
  await page.getByRole('button',{name:'Open capture',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Saved capture',exact:true}).first()).toBeVisible();
  await page.getByRole('button',{name:'Settings',exact:true}).click();
  await expect(page.getByRole('dialog',{name:'Connections & settings'})).toBeVisible();
});

test('Refresh reads the workbook path against the selected queue each time',async({page})=>{
  const fixture=workspaceFixture(264), requests=[], productionChecks=[];
  await page.route('**/api/**',async route=>{
    const request=route.request(), url=new URL(request.url());
    let body=fixture.response(url.pathname);
    if(url.pathname==='/api/sla-status')body={...body,preview_id:31,preview_name:'preview31',previews:fixture.previews,captured_order_count:252};
    if(url.pathname==='/api/production-report')body={folder:'C:\\Previous',previews:fixture.previews,selected_preview_id:31};
    if(url.pathname==='/api/capacity-report/refresh')body={columns:['Date','Received','Completed'],monthly:[],daily:[],
      month:'2026-10',capacity:700,extended_capacity:750,source:'TV Search Production Report.xlsx',workbook_token:'capacity-test'};
    if(url.pathname==='/api/production-report/check'){
      const payload=request.postDataJSON();
      productionChecks.push(payload);
      if(productionChecks.length===1){
        return route.fulfill({status:400,json:{error:'Enter an existing absolute folder path on the computer running Tv Tracker.'}});
      }
      body={export_options_version:1,export_options:payload.export_options,unresolved:[],columns:fixture.columns,
        workbook_columns:['Order Number','Status','SLA Category','Workbook Status'],
        rows:[{'Order Number':'TV-55',Status:'SearchFix','SLA Category':'Today SLA','Workbook Status':'QC in Progress'}],
        reports:[{kind:'report',name:'TV Search Production Report.xlsx',missing:0,orders:[],status_changed:0}]};
    }
    if(url.pathname==='/api/sla-compare'){
      requests.push([url.searchParams.get('preview_id'),request.postDataJSON().report_path]);
      body={has_production:true,selected_preview_id:31,source_files:'TV Search Production Report '+requests.length+'.xlsx',
        orders:[],metrics:{matched:0},transitions:[],sla_summary:{rows:[],totals:{}}};
    }
    await route.fulfill({json:body});
  });
  await page.goto('/');
  const path='\\\\report-share\\Production\\TV Search Production Report.xlsx';
  await page.getByLabel('TV Search Production Report',{exact:true}).fill('"' + path + '"');
  for(const n of [1,2]){
    await page.getByRole('button',{name:'Refresh',exact:true}).click();
    await expect(page.getByText('TV Search Production Report '+n+'.xlsx',{exact:true})).toBeVisible();
  }
  expect(requests).toEqual([['31',path],['31',path]]);
  const header=page.locator('.sla-status-header');
  await expect(header.getByLabel('TV Search Production Report',{exact:true})).toHaveAttribute('title',path);
  await header.screenshot({path:'test-results/sla-controls.png'});
  await page.getByRole('button',{name:'Back to queue'}).click();
  await expect(page.getByRole('table',{name:'SLA status summary',exact:true})).toBeVisible();
  await page.reload();
  await expect(page.getByLabel('TV Search Production Report',{exact:true})).toHaveValue(path);
  await openProductionReport(page);
  const production=page.getByRole('region',{name:'Production Report',exact:true});
  await expect(page.getByLabel('Production report path',{exact:true})).toHaveValue(path);
  await page.getByRole('button',{name:'Check folder & orders',exact:true}).click();
  await expect(production.getByRole('alert')).toContainText('older folder-only Production Report');
  await page.getByRole('button',{name:'Check folder & orders',exact:true}).click();
  await expect(production.getByText('TV Search Production Report.xlsx',{exact:true})).toBeVisible();
  await expect(page.getByRole('heading',{name:'Workbook orders with SLA Status'})).toHaveCount(0);
  await expect(production.getByRole('table')).toHaveCount(0);
  const orderSearch=page.getByRole('textbox',{name:'Search Production Report orders'});
  await orderSearch.fill('TV-55');
  const order=page.getByRole('row').filter({has:page.getByRole('cell',{name:'TV-55',exact:true})});
  await expect(order.getByRole('cell',{name:'SearchFix',exact:true})).toBeVisible();
  await expect(order.getByRole('cell',{name:'QC in Progress',exact:true})).toBeVisible();
  await orderSearch.clear();
  const summary=page.locator('.production-report-files > article');
  for (const [width,columns] of [[1440,4],[1024,2],[430,1]]) {
    await page.setViewportSize({width,height:1000});
    await expect.poll(async () => {
      const report=await page.locator('.production-report').boundingBox();
      const panel=await summary.boundingBox();
      return Math.abs(report.width-panel.width);
    }).toBeLessThan(1);
    await expect.poll(() => summary.locator('.production-order-actions').evaluate(grid =>
      getComputedStyle(grid).gridTemplateColumns.split(' ').length
    )).toBe(columns);
  }
  await page.setViewportSize({width:1440,height:1000});
  expect(productionChecks[1]).toMatchObject({folder:path,shared_report_path:true,preview_id:31});
  await page.getByRole('button',{name:'SLA Status',exact:true}).click();
  await page.getByRole('button',{name:'Remove saved report path'}).click();
  await page.reload();
  await expect(page.getByLabel('TV Search Production Report',{exact:true})).toHaveValue('');
  await openProductionReport(page);
  await expect(page.getByLabel('Production report path',{exact:true})).toHaveValue('C:\\Previous');
});
