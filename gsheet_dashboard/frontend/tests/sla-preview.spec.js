import {test,expect} from '@playwright/test';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {workspaceFixture} from './workspace-fixture.js';

async function setup(page,{empty=false,comparison=false,duplicates=false}={}){
  const fixture=workspaceFixture(35);
  const previews=empty?[]:[3,2,1].map((id,index)=>({id,name:`preview${id}`,row_count:[3,4,2][index],created:`2026-10-${16-index}T04:00:00Z`}));
  let selected=3,mode='tracker';
  const publications=[],refreshes=[];
  const columns=['Order Number','Status','Product','SLA Expiration','SLA Category'];
  function report(id){
    const preview=previews.find(p=>p.id===id);
    const count=mode==='excel'?1:preview?.row_count||0;
    const rows=Array.from({length:count},(_,i)=>({'Order Number':`${mode==='excel'?'import':`preview${id}`}-${i}`,
      Status:duplicates&&i<2?'Awaiting for Clarification':['Assign to ABS','Cancelled','Ready to Send','QC in Progress'][i%4],Product:'Full Search',
      ...(comparison?{'Queue Presence':i===count-1?'Missing from selected preview':'In selected preview','Status Reason':i===count-1?'Order missing from preview3 compared with preview2':'Saved preview Status'}:{}),
      'SLA Expiration':'2026-10-16 05:00 PM','SLA Category':['Future SLA','Negative SLA','Today SLA'][i%3]}));
    const categories=['Future SLA','Negative SLA','Today SLA'];
    const summary=[...new Set(rows.map(row=>row.Status))].map(Status=>({Status,
      ...Object.fromEntries(categories.map(category=>[category,rows.filter(r=>r.Status===Status&&r['SLA Category']===category).length])),
      'Grand Total':rows.filter(row=>row.Status===Status).length}));
    return {as_of:'2026-10-16',mode,source:mode==='excel'?'Imported Excel':'Saved preview',columns,rows,summary,
      report_scope:mode==='tracker'?'preview':null,preview_id:mode==='tracker'&&preview?id:null,
      ...(comparison?{previous_preview_name:'preview2',captured_order_count:count-1,missing_order_count:1}:{}),
      preview_name:mode==='tracker'&&preview?preview.name:null,preview_row_count:count+(duplicates?2:0),
      ...(duplicates?{captured_order_count:count,duplicate_row_count:2,duplicate_order_count:2,missing_order_number_count:0,
        duplicate_groups:rows.slice(0,2).map((row,index)=>({order_number:row['Order Number'],row_count:2,
          selected_capture_row:index+1,status:row.Status,sla_category:row['SLA Category'],status_reason:'Workflow is suspended',
          selection_reason:'Highest-priority matching condition: Workflow is suspended.'})),
        duplicate_rows:[...rows.slice(0,2).map((row,index)=>({...row,'Capture row':index+1,'SLA selection':'Counted once','Entry condition':'Workflow is suspended','Counted status':row.Status,'Counted SLA':row['SLA Category']})),
          ...rows.slice(0,2).map((row,index)=>({...row,'Capture row':index+4,'SLA selection':'Repeated row','Entry condition':'Last User is blank and Task Status is Available','Counted status':row.Status,'Counted SLA':row['SLA Category']}))]}:{}),
      previews:previews.map(p=>({...p,row_count:p.row_count+(duplicates?2:0)})),
      summary_columns:['Status',...categories,'Grand Total'],excluded_count:0,excluded_rows:[],
      totals:{Status:'Grand Total',...Object.fromEntries(categories.map(category=>[category,rows.filter(r=>r['SLA Category']===category).length])),'Grand Total':count}};
  }
  const settings=()=>({mode,row_count:1,files:[{file:'full.xlsx',rows:1,sheet:'Orders'}],publication_state:'synced'});
  const errors=[];page.on('pageerror',error=>errors.push(error.message));
  await page.route('**/*',async route=>{
    const url=new URL(route.request().url()),name=url.pathname;
    if(name.startsWith('/api/')){
      let body=fixture.response(name);
      if(name==='/api/state')body={...body,previews,report_workspace:settings()};
      if(name==='/api/report-workspace')body=settings();
      if(name==='/api/live-sheets')body={...body,mode,source:mode==='tracker'?'Google Sheets':'Imported Excel'};
      if(name==='/api/report-source'){mode=route.request().postDataJSON().mode;body={...settings(),publication:{synced:true}};}
      if(name==='/api/sla-status')body=report(Number(url.searchParams.get('preview_id')||selected));
      if(name==='/api/sla-preview'){
        selected=route.request().postDataJSON().preview_id;publications.push(selected);
        body={...report(selected),publication:{synced:true,tabs:['SLA Status']}};
      }
      if(name==='/api/report-refresh')refreshes.push(name);
      return route.fulfill({json:body});
    }
    const file=path.join(process.cwd(),'dist',name==='/'?'index.html':name.slice(1));
    try{return route.fulfill({body:await readFile(file),contentType:name.endsWith('.js')?'application/javascript':name.endsWith('.css')?'text/css':'text/html'});}
    catch{return route.fulfill({status:404,body:''});}
  });
  await page.goto('http://localhost:8510/');
  await page.getByRole('button',{name:'SLA Status',exact:true}).click();
  return {errors,publications,refreshes};
}

