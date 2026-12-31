import React, {useEffect, useRef, useState} from 'react';
import {ArrowDown, ArrowUp, ArrowUpDown, CalendarDays, CheckCircle2, ChevronLeft, ChevronRight,
  CircleX, Clock3, Download, Hourglass, Layers, LoaderCircle, MessageSquareText, RefreshCw, Search,
  TriangleAlert, X} from 'lucide-react';
import {api} from './workspaceUtils';
import {latestOrders} from '../../../desktop/aiven/latest.mjs';
import {dateLabel, easternDay, exportCycles, periodDates, periods, portalDate, portalTime, remaining, sortedCycles} from './clarificationReport';
import './clarificationOrders.css';

const endpoint = '/api/desktop/clarifications';
const localTime = new Intl.DateTimeFormat('en-IN', {
  timeZone:'Asia/Kolkata', day:'numeric', month:'short', hour:'numeric', minute:'2-digit', second:'2-digit', hour12:true
});
const intervals = [5,10,15,30,60];
const pageSize = 50;
const cards = [
  ['all','Total Clarifications','Requests and unique orders',Layers,()=>true],
  ['within','Within SLA','Received within SLA',CheckCircle2,r=>r.receiptStatus==='SLA Positive'],
  ['outside','Outside SLA','Received after SLA',CircleX,r=>r.receiptStatus==='SLA Negative'],
  ['waiting','Waiting for Clarification','Response pending',Hourglass,r=>r.waiting],
  ['missed','Missed SLA','Received within SLA but completed after SLA',TriangleAlert,r=>r.missed],
  ['completed','Completed Within SLA','Received and completed within SLA',CheckCircle2,r=>r.completedWithin]
];
const unique = list => new Set(list.map(r=>r.number.trim().toLowerCase())).size;
const isCompleted = row => row.received != null && row.completed != null;

function ProcessTimer({data}) {
  const [now,setNow] = useState(Date.now);
  useEffect(()=>{
    if (!data.running) return;
    setNow(Date.now());
    const timer=setInterval(()=>setNow(Date.now()),1000);
    return ()=>clearInterval(timer);
  },[data.running,data.started]);
  const ms=data.running?now-data.started:data.duration;
  const seconds=Math.max(0,Math.floor(ms/1000));
  const clock=[Math.floor(seconds/3600),Math.floor(seconds/60)%60,seconds%60]
    .map(value=>String(value).padStart(2,'0')).join(':');
  return <span className="cl-duration">{data.running?'Elapsed time':'Last run time'}
    <strong role="timer">{Number.isFinite(ms)?clock:'—'}</strong>
    {data.automatic!=null && (data.automatic?'Automatic':'Manual')}</span>;
}

const activeQueue = 'Active Queue';

export function Period({period,range,apply,activeCount}) {
  const [draft,setDraft]=useState(null);
  const [from,to]=range;
  return <div className="cl-period">
    <strong><CalendarDays size={18}/>Clarification Data Period</strong>
    <div className="cl-choices">
      <button type="button" aria-pressed={!draft && period===activeQueue}
        title="All active clarification orders from the last successful check, across all dates"
        onClick={()=>{setDraft(null);apply(activeQueue);}}>Active Queue ({activeCount})</button>
      {periods.map(name=><button key={name} type="button" aria-pressed={draft?name==='Custom Date':period===name}
        onClick={()=>{
          if(name==='Custom Date') setDraft(range);
          else {setDraft(null);apply(name);}
        }}>{name}</button>)}
      {!draft && period!==activeQueue && <button type="button" className="cl-date-label" onClick={()=>setDraft(range)}>
        <CalendarDays size={15}/>{dateLabel(from)}{from!==to && ' – '+dateLabel(to)}</button>}
    </div>
    {draft && <form className="cl-custom" onSubmit={event=>{
      event.preventDefault();
      apply('Custom Date',draft);
      setDraft(null);
    }}>
      <label>From <input aria-label="From date" type="date" required value={draft[0]}
        onChange={e=>setDraft([e.target.value,draft[1]])}/></label>
      <label>To <input aria-label="To date" type="date" min={draft[0]} required value={draft[1]}
        onChange={e=>setDraft([draft[0],e.target.value])}/></label>
      <button type="submit" className="primary">Apply</button>
      <button type="button" className="secondary" onClick={()=>setDraft(null)}>Cancel</button>
    </form>}
  </div>;
}

