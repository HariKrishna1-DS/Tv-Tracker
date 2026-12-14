import path from 'node:path';
import puppeteer from 'puppeteer-core';
import {createRequire} from 'node:module';
import {setTimeout as sleep} from 'node:timers/promises';
import {Portal, signIn, scan} from './portal.js';
import {analyze} from './analysis.js';
import {configureGemini,pause} from './services/gemini.service.js';
import storage from './storage.cjs';

const require=createRequire(import.meta.url);
let stopping=false, provideKey, releaseAction;
function requestAnalysisKey() {
  check();
  return new Promise(resolve=>{
    provideKey=resolve;
    process.send({type:'analysis-key'});
  });
}

// This runs only after a full, validated scan. Nothing in discovery needs Gemini.
export function planCheck(tasks,known,canAnalyze=true,now=Date.now(),restart=false) {
  const history=new Map(known);
  const current=new Map();
  let added=0, skipped=0;
  for(const task of tasks) {
    const id=storage.identity(task);
    if(current.has(id)) continue;
    const previous=history.get(id);
    if(!previous) added++;
    if(previous?.ready && !restart) skipped++;
    current.set(id,{...task,firstSeen:previous?.firstSeen || task.firstSeen || now,status:'QUEUED'});
  }
  const orders=[...current].filter(([id])=>restart || (!history.get(id)?.ready && (canAnalyze || !history.has(id))))
    .map(([,task])=>task);
  return {orders,commentOrders:[...current.values()].filter(task=>task.url),scan:{at:now,total:current.size,added,skipped}};
}

// Keep the rendered thread encrypted per order and expose only its summary
// in the table. Routine auto-suspend messages stay in the thread.
export function saveOrderComments(db,index,task,snapshot) {
  if(!snapshot.commentsVisible) return false;
  const key=storage.commentKey(task);
  const comments=snapshot.comments;
  const revision=storage.digest(JSON.stringify(comments));
  if(index.get(key)?.revision===revision) return false;
  const latest=comments.find(comment=>!/TV Auto[ -]?Suspend|Auto-Suspended task/i.test(comment.text)) || comments[0];
  db.write(key,{comments,captured:Date.now()});
  index.set(key,{revision,count:comments.length,preview:latest?.text.slice(0,240)||''});
  db.write('comment-index',[...index]);
  return true;
}

const notify=(event)=>{if (process.connected) process.send(event);};
function check() {
  if (stopping || !process.connected) throw pause('Paused. Resume to continue unfinished orders.');
}

export async function processQueue({run,portal,config,db,check,progress,save,analyzeOrder=analyze}) {
  for (const [index,task] of run.orders.entries()) {
    if (task.status!=='QUEUED') continue;
    check();
    run.current=index;
    config.order=task.id;
    progress('Opening order '+(index+1)+' of '+run.orders.length);
    let result;
    try {
      result = task.url ? await analyzeOrder(portal,task,progress,check) :
        {status:'REVIEW_REQUIRED',reason:'The queue row has no safe Order Overview link.'};
    } catch(error) {
      if (error.pause) throw error;
      check();
      if (portal.page.isClosed()) throw pause('The browser was closed. Resume to reopen TitleVision.');
      result={status:'REVIEW_REQUIRED',reason:/^(The order|Order |Comment |No comments|Every comment|Gemini did not|No safe)/.test(error.message)
        ? error.message.slice(0,280) : 'Could not verify this order. Check its comments and attachments in TitleVision.'};
    } finally {
      await portal.cleanup();
    }
    const record='result-'+run.id+'-'+index;
    db.write(record,result);
    Object.assign(task,{record,status:result.status,reason:result.reason,
      categories:[...new Set((result.issues||[]).map(issue=>issue.issueType))],finished:Date.now()});
    run.current=null;
    save();
    await sleep(500);
  }
}

