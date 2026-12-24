import path from 'node:path';
import {createRequire} from 'node:module';
import {setTimeout as sleep} from 'node:timers/promises';
import {Portal, signIn, readQueue} from './portal.js';
import {launchSearchFixBrowser} from './browser.js';
import {analyze} from './analysis.js';
import {configureGemini,pause} from './services/gemini.service.js';
import storage from './storage.cjs';
import {threadHead,nextClientRequest} from './services/commentSelection.service.js';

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
const canRetryReview=previous=>previous?.ready && previous.status==='REVIEW_REQUIRED' && !previous.reviewRetryUsed;

export function planCheck(tasks,known,canAnalyze=true,now=Date.now(),restart=false,checkId) {
  const history=new Map(known);
  const current=new Map();
  const orders=[];
  let added=0, skipped=0, pending=0;
  for(const task of tasks) {
    const id=storage.identity(task);
    if(current.has(id)) continue;
    const previous=history.get(id);
    if(!previous) added++;
    if(!previous?.ready && task.url) pending++;
    const row={...task,firstSeen:previous?.firstSeen || task.firstSeen || now,status:'QUEUED'};
    current.set(id,row);
    if(!restart && checkId && canAnalyze && task.url && canRetryReview(previous))
      orders.push({...row,reviewRetryId:previous.reviewRetryId || checkId});
    else if(restart || (!previous?.ready && (canAnalyze || !previous))) orders.push(row);
    else if(previous?.ready) skipped++;
  }
  // Analyze unfinished orders before optional retries of completed reviews.
  orders.sort((a,b)=>Number(!!a.reviewRetryId)-Number(!!b.reviewRetryId));
  return {orders,activeIds:[...current.keys()],commentOrders:[...current.values()].filter(task=>task.url),
    scan:{at:now,total:current.size,added,skipped,pending}};
}

// Keep the rendered thread encrypted per order and expose only its summary
// in the table. Routine auto-suspend messages stay in the thread.
export function saveOrderComments(db,index,task,snapshot) {
  if(!snapshot.commentsVisible && !snapshot.archivedComments?.length && !snapshot.commentsIncomplete) return false;
  const key=storage.commentKey(task);
  const incoming=snapshot.archivedComments || snapshot.comments || [];
  const incomplete=!!snapshot.commentsIncomplete;
  const revision=storage.digest(JSON.stringify([incoming,incomplete,snapshot.commentTotal]));
  if(index.get(key)?.revision===revision) return false;
  // Match occurrences, not just text. Different workflows can legitimately
  // have identical comments even down to the same author and timestamp.
  const signature=comment=>JSON.stringify([comment.date,comment.time,comment.author,comment.text]);
  const remaining=new Map();
  for(const comment of incoming) {
    const id=signature(comment);
    remaining.set(id,(remaining.get(id)||0)+1);
  }
  const comments=[...incoming];
  for(const comment of db.read(key)?.comments || []) {
    const id=signature(comment);
    if(remaining.get(id)) remaining.set(id,remaining.get(id)-1);
    else comments.push(comment);
  }
  const latest=comments.find(comment=>!/TV Auto[ -]?Suspend|Auto-Suspended task/i.test(comment.text)) || comments[0];
  db.write(key,{comments,captured:Date.now(),incomplete,expected:snapshot.commentTotal,received:incoming.length});
  index.set(key,{revision,count:comments.length,incomplete,preview:latest?.text.slice(0,240)||''});
  db.write('comment-index',[...index]);
  return true;
}