function AivenAccess({enabled,teamID,busy}) {
  const [team,setTeam]=useState({});
  const [working,setWorking]=useState(false);
  const [confirm,setConfirm]=useState(null);
  async function request(action,member){
    setWorking(true);
    try{
      const result=await window.desktop.aiven(action,undefined,member);
      if(result.error)setTeam(prev=>({...prev,error:result.error}));
      else {setTeam(result);setConfirm(null);}
    }catch{setTeam(prev=>({...prev,error:'Could not load Aiven access. Please retry.'}));}
    finally{setWorking(false);}
  }
  useEffect(()=>{if(enabled)request('members');},[enabled]);
  const disabled=busy||working;
  const id=teamID||team.teamID;
  if(enabled && !team.members && !team.error)return null;
  return <div className="cl-team">
    {!enabled && !id && <button className="secondary" disabled={disabled} onClick={()=>request('teamID')}>Show team ID</button>}
    {id && <label>Public team ID <input readOnly value={id} onFocus={e=>e.target.select()}/></label>}
    {!enabled && <small>Send your public team ID to your administrator for approval. Keep your password private.</small>}
    {team.error && <span role="alert">{team.error}</span>}
    {enabled && (team.members || team.error) && <details>
      <summary>Manage team access</summary>
      <p>Verify the employee’s name and public team ID. Approval lets this Windows profile view shared orders and sync clarifications.</p>
      <form onSubmit={e=>{
        e.preventDefault();
        const {label,publicID}=e.currentTarget.elements;
        const id=publicID.value.trim().toLowerCase();
        const existing=team.members?.find(p=>p.id===id);
        if(existing)return setTeam(prev=>({...prev,error:'This ID is already listed. Check the matching profile below.'}));
        setConfirm({action:'approve',id,label:label.value.trim()});
      }}>
        <label>Employee name <input name="label" required maxLength={80} pattern=".*\S.*" disabled={disabled}/></label>
        <label>Public team ID <input name="publicID" required pattern="[A-Fa-f0-9]{64}" disabled={disabled}/></label>
        <button className="primary" disabled={disabled}>Add user</button>
        <button type="button" className="text-button" disabled={disabled} onClick={()=>request('members')}>Refresh list</button>
      </form>
      {team.members?.map(person=><div className="cl-member" key={person.id}>
        <span>{person.label} · {person.role} · {person.access}</span>
        <code>{person.id}</code>
        {person.access!=='approved' && <button disabled={disabled} className="secondary"
          onClick={()=>setConfirm({...person,action:'approve'})}>Approve</button>}
        {person.canRevoke && <button disabled={disabled} className="text-button"
          onClick={()=>setConfirm({...person,action:'revoke'})}>Revoke access</button>}
      </div>)}
      {confirm && <div className="cl-member" role="group" aria-label="Confirm team access">
        <strong>{confirm.action==='approve'?'Approve':'Revoke access for'} {confirm.label}?</strong>
        <code>{confirm.id}</code>
        <button className="primary" disabled={disabled} onClick={()=>request(confirm.action,{id:confirm.id,label:confirm.label})}>
          {confirm.action==='approve'?'Confirm approval':'Confirm revocation'}</button>
        <button className="secondary" disabled={disabled} onClick={()=>setConfirm(null)}>Cancel</button>
      </div>}
    </details>}
  </div>;
}

