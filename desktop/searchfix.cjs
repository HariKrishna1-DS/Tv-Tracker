const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {fork} = require('node:child_process');
const {pathToFileURL} = require('node:url');

// Match the extension's header checks. Google verifies the key and model access.
function normalizeApiKey(value) {
  const key=typeof value==='string' ? value.trim() : '';
  if (/\s/.test(key)) throw Error('Remove spaces or line breaks from the key.');
  if (key.length<20 || key.length>4096 || /[^a-zA-Z0-9._-]/.test(key)) {
    throw Error('Paste the complete Gemini API key without quotes.');
  }
  return key;
}

function preferredBrowser(settings, fallback) {
  const chrome=[settings.browserPath,
    ...[process.env.ProgramFiles,process.env.LOCALAPPDATA,process.env['ProgramFiles(x86)']]
      .filter(Boolean).map(root=>path.join(root,'Google','Chrome','Application','chrome.exe'))
  ].find(file=>file && path.basename(file).toLowerCase()==='chrome.exe' && fs.existsSync(file));
  return chrome || settings.browserPath || fallback();
}

function createSearchFix({folder,workerRoot,refreshPath,safeStorage,settings,detectBrowser,launch=fork,
    notify=()=>{},canRun=()=>true,clock=Date.now,after=setTimeout,cancel=clearTimeout,sendGeminiCheck=fetch}) {
  const {atomic,store,geminiBudget,defaults,digest,day,limits,usage,identity,commentKey,geminiMessage}=require(path.join(workerRoot,'storage.cjs'));
  let child, active, stopping, key, account, db, lastError='', timer, nextCheck, monitor, config;
  let summaries, catalog, changed, commentIndex, reviews, version=0;
  function open() {
    if(!key) {
      if (!safeStorage.isEncryptionAvailable()) throw Error('Windows encryption is unavailable.');
      fs.mkdirSync(folder,{recursive:true});
      const file=path.join(folder,'searchfix.key');
      if (!fs.existsSync(file)) {
        if(fs.readdirSync(folder).some(name=>/^[a-f0-9]{64}$/.test(name))) throw Error('SearchFix encryption key is missing. Saved files have been preserved.');
        atomic(file,safeStorage.encryptString(crypto.randomBytes(32).toString('base64')));
      }
      try {key=safeStorage.decryptString(fs.readFileSync(file));}
      catch {throw Error('Windows could not unlock SearchFix. Saved files have been preserved.');}
    }
    const id=digest((settings().username||'').trim().toLowerCase());
    if(account!==id) {
      if(child) throw Error('Pause SearchFix before switching TitleVision accounts.');
      disarm();
      const next=store(path.join(folder,id),key);
      const saved=next.read('config',{});
      delete saved.headless;
      monitor=next.read('monitor',{});
      config={...defaults,minutes:15,enabled:!!saved.key,...saved};
      account=id;
      db=next;
      summaries=catalog=changed=commentIndex=reviews=null;
      lastError='';
    }
  }
  function updateMonitor(patch) {
    const next={...monitor,...patch};
    db.write('monitor',next);
    monitor=next;
  }
  function badge() {
    return {unread:monitor?.unread||0,attention:!!(lastError||monitor?.keyError||monitor?.blocked||monitor?.problem)};
  }
  function broadcast() { notify(badge()); }
  function connected() {return !!(settings().username && settings().password);}
  function disarm() {
    if(timer) cancel(timer);
    timer=null;
    nextCheck=null;
  }
  function schedule(delay) {
    disarm();
    if(!config?.enabled || !connected() || child || monitor.blocked) return;
    const wait=delay ?? config.minutes*60000;
    nextCheck=clock()+wait;
    timer=after(()=>{
      disarm();
      try {
        if(!canRun()) {schedule(30000);return;}
        open();
        if(config.enabled && connected() && !child && !monitor.blocked) begin('auto');
      } catch(error) {
        lastError=error.message;
        schedule();
        broadcast();
      }
    },wait);
    timer.unref?.();
  }
  // Startup and account changes are independent of which screen is visible.
  function activate() {
    try {
      disarm();
      if(!settings().username) return;
      open();
      schedule(0);
      broadcast();
    } catch {lastError='Could not open local SearchFix settings. Check Windows encryption and storage.';}
  }

  // Keep only row summaries in memory. Load the encrypted result with its
  // evidence on demand. Only a changed run needs to be read again.
  function indexBasis(summary) {
    // Older runs stored the basis only in the full result. Limit this
    // one-time lookup to recorded acceptances without discrepancy categories.
    if(!summary.basisIndexed) {
      for(const row of summary.orders) {
        if(row.ready && row.status==='ACCEPTED' && !row.categories?.length && !row.decisionBasis) {
          try {row.decisionBasis=db.read('result-'+summary.id+'-'+row.index)?.decisionBasis;}
          catch { /* Leave unknown historical decisions unlabelled. */ }
        }
      }
      summary.basisIndexed=true;
    }
    summaries.set(summary.id,summary);
  }
  function summarize(id) {
    const run=db.read('run-'+id);
    if(!run) {summaries.delete(id);return;}
    const {created,state,day:date}=run;
    const orders=run.orders.map(({id:orderId,record,url,orderNumber,county,state,status,arrivalTime,firstSeen,finished,categories,reason,decisionBasis,reviewRetryId,newRequest,modelStages},index)=>({
      id:orderId,orderNumber,county,state,status,arrivalTime,firstSeen:firstSeen||run.scan?.at||created,
      finished,categories,reason,decisionBasis,reviewRetryId,newRequest,modelStages:record?undefined:modelStages,ready:!!record,linked:!!url,runId:id,index
    }));
    indexBasis({id,created,state,date,orders,restart:run.restart,reviewRetriesIndexed:true});
  }
  function withComments(row) {
    commentIndex ??= new Map(db.read('comment-index',[]));
    const comments=commentIndex.get(commentKey(row));
    return comments ? {...row,commentCount:comments.count,commentPreview:comments.preview,
      commentsIncomplete:comments.incomplete} : row;
  }
  // A manual review applies to the assessment it was saved against.
  function reviewed(row) {
    if(!row.ready) return row;
    const edits=reviews.get(identity(row))?.filter(edit=>edit.runId===row.runId && edit.index===row.index);
    if(!edits?.length) return row;
    return {...row,analysisStatus:row.status,status:edits.at(-1).status,review:edits.at(-1),reviewCount:edits.length};
  }
  function saveReview(input) {
    const row=index().history.find(item=>item.runId===input.id && item.index===input.index);
    if(!row?.ready || row.id!==input.orderId || (row.reviewCount||0)!==input.reviewCount)
      throw Error('This result changed. Open the latest assessment and try again.');
    if(!['ACCEPTED','DISPUTED'].includes(input.status) || typeof input.reason!=='string' || input.reason.length>2000)
      throw Error('Choose Accepted or Disputed and keep the review note within 2,000 characters.');
    const id=identity(row);
    const next=new Map(reviews);
    const edit={status:input.status,reason:input.reason.trim(),at:clock(),runId:row.runId,index:row.index};
    next.set(id,[...(reviews.get(id)||[]),edit]);
    db.write('reviews',[...next]);
    reviews=next;
    catalog=null;
    broadcast();
    return state(input.selected);
  }
  function index() {
    reviews ??= new Map(db.read('reviews',[]));
    if(!summaries) {
      // Completed runs are immutable. Keep an encrypted, rebuildable row
      // index so reopening history doesn't require decrypting every run.
      let saved;
      try {saved=new Map(db.read('completed-rows',[]));}
      catch {saved=new Map();}
      summaries=new Map();
      try {
        for(const id of db.runs()) {
          const cached=saved.get(id);
          if(cached?.state==='complete' && cached.reviewRetriesIndexed) indexBasis(cached);
          else summarize(id);
        }
      } catch(error) {summaries=null;throw error;}
      changed=null;
    }
    if(changed) {
      summarize(changed);
      changed=null;
      catalog=null;
    }
    if(catalog) return catalog;
    const runs=[], rows=new Map(), days=new Map(), reviewRetries=new Map(), requestBoundary=new Set();
    for(const run of [...summaries.values()].sort((a,b)=>b.id.localeCompare(a.id))) {
      runs.push({id:run.id,created:run.created,state:run.state,count:run.orders.length,restart:run.restart});
      for(const order of run.orders) {
        if(order.status==='SKIPPED') continue;
        const id=identity(order);
        const previous=rows.get(id);
        const checkedAgain=order.ready && (previous?.ready || !!order.reviewRetryId);
        if(!requestBoundary.has(id) && (order.reviewRetryId || checkedAgain)) {
          const retry=reviewRetries.get(id);
          reviewRetries.set(id,{id:retry?.id || order.reviewRetryId,used:retry?.used || checkedAgain});
        }
        // Older complaints must not use up a new request's one review retry.
        if(order.ready && order.newRequest) requestBoundary.add(id);
        const best=(!previous || (!previous.ready && order.ready))?order:previous;
        rows.set(id,{...best,firstSeen:Math.min(previous?.firstSeen||Infinity,order.firstSeen)});
      }
    }
    const snapshot=monitor.queuePresence;
    const activeIds=new Set(snapshot?.ids);
    const withPresence=row=>{
      if(!snapshot) return row;
      if(activeIds.has(identity(row))) return {...row,presence:'active'};
      if(row.firstSeen<=snapshot.at) return {...row,presence:'absent'};
      return row;
    };
    const decorate=row=>withPresence(withComments(reviewed(row)));
    const history=[...rows.values()].sort((a,b)=>b.firstSeen-a.firstSeen).map(decorate);
    for(const row of history) {
      const date=day(row.firstSeen);
      if(!days.has(date)) days.set(date,{date,total:0,accepted:0,disputed:0,review:0});
      const counts=days.get(date);
      counts.total++;
      if(row.status==='ACCEPTED') counts.accepted++;
      if(row.status==='DISPUTED') counts.disputed++;
      if(row.status==='REVIEW_REQUIRED') counts.review++;
    }
    const trend=[...days.values()].sort((a,b)=>b.date.localeCompare(a.date));
    catalog={runs,trend,history,decorate,reviewRetries,version:++version};
    return catalog;
  }
  function state(id,since) {
    const {runs,trend,history,decorate,version}=index();
    const {rpm,tpm,rpd,enabled,minutes}=config;
    // Empty scans don't create history rows. Keep the latest successful
    // check visible instead of resurfacing a previous run's error.
    const empty=!id && !active && monitor.emptyCheck;
    const runId=id || active || (!empty ? runs[0]?.id : undefined);
    if(runId && !runs.some(r=>r.id===runId)) throw Error('Unknown SearchFix run.');
    const current=runId ? db.read('run-'+runId) : null;
    if(current) {
      if(current.state==='running' && (!child || active!==runId)) {
        current.state='paused';
        current.current=null;
        current.message='Analysis was interrupted. Resume the unfinished orders.';
      }
      current.orders=summaries.get(runId).orders.map(decorate);
      delete current.commentsPending;
    }
    const counts=geminiUsage();
    return {current:current||empty||null,runs,trend,today:day(clock()),active:child?active:null,stopping,
      warning:lastError || monitor.keyError || monitor.blocked || monitor.problem || '',
      lastCheck:monitor.lastCheck,lastQueueAt:monitor.queuePresence?.at,watch:{enabled,minutes,nextCheck,blocked:!!monitor.blocked},
      connected:connected(),hasKey:!!config.key,history:since===version?undefined:history,version,
      config:{rpm,tpm,rpd},
      caps:limits(config),usage:{rpm:counts.rpm,tpm:counts.tpm,rpd:counts.rpd}};
  }
  function geminiUsage() {
    const saved=config.key ? geminiBudget(folder,key,config.key).read('usage') : null;
    return usage(saved,clock());
  }
  function saveSettings(action,input) {
    if(!settings().username) throw Error('Save your TitleVision login first.');
    const next={...config};
    if(action==='watch') {
      const {minutes,enabled}=input;
      if(!Number.isInteger(minutes) || minutes<1 || minutes>1440) throw Error('Choose a check interval from 1 to 1,440 minutes.');
      if(typeof enabled!=='boolean') throw Error('Invalid SearchFix preferences.');
      Object.assign(next,{minutes,enabled});
    } else {
      const keepKey=input.key===undefined || input.key==='';
      next.key=input.clear?'':normalizeApiKey(keepKey ? config.key : input.key);
      if(!db.read('config') && next.key) next.enabled=true;
      // Keep the previous preview's lower per-project limits across key edits.
      for(const [name,max] of Object.entries({rpm:15,tpm:250000,rpd:500})) {
        if(input[name]===undefined) continue;
        if(!Number.isInteger(input[name]) || input[name]<1 || input[name]>max) throw Error('Enter '+name.toUpperCase()+' between 1 and '+max+'.');
        next[name]=input[name];
      }
    }
    const keyChanged=next.key!==config.key;
    const retryQueued=next.enabled && keyChanged && next.key &&
      index().history.some(row=>row.presence==='active' && !row.ready);
    const startNow=retryQueued || (next.enabled && !config.enabled && action==='watch');
    db.write('config',next);
    if(keyChanged) updateMonitor({keyError:null,problem:null});
    if(action==='watch' && next.enabled && monitor.manualPause) updateMonitor({blocked:null,manualPause:false});
    config=next;
    if(!child) {schedule(startNow?0:undefined);lastError='';}
    broadcast();
    return state();
  }
  // Only the native picker can supply a file path. Renderer requests identify
  // one existing assessment, never a URL, file path or order number.
  function reportOrder(action,input) {
    open();
    if(child || !/^\d{13}$/.test(input.id)) throw Error('Choose a saved assessment after the active run ends.');
    if(action==='resume') {
      const run=db.read('run-'+input.id);
      if(run?.recheck && run.localReport && run.orders.length===1) return run.orders[0].orderNumber;
    }
    if(action==='recheck') {
      const row=index().history.find(o=>o.runId===input.id && o.index===input.index);
      if(row?.ready && row.status==='REVIEW_REQUIRED') return row.orderNumber;
    }
    throw Error('Choose a Needs review order for this report.');
  }
  // Accept references to encrypted records only. A manual restart is a new
  // run, so never carry over the original assessment or its completion time.
  function savedOrders(refs) {
    if(!Array.isArray(refs) || !refs.length) throw Error('Choose at least one saved assessment.');
    const sources=new Map(), orders=new Map();
    for(const ref of refs) {
      const {id,index}=ref||{};
      if(typeof id!=='string' || !/^\d{13}$/.test(id) || !Number.isSafeInteger(index) || index<0)
        throw Error('Choose a saved assessment.');
      if(!sources.has(id)) sources.set(id,db.read('run-'+id));
      const run=sources.get(id);
      const row=run?.orders[index];
      if(!row?.record || row.status==='SKIPPED') throw Error('Only saved assessments can be restarted.');
      if(!row.url) throw Error('This order had no verified link. Check the active queue again.');
      const target=new URL(row.url);
      const ids=[...target.searchParams].filter(([k])=>/^publicorderid$/i.test(k));
      if(target.origin!=='https://tv.datatracetitle.com' || target.username || target.password ||
          !/^\/OrderOverview\.aspx$/i.test(target.pathname) || ids.length!==1 || ids[0][1].toLowerCase()!==identity(row))
        throw Error('Cannot verify this saved order link. Check the active queue again.');
      const {record,finished,categories,reason,decisionBasis,reviewRetryId,newRequest,replaces,modelStages,...source}=row;
      orders.set(identity(row),{...source,status:'QUEUED',firstSeen:row.firstSeen||run.scan?.at||run.created});
    }
    return [...orders.values()];
  }
  function begin(action,input={},reportPath) {
    if(child) throw Error('Wait for the current SearchFix analysis to finish or pause.');
    const {username,password,queueUrl}=settings();
    if (!username || !password) throw Error('Save your TitleVision login in Connections & settings.');
    const browser=preferredBrowser(settings(),detectBrowser);
    if(!browser || !fs.existsSync(browser)) throw Error('Select Chrome or Edge in Connections & settings.');
    const created=clock();
    const {history,runs,reviewRetries}=index();
    let known=history.map(row=>{
      const id=identity(row);
      const retry=reviewRetries.get(id);
      return [id,{ready:row.ready,firstSeen:row.firstSeen,status:row.status,
        record:row.ready?'result-'+row.runId+'-'+row.index:undefined,
        reviewRetryId:retry?.id,reviewRetryUsed:retry?.used}];
    });
    const id=action==='resume'?input.id:String(Math.max(created,Number(runs[0]?.id||0)+1));
    if (!/^\d{13}$/.test(id)) throw Error('Invalid run.');
    const run=action==='resume'?db.read('run-'+id):{id,created,orders:[],scanned:false};
    if (!run || run.state==='complete') throw Error('Choose an unfinished run.');
    if(action==='recheck') {
      if(!/^\d{13}$/.test(input.id) || !Number.isSafeInteger(input.index) || input.index<0) throw Error('Choose a saved order.');
      const row=history.find(item=>item.runId===input.id && item.index===input.index);
      if(!row?.ready || row.status!=='REVIEW_REQUIRED') throw Error('Choose the latest Needs review assessment.');
      Object.assign(run,{scanned:true,day:day(created),orders:savedOrders([input]),
        recheck:{id:input.id,index:input.index}});
    }
    if(action==='restart') {
      if(!['active','saved'].includes(input.scope) || input.useLocalReport) throw Error('Choose which orders to restart.');
      run.restart=input.scope;
      if(input.scope==='saved') Object.assign(run,{scanned:true,day:day(created),orders:savedOrders(input.rows)});
    }
    if(reportPath && (!run.recheck || !input.useLocalReport)) throw Error('Unexpected report selection.');
    if(action==='recheck') run.localReport=!!reportPath;
    if(run.localReport && !reportPath) throw Error('Select the Typed Report again to resume this recheck.');
    if(run.recheck) {
      const latest=history.find(row=>identity(row)===identity(run.orders[0]));
      if(!latest?.ready || latest.runId!==run.recheck.id || latest.index!==run.recheck.index)
        throw Error('This assessment has already been replaced. Open the latest saved result.');
      if(!config.key || monitor.keyError) throw Error('Check Gemini settings before retrying.');
      known=[];
    }
    const {rpm,tpm,rpd}=config;
    const budget=geminiUsage();
    const dailyLimit=budget.rpd>=limits(config).rpd;
    const projectHold=budget.blocked>clock()+130000;
    const quotaHold=dailyLimit ? geminiMessage('local') : projectHold ? geminiMessage(budget.kind) : '';
    if(run.restart) {
      if(!config.key || monitor.keyError) throw Error('Check Gemini settings before restarting analysis.');
      if(quotaHold) throw Error(quotaHold);
    }
    if(action!=='auto') updateMonitor({blocked:null,keyError:null,problem:null,manualPause:false,emptyCheck:null});
    else if(monitor.emptyCheck) updateMonitor({emptyCheck:null});
    const holdMessage=quotaHold || monitor.keyError ||
      (!config.key ? 'Add a Gemini API key in Gemini settings to analyze queued orders.' : '');
    const canAnalyze=!holdMessage;
    const runGeminiKey=config.key;
    Object.assign(run,{state:'running',message:'Opening Chrome minimized',current:null,until:null,
      keyRejected:false,loginIssue:false,releasePending:false,releaseRecovered:false,automatic:action==='auto'});
    db.write('run-'+id,run);
    changed=id;
    lastError='';
    stopping=false;
    const job=launch(path.join(workerRoot,'worker.js'),[],{
      env:{...process.env,ELECTRON_RUN_AS_NODE:'1',TV_SEARCHFIX_WORKER:'1'},
      stdio:['ignore','ignore','ignore','ipc'],windowsHide:true,execArgv:[]
    });
    disarm();
    child=job;
    active=id;
    job.on('message',message=>{
      if(child!==job) return;
      if(message?.type==='analysis-key') {
        job.send({type:'analysis-key',key:canAnalyze && !stopping?runGeminiKey:null});
        return;
      }
      try {
        if(message?.type==='release-pending') updateMonitor({blocked:message.message,manualPause:false});
        if(message?.type==='scan') {
          // Keep sightings even when every result was already saved and the
          // empty analysis run is discarded. Each check counts at most once.
          for(const orderId of new Set(message.activeIds || [])) {
            const name='checks-'+digest(orderId);
            const checks=db.read(name,[]);
            if(checks.at(-1)!==message.scan.at) db.write(name,[...checks,message.scan.at]);
          }
          const presence=Array.isArray(message.activeIds) ? {queuePresence:{at:message.scan.at,ids:message.activeIds}} : {};
          updateMonitor({...presence,lastCheck:message.scan,unread:(monitor.unread||0)+message.scan.added,problem:null});
          catalog=null;
          changed=id;
        } else if(message?.type==='request' && monitor.lastCheck?.at===message.at) {
          const delta=message.updated-(monitor.lastCheck.updated||0);
          if(delta>0) updateMonitor({lastCheck:{...monitor.lastCheck,updated:message.updated},unread:(monitor.unread||0)+delta});
        } else if(message==='orders') changed=id;
        else if(message==='comments') commentIndex=catalog=null;
      } catch {lastError='Could not save the last SearchFix check.';}
      broadcast();
    });
    job.on('error',()=>{lastError='The SearchFix worker could not run. Check your desktop installation.';});
    job.once('close',()=>{
      child=null;
      active=null;
      stopping=false;
      changed=id;
      commentIndex=catalog=null;
      try {
        const latest=db.read('run-'+id);
        if(latest.state==='running') {
          Object.assign(latest,{state:'paused',current:null,message:'Worker interrupted. Check for an open Typing Assistant before resuming.'});
          db.write('run-'+id,latest);
          updateMonitor({blocked:latest.message});
        }
        if(latest.keyRejected) updateMonitor({keyError:latest.message});
        if(latest.loginIssue || latest.releasePending || latest.releaseRecovered) updateMonitor({blocked:latest.message,manualPause:false});
        if(latest.state==='paused' && !latest.keyRejected && !monitor.blocked)
          updateMonitor({problem:latest.message});
        if(latest.state==='complete') {
          let waiting=null;
          if(!latest.orders.length && !latest.restart && latest.scanned) {
            const {created,finished,automatic,scan}=latest;
            if(holdMessage && scan?.pending) {
              const label=scan.pending===1?'1 order':scan.pending+' orders';
              waiting=label+' awaiting analysis. '+holdMessage;
            }
            updateMonitor({emptyCheck:{id,created,finished,automatic,scan,state:'complete',orders:[],
              analysisWaiting:!!waiting,
              message:waiting || (scan?.total ? 'Queue checked. No new orders to analyze.' : 'Queue checked. No active SearchFix orders.')}});
            db.discardEmptyCheck(id);
          }
          else {
            index();
            db.write('completed-rows',[...summaries].filter(([,run])=>run.state==='complete'));
          }
          updateMonitor({problem:waiting});
        }
      } catch {lastError='Could not update SearchFix history. Check local storage.';}
      schedule();
      broadcast();
    });
    job.send({folder:path.join(folder,account),secret:key,settings:{username,password,queueUrl,browser},
      config:{rpm,tpm,rpd},
      known,canAnalyze,holdMessage,id,refreshPath,reportPath});
    broadcast();
    return state(id);
  }
  async function testKey(value) {
    const candidate=normalizeApiKey(value);
    const service=pathToFileURL(path.join(workerRoot,'services','gemini.service.js'));
    const {testConnection}=await import(service.href);
    return testConnection(candidate,sendGeminiCheck);
  }
  function handle(action,input={},reportPath) {
    if(action==='test-key') return testKey(input?.key);
    if(action==='badge' && !settings().username) return {attention:false,unread:0};
    open();
    if (action==='state') return state(input.id,input.since);
    if (action==='badge') return badge();
    if (action==='seen') {
      if(monitor.unread) {updateMonitor({unread:0});broadcast();}
      return badge();
    }
    if(action==='review') return saveReview(input);
    if (action==='details' || action==='comments') {
      if(!/^\d{13}$/.test(input.id) || !Number.isSafeInteger(input.index) || input.index<0) throw Error('Invalid order.');
      const name='result-'+input.id+'-'+input.index;
      index();
      const row=summaries.get(input.id)?.orders[input.index];
      if(!row) throw Error('Unknown SearchFix order.');
      if(action==='details') {
        const result=db.read(name);
        const edits=reviews.get(identity(row));
        if(!result && row.ready) throw Error('The saved assessment could not be found.');
        return {...result,modelStages:result?.modelStages||row.modelStages,reviews:edits,checks:db.read('checks-'+digest(identity(row)),[])};
      }
      const captured=db.read(commentKey(row));
      if(captured?.comments.length || (captured && !captured.incomplete)) return captured;
      const selected=db.read(name)?.commentAnalysis?.selectedComment;
      return selected ? {comments:[selected],previousAssessment:true} : captured;
    }
    if (action==='watch') return saveSettings(action,input);
    if (action==='release') {
      if(!child || !db.read('run-'+active)?.releasePending || !['retry','confirmed'].includes(input.action))
        throw Error('No Typing Assistant release is awaiting confirmation.');
      child.send({type:'release',action:input.action});
      return state(active);
    }
    if (action==='pause') {
      if(child) {
        stopping=true;
        child.send('pause');
        if(!input.closing) updateMonitor({manualPause:true,blocked:'Auto checks paused. Resume or start a new check when ready.'});
      }
      return state(active);
    }
    if(child) throw Error('Wait for the current SearchFix analysis to finish or pause.');
    if (action==='save') return saveSettings(action,input);
    if (!['start','resume','recheck','restart'].includes(action)) throw Error('Unknown SearchFix action.');
    return begin(action,input,reportPath);
  }
  return {handle,reportOrder,activate,stop:disarm,running:()=>!!child};
}
module.exports={createSearchFix};
