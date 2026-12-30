import React, {useEffect, useRef, useState} from 'react';
import {Activity, CheckCircle2, RotateCcw, CircleAlert, Copy, FileSearch, History, KeyRound, LoaderCircle, Pause, Play, Scale, Search, Clock3, Eye, EyeOff, ExternalLink, Pencil, Download} from 'lucide-react';
import {Dialog} from './DesktopExperience';
import {saveBlob} from './workspaceUtils';
import {exportReport} from './searchfixExport';
import {documentName,documentReport,firstDay,isClientTask,labels,queueLabels,savedReason,title,stamp,totals,findings} from './searchfixReport';
import './searchfix.css';

const call=(action,input)=>window.desktop.searchFix(action,input);
const errorMessage=error=>error.message.replace(/^Error invoking remote method .*?: Error: /,'');
const clock=time=>new Date(time).toLocaleTimeString('en-IN',{hour:'numeric',minute:'2-digit',timeZone:'Asia/Kolkata'});
const triggerDefaults={enabled:false,minutes:15};
const previousDay=date=>new Date(Date.parse(date)-86400000).toISOString().slice(0,10);

function Review({order,save,close}) {
  const [status,setStatus]=useState(order.review?.status||'');
  const [reason,setReason]=useState(order.review?.reason||'');
  const [busy,setBusy]=useState(false),[error,setError]=useState('');
  return <Dialog title={'Edit status · '+order.orderNumber} className="sf-modal sf-restart" onClose={close}>
    <form className="sf-body sf-review" onSubmit={async event=>{
      event.preventDefault();setBusy(true);
      try {await save({status,reason});}
      catch(e){setError(errorMessage(e));setBusy(false);}
    }}>
      <p>Original analysis · {labels[order.analysisStatus||order.status]}{order.decisionBasis==='CLIENT_TASK'?' · Client instruction':''}</p>
      <label>Final status<select required value={status} onChange={e=>setStatus(e.target.value)}>
        <option value="">Choose status</option><option value="ACCEPTED">Accepted</option><option value="DISPUTED">Disputed</option>
      </select></label>
      <label>Review note (optional)<textarea rows={3} maxLength={2000} value={reason} onChange={e=>setReason(e.target.value)}/></label>
      <small>Your decision applies to this assessment. A fresh analysis gets its own status. Earlier reviews are available in local history.</small>
      {error&&<p role="alert">{error}</p>}
      <div className="sf-actions"><button className="secondary" type="button" onClick={close}>Cancel</button>
        <button className="primary" disabled={busy||!status}>Save status</button></div>
    </form>
  </Dialog>;
}

function Settings({data,save,close}) {
  const [key,setKey]=useState(''),[visible,setVisible]=useState(false);
  const [error,setError]=useState(''),[busy,setBusy]=useState(false);
  const [connection,setConnection]=useState(null),[checking,setChecking]=useState(false);
  const keyVersion=useRef(0);
  async function submit(clear=false) {
    setBusy(true);
    try {await save({key,clear});close();}
    catch(e){setError(errorMessage(e));setBusy(false);}
  }
  async function checkConnection() {
    const version=keyVersion.current;
    setChecking(true);
    setConnection(null);
    try {
      await call('test-key',{key});
      if(version===keyVersion.current) setConnection({ok:true,message:'Gemini accepted this key. No tokens used.'});
    } catch(e) {
      if(version===keyVersion.current) setConnection({ok:false,message:errorMessage(e)});
    } finally {
      setChecking(false);
    }
  }
  return <Dialog title="Gemini settings" className="sf-modal sf-key-settings" onClose={close} initialFocus="#sf-key">
    <form className="sf-body" onSubmit={event=>{event.preventDefault();if(key.trim()&&!busy) submit();}}>
      <div>
        <div className="sf-line sf-key-label"><label htmlFor="sf-key">Gemini API key</label>
          <a href="https://aistudio.google.com/api-keys" target="_blank" rel="noreferrer" onClick={e=>{
            e.preventDefault();call('get-key').catch(()=>setError('Could not open Google AI Studio. Visit aistudio.google.com/api-keys.'));
          }}>Get Gemini API key <ExternalLink size={13}/></a></div>
        <div className="sf-key">
          <input id="sf-key" autoComplete="off" spellCheck="false" type={visible?'text':'password'} value={key} onChange={e=>{
            keyVersion.current+=1;setKey(e.target.value);setError('');setConnection(null);
          }} required placeholder={data.hasKey?'Saved · paste a new key to replace it':'Paste your API key'}/>
          <button type="button" aria-label={visible?'Hide new key':'Show new key'} onClick={()=>setVisible(!visible)}>{visible?<EyeOff size={16}/>:<Eye size={16}/>}</button>
        </div>
      </div>
      <div><button type="button" className="secondary" disabled={busy||checking||!key.trim()} onClick={checkConnection}>
        <CheckCircle2 size={16} aria-hidden="true"/>Test connection
      </button></div>
      {checking&&<small role="status">Checking connection…</small>}
      {connection&&<div className={connection.ok?'notice success':'notice error'} role={connection.ok?'status':'alert'}>{connection.message}</div>}
      <small>Gemini 3.5 Flash-Lite handles text and documents. Use an approved project for order data sent to Google.</small>
      {error&&<p role="alert">{error}</p>}
      <div className="sf-actions">{data.hasKey&&<button type="button" className="secondary" disabled={busy} onClick={()=>submit(true)}>Remove key</button>}<button className="primary" disabled={busy||!key.trim()}>Save key</button></div>
    </form>
  </Dialog>;
}