function AivenSync({data}) {
  const [state,setState]=useState({});
  const [editing,setEditing]=useState(false);
  const [pending,setPending]=useState(false);
  useEffect(()=>{
    if(pending)return;
    let active=true,timer;
    async function refresh(){
      try{
        const next=await window.desktop.aiven('status');
        if(!active)return;
        setState(next);
        if(next.busy)timer=setTimeout(refresh,1000);
      }catch{if(active)setState({error:'Could not read Aiven sync status.'});}
    }
    refresh();
    return ()=>{active=false;clearTimeout(timer);};
  },[pending,data.last,data.running]);
  async function change(action,password){
    setPending(true);
    try{
      const next=await window.desktop.aiven(action,password);
      setState(next);
      if(!next.error)setEditing(false);
    }catch{setState(previous=>({...previous,error:'Could not update Aiven sync. Please try again.'}));}
    finally{setPending(false);}
  }
  const busy=pending || state.busy || data.running;
  return <div className="cl-aiven">
    <span role="status">{pending?'Connecting to Aiven…':state.busy?'Syncing to Aiven…':state.enabled?
      <>Aiven sync on · After Check now{state.last && <> · {state.count} {state.count===1?'order':'orders'} in Aiven · {localTime.format(state.last)} IST</>}</>:
      'Aiven sync off'}</span>
    {state.error && <span role="alert">{state.error}</span>}
    {state.pending && state.error && state.pending===data.last && !data.error &&
      <button className="text-button" disabled={busy} onClick={()=>change('retry')}>Retry sync</button>}
    {!editing && <button className="text-button" disabled={busy || !data.available} onClick={()=>setEditing(true)}>
      {state.enabled?'Manage sync':'Connect Aiven'}</button>}
    {editing && <form autoComplete="off" onSubmit={event=>{
      event.preventDefault();
      const field=event.currentTarget.elements.password;
      change('connect',field.value);
      field.value='';
    }}>
      <label>tv_live_worker password <input type="password" name="password" maxLength={1024} required disabled={busy}/></label>
      <button className="primary" disabled={busy}>Enable sync</button>
      <button type="button" className="text-button" disabled={busy} onClick={()=>setEditing(false)}>Cancel</button>
      {state.enabled && <button type="button" className="text-button" disabled={busy} onClick={()=>change('disconnect')}>Disconnect</button>}
      <small>Saved with Windows encryption for this login. Each successful manual check merges your latest clarifications with the team’s orders.</small>
    </form>}
    {editing && <AivenAccess enabled={!!state.enabled} teamID={state.teamID} busy={busy}/>}
  </div>;
}

export function Controls({data,update,config,setConfig,dirty,pending,children,readOnly=false,controlsLabel='Clarification controls',sync=false}) {
  const [editingMinutes,setEditingMinutes]=useState(false);
  const custom=config.mode==='interval' && (editingMinutes || !intervals.includes(config.minutes));
  const selected=config.mode==='interval'?(custom?'custom':String(config.minutes)):config.mode;
  function choose(value) {
    setEditingMinutes(value==='custom');
    if(value==='daily') setConfig({...config,mode:'daily',times:config.times.filter(Boolean).length?config.times.filter(Boolean):['09:00']});
    else if(value==='custom') setConfig({...config,mode:'interval',minutes:Number(config.minutes)||10});
    else update({...data.config,mode:value==='off'?'off':'interval',minutes:Number(value)||data.config.minutes});
  }
  const change=patch=>setConfig({...config,...patch});
  const busy=pending || data.running;
  return <section className="cl-controls" aria-label={controlsLabel}>
    <div className="cl-top">
      <label className="cl-interval"><strong><Clock3 size={18}/>Automatic Check Interval</strong>
        <select disabled={busy || readOnly} aria-label="Automatic Check Interval" value={selected} onChange={e=>choose(e.target.value)}>
          <option value="off">Off</option>
          {intervals.map(n=><option key={n} value={n}>{n} Minutes</option>)}
          <option value="custom">Custom interval</option><option value="daily">Daily times (IST)</option>
        </select>
      </label>
      {children}
      <div className="cl-schedule" role="status">
        Last Successful Check<strong>{data.last?localTime.format(data.last)+' IST':'None yet'}</strong>
        Next Check<strong>{!data.due?'Off':!data.available?(data.offline?'Offline':'Waiting for login'):data.due<=Date.now()?'Pending':localTime.format(data.due)+' IST'}</strong>
      </div>
    </div>
    <form onSubmit={event=>{
      event.preventDefault();
      setEditingMinutes(false);
      update({...config,minutes:Number(config.minutes)||10});
    }}>
      <fieldset disabled={busy || readOnly} className="cl-actions">
        <button type="button" role="switch" aria-checked={config.headless} aria-label="Headless" title="Hide the browser during checks"
          onClick={()=>dirty?change({headless:!config.headless}):update({...config,headless:!config.headless})}>
          <span aria-hidden="true"/>Headless {config.headless?'on':'off'}</button>
        {custom && <label>Minutes <input type="number" min="1" max="1440" step="1" required
          value={config.minutes} onChange={e=>change({minutes:e.target.value})}/></label>}
        {config.mode==='daily' && <>
          {config.times.map((time,i)=><div className="inline" key={i}>
            <input aria-label={'Check time '+(i+1)+' IST'} type="time" value={time} required
              onChange={e=>change({times:config.times.map((t,j)=>j===i?e.target.value:t)})}/>
            {config.times.length>1 && <button type="button" aria-label={'Remove time '+(i+1)}
              onClick={()=>change({times:config.times.filter((_,j)=>j!==i)})}><X size={15}/></button>}
          </div>)}
          <button type="button" className="secondary" onClick={()=>change({times:[...config.times,'']})}>Add time</button>
        </>}
        {dirty && <><button type="submit" className="primary">Save settings</button>
          <button className="secondary" type="button" onClick={()=>{setConfig(null);setEditingMinutes(false);}}>Cancel changes</button></>}
      </fieldset>
      <ProcessTimer data={data}/>
      <button type="button" className="primary" disabled={!data.available || busy || !!dirty}
        onClick={()=>update({action:'check'})}>
        {data.running?<LoaderCircle className="spin" size={16}/>:<RefreshCw size={16}/>}
        {data.running?'Checking…':'Check now'}
      </button>
    </form>
    {sync && <AivenSync data={data}/>}
  </section>;
}