test('captured rows and unique orders reconcile and repeated rows are inspectable',async({page})=>{
  const {errors}=await setup(page,{duplicates:true});
  const header=page.locator('.sla-status-header');
  const preview=header.getByRole('combobox',{name:'SLA preview'});
  await expect(header.getByRole('heading',{name:'SLA Status',exact:true})).toBeVisible();
  await expect(header.getByText(/As of/)).toHaveCount(0);
  await expect(page.getByRole('textbox',{name:'Search SLA Status orders'})).toHaveCount(0);
  await expect(preview.locator('option:checked')).toContainText('5 captured rows · 3 unique orders');
  const headerBounds=await header.boundingBox();
  const pickerBounds=await header.locator('.sla-preview-picker').boundingBox();
  expect(Math.abs(pickerBounds.x+pickerBounds.width/2-(headerBounds.x+headerBounds.width/2))).toBeLessThan(2);
  const pathField=header.getByLabel('TV Search Production Report',{exact:true});
  await expect(pathField).toBeVisible();
  expect((await pathField.boundingBox()).y).toBeGreaterThan(pickerBounds.y+pickerBounds.height);
  await expect(page.locator('.sla-status-workspace').getByRole('status')).toContainText('5 captured rows − 2 repeated rows = 3 unique captured orders');
  await expect(page.getByRole('button',{name:'Grand Total 3',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'View 2 repeated Order Numbers',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Repeated Order Numbers'});
  await expect(dialog.locator('tbody tr')).toHaveCount(4);
  await expect(dialog.getByRole('cell',{name:'Counted once',exact:true})).toHaveCount(2);
  await expect(dialog.getByRole('cell',{name:'Repeated row',exact:true})).toHaveCount(2);
  await expect(dialog.getByRole('button',{name:/Edit details|Copy order|Add order/})).toHaveCount(0);
  await dialog.getByLabel('Search detail records').fill('preview3-0');
  await expect(dialog.locator('tbody tr')).toHaveCount(2);
  await page.keyboard.press('Escape');
  const repeated=page.getByRole('complementary',{name:'Repeated orders and applied conditions'});
  await expect(repeated).toContainText('Applied condition: Workflow is suspended');
  const entry=repeated.getByRole('button',{name:'Show repeated entries for preview3-0',exact:true});
  const panelBounds=await repeated.boundingBox();
  const currentHeader=await header.boundingBox();
  expect(panelBounds.y).toBeGreaterThan(currentHeader.y+currentHeader.height);
  await entry.click();
  const conditions=page.getByRole('dialog',{name:'Repeated entries · preview3-0'});
  await expect(conditions.locator('tbody tr')).toHaveCount(2);
  await expect(conditions.getByRole('cell',{name:'Workflow is suspended',exact:true})).toBeVisible();
  await page.keyboard.press('Escape');
  await page.screenshot({path:'test-results/sla-repeated-conditions.png',fullPage:true});
  await page.setViewportSize({width:390,height:844});
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await expect(preview).toBeVisible();
  await expect(repeated).toBeVisible();
  expect(await header.evaluate(panel=>panel.scrollWidth<=panel.clientWidth)).toBe(true);
  await header.evaluate(panel=>panel.scrollIntoView({block:'center'}));
  await header.screenshot({path:'test-results/sla-controls-mobile.png'});
  await page.screenshot({path:'test-results/sla-repeated-conditions-mobile.png',fullPage:true});
  expect(errors).toEqual([]);
});

test('preview selection updates SLA cards, statuses, detail rows and download without changing Overview',async({page})=>{
  const {errors,publications,refreshes}=await setup(page);
  const select=page.getByRole('combobox',{name:'SLA preview'});
  await expect(select).toHaveValue('3');
  await expect(page.getByRole('button',{name:'Grand Total 3',exact:true})).toBeVisible();
  const table=page.getByRole('table',{name:'SLA status summary'});
  await expect(table.getByRole('button',{name:'Ready to Send, Grand Total: 1 orders',exact:true})).toBeVisible();
  await select.selectOption('2');
  await expect(select).toBeEnabled();
  await expect(select).toHaveValue('2');
  await expect(page.getByRole('button',{name:'Grand Total 4',exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Future SLA 2',exact:true})).toBeVisible();
  await expect(table.getByRole('button',{name:'QC in Progress, Grand Total: 1 orders',exact:true})).toBeVisible();
  await expect(page.getByRole('link',{name:'Download SLA Status'})).toHaveAttribute('href','/api/export/report?sheet=SLA%20Status&preview_id=2');
  await page.getByRole('button',{name:'Grand Total 4',exact:true}).click();
  const dialog=page.getByRole('dialog');
  await expect(dialog.locator('tbody tr')).toHaveCount(4);
  await expect(dialog).toContainText('preview2-0');
  await expect(dialog).not.toContainText('preview3-0');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button',{name:'Refresh SLA Status',exact:true})).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Refresh production data',exact:true})).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Refresh',exact:true})).toBeVisible();
  await expect(select).toBeEnabled();
  expect(publications).toEqual([2]);
  expect(refreshes).toEqual([]);
  await page.screenshot({path:'test-results/sla-preview-selector.png',fullPage:true,animations:'disabled'});
  await expect(page.getByRole('combobox',{name:'SLA preview'})).toHaveValue('2');
  await page.getByRole('button',{name:'Captures',exact:true}).click();
  await expect(page.getByRole('button',{name:'Refresh production data',exact:true})).toBeVisible();
  await expect(page.getByText('preview3',{exact:true}).first()).toBeVisible();
  expect(errors).toEqual([]);
});

test('Import Excel report keeps its own SLA report and Tracker remembers the selected preview',async({page})=>{
  const {errors}=await setup(page);
  await page.getByRole('combobox',{name:'SLA preview'}).selectOption('1');
  await expect(page.getByRole('button',{name:'Grand Total 2',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Import Excel report',exact:true}).click();
  await expect(page.getByRole('combobox',{name:'SLA preview'})).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Grand Total 1',exact:true})).toBeVisible();
  await expect(page.getByRole('link',{name:'Download SLA Status'})).toHaveAttribute('href','/api/export/report?sheet=SLA%20Status');
  await page.getByRole('button',{name:'Tracker report',exact:true}).click();
  await expect(page.getByRole('combobox',{name:'SLA preview'})).toHaveValue('1');
  await expect(page.getByRole('button',{name:'Grand Total 2',exact:true})).toBeVisible();
  expect(errors).toEqual([]);
});

test('an empty preview history shows zero SLA totals and never the production report',async({page})=>{
  const {errors}=await setup(page,{empty:true});
  await expect(page.getByRole('combobox',{name:'SLA preview'})).toBeDisabled();
  await expect(page.getByRole('button',{name:'Grand Total 0',exact:true})).toBeVisible();
  await expect(page.getByText('No queue orders available.',{exact:true})).toBeVisible();
  expect(errors).toEqual([]);
});

test('SLA status shows only selected-preview orders and its category counts reconcile',async({page})=>{
  const {errors}=await setup(page);
  for(const label of ['Future SLA 1','Negative SLA 1','Today SLA 1','Grand Total 3']){
    await expect(page.getByRole('button',{name:label,exact:true})).toBeVisible();
  }
  await expect(page.getByRole('button',{name:'View missing orders',exact:true})).toHaveCount(0);
  await page.getByRole('button',{name:'View current orders',exact:true}).click();
  const dialog=page.getByRole('dialog');
  await expect(dialog.locator('tbody tr')).toHaveCount(3);
  await expect(dialog).toContainText('preview3-2');
  await expect(dialog).not.toContainText('preview2-');
  expect(errors).toEqual([]);
});