function Switch({label,checked,onChange,disabled}) {
  return <button type="button" className="sf-switch" role="switch" aria-label={label} aria-checked={checked} disabled={disabled} onClick={()=>onChange(!checked)}>
    <span/>{label}<b>{checked?'On':'Off'}</b>
  </button>;
}
function Trigger({watch,save,close}) {
  const [enabled,setEnabled]=useState(watch.enabled),[minutes,setMinutes]=useState(watch.minutes);
  const [error,setError]=useState(''),[busy,setBusy]=useState(false);
  return <Dialog title="Auto trigger" className="sf-modal sf-trigger" onClose={close}>
    <form className="sf-body" onSubmit={async e=>{
      e.preventDefault();setBusy(true);
      try {await save({enabled,minutes:Number(minutes)});close();}
      catch(err){setError(errorMessage(err));setBusy(false);}
    }}>
      <Switch label="Automatic checks" checked={enabled} onChange={setEnabled}/>
      <label>Check every (minutes)<input type="number" min="1" max="1440" step="1" required value={minutes} onChange={e=>setMinutes(e.target.value)}/></label>
      <p>Check at launch and again after each run finishes. Keep TV Tracker open or minimized to the tray. SearchFix analyzes new orders and automatically rechecks an active Needs review order once.</p>
      <small>SearchFix opens Chrome minimized for scheduled and manual checks. Turning off automatic checks leaves the current run alone.</small>
      {error&&<p role="alert">{error}</p>}
      <div className="sf-actions"><button className="primary" disabled={busy}>Save trigger</button></div>
    </form>
  </Dialog>;
}

function Restart({selection,close,confirm,disabled}) {
  const {rows,single,filtered}=selection;
  const [scope,setScope]=useState(single || (filtered && rows.length)?'saved':'active');
  const count=rows.length;
  const label=count===1?'1 order':count+' orders';
  return <Dialog title={single?'Restart this order?':'Restart analysis'} className="sf-modal sf-restart" onClose={close}>
    <div className="sf-body">
      {single?<p>SearchFix will reopen <strong>{rows[0].orderNumber}</strong> and read its current comments and evidence. Only this order will be checked.</p>:
        <div className="sf-scopes" role="radiogroup" aria-label="Orders to restart">
          <label>
            <input type="radio" name="sf-scope" checked={scope==='active'} onChange={()=>setScope('active')}/>
            <span>All active orders<small>Scan TitleVision and analyze every active SearchFix order, including previously checked orders.</small></span>
          </label>
          <label>
            <input type="radio" name="sf-scope" disabled={!count} checked={scope==='saved'} onChange={()=>setScope('saved')}/>
            <span>Saved results ({count})<small>{count?
              'Use saved links for all orders matching this view and its filters, even if they have left the queue.':
              'No saved results match this view.'}</small></span>
          </label>
        </div>}
      <p>This starts a fresh analysis using your Gemini quota. Previous results stay in Run history.</p>
      {disabled&&<small>Finish or pause the active run and check your connection and Gemini settings first.</small>}
      <div className="sf-actions">
        <button className="secondary" onClick={close}>Cancel</button>
        <button className="primary" disabled={disabled} onClick={()=>confirm(scope==='active'?{scope}:
          {scope,rows:rows.map(row=>({id:row.runId,index:row.index}))})}>
          <RotateCcw size={16}/>{scope==='active'?'Restart active orders':'Restart '+label}
        </button>
      </div>
    </div>
  </Dialog>;
}

function Comments({order,close}) {
  const [state,setState]=useState({loading:true});
  useEffect(()=>{
    let mounted=true;
    call('comments',{id:order.runId,index:order.index}).then(
      thread=>{if(mounted) setState({thread});},
      error=>{if(mounted) setState({error:errorMessage(error)});}
    );
    return ()=>{mounted=false;};
  },[order.runId,order.index]);
  const {thread,loading,error}=state;
  return <Dialog title={'Comments · '+order.orderNumber} className="sf-modal" onClose={close}>
    <div className="sf-body">
      {loading&&<p role="status">Loading saved comments…</p>}
      {error&&<p role="alert">{error}</p>}
      {!loading&&!error&&(
        !thread?<p>Comments have yet to be captured. SearchFix collects them during a queue check or a restart of this order.</p>:
        <>
          {thread.previousAssessment?<p>Comment saved with the earlier assessment. The full thread will appear after SearchFix checks this order again.</p>:
            <small>{thread.comments.length} saved · {stamp(thread.captured)} IST</small>}
          {thread.incomplete&&<p role="alert">Partial capture · Read {thread.received}{thread.expected!=null?' of '+thread.expected:''} comments. Earlier saved comments are retained.</p>}
          {!thread.comments.length&&<p>No comments were visible on the order page.</p>}
          <ol className="sf-comment-list">
            {thread.comments.map((comment,index)=><li key={index}>
              <div><strong>{comment.author||'Unknown author'}</strong><small>{[comment.date,comment.time].filter(Boolean).join(' ')}</small></div>
              <p>{comment.text}</p>
            </li>)}
          </ol>
        </>)}
    </div>
  </Dialog>;
}