function Stamp({value}) {
  return value?<>{portalDate.format(value)}<br/>{portalTime.format(value)}</>:'—';
}

function Badge({value,positive}) {
  return value?<span className="cl-badge" data-tone={positive?'positive':'negative'}>{value}</span>:'—';
}

function Comment({label,note}) {
  return <div className="cl-comment">
    <strong>{label}</strong>
    {note ? <>
      <span>{note.timestamp}{note.user && ' · '+note.user}</span>
      <p>{note.text}</p>
    </> : <span>Comment unavailable in this check.</span>}
  </div>;
}

function Cycle({row}) {
  const [expanded,setExpanded]=useState(false);
  return <>
    <tr>
      <td><button type="button" className="cl-order" aria-expanded={expanded} onClick={()=>setExpanded(!expanded)}
          title="View clarification details"><ChevronRight size={14}/>{row.number}</button>
        <div>{row.product}</div>{row.issue && <small className="cl-review">{row.cancelled?'Cancelled':'Needs review'}</small>}
        {row.waiting && row.active===false && <small className="cl-review">Outside active queue</small>}</td>
      {['arrival','sla','out','received'].map(key=><td key={key}><Stamp value={row[key]}/></td>)}
      <td><Badge value={row.remainingMs==null?null:remaining(row.remainingMs)} positive={row.remainingMs>=0}/></td>
      <td><Stamp value={row.completed}/></td>
      <td>{row.waiting?<span className="cl-badge" data-tone="waiting">Waiting for Clarification</span>:
        <Badge value={row.receiptStatus} positive={row.receiptStatus==='SLA Positive'}/>}</td>
      <td><Badge value={row.completionStatus} positive={row.completionStatus==='SLA Positive'}/></td>
    </tr>
    {expanded && <tr className="cl-detail"><td colSpan={9}>
      <strong>{row.reason}</strong>
      {row.issue && <div className="cl-review">{row.issue}</div>}
      {row.firstComment && <Comment label="Out Time · Clarification Sent" note={row.firstComment}/>}
      {row.received != null && <Comment label="In Time · Clarification Received" note={row.replyComment}/>}
    </td></tr>}
  </>;
}

