import {setTimeout as sleep} from 'node:timers/promises';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {open as openFile} from 'node:fs/promises';
import {openQueueFromRvsi} from './account.js';
import {DEFAULT_SETTINGS, validateOrder, parseRecencyScore, selectEvidenceAttachments} from './core.js';
import {readAttachment, readOrderPage, readSupportingView, openSupportingLink, saveAndCloseTypingAssistant} from './page-reader.js';
import {pause} from './services/gemini.service.js';
import {attachmentFormat,verifyReport} from './services/documentSources.service.js';
import storage from './storage.cjs';

const origin='https://tv.datatracetitle.com';
const grid='#ctl00_ContentPlaceHolder1_pnlResults';
const timeout=90000;
const queueTimeout=30000;
const retryQueue=message=>Object.assign(new Error(message),{queueRetry:true});
const idOf = url => [...new URL(url).searchParams].find(([key])=>/^publicorderid$/i.test(key))?.[1];
function trusted(url) {
  const target = new URL(url);
  if (target.origin!==origin || target.username || target.password) throw Error('Unexpected TitleVision page.');
  return target;
}
async function navigate(page,url) {
  trusted(url);
  await page.goto(url,{waitUntil:'domcontentloaded', timeout});
  if (page.url()!==url) throw pause('TitleVision redirected the order. Check the session and resume.');
}

async function openQueuePage(page,url) {
  const response=await page.goto(url,{waitUntil:'domcontentloaded',timeout:queueTimeout});
  if(response && !response.ok()) {
    const status=response.status();
    if(status===401 || status===403) throw pause('Queue access denied ('+status+'). Check your TitleVision login.');
    throw Object.assign(new Error('TitleVision could not open the task queue.'),{status});
  }
}

async function authenticate(page, settings, progress) {
  const queue = trusted(settings.queueUrl);
  if (!/^\/Queues\.aspx$/i.test(queue.pathname) || queue.searchParams.get('qid')!=='23656')
    throw pause('Select the All Active and Available Tasks queue (qid 23656) in Connections & settings.');
  progress('Signing in to TitleVision');
  await openQueuePage(page,queue.href);
  await page.waitForFunction(selector=>document.querySelector(selector+', #signInName, #txtUserName, [name*="UserName"], [id$="currentlyLoggedinn0"]'),{timeout,polling:300},grid);
  const login = await page.evaluate(({username,password})=>{
    const user=document.querySelector('#signInName,#txtUserName,[name*="UserName"]');
    if (!user) return false;
    // Check the login document and form destination in the same context as the fill.
    const allowed = url => url.protocol==='https:' && !url.username && !url.password &&
      (url.hostname==='tv.datatracetitle.com' || url.hostname.endsWith('.datatracetitle.com') ||
       /^datatrace[a-z0-9-]*\.b2clogin\.com$/.test(url.hostname));
    const pass=document.querySelector('#password,#txtPassword,[name*="Password"]');
    const submit=document.querySelector('#next,#btnSignIn,[name*="SignIn"],[name*="Login"],button[type="submit"]');
    if (!allowed(location) || !pass || !submit ||
        !allowed(new URL(submit.getAttribute('formaction') || pass.form?.action || location.href,location.href))) return 'interactive';
    for(const [field,value] of [[user,username],[pass,password]]) {
      field.value=value;
      for (const name of ['input','change']) field.dispatchEvent(new Event(name,{bubbles:true}));
    }
    submit.click();
    return true;
  }, {username:settings.username,password:settings.password});
  if (login) {
    progress('Waiting for TitleVision sign-in. If prompted, open the SearchFix Chrome window from the taskbar.');
    await page.waitForFunction(host => location.origin===host && !document.querySelector('#signInName,#txtUserName,[name*="UserName"]'),
      {timeout:180000,polling:500},origin).catch(()=>{
        throw pause('TitleVision sign-in was not confirmed. Check Chrome.');
      });
  }
  if (login || page.url()!==queue.href) await openQueuePage(page,queue.href);
  return queue.href;
}