function Documents({result}) {
  const {mode,required,absent,unverified,warnings,listed,groups,total}=documentReport(result);
  const notes={
    unplanned:'Analysis stopped during comment review. No files were analyzed.',
    unverified:'The attachment list could not be verified. No files were analyzed.',
    comment:'Only comments were needed. No files were analyzed.',
    list:'Only attachment names were checked. No file contents were analyzed.'
  };
  const summary=total ? groups.analyzed.length+' of '+total+(total===1?' source':' sources')+' analyzed' :
    mode==='files'?'No files obtained':mode==='list'?'Attachment list only':'';
  const headings={analyzed:'Analyzed by Gemini',partial:'Partly analyzed',verification:'Verification failed',
    unreadable:'Unreadable',unavailable:'Could not retrieve',incomplete:'Analysis incomplete',skipped:'Not analyzed',unknown:'Analysis not recorded'};
  const uncertain=result.documentCheck?.absentTypes?'Unverified':'Missing or unverified';
  return <details className="sf-documents">
    <summary>Documents{summary&&' · '+summary}{absent.length>0&&' · '+absent.length+' missing'}
      {unverified.length>0&&' · '+unverified.length+' '+uncertain.toLowerCase()}</summary>
    <div>
      {notes[mode]&&<p>{notes[mode]}</p>}
      {mode==='list'&&<small>{listed.length?'Attachment names checked ('+listed.length+')':'No attachments found.'}</small>}
      {mode==='files'&&listed.length>0&&<small>Checked by filename only ({listed.length})</small>}
      {listed.map((file,i)=><p key={i}>{file.name}</p>)}
      {mode==='history'&&!total&&<p>No file breakdown was saved for this assessment.</p>}
      {(required.length>0||mode==='files')&&<p><strong>Required types ({required.length})</strong> {required.map(documentName).join(', ')}</p>}
      {mode==='files'&&result.issues?.some(issue=>issue.issueType==='UNCLASSIFIED')&&<small>Counts cover classified claims only.</small>}
      {absent.length>0&&<p><strong>Missing ({absent.length})</strong> {absent.map(documentName).join(', ')}</p>}
      {unverified.length>0&&<p><strong>{uncertain} ({unverified.length})</strong> {unverified.map(documentName).join(', ')}</p>}
      {mode==='files'&&!total&&<p>{result.documentCheck.emptyManifest?'No files found.':'No relevant files were obtained.'} Gemini analyzed no documents.</p>}
      {warnings.map((warning,i)=><small key={i}>{warning}</small>)}
      {Object.entries(groups).map(([key,files])=>files.length>0&&<div key={key}>
        <strong>{headings[key]} ({files.length})</strong>
        <ul>{files.map((file,i)=><li key={i}>{file.name} <small>· {documentName(file.type)}</small>
          {file.note&&<small>{file.note}</small>}</li>)}</ul>
      </div>)}
      {total>0&&<small>Each file or text source counts once, including saved analysis. One file can cover several types.</small>}
    </div>
  </details>;
}

function verificationLabel(item) {
  if(item.verificationMethod==='embedded') return 'PDF text matched';
  if(item.verificationMethod==='detail') return 'Close-up OCR matched';
  if(item.verification==='corroborated') return 'Cross-checked with '+item.corroboratedBy;
  if(item.verification==='matched') return 'OCR matched';
  if(item.verification==='unverified') return 'Local OCR unverified';
  return '';
}

function ClaimDetails({issue,multiple=false,reason}) {
  const hasEvidence=issue.evidence?.length||issue.context?.length||issue.reused;
  const evidence=<>
        {issue.reused&&<small>Verified earlier with the same evidence</small>}
        {!!issue.context?.length&&<details><summary>Related comments ({issue.context.length})</summary>
          {issue.context.map((row,j)=><blockquote key={j}>{row.text}{row.truncated?'…':''}<small>{row.author} · {row.date} {row.time}</small></blockquote>)}
        </details>}
        {issue.evidence?.map((item,j)=><blockquote key={j}><strong>{item.document}{item.page?' · Page '+item.page:''}</strong>
          {(item.location||item.verification||item.rechecked)&&<small>{[item.location,item.uploaded,item.timing==='after'?'After request':item.timing==='before'?'Before request':'',
            verificationLabel(item),item.rechecked?'Rechecked':''].filter(Boolean).join(' · ')}</small>}
          {item.quotedText&&<p>“{item.quotedText}”</p>}<p>{item.finding}</p></blockquote>)}
  </>;
  return <div className="sf-claim-body">
    <p>{issue.claim}</p>
    {issue.reason&&issue.reason!==reason&&<p>{issue.reason}</p>}
    {!multiple&&evidence}
    {multiple&&!!hasEvidence&&<details><summary>Evidence and context</summary>{evidence}</details>}
    {issue.nextSteps?.map((s,k)=><p key={k}>• {s}</p>)}
  </div>;
}

