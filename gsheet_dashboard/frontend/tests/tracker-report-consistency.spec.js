import {test,expect} from '@playwright/test';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {workspaceFixture} from './workspace-fixture.js';

async function reports(page){
  const fixture=workspaceFixture(5),syncs=[];
  const refreshes=[],cloudRefreshes=[];
  const statuses=[' COMPLETED  AND DELIVERED ','','Canceled',' Assign  to ABS ','Search In Progress'];
  fixture.rows.forEach((row,index)=>{row.Status=statuses[index];row['In-Time']='10/22/2026 09:00 AM';});
  fixture.rows[0]['Order Number']='MiXeD-1';
  fixture.rows[1]['Task Status']=' Awaiting   for Clarification ';
  fixture.previews.forEach(preview=>preview.row_count=5);
  const settings={mode:'tracker',row_count:2,duplicate_row_count:12,source_overlap_count:2,files:[]};
  const counts={Received:5,Completed:1,Clarification:1,Cancelled:1,'Vendor Pending':1,'In-House Pending':1,'SLA OnTime':0,Missing:0};
  const day={Date:'2026-10-22',...counts,rows:fixture.rows,columns:fixture.columns,sla_rows:[],Previews:['preview32']};
  const month={...fixture.report,...counts,'Month Orders':5,'Completed Orders':1,'Awaiting for Clarification':1,
    'SLA On Time':0,'SLA Missed':0,completed_ids:['MiXeD-1'],completed_keys:['mixed-1'],sla_rows:[]};
  const capacityColumns=['Date','Received','Completed','Clarification','Cancelled','Vendor Pending','In-House Pending','Capacity','Ext capacity'];
  function workbookCapacity(received, token, completed=1, pending=0){
    const counts={Received:received,Completed:completed,'Vendor Pending':pending,Capacity:700,'Ext capacity':750};
    return {columns:capacityColumns,monthly:[{Date:'2026-10',...counts}],daily:[{Date:'2026-10-22',...counts}],
      month:'2026-10',scope_label:'October 2026',capacity:700,extended_capacity:750,mode:'excel',
      source:'TV Search Production Report.xlsx',workbook_token:token};
  }
  await page.route('**/*',async route=>{
    const url=new URL(route.request().url()),name=url.pathname;
    if(name.startsWith('/api/')){
      let body=fixture.response(name);
      if(name==='/api/state')body={...body,report_workspace:settings,pending_sync:2};
      if(name==='/api/report-workspace')body=settings;
      if(name==='/api/report-source'){
        settings.mode=route.request().postDataJSON().mode;
        body={mode:settings.mode,publication:{synced:true}};
      }
      if(name==='/api/report-refresh'){
        cloudRefreshes.push(name);
        return route.fulfill({status:500,json:{error:'Cloud refresh was called'}});
      }
      if(name==='/api/live-sheets')body={...body,source:'Google Sheets',pending_sync:2};
      if(name==='/api/production-report/check'||name==='/api/production-report/proceed'){
        const completed=name.endsWith('/proceed');
        body={export_options_version:1,export_options:route.request().postDataJSON().export_options,
          fingerprint:'checked',candidate_fingerprint:'stable',rows:[],workbook_columns:['Order Number'],
          reports:[],unresolved:[],downloads:[],completed,revert:completed?{token:'undo'}:null};
        if(completed)body.capacity_report=workbookCapacity(4,'applied',2,1);
      }
      if(name==='/api/production-report/revert')body={reverted:true,message:'Excel files restored.',
        capacity_report:workbookCapacity(3,'restored')};
      if(name==='/api/daily-orders')body={rows:[day],selected_date:day.Date,source:'Google Sheets',mode:'tracker'};
      if(name==='/api/monthly-orders')body={rows:[month],source:'Google Sheets',mode:'tracker'};
      if(name==='/api/capacity-report')body={columns:capacityColumns,monthly:[{Date:'2026-10',Received:2,Completed:1,Capacity:700,'Ext capacity':750}],
        daily:[{Date:'2026-10-22',Received:2,Completed:1,Capacity:700,'Ext capacity':750}],month:'2026-10',scope_label:'October 2026',capacity:700,extended_capacity:750,mode:'excel',source:'Imported Excel'};
      if(name==='/api/capacity-report/refresh'){
        refreshes.push(route.request().postDataJSON().report_path);
        body=workbookCapacity(refreshes.length+1,'workbook-'+refreshes.length);
      }
      if(name==='/api/sync'){syncs.push(route.request().postDataJSON());body={started:true};}
      return route.fulfill({json:body});
    }
    const file=path.join(process.cwd(),'dist',name==='/'?'index.html':name.slice(1));
    try{return route.fulfill({body:await readFile(file),contentType:name.endsWith('.js')?'application/javascript':name.endsWith('.css')?'text/css':'text/html'});}
    catch{return route.fulfill({status:404,body:''});}
  });
  return {fixture,syncs,refreshes,cloudRefreshes};
}