async function openQueue(page,url,refreshQueue,progress,direct=false) {
  progress(direct?'Checking the TitleVision account':'Opening All Active and Available Tasks');
  trusted(page.url());
  await openQueueFromRvsi(page,url,queueTimeout,grid,direct);
  if(direct) return;
  await page.waitForFunction(sel=>document.querySelector(sel)?.getClientRects().length,{timeout:queueTimeout,polling:300},grid);
  progress('Refreshing the TitleVision task queue');
  await refreshQueue(page,grid,queueTimeout,{polling:300});
}

export async function signIn(page,settings,refreshQueue,progress,{direct=false}={}) {
  const url=await authenticate(page,settings,progress);
  await openQueue(page,url,refreshQueue,progress,direct);
}

export async function readQueue(page,settings,refreshQueue,progress,check,{wait=sleep}={}) {
  const url=await authenticate(page,settings,progress);
  const attempts=3;
  for(let attempt=1;attempt<=attempts;attempt++) {
    check();
    try {
      if(attempt>1) await openQueuePage(page,url);
      await openQueue(page,url,refreshQueue,progress);
      return await scan(page,progress,check);
    } catch(error) {
      check();
      if(page.isClosed()) throw pause('SearchFix Chrome was closed. Resume to reopen TitleVision.');
      if(error.status===401 || error.status===403)
        throw pause('Queue access denied ('+error.status+'). Check your TitleVision login.');
      const transient=error.queueRetry || error.name==='TimeoutError' ||
        [408,500,502,503,504].includes(error.status) ||
        /Execution context was destroyed|Refresh View was not found|Queue refresh failed|net::ERR_(?:TIMED_OUT|CONNECTION_RESET|NETWORK_CHANGED)/.test(error.message);
      if(error.pause || !transient) throw error;
      if(attempt===attempts)
        throw pause('Queue incomplete. Showing the last check. Resume to retry.');
      progress('Retrying the TitleVision queue · attempt '+(attempt+1)+' of '+attempts);
      await wait(attempt*1500);
    }
  }
}

export async function scan(page, progress, check) {
  const found=new Map(), seen=new Set();
  let total, expected, rows=0;
  for (let i=1;i<=1000;i++) {
    check();
    trusted(page.url());
    const info=await page.$eval(grid, panel=>{
      const match=panel.innerText.match(/([\d,]+)\s+items?\s+in\s+([\d,]+)\s+pages?/i);
      const next=panel.querySelector('.rgPageNext,[title="Next Page"]');
      return {text:panel.innerText, pages:match && Number(match[2].replaceAll(',','')),
        rows:match && Number(match[1].replaceAll(',','')),
        next:!!next && !next.disabled && next.getAttribute('aria-disabled')!=='true' && !/Disabled/.test(next.className),
        current:Number(panel.querySelector('.rgCurrentPage')?.textContent?.trim())};
    });
    const data=await page.evaluate(readOrderPage,DEFAULT_SETTINGS);
    if (!data.scanDiagnostics.queueTables) throw retryQueue('Could not identify the task and order columns.');
    if (i===1) {
      total=info.pages ?? (data.pager?.totalPages>1 ? data.pager.totalPages : null);
      expected=info.rows;
    }
    if (seen.has(info.text) || (info.current && i!==info.current) ||
        (info.pages!=null && (total!==info.pages || expected!==info.rows)))
      throw retryQueue('The queue changed during scanning.');
    seen.add(info.text);
    rows+=data.scanDiagnostics.renderedRows;
    for (const task of data.tasks) {
      const id=task.url ? idOf(task.url).toLowerCase() : 'missing-'+i+'-'+found.size;
      if (!found.has(id)) found.set(id,{...task,id,pageNumber:i,firstSeen:Date.now()});
    }
    progress('Scanned page '+i+(total?' of '+total:'')+' · '+found.size+' SearchFix orders');
    if (total!==null ? i>=total : !info.next) {
      if (expected!==null && rows!==expected) throw retryQueue('The queue row count changed.');
      return [...found.values()];
    }
    if (!info.next) throw retryQueue('The queue did not expose the next page.');
    await page.$eval(grid,panel=>{
      const next=panel.querySelector('.rgPageNext,[title="Next Page"]');
      if (next.type==='submit' && next.form && next.name) {
        const form=next.form;
        const field=document.createElement('input');
        field.type='hidden'; field.name=next.name; field.value=next.value;
        form.appendChild(field);
        for(const name of ['__EVENTTARGET','__EVENTARGUMENT']) {
          const input=form.elements.namedItem(name);
          if(input) input.value='';
        }
        HTMLFormElement.prototype.submit.call(form);
      } else next.click();
    });
    await page.waitForFunction((selector,before)=>{
      const panel=document.querySelector(selector);
      return panel && panel.innerText!==before && /Task\s*Name/i.test(panel.innerText);
    },{timeout:queueTimeout,polling:300},grid,info.text);
    await page.waitForNetworkIdle({idleTime:600,timeout:6000}).catch(()=>{});
  }
  throw pause('Queue pagination did not end. Check the queue view.');
}

