import React, {useDeferredValue, useEffect, useMemo, useState} from 'react';
import {FileSearch, Activity, ArrowLeftRight, CalendarDays, Check, Clock3, CalendarClock, Database, ExternalLink, RefreshCw, FileSpreadsheet, HardDrive, Home, PanelLeftClose, PanelLeftOpen, Search, Settings2, Table2, Trash2, X} from 'lucide-react';

import {IconButton} from './workspaceUtils';
import {useWorkspacePreference} from './useWorkspacePreference';
import {LoadingScreen} from './LoadingExperience';

const destinations=[['sla','SLA Status',Clock3],['eta','SLA/ETA Update',CalendarClock],['capacity','Capacity Report',FileSpreadsheet],['daily','Daily Orders',CalendarDays],['monthly','Monthly Orders',FileSpreadsheet],['changes','Changes',ArrowLeftRight]];
const dateLabel=value=>value?new Date(value).toLocaleDateString(undefined,{day:'numeric',month:'short'}):'Date unavailable';

export function WorkspaceSidebar({reportMode,state,selected,view,onNavigate,onSelect,onDelete,onBatchDelete,busy,snapshot,collapsed,onToggle,onRefresh,refreshing}) {
  const [badge,setBadge]=useState({});
  useEffect(()=>{
    if(!window.desktop?.onSearchFix) return;
    let alive=true;
    const update=value=>{
      if(!alive) return;
      setBadge(value);
      if(value.unread && view==='searchfix' && !document.hidden) window.desktop.searchFix('seen').catch(()=>{});
    };
    const refresh=()=>window.desktop.searchFix('badge').then(update).catch(()=>{});
    const unsubscribe=window.desktop.onSearchFix(update);
    refresh();
    document.addEventListener('visibilitychange',refresh);
    return ()=>{alive=false;unsubscribe();document.removeEventListener('visibilitychange',refresh);};
  },[view]);
  const nav=(id,title,Icon)=><button key={id} title={collapsed?title:undefined} aria-label={title} aria-current={(view===id||id==='captures'&&view==='captureDetail')?'page':undefined} className={`nav-item ${(view===id||id==='captures'&&view==='captureDetail')?'selected':''}`} onClick={()=>onNavigate(id)}><Icon size={19}/><span>{title}</span>{id==='searchfix'&&(badge.unread>0||badge.attention)&&<b className={'sf-count'+(collapsed?' compact':'')+(badge.attention?' attention':'')} title={badge.unread?badge.unread+' new SearchFix orders':'SearchFix needs attention'}>{badge.unread||'!'}</b>}</button>;
  return <aside className="sidebar" aria-label="Workspace sidebar">
    <div className="brand"><div className="brand-mark"><Activity size={25}/></div><div className="brand-copy">Tv Tracker<span>Production workspace</span></div><IconButton title="Refresh all workspaces from Google Sheets" className="icon-button brand-refresh" onClick={onRefresh} disabled={busy||refreshing}><RefreshCw size={17} className={refreshing?'spin':''}/></IconButton></div>
    <div className="sidebar-section-label"><span>WORKSPACE</span><IconButton title={collapsed?'Expand sidebar':'Collapse sidebar'} onClick={onToggle}>{collapsed?<PanelLeftOpen size={17}/>:<PanelLeftClose size={17}/>}</IconButton></div>
    <nav aria-label="Workspace navigation">{destinations.filter(([id])=>reportMode==='excel'||!['daily','monthly'].includes(id)).map(([id,title,Icon])=>nav(id,title,Icon))}{window.desktop?.searchFix && nav('searchfix','SearchFix',FileSearch)}<div className="nav-subsection">{nav('captures','Captures',HardDrive)}</div></nav>

  </aside>;
}

export function useSidebarState(){
  return useWorkspacePreference('sidebarCollapsed','tv-tracker-sidebar-collapsed',false,value=>typeof value==='boolean');
}