export function Results({rows:history,range,checked,queue,sample=false}) {
  const rows=latestOrders(history);
  const [from,to]=range;
  const [filter,setFilter]=useState('all');
  const [search,setSearch]=useState('');
  const [reason,setReason]=useState('');
  const [page,setPage]=useState(0);
  const [sort,setSort]=useState({key:'remainingMs',ascending:true});
  const [includeCompleted,setIncludeCompleted]=useState(false);
  const query=search.trim().toLowerCase();
  const undated=queue?[]:rows.filter(row=>!row.out);
  const scoped=rows.filter(row=>{
    if (queue) return row.active;
    if (!row.out) return false;
    const day=easternDay(row.out);
    return from<=day && day<=to;
  });
  const matching=scoped.filter(row=>(!reason || row.reason===reason) &&
    [row.number,row.product,row.reason,row.firstComment?.user,row.firstComment?.text,
      row.replyComment?.user,row.replyComment?.text]
      .some(text=>text?.toLowerCase().includes(query))
  );
  const card=cards.find(([name])=>name===filter);
  const reviews=matching.filter(row=>row.issue);
  // Keep the period totals intact. Both completion cards explicitly request finished cycles.
  const completionCard=filter==='completed' || filter==='missed';
  const showCompleted=includeCompleted || completionCard;
  const filtered=filter==='review'?reviews:matching.filter(card?card[4]:row=>row.runGroup===filter);
  const visible=sortedCycles(showCompleted?filtered:filtered.filter(row=>!isCompleted(row)),sort);
  const hidden=filtered.length-visible.length;
  const current=Math.min(page,Math.max(0,Math.ceil(visible.length/pageSize)-1));
  const display=visible.slice(current*pageSize,(current+1)*pageSize);
  function select(name) {setFilter(name===filter?'all':name);setPage(0);}
  function heading(key,name,label) {
    const active=sort.key===key;
    const Icon=!active?ArrowUpDown:sort.ascending?ArrowUp:ArrowDown;
    return <th aria-sort={!active?'none':sort.ascending?'ascending':'descending'}>
      <button type="button" onClick={()=>{setSort({key,ascending:!active || !sort.ascending});setPage(0);}}>
        {name}<Icon size={14}/></button>{label && <small>{label}</small>}</th>;
  }
  return <>
    <div className="cl-cards" role="group" aria-label="Filter clarification cycles">
      {cards.map(([name,title,subtitle,Icon,predicate])=>{
        const count=matching.filter(predicate).length;
        const orders=name==='all'?unique(matching):0;
        const detail=name==='all'?orders+' unique order'+(orders===1?'':'s'):subtitle;
        return <button type="button" key={name} data-card={name} aria-pressed={filter===name}
          title={subtitle} aria-description={detail} aria-label={title+' '+count} onClick={()=>select(name)}>
          <Icon size={19}/><strong>{title}{name==='all' && <small>{detail}</small>}</strong><b>{count}</b>
        </button>;
      })}
    </div>
    <section className="cl-history">
      <div className="cl-list-head">
        <h1>Clarification Orders ({unique(visible)})</h1>
        <label className="cl-include-completed">
          <input type="checkbox" checked={showCompleted} onChange={e=>{
            setIncludeCompleted(e.target.checked);
            if (completionCard) setFilter('all');
            setPage(0);
          }}/>
          Include Completed Files
        </label>
        <div className="cl-search"><Search size={17}/>
          <input type="search" aria-label="Search clarifications" placeholder="Search by Order No., Product or Reason"
            value={search} onChange={e=>{setSearch(e.target.value);setPage(0);}}/></div>
        <button type="button" className="secondary" disabled={!visible.length}
          onClick={()=>exportCycles(visible,from,to,queue)}><Download size={16}/>Export</button>
      </div>
      <div className="cl-meta">
        <span>Latest clarification per order{hidden>0 && ' · '+hidden+' completed hidden'} · {queue?'Active across all dates':'Filtered by Out Time'} · US Eastern time</span>
        {queue && ['Workflow Suspended','Task Suspended - Cannot Complete Order','Blocked'].map(name=>{
          const count=unique(scoped.filter(row=>row.reason===name));
          return (count>0 || name===reason) && <button key={name} type="button" title={name}
            aria-pressed={reason===name} onClick={()=>{setReason(reason===name?'':name);setFilter('all');setSearch('');setPage(0);}}>
            {name.split(' - ')[0]} {count}</button>;
        })}
        {['new','existing'].map(group=><button type="button" key={group}
          aria-pressed={filter===group} onClick={()=>select(group)}
          title="Active orders compared with the previous successful check">
          {group==='new'?'New':'Existing'} {unique(matching.filter(row=>row.runGroup===group))}</button>)}
        {(reviews.length>0 || filter==='review') && <button type="button" aria-pressed={filter==='review'}
          onClick={()=>select('review')} title="Open an order to see the data issue">Needs review {reviews.length}</button>}
        {(filter!=='all'||reason||query) && <button type="button" onClick={()=>{select('all');setReason('');setSearch('');}}>Clear filter <X size={13}/></button>}
      </div>
      {display.length?<div className="cl-scroll" tabIndex={0}>
        <table aria-label="Clarification orders">
          <thead><tr>
            {heading('number','Order / Product')}
            {heading('arrival','Arrival Time')}
            {heading('sla','SLA / NB')}
            {heading('out','Out Time','(Clarification Sent)')}
            <th>In Time<small>(Clarification Received)</small></th>
            {heading('remainingMs','SLA Remaining','(at Receipt)')}
            <th>Completed Time</th>
            <th>SLA Status<small>(at Receipt)</small></th>
            <th>SLA Status<small>(at Completion)</small></th>
          </tr></thead>
          <tbody>{display.map((row,i)=><Cycle key={[row.number,row.product,row.arrival,row.cycleId||row.out,i].join('|')} row={row}/>)}</tbody>
        </table>
      </div>:<div className="cl-empty"><MessageSquareText size={27}/>
        <strong>{!rows.length && !checked?'Ready for your first check':'No matching clarifications'}</strong>
        {hidden>0?'Select Include Completed Files to see completed clarifications.':
          sample?'The sample order is complete. Select a date range that includes the previous seven days.':
          rows.length>0?'Try a wider date range or clear the filters.':'Choose Check now to read the TitleVision queue.'}
      </div>}
      {visible.length>pageSize && <div className="cl-pages">
        <button className="icon-button" aria-label="Previous page" disabled={!current} onClick={()=>setPage(current-1)}><ChevronLeft size={16}/></button>
        {current*pageSize+1}–{current*pageSize+display.length} of {visible.length}
        <button className="icon-button" aria-label="Next page" disabled={(current+1)*pageSize>=visible.length} onClick={()=>setPage(current+1)}><ChevronRight size={16}/></button>
      </div>}
    </section>
    {undated.length>0 && <details className="notice warning"><summary>{undated.length} missing Out Time · Excluded from date reports</summary>
      {undated.map((r,i)=><div key={i}>{r.number} · {r.product} · {r.issue}</div>)}</details>}
  </>;
}