// Create supporting tabs in the background without activating a minimized window.
async function backgroundTab(browser) {
  const session=await browser.target().createCDPSession();
  const url='about:blank#'+randomUUID();
  try {
    await session.send('Target.createTarget',{url,background:true});
    const target=await browser.waitForTarget(t=>t.url()===url,{timeout:15000});
    return await target.page();
  } finally {await session.detach();}
}

// Opening the TA tab with window.open can restore Chrome and take focus.
// In an inactive tab, close our own tab only after the verified site's
// Save and Close POST succeeds and the portal requests window.close.
async function saveAndConfirmAssistant(tab,view) {
  const expected=trusted(view.pageUrl);
  const closeBinding='searchFixClose'+randomUUID().replaceAll('-','');
  const closedByPortal=Promise.withResolvers();
  const watchClose=(name,site)=>{
    if(window===window.top && location.origin===site) {
      const original=window.close;
      window.close=()=>globalThis[name](location.href);
      globalThis[name+'Restore']=()=>{
        window.close=original;
        delete globalThis[name+'Restore'];
      };
    }
  };
  let subscription, bridge;
  const abort=new AbortController();
  try {
    await tab.exposeFunction(closeBinding,url=>{
      try {if(trusted(url).origin===expected.origin) closedByPortal.resolve();} catch { /* Ignore unrelated documents. */ }
    });
    subscription=await tab.evaluateOnNewDocument(watchClose,closeBinding,expected.origin);
    await tab.evaluate(watchClose,closeBinding,expected.origin);
    bridge=tab.waitForResponse(async response=>{
      const request=response.request();
      if(!response.ok() || request.frame()!==tab.mainFrame()) return false;
      try {
        const destination=trusted(response.url());
        if(/login|signin/i.test(destination.pathname)) return false;
        const post=[...request.redirectChain(),request].find(entry=>entry.method()==='POST');
        if(!post) return false;
        const source=trusted(post.url());
        if(source.pathname.toLowerCase()!==expected.pathname.toLowerCase() ||
          (idOf(source) && idOf(source).toLowerCase()!==idOf(expected)?.toLowerCase())) return false;
        const controls=new URLSearchParams(await post.fetchPostData());
        return controls.getAll('btnSaveAndClose').length===1 && controls.get('btnSaveAndClose')==='Save and Close';
      } catch { return false; }
    },{timeout:12000,signal:abort.signal});
    const verified=Promise.all([bridge,closedByPortal.promise]);
    // The POST may destroy the old script context even when the save succeeds.
    verified.catch(()=>{});
    await tab.evaluate(saveAndCloseTypingAssistant,view.pageUrl,view.formState).catch(error=>{
      if(!/context was destroyed/i.test(error.message)) throw error;
    });
    const acknowledged=await Promise.race([verified.then(()=>true),sleep(12000,false,{ref:false})]);
    if(!acknowledged || tab.isClosed()) return false;
    await tab.close();
    return true;
  } finally {
    abort.abort();
    if(!tab.isClosed()) {
      if(subscription) await tab.removeScriptToEvaluateOnNewDocument(subscription.identifier).catch(()=>{});
      // Manual Save and Close remains available if automatic confirmation failed.
      await tab.evaluate(name=>globalThis[name+'Restore']?.(),closeBinding).catch(()=>{});
      await tab.removeExposedFunction(closeBinding).catch(()=>{});
    }
  }
}

function reportAccessError(kind,status) {
  const source = kind === 'tasks' ? 'Tasks' : 'Typing Module';
  const details = status ? ` (HTTP ${status})` : '';
  const action = status===401 ? 'Check your TitleVision login.' : 'Try a local report.';
  return Object.assign(Error(`Typed Report · ${source} access denied${details}. ${action}`), {code:'REPORT_ACCESS_DENIED'});
}