async function start({folder,secret,config,settings,refreshPath,id,known,canAnalyze,holdMessage,reportPath}) {
  const db=storage.store(folder,secret);
  const run=db.read('run-'+id);
  let browser,portal;
  const commentIndex=new Map(db.read('comment-index',[]));
  function captureComments(task,snapshot) {
    if(saveOrderComments(db,commentIndex,task,snapshot)) notify('comments');
  }
  function save(event='orders') {
    db.write('run-'+id,run);
    notify(event);
  }
  function progress(message,until=null) {
    if(run.message===message && run.until===until) return;
    Object.assign(run,{message,until});
    save('updated');
  }
  try {
    browser=await puppeteer.launch({headless:settings.headless,defaultViewport:settings.headless?{width:1440,height:960}:null,executablePath:settings.browser,
      args:['--disable-background-timer-throttling','--disable-renderer-backgrounding','--disable-backgrounding-occluded-windows'],
      timeout:60000});
    const page=(await browser.pages())[0] || await browser.newPage();
    page.setDefaultTimeout(30000);
    const direct=run.restart==='saved' || !!run.recheck;
    await signIn(page,settings,require(refreshPath).refreshQueue,progress,{direct});
    check();
    if (!run.scanned) {
      const tasks=await scan(page,progress,check);
      const plan=planCheck(tasks,known,canAnalyze,Date.now(),run.restart==='active');
      run.orders=plan.orders;
      run.commentsPending=plan.commentOrders.map(({id,orderNumber,url})=>({id,orderNumber,url})).reverse();
      run.scanned=true;
      run.scan=plan.scan;
      run.day=storage.day(plan.scan.at);
      save();
      if(process.connected) process.send({type:'scan',scan:run.scan});
    }
    if(reportPath && (!run.recheck || run.orders.length!==1)) throw pause('Choose one order for the local Typed Report.');
    portal=new Portal(page,progress,check,reportPath);
    portal.onComments=captureComments;
    // Capture the queue's comments before asking for a Gemini key, including
    // active orders whose existing assessment will be skipped.
    while(run.commentsPending?.length) {
      check();
      const task=run.commentsPending.at(-1);
      progress('Reading TitleVision comments for '+task.orderNumber);
      let snapshot;
      try {snapshot=await portal.readOverview(task);}
      catch {
        check();
        if(page.isClosed()) throw pause('The browser was closed. Resume to read the remaining order comments.');
      }
      if(snapshot) captureComments(task,snapshot);
      run.commentsPending.pop();
      save('updated');
    }
    delete run.commentsPending;
    // A manual restart owns its queue. Resume only unfinished rows in that run.
    const prior=new Map(run.restart ? [] : known);
    for (const task of run.orders) {
      if(task.status==='QUEUED' && prior.get(storage.identity(task))?.ready) {
        task.status='SKIPPED';
        task.reason='Already analyzed. See All orders for the saved result.';
      }
    }
    if (run.orders.some(task=>task.status==='QUEUED' && task.url)) {
      if (!canAnalyze) throw pause(holdMessage || 'Orders saved. Add or replace your key in Gemini settings to analyze them.');
      config.key=await requestAnalysisKey();
      check();
      if(!config.key) throw pause('Add a Gemini key and resume.');
      if(run.restart) config.restartId=run.id;
      configureGemini({db,budget:storage.store(path.dirname(folder),secret),config,progress,check});
    }
    await processQueue({run,portal,config,db,check,progress,save});
    run.state='complete';
    run.finished=Date.now();
    run.message=run.orders.length?'Analysis complete':run.restart?'No active SearchFix orders found.':'No new SearchFix orders.';
    save();
  } catch(error) {
    run.state='paused';
    run.current=null;
    run.until=null;
    run.message=error.pause ? error.message : 'Could not finish '+run.message.toLowerCase()+'. Check the browser, credentials and connection, then resume.';
    if (error.keyRejected) run.keyRejected=true;
    if (/sign-in was not confirmed|TitleVision needs your attention/.test(run.message)) run.loginIssue=true;
    if(portal?.ta) {
      // A hidden tab cannot be operated by hand. Allow only a user-requested
      // retry of the verified unchanged form, or confirmation of external release.
      run.releasePending=true;
      if(settings.headless) run.message='Typing Assistant release is unconfirmed for '+portal.task.orderNumber+'. Retry Save and Close or confirm release in TitleVision with your team.';
      save();
      notify({type:'release-pending',message:run.message});
      while(browser.connected && !portal.ta.isClosed() && process.connected) {
        if(releaseAction==='confirmed') break;
        if(releaseAction==='retry') {
          releaseAction=null;
          await portal.releaseAssistant();
          if(!portal.ta) break;
          run.message='Unable to confirm Save and Close for '+portal.task.orderNumber+'. Verify the lock with your team before continuing.';
          save();
        }
        await sleep(500);
      }
      run.releasePending=!!portal.ta && !portal.ta.isClosed() && releaseAction!=='confirmed';
      run.releaseRecovered=!run.releasePending;
      run.message=run.releasePending?'Verify the Typing Assistant lock in TitleVision before continuing.':'Typing Assistant closed. Resume to continue.';
    }
    save();
  } finally {
    await browser?.close().catch(()=>{});
  }
}

if (process.send && process.env.TV_SEARCHFIX_WORKER==='1') {
  process.on('disconnect',()=>{stopping=true;provideKey?.(null);});
  process.on('message',payload=>{
    if(payload?.type==='analysis-key') {provideKey?.(payload.key);provideKey=null;return;}
    if(payload?.type==='release') {releaseAction=payload.action;return;}
    if (payload==='pause') {stopping=true;return;}
    start(payload).then(()=>process.exit(0),()=>process.exit(1));
  });
}