function ClaimResults({issues}) {
  const counts=['ACCEPTED','DISPUTED','REVIEW_REQUIRED'].map(status=>{
    const count=issues.filter(issue=>issue.decision===status).length;
    return count ? count+' '+labels[status].toLowerCase() : '';
  }).filter(Boolean);
  return <div className="sf-claims">
    <div className="sf-line"><h3>Claim results</h3><small aria-label="Claim outcomes">{counts.join(' · ')}</small></div>
    {issues.map((issue,i)=><details key={i} open={issue.decision==='REVIEW_REQUIRED'}>
      <summary><span>{i+1}. {title(issue.issueType)}</span><Badge status={issue.decision}/></summary>
      <ClaimDetails issue={issue} multiple/>
    </details>)}
  </div>;
}

function Assessment({detail,close,retry,restart,disabled}) {
  const {order,result}=detail;
  const [copied,setCopied]=useState(false);
  const comment=result.commentAnalysis?.selectedComment;
  const analysisReason=savedReason(result);
  const reason=order.review ? order.review.reason||'Status set by manual review.' :
    analysisReason||'The saved assessment has no recorded reason.';
  const briefReason=reason.length>420?reason.slice(0,420).replace(/\s+\S*$/,'').trimEnd()+'…':reason;
  const savedAt=order.review?.at||order.finished;
  const localRetry=retry&&(/typed[ _]report/i.test(analysisReason)||result.issues?.some(issue=>issue.requiredDocuments?.includes('TYPED_REPORT')));
  const multiple=result.issues?.length>1;
  return <Dialog title={'Order '+order.orderNumber} className="sf-modal" onClose={close}>
    <div className="sf-body">
      <div className="sf-line sf-verdict">
        <Badge status={order.status}/>
        {!order.review&&isClientTask(result)&&<strong>Client instruction</strong>}
        {savedAt&&<small>Saved {stamp(savedAt)} IST</small>}
      </div>
      <div className="sf-reason"><h3>Reason</h3><p>{briefReason}</p>
        {!order.review&&isClientTask(result)&&<small>Accepted for action based on comments alone. No document error was verified.</small>}
        {!result.issues?.length&&analysisReason==='Could not classify one of the client requests.'&&
          <small>This run stopped before document checks. Restart analysis for a claim breakdown.</small>}
      </div>
      <div className="sf-actions">
        {retry&&<button className="primary" onClick={()=>retry(false)}>Recheck this order</button>}
        <button className="secondary" disabled={disabled} onClick={restart}><RotateCcw size={16}/>Restart analysis</button>
      </div>
      {multiple&&<ClaimResults issues={result.issues}/>}
      <details className="sf-supporting"><summary>Supporting details</summary><div className="sf-supporting-body">
      {briefReason!==reason&&<div><h3>Full reason</h3><p>{reason}</p></div>}
      {localRetry&&<button className="secondary" onClick={()=>retry(true)}>Recheck with local Typed Report</button>}
      <Documents result={result}/>
      {order.firstSeen&&<small>First seen {stamp(order.firstSeen)} IST</small>}
      {!!result.modelStages?.length&&<details><summary>Gemini models used</summary>
        {result.modelStages.map(({stage,model,cached},i)=><p key={i}>{stage} · {model}{cached?' · Reused':''}</p>)}</details>}
      {!!result.checks?.length&&<details><summary>Seen in queue ({result.checks.length} checks)</summary>
        {result.checks.map(time=><p key={time}>{stamp(time)} IST</p>)}</details>}
      {!!result.reviews?.length&&<section><h3>Local review history</h3>
        {result.reviews.map((edit,i)=><blockquote key={i}><strong>{labels[edit.status]}</strong> · {stamp(edit.at)} IST
          {edit.reason&&<p>{edit.reason}</p>}</blockquote>)}
        </section>}
      {order.review&&<div>
        <h3>Original analysis · {labels[result.status]}{isClientTask(result)?' · Client instruction':''}</h3>
        {analysisReason&&<p>{analysisReason}</p>}
      </div>}
      {order.linked===false&&<small>No saved order link. Use Restart analysis on the SearchFix page to scan active orders.</small>}
      {comment&&<><h3>Comment reviewed</h3><blockquote>{comment.text}<small>{comment.author} · {comment.date} {comment.time}</small></blockquote>
        <p>{result.commentAnalysis.selectionReason} {result.commentAnalysis.roleReason}</p></>}
      {!multiple&&result.issues?.map((issue,i)=><section key={i}>
        <h3>{title(issue.issueType)} · {labels[issue.decision]}</h3>
        <ClaimDetails issue={issue} reason={reason}/>
      </section>)}
      {!!result.nextSteps?.length&&<div><h3>Next steps</h3>{result.nextSteps.map((s,i)=><p key={i}>• {s}</p>)}</div>}
      {result.suggestion&&<div><h3>Suggested comment</h3>{result.suggestion.needsCompletion&&<p>Complete and verify the correction before using this draft.</p>}
        <blockquote>{result.suggestion.text}</blockquote><button className="secondary" onClick={async()=>{try{await navigator.clipboard.writeText(result.suggestion.text);setCopied('Copied');}catch{setCopied('Select the text to copy');}}}><Copy size={15}/>{copied||'Copy draft'}</button></div>}
      </div></details>
    </div>
  </Dialog>;
}