// A redirect to an unavailable report is a problem with this order only.
// Keep session redirects distinct and verify the workflow after navigation.
async function reportPage(tab,target,kind) {
  const response=await tab.goto(target.href,{waitUntil:'domcontentloaded',timeout:30000});
  const actual=trusted(tab.url());
  if(/login|signin/i.test(actual.pathname)) throw pause('TitleVision sign-in expired. Resume to sign in again.');
  const status = response?.status();
  if ([401,403].includes(status)) throw reportAccessError(kind,status);
  if(response?.status()>=400) throw Error('Typed Report unavailable.');
  if(actual.href===target.href) return;
  const value=(url,name)=>[...url.searchParams].find(([k])=>k.toLowerCase()===name)?.[1]?.toLowerCase();
  const params=kind==='tasks'?['publicorderid','wfiid']:['id','wfttid'];
  if(!value(target,params[0]) || params.some(name=>value(target,name)!==value(actual,name)) ||
    actual.pathname.replace(/\/$/,'').toLowerCase()!==target.pathname.replace(/\/$/,'').toLowerCase())
    throw Error('Could not match the Typing Module to this workflow.');
}

function reportText(view) {
  return view.text?.trim().length>=50 && !/\bloading\b|\bplease\s+wait\b/i.test(view.text);
}

async function download(page,file) {
  const url=page.url();
  trusted(url);
  const parts=[];
  let offset=0;
  let chunk=await page.evaluate(readAttachment,file.url,url,{start:true,fileName:file.name,timeout:file.timeout});
  while (true) {
    const bytes=Buffer.from(chunk.base64,'base64');
    offset+=bytes.length;
    if (offset!==chunk.nextOffset || !bytes.length || offset>100*1024*1024) throw Error('Incomplete or oversized attachment.');
    parts.push(bytes);
    if (chunk.done) break;
    chunk=await page.evaluate(readAttachment,file.url,url,{id:chunk.transferId,offset});
  }
  if (offset!==chunk.size) throw Error('Incomplete attachment.');
  return Buffer.concat(parts);
}

export async function localTypedReport(file) {
  const suffix=path.extname(file).toLowerCase();
  if(!['.pdf','.docx','.doc'].includes(suffix)) throw Error('Choose a Word or PDF Typed Report.');
  const handle=await openFile(file,'r');
  try {
    const stat=await handle.stat();
    if(!stat.isFile() || !stat.size || stat.size>100*1024*1024) throw Error('Unsupported report size.');
    const source={fileName:'Typed Report (local)'+suffix,fileType:'TYPED_REPORT',bytes:await handle.readFile()};
    source.format=attachmentFormat(source);
    return source;
  } finally {await handle.close();}
}