export default function ClarificationOrders({desktop}) {
  const [data,setData] = useState(null);
  const [error,setError] = useState('');
  const [loadError,setLoadError] = useState('');
  const [draft,setDraft] = useState(null);
  const dirty = draft && JSON.stringify(data?.config)!==JSON.stringify(draft);
  const [pending,setPending] = useState(false);
  const sequence = useRef(0);
  useEffect(()=>{
    if (!desktop || pending) return;
    let timer;
    const id = ++sequence.current;
    async function poll() {
      let delay=10000;
      try {
        const result = await api(endpoint);
        if (result.running) delay=1000;
        else if (result.due && result.available) delay=Math.min(10000,Math.max(1000,result.due-Date.now()+500));
        if (sequence.current===id) {
          setData(result);
          setLoadError('');
        }
      } catch (err) {
        if (sequence.current===id) setLoadError(err.message);
      }
      if (sequence.current===id) timer=setTimeout(poll,delay);
    }
    poll();
    return ()=>{clearTimeout(timer);sequence.current++;};
  },[desktop,pending]);
  async function update(value) {
    sequence.current++;
    setPending(true);
    setError('');
    try {
      setData(await api(endpoint,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(value)}));
      setDraft(current=>current===draft ? null : current);
    } catch (err) { setError(err.message); }
    finally { setPending(false); }
  }
  const [period,setPeriod]=useState('1 Day');
  const [custom,setCustom]=useState(null);
  const queue=period===activeQueue;
  const range=periodDates(queue?'1 Day':period,easternDay(Date.now()),custom);
  if (!desktop) return <p className="notice">Open the TV Tracker desktop app to check clarification orders in TitleVision.</p>;
  return <div className="clarification-view">
    {(error || loadError || data?.error) && <p role="alert" className="notice warning">{error || loadError || data.error}</p>}
    {data && <>
      {!data.available && <div className="notice">Save your TitleVision login to start checks. <button type="button" className="text-button"
        onClick={()=>window.dispatchEvent(new Event('datatrace:settings'))}>Open settings</button></div>}
      <Controls data={data} config={draft||data.config} dirty={dirty} update={update} pending={pending} setConfig={setDraft} sync={!!window.desktop?.aiven}>
        <Period period={period} range={range} activeCount={latestOrders(data.rows).filter(row=>row.active).length}
          apply={(name,dates)=>{setPeriod(name);setCustom(dates);}}/>
      </Controls>
      <Results key={period+range.join('/')} rows={data.rows} range={range} checked={data.last} queue={queue}/>
    </>}
  </div>;
}
