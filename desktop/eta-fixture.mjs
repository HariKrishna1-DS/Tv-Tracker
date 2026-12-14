// Loaded only in the temporary QA copy. No network fallback or real credentials.
import fs from 'node:fs';
import {join} from 'node:path';
import {createRequire} from 'node:module';
import assert from 'node:assert/strict';
const require = createRequire(import.meta.url);
const folder = process.env.DATATRACE_DATA_DIR;
assert.equal(process.env.DATATRACE_USERNAME,'isolated-fixture');
assert.equal(process.env.DATATRACE_PASSWORD,'isolated-fixture');
assert.equal(process.env.DATATRACE_HEADLESS,'true');
const expectedWorkspace = join(process.env.ETA_TEST_ROOT,'profile','workspace');
assert.equal(fs.realpathSync.native(folder).toLowerCase(),fs.realpathSync.native(expectedWorkspace).toLowerCase());
const options = require('../browser_options.cjs');
const original = options.browserOptions;
options.browserOptions = () => {
  const value = original();
  value.args.push('--host-resolver-rules=MAP * ~NOTFOUND','--disable-background-networking','--no-proxy-server');
  return value;
};
const {session} = await import('./session.js');
const {dateText,related} = await import('./lib/rules.js');
const file = join(folder,'receipts.jsonl');
const receipts = () => fs.existsSync(file) ? fs.readFileSync(file,'utf8').trim().split('\n').map(JSON.parse) : [];
const failure = () => fs.readFileSync(join(process.env.ETA_TEST_ROOT,'scenario'),'utf8');
const arrival = '09/10/2026 10:20 AM';
const product = 'Full Title';
const clock = related({product,arrival});
const prior = dateText(Date.now()-86400000)+' 09:00 AM';
const sla = dateText(Date.now()+3*86400000)+' 01:00 PM [NB]';
const C = 'ctl00_ContentPlaceHolder1_';
const user = '<p id="pageHeader_tdLinks">Currently Logged in as: ADS SP2 - Fixture</p><p>You are currently logged in as Tester.</p>';
const interrupted = () => failure()==='interrupt';
const indices = ground => failure()===(ground?'bulk':'workbook') ? [1,2,3] : [0];
const number = (ground,i=0) => i ? 'TPS-QA-'+(ground?'BULK':'BOOK')+'-'+i : interrupted() && ground ? 'TPS-QA-INTERRUPTED' : ground ? 'TPS-QA-GROUND' : 'TPS-QA-ONLINE';
const href = (ground,i=0) => '/OrderOverview.aspx?PublicOrderId=11111111-1111-1111-1111-11111111111'+(i ? (ground?3:6)+i : ground?(interrupted()?'3':'1'):'2');
const tableRow = (values,tag='td',id='') => '<tr id="'+id+'"><'+tag+'>'+values.join('</'+tag+'><'+tag+'>')+'</'+tag+'></tr>';
function queue(ground) {
  const headers = ['Arrival Time','Task Status','Order Number','Product','SLA Expiration*','ETA','ETA Comments','Online/ Ground','St','County','Client'];
  const red = s=>'<span style="color:red">'+s+'</span>';
  const rows = indices(ground).map(i=>{
    const saved = receipts().find(r=>r.order===number(ground,i));
    const link = '<a title="Order Overview" href="'+href(ground,i)+'">'+number(ground,i)+'</a>';
    return tableRow([arrival,failure()==='suspended'?'Workflow Suspended':'Available',link,product,ground?'3d 0h':red('-1d 0h'),
      saved?.due || (ground?'':red(prior)),saved?.comment || (ground?'':'Prior search required'),ground?'Ground':'Online','MD','Prince Georges','Synthetic Client']);
  });
  return user+'<a href="/Queues.aspx?qid=23656">All Active &amp; Available</a>'+
    '<form method="POST"><input name="refresh" type="submit" value="Refresh View"></form>'+
    '<span id="'+C+'lblTaskRecordCount">'+rows.length+' Record(s)</span><div id="'+C+'pnlResults">'+
    '<table id="'+C+'rdgTaskSummary_ctl00"><thead>'+tableRow(headers,'th')+'</thead><tbody>'+rows.join('')+'</tbody></table></div>';
}
function detail(ground,i) {
  const keys = Array(20).fill(''), values = Array(20).fill('');
  Object.assign(keys,{2:'Product',3:'External Product Number',7:'Arrival Time',9:'Completed Time',10:'Delivery Time',11:'Cancelled Time',13:'SLA/NB'});
  Object.assign(values,{0:'<button id="alarm1" title="Add Reminder">Clock</button><input type="hidden" id="x_hdnPublicWorkflowInstanceId" value="wf1">',
    2:product,3:'P-001',7:arrival,13:sla});
  const reminders = receipts().filter(r=>r.order===number(ground,i));
  if (!ground) reminders.unshift({due:prior,comment:'Additional historical record review is required.'});
  return user+'<div id="'+C+'OrderWorkflowDetails1_pnlOrderDetailsHeader">'+number(ground,i)+'</div>'+
    '<table id="'+C+'grdWorkflowInstances_ctl00"><thead>'+tableRow(keys,'th')+'</thead><tbody>'+tableRow(values,'td',C+'grdWorkflowInstances_ctl00__0')+'</tbody></table>'+
    '<div id="'+C+'ucReminders_pnlReminder">'+(reminders.length?'':'You have no reminders set.')+'<table id="x_gvReminders">'+
    reminders.map(r=>tableRow([r.due,'','','(ETA) '+r.comment,'',clock,'',''])).join('')+'</table></div>'+
    '<select id="'+C+'OrderCommentControl1_ProductsDdl"><option value="all">ALL</option></select>'+
    '<table id="'+C+'OrderCommentControl1_dgComments">'+tableRow(['Flag','TimeStamp','User','Comments'],'th')+'</table>'+
    '<div hidden id="'+C+'ucReminders_PopupAddEditReminder"><input type="radio" id="eta" name="type"><label for="eta">ETA</label>'+
    '<table summary="RadDatePicker"><tr><td><input type="text" id="date"></td></tr></table><textarea id="'+C+'ucReminders_txtDescription"></textarea>'+
    '<a href="#" title="Open the time view popup." id="times">Time</a><a href="#" hidden>5:00 PM</a><a href="#" hidden>2:30 PM</a>'+
    '<button id="add">Add</button><button id="cancel">Cancel</button></div>'+
    '<script>('+form.toString()+')()</script>';
}
function form() {
  const popup=document.querySelector('div[id$=PopupAddEditReminder]');
  document.querySelector('#alarm1').onclick=()=>{popup.hidden=false;};
  document.querySelector('#cancel').onclick=()=>{popup.hidden=true;};
  const slots=[...popup.querySelectorAll('a:not(#times)')];
  document.querySelector('#times').onclick=()=>{for(const el of slots) el.hidden=false;return false;};
  for(const el of slots) el.onclick=()=>{
    document.querySelector('#date').value+=' '+el.textContent.padStart(8,'0');
    for(const time of slots) time.hidden=true;
    return false;
  };
  document.querySelector('#add').onclick=async()=>{
    const receipt={due:document.querySelector('#date').value,comment:popup.querySelector('textarea').value};
    const result=await fetch('/fixture/receipt',{method:'POST',body:JSON.stringify(receipt)});
    if(result.ok) location.reload();
  };
}
// Model the public sign-in redirect entirely inside the intercepted browser.
const loginOrigin = 'https://login.datatracetitle.com';
const portal = 'https://tv.datatracetitle.com';
const auth = loginOrigin+'/fixture/oauth2/v2.0/authorize?redirect_uri='+encodeURIComponent(portal+'/Login.aspx');
let signedIn = false;
let groundReads = 0;
// Exercise the same cached queue page after a tab disappears mid-preview.
const navigate = session.navigate.bind(session);
let dropped = false;
session.navigate = async (tab, url) => {
  await navigate(tab, url);
  if (!dropped && failure()==='drop-frame' && url===portal+'/Queues.aspx?qid=24003') {
    dropped = true;
    await tab.close();
    fs.writeFileSync(join(process.env.ETA_TEST_ROOT,'dropped'),'closed');
    throw new Error("Attempted to use detached Frame 'TEST'.");
  }
};
const page = session.page.bind(session);
session.page = async () => {
  const tab = await page();
  await tab.setRequestInterception(true);
  tab.on('request',async request=>{
    const url = new URL(request.url());
    if(url.href===auth) return request.respond({contentType:'text/html',body:
      '<form method="post" action="'+portal+'/Login.aspx"><input id="signInName" name="user"><input id="password" type="password" name="password"><button id="next">Sign in</button></form>'});
    if(url.origin!==portal) return request.abort();
    // Interrupt the second half of a paired read. Neither case may replay a save.
    const marker = join(process.env.ETA_TEST_ROOT,'renewed-session');
    if(signedIn && failure()==='bulk' && url.search==='?qid=23656' && !fs.existsSync(marker)){
      signedIn=false;
      fs.writeFileSync(marker,'expired');
    }
    const offline = join(process.env.ETA_TEST_ROOT,'network-changed');
    if(signedIn && failure()==='workbook' && url.search==='?qid=24003' && !fs.existsSync(offline)){
      fs.writeFileSync(offline,'interrupted');
      return request.abort('connectionreset');
    }
    if(!signedIn && url.pathname==='/Queues.aspx') return request.respond({status:302,headers:{location:auth}});
    if(url.pathname==='/Login.aspx' && request.method()==='POST') {
      const fields=new URLSearchParams(request.postData());
      if(fields.get('user')!=='isolated-fixture'||fields.get('password')!=='isolated-fixture')return request.abort();
      signedIn=true;
      return request.respond({status:303,headers:{location:portal+'/Queues.aspx?qid=23656'}});
    }
    if(!signedIn)return request.abort();
    const path=url.pathname+url.search;
    const html = body => request.respond({contentType:'text/html',body});
    // Second Ground read in the reviewed run is the reserved, pre-save check.
    if (path==='/Queues.aspx?qid=24003' && failure()==='queue-alert' && ++groundReads===2) {
      fs.writeFileSync(join(process.env.ETA_TEST_ROOT,'queue-alert'),'shown');
      return html(user+'<div>Order Task Alert</div><div>An unspecified error occurred.</div><button id="btnPopCancelOk">OK</button>');
    }
    if(path==='/Queues.aspx?qid=23656'||path==='/Queues.aspx?qid=24003') return html(queue(path.endsWith('24003')));
    for (const ground of [true,false]) {
      const i=indices(ground).find(index=>path===href(ground,index));
      if (i!==undefined) return html(detail(ground,i));
    }
    if(path==='/fixture/receipt' && request.method()==='POST'){
      const ground=indices(true).some(index=>tab.url().endsWith(href(true,index)));
      const i=indices(ground).find(index=>tab.url().endsWith(href(ground,index)));
      assert.notEqual(i,undefined);
      const record={ground,order:number(ground,i),...JSON.parse(request.postData())};
      if (failure()==='bulk' && ground && i===1) {
        // Longer than the old 12s reminder poll. Navigating this tab before
        // the response arrives would cancel the request on a slow site.
        let interrupted=false;
        const left=()=>{interrupted=true;};
        tab.once('framenavigated',left);
        tab.once('close',left);
        await new Promise(resolve=>setTimeout(resolve,14500));
        tab.off('framenavigated',left);
        tab.off('close',left);
        if(interrupted || request.failure()) {
          fs.writeFileSync(join(process.env.ETA_TEST_ROOT,'aborted-first-save'),'aborted');
          return;
        }
      }
      fs.appendFileSync(file, JSON.stringify(record)+'\n');
      if(interrupted()) {
        // External side committed but the process was interrupted before the acknowledgement.
        await session.close();
        process.exit(23);
      }
      if(failure()==='disconnect') { await tab.close(); return; }
      return request.respond({status:200,body:'ok'});
    }
    return request.abort();
  });
  return tab;
};
// The desktop application must propagate its own reviewed-update setting.