test('Tracker capacity reloads the SLA Status path and Import Excel mode uses its imports',async({page})=>{
  const {refreshes,cloudRefreshes}=await reports(page);
  const reportPath='C:\\Reports\\TV Search Production Report.xlsx';
  await page.goto('/');
  await expect(page.getByRole('button',{name:'Daily Orders',exact:true})).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Monthly Orders',exact:true})).toHaveCount(0);
  await page.getByRole('button',{name:'Capacity Report',exact:true}).click();
  await expect(page.getByText('Save a TV Search Production Report path in SLA Status to load Capacity Report.')).toBeVisible();
  await expect(page.getByRole('button',{name:'Refresh production data'})).toBeDisabled();
  await page.getByRole('button',{name:'SLA Status',exact:true}).click();
  await page.getByLabel('TV Search Production Report',{exact:true}).fill(reportPath);
  await page.getByRole('button',{name:'Capacity Report',exact:true}).click();
  const production=page.getByRole('region',{name:'Production Report',exact:true});
  const capacity=page.getByRole('region',{name:'Capacity',exact:true});
  await expect(production).toBeVisible();
  await expect(capacity).toBeVisible();
  await expect(page.getByRole('tablist',{name:'Capacity report views'})).toHaveCount(0);
  const productionBounds=await production.boundingBox();
  expect((await capacity.boundingBox()).y).toBeGreaterThan(productionBounds.y+productionBounds.height);
  await expect(page.getByRole('heading',{name:'Daily capacity',exact:true})).toBeVisible();
  await expect(page.locator('.page-heading .muted')).toHaveText('Plan capacity and track daily workload.');
  await expect(page.locator('.workspace-context .context-preview')).toHaveText('Source: SLA Status workbook');
  const daily=page.locator('section.table-section').filter({has:page.getByRole('heading',{name:'Daily capacity',exact:true})});
  const values=await daily.locator('tbody tr').first().locator('td').allTextContents();
  expect(values).toEqual(['22-10-26','2','1','0','0','0','0','700','750']);
  await expect(page.getByRole('link',{name:'Download PR Excel'})).toHaveAttribute('href',/capacity_workbook=workbook-1/);
  await page.getByRole('button',{name:'Refresh production data'}).click();
  await expect(daily.getByRole('button',{name:'22-10-26, Received: 3',exact:true})).toBeVisible();
  expect(refreshes).toEqual([reportPath,reportPath]);
  expect(cloudRefreshes).toEqual([]);
  const notes=page.getByText('TV Search Production Report.xlsx · October 2026',{exact:true});
  await expect(notes).toBeHidden();
  await page.getByText('Capacity report details',{exact:true}).click();
  await expect(notes).toBeVisible();
  await expect(page.getByText('Tracker reports are waiting for 2 saved captures to sync.',{exact:true})).toHaveCount(0);
  await page.screenshot({path:'test-results/tracker-report-capacity.png',fullPage:true});
  await page.getByRole('button',{name:'Check folder & orders',exact:true}).click();
  await page.getByRole('button',{name:'Proceed — update selected orders',exact:true}).click();
  await expect(daily.getByRole('button',{name:'22-10-26, Received: 4',exact:true})).toBeVisible();
  await expect(daily.getByRole('button',{name:'22-10-26, Completed: 2',exact:true})).toBeVisible();
  await expect(daily.getByRole('button',{name:'22-10-26, Vendor Pending: 1',exact:true})).toBeVisible();
  await expect(page.getByRole('link',{name:'Download PR Excel'})).toHaveAttribute('href',/capacity_workbook=applied/);
  await page.getByRole('button',{name:'Revert Excel',exact:true}).click();
  await page.getByRole('button',{name:'Restore previous Excel',exact:true}).click();
  await expect(daily.getByRole('button',{name:'22-10-26, Received: 3',exact:true})).toBeVisible();
  await expect(daily.getByRole('button',{name:'22-10-26, Completed: 1',exact:true})).toBeVisible();
  await expect(page.getByRole('link',{name:'Download PR Excel'})).toHaveAttribute('href',/capacity_workbook=restored/);
  await page.getByRole('button',{name:'Import Excel report',exact:true}).click();
  await expect(page.getByRole('button',{name:'Import Excel report',exact:true})).toHaveAttribute('aria-pressed','true');
  await expect(page.getByRole('link',{name:'Download PR Excel'})).toHaveAttribute('href','/api/export/report?sheet=PR%20Excel');
  await expect(page.locator('.workspace-context .context-preview')).toHaveText('Source: Excel report');
  expect(refreshes).toEqual([reportPath,reportPath]);
});
