import {CaptureLibrary, NavbarPreferences} from './WorkspaceRefresh';
import {ActivityProvider, ActivityPanel, LoadingScreen} from './LoadingExperience';
import {FilterableTable} from './ColumnFilters';
import React, { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Activity, Camera, Home, ListFilter, Settings2, ArrowDown, ArrowUp, ArrowDownToLine, ArrowLeftRight, BarChart3, CalendarDays, Check, ChevronLeft, ChevronRight, Clock3, CloudUpload, Database, FileSpreadsheet, Filter, HardDrive, LoaderCircle, Maximize2, Minimize2, Play, Plus, Printer, Search, SlidersHorizontal, Table2, Trash2, Upload, X } from 'lucide-react';
import './style.css';
import './tokens.css';
import './workspacePolish.css';
import './workspaceRefresh.css';
import './workspaceSystem.css';
import './slaCompareDesign.css';
import './slaTypography.css';
import './tableGrid.css';
import './workspaceContext.css';
import {OrdersWorkspace, ProductionOverview, OperationActivity, ThemeControl, VIEW_TITLES} from './StudioWorkspace';
import ReportControls from './ReportControls';
import TimeFields from './TimeFields';
const CapacityReport = React.lazy(() => import('./CapacityReport'));
const ImportExcelChanges = React.lazy(() => import('./ImportExcelChanges'));
const ProductionReport = React.lazy(() => import('./ProductionReport'));
const ClarificationOrders = React.lazy(() => import('./ClarificationOrders'));
const SlaStatus = React.lazy(() => import('./SlaStatus'));
import DismissibleNotice from './DismissibleNotice';
import {WorkspaceSidebar, WorkspaceContext, SheetSegments, CapturePicker, useSidebarState} from './WorkspaceShell';
import {MonthlyActivity} from './MonthlyMaintenance';
import {DesktopTools, LocalWelcome, OfflineNotice, WorkspaceBoundary} from './DesktopExperience';
import remainingProducts from '../../remaining_products.json';
import {readProduction,invalidateProduction} from './productionResource';
import {useWorkspacePreference} from './useWorkspacePreference';

import {EMPTY, DEFAULT_IGNORE, colors, str, label, normalized, badgeClass, STATUS_COLORS, statusColor, textColorForBg, api, saveBlob, csvDownload, matches, IconButton} from './workspaceUtils';
const OverviewDashboard = React.lazy(() => import('./WorkspaceViews').then(module => ({default: module.OverviewDashboard})));
const AdvancedChart = React.lazy(() => import('./WorkspaceViews').then(module => ({default: module.AdvancedChart})));
const SideDrawer = React.lazy(() => import('./WorkspaceViews').then(module => ({default: module.SideDrawer})));
const DataTable = React.lazy(() => import('./WorkspaceViews').then(module => ({default: module.DataTable})));
const FilterPanel = React.lazy(() => import('./WorkspaceViews').then(module => ({default: module.FilterPanel})));
const DailyOrders = React.lazy(() => import('./WorkspaceViews').then(module => ({default: module.DailyOrders})));
const MonthlyOrders = React.lazy(() => import('./WorkspaceViews').then(module => ({default: module.MonthlyOrders})));
function formatTime12(time24) {
  if (!time24) return '';
  const [hStr, mStr, seconds] = time24.split(':');
  let h = parseInt(hStr, 10);
  const m = mStr || '00';
  const ampm = h >= 12 ? 'PM' : 'AM';
  h = h % 12;
  if (h === 0) h = 12;
  return `${String(h).padStart(2, '0')}:${m}${seconds?':'+seconds:''} ${ampm}`;
}

const indianDateTime = new Intl.DateTimeFormat('en-IN', {
  timeZone:'Asia/Kolkata', day:'2-digit', month:'short', year:'numeric',
  hour:'2-digit', minute:'2-digit', second:'2-digit', hour12:true
});
const WEEK_DAYS=['Mon','Tue','Wed','Thu','Fri','Sat','Sun'];
const ALL_DAYS=WEEK_DAYS.map((_,day)=>day);
const WEEKDAYS=[0,1,2,3,4];
const WEEKENDS=[5,6];
const sameDays=(left,right)=>left.length===right.length&&left.every((day,index)=>day===right[index]);
const dayPreset=days=>sameDays(days,ALL_DAYS)?'all':sameDays(days,WEEKDAYS)?'weekdays':sameDays(days,WEEKENDS)?'weekends':'custom';
const reportCount=(report,key)=>report?.[`${key}_count`]??(Array.isArray(report?.[key])?report[key].length:Number(report?.[key])||0);

function TriggerClock({schedule, clock, onClearHistory, clearingHistory}) {
  const [elapsed,setElapsed]=useState(()=>performance.now());
  useEffect(()=>{const timer=setInterval(()=>setElapsed(performance.now()),1000);return()=>clearInterval(timer);},[]);
  if (!clock?.synchronized || clock.epoch_ms == null) return <div className="trigger-clock"><span>Indian time (IST)</span><strong data-testid="indian-clock">Synchronizing Indian time…</strong><span>Scheduled runs wait for network time.</span></div>;
  const now=clock.epoch_ms+Math.max(0,elapsed-(clock.receivedAt??elapsed));
  const offset=330*60*1000;
  const day=new Date(now+offset).toISOString().slice(0,10);
  const midnight=Date.parse(`${day}T00:00:00+05:30`);
  const triggered=schedule?.last_triggered_date===day?(schedule.triggered_today||[]):[];
  const days=schedule?.days?.length?schedule.days:ALL_DAYS;
  const weekday=(new Date(now+offset).getUTCDay()+6)%7;
  const candidates=[];
  for(let dayOffset=0;dayOffset<=7;dayOffset++){
    if(!days.includes((weekday+dayOffset)%7))continue;
    for(const time of schedule?.times||[]){
      if(dayOffset===0&&triggered.includes(time))continue;
      const [hour,minute,second=0]=time.split(':').map(Number);
      candidates.push(midnight+dayOffset*86400000+(hour*3600+minute*60+second)*1000);
    }
  }
  const next=candidates.length?Math.min(...candidates):null;
  return <div className="trigger-clock">
    <span>Indian time (IST) · Network synchronized</span>
    <strong data-testid="indian-clock">{indianDateTime.format(now)} IST</strong>
    <span data-testid="next-trigger">{schedule?.enabled&&next?
      `Next run: ${indianDateTime.format(next)} IST${next<now?' (pending)':''}`:'Schedule paused'}</span>
    {schedule?.last_attempt&&<div className="trigger-history-row"><span>Last attempt: {indianDateTime.format(new Date(schedule.last_attempt))} · {schedule.last_status}</span><IconButton title="Clear last attempt from this panel" disabled={clearingHistory} onClick={()=>onClearHistory('attempt')}><X size={13}/></IconButton></div>}
    {schedule?.last_success?<div className="trigger-history-row"><span>Last success: {indianDateTime.format(new Date(schedule.last_success))} IST</span><IconButton title="Clear last success from this panel" disabled={clearingHistory} onClick={()=>onClearHistory('success')}><X size={13}/></IconButton></div>:!schedule?.cleared_success_at&&<span>Last success: No successful scheduled run recorded</span>}
  </div>;
}

