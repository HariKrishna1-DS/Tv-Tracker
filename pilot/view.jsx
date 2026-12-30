import React,{useEffect,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {Activity,ShieldCheck,Users,KeyRound,ArrowRight,RefreshCw} from 'lucide-react';
import '../gsheet_dashboard/frontend/src/tokens.css';
import {Controls,Period,Results} from '../gsheet_dashboard/frontend/src/ClarificationOrders.jsx';
import {periodDates,easternDay} from '../gsheet_dashboard/frontend/src/clarificationReport.js';
import SearchFixSample from './SearchFixSample.jsx';
import LiveSearchFix from './LiveSearchFix.jsx';
import {LiveAccess,LiveAdmin} from './LiveAccess.jsx';
import './style.css';

const {command,subscribe}=window.pilot;
const params=new URLSearchParams(location.search);
const user=params.get('user');
const paired=params.get('paired')==='1';
const owner=user==='1';
const roles={owner:'Super Admin',admin:'Admin',employee:'Employee'};
function Access({profile,act,busy}){
  const [code,setCode]=useState('');
  return <section className="access panel">
    <KeyRound size={26}/><h2>{profile?'Access '+profile.state:'Join the sample workspace'}</h2>
    <p>{profile?'Give the administrator this sample registration ID. Approval is specific to this profile.':'Request access from an administrator. Use only the dedicated test project.'}</p>
    {profile?<><code>{profile.id}</code>
      <button onClick={()=>act('refresh')} disabled={busy}><RefreshCw size={15}/>Check approval</button>
      {profile.state==='pending'&&<form onSubmit={e=>{e.preventDefault();act('activate',{code:code.trim()});}}>
        <label>One-time activation code<input value={code} onChange={e=>setCode(e.target.value)} required/></label>
        <button className="primary" disabled={busy}>Activate</button></form>}</>:
      <button className="primary" disabled={busy} onClick={()=>act('register')}>Request access <ArrowRight size={16}/></button>}
  </section>;
}

function Admin({profile,act,busy}){
  const [devices,setDevices]=useState([]),[code,setCode]=useState('');
  async function reload(){const list=await act('list');if(list)setDevices(list);}
  useEffect(()=>{reload();},[]);
  function action(row,name,label){
    return <button disabled={busy} onClick={async()=>{await act(name,{id:row.id});await reload();}}>{label}</button>;
  }
  return <section className="panel admin">
    <div className="line"><h2>Access management</h2>
      <button disabled={busy} onClick={reload}><RefreshCw size={15}/>Refresh list</button>
      <button disabled={busy} className="primary" onClick={async()=>setCode(await act('issue')||'')}><KeyRound size={15}/>Create code</button>
    </div>
    {code&&<div className="code">Single use · expires in 30 minutes <code>{code}</code><button onClick={()=>setCode('')}>Hide</button></div>}
    {devices.map(d=><div className="line member" key={d.id}>
      <div><strong>{d.label}{profile.id===d.id?' (you)':''}</strong><small>{d.id}</small></div>
      <span>{roles[d.role]} · {d.state}</span>
      {d.id!==profile.id && d.role!=='owner' && (d.role!=='admin'||profile.role==='owner')&&<>
        {d.state!=='approved'&&action(d,'approve','Approve')}
        {d.state==='pending'&&action(d,'reject','Reject')}
        {d.state==='approved'&&<>
          {profile.role==='owner'&&(d.role==='admin'?action(d,'demote','Remove admin'):action(d,'promote','Make admin'))}
          {action(d,'revoke','Revoke access')}
        </>}
      </>}
    </div>)}
  </section>;
}

function Dashboard({data,act,busy,live}) {
  const [draft,setDraft]=useState(null);
  const today=easternDay(Date.now());
  const [period,setPeriod]=useState(live?'Active Queue':'Custom Date');
  const [custom,setCustom]=useState(()=>[new Date(Date.parse(today)-7*86400000).toISOString().slice(0,10),today]);
  const queue=period==='Active Queue';
  const range=periodDates(queue?'1 Day':period,today,custom);
  const [from,to]=range;
  const readOnly=data.role==='employee';
  useEffect(()=>{if(!live)act('range',{from,to});},[from,to,live]);
  useEffect(()=>{if(readOnly)setDraft(null);},[readOnly]);
  const update=async value=>{
    if(value.action) await act('check');
    else if(await act('configure',{config:value})) setDraft(null);
  };
  const viewer=data.team&&!data.team.sharing;
  const dates=<Period period={period} range={range} activeCount={new Set(data.rows.filter(r=>r.active).map(r=>r.number)).size}
        apply={(name,dates)=>{setPeriod(name);if(dates)setCustom(dates);}}/>;
  return <div className="clarification-view">
    {data.running && !live && <div className="progress" role="status">Shared check in progress · {data.progress}%<progress max="100" value={data.progress}/></div>}
    {live&&!viewer&&!data.available&&!data.offline&&<p className="warning">Save your TitleVision login in the main Tracker settings to enable new checks.</p>}
    {viewer?<section className="cl-controls"><div className="line" style={{padding:16}}>{dates}
      <span className="push">Last check · {data.last?new Date(data.last).toLocaleString():'None yet'}</span></div></section>:
    <Controls data={data} config={draft||data.config} dirty={!!draft} pending={busy||!data.available}
      update={update} setConfig={setDraft} readOnly={readOnly}>
      {dates}
    </Controls>}
    {!data.last&&!data.rows.length?<div className="panel">{viewer?'Waiting for a successful check from the source PC.':live?'No saved queue yet. Select Check now to load TitleVision orders.':'Waiting for the first sample check.'}</div>:
      <Results sample={!live} key={period+from+to} rows={data.rows} range={range} checked={data.last} queue={queue}/>}
  </div>;
}

function App(){
  const [mode,setMode]=useState(''),[data,setData]=useState({}),[error,setError]=useState(''),[busy,setBusy]=useState(false),[admin,setAdmin]=useState(paired && owner);
  const [sf,setSf]=useState({}),[section,setSection]=useState('Clarification Orders');
  const team=mode==='Live team';
  const live=team||mode==='Live TitleVision';
  const worker=live||mode.startsWith('Local Worker')||mode==='Cloud sample';
  const search=worker&&section==='SearchFix';
  const current=search?sf:data;
  async function act(action,args){
    setBusy(true);setError('');
    try {return (await command(action,args))??true;}
    catch(e){setError(e.message.split('Error: ').at(-1));return false;}
    finally{setBusy(false);}
  }
  useEffect(()=>{
    const stop=subscribe(value=>{
      if(value.live){setData(value.queue);setSf(value.searchfix);}
      else if(value.searchfix)setSf(value.searchfix);
      else setData(value);
    });
    command('mode').then(value=>{
      setMode(value);
      if(value==='Live team'||value==='Live TitleVision'||value.startsWith('Local ')||value==='Cloud sample'||localStorage.getItem('enrolled'))act('register');
    });
    return stop;
  },[]);
  const {profile}=data;
  const allowed=profile?.state==='approved';
  const manage=allowed && (live||data.available) && profile.role!=='employee';
  const label=[live?profile?.label:user && 'User '+user, allowed?roles[profile.role]:profile?.state].filter(Boolean).join(' · ');
  const requests=profile?.members?.filter(m=>m.requested).length||0;
  useEffect(()=>{document.title='TV Tracker · '+section+(live?' · Live · ':' · Sample · ')+label;},[label,section,live]);
  useEffect(()=>{if(profile)localStorage.setItem('enrolled','1');},[profile]);
  return <>
    <header className="line"><Activity size={24}/><strong>TV Tracker</strong><span className="pill">{team?'Across computers':live?'Shared on this PC':'Sample data only'}</span>
      <span className="push">{mode}</span><strong>{label}</strong></header>
    <main>
      {worker&&allowed&&<nav className="line sample-tabs" aria-label="Sections">
        {['Clarification Orders','SearchFix'].map(name=><button key={name} aria-pressed={section===name}
          onClick={()=>{setSection(name);setError('');setAdmin(false);}}>{name}</button>)}
      </nav>}
      <div className="line title"><div><h1>{section}</h1>
        {team?<p>Latest team results · Refreshes automatically</p>:live?<p>Latest saved results from TV Tracker · Shared windows refresh automatically</p>:<p>Shared pilot · Fictional orders and test profiles · {mode==='Cloud sample'?'Two PCs · Refreshes every 10 seconds':mode==='Supabase'?'Cloud test project':'Local session resets on exit'}</p>}</div>
        {team&&<button disabled={busy} onClick={()=>act('refresh')}><RefreshCw size={15}/>Refresh team</button>}
        {paired&&!live?<button onClick={()=>act('switch')}><Users size={16}/>Switch to User {owner?'2':'1'}</button>:
          mode==='Local PostgreSQL'&&<button onClick={()=>act('simulate')}><Users size={16}/>Open test profile</button>}
        {manage&&<button aria-expanded={admin} onClick={()=>setAdmin(!admin)}><ShieldCheck size={16}/>Admin Panel</button>}
      </div>
      {live&&manage&&!admin&&requests>0&&<div className="test-tip line" role="status">
        {requests} pending approval {requests===1?'request':'requests'}
        <button onClick={()=>setAdmin(true)}>Review requests</button></div>}
      {paired&&!live&&<div className="test-tip">
        {search&&allowed?'Choose a team review, then switch users and open SearchFix to see the saved decision.':
          owner?'In Admin Panel, approve User 2 (ID ending 0002). Switch to User 2 and select Check now. Only admins can change the schedule or Headless.':
          allowed?'Select Check now, then switch to User 1. Both windows should show the same last successful check and four requests on one order.':
          'Switch to User 1 and approve this profile in Admin Panel. Return here to see the same orders.'}
      </div>}
      {(error||current.error)&&<p className="warning" role="alert">{error||current.error}</p>}
      {allowed&&data.team&&<section className="test-tip line">
        <div><strong>{data.team.sharing?'Sharing from this PC':'Source · '+(data.team.sourceName||'Choose a source in Admin Panel')}</strong>
        <p>{data.team.synced?'Last upload · '+new Date(data.team.synced).toLocaleString():'No results shared yet'}</p>
        {data.team.sourcePC&&<p>Share saved orders, comments and SearchFix findings with approved users at {data.team.origin}. Keep this window open to sync new results.</p>}
        </div>
        {data.team.sourcePC&&<button className="primary push" disabled={busy}
          onClick={()=>act(data.team.sharing?'stopSharing':'startSharing')}>{data.team.sharing?'Stop sharing':'Start sharing'}</button>}
      </section>}
      {data.team?.warning&&<p className="warning" role="alert">{data.team.warning}</p>}
      {manage&&admin&&(live?<LiveAdmin profile={profile} team={data.team} act={act} busy={busy}/>:<Admin profile={profile} act={act} busy={busy}/>)}
      {!allowed?mode&&(live?<LiveAccess key={profile?.state} profile={profile} act={act} busy={busy}/>:<Access profile={profile} act={act} busy={busy}/>):search?
        live?<LiveSearchFix data={sf} queue={data} act={act} busy={busy}/>:
        sf.profile?.state==='approved'?<SearchFixSample key={sf.role} data={sf} act={act} busy={busy}/>:<p>Checking access…</p>:
        <Dashboard data={data} act={act} busy={busy} live={live}/> }
    </main>
  </>;
}
createRoot(document.getElementById('root')).render(<App/>);