function Badge({status}) {
  return <span className={'sf-badge sf-'+status}>{status==='ACTIVE'?<LoaderCircle size={13} className="spin"/>:<i/>}{labels[status]}</span>;
}

function Totals({data,counts,end}) {
  const days=Array.from({length:7},(_,i)=>{
    const date=new Date(Date.parse(end)-(6-i)*86400000).toISOString().slice(0,10);
    return data.trend.find(item=>item.date===date)||{date,accepted:0,disputed:0};
  });
  const peak=Math.max(1,...days.map(d=>Math.max(d.accepted,d.disputed)));
  return <div className="sf-stats">
    {[[FileSearch,'Orders seen','total'],[CheckCircle2,'Accepted','accepted'],[Scale,'Disputed','disputed'],[CircleAlert,'Needs review','review']].map(([Icon,label,key])=>
      <div className={'sf-stat sf-'+key} key={key}><div><Icon size={16}/>{label}</div><strong>{counts[key]}</strong>
        {key==='accepted'&&counts.instructions>0&&<small>Includes {counts.instructions} client {counts.instructions===1?'instruction':'instructions'}</small>}</div>)}
    <div className="sf-trends" title={'All orders · 7 days ending '+end}><div><strong>7-day trend</strong><small><i/>Accepted <i/>Disputed</small></div>
      <div className="sf-bars">{days.map(d=><div key={d.date} title={d.date+' · '+d.accepted+' accepted, '+d.disputed+' disputed'}>
        <div><i style={{height:d.accepted/peak*100+'%'}}/><i style={{height:d.disputed/peak*100+'%'}}/></div>{d.date.slice(-2)}</div>)}</div>
    </div>
  </div>;
}

