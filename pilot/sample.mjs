import {createRequire} from 'node:module';
import {reconcile} from '../gsheet_dashboard/eta/clarifications.js';
import {pageCommand} from '../gsheet_dashboard/eta/lib/page.js';
import {parts,inEastern} from '../gsheet_dashboard/eta/lib/eta.js';

export function example(day='2026-12-28') {
  const iso=offset=>new Date(Date.parse(day)+offset*86400000).toISOString().slice(0,10);
  const us=offset=>iso(offset).replace(/(\d+)-(\d+)-(\d+)/,'$2/$3/$1');
  const number='PILOT-'+day;
  const workflow={product:'Sample title',public_id:'sample-A',arrival:us(-7)+' 01:49 PM',
    completed:us(0)+' 02:19 PM',sla:us(-5)+' 03:27 PM [NB]'};
  const order={number,product:workflow.product,workflowId:workflow.public_id,key:number,reason:'Workflow Suspended',
    url:'https://tv.datatracetitle.com/OrderOverview.aspx?PublicOrderId=11111111-1111-1111-1111-111111111111'};
  const notes=[];
  const event=(offset,time,user,text)=>notes.unshift({timestamp:iso(offset)+' '+time,user,text});
  for(const [i,[start,at,end,reply]] of [[-6,'00:15',-5,'12:38'],[-4,'00:39',-4,'08:10'],
    [-4,'16:20',0,'09:21'],[0,'10:23',0,'10:28']].entries()) {
    const who='Reviewer '+(i+1);
    event(start,at,who,'SUSPEND: Product [Sample title] (WFID:101) [Ext] - Partner cannot complete order');
    for(const id of [101,102]) event(start,at,who,'Product [Sample title] (WFID:'+id+') Cannot Complete Order - Confirm sample item '+(i+1));
    for(const id of [101,102]) event(end,reply,'Test client','Product [Sample title] (WFID:'+id+') Continue - Sample answer '+(i+1));
  }
  event(0,'13:40','System','SUSPEND: Product [Sample title] (WFID:101) [Int] - TV Auto Suspend');
  return {order,snapshot:{workflows:[workflow],notes:notes.map((n,position)=>({...n,position}))}};
}

export function bounds(from,to) {
  const midnight=day=>inEastern(...day.split('-').map(Number),0,0);
  return {from:midnight(from),to:midnight(new Date(Date.parse(to)+86400000).toISOString().slice(0,10))-1};
}

export function previousDay(at){
  const {year,month,day}=parts(Date.parse(at));
  return new Date(Date.UTC(year,month-1,day-1)).toISOString().slice(0,10);
}

// Only a built-in sample may reach this document. No markup or URL from user settings.
function markup({order,snapshot}) {
  const prefix='ctl00_ContentPlaceHolder1_';
  const flow=snapshot.workflows[0];
  const headers=Object.assign(Array(20).fill(''),{2:'Product',3:'External Product Number',7:'Arrival Time',
    9:'Completed Time',10:'Delivery Time',11:'Cancelled Time',12:'Suspended Time',13:'SLA/NB'});
  const values=Object.assign(Array(20).fill(''),{2:flow.product,7:flow.arrival,9:flow.completed,13:flow.sla});
  const cells=(row,tag='td')=>row.map(x=>'<'+tag+'>'+x+'</'+tag+'>').join('');
  return `<!doctype html><title>Fictional order · TV Tracker pilot</title>
  <style>body{font:16px system-ui;padding:20px}td,th{padding:5px;text-align:left}tr:nth-child(even){background:#eef6f7}</style>
  <h2>Sample data only</h2><p>You are currently logged in as Demo.</p>
  <p id="${prefix}OrderWorkflowDetails1_pnlOrderDetailsHeader">${order.number}</p>
  <table id="${prefix}grdWorkflowInstances_ctl00"><thead><tr>${cells(headers,'th')}</tr></thead>
  <tbody><tr id="${prefix}grdWorkflowInstances_ctl00__0">${cells(values)}</tr></tbody></table>
  <select id="${prefix}OrderCommentControl1_ProductsDdl"><option>ALL</option></select>
  <table id="${prefix}OrderCommentControl1_dgComments"><tr>${cells(['Flag','TimeStamp','User','Comments'])}</tr>
  ${snapshot.notes.map(n=>'<tr>'+cells(['',n.timestamp,n.user,n.text])+'</tr>').join('')}</table>`;
}

export function sampleRows({order,snapshot},prior=[]) {
  return reconcile(order,prior,snapshot).map(row=>{
    const {url,key,...safe}=row;
    const {received,sla,completed}=row;
    const status=t=>!t||!sla||row.issue?null:t<=sla?'SLA Positive':'SLA Negative';
    return {...safe,active:!completed&&!received&&!row.closedCycle,waiting:row.replyPending,
      remainingMs:received&&sla?sla-received:null,receiptStatus:status(received),
      completionStatus:received?status(completed):null,
      missed:status(received)==='SLA Positive'&&status(completed)==='SLA Negative',
      completedWithin:status(received)==='SLA Positive'&&status(completed)==='SLA Positive'};
  });
}

async function offlineBrowser(headless,read) {
  const {chromium}=createRequire(new URL('../gsheet_dashboard/frontend/package.json',import.meta.url))('playwright');
  const browser=await chromium.launch({channel:'chrome',headless,args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
  try {
    const context=await browser.newContext({serviceWorkers:'block',offline:true});
    return await read(context);
  } finally { await browser.close(); }
}

export async function scanSearchFix(headless,progress) {
  const {assessments}=await import('./worker/fixtures.mjs');
  return offlineBrowser(headless,async context=>{
    await progress(30);
    const page=await context.newPage();
    await page.setContent('<title>SearchFix sample</title><h2>Fictional SearchFix report</h2><table></table>');
    await page.evaluate(rows=>{
      for(const row of rows){
        const tr=document.querySelector('table').insertRow();
        for(const field of ['number','category','status','finding'])tr.insertCell().textContent=row[field];
      }
    },assessments);
    await progress(75);
    return page.locator('tr').evaluateAll(rows=>rows.map(tr=>{
      const [number,category,status,finding]=Array.from(tr.cells,c=>c.textContent);
      return {number,category,status,finding};
    }));
  });
}

export async function scan(day,headless,prior=[],progress=async()=>{}) {
  const fixture=example(day);
  return offlineBrowser(headless,async context=>{
    let requests=0;
    await context.route('**/*',route=>{
      if(route.request().url()!==fixture.order.url || requests++) return route.abort();
      return route.fulfill({contentType:'text/html',body:markup(fixture)});
    });
    await progress(30);
    const page=await context.newPage();
    await page.goto(fixture.order.url,{timeout:10000});
    const result=await page.evaluate('('+pageCommand.toString()+')("clarification",'+JSON.stringify({order:fixture.order,account:'Demo'})+')');
    if(requests!==1 || result.notes_issue || result.workflows.length!==1) throw Error('Sample document incomplete');
    result.workflows[0].public_id=fixture.order.workflowId;
    await progress(75);
    const rows=sampleRows({order:fixture.order,snapshot:result},prior);
    if(rows.length!==4 || rows.some(r=>r.issue || !r.received || !r.firstComment)) throw Error('Incomplete sample');
    return rows;
  });
}