function StatusReport({rows}) {
  const counts=new Map();
  rows.forEach(row=>{const raw=str(row.Status).trim()||'(Blank)';const key=raw.toLowerCase();const entry=counts.get(key)||{name:raw,count:0};entry.count++;counts.set(key,entry);});
  return <section className="status-report"><div className="section-heading"><h2>Status Report</h2><span className="row-tally">{counts.size} statuses</span></div><div className="status-report-scroll"><FilterableTable className="status-report-table"><thead><tr><th>Status</th><th>Orders</th><th>Share</th></tr></thead><tbody>{[...counts.values()].sort((a,b)=>b.count-a.count).map(item=>{const bg=statusColor(item.name);return <tr key={item.name} style={{backgroundColor:bg,color:textColorForBg(bg)}}><td>{item.name}</td><td>{item.count.toLocaleString()}</td><td>{rows.length?(item.count/rows.length*100).toFixed(1):'0.0'}%</td></tr>;})}</tbody></FilterableTable></div></section>;
}


const SearchFix=React.lazy(()=>import('./SearchFix'));

function App() {
  const [productionReportSession, setProductionReportSession] = useState(() => ({current: {}}));
  const [productionReportPath, storeReportPath, reportPathReady] = useWorkspacePreference(
    'productionReportPath', 'tv-tracker-production-report-path', '', value => typeof value === 'string'
  );
  const reportPathWrite = useRef(null);
  const [savingReportPath, setSavingReportPath] = useState(false);
  function saveProductionReportPath(path) {
    const pending = reportPathWrite.current;
    if (pending?.path === path) return pending.promise;
    if (!pending && path === productionReportPath) return Promise.resolve();
    setSavingReportPath(true);
    const promise = (pending ? pending.promise.catch(() => {}) : Promise.resolve())
      .then(() => storeReportPath(path))
      .then(() => {
        setProductionReportSession(session => ({current: {
          ...session.current,
          result: null, restore: null, statusOverrides: {}, message: '', error: '',
        }}));
      })
      .finally(() => {
        if (reportPathWrite.current?.promise === promise) {
          reportPathWrite.current = null;
          setSavingReportPath(false);
        }
      });
    reportPathWrite.current = {path, promise};
    return promise;
  }
  const [state,setState]=useState({previews:[],job:{running:false,stage:'Ready'}}), [selected,setSelected]=useState(null), [preview,setPreview]=useState(EMPTY), [view,setView]=useState('sla');
  const [reportMode,setReportMode]=useState('tracker'), [reportRevision,setReportRevision]=useState(0), [reportImportOpen,setReportImportOpen]=useState(false);
  const [capacityRefresh, setCapacityRefresh] = useState(0);
  const [refreshingCapacity, setRefreshingCapacity] = useState(false);
  const [productionSearchHost, setProductionSearchHost] = useState(null);
  const capacityWorkbookUpdate = useRef(null);
  const takeCapacityWorkbookUpdate = useCallback(path => {
    const update = capacityWorkbookUpdate.current;
    capacityWorkbookUpdate.current = null;
    return update?.path === path ? update : null;
  }, []);
  const trackerCapacity = view === 'capacity' && reportMode === 'tracker';
  const [previous,setPrevious]=useState(''), [diff,setDiff]=useState(null), [keys,setKeys]=useState([]), [ignore,setIgnore]=useState(DEFAULT_IGNORE), [compareBusy,setCompareBusy]=useState(false), [compareError,setCompareError]=useState('');
  const [filters,setFilters]=useState({}), [filterColumn,setFilterColumn]=useState(null), [search,setSearch]=useState(''), [error,setError]=useState(''), [pending,setPending]=useState(false), [loading,setLoading]=useState(false), [uploading,setUploading]=useState(false);
  const [chartSelection,setChartSelection]=useState(null), [scheduleDraft,setScheduleDraft]=useState({enabled:false,times:['09:00'],days:ALL_DAYS,repeatMode:'all',newTime:'10:00'}), [savingSchedule,setSavingSchedule]=useState(false), [clearingHistory,setClearingHistory]=useState(false);
  const [selectedRemainingProducts, setSelectedRemainingProducts] = useState([]);
  const [savingProducts,setSavingProducts]=useState(false);
  const [loadedSheets,setLiveSheets]=useState(null), [liveSheetError,setLiveSheetError]=useState('');
  const [refreshingProduction,setRefreshingProduction]=useState(false);
  const [connectionError,setConnectionError]=useState(''), [cancelling,setCancelling]=useState(false);
  const liveSheets=loadedSheets?.mode===reportMode&&(loadedSheets.data_revision||'')===(state.report_workspace?.data_revision||'')?loadedSheets:null;
  const dataSourceKey=`${reportMode}:${state.report_workspace?.data_revision||''}`;
  const sourceKey=`${dataSourceKey}:${reportRevision}`;
  const sourceEditVersion=useRef(0);
  const [deleteMessage,setDeleteMessage]=useState('');
  const [deletingPreviews,setDeletingPreviews]=useState(false);
  const previewHistoryVersion=useRef(0);
  const seen=useRef(null), scheduleLoaded=useRef(false), remainingLoaded=useRef(false), refreshRequest=useRef(null), jobRunning=useRef(false);
  const [compareAttempt,setCompareAttempt]=useState(0);
  const [sheetGroup,setSheetGroup]=useState('all'), [scheduleMessage,setScheduleMessage]=useState('');
  const [sidebarCollapsed,setSidebarCollapsed,sidebarReady,sidebarError]=useSidebarState();
  const mainScroll=useRef(null), viewScroll=useRef({});
  const [etaOpened, setEtaOpened] = useState(false);
  useEffect(() => {
    if (view === 'eta') setEtaOpened(true);
  }, [view]);
  useEffect(() => {
    function shortcut(event) {
      if (event.altKey && event.shiftKey && event.code === 'KeyT') setView('eta');
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, []);
  useEffect(()=>{
    if(reportMode!=='excel'&&['daily','monthly'].includes(view)) setView('sla');
  },[reportMode,view]);
  const navigate=next=>{if(next==='settings'){window.dispatchEvent(new Event('datatrace:settings'));return;} viewScroll.current[view]=mainScroll.current?.scrollTop||0;setView(next);};
  useEffect(()=>{if(mainScroll.current)mainScroll.current.scrollTop=viewScroll.current[view]||0;},[view]);
  const deferredSearch=useDeferredValue(search);
  const productionView=['sheets','overview'].includes(view);
  const searchIndex=useMemo(()=>new WeakMap(),[]);

  function addTriggerTime() {
    const t = scheduleDraft.newTime?.replace(/^(\d{2}:\d{2}):00$/, '$1');
    if (!t) return;
    const currentTimes = scheduleDraft.times || [];
    if (!currentTimes.includes(t)) {
      const updated = [...currentTimes, t].sort();
      setScheduleDraft(prev => ({ ...prev, times: updated }));
    }
  }

  function removeTriggerTime(timeToRemove) {
    const currentTimes = scheduleDraft.times || [];
    const updated = currentTimes.filter(t => t !== timeToRemove);
    setScheduleDraft(prev => ({ ...prev, times: updated }));
  }

  function setRepeatDays(preset) {
    const days=preset==='weekdays'?WEEKDAYS:preset==='weekends'?WEEKENDS:ALL_DAYS;
    setScheduleDraft(prev=>({...prev,repeatMode:preset,days:preset==='custom'?prev.days:days.slice()}));
  }

  function toggleRepeatDay(day) {
    setScheduleDraft(prev=>({ ...prev, repeatMode:'custom', days:prev.days.includes(day)?prev.days.filter(value=>value!==day):[...prev.days,day].sort((a,b)=>a-b) }));
  }

  const handleProductSelectionChange = async (newSelection) => {
    if(savingProducts)return;
    setSavingProducts(true);
    try {await api('/api/remaining-products', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ remaining_products: newSelection })
    });setSelectedRemainingProducts(newSelection);}
    catch(e){setError(`Product selection was not saved. ${e.message}`);}
    finally{setSavingProducts(false);}
  };
  async function refresh() {
    if(refreshRequest.current)return refreshRequest.current;
    refreshRequest.current=(async()=>{
    const editVersion=sourceEditVersion.current;
    const captureVersion=previewHistoryVersion.current;
    const next=await api('/api/state?light=1');
    if(editVersion!==sourceEditVersion.current||captureVersion!==previewHistoryVersion.current)return;
    setState(next);setConnectionError('');setReportMode(next.report_workspace?.mode||'tracker');jobRunning.current=next.job.running;
    if(next.schedule&&!scheduleLoaded.current){
      const times = next.schedule.times && next.schedule.times.length ? next.schedule.times : [next.schedule.time || '09:00'];
      const days=next.schedule.days||ALL_DAYS;
      setScheduleDraft(prev => ({ ...prev, enabled: !!next.schedule.enabled, times, days, repeatMode:dayPreset(days) }));
      scheduleLoaded.current=true;
    }
    if(Array.isArray(next.remaining_products)&&!remainingLoaded.current){setSelectedRemainingProducts(next.remaining_products);remainingLoaded.current=true;}
    if(next.previews.length && next.previews[0].id!==seen.current){const priorLatest=seen.current;seen.current=next.previews[0].id;setSelected(current=>current===null||current===priorLatest?next.previews[0].id:current);setPrevious(current=>current||String(next.previews[1]?.id||''));}
    })();
    try{return await refreshRequest.current;}finally{refreshRequest.current=null;}
  }
  useEffect(()=>{let active=true,timer;const poll=async()=>{try{if(active)await refresh();}catch(e){if(active)setConnectionError(e.message);}finally{if(active)timer=setTimeout(poll,document.hidden?30000:jobRunning.current?1800:10000);}};poll();return()=>{active=false;clearTimeout(timer);};},[]);
  useEffect(()=>{if(!selected)return;let cancelled=false;setLoading(true);setPreview(EMPTY);setKeys([]);api(`/api/previews/${selected}`).then(data=>{if(!cancelled)setPreview(data);}).catch(e=>{if(!cancelled)setError(e.message);}).finally(()=>{if(!cancelled)setLoading(false);});return()=>{cancelled=true;};},[selected]);
  useEffect(()=>{invalidateProduction();setLiveSheets(null);setFilters({});setSearch('');setChartSelection(null);},[dataSourceKey]);
  useEffect(()=>{
    if(!['sheets','overview'].includes(view))return;
    let active=true, busy=false;
    const refresh=async()=>{
      if(busy)return;
      busy=true;
      try{const data=await readProduction();if(active){setLiveSheets(data);setLiveSheetError('');}}
      catch(e){if(active&&e.name!=='AbortError'){setLiveSheets(previous=>previous?{...previous,offline:true}:null);setLiveSheetError(e.message);}}
      finally{busy=false;}
    };
    refresh();const timer=setInterval(()=>{if(!document.hidden)refresh();},30000);
    const visible=()=>{if(!document.hidden)refresh();};
    document.addEventListener('visibilitychange',visible);
    return()=>{active=false;clearInterval(timer);document.removeEventListener('visibilitychange',visible);};
  },[view,state.job.running,dataSourceKey]);
  async function refreshProduction(){
    if(trackerCapacity){
      if(reportPathReady&&productionReportPath&&!refreshingCapacity){
        capacityWorkbookUpdate.current=null;
        setCapacityRefresh(value=>value+1);
      }
      return;
    }
    if(refreshingProduction)return;
    setRefreshingProduction(true);
    const editVersion=sourceEditVersion.current;
    try{
      await api('/api/report-refresh',{method:'POST',timeoutMs:180000});
      await refresh();
      if(editVersion!==sourceEditVersion.current)return;
      let data;
      try{data=await readProduction(true);}
      catch(e){if(e.name!=='AbortError'||editVersion!==sourceEditVersion.current)throw e;data=await readProduction(true);}
      if(editVersion!==sourceEditVersion.current)return;
      setLiveSheets(data);setLiveSheetError('');setReportRevision(value=>value+1);
    }
    catch(e){if(e.name!=='AbortError'){setLiveSheetError(e.message);setLiveSheets(previous=>previous?{...previous,offline:true}:null);}}
    finally{setRefreshingProduction(false);}
  }
  function productionWorkbookUpdated(result){
    capacityWorkbookUpdate.current={path:productionReportPath,report:result.capacity_report,error:result.capacity_refresh_error};
    setCapacityRefresh(value=>value+1);
    if(result.refreshed_imports?.length)refresh().catch(error=>setConnectionError(error.message));
  }
  useEffect(()=>{setFilters({});setFilterColumn(null);setSearch('');setChartSelection(null);},[view]);
  useEffect(()=>{if(!['sheets','overview'].includes(view)){setFilters({});setFilterColumn(null);setSearch('');setChartSelection(null);}},[previous,selected]);
  useEffect(()=>{
    setDiff(null);setCompareBusy(false);setCompareError('');
    if(view!=='changes'||!previous||!selected||Number(previous)===selected)return;
    let cancelled=false;
    setCompareBusy(true);
    async function comparePreviews(){
      for(let attempt=0;attempt<3&&!cancelled;attempt++){
        try{
          const data=await api('/api/compare',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({previous:Number(previous),latest:selected,keys,ignore})});
          if(!cancelled){setDiff(data);setCompareBusy(false);}
          return;
        }catch(e){
          if(cancelled)return;
          if(attempt===2||!(e instanceof TypeError)){setCompareError(e.message);setCompareBusy(false);return;}
          await new Promise(resolve=>setTimeout(resolve,1000));
        }
      }
    }
    comparePreviews();
    return()=>{cancelled=true;};
  },[previous,selected,keys,ignore,compareAttempt,view]);
  const [syncAudit,setSyncAudit]=useState(null), [auditError,setAuditError]=useState('');
  useEffect(()=>{if(view!=='audit')return;let active=true;api('/api/sync-reports').then(data=>{if(active){setSyncAudit(data.report);setAuditError('');}}).catch(e=>{if(active)setAuditError(e.message);});return()=>{active=false;};},[view,state.job.running]);
  const auditTable=useMemo(()=>{
    const rows=[...(syncAudit?.changes||[]),...(syncAudit?.not_in_latest||[]).map(number=>({'Order Number':number,Action:'Not in latest preview'})),...(syncAudit?.ambiguous||[]).map(row=>({...row,Action:'Needs review'})),...(syncAudit?.default_conflicts||[]).map(row=>({'Order Number':row['Order Number'],Action:'Baseline conflict',Reason:row.Reason}))];
    return {columns:['Order Number','Action','Old Status','New Status','Reason'],rows};
  },[syncAudit]);
  const comparisonTable = diff?.record_columns ? {columns:diff.record_columns,rows:[...diff.matched_rows,...diff.unmatched_rows]} : EMPTY;
  const liveCurrent=!!liveSheets&&productionView;
  const allProduction=liveSheets?.sheets?.Overview||liveSheets?.sheets?.['All Products']||EMPTY;
  const sheetTables=useMemo(()=>({all:allProduction,
    full:liveSheets?.sheets?.['Full Title']||{columns:allProduction.columns,rows:allProduction.rows.filter(row=>['full title','full search'].includes(normalized(row.Product)))},
    remaining:liveSheets?.sheets?.['Remaining Products']||{columns:allProduction.columns,rows:allProduction.rows.filter(row=>!['full title','full search'].includes(normalized(row.Product)))}
  }),[liveSheets,allProduction,selectedRemainingProducts]);
  const table = view==='captureDetail' ? preview : view==='changes' ? comparisonTable : view==='audit' ? auditTable : view==='sheets'?sheetTables[sheetGroup]:allProduction;
  const liveFull=liveSheets?.sheets?.['Full Title'];
  const liveRemaining=liveSheets?.sheets?.['Remaining Products'];
  const filtered = useMemo(()=>{const query=deferredSearch.toLowerCase();return table.rows.filter(row=>{if(!matches(row,filters))return false;if(!query)return true;let indexed=searchIndex.get(row);if(!indexed){indexed=table.columns.map(c=>str(row[c]).toLowerCase()).join('\u0000');searchIndex.set(row,indexed);}return indexed.includes(query);});},[table,filters,deferredSearch,searchIndex]);
  const matchedComparison = view==='changes' ? filtered.filter(row=>['Unchanged','Matched - changed'].includes(row['Comparison Status'])) : [];
  const missingComparison = view==='changes' ? filtered.filter(row=>row['Comparison Status']==='Missing') : [];
  const comparisonGroups = [
    {key:'matched',title:'Matched',color:'green',rows:matchedComparison},
    {key:'missing',title:'Missing Previews',color:'red',rows:missingComparison},
    {key:'newly_added',title:'Newly added',color:'amber',rows:filtered.filter(row=>row['Comparison Status']==='Newly Added')},
    {key:'unchanged',title:'Unchanged',color:'gray',rows:filtered.filter(row=>row['Comparison Status']==='Unchanged')},
  ];
  function showComparisonGroup(key){
    const section=document.getElementById(`changes-orders-group-${key}`);
    section?.scrollIntoView({behavior:'smooth',block:'start'});
    section?.focus({preventScroll:true});
  }
  const chartRows = useMemo(()=>chartSelection?(chartSelection.rows||filtered.filter(row=>label(row[chartSelection.column])===chartSelection.value)):[],[chartSelection,filtered]);
  const productSplit = useMemo(()=>{
    if(['captures','changes','audit','daily','monthly'].includes(view) || !table.columns.includes('Product')) return null;
    let remainingRows = filtered.filter(row=>!['full title', 'full search'].includes(normalized(row.Product)));
    if (selectedRemainingProducts.length > 0) {
      const spSet = new Set(selectedRemainingProducts.map(p => p.toLowerCase()));
      remainingRows = remainingRows.filter(row => spSet.has(label(row.Product).toLowerCase()));
    }
    return {
      fullTitle: filtered.filter(row=>['full title', 'full search'].includes(normalized(row.Product))),
      remaining: remainingRows
    };
  },[filtered,table.columns,view,selectedRemainingProducts]);

  const overviewMetrics = useMemo(() => {
    if (view === 'changes') return [];
    if (view === 'captureDetail') return loading || (selected && preview.id !== selected) ? [['Saved rows', '—', 'green'], ['Columns', '—', 'gray'], ['Source', loading ? 'Loading…' : 'Unavailable', 'gray']] : [['Saved rows', preview.rows.length.toLocaleString(), 'green'], ['Columns', preview.columns.length, 'gray'], ['Source', preview.source || 'Local file', 'gray']];
    if(view==='audit')return [['Sync log entries',filtered.length.toLocaleString(),'gray']];
    if(!liveSheets)return ['Visible orders','Online queue','Ground queue','Active clients','Full Title share'].map(title=>[title,'—','gray']);
    const ogC = table.columns.includes('Online/ Ground') ? 'Online/ Ground' : table.columns.includes('Online/Ground') ? 'Online/Ground' : null;
    const clC = table.columns.includes('Client') ? 'Client' : null;
    const prC = table.columns.includes('Product') ? 'Product' : null;

    const onN = ogC ? filtered.filter(r => str(r[ogC]).toLowerCase().includes('online')).length : 0;
    const grN = ogC ? filtered.filter(r => str(r[ogC]).toLowerCase().includes('ground')).length : 0;
    const clN = clC ? new Set(filtered.map(r => label(r[clC]))).size : 0;
    const ftN = prC ? filtered.filter(r => ['full title', 'full search'].includes(normalized(r[prC]))).length : 0;

    const tot = filtered.length || 1;
    return [
      ['Visible orders', filtered.length.toLocaleString(), 'green'],
      ['Online queue', `${onN.toLocaleString()} (${((onN/tot)*100).toFixed(1)}%)`, 'green'],
      ['Ground queue', `${grN.toLocaleString()} (${((grN/tot)*100).toFixed(1)}%)`, 'amber'],
      ['Active clients', clN.toLocaleString(), 'gray'],
      ['Full Title share', `${ftN.toLocaleString()} (${((ftN/tot)*100).toFixed(1)}%)`, 'gray']
    ];
  }, [view, filtered, table.columns, liveSheets, preview, loading, selected]);

  const [extractionRequest,setExtractionRequest]=useState({pending:false,error:''});
  async function extract(){
    if(state.capabilities?.desktop&&state.capabilities.titlevision_configured===false){
      window.dispatchEvent(new Event('datatrace:settings'));
      return;
    }
    setPending(true);setExtractionRequest({pending:true,error:''});setError('');
    try{await api('/api/extract',{method:'POST'});await refresh();setExtractionRequest({pending:false,error:''});}
    catch(e){setError(e.message);setExtractionRequest({pending:false,error:e.message});}
    finally{setPending(false);}
  }
  async function cancelExtraction(){
    setCancelling(true);setError('');
    try{await api('/api/extract/cancel',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({run_id:state.job.run_id})});setState(current=>({...current,job:{...current.job,cancel_requested:true,stage:'Cancelling extraction…'}}));await refresh();}
    catch(e){setError(e.message);}
    finally{setCancelling(false);}
  }
  const [exporting,setExporting]=useState(false);
  async function exportSheets(){
    setExporting(true);setError('');
    try{
      const response=await fetch('/api/export/report');
      if(!response.ok)throw Error((await response.json()).error||'Export failed');
      const filename=response.headers.get('Content-Disposition')?.match(/filename="?([^";]+)/)?.[1]||'Production_data.xlsx';
      saveBlob(await response.blob(),filename);
    }catch(e){setError(e.message);}finally{setExporting(false);}
  }
  async function reportsChanged(next){
    sourceEditVersion.current++;
    invalidateProduction();setLiveSheets(null);setLiveSheetError('');
    setState(current=>({...current,report_workspace:next}));
    setReportMode(next.mode);setReportRevision(value=>value+1);setFilters({});setSearch('');setChartSelection(null);
    if(next.mode==='excel')setSelectedRemainingProducts([]);else remainingLoaded.current=false;
    await refresh();
  }
  const [sheetSync,setSheetSync]=useState(false);
  useEffect(()=>{api('/api/sheet-sync').then(value=>setSheetSync(value.enabled)).catch(()=>{});},[]);
  async function toggleSheetSync(){
    if(!sheetSync&&state.capabilities?.google_configured===false){
      window.dispatchEvent(new CustomEvent('datatrace:settings',{detail:{sheetSyncSetup:true}}));
      return;
    }
    try{
      const value=await api('/api/sheet-sync',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({enabled:!sheetSync})});
      setSheetSync(value.enabled);
    }catch(e){setError(e.message);}
  }
  async function syncSheets(){setPending(true);setError('');try{
    if(reportMode==='excel'||!selected){const result=await api('/api/report-publish',{method:'POST',timeoutMs:180000});if(!result.synced&&!result.queued)throw Error(result.sync_error);}
    else {
      const reportView=['overview','sheets','daily','monthly','capacity','sla'].includes(view);
      const target=reportView?state.previews[0]?.id:selected;
      await api('/api/sync',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({preview:target,...(!reportView?{previous:previous?Number(previous):null}:{}),keys,ignore})});
    }
    await refresh();
  }catch(e){setError(e.message);}finally{setPending(false);}}
  async function retryFailed(id){setPending(true);setError('');try{await api('/api/sync',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({preview:id})});await refresh();}catch(e){setError(e.message);}finally{setPending(false);}}
  async function resolvePreviewConflict(id){setPending(true);setError('');try{
    const result=await api('/api/previews/reconcile',{method:'POST'});
    const renumbered=Object.values(result.mapping||{}).map(Number).sort((a,b)=>a-b);
    const next=renumbered.at(-1)||id;
    if(renumbered.length){setSelected(next);setPrevious(String(renumbered.at(-2)||''));setDeleteMessage(`Pending captures renumbered to follow Google Sheets history. Recovery copy: ${result.recovery_backup}. Syncing through preview${next} now.`);}
    await api('/api/sync',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({preview:next})});
    await refresh();
  }catch(e){setError(e.message);}finally{setPending(false);}}
  async function saveSchedule(enabled=true, times=scheduleDraft.times, days=scheduleDraft.days){
    setSavingSchedule(true);
    setScheduleMessage('');
    setError('');
    try{
      const saved=await api('/api/sync-schedule',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({enabled,times,days})});
      setScheduleDraft(prev=>({...prev,enabled:saved.enabled,times:saved.times||[saved.time],days:saved.days||ALL_DAYS}));
      setScheduleMessage(saved.enabled?'Schedule saved. Times are in IST on the selected days.':'Schedule paused.');
      await refresh();
    }catch(e){
      setError(e.message);
    }finally{
      setSavingSchedule(false);
    }
  }

  async function clearScheduleHistory(kind){
    setClearingHistory(true);
    setError('');
    try{
      await api('/api/sync-schedule/clear-history',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({kind})});
      await refresh();
    }catch(e){setError(e.message);}finally{setClearingHistory(false);}
  }

  function choosePrevious(value){setPrevious(value);if(!value)return;const index=state.previews.findIndex(p=>p.id===Number(value));const newer=state.previews[index-1];if(newer)setSelected(newer.id);}
  function chooseLatest(value){const id=Number(value);setSelected(id);const index=state.previews.findIndex(p=>p.id===id);setPrevious(String(state.previews[index+1]?.id||''));}
  async function applyCaptureHistory(result){
    previewHistoryVersion.current++;
    const history=Array.isArray(result.previews)?result:await api('/api/state?light=1');
    const clearSelection=!history.previews.length;
    invalidateProduction();
    seen.current=history.previews[0]?.id??null;
    setState(current=>({...current,previews:history.previews,pending_sync:history.pending_sync,
      job:clearSelection?{...current.job,result:null,stage:'Idle'}:current.job}));
    const nextSelected=!clearSelection&&history.previews.some(preview=>preview.id===selected)?selected:seen.current;
    const index=history.previews.findIndex(preview=>preview.id===nextSelected);
    setSelected(nextSelected);
    setPrevious(String(history.previews[index+1]?.id||''));
    if(clearSelection||!nextSelected){
      setPreview(EMPTY);
      setLoading(false);
      setDiff(null);
    }
    refreshProduction();
  }

  async function removePreviews(ids, single=false){
    if(deletingPreviews||!ids.length)return;
    const prompt=`Delete ${single?`preview${ids[0]}`:`${ids.length} selected captures`} and their saved files? A recovery copy will be saved first.`;
    if(!window.confirm(prompt))return;
    setDeletingPreviews(true);
    setError('');
    setDeleteMessage('');
    try{
      const result=await api(single?`/api/previews/${ids[0]}`:'/api/previews/batch-delete',single?{method:'DELETE'}:
        {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ids})});
      await applyCaptureHistory(result);
      const count=single?1:result.deleted.length;
      setDeleteMessage(`${count} ${count===1?'capture':'captures'} deleted.${count&&!result.previews.length?' The next capture will be preview1.':''}${result.recovery_backup?` Recovery copy: ${result.recovery_backup}.`:''}`);
    }catch(e){setError(e.message);}
    finally{setDeletingPreviews(false);}
  }
  function deletePreview(event,id){event.stopPropagation();return removePreviews([id],true);}
  function batchDeletePreviews(ids){return removePreviews(ids);}
  async function downloadChanges(){try{const response=await fetch('/api/compare',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({previous:Number(previous),latest:selected,keys,ignore,download:true})});if(!response.ok)throw Error((await response.json()).error);saveBlob(await response.blob(),`${diff.previous}-to-${diff.latest}-changes.xlsx`);}catch(e){setError(e.message);}}
  const running=state.job.running||pending||uploading||deletingPreviews, result=state.job.result;
  const localCaptureOnly=state.capabilities?.desktop&&state.capabilities.google_configured===false;
  const needsCaptureSetup=localCaptureOnly&&state.capabilities.titlevision_configured===false&&
    !state.previews.length&&view==='sla';
  const pageActions = (
    <div className="page-actions">
      <button className="secondary" onClick={syncSheets} disabled={!sheetSync||running||loading||compareBusy||!!compareError}>{state.job.action==='sync'&&running?<LoaderCircle size={17} className="spin"/>:<CloudUpload size={17}/>}<span>{state.job.action==='sync'&&running?'Syncing…':'Sync to Sheets'}</span></button>
      <details className="sync-schedule"><summary><Clock3 size={16}/><span>AutoLogin Trigger</span><span className={`schedule-state ${state.schedule?.enabled?'enabled':''}`}>{state.schedule?.enabled?'On':'Paused'}</span></summary><div>
        <TriggerClock schedule={state.schedule} clock={state.clock} onClearHistory={clearScheduleHistory} clearingHistory={clearingHistory}/>
        <button className="secondary" disabled={savingSchedule||!state.schedule} onClick={()=>saveSchedule(!state.schedule?.enabled,state.schedule?.times||[state.schedule?.time||'09:00'],state.schedule?.days||ALL_DAYS)}>{state.schedule?.enabled?'Pause schedule':'Resume schedule'}</button>
        <div className="schedule-times-label">Scheduled times (IST):</div>
        <div className="schedule-times-list">
          {(scheduleDraft.times || []).map(t => (
            <div key={t} className="schedule-time-chip">
              <Clock3 size={13}/>
              <span>{formatTime12(t)}</span>
              <small className="time-24">({t})</small>
              <IconButton title={`Remove ${formatTime12(t)}`} onClick={() => removeTriggerTime(t)}><X size={13}/></IconButton>
            </div>
          ))}
        </div>
        <div className="schedule-add-row">
          <div className="schedule-time-field">
            <span>Indian Standard Time (UTC+05:30)</span>
            <TimeFields label="New trigger time" value={scheduleDraft.newTime} onChange={newTime=>setScheduleDraft(prev=>({...prev,newTime}))}/>
          </div>
          <button type="button" className="add-time-btn" title="Add trigger time" onClick={addTriggerTime}><Plus size={15}/>Add</button>
        </div>
        <div className="schedule-repeat"><label htmlFor="schedule-repeat-mode">Repeat on</label><select id="schedule-repeat-mode" value={scheduleDraft.repeatMode} onChange={e=>setRepeatDays(e.target.value)}><option value="all">Every day</option><option value="weekdays">Mon–Fri</option><option value="weekends">Sat–Sun</option><option value="custom">Custom days</option></select>{scheduleDraft.repeatMode==='custom'&&<div className="schedule-day-options" aria-label="Custom schedule days">{WEEK_DAYS.map((name,day)=><label key={name}><input type="checkbox" checked={scheduleDraft.days.includes(day)} onChange={()=>toggleRepeatDay(day)}/>{name}</label>)}</div>}<small>These days apply to every scheduled time.</small></div>
        <button className="primary" onClick={()=>saveSchedule()} disabled={savingSchedule||!scheduleDraft.times.length||!scheduleDraft.days.length}>{savingSchedule?'Saving…':'Save AutoLogin Trigger'}</button>
        {scheduleMessage&&<p className="schedule-feedback" role="status"><Check size={14}/>{scheduleMessage}</p>}{state.schedule?.last_triggered_date&&<small>Last triggered {state.schedule.last_triggered_date}</small>}
      </div></details>
      <button className="primary" onClick={extract} disabled={running}>{state.job.action==='extract'&&running?<LoaderCircle size={17} className="spin"/>:<Camera size={17}/>}<span>{state.job.action==='extract'&&running?'Extracting…':'Extract Queue'}</span></button>
      {state.job.running&&state.job.action==='extract'&&<button className="secondary" onClick={cancelExtraction} disabled={cancelling||state.job.cancel_requested}><X size={17}/>{cancelling||state.job.cancel_requested?'Cancelling…':'Cancel extraction'}</button>}
    </div>
  );
  return <div className={`workspace ${sidebarCollapsed?'sidebar-collapsed':''}`} data-view={view}>
    <a className="skip-link" href="#workspace-content">Skip to workspace</a>
    <WorkspaceSidebar reportMode={reportMode} state={state} selected={selected} view={view} onNavigate={navigate} collapsed={sidebarCollapsed} onToggle={()=>{if(sidebarReady)setSidebarCollapsed(!sidebarCollapsed).catch(()=>{});}} snapshot={liveSheets} busy={running} onRefresh={refreshProduction} refreshing={refreshingProduction} onDelete={deletePreview} onBatchDelete={batchDeletePreviews} onSelect={id=>{setSelected(id);navigate('captures');const index=state.previews.findIndex(p=>p.id===id);setPrevious(String(state.previews[index+1]?.id||''));}}/>
    <main ref={mainScroll}><header className="topbar"><div className="breadcrumb"><span>Workspace</span><ChevronRight size={13}/><strong>{VIEW_TITLES[view]}</strong></div>{view!=='searchfix'&&view!=='clarifications'&&<div className="topbar-report-source"><ReportControls mode={reportMode} running={running} open={reportImportOpen} setOpen={setReportImportOpen} onChanged={reportsChanged} onBusy={setUploading} workspaceState={state.report_workspace}/></div>}<div className="inline topbar-actions"><DesktopTools reportMode={reportMode} onNavigate={navigate} onImport={()=>setReportImportOpen(true)} running={running}/>{view!=='searchfix'&&view!=='clarifications'&&<><span className={`run-state ${running?'running':''}`}>{running&&<LoaderCircle size={14} className="spin"/>}{pending&&!state.job.running?'Starting…':state.job.stage}</span><button className="secondary" onClick={()=>setReportImportOpen(true)} disabled={uploading}><Upload size={16}/>{uploading?'Importing…':'Import files'}</button><button className="secondary" onClick={exportSheets} disabled={exporting||running} title="Download the selected report source as Excel">{exporting?<LoaderCircle size={16} className="spin"/>:<ArrowDownToLine size={16}/>} {exporting?'Exporting...':'Export'}</button><button className="secondary" role="switch" aria-checked={sheetSync} onClick={toggleSheetSync}>Sheet_sync {sheetSync?'On':'Off'}</button></>}<NavbarPreferences/></div></header>
      <div className="content" id="workspace-content" tabIndex={-1}>
      {view==='clarifications' ? <React.Suspense fallback={<LoadingScreen title="Loading clarification orders…"/>}>
        <ClarificationOrders desktop={!!(window.desktop || state.capabilities?.desktop)}/>
      </React.Suspense> : view==='searchfix' ? <React.Suspense fallback={<LoadingScreen title="Opening SearchFix…"/>}><SearchFix/></React.Suspense> : <>
      {view!=='sla'&&<div className="page-heading">
        <div><h1>{VIEW_TITLES[view]}</h1><p className="muted">{({daily:'Daily production, completion, and order details.',monthly:'Monthly trends and production performance.',capacity:'Plan capacity and track daily workload.',changes:'Review what changed between saved captures.',captures:'Your saved snapshots, organized and ready to explore.',captureDetail:preview.name?`${preview.name} · ${new Date(preview.created).toLocaleString()}`:'Explore your saved capture.',importChanges:'Review edits from imported workbooks.',audit:'Your capture and synchronization history.',sheets:'All your production orders in one place.',overview:'Your production, clearly organized.'})[view]}</p></div>
        {pageActions}
      </div>}
      <WorkspaceContext actions={view==='sla'?pageActions:null} reportMode={reportMode} view={view} production={productionView} preview={preview} snapshot={liveSheets} running={running} stage={pending&&!state.job.running?'Starting…':state.job.stage} pending={view==='capacity'||localCaptureOnly?0:state.pending_sync} selected={selected} sheetUrl={state.sheet_url} onRefresh={refreshProduction} refreshing={trackerCapacity?refreshingCapacity:refreshingProduction} refreshDisabled={trackerCapacity&&(!reportPathReady||!productionReportPath)} sourceLabel={trackerCapacity?'Source: SLA Status workbook':undefined} orderSearchRef={view==='capacity'?setProductionSearchHost:undefined}/>
      {needsCaptureSetup&&<div className="notice">Save your TitleVision username and password to extract your first queue. Google Sheets sync is optional.<button className="secondary" disabled={running} onClick={extract}>Set up TitleVision</button></div>}
      {!localCaptureOnly&&reportMode==='tracker'&&['overview','sheets'].includes(view)&&state.pending_sync>0&&<div className="notice warning" role="status"><strong>Tracker reports are waiting for {state.pending_sync} saved capture{state.pending_sync===1?'':'s'} to sync.</strong> Overview shows the last synced tracker data.<button className="secondary" disabled={running} onClick={syncSheets}>Sync latest captures</button></div>}
      {sidebarError&&<div className="notice warning" role="alert">{sidebarError}</div>}
      {deleteMessage&&<div className="notice" role="status">{deleteMessage}<IconButton title="Dismiss recovery message" onClick={()=>setDeleteMessage('')}><X size={16}/></IconButton></div>}
      {(state.failed_syncs||[]).map(failure=><DismissibleNotice key={`failed-sync-${failure.preview_id}`} noticeId={`failed-sync-${failure.preview_id}`} className="notice warning" role="alert"><strong>{failure.preview_name} retained locally.</strong> {failure.error}{/preview name already (identifies|belongs to) a different saved snapshot/i.test(failure.error)?<button className="secondary" disabled={running||pending} onClick={()=>resolvePreviewConflict(failure.preview_id)}>Resolve numbering & retry</button>:<button className="secondary" disabled={running||pending} onClick={()=>retryFailed(failure.preview_id)}>Retry sync</button>}</DismissibleNotice>)}
      {view==='audit'&&<div className="notice">Local sync activity · {syncAudit?.preview_name||'No sync report yet'}</div>}
      {view==='audit'&&auditError&&<div className="notice error">{auditError}</div>}
      {error&&<div className="notice error" role="alert">{error}<IconButton title="Dismiss error" onClick={()=>setError('')}><X size={16}/></IconButton></div>}
      {connectionError&&<div className="notice warning" role="status">{connectionError}</div>}
      {!trackerCapacity&&liveSheetError&&(!state.capabilities?.desktop||state.capabilities?.google_configured)&&<div className="notice warning" role="status">{reportMode==='excel'?'Imported Excel reports are saved locally.':'Could not refresh Google Sheets reports.'} {liveSheetError}</div>}
      {reportMode==='excel'&&state.report_workspace?.cloud_refresh_error&&<DismissibleNotice noticeId={`import-cloud-${state.report_workspace.cloud_refresh_error}`} className="notice warning" role="alert">{state.report_workspace.cloud_refresh_error}</DismissibleNotice>}
      {liveSheets?.cache_warning&&productionView&&<div className="notice warning" role="status">{liveSheets.cache_warning}</div>}
      {productionView&&<OfflineNotice snapshot={liveSheets}/>}{liveCurrent&&!liveSheets.offline&&reportMode==='excel'&&state.report_workspace?.publication_state!=='synced'&&<div className="notice warning" role="status">Imported Excel report is saved locally. {state.report_workspace?.publication_state==='error'?'Google Sheets update failed; open Report details to retry.':'Google Sheets update is still pending.'}</div>}{liveCurrent&&!liveSheets.offline&&(reportMode!=='excel'||state.report_workspace?.publication_state==='synced')&&<DismissibleNotice key={`connected-${state.job.run_id}`} noticeId={`connected-${state.job.run_id}`} role="status"><Check size={14}/>{reportMode==='excel'?'Imported Excel report · Google Sheets updated':state.pending_sync?'Google Sheets connected · latest captures are awaiting sync':'Google Sheets connected · all retained tracker orders'}{liveSheets.updated_at&&<span> · Refreshed {new Date(liveSheets.updated_at).toLocaleTimeString()}</span>}</DismissibleNotice>}
      {result?.error&&<DismissibleNotice key={`error-${state.job.run_id}`} noticeId={`error-${state.job.run_id}`} className="notice warning" role="status">{result.preview_name&&<strong>{result.preview_name} saved. </strong>}{result.error}</DismissibleNotice>}
      {result?.cancelled&&!running&&<DismissibleNotice key={`cancelled-${state.job.run_id}`} noticeId={`cancelled-${state.job.run_id}`} role="status">Extraction cancelled. {result.saved_locally?`${result.preview_name} remains saved locally for sync.`:'Existing captures and imported reports are retained.'}</DismissibleNotice>}
      {result&&!result.error&&!result.cancelled&&!running&&<DismissibleNotice key={`result-${state.job.run_id}`} noticeId={`result-${state.job.run_id}`} className="notice success"><Check size={16}/>{result.action==='sync'?`${result.preview_name} synced · ${result.rows} rows · ${result.worksheets?.length||0} Google Sheets tabs updated`:`${result.preview_name} saved locally · ${result.rows} ${result.rows===1?'row':'rows'}${localCaptureOnly?'':' · Google Sheets sync pending'}`}</DismissibleNotice>}
      {result?.pass_report&&!running&&(reportMode==='tracker'||view==='audit')&&<DismissibleNotice key={`scan-${state.job.run_id}`} noticeId={`scan-${state.job.run_id}`} role="status">{result.pass_report.scanned} scanned · {result.pass_report.added} added · {result.pass_report.updated} updated · {result.pass_report.unchanged} unchanged · {reportCount(result.pass_report,'not_in_latest')} not in latest preview</DismissibleNotice>}
      {result?.pass_report&&!running&&(reportMode==='tracker'||view==='audit')&&(reportCount(result.pass_report,'ambiguous')+reportCount(result.pass_report,'unprocessed')>0)&&<DismissibleNotice key={`review-${state.job.run_id}`} noticeId={`review-${state.job.run_id}`} className="notice warning" role="status">{reportCount(result.pass_report,'ambiguous')+reportCount(result.pass_report,'unprocessed')} review items · open Sync activity to review the saved local report.</DismissibleNotice>}
      {view==='audit'&&<><OperationActivity running={running}/><MonthlyActivity/></>}
      <React.Suspense fallback={<LoadingScreen title="Loading view…"/>}>{view==='eta'?null:view==='capacity'?(
        <>
          <React.Suspense fallback={<LoadingScreen title="Loading production report…"/>}>
            {reportPathReady&&!savingReportPath
              ? <ProductionReport sharedReportPath={productionReportPath} revision={sourceKey} session={productionReportSession}
                  onWorkbookUpdated={productionWorkbookUpdated} searchHost={productionSearchHost}/>
              : <LoadingScreen title="Loading production report…"/>}
          </React.Suspense>
          <section className="capacity-section" aria-labelledby="capacity-heading">
            <h2 id="capacity-heading">Capacity</h2>
            <React.Suspense fallback={<LoadingScreen title="Loading capacity report…"/>}>
              {trackerCapacity&&!reportPathReady
                ? <LoadingScreen title="Loading capacity report…"/>
                : <CapacityReport key={trackerCapacity?productionReportPath:'imported'} revision={sourceKey} running={running}
                    workbookPath={trackerCapacity?productionReportPath:null} workbookRefresh={capacityRefresh}
                    takeWorkbookUpdate={takeCapacityWorkbookUpdate} onWorkbookLoading={setRefreshingCapacity}/>}
            </React.Suspense>
          </section>
        </>
      ):view==='captures'?<CaptureLibrary previews={state.previews} busy={running} onOpen={id=>{chooseLatest(id);navigate('captureDetail');}} onDelete={deletePreview} onBatchDelete={batchDeletePreviews}/>:view==='importChanges'?<ImportExcelChanges revision={sourceKey} onRefresh={refreshProduction} refreshing={refreshingProduction}/>:view==='sla'?<SlaStatus reportPathReady={reportPathReady} reportPath={productionReportPath} onReportPathChange={saveProductionReportPath} mode={reportMode} revision={sourceKey} onUpdated={()=>{setReportRevision(value=>value+1);refresh().catch(error=>setConnectionError(error.message));}}/>:!state.previews.length && !liveSheets && !['monthly','audit','capacity'].includes(view) ? <LocalWelcome onImport={()=>setReportImportOpen(true)}/> : view==='overview'?<><ProductionOverview snapshot={liveSheets} state={state} onNavigate={navigate}/><OverviewDashboard key={dataSourceKey} rows={filtered} columns={table.columns} onSelect={setChartSelection} selectedProducts={selectedRemainingProducts} setSelectedProducts={handleProductSelectionChange} savingProducts={savingProducts}/><AdvancedChart rows={filtered} columns={table.columns} onSelect={setChartSelection}/><React.Suspense fallback={null}>{chartSelection&&<SideDrawer title={`${chartSelection.column}: ${chartSelection.value}`} rows={chartRows} columns={table.columns} onClose={()=>setChartSelection(null)}/>}</React.Suspense></>:view==='sheets'?<><SheetSegments imported={liveSheets?.mode==='excel'} value={sheetGroup} onChange={value=>{setSheetGroup(value);setFilterColumn(null);}} counts={Object.fromEntries(Object.entries(sheetTables).map(([key,value])=>[key,value.rows.length]))}/><div className={filterColumn?'data-layout with-filter':'data-layout'}><OrdersWorkspace key={dataSourceKey} snapshot={liveSheets} rows={filtered} columns={table.columns} search={search} setSearch={setSearch} filters={filters} setFilters={setFilters} openFilter={setFilterColumn} previews={state.previews}/>{filterColumn&&<FilterPanel key={filterColumn} column={filterColumn} rows={table.rows} filters={filters} setFilters={setFilters} close={()=>setFilterColumn(null)}/>}</div></>:<>
      {view==='captureDetail'&&<CapturePicker previews={state.previews} selected={selected} onSelect={chooseLatest} onDelete={deletePreview} busy={running}/>}
      {view==='captureDetail'&&preview.id&&<div className="notice" role="status">Raw saved capture · {preview.name}<a className="secondary" href={`/api/previews/${preview.id}/download/xlsx`}>Download Excel</a></div>}{view==='changes'&&<section className="compare-controls"><label>Previous preview<select aria-label="Previous preview" value={previous} onChange={e=>choosePrevious(e.target.value)}><option value="">Select a preview</option>{state.previews.filter(p=>p.id!==selected).map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></label><ArrowLeftRight size={18}/><label>Latest preview<select aria-label="Latest preview" value={selected||''} onChange={e=>chooseLatest(e.target.value)}>{state.previews.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></label><span className="muted">Matched by Order Number (ignoring case and surrounding spaces)</span><details className="match-options"><summary>Ignored columns ({ignore.length})</summary><div>{preview.columns.map(c=><label className="check-row" key={c}><input type="checkbox" checked={ignore.includes(c)} onChange={()=>setIgnore(ignore.includes(c)?ignore.filter(k=>k!==c):[...ignore,c])}/>{c}</label>)}</div></details><button className="secondary" disabled={!diff||compareBusy} onClick={downloadChanges}><ArrowDownToLine size={16}/>Power BI changes.xlsx</button></section>}
      {view==='changes'&&compareError&&<div className="notice warning" role="alert">{compareError}<button className="secondary" onClick={()=>setCompareAttempt(value=>value+1)}>Retry comparison</button></div>}
      {view==='changes'&&!previous&&<div className="notice">Capture or import a second preview to compare changes.</div>}
      {view==='changes'&&diff&&<><p className="comparison-method">{diff.method}</p>{(diff.added_columns.length>0||diff.removed_columns.length>0)&&<div className="notice">Columns added: {diff.added_columns.join(', ')||'None'} · Columns removed: {diff.removed_columns.join(', ')||'None'}</div>}</>}
      {!['daily','monthly','capacity'].includes(view)&&<div className={view==='changes'?'metrics changes-metrics':'metrics'}>{view==='changes'?comparisonGroups.map(({key,title,color})=><button type="button" className={`metric metric-action ${color}`} key={key} aria-controls={`changes-orders-group-${key}`} disabled={!diff||compareBusy||loading} onClick={()=>showComparisonGroup(key)}><span>{title}</span><strong>{diff?.record_counts?.[key]??'—'}</strong></button>):overviewMetrics.map(([title,value,color])=><div className={`metric ${color}`} key={title}><span>{title}</span><strong>{value}</strong></div>)}</div>}
      {!['daily','monthly','capacity'].includes(view)&&<div className="filter-toolbar"><div className="search-input"><Search size={16}/><input aria-label="Search rows" placeholder="Search all columns" value={search} onChange={e=>setSearch(e.target.value)}/></div><select aria-label="Choose column filter" value={filterColumn||''} onChange={e=>setFilterColumn(e.target.value||null)}><option value="">Filter a column…</option>{table.columns.map(c=><option key={c}>{c}</option>)}</select>{Object.keys(filters).map(c=><button className="filter-chip" key={c} onClick={()=>setFilterColumn(c)}><Filter size={12}/>{c}</button>)}{Object.keys(filters).length>0&&<button className="text-button" onClick={()=>setFilters({})}>Clear filters</button>}<span className="row-tally">{filtered.length.toLocaleString()} / {table.rows.length.toLocaleString()} rows</span>{view!=='changes'&&preview.id&&<><button className="secondary" onClick={exportSheets} disabled={exporting||running}><ArrowDownToLine size={16}/>Production Excel</button><button className="secondary" onClick={()=>csvDownload(filtered,table.columns,`${view}.csv`)}>CSV</button></>}</div>}
      {(loading||(view==='changes'&&compareBusy))?<LoadingScreen title="Loading preview…"/>:<><div className={filterColumn?'data-layout with-filter':'data-layout'}><div className="data-main">{view==='sheets'&&<StatusReport rows={filtered}/>}
        {view==='daily'&&reportMode==='excel'&&<DailyOrders key={reportMode} revision={sourceKey} preview={preview} running={running}/>}
        {view==='monthly'&&reportMode==='excel'&&<MonthlyOrders key={sourceKey} preview={preview} running={running} reportMode={reportMode}/>}
        {['daily','monthly','capacity'].includes(view) ? null : productSplit ? <>
          <DataTable rows={filtered} columns={table.columns} filters={filters} openFilter={setFilterColumn} name={'Production trackers'}/>
          <DataTable rows={liveFull?liveFull.rows.filter(row=>matches(row,filters)&&(!search||liveFull.columns.some(column=>str(row[column]).toLowerCase().includes(search.toLowerCase())))):productSplit.fullTitle} columns={liveFull?.columns||table.columns} filters={liveFull?{}:filters} openFilter={setFilterColumn} name={'Full Title'}/>
          <DataTable rows={liveRemaining?liveRemaining.rows.filter(row=>matches(row,filters)&&(!search||liveRemaining.columns.some(column=>str(row[column]).toLowerCase().includes(search.toLowerCase())))):productSplit.remaining} columns={liveRemaining?.columns||table.columns} filters={liveRemaining?{}:filters} openFilter={setFilterColumn} name={'Remaining Products'}/>
        </> : <>{view==='changes'&&diff?.order_append&&<section className="order-append"><div className="order-append-summary"><div><span>Previous last order</span><strong>{diff.order_append.anchor_order||'Not available'}</strong></div><div><span>First new order</span><strong>{diff.order_append.first_added_order||'—'}</strong></div><div><span>Latest new order</span><strong>{diff.order_append.latest_added_order||'—'}</strong></div><div><span>Orders added after it</span><strong>{diff.order_append.available?diff.order_append.count:'—'}</strong></div></div>{diff.order_append.available&&<DataTable rows={diff.order_append.rows} columns={diff.order_append.columns} filters={{}} openFilter={()=>{}} filterable={false} name={`Orders after ${diff.order_append.anchor_order}`}/>}</section>}{view==='changes'?<>{comparisonGroups.map(({key,title,rows})=><DataTable key={key} id={`changes-orders-group-${key}`} rows={rows} columns={table.columns} filters={filters} openFilter={setFilterColumn} name={`${title} · ${rows.length}`}/>)}</>:<DataTable rows={filtered} columns={table.columns} filters={filters} openFilter={setFilterColumn} name={view==='audit'?'Local sync activity':view==='captureDetail'?'Saved capture':'Production trackers'}/>}</>}
      </div>{filterColumn&&<FilterPanel key={filterColumn} column={filterColumn} rows={table.rows} filters={filters} setFilters={setFilters} close={()=>setFilterColumn(null)}/>}</div></>}
      </>}
      </React.Suspense></>}
      {(etaOpened || view === 'eta') && (
        <section className="eta-workspace" hidden={view !== 'eta'}>
          {window.desktop || state.capabilities?.desktop
            ? <iframe src="/eta/panel.html" title="SLA/ETA Update" />
            : <p>Open the TV Tracker desktop app to connect to TitleVision and review ETA updates.</p>}
        </section>
      )}
      <footer className="page-footer"><span>Tv Tracker · Your local production workspace</span><span>{state.pending_sync>0?`${state.pending_sync} pending sync · `:''}{state.previews.length} saved captures · Local storage</span></footer></div>
    </main>
    <ActivityPanel etaView={view==='eta'} onOpenEta={()=>navigate('eta')} job={state.job} startingExtraction={extractionRequest.pending} extractionError={extractionRequest.error} onCancel={cancelExtraction} cancelling={cancelling} connectionError={connectionError} busy={running||loading||compareBusy||refreshingProduction||exporting} title={uploading?'Importing files…':pending&&!state.job.running?'Starting operation…':state.job.running?state.job.stage:loading?'Loading capture…':compareBusy?'Comparing captures…':refreshingProduction?'Refreshing production…':exporting?'Exporting report…':'Workspace ready'} error={connectionError||result?.error} cancelled={result?.cancelled} pendingSync={localCaptureOnly?0:state.pending_sync||0}/>
  </div>;
}
createRoot(document.getElementById('root')).render(<ActivityProvider><WorkspaceBoundary><React.Suspense fallback={<LoadingScreen title="Opening workspace…"/>}><App/></React.Suspense></WorkspaceBoundary></ActivityProvider>);