export default function SearchFix() {
  const [data,setData]=useState(),[selected,setSelected]=useState(''),[error,setError]=useState('');
  const [show,setShow]=useState(''),[detail,setDetail]=useState(null),[busy,setBusy]=useState(false);
  const [query,setQuery]=useState(''),[filter,setFilter]=useState(''),[limit,setLimit]=useState(50);
  const [view,setView]=useState(null),[customDate,setCustomDate]=useState('');
  const [restart,setRestart]=useState(null);
  const [commentsOrder,setCommentsOrder]=useState(null);
  const [reviewOrder,setReviewOrder]=useState(null);
  const [format,setFormat]=useState('xlsx'),[exporting,setExporting]=useState(false);
  const version=useRef(0),since=useRef();
  function accept(value) {
    since.current=value.version;
    setData(previous=>({...value,history:value.history??previous?.history}));
  }
  useEffect(()=>{
    let alive=true,scheduled;
    const refresh=async()=>{
      const ticket=++version.current;
      try {
        const value=await call('state',{id:selected,since:since.current});
        if(alive && ticket===version.current) accept(value);
      } catch(e){if(alive)setError(errorMessage(e));}
    };
    refresh();
    const unsubscribe=window.desktop.onSearchFix?.(()=>{
      clearTimeout(scheduled);scheduled=setTimeout(refresh,120);
    });
    const timer=setInterval(refresh,data?.active?2000:30000);
    return ()=>{alive=false;clearInterval(timer);clearTimeout(scheduled);unsubscribe?.();};
  },[selected,data?.active]);

  function choose(id) {
    setSelected(id);setFilter('');setQuery('');setLimit(50);setError('');
  }
  async function act(action,input={}) {
    setBusy(true);setError('');
    try {
      const next=await call(action,{id:data.current?.id,...input});
      if(next.cancelled) return;
      version.current++;
      accept(next);
      if(action==='recheck' || action==='restart' || (action==='resume' && next.current.restart)) choose(next.current.id);
      else if(action==='start'||action==='resume') {
        choose('');
        if(action==='start' && view!=='all') setView(null);
      }
    } catch(e){setError(errorMessage(e));}
    finally {setBusy(false);}
  }
  async function save(action,input) {
    const next=await call(action,input);
    version.current++;
    accept(next);setSelected('');setError('');
  }
  if (!data) return <p role="status">{error||'Opening SearchFix…'}</p>;
  const watch=data.watch||triggerDefaults, last=data.lastCheck;
  const orderView=view ?? (data.lastQueueAt ? 'queue' : 'today');
  const queueView=!selected && orderView==='queue';
  const run=data.current;
  const orders=run?.orders||[];
  const done=orders.filter(o=>o.ready||o.status==='SKIPPED').length;
  const active=data.active && data.active===run?.id;
  const current=orders[run?.current];
  // All orders keeps the last completed result on disk. Show live progress
  // in its place while a manual restart or scheduled recheck is active.
  const live=active ? new Map(orders.filter(row=>row.linked && (run.restart || row.reviewRetryId || row.newRequest)).map(row=>[row.id.toLowerCase(),row])) : null;
  const rows=selected || !data.history ? orders : live ?
    data.history.map(row=>(row.linked && live.get(row.id.toLowerCase()))||row) : data.history;
  const restartDisabled=busy || !!data.active || !data.hasKey || !data.connected;
  const restartOne=order=>setRestart({single:true,rows:[order]});
  const wantedDate=selected || queueView || orderView==='all' ? '' :
    orderView==='yesterday' ? previousDay(data.today) : orderView==='custom' ? customDate || data.today : data.today;
  const matches=rows.map((order,index)=>({...order,index:order.index??index,runId:order.runId||run?.id,
      status:active && run.current===(order.index??index) && (!order.runId||order.runId===run.id)?'ACTIVE':order.status}))
    .filter(o=>queueView ? o.presence==='active' : !wantedDate || firstDay(o)===wantedDate)
    .filter(o=>(!filter||filter===o.status)&&[o.orderNumber,o.county,o.state,o.reason,o.arrivalTime,...(o.categories||[]).map(title)].join(' ').toLowerCase().includes(query.toLowerCase().trim()))
    .sort((a,b)=>Number(b.presence==='active')-Number(a.presence==='active') ||
      Number(b.status==='ACTIVE')-Number(a.status==='ACTIVE') || b.firstSeen-a.firstSeen);
  const counts=totals(matches), issues=findings(matches);
  const latest=new Set(data.history?.map(o=>o.runId+'-'+o.index));
  async function review({status,reason}) {
    const {runId,index,id,reviewCount=0}=reviewOrder;
    const next=await call('review',{id:runId,index,orderId:id,reviewCount,status,reason,selected});
    version.current++;
    accept(next);setReviewOrder(null);
  }
  async function download() {
    setExporting(true);setError('');
    try {
      const period=selected?'run-'+selected:queueView?'active-queue':wantedDate||'all-dates';
      const blob=await exportReport(matches,format,call,period);
      saveBlob(blob,'SearchFix-'+period+'.'+format);
    } catch(e){setError('Export failed. '+errorMessage(e));}
    finally {setExporting(false);}
  }
  const saved=matches.filter(o=>o.ready && o.linked!==false);
  async function inspect(order) {
    try {setDetail({order,result:await call('details',{id:order.runId,index:order.index})});}
    catch(e){setError(errorMessage(e));}
  }
  return <div className="sf">
    <div className="sf-line sf-heading"><div><h1>SearchFix</h1><p>Checks new orders and new client requests. Retries active Needs review orders once.</p></div>
      <div className="sf-actions">
        {window.desktop?.openWorkerSample&&<button type="button" className="secondary"
          onClick={()=>window.desktop.openWorkerSample().catch(err=>setError(err.message))}>{window.desktop.sharedTestBuild?'Shared orders':'Shared Worker sample'}</button>}
        <button className="secondary" disabled={!!data.active||!data.connected} onClick={()=>setShow('key')}><KeyRound size={16}/>{data.hasKey?'Gemini settings':'Add Gemini key'}</button>
        {data.active ? active?<button className="secondary" disabled={busy||data.stopping||run.state==='paused'} onClick={()=>act('pause')}><Pause size={16}/>{data.stopping?'Pausing…':'Pause'}</button>:
          <button className="primary" onClick={()=>choose("")}>View active run</button>:
          <>{run?.state==='paused'&&<button className="secondary" disabled={busy||!data.hasKey||!data.connected} onClick={()=>act('resume',{useLocalReport:!!run.localReport})}>Resume</button>}
          <button className="secondary" disabled={restartDisabled} onClick={()=>setRestart({rows:saved,filtered:!!(selected||filter||query.trim()||['yesterday','custom'].includes(orderView))})}>
            <RotateCcw size={16}/>Restart analysis</button>
          <button className="primary" disabled={busy||!data.connected} onClick={()=>act('start')}><Play size={16}/>{data.hasKey?'Start analysis':'Check now'}</button></>}
      </div>
    </div>
    <div className="sf-line sf-monitor">
      <div className="sf-actions">
        <button className="secondary sf-trigger-btn" aria-label="Auto trigger" disabled={!data.connected} onClick={()=>setShow('trigger')}>
          <Clock3 size={16}/>Auto trigger <span>{watch.enabled&&!watch.blocked?'Every '+watch.minutes+' min':'Paused'}</span>
        </button>
        <small>Chrome starts minimized</small>
      </div>
      <div className="sf-actions">
        {last&&<small title={stamp(last.at)+' IST'}>Last check {stamp(last.at)} IST · {last.total} found · <b>{last.added} new</b>
          {!!last.updated && <> · {last.updated} updated</>}</small>}
        {(data.active||watch.nextCheck)&&<small>{data.active?'· In progress':'Next check '+clock(watch.nextCheck)+' IST'}</small>}
      </div>
    </div>
    {(error||(data.warning&&run?.message!==data.warning))&&
      <div className="notice error" role="alert">{error||data.warning}</div>}
    {!data.connected&&<div className="notice warning">Add your TitleVision login to start. <button className="secondary" onClick={()=>window.dispatchEvent(new Event('datatrace:settings'))}>Connections &amp; settings</button></div>}
    {data.connected&&!data.hasKey&&<div className="notice warning">Checks work without Gemini. Add a key once to analyze new orders automatically.</div>}
    <div className="sf-line">
      <div className="sf-actions">
        <h2>Order view <small>· IST</small></h2>
        <select aria-label="Filter SearchFix orders" value={selected?'run':orderView} onChange={e=>{
          if(selected) choose('');
          setView(e.target.value);setLimit(50);
        }}>
          {selected&&<option value="run">Selected run</option>}
          <option value="queue" disabled={!data.lastQueueAt}>Active in TitleVision</option>
          <option value="today">Today</option><option value="yesterday">Yesterday</option>
          <option value="custom">Choose date…</option><option value="all">All dates</option>
        </select>
        {!selected&&orderView==='custom'?<input type="date" aria-label="Choose first seen date" max={data.today} value={customDate||data.today}
          onChange={e=>{setCustomDate(e.target.value);setLimit(50);}}/>:
          <small>{wantedDate?'First seen '+wantedDate:''}</small>}
        <small>{['ignored','pending','skipped'].filter(key=>counts[key]).map(key=>counts[key]+' '+key).join(' · ')}</small>
      </div>
      <div className="sf-actions">
        <select aria-label="Export format" value={format} onChange={e=>setFormat(e.target.value)} disabled={exporting}>
          <option value="xlsx">Excel (.xlsx)</option><option value="docx">Word (.docx)</option><option value="txt">Text (.txt)</option>
        </select>
        <button className="secondary" disabled={exporting||!matches.length} onClick={download} title="Save a summary, matching orders and error findings">
          <Download size={16}/>{exporting?'Exporting…':'Export ('+matches.length+')'}</button>
      </div>
    </div>
    <Totals data={data} counts={counts} end={wantedDate||data.today}/>
    <section className="sf-panel">
      <div className="sf-line sf-pad">
        <h2>{selected?'Analysis queue':queueView?'Active orders':'All orders'} <small>({matches.length})</small></h2>
        <div className="sf-history"><History size={16}/>Run history
          <select aria-label="Run history" value={selected} onChange={e=>choose(e.target.value)}>
            <option value="">All orders</option>{data.runs.filter(r=>r.count||r.restart||r.state==='paused').map(r=><option key={r.id} value={r.id}>{r.restart?'Restart · ':''}{stamp(r.created)} IST · {r.count} {r.count===1?'order':'orders'}</option>)}
          </select>
        </div>
      </div>
      {run?<div className={'sf-progress '+(run.state==='paused'||run.analysisWaiting?'sf-warn':'')} role="status">
        <div className="sf-line"><strong>{active&&run.state==='running'?<Activity size={17}/>:run.state==='paused'||run.analysisWaiting?<CircleAlert size={17}/>:<CheckCircle2 size={17}/>}
          {run.restart?'Manual restart · ':''}{current?current.orderNumber+' · ':''}{run.message}{run.until&&active?' · '+Math.max(0,Math.ceil((run.until-Date.now())/1000))+'s':''}</strong>
          <b>{!orders.length && run.state==='complete' && run.scan ? run.scan.total+' found' : done+' of '+orders.length+' processed'}</b></div>
        {!!orders.length&&<progress value={done} max={orders.length}/>}
        <small>Started {stamp(run.created)} IST · {active?'Leave the SearchFix Chrome window open while the run finishes.':
          run.state==='paused' && !done?'No orders processed in this run.'+(!selected && rows.some(row=>row.ready)?' Saved results below are from earlier runs.':''):
          run.finished?'Finished '+stamp(run.finished)+' IST':'Progress saved on this computer.'}</small>
        {active&&run.releasePending&&<div className="sf-actions">
          <button className="secondary" disabled={busy} onClick={()=>act('release',{action:'retry'})}>Retry Save and Close</button>
          <button className="secondary" disabled={busy} onClick={()=>{if(window.confirm('Has the team confirmed the lock is released in TitleVision? Only continue after verifying.'))act('release',{action:'confirmed'});}}>I verified release</button>
        </div>}
      </div>:<div className="sf-empty"><FileSearch size={34}/><h3>{last?'No new orders':'Ready for the first scan'}</h3><p>{watch.enabled?'Automatic checks are on. ':''}SearchFix checks the active queue and skips completed orders.</p></div>}
      {!!rows.length&&<>
        <div className="sf-actions sf-pad"><div className="sf-search"><Search size={16}/><input type="search" aria-label="Search orders" placeholder="Find an order, county or issue" value={query} onChange={e=>{setQuery(e.target.value);setLimit(50);}}/></div>
          <select aria-label="Filter by status" value={filter} onChange={e=>setFilter(e.target.value)}><option value="">All statuses</option>{Object.entries(labels).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></div>
        <table aria-label="SearchFix orders"><thead><tr><th>Order number</th><th>Arrival</th><th>County / State</th><th>Status</th><th className="sf-comments-heading">Comments</th><th>Assessment</th><th aria-label="Restart order"/></tr></thead>
          <tbody>{matches.slice(0,limit).map(o=><tr key={o.runId+'-'+o.index} className={o.status==='ACTIVE'?'sf-now':''} onClick={o.ready?()=>inspect(o):undefined}>
            <td>{o.ready?<button type="button" className="sf-order-details" title="View order details" aria-haspopup="dialog"
              onClick={e=>{e.stopPropagation();inspect(o);}}>
              <span>{o.orderNumber}</span><Eye size={15} aria-hidden="true"/>
            </button>:o.orderNumber}
              {o.presence&&<small className={'sf-presence '+o.presence}>{queueLabels[o.presence]}</small>}
              {o.firstSeen&&<small className="sf-arrival">First seen {stamp(o.firstSeen)} IST</small>}</td>
            <td>{o.arrivalTime || '—'}<small className="sf-arrival">TitleVision</small></td>
            <td>{[o.county,o.state].filter(Boolean).join(', ')||'—'}</td><td><Badge status={o.status}/>
              {isClientTask(o)&&<small className="sf-arrival">Client instruction</small>}
              {o.ready&&(!selected||latest.has(o.runId+'-'+o.index))&&
                <button className="sf-edit" aria-label={'Edit status for '+o.orderNumber} onClick={e=>{e.stopPropagation();setReviewOrder(o);}}>
                  <Pencil size={12}/>{o.review?'Reviewed':'Edit'}</button>}</td>
            <td className="sf-comments">
              {o.commentCount>0||o.commentsIncomplete||o.ready&&o.commentCount===undefined?
                <button aria-label={'View comments for '+o.orderNumber} onClick={e=>{e.stopPropagation();setCommentsOrder(o);}}>
                  {o.commentPreview&&<span>{o.commentPreview}{o.commentPreview.length===240?'…':''}</span>}
                  <small>{o.commentCount===undefined?'View saved comment':o.commentCount+' '+(o.commentCount===1?'comment':'comments')}{o.commentsIncomplete?' · Partial':''}</small>
                </button>:
                <small>{o.commentCount===0?'No comments':'Not captured'}</small>}
            </td>
            <td className="sf-assessment"><span title={o.review?.reason||o.reason}>{o.review?(o.review.reason||'Status set by manual review.'):
              o.reason||(o.status==='ACTIVE'?run.message:o.ready?o.categories?.map(title).join(', ')||'Open assessment':'Awaiting analysis')}</span>
              {!o.ready&&!!o.modelStages?.length&&<small className="sf-arrival">Saved {o.modelStages.at(-1).stage.toLowerCase()} · {o.modelStages.at(-1).model}</small>}
              {o.ready&&o.finished&&<small className="sf-arrival">Saved {stamp(o.review?.at||o.finished)} IST</small>}</td>
            <td>{o.ready&&<button className="sf-again" disabled={restartDisabled||o.linked===false} title={o.linked===false?'No saved link. Restart active orders instead.':'Restart this order'} aria-label={'Restart '+o.orderNumber}
              onClick={e=>{e.stopPropagation();restartOne(o);}}><RotateCcw size={16}/></button>}</td></tr>)}</tbody></table>
        {matches.length>limit&&<button className="secondary sf-more" onClick={()=>setLimit(limit+50)}>Show more ({matches.length-limit})</button>}
      </>}
      {!matches.length&&(queueView||!!rows.length)&&<p className="sf-pad">
        {queueView&&!filter&&!query.trim()?'No active SearchFix orders in the last queue check.':'No orders match the filters.'}
      </p>}
    </section>
    <section className="sf-panel sf-findings">
      <div className="sf-pad"><h2>Error findings</h2>
        <small>Each order counts once per issue type, grouped by final order status. Ignored and pending orders are excluded.</small></div>
      {issues.length?<table aria-label="Error findings">
        <thead><tr><th>Issue type</th><th>Orders</th><th>Accepted</th><th>Disputed</th><th>Needs review</th></tr></thead>
        <tbody>{issues.map(item=><tr key={item.category}><td>{title(item.category)}</td><td><strong>{item.total}</strong></td>
          <td>{item.accepted}</td><td>{item.disputed}</td><td>{item.review}</td></tr>)}</tbody>
      </table>:<p className="sf-pad">No categorized findings for these orders.</p>}
    </section>
    <small>Analysis sends comments and selected documents to Google. Use an approved project. SearchFix uses Save and Close for unchanged Typing Assistant forms it opens.</small>
    {reviewOrder&&<Review order={reviewOrder} save={review} close={()=>setReviewOrder(null)}/>}
    {commentsOrder&&<Comments order={commentsOrder} close={()=>setCommentsOrder(null)}/>}
    {show==='key'&&<Settings data={data} close={()=>setShow('')} save={input=>save('save',input)}/>}
    {show==='trigger'&&<Trigger watch={watch} close={()=>setShow('')} save={input=>save('watch',input)}/>}
    {restart&&<Restart selection={restart} close={()=>setRestart(null)} disabled={restartDisabled}
      confirm={input=>{setRestart(null);setDetail(null);act('restart',input);}}/>}
    {detail&&!restart&&<Assessment detail={detail} close={()=>setDetail(null)} restart={()=>restartOne(detail.order)} disabled={restartDisabled||detail.order.linked===false}
      retry={detail.order.linked!==false && detail.order.status==='REVIEW_REQUIRED' && detail.result.status==='REVIEW_REQUIRED' && data.hasKey && data.connected && !data.active && !busy &&
      data.history?.some(row=>row.runId===detail.order.runId && row.index===detail.order.index)?
        useLocalReport=>{setDetail(null);act('recheck',{id:detail.order.runId,index:detail.order.index,useLocalReport});}:null}/>}
  </div>;
}
