// Intercept every browser request. This test never connects to the portal or Gemini.
const assert=require('node:assert/strict');
const {browserOptions}=require('../gsheet_dashboard/browser_options.cjs');
const {refreshQueue}=require('../gsheet_dashboard/refresh_queue.cjs');
const {test}=require('node:test');

test('minimized Chrome reads the queue and the Typed Report and releases Typing Assistant', {timeout:90000}, async t=>{
  const {Portal,readQueue,signIn}=await import('./extractor/searchfix/portal.js');
  const {launchSearchFixBrowser}=await import('./extractor/searchfix/browser.js');
  const options=browserOptions();
  const {browser,page}=await launchSearchFixBrowser(options.executablePath,[
    '--host-resolver-rules=MAP * ~NOTFOUND','--disable-background-networking','--no-proxy-server'
  ]);
  // Minimized windows can stop delivering animation frames entirely.
  await page.evaluateOnNewDocument(()=>{window.requestAnimationFrame=()=>0;});
  if(process.env.TV_SEARCHFIX_FOCUS_CHECK==='1') console.log('OWNED_CHROME_PID='+browser.process().pid);
  t.after(()=>browser.close());
  const mainWindow=await page.windowId();
  const minimized=async()=>assert.equal((await browser.getWindowBounds(mainWindow)).windowState,'minimized');
  await minimized();
  const base='https://tv.datatracetitle.com';
  const target='/Queues.aspx?qid=23656';
  const form='<form method="post"><input name="refresh" type="submit" value="Refresh View"></form>';
  function queue(i) {
    const row=(n,kind,link=true)=>'<tr><td>Today</td><td>Available</td><td>'+kind+'</td><td><a href="/Claim">TEST-'+n+'</a></td><td>'+
      (link?'<a href="/OrderOverview.aspx?PublicOrderId=order'+n+'">Overview</a>':'')+'</td></tr>';
    return '<span id="currentlyLoggedinn0">ADS SP2 - Test</span>'+form+
      '<div id="ctl00_ContentPlaceHolder1_pnlResults"><table><tr><th>Arrival Time</th><th>Task Status</th><th>Task Name</th><th>Order Number</th><th>Overview</th></tr>'+
      (i===1?row(1,'SearchFix')+row(2,'Search'):row(newArrival?5:3,'Search Fix')+row(4,'SearchFix',false))+
      '</table>4 items in 2 pages <span class="rgCurrentPage">'+i+'</span><a class="rgPageNext" href="/page2">Next</a></div>';
  }
  let report="preview",previewRequests=0;
  const {PDFDocument}=require('./extractor/node_modules/pdf-lib');
  const pdf=await PDFDocument.create();
  pdf.addPage().drawText('Typed report for TEST-1');
  const pdfBytes=Buffer.from(await pdf.save());
  const downloads=[];
  let gridAvailable=true,loggedIn=false,refreshed=false,claimed=false,opened=0,released=0,empty=false,saveDenied=false;
  let refreshAttempts=0,loginAttempts=0,wrongCount=false,refreshDenied=false,newArrival=false;
  function respond(req) {
    const url=new URL(req.url());
    const html=body=>req.respond({contentType:'text/html',body});
    if(url.pathname==='/Claim') claimed=true;
    if(url.pathname==='/login') {
      loginAttempts++;
      loggedIn=req.postData().includes('user=test') && req.postData().includes('password=fixture');
      return html(queue(1));
    }
    if(url.pathname==='/Queues.aspx') {
      if(!loggedIn)return html('<form method="post" action="/login"><input id="signInName" name="user"><input type="password" id="password" name="password"><button id="next">Login</button></form>');
      if(req.method()==='POST') {
        refreshAttempts++;
        if(refreshDenied) return req.respond({status:403,contentType:'text/html',body:'Access denied'});
        if(refreshAttempts===1) return req.respond({status:503,contentType:'text/html',body:'Try again'});
        refreshed=true;
        wrongCount=refreshAttempts===2;
        if(wrongCount) return html(queue(1).replace('4 items','5 items'));
      }
      if(!gridAvailable) return html('<span id="currentlyLoggedinn0">ADS SP2 - Test</span>');
      return html(queue(1));
    }
    if(url.pathname==='/page2')return html(wrongCount?queue(2).replace('4 items','5 items'):queue(2));
    if(url.pathname==='/OrderOverview.aspx' && url.searchParams.get('PublicOrderId')==='history')return html(
      `<form><div data-order-number="TEST-1"></div>3 Total Comments
        <table id="ctl00_OrderCommentControl1_dgComments">
          <tr><td></td><td>2026-12-16 15:30</td><td>Client</td><td>Latest</td></tr>
          <tr hidden><td></td><td>2026-12-16 15:20</td><td>Client</td><td>Hidden row</td></tr>
          <tr><td colspan="4"><a href="javascript:__doPostBack('ctl00$OrderCommentControl1$dgComments','Page$2')">2</a></td></tr>
        </table></form>
        <script>window.__doPostBack=(id,arg)=>{
          if(id==='ctl00$OrderCommentControl1$dgComments' && arg==='Page$2')
            document.querySelector('table').innerHTML='<tr><td></td><td>2026-12-15 15:30</td><td>Client</td><td>Older row</td></tr>';
        }</script>`);
    if(url.pathname==='/OrderOverview.aspx')return html(
      '<div data-order-number="TEST-1"></div><table id="ctl00_OrderCommentControl1_dgComments">'+
      '<tr><td>Flag</td><td>TimeStamp<select><option>All</option></select></td><td>User</td><td></td></tr>'+
      '<tr><td><input type="checkbox"></td><td>2026-12-14 12:00</td><td>OWLServiceUser</td><td>TV Auto Suspend</td></tr>'+
      '<tr><td><input type="checkbox"></td><td>2026-12-14 11:59</td><td>RVSI-Outsource: Client</td><td>Check vesting</td></tr>'+
      '</table><a href="/Attachments.aspx?PublicOrderId=order1">Attachments</a><a href="/TypingAssistant.aspx?PublicOrderId=order1">Typing Assistant</a>');
    if(url.pathname==='/Orders/attachment/Manager/order1') {
      const row=(n,name,date)=>{const guid='00000000-0000-4010-8000-00000000000'+n;
        return '<tbody id="'+guid+'"><tr><td class="filenameCell"><a href="javascript:void(0);" onclick="openAttachment(\''+guid+'\');this.style.color=\'purple\';">'+name+'</a></td></tr>'+
          '<tr class="lastrow"><td><i>Attached by Fixture on '+date+' @ 10:12:00 AM</i></td></tr></tbody>';};
      return html('<h1>Attachments</h1><table id="tblAttachments" style="display:none">'+
        row(1,'Fixture_Search Package.pdf','12/01/2026')+row(2,'Fixture_Search Package.pdf','12/12/2026')+
        row(3,'Fixture_Pacer.pdf','12/12/2026')+row(4,'Fixture_Patriot.pdf','12/12/2026')+
        row(5,'TypingAssistant_Fixture.txt','12/12/2026')+row(6,'Checklist.xlsx','12/12/2026')+
        '</table><table id="tblSharedAttachments" hidden>'+row(7,'Unrelated_Typed Report.pdf','12/12/2026')+'</table>');
    }
    if(url.pathname==='/attachment.ashp') {
      const id=url.searchParams.get('publicAttachmentId');
      downloads.push(id.slice(-1));
      return req.respond({contentType:id.endsWith('5')?'text/plain':'application/pdf',body:id.endsWith('5')?'TA fixture':pdfBytes});
    }
    if(url.pathname==='/Attachments.aspx') return html('<h1>Attachments</h1><a href="/Tax.pdf">Tax.pdf</a>');
    if(url.pathname==='/Tasks.aspx' && report==='tasks-blocked')
      return req.respond({status:401,contentType:'text/html',body:'<h1>Access denied</h1>'});
    if(url.pathname==='/Tasks.aspx' && report==='word')
      return html("<h1>Tasks</h1><table><tr><td>TypingModule</td><td><a onclick=\"gotoTask('workflow','944','123','678',true)\">Open</a></td></tr></table>");
    if(url.pathname==='/Tasks.aspx') return html('<h1>Tasks</h1><table><tr><td>Typing Module Task</td><td><a href="/Exam?id=workflow&amp;wfttid=944">Open</a></td></tr></table>');
    if(url.pathname==='/Exam') {
      if(report==='word') return html("<h1>Exam</h1><button onclick=\"launchPreviewDocument('/','order1','workflow','fixture',true)\">Preview Output</button>");
      if(report==='absent') return req.respond({status:302,headers:{location:'/MissingReport.aspx'}});
      if(report==='blocked')return req.respond({status:403,contentType:'text/html',body:'<h1>Access denied</h1>'});
      if(report==='challenge')return html('<title>Attention Required! | Cloudflare</title><p>Sorry, you have been blocked. This website is using a security service.</p>');
      if(report==='denied') return html('<h1>This order could not be found</h1>');
      if(report==='loading') return html('<p>Loading. Please wait</p><script>setTimeout(()=>document.body.textContent="Typed report for TEST-1 after rendering"+" with the complete legal description and vesting.",10500)</script>');
      return html('<h1>Exam</h1><p>Typed report for TEST-1 with the complete legal description and vesting details.</p><a href="/DocGen/GeneratePreviewDocument?publicOrderId='+(report==='wrong'?'other':'order1')+'">Preview Output</a>');
    }
    if(url.pathname==='/DocGen/GeneratePreviewDocument') {
      previewRequests++;
      if(report==='word') return req.respond({contentType:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        body:require('node:fs').readFileSync(require('node:path').join(__dirname,'tests/fixtures/typed-report.docx'))});
      if(report==='broken')return html('Document unavailable');
      return req.respond({contentType:'application/pdf',body:pdfBytes});
    }
    if(url.pathname==='/TypingAssistant.aspx') {
      if(req.method()==='POST') {
        assert.match(req.postData(),/btnSaveAndClose=Save\+and\+Close/);
        if(saveDenied) return req.respond({status:403,contentType:'text/html',body:'<script>window.close()</script>'});
        released++;
        return html('<script>window.close()</script>');
      }
      opened++;
      return html('<form method="post"><textarea name="report">'+(empty?'':'Vesting: fixture')+'</textarea><input type="submit" name="btnSaveAndClose" id="btnSaveAndClose" value="Save and Close"></form>');
    }
    return req.respond({status:404,body:''});
  }
  // Install the fixture before navigating every background tab.
  const proto=Object.getPrototypeOf(page);
  const goto=proto.goto;
  const hooked=new Set();
  proto.goto=async function(...args) {
    if(!hooked.has(this)) {
      await this.setRequestInterception(true);
      this.on('request',respond);
      this.on('console',msg=>{if(msg.type()==='warning') console.warn(msg.text());});
      hooked.add(this);
    }
    return goto.apply(this,args);
  };
  const noop=()=>{};
  const settings={queueUrl:base+target,username:'test',password:'fixture'};
  const stages=[];
  const tasks=await readQueue(page,settings,refreshQueue,stage=>stages.push(stage),noop,{wait:async()=>{}});
  assert.ok(loggedIn && refreshed);
  assert.equal(loginAttempts,1);
  assert.equal(refreshAttempts,3);
  assert.equal(stages.filter(stage=>stage.startsWith('Retrying the TitleVision queue')).length,2);
  assert.deepEqual(tasks.map(task=>task.orderNumber),['TEST-1','TEST-3','TEST-4']);
  assert.equal(tasks[2].url,null);
  await minimized();
  refreshDenied=true;
  await assert.rejects(readQueue(page,settings,refreshQueue,noop,noop,{wait:async()=>{}}),
    {pause:true,message:'Queue access denied (403). Check your TitleVision login.'});
  assert.equal(refreshAttempts,4);
  refreshDenied=false;
  // A new check must refresh every page, including after a failed scan.
  newArrival=true;
  const updated=await readQueue(page,settings,refreshQueue,noop,noop,{wait:async()=>{}});
  assert.equal(refreshAttempts,5);
  assert.deepEqual(updated.map(task=>task.orderNumber),['TEST-1','TEST-5','TEST-4']);
  await minimized();
  // Direct saved-order restarts still verify the account even when the grid is unavailable.
  gridAvailable=false;
  refreshed=false;
  await signIn(page,settings,refreshQueue,noop,{direct:true});
  assert.equal(refreshed,false);
  gridAvailable=true;
  const portal=new Portal(page,noop,noop);
  const history=await portal.readCommentHistory({...tasks[0],id:'history',url:base+'/OrderOverview.aspx?PublicOrderId=history'});
  assert.equal(history.commentsIncomplete,false);
  assert.equal(history.commentTotal,3);
  assert.deepEqual(history.comments.map(c=>c.text),['Latest']);
  assert.deepEqual(history.archivedComments.map(c=>c.text),['Latest','Hidden row','Older row']);
  await assert.rejects(portal.readOverview({...tasks[0],id:'different'}),/safe Order Overview link/);
  const snapshot=await portal.readOverview(tasks[0]);
  assert.equal(snapshot.commentsVisible,true);
  assert.deepEqual(snapshot.comments,[
    {author:'OWLServiceUser',date:'2026-12-14',time:'12:00:00',text:'TV Auto Suspend'},
    {author:'RVSI-Outsource: Client',date:'2026-12-14',time:'11:59:00',text:'Check vesting'}
  ]);
  assert.equal(portal.files,undefined);
  assert.equal(opened,0);
  await portal.open(tasks[0]);
  assert.equal(portal.files[0].name,'Tax.pdf');
  assert.equal(tasks[0].arrivalTime,'Today');
  const manager=new Portal(page,noop,noop);
  manager.task=tasks[0];
  const manifest=await manager.support('attachments',base+'/Orders/attachment/Manager/order1');
  assert.equal(manifest.attachments.length,7);
  assert.ok(manifest.attachments.some(f=>f.location==='Shared' && f.name==='Unrelated_Typed Report.pdf'));
  assert.ok(manifest.attachments.some(f=>f.name==='Checklist.xlsx'));
  manager.files=manifest.attachments;
  const evidence=await manager.documents([{requiredDocuments:['TA','PACER','PATRIOT','SEARCH_PACKAGE']}]);
  assert.deepEqual(evidence.failed,[]);
  // Both revisions must be read before de-duplicating by file content.
  assert.deepEqual(downloads.sort(),['1','2','3','4','5']);
  assert.deepEqual(evidence.uploaded.map(file=>file.fileType).sort(),['PACER','PATRIOT','SEARCH_PACKAGE','SEARCH_PACKAGE','TA']);
  assert.equal(evidence.uploaded.find(file=>file.fileType==='TA').inlineText,'TA fixture');
  assert.equal(opened,0);
  await manager.cleanup();
  const typed=()=>portal.documents([{requiredDocuments:['TYPED_REPORT']}]);
  const preview=await typed();
  await minimized();
  assert.equal(preview.uploaded[0]?.fileType,'TYPED_REPORT');
  assert.deepEqual(preview.uploaded[0].bytes,pdfBytes);
  assert.equal(previewRequests,1);
  for(report of ['broken','loading']) {
    const result=await typed();
    assert.match(result.uploaded[0]?.inlineText,/complete legal description/);
    assert.equal(result.failed.length,0);
  }
  for(report of ['wrong','absent','denied']) {
    const result=await typed();
    assert.equal(result.uploaded.length,0);
    assert.match(result.failed[0],/Typed Report unavailable/);
  }
  for(report of ['blocked','challenge']) {
    const result=await typed();
    assert.equal(result.uploaded.length,0);
    assert.match(result.failed[0],/Typing Module access denied/);
    if(report==='blocked') assert.match(result.failed[0],/HTTP 403/);
    else assert.doesNotMatch(result.failed[0],/HTTP/);
  }
  report='tasks-blocked';
  const blockedTasks=await typed();
  assert.equal(blockedTasks.uploaded.length,0);
  assert.match(blockedTasks.failed[0],/Tasks access denied \(HTTP 401\).*login/);
  assert.equal(previewRequests,2);
  report='word';
  const word=await typed();
  assert.match(word.uploaded[0]?.inlineText,/Word preview for Lot 7/);
  assert.equal(previewRequests,3);
  assert.equal((await browser.pages()).length,2);
  assert.equal(await portal.typingAssistant(),'Vesting: fixture');
  await minimized();
  assert.equal(released,1);
  // A pause arrives after the popup has opened. The critical section
  // must still submit Save and Close before honoring cancellation.
  portal.check=()=>{if (opened>1) throw Error('pause');};
  empty=true;
  assert.equal(await portal.typingAssistant(),'');
  await minimized();
  assert.equal(released,2);
  assert.equal(opened,2);
  assert.equal(claimed,false);
  assert.throws(()=>portal.check(),/pause/);
  portal.check=noop;
  empty=false;
  const original=proto.evaluate;
  proto.evaluate=async function(fn,...args) {
    if(fn.name==='saveAndCloseTypingAssistant') await original.call(this,()=>{document.querySelector('textarea').value='changed';});
    return original.call(this,fn,...args);
  };
  await assert.rejects(portal.typingAssistant(),e=>e.pause && /Save and Close/.test(e.message));
  assert.equal(released,2);
  assert.ok(!portal.ta.isClosed());
  proto.evaluate=original;
  await portal.ta.evaluate(()=>{document.querySelector('textarea').value='Vesting: fixture';});
  await portal.releaseAssistant();
  assert.equal(released,3);
  assert.equal(portal.ta,null);
  saveDenied=true;
  await assert.rejects(portal.typingAssistant(),e=>e.pause && /Save and Close/.test(e.message));
  assert.equal(released,3);
  assert.ok(!portal.ta.isClosed());
  await minimized();
  await portal.cleanup();
});