export function WorkspaceContext({production,view,preview,snapshot,reportMode,running,stage,pending,selected,sheetUrl,onRefresh,refreshing,refreshDisabled=false,sourceLabel}) {
  const report=['daily','monthly','capacity','sla'].includes(view);
  const updated=report||view==='audit'||view==='importChanges'?null:production?snapshot?.updated_at:preview?.created;
  let productionUrl;
  try{const url=new URL(sheetUrl);if(url.protocol==='https:'&&url.hostname==='docs.google.com'&&url.pathname.startsWith('/spreadsheets/d/')&&!url.username&&!url.password)productionUrl=url.href;}catch{}
  return <div className="workspace-context" aria-label="Workspace context">
    <a className="context-source source-link" href={productionUrl||'https://docs.google.com/spreadsheets/'} target="_blank" rel="noopener noreferrer" title={productionUrl?'Open the production Google Sheet in your browser':'Open Google Sheets (no production spreadsheet configured)'}><Database size={14}/>Open Google Sheet<ExternalLink size={12}/></a>
    <span className="context-preview"><FileSpreadsheet size={14}/>{sourceLabel||(view==='importChanges'?'Imported order edits':(production||report)&&reportMode==='excel'?'Source: Excel report':(production||report)?'Source: Google Sheets':selected?(preview?.name||`preview${selected}`):'No capture selected')}</span>
    <span className="context-freshness"><Clock3 size={14}/>{updated?`${production?'Refreshed':'Captured'} ${new Date(updated).toLocaleString(undefined,{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'})}`:report?'Reporting period: see filters below':['audit','importChanges'].includes(view)?'Saved on this computer':'Freshness unavailable'}</span>
    <button className="text-button context-refresh" onClick={onRefresh} disabled={refreshing||running||refreshDisabled} aria-label="Refresh production data"><RefreshCw size={14} className={refreshing?'spin':''}/>{refreshing?'Updating data…':'Refresh data'}</button>
    <span className={`context-job ${running?'is-running':pending?'is-pending':''}`} role="status">{running?<i className="job-pulse"/>:<Check size={14}/>}<span>{running?stage||'Working…':pending?`${pending} awaiting sync`:'Ready to use'}</span></span>
  </div>;
}

const capacityTabs=[['capacity','Capacity'],['production','Production Report']];

export function CapacityReportTabs({selected,onSelect,capacity,production}) {
  function moveFocus(event){
    let next;
    if(event.key==='Home')next='capacity';
    else if(event.key==='End')next='production';
    else if(event.key==='ArrowLeft'||event.key==='ArrowRight')next=selected==='capacity'?'production':'capacity';
    else return;
    event.preventDefault();
    onSelect(next);
    event.currentTarget.querySelector(`#capacity-tab-${next}`)?.focus();
  }
  return <>
    <div className="sheet-segments segmented" role="tablist" aria-label="Capacity report views" onKeyDown={moveFocus}>
      {capacityTabs.map(([id,label])=><button key={id} type="button" role="tab" id={`capacity-tab-${id}`}
        aria-selected={selected===id} tabIndex={selected===id?0:-1} aria-controls={`capacity-panel-${id}`}
        onClick={()=>onSelect(id)}>{label}</button>)}
    </div>
    {capacityTabs.map(([id,label])=><div key={id} role="tabpanel" id={`capacity-panel-${id}`} aria-labelledby={`capacity-tab-${id}`}
      hidden={selected!==id} tabIndex={0}>{selected===id&&<React.Suspense fallback={<LoadingScreen title={`Loading ${label.toLowerCase()}…`}/>}>
        {id==='capacity'?capacity:production}
      </React.Suspense>}</div>)}
  </>;
}

export function CapturePicker({previews,selected,onSelect,onDelete,busy}){
  const [query,setQuery]=useState('');
  const items=previews.filter(p=>`${p.name} ${dateLabel(p.created)} ${p.row_count}`.toLowerCase().includes(query.toLowerCase()));
  const chosen=previews.find(p=>p.id===selected);
  return <section className="capture-picker" aria-label="Choose a saved capture"><label className="library-search"><Search size={16}/><input aria-label="Find saved capture" placeholder="Search name, date or row count" value={query} onChange={e=>setQuery(e.target.value)}/></label><label>Selected capture<select aria-label="Selected capture" value={selected||''} onChange={e=>onSelect(Number(e.target.value))}>{chosen&&!items.includes(chosen)&&<option value={chosen.id}>{chosen.name} (selected)</option>}{items.map(p=><option key={p.id} value={p.id}>{p.name} · {p.row_count.toLocaleString()} rows · {dateLabel(p.created)}{p.id===previews[0]?.id?' · Latest':''}</option>)}</select></label>{chosen&&<IconButton title="Delete selected capture" disabled={busy} onClick={e=>onDelete(e,chosen.id)}><Trash2 size={16}/></IconButton>}{!items.length&&<span role="status">No captures match your search.</span>}</section>;
}

export function SheetSegments({value,onChange,counts,imported=false}){
  return <div className="sheet-segments segmented" aria-label="Data sheet group">{[['all','All Products'],['full',imported?'Full Search file':'Full Title'],['remaining',imported?'C-O & Update file':'Remaining Products']].map(([id,title])=><button key={id} aria-pressed={value===id} onClick={()=>onChange(id)}>{title}<span>{counts[id]?.toLocaleString()??'—'}</span></button>)}</div>;
}