// Compare with the last *assessment*, not the last scan. A failed request,
// a quota hold or a restart must not consume the new comment.
export function queueChangedRequest(run,task,snapshot,previous,db,canAnalyze=true) {
  if(!previous?.ready || !previous.record || !task.url || run.restart || run.recheck ||
    !threadHead(snapshot?.comments)?.client || snapshot.commentsIncomplete) return false;
  const saved=db.read(previous.record);
  if(!saved) return false;
  const baseline=saved.threadHead || threadHead([saved.commentAnalysis?.selectedComment].filter(Boolean));
  if(!nextClientRequest(snapshot,baseline)) return false;
  if(!canAnalyze) {
    run.scan.pending++;
    return false;
  }
  const id=storage.identity(task);
  const existing=run.orders.find(row=>storage.identity(row)===id);
  if(existing && (!existing.reviewRetryId || existing.status!=='QUEUED')) return false;
  const row=existing || {...task,firstSeen:previous.firstSeen,status:'QUEUED'};
  delete row.reviewRetryId;
  row.newRequest=true;
  row.replaces=previous.record;
  if(!existing) {
    const retry=run.orders.findIndex(order=>order.reviewRetryId);
    run.orders.splice(retry<0?run.orders.length:retry,0,row);
    run.scan.skipped=Math.max(0,run.scan.skipped-1);
  }
  run.scan.updated=(run.scan.updated||0)+1;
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
    task.modelStages=[];
    config.restartId=task.reviewRetryId || (run.restart ? run.id : undefined);
    config.reviewRetry=!!task.reviewRetryId;
    progress((task.newRequest?'Checking new client request ':task.reviewRetryId?'Rechecking Needs review order ':'Opening order ')+(index+1)+' of '+run.orders.length);
    let result;
    try {
      result = task.url ? await analyzeOrder(portal,task,progress,check,db) :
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
    result={...result,modelStages:task.modelStages};
    db.write(record,result);
    Object.assign(task,{record,status:result.status,reason:result.reason,decisionBasis:result.decisionBasis,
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
    const opened=await launchSearchFixBrowser(settings.browser);
    browser=opened.browser;
    const page=opened.page;
    page.setDefaultTimeout(30000);
    const {refreshQueue}=require(refreshPath);
    if (run.scanned) {
      await signIn(page,settings,refreshQueue,progress,{direct:true});
      check();
    } else {
      const tasks=await readQueue(page,settings,refreshQueue,progress,check);
      // Start analysis and the timer share one retry allowance per order.
      const plan=planCheck(tasks,known,canAnalyze,Date.now(),run.restart==='active',run.id);
      run.orders=plan.orders;
      run.commentsPending=plan.commentOrders.reverse();
      run.scanned=true;
      run.scan=plan.scan;
      run.day=storage.day(plan.scan.at);
      save();
      notify({type:'scan',scan:run.scan,activeIds:plan.activeIds});
    }
    if(reportPath && (!run.recheck || run.orders.length!==1)) throw pause('Choose one order for the local Typed Report.');
    portal=new Portal(page,progress,check,reportPath);
    portal.savedComments=task=>db.read(storage.commentKey(task))?.comments || [];
    portal.onComments=(task,snapshot)=>{
      if(!snapshot.commentPages.length && (snapshot.commentTotal==null || snapshot.archivedComments.length>=snapshot.commentTotal))
        captureComments(task,snapshot);
    };
    if(!run.commentsPending && (run.recheck || run.restart==='saved'))
      run.commentsPending=run.orders.filter(task=>task.url && task.status==='QUEUED').reverse();
    // Capture the queue's comments before asking for a Gemini key, including
    // active orders whose existing assessment will be skipped.
    const prior=new Map(run.restart ? [] : known);
    while(run.commentsPending?.length) {
      check();
      const task=run.commentsPending.at(-1);
      progress('Reading TitleVision comments for '+task.orderNumber);
      let snapshot;
      try {snapshot=await portal.readCommentHistory(task);}
      catch {
        check();
        if(page.isClosed()) throw pause('The browser was closed. Resume to read the remaining order comments.');
      }
      captureComments(task,snapshot || {commentsIncomplete:true});
      const added=queueChangedRequest(run,task,snapshot,prior.get(storage.identity(task)),db,canAnalyze);
      run.commentsPending.pop();
      save(added?'orders':'updated');
      if(added) notify({type:'request',at:run.scan.at,updated:run.scan.updated});
    }
    delete run.commentsPending;
    // A manual restart owns its queue. Resume only unfinished rows in that run.
    for (const task of run.orders) {
      const previous=prior.get(storage.identity(task));
      const currentRequest=task.newRequest && task.replaces===previous?.record;
      if(task.status==='QUEUED' && previous?.ready && !currentRequest && !(task.reviewRetryId && canRetryReview(previous))) {
        task.status='SKIPPED';
        task.reason='Already analyzed. See All orders for the saved result.';
      }
    }
    if (run.orders.some(task=>task.status==='QUEUED' && task.url)) {
      if (!canAnalyze) throw pause(holdMessage || 'Orders saved. Add or replace your key in Gemini settings to analyze them.');
      config.key=await requestAnalysisKey();
      check();
      if(!config.key) throw pause('Add a Gemini key and resume.');
      const budget=storage.geminiBudget(path.dirname(folder),secret,config.key);
      configureGemini({db,budget,config,progress,check,
        onStage(entry) {
          run.orders[run.current].modelStages.push(entry);
          save();
        }});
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
    run.message=error.pause ? error.message : 'TitleVision check interrupted. Check Chrome and resume.';
    if (error.keyRejected) run.keyRejected=true;
    if (/sign-in was not confirmed|TitleVision needs your attention/.test(run.message)) run.loginIssue=true;
    if(portal?.ta) {
      // A hidden tab cannot be operated by hand. Allow only a user-requested
      // retry of the verified unchanged form, or confirmation of external release.
      run.releasePending=true;
      run.message='Typing Assistant release is unconfirmed for '+portal.task.orderNumber+'. Retry Save and Close or restore Chrome from the taskbar to verify the order.';
      save();
      notify({type:'release-pending',message:run.message});
      while(browser.connected && process.connected) {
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
      run.releasePending=!!portal.ta && releaseAction!=='confirmed';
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
