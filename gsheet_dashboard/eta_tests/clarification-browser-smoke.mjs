// Explicit browser smoke test. Every request is intercepted before navigation.
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import path from 'node:path';

const origin = 'https://tv.datatracetitle.com';
const active = origin+'/Queues.aspx?qid=23656';
Object.assign(process.env,{DATATRACE_DESKTOP:'1',DATATRACE_USERNAME:'fixture',DATATRACE_PASSWORD:'fixture',
  DATATRACE_QUEUE_URL:active});
const base = process.argv[2] ? pathToFileURL(path.resolve(process.argv[2])+'/') : new URL('../eta/',import.meta.url);
const {PortalSession} = await import(new URL('session.js',base));
const {checkClarifications} = await import(new URL('clarifications.js',base));
const prefix = 'ctl00_ContentPlaceHolder1_';
const header = '<p id="currentlyLoggedinn0">ADS SP2 - Demo</p><p>You are currently logged in as QA.</p>'+
  '<a href="'+active+'">All Active &amp; Available</a>';
const detail = origin+'/OrderOverview.aspx?PublicOrderId=11111111-1111-1111-1111-111111111111';
const grid = '<table id="alternateTaskGrid"><tr><th>Order Number</th><th>Product</th><th>Arrival Time</th><th>Task Status</th></tr>'+
  '<tr><td><a href="'+detail+'">TPS-101</a></td><td>Full Title</td><td>12/21/2026 09:00 AM</td><td>Blocked</td></tr></table>1 item in 1 page';
const cells = (items,tag) => items.map(v=>'<'+tag+'>'+v+'</'+tag+'>').join('');
const cols = Object.assign(Array(20).fill(''), {2:'Product',3:'External Product Number',7:'Arrival Time',9:'Completed Time',
  10:'Delivery Time',11:'Cancelled Time',12:'Suspended Time',13:'SLA/NB'});
const values = Object.assign(Array(20).fill(''), {2:'Full Title',7:'12/21/2026 09:00 AM',12:'12/21/2026 10:00 AM',13:'12/21/2026 01:00 PM [NB]'});
const order = header+'<p id="'+prefix+'OrderWorkflowDetails1_pnlOrderDetailsHeader">TPS-101</p>'+
  '<table id="'+prefix+'grdWorkflowInstances_ctl00"><thead><tr>'+cells(cols,'th')+'</tr></thead><tbody><tr id="'+prefix+
  'grdWorkflowInstances_ctl00__0">'+cells(values,'td')+'</tr></tbody></table>'+
  '<select id="'+prefix+'OrderCommentControl1_ProductsDdl"><option>&lt;ALL&gt;</option></select>'+
  '<table id="'+prefix+'OrderCommentControl1_dgComments"><tr>'+cells(['Flag','TimeStamp','User','Comments'],'th')+'</tr>'+
  '<tr>'+cells(['','2026-12-21 10:40','QA_Client','Product [Full Title] Continue - use the alternate site'],'td')+'</tr>'+
  '<tr>'+cells(['','2026-12-21 10:00','QA_User','Cannot Complete Order - need a deed'],'td')+'</tr></table>';
const open = PortalSession.prototype.page;
let posts,failOnce;
PortalSession.prototype.page = async function(){
  const page=await open.call(this);
  await page.setRequestInterception(true);
  page.on('request',async request=>{
    const url=request.url();
    if (url===detail) return request.respond({contentType:'text/html',body:order});
    if (![active,origin+'/Queues.aspx?qid=24003'].includes(url)) return request.abort();
    const post=request.method()==='POST';
    if (post) {
      posts++;
      if (failOnce) { failOnce=false; return request.respond({status:503,body:'Try again'}); }
    }
    const result=url===active?grid:'<span id="'+prefix+'lblTaskRecordCount">0 Records</span>No records found';
    await request.respond({contentType:'text/html',body:header+'<form method="post"><input type="submit" name="refresh" value="Refresh View"></form>'+
      '<div id="'+prefix+'pnlResults">'+(post?result:'Waiting for refresh')+'</div>'});
  });
  return page;
};
for(const headless of [true,false]){
  posts=0;
  failOnce=headless;
  const rows=await checkClarifications({headless,rows:[]},AbortSignal.timeout(90000));
  assert.equal(posts,headless?3:2);
  assert.equal(rows.length,1);
  assert.equal(rows[0].issue,'');
  assert.equal(rows[0].active,true);
  assert.deepEqual(rows[0].firstComment,{timestamp:'2026-12-21 10:00',user:'QA_User',text:'Cannot Complete Order - need a deed'});
  assert.deepEqual(rows[0].replyComment,{timestamp:'2026-12-21 10:40',user:'QA_Client',text:'Product [Full Title] Continue - use the alternate site'});
  console.log('PASS headless =',headless,'refresh requests =',posts);
}