export class Portal {
  constructor(page,progress,check,reportPath) {
    this.reportPath=reportPath;
    this.page=page;
    this.progress=progress;
    this.check=check;
  }
  async readOverview(task) {
    const url=trusted(task.url);
    const ids=[...url.searchParams].filter(([name])=>/^publicorderid$/i.test(name));
    if (!/^\/OrderOverview\.aspx$/i.test(url.pathname) || ids.length!==1 || ids[0][1].toLowerCase()!==storage.identity(task))
      throw Error('No safe Order Overview link.');
    await navigate(this.page,task.url);
    let snapshot;
    for(let n=0;n<12;n++) {
      this.check();
      snapshot=await this.page.evaluate(readOrderPage,DEFAULT_SETTINGS);
      if (snapshot.orderNumber && (snapshot.archivedComments.length || snapshot.commentTotal===0)) {
        if(snapshot.commentTotal==null || snapshot.archivedComments.length>=snapshot.commentTotal ||
           snapshot.commentPages.length) break;
      }
      await sleep(500);
    }
    if (snapshot.orderNumber!==task.orderNumber || snapshot.pageUrl!==task.url) throw Error('The order does not match the queue.');
    return snapshot;
  }
  async readCommentHistory(task) {
    const first=await this.readOverview(task);
    const archive=[...first.archivedComments];
    const seen=new Set([JSON.stringify(archive)]);
    let page=first;
    let incomplete=false;
    // Only the order comment grid's own ASP.NET read-only paging commands
    // are eligible. Never follow order, flag, edit or Add controls.
    for(let number=2;page.commentPages.length;number++) {
      if(first.commentTotal!=null && archive.length>=first.commentTotal) break;
      const next=page.commentPages.find(link=>link.argument===String(number)) ||
        page.commentPages.find(link=>link.argument.toLowerCase()==='next');
      if(!next) {
        incomplete=page.commentPages.some(link=>Number(link.argument)>number);
        break;
      }
      this.check();
      try {
        const advanced=await this.page.evaluate((url,{control,argument})=>{
          const grid=document.querySelector('[id$="_OrderCommentControl1_dgComments"]');
          const form=grid?.closest('form');
          if(location.href!==url || !form || new URL(form.action).href!==url) return false;
          if(control.replaceAll('$','_')!==grid.id || !/^(\d+|Next)$/i.test(argument)) return false;
          window.__doPostBack(control,'Page$'+argument);
          return true;
        },task.url,next);
        if(!advanced) throw Error('Comment pagination unavailable.');
        for(let attempt=0;attempt<24;attempt++) {
          this.check();
          await sleep(300);
          page=await this.page.evaluate(readOrderPage,DEFAULT_SETTINGS).catch(()=>null);
          if(page?.pageUrl===task.url && page.orderNumber===task.orderNumber && page.archivedComments.length &&
             !seen.has(JSON.stringify(page.archivedComments))) break;
          page=null;
        }
        if(!page) throw Error('Comment page could not be verified.');
        seen.add(JSON.stringify(page.archivedComments));
        archive.push(...page.archivedComments);
      } catch(error) {
        if(error.pause || this.page.isClosed()) throw error;
        incomplete=true;
        break;
      }
    }
    return {...first,archivedComments:archive,
      commentsIncomplete:incomplete || !first.commentsVisible || (first.commentTotal!=null && archive.length<first.commentTotal)};
  }
  async open(task) {
    this.task=task;
    this.snapshot=await this.readOverview(task);
    this.onComments?.(task,this.snapshot);
    const order=validateOrder(this.snapshot);
    this.files=[];
    this.otherNames=[];
    this.attachmentProblem='';
    this.manifestVerified=false;
    try {
      this.progress('Reading the attachment list');
      const view=await this.support('attachments');
      this.files=view.attachments;
      this.otherNames=view.otherNames||[];
      this.manifestVerified=view.complete;
    } catch(error) {
      if(error.pause) throw error;
      this.attachmentProblem='The Attachment Manager could not be verified for this order.';
    }
    return {...order,history:[...this.snapshot.archivedComments,...(this.savedComments?.(task)||[])]};
  }
  async unchanged() {
    const current=await this.page.evaluate(readOrderPage,DEFAULT_SETTINGS);
    if (current.pageUrl!==this.task.url || current.orderNumber!==this.task.orderNumber ||
        JSON.stringify(current.comments)!==JSON.stringify(this.snapshot.comments))
      throw Error('Order or comments changed during analysis. Check this order again.');
  }
  async support(kind,link) {
    this.check();
    const url=link || (await this.page.evaluate(openSupportingLink,kind,this.task.url)).url;
    const target=trusted(url);
    if (!({attachments:/attachment/i,tasks:/\/Tasks\.aspx$/i,exam:/\/Exam(?:\/|$|\.aspx)/i}[kind]).test(target.pathname))
      throw Error('Unexpected supporting page.');
    const tab=await backgroundTab(this.page.browser());
    try {
      if(kind==='attachments') {
        await navigate(tab,url);
        await tab.waitForNetworkIdle({idleTime:500,timeout:3500}).catch(()=>{});
      }
      else await reportPage(tab,target,kind);
      const attempts=kind==='exam'?40:20;
      const read=()=>tab.evaluate(readSupportingView,this.task.orderNumber,idOf(this.task.url),kind);
      for (let i=0;i<attempts;i++) {
        this.check();
        try {
          let view=await read();
          if (kind==='attachments') {
            if ((!view.attachments.length || !view.complete) && i<10) {await sleep(500); continue;}
            this.manager=tab;
            return view;
          }
          if (kind==='tasks') {
            if(view.typingModuleUrl && (!view.inferred || i>=4)) return view;
            if(i===attempts-1) throw Error('No Typing Module task.');
            await sleep(500);
            continue;
          }
          if (view.previewUrl) {
            // Match the extension's second source check immediately before download.
            view=await read();
            if(view.previewUrl) {
              const preview=trusted(view.previewUrl);
              if(idOf(preview) && idOf(preview).toLowerCase()!==idOf(this.task.url).toLowerCase())
                throw Error('Wrong Typed Report order.');
              this.progress('Downloading the Typed Report preview');
              const file={fileName:view.docxName,fileType:'TYPED_REPORT'};
              try {
                file.bytes=await download(tab,{name:file.fileName,url:preview.href,timeout:45000});
                return await verifyReport(file);
              } catch {
                this.check();
                view=await read();
                if (!reportText(view)) throw Error('Typed Report preview unavailable.');
              }
            }
          }
          if(!reportText(view)) throw Error('Typing Module is loading or empty.');
          return {fileName:'Typed Report (Typing Module)',fileType:'TYPED_REPORT',inlineText:view.text};
        } catch(error) {
          if (kind==='exam' && error.message==='Typing Module access blocked.') throw reportAccessError(kind);
          if (error.pause || i===attempts-1 || !/loading|empty|cannot confirm|not an identifiable/i.test(error.message)) throw error;
          if(kind==='exam' && i%10===0) this.progress('Waiting for the Typing Module report · '+(20-i/2)+'s left');
          await sleep(500);
        }
      }
    } finally {if (this.manager!==tab) await tab.close().catch(()=>{});}
  }
  async attachment(file) {
    const fresh=await this.manager.evaluate(readSupportingView,this.task.orderNumber,idOf(this.task.url),'attachments');
    if(!fresh.attachments.some(a=>a.url===file.url && a.name===file.name)) throw Error('Attachment listing changed.');
    return download(this.manager,file);
  }
  async typingAssistant(attachedOnly=false) {
    const named=file=>/\b(?:typing ?assistant|ta)\b/i.test(file.name.replace(/[_-]/g,' '));
    const notes=this.files.filter(f=>f.isTxt).sort((a,b)=>Number(named(b))-Number(named(a)) || parseRecencyScore(b)-parseRecencyScore(a));
    for (const attached of notes) {
      this.check();
      try {
        const text=new TextDecoder('utf-8',{fatal:true}).decode(await this.attachment(attached)).trim();
        const recognized=named(attached) || /--\s*(?:names? searched|internal comments|property info|deeds|mortgages)|\bvesting\s*:/i.test(text);
        if (recognized && text && text.length<=120000 && !/<html|<!doctype/i.test(text)) return text;
      } catch(error) {if(error.pause) throw error;}
    }
    if(attachedOnly) return '';
    this.check();
    await this.unchanged();
    const {url}=await this.page.evaluate(openSupportingLink,'ta',this.task.url);
    if(!/^\/TypingAssistant\.aspx$/i.test(trusted(url).pathname) ||
       idOf(url)?.toLowerCase()!==idOf(this.task.url).toLowerCase()) throw Error('Unverified Typing Assistant link.');
    const tab=await backgroundTab(this.page.browser());
    this.ta=tab;
    let view;
    // No cancellation checks or model calls while a TA lock may be held.
    try {
      // Load failures are recoverable if the portal has already rendered
      // the verified form. A timeout must not skip the release attempt.
      await navigate(tab,url).catch(()=>{});
      if (tab.url()!==url) throw Error('Typing Assistant was redirected.');
      await tab.waitForFunction(()=>document.querySelector('#btnSaveAndClose')?.getClientRects().length,
        {timeout:20000,polling:300}).catch(()=>{});
      await tab.waitForNetworkIdle({idleTime:600,timeout:4000}).catch(()=>{});
      for(let i=0;i<10;i++) {
        const next=await tab.evaluate(readSupportingView,this.task.orderNumber,idOf(this.task.url),'ta');
        if (view && next.formState!==view.formState) throw Error('Typing Assistant changed while reading.');
        view=next;
        if(view.text) break;
        await sleep(400);
      }
      return view.text;
    } finally {
      this.taView=view;
      await this.releaseAssistant();
      if (this.ta) throw pause('Save and Close was not confirmed for '+this.task.orderNumber+'. Check Typing Assistant in the browser and use Save and Close before resuming.');
    }
  }
  async releaseAssistant() {
    const tab=this.ta, view=this.taView;
    if(!tab) return;
    if (view?.formState && !tab.isClosed()) {
      try {
        if (await saveAndConfirmAssistant(tab,view)) {this.ta=null;this.taView=null;}
      } catch { /* Never force-close an unconfirmed TA form. */ }
    }
  }
  async documents(issues) {
    const required=[...new Set(issues.flatMap(issue=>[...issue.requiredDocuments,...(issue.supportingDocuments||[])]))];
    const mandatoryTA=issues.some(issue=>issue.requiredDocuments.includes('TA'));
    const files=selectEvidenceAttachments(this.files,required,issues.map(issue=>({...issue,
      requiredFiles:issue.requiredDocuments.map(fileType=>({fileType}))})));
    const uploaded=[], failed=[],failures=[];
    const readFile=async (file,alternateCopy=false)=>{
      this.check();
      this.progress('Reading '+file.name);
      let retrieved=false;
      try {
        let bytes;
        try {bytes=await this.attachment(file);}
        catch(error) {
          // Repeat only a transient read, through the same listing checks.
          // Never repeat a blocked request, redirect or form action.
          if(error.pause || !/download timed out|incomplete attachment\.|download failed \((?:408|500|502|503|504)\)/i.test(error.message)) throw error;
          this.progress('Retrying '+file.name);
          await sleep(750);
          this.check();
          bytes=await this.attachment(file);
        }
        const source={fileName:file.name,fileType:file.type,bytes,
          location:file.location,timestamp:file.timestamp};
        retrieved=true;
        if(source.fileType==='TYPED_REPORT') await verifyReport(source);
        else source.format=attachmentFormat(source);
        uploaded.push(source);
        return true;
      } catch(error) {
        if(error.pause) throw error;
        for(const alternate of file.alternates||[]) {
          if(await readFile(alternate,true)) return true;
        }
        if(!alternateCopy) failures.push({name:file.name,type:file.type,timestamp:file.timestamp,
          failureKind:retrieved?'unreadable':'unavailable'});
        return false;
      }
    };
    if(this.attachmentProblem) failed.push(this.attachmentProblem);
    if(required.includes('TYPED_REPORT')) {
      const attached=files.filter(file=>file.type==='TYPED_REPORT');
      if(this.reportPath) {
        this.progress('Reading the selected local Typed Report');
        try {uploaded.push(await localTypedReport(this.reportPath));}
        catch {throw pause('Could not read the selected Typed Report. Resume and select a valid Word or PDF file.');}
      } else {
        for(const file of attached) await readFile(file);
      }
      if(!uploaded.length) {
        this.progress('Looking for the Typed Report in Tasks');
        try {
          const tasks=await this.support('tasks');
          if(!tasks.typingModuleUrl) throw Error('Missing Typing Module link.');
          this.progress('Reading the Typed Report in the Typing Module');
          uploaded.push(await this.support('exam',tasks.typingModuleUrl));
        } catch(error) {
          if(error.pause) throw error;
          failed.push(error.code==='REPORT_ACCESS_DENIED' ?
            error.message
            : 'Typed Report unavailable in attachments and the Typing Module');
        }
      }
    }
    for(const file of files) {
      if(file.type!=='TYPED_REPORT') await readFile(file);
    }
    if(mandatoryTA || (required.includes('TA') && this.files.some(file=>file.isTxt))) {
      this.progress('Reading Typing Assistant');
      try {
        const text=await this.typingAssistant(!mandatoryTA);
        if (text) uploaded.push({fileName:'Typing Assistant text',fileType:'TA',inlineText:text});
        else if(mandatoryTA) failed.push('Empty or ambiguous Typing Assistant');
      } catch(error) {
        if (error.pause) throw error;
        if(mandatoryTA) failed.push('Typing Assistant');
      }
    }
    return {uploaded,failed,failures};
  }
  async cleanup() {
    if (this.manager) await this.manager.close().catch(()=>{});
    this.manager=null;
  }
}
