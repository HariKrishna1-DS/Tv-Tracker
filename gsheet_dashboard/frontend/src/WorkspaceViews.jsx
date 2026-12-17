import {LoadingScreen} from './LoadingExperience';
import {FilterableTable,useColumnFilters} from './ColumnFilters';
import React, { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Activity, ArrowDown, ArrowUp, ArrowDownToLine, ArrowLeftRight, BarChart3, CalendarDays, Check, ChevronLeft, ChevronRight, Clock3, CloudUpload, Database, FileSpreadsheet, Filter, HardDrive, LoaderCircle, Maximize2, Minimize2, Play, Plus, Printer, Search, SlidersHorizontal, Table2, Trash2, Upload, X } from 'lucide-react';
import { ResponsiveContainer, BarChart, Bar, LineChart, Line, AreaChart, Area, PieChart, Pie, Cell, XAxis, YAxis, CartesianGrid, Tooltip, Brush } from 'recharts';
import {Dialog, OfflineNotice} from './DesktopExperience';
import DismissibleNotice from './DismissibleNotice';
import {MonthlyDownload, MonthlyMaintenance} from './MonthlyMaintenance';
import remainingProducts from '../../remaining_products.json';
const DateOrdersDialog=React.lazy(()=>import('./DateOrdersDialog'));

import {EMPTY, DEFAULT_IGNORE, colors, str, label, normalized, orderKey, orderStatus, badgeClass, STATUS_COLORS, statusColor, textColorForBg, api, saveBlob, csvDownload, matches, IconButton} from './workspaceUtils';
function SideDrawer({title,rows,columns,onClose,renderActions,toolbar,showOrderStatus=false}) {
  const [search,setSearch]=useState('');
  const query=useDeferredValue(search).trim().toLowerCase();
  const detailColumns=useMemo(()=>{const names=new Set(columns);for(const row of rows)for(const column of Object.keys(row))if(!column.startsWith('_'))names.add(column);const priority=showOrderStatus?['Order Number','Status','SLA Category','Arrival Date','Arrival Time']:[];return [...new Set([...priority,...names])].filter(column=>!column.startsWith('_'));},[columns,rows,showOrderStatus]);
  const visible=useMemo(()=>{const exact=showOrderStatus&&query?rows.filter(row=>str(row['Order Number']).trim().toLowerCase()===query):[];return exact.length?exact:rows.filter(row=>!query||detailColumns.some(column=>str(row[column]).toLowerCase().includes(query)));},[rows,detailColumns,query,showOrderStatus]);
  if(!title)return null;
  return <Dialog title={title} onClose={onClose} className="detail-dialog orders-detail-dialog"><div className="dialog-content"><p className="muted">{rows.length.toLocaleString()} records in this group</p><div className="search-input"><Search size={16}/><input aria-label="Search detail records" placeholder="Search all details" value={search} onChange={event=>setSearch(event.target.value)}/></div>{showOrderStatus&&query&&visible.length===1&&<div className="sla-order-match" role="status" aria-label="Matching order status"><strong>{visible[0]['Order Number']}</strong><span>Current status: <strong>{visible[0].Status||'(Blank)'}</strong></span>{visible[0]['SLA Category']&&<span>{visible[0]['SLA Category']}</span>}</div>}<DataTable rows={visible} columns={detailColumns} filters={{}} openFilter={()=>{}} filterable={false} name={title} renderActions={renderActions} toolbar={toolbar}/></div></Dialog>;
}
function MaximizedModal({title,subtitle,children,onClose}) {
  return <Dialog title={title} onClose={onClose} className="chart-dialog"><div className="dialog-content">{subtitle&&<p className="muted">{subtitle}</p>}{children}</div></Dialog>;
}
export function DuplicateOrdersDialog({rows,overlaps=[],onClose}) {
  const [search,setSearch]=useState(''),[across,setAcross]=useState(false);
  const columns=['Order Number','Earlier row','Replacement row','Earlier product','Product','Earlier file','Earlier worksheet','Replacement file','Replacement worksheet','Earlier date','Date','Earlier status','Status','Earlier Out Time','Out Time'].map(column=>column.replace('Replacement',across?'Other':'Later'));
  const selected=(across?overlaps:rows).map(row=>Object.fromEntries(Object.entries(row).map(([column,value])=>[column.replace('Replacement',across?'Other':'Later'),value])));
  const sourceNames=[...new Set(selected.flatMap(row=>[row['Earlier file'],row['Other file']||row['Later file']]).filter(Boolean))];
  const visible=selected.filter(row=>!search||columns.some(column=>str(row[column]).toLowerCase().includes(search.toLowerCase())));
  return <Dialog title={`Duplicate orders · ${rows.length}`} onClose={onClose} className="detail-dialog">
    <div className="dialog-content"><p className="muted">Every occurrence is counted separately, including repeated Order Numbers within a workbook. Each source row keeps its own product, status and Out Time. These comparisons are for reference; both earlier and later rows are included in reports.</p>
      <div className="report-mode duplicate-source-tabs" aria-label="Order number comparison"><button type="button" className={!across?'active':''} aria-pressed={!across} onClick={()=>{setAcross(false);setSearch('');}}>Within workbook <strong>{rows.length.toLocaleString()}</strong></button><button type="button" className={across?'active':''} aria-pressed={across} onClick={()=>{setAcross(true);setSearch('');}}>Across workbooks <strong>{overlaps.length.toLocaleString()}</strong></button></div>
      <div className="search-input"><Search size={16}/><input aria-label="Search repeated orders" placeholder="Search order number, file or product" value={search} onChange={event=>setSearch(event.target.value)}/></div>
      {!!sourceNames.length&&<p className="report-context">Source workbooks: {sourceNames.join(' · ')}</p>}
      {across&&<p className="report-context">Both source records are kept. These entries do not increase the Duplicate Orders count.</p>}
      <DataTable rows={visible} columns={columns} filters={{}} openFilter={()=>{}} filterable={false} name={across?'Orders shared across workbooks':'Repeated orders within a workbook'}/>
    </div>
  </Dialog>;
}

function FilterPanel({column, rows, filters, setFilters, close}) {
  const [search, setSearch] = useState('');
  const current = filters[column] || {};
  const unique = useMemo(() => {
    const counts = new Map();
    rows.filter(row => matches(row, filters, column)).forEach(row => {const v = str(row[column]); counts.set(v, (counts.get(v) || 0) + 1);});
    return [...counts].sort((a,b) => a[0].localeCompare(b[0], undefined, {numeric: true}));
  }, [column, rows, filters]);
  const visible = unique.filter(([v]) => label(v).toLowerCase().includes(search.toLowerCase()));
  function update(patch) {setFilters({...filters, [column]: {...current, ...patch}});}
  function toggle(value) {const chosen = current.values ?? unique.map(([v]) => v); update({values: chosen.includes(value) ? chosen.filter(v => v !== value) : [...chosen, value]});}
  return <aside className="filter-panel" aria-label="Column filters">
    <div className="panel-head"><div><span className="eyebrow">COLUMN FILTER</span><h3>{column}</h3></div><IconButton title="Close filter" onClick={close}><X size={18}/></IconButton></div>
    <label>Condition<select value={current.operator || 'none'} onChange={e => update({operator: e.target.value})}>
      <option value="none">Any value</option><option value="contains">Contains</option><option value="excludes">Does not contain</option><option value="equals">Equals</option><option value="blank">Is blank</option><option value="notblank">Is not blank</option><option value="gt">Greater than / after</option><option value="lt">Less than / before</option><option value="between">Between (inclusive)</option>
    </select></label>
    {current.operator && !['none','blank','notblank'].includes(current.operator) && <input aria-label="Filter value" placeholder="Value, number or YYYY-MM-DD" value={current.query || ''} onChange={e => update({query: e.target.value})}/>}
    {current.operator === 'between' && <input aria-label="Filter end value" placeholder="End value" value={current.end || ''} onChange={e => update({end: e.target.value})}/>}
    <div className="unique-title"><h4>Unique values <span>{unique.length}</span></h4><div className="inline"><IconButton title="Download unique values" onClick={() => csvDownload(unique.map(([v,count])=>({[column]:v,Count:count})),[column,'Count'],`${column}-values.csv`)}><ArrowDownToLine size={16}/></IconButton><IconButton title="Print unique values" onClick={()=>window.print()}><Printer size={16}/></IconButton></div></div>
    <input aria-label="Search unique values" placeholder="Search values" value={search} onChange={e=>setSearch(e.target.value)}/>
    <div className="selection-actions"><button onClick={()=>update({values:undefined})}>Select all</button><button onClick={()=>update({values:[]})}>Select none</button><button onClick={()=>{const next={...filters};delete next[column];setFilters(next);}}>Reset column</button></div>
    <div className="unique-values">{visible.map(([v,count])=><label key={v} className="check-row"><input type="checkbox" checked={!current.values || current.values.includes(v)} onChange={()=>toggle(v)}/><span>{label(v)}</span><small>{count.toLocaleString()}</small></label>)}{!visible.length && <p className="muted">No matching values.</p>}</div>
    <div className="print-values"><h2>{column} — Unique values</h2>{visible.map(([v,count])=><p key={v}>{label(v)}: {count}</p>)}</div>
  </aside>;
}function OverviewDashboard({rows, columns, onSelect, selectedProducts, setSelectedProducts, savingProducts=false}) {
  const ogCol = columns.includes('Online/ Ground') ? 'Online/ Ground' : columns.includes('Online/Ground') ? 'Online/Ground' : null;
  const clientCol = columns.includes('Client') ? 'Client' : null;
  const prodCol = columns.includes('Product') ? 'Product' : null;
  const statusCol = columns.includes('Task Status') ? 'Task Status' : columns.includes('Status') ? 'Status' : null;

  // Slicer State
  const [selectedClients, setSelectedClients] = useState([]);
  const [selectedOg, setSelectedOg] = useState([]);
  const [localProducts, setLocalProducts] = useState([]);
  const activeSelectedProducts = selectedProducts !== undefined ? selectedProducts : localProducts;
  const updateSelectedProducts = setSelectedProducts !== undefined ? setSelectedProducts : setLocalProducts;
  const [showSlicers, setShowSlicers] = useState(true);

  // Maximize Modal State
  const [maximized, setMaximized] = useState(null);

  // Extract Slicer Options from base rows
  const allClients = useMemo(() => {
    if (!clientCol) return [];
    const map = new Map();
    rows.forEach(r => { const c = label(r[clientCol]); map.set(c, (map.get(c) || 0) + 1); });
    return [...map].sort((a,b) => b[1] - a[1]);
  }, [rows, clientCol]);

  const allOg = useMemo(() => {
    if (!ogCol) return [];
    const on = rows.filter(r => str(r[ogCol]).toLowerCase().includes('online')).length;
    const gr = rows.filter(r => str(r[ogCol]).toLowerCase().includes('ground')).length;
    return [['Online', on], ['Ground', gr]].filter(x => x[1] > 0);
  }, [rows, ogCol]);

  const allProducts = useMemo(() => {
    if (!prodCol) return [];
    const map = new Map();
    rows.forEach(r => {
      const p = label(r[prodCol]);
      if (p && !['full title', 'full search'].includes(normalized(p))) {
        map.set(p, (map.get(p) || 0) + 1);
      }
    });
    return [...map].sort((a,b) => b[1] - a[1]);
  }, [rows, prodCol]);

  // Apply Slicers to filter rows
  const filteredRows = useMemo(() => {
    return rows.filter(r => {
      if (selectedClients.length > 0 && clientCol) {
        if (!selectedClients.includes(label(r[clientCol]))) return false;
      }
      if (selectedOg.length > 0 && ogCol) {
        const val = str(r[ogCol]).toLowerCase().includes('online') ? 'Online' : str(r[ogCol]).toLowerCase().includes('ground') ? 'Ground' : 'Other';
        if (!selectedOg.includes(val)) return false;
      }
      if (activeSelectedProducts.length > 0 && prodCol) {
        if (!activeSelectedProducts.includes(label(r[prodCol]))) return false;
      }
      return true;
    });
  }, [rows, selectedClients, selectedOg, activeSelectedProducts, clientCol, ogCol, prodCol]);

  // Metrics calculation
  const onlineCount = useMemo(() => ogCol ? filteredRows.filter(r => str(r[ogCol]).toLowerCase().includes('online')).length : 0, [filteredRows, ogCol]);
  const groundCount = useMemo(() => ogCol ? filteredRows.filter(r => str(r[ogCol]).toLowerCase().includes('ground')).length : 0, [filteredRows, ogCol]);
  const onlinePct = filteredRows.length ? ((onlineCount / filteredRows.length) * 100).toFixed(1) : 0;
  const groundPct = filteredRows.length ? ((groundCount / filteredRows.length) * 100).toFixed(1) : 0;

  const clientCounts = useMemo(() => {
    if (!clientCol) return [];
    const map = new Map();
    filteredRows.forEach(r => { const c = label(r[clientCol]); map.set(c, (map.get(c) || 0) + 1); });
    return [...map].sort((a,b) => b[1] - a[1]);
  }, [filteredRows, clientCol]);

  const productCounts = useMemo(() => {
    if (!prodCol) return [];
    const map = new Map();
    filteredRows.forEach(r => { const p = label(r[prodCol]); map.set(p, (map.get(p) || 0) + 1); });
    return [...map].sort((a,b) => b[1] - a[1]);
  }, [filteredRows, prodCol]);

  const statusCounts = useMemo(() => {
    if (!statusCol) return [];
    const map = new Map();
    filteredRows.forEach(r => {
      const status = label(r[statusCol]);
      map.set(status, (map.get(status) || 0) + 1);
    });
    return [...map]
      .sort((a,b) => b[1] - a[1] || a[0].localeCompare(b[0], undefined, {numeric: true}))
      .map(([name, count]) => ({name, count, percent: filteredRows.length ? ((count / filteredRows.length) * 100).toFixed(1) : '0.0'}));
  }, [filteredRows, statusCol]);

  const fullTitleCount = useMemo(() => prodCol ? filteredRows.filter(r => ['full title','full search'].includes(normalized(r[prodCol]))).length : 0, [filteredRows, prodCol]);
  const fullTitlePct = filteredRows.length ? ((fullTitleCount / filteredRows.length) * 100).toFixed(1) : 0;

  const ogPieData = [
    { name: 'Online', count: onlineCount, color: '#147d72' },
    { name: 'Ground', count: groundCount, color: '#d79a32' }
  ].filter(d => d.count > 0);

  const topClientsData = useMemo(() => clientCounts.slice(0, 10).map(([name, count]) => ({ name, count })), [clientCounts]);
  const topProductsData = useMemo(() => productCounts.slice(0, 10).map(([name, count]) => ({ name, count })), [productCounts]);

  const clientOgData = useMemo(() => {
    if (!clientCol || !ogCol) return [];
    const top6 = clientCounts.slice(0, 6).map(x => x[0]);
    return top6.map(cName => {
      const cRows = filteredRows.filter(r => label(r[clientCol]) === cName);
      const on = cRows.filter(r => str(r[ogCol]).toLowerCase().includes('online')).length;
      const gr = cRows.filter(r => str(r[ogCol]).toLowerCase().includes('ground')).length;
      return { name: cName, Online: on, Ground: gr };
    });
  }, [filteredRows, clientCol, ogCol, clientCounts]);

  const toggleSlicerItem = (list, setList, val) => {
    if (list.includes(val)) setList(list.filter(x => x !== val));
    else setList([...list, val]);
  };

  const clearAllSlicers = () => {
    setSelectedClients([]);
    setSelectedOg([]);
    updateSelectedProducts([]);
  };

  const activeSlicerCount = selectedClients.length + selectedOg.length + activeSelectedProducts.length;

  const selectRecords = selection => {
    const selectedRows=filteredRows.filter(row=>selection.column===ogCol?str(row[ogCol]).toLowerCase().includes(selection.value.toLowerCase()):label(row[selection.column])===selection.value);
    setMaximized(null);
    onSelect({...selection,rows:selectedRows});
  };
  const renderChartContent = (chartId, isModal = false) => {
    const height = isModal ? 460 : chartId === 'pie' ? 250 : 280;
    switch (chartId) {
      case 'pie':
        return (
          <>
            <div style={{ height }}>
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie className="clickable-series" isAnimationActive={false} data={ogPieData} dataKey="count" nameKey="name" cx="50%" cy="50%" outerRadius={isModal ? 140 : 85} innerRadius={isModal ? 80 : 50} onClick={entry => ogCol && selectRecords({ column: ogCol, value: entry.name })}>
                    {ogPieData.map(d => <Cell key={d.name} fill={d.color} />)}
                  </Pie>
                  <Tooltip />
                </PieChart>
              </ResponsiveContainer>
            </div>
            <div className="legend-pills">
              {ogPieData.map(d => (
                <button key={d.name} className="pill" onClick={() => ogCol && selectRecords({ column: ogCol, value: d.name })}>
                  <i style={{ background: d.color }} /> {d.name}: <b>{d.count.toLocaleString()}</b> ({filteredRows.length ? ((d.count/filteredRows.length)*100).toFixed(1) : 0}%)
                </button>
              ))}
            </div>
          </>
        );
      case 'clients':
        return (
          <div style={{ height }}>
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={topClientsData} layout="vertical" margin={{ top: 10, right: 25, left: 5, bottom: 5 }}>
                <CartesianGrid strokeDasharray="3 3" horizontal={false} stroke="var(--chart-grid)" />
                <XAxis type="number" tick={{ fontSize: 11 }} />
                <YAxis type="category" dataKey="name" width={isModal ? 150 : 110} tick={{ fontSize: 11 }} />
                <Tooltip cursor={{ fill: 'var(--hover)' }} />
                <Bar className="clickable-series" isAnimationActive={false} dataKey="count" fill="var(--chart-blue)" radius={[0, 4, 4, 0]} onClick={entry => clientCol && selectRecords({ column: clientCol, value: entry.name || entry.payload?.name })} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        );
      case 'products':
        return (
          <div style={{ height }}>
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={topProductsData} margin={{ top: 10, right: 15, left: 0, bottom: 5 }}>
                <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="var(--chart-grid)" />
                <XAxis dataKey="name" tick={{ fontSize: 10 }} interval={0} />
                <YAxis tick={{ fontSize: 11 }} allowDecimals={false} />
                <Tooltip cursor={{ fill: 'var(--hover)' }} />
                <Bar className="clickable-series" isAnimationActive={false} dataKey="count" fill="var(--chart-purple)" radius={[4, 4, 0, 0]} onClick={entry => prodCol && selectRecords({ column: prodCol, value: entry.name || entry.payload?.name })} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        );
      case 'clientOg':
        return (
          <div style={{ height }}>
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={clientOgData} margin={{ top: 10, right: 15, left: 0, bottom: 5 }}>
                <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="var(--chart-grid)" />
                <XAxis dataKey="name" tick={{ fontSize: 11 }} />
                <YAxis tick={{ fontSize: 11 }} allowDecimals={false} />
                <Tooltip cursor={{ fill: 'var(--hover)' }} />
                <Bar className="clickable-series" isAnimationActive={false} dataKey="Online" fill="#147d72" radius={[3, 3, 0, 0]} onClick={entry => clientCol && selectRecords({ column: clientCol, value: entry.name || entry.payload?.name })} />
                <Bar className="clickable-series" isAnimationActive={false} dataKey="Ground" fill="#d79a32" radius={[3, 3, 0, 0]} onClick={entry => clientCol && selectRecords({ column: clientCol, value: entry.name || entry.payload?.name })} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        );
      default:
        return null;
    }
  };

  return (
    <section className="overview-dashboard">
      <div className="section-heading">
        <div>
          <span className="eyebrow">PRODUCTION INSIGHTS</span>
          <h2>Understand your workload</h2>
        </div>
        <div className="inline">
          <button className="secondary" onClick={() => setShowSlicers(!showSlicers)}>
            <SlidersHorizontal size={15} /> Chart filters {activeSlicerCount > 0 ? `(${activeSlicerCount})` : ''}
          </button>
          {activeSlicerCount > 0 && (
            <button className="text-button" disabled={savingProducts} onClick={clearAllSlicers}>
              Clear chart filters
            </button>
          )}
        </div>
      </div>

      {showSlicers && (
        <div className="slicer-panel">
          <div className="slicer-panel-head">
            <h4><Filter size={14} style={{ display: 'inline', verticalAlign: 'middle', marginRight: 4 }} /> Filter insights</h4>
            {activeSlicerCount > 0 && <small style={{ color: '#147d72', fontWeight: 600 }}>{filteredRows.length.toLocaleString()} matching rows</small>}
          </div>
          <div className="slicer-grid">
            <details className="dropdown-slicer" open>
              <summary>Client <span>{selectedClients.length ? `${selectedClients.length} selected` : 'All'}</span></summary>
              <div className="dropdown-slicer-options"><button className="text-button" onClick={()=>setSelectedClients([])}>All clients</button>
              {allClients.map(([name, count]) => (
                <label key={name} className="slicer-item">
                  <input type="checkbox" checked={selectedClients.includes(name)} onChange={() => toggleSlicerItem(selectedClients, setSelectedClients, name)} />
                  <span style={{ flex: 1, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{name}</span>
                  <small style={{ color: '#94a3b8' }}>{count}</small>
                </label>
              ))}
              </div>
            </details>

            <details className="dropdown-slicer" open>
              <summary>Online / Ground <span>{selectedOg.length ? selectedOg.join(', ') : 'All'}</span></summary>
              <div className="dropdown-slicer-options"><button className="text-button" onClick={()=>setSelectedOg([])}>All queues</button>
              {allOg.map(([name, count]) => (
                <label key={name} className="slicer-item">
                  <input type="checkbox" checked={selectedOg.includes(name)} onChange={() => toggleSlicerItem(selectedOg, setSelectedOg, name)} />
                  <span style={{ flex: 1 }}>{name}</span>
                  <small style={{ color: '#94a3b8' }}>{count}</small>
                </label>
              ))}
              </div>
            </details>

            <details className="dropdown-slicer" open>
              <summary>Remaining Products <span>{activeSelectedProducts.length ? `${activeSelectedProducts.length} selected` : 'All'}</span></summary>
              <fieldset disabled={savingProducts} className="dropdown-slicer-options">
                <div style={{ display: 'flex', gap: '8px', marginBottom: '8px' }}>
                  <button className="text-button" onClick={()=>updateSelectedProducts(allProducts.map(x=>x[0]))}>All products</button>
                  <button className="text-button" onClick={()=>updateSelectedProducts([])}>Clear</button>
                </div>
                <label className="slicer-item" style={{ fontWeight: 600, borderBottom: '1px solid #e2e8f0', paddingBottom: 6, marginBottom: 6 }}>
                  <input
                    type="checkbox"
                    checked={allProducts.length > 0 && activeSelectedProducts.length === allProducts.length}
                    onChange={e => updateSelectedProducts(e.target.checked ? allProducts.map(x=>x[0]) : [])}
                  />
                  <span style={{ flex: 1 }}>All products</span>
                  <small style={{ color: '#94a3b8' }}>{allProducts.reduce((sum, p) => sum + p[1], 0)}</small>
                </label>
                {allProducts.map(([name, count]) => (
                  <label key={name} className="slicer-item">
                    <input type="checkbox" checked={activeSelectedProducts.includes(name)} onChange={() => toggleSlicerItem(activeSelectedProducts, updateSelectedProducts, name)} />
                    <span style={{ flex: 1, whiteSpace: 'normal', overflowWrap: 'anywhere' }}>{name}</span>
                    <small style={{ color: '#94a3b8' }}>{count}</small>
                  </label>
                ))}
              </fieldset>
            </details>
          </div>
        </div>
      )}

      {statusCol && (
        <details className="status-report analytics-status" open><summary>Status breakdown</summary>
          <div className="section-heading">
            <div>
              <span className="eyebrow">CURRENT SELECTION</span>
              <h2>Status Report</h2>
            </div>
            <span className="row-tally">{statusCounts.length.toLocaleString()} statuses</span>
          </div>
          <div className="status-report-scroll">
            <FilterableTable className="status-report-table">
              <thead><tr><th>Status</th><th>Orders</th><th>Share</th></tr></thead>
              <tbody>{statusCounts.map(item => {
                const bg = statusColor(item.name);
                return <tr key={item.name} style={{backgroundColor:bg,color:textColorForBg(bg)}}><td>{item.name}</td><td>{item.count.toLocaleString()}</td><td>{item.percent}%</td></tr>;
              })}</tbody>
            </FilterableTable>
            {!statusCounts.length && <div className="table-empty">No status values match the current filters.</div>}
          </div>
        </details>
      )}

      <div className="dashboard-grid">
        <div className="dashboard-card">
          <div className="card-head">
            <div>
              <h3>Online vs Ground Share</h3>
              <small>{onlinePct}% Online · {groundPct}% Ground</small>
            </div>
            <div className="card-actions">
              <button className="card-icon-btn" title="Maximize chart" onClick={() => setMaximized({ id: 'pie', title: 'Online vs Ground Share', subtitle: `${onlinePct}% Online · ${groundPct}% Ground` })}>
                <Maximize2 size={15} />
              </button>
            </div>
          </div>
          {renderChartContent('pie')}
        </div>

        <div className="dashboard-card">
          <div className="card-head">
            <div>
              <h3>Top Clients by Queue Volume</h3>
              <small>{clientCounts.length} active clients</small>
            </div>
            <div className="card-actions">
              <button className="card-icon-btn" title="Maximize chart" onClick={() => setMaximized({ id: 'clients', title: 'Top Clients by Queue Volume', subtitle: `${clientCounts.length} active clients` })}>
                <Maximize2 size={15} />
              </button>
            </div>
          </div>
          {renderChartContent('clients')}<details className="chart-records"><summary>Explore records by client</summary><div>{topClientsData.map(item=><button key={item.name} onClick={()=>selectRecords({column:clientCol,value:item.name})}><span>{item.name}</span><strong>{item.count.toLocaleString()}</strong></button>)}</div></details>
        </div>

        <div className="dashboard-card">
          <div className="card-head">
            <div>
              <h3>Product Category Breakdown</h3>
              <small>{fullTitlePct}% Full Title share</small>
            </div>
            <div className="card-actions">
              <button className="card-icon-btn" title="Maximize chart" onClick={() => setMaximized({ id: 'products', title: 'Product Category Breakdown', subtitle: `${fullTitlePct}% Full Title share` })}>
                <Maximize2 size={15} />
              </button>
            </div>
          </div>
          {renderChartContent('products')}<details className="chart-records"><summary>Explore records by product</summary><div>{topProductsData.map(item=><button key={item.name} onClick={()=>selectRecords({column:prodCol,value:item.name})}><span>{item.name}</span><strong>{item.count.toLocaleString()}</strong></button>)}</div></details>
        </div>

        <div className="dashboard-card">
          <div className="card-head">
            <div>
              <h3>Online vs Ground per Client</h3>
              <small>Delivery breakdown for top clients</small>
            </div>
            <div className="card-actions">
              <button className="card-icon-btn" title="Maximize chart" onClick={() => setMaximized({ id: 'clientOg', title: 'Online vs Ground per Client', subtitle: 'Delivery breakdown for top clients' })}>
                <Maximize2 size={15} />
              </button>
            </div>
          </div>
          {renderChartContent('clientOg')}
        </div>
      </div>

      {maximized && (
        <MaximizedModal title={maximized.title} subtitle={maximized.subtitle} onClose={() => setMaximized(null)}>
          {renderChartContent(maximized.id, true)}
        </MaximizedModal>
      )}
    </section>
  );
}


function Chart({rows, columns, onSelect}) {
  const [type, setType] = useState('bar'), [group, setGroup] = useState('Status'), [width, setWidth] = useState(56);
  const field = columns.includes(group) ? group : columns.includes('Status') ? 'Status' : columns.includes('Task Status') ? 'Task Status' : columns[0];
  const data = useMemo(()=>{const counts=new Map();rows.forEach(row=>{const name=label(row[field]);counts.set(name,(counts.get(name)||0)+1);});return [...counts].sort((a,b)=>a[0].localeCompare(b[0],undefined,{numeric:true})).map(([name,count])=>({name,count}));},[rows,field]);
  const pie = type === 'pie' || type === 'donut';
  const Component = type === 'line' ? LineChart : type === 'area' ? AreaChart : BarChart;
  return <section className="chart-section">
    <div className="section-heading"><div><span className="eyebrow">QUEUE DISTRIBUTION</span><h2>Orders by {field || 'column'}</h2></div><div className="chart-controls"><label>Group by<select value={field || ''} onChange={e=>{setGroup(e.target.value);onSelect(null);}}>{columns.map(c=><option key={c}>{c}</option>)}</select></label><label>Chart<select aria-label="Chart type" value={type} onChange={e=>setType(e.target.value)}><option value="bar">Bar</option><option value="line">Line</option><option value="area">Area</option><option value="horizontal">Horizontal bar</option><option value="pie">Pie</option><option value="donut">Donut</option></select></label><label className="zoom">Spacing<input aria-label="Chart spacing" type="range" min="32" max="120" value={width} onChange={e=>setWidth(Number(e.target.value))}/></label></div></div>
    {!rows.length ? <div className="chart-empty">No rows match the current filters.</div> : <div className="chart-scroll" tabIndex={0} aria-label="Scrollable chart"><div style={{minWidth:pie ? 560 : type==='horizontal' ? 680 : Math.max(680,data.length*width),height:type==='horizontal'?Math.max(340,data.length*32):350}}>
      <ResponsiveContainer width="100%" height="100%">{pie ? <PieChart><Pie className="clickable-series" isAnimationActive={false} data={data} dataKey="count" nameKey="name" cx="50%" cy="50%" outerRadius={125} innerRadius={type==='donut'?78:0} onClick={entry=>onSelect({column:field,value:entry.name})}>{data.map((d,i)=><Cell key={d.name} fill={colors[i%colors.length]}/>)}</Pie><Tooltip/></PieChart> : <Component data={data} layout={type==='horizontal'?'vertical':'horizontal'} margin={{top:15,right:24,left:6,bottom:12}}><CartesianGrid strokeDasharray="3 3" vertical={false} stroke="var(--chart-grid)"/><XAxis type={type==='horizontal'?'number':'category'} dataKey={type==='horizontal'?undefined:'name'} tick={{fontSize:11,fill:'#647078'}} tickMargin={10}/><YAxis type={type==='horizontal'?'category':'number'} dataKey={type==='horizontal'?'name':undefined} width={type==='horizontal'?155:42} tick={{fontSize:11}} allowDecimals={false}/><Tooltip cursor={{fill:'#f0f5f3'}}/>{type==='line'?<Line isAnimationActive={false} type="monotone" dataKey="count" stroke="#147d72" strokeWidth={2} dot={false}/>:type==='area'?<Area isAnimationActive={false} dataKey="count" stroke="#147d72" fill="#d5ece7"/>:<Bar className="clickable-series" isAnimationActive={false} dataKey="count" fill="#147d72" maxBarSize={42} radius={[3,3,0,0]} onClick={entry=>onSelect({column:field,value:entry.name||entry.payload?.name})}/>}{type!=='horizontal' && data.length>8 && <Brush dataKey="name" height={22} stroke="#9bbfb7" travellerWidth={8}/>}</Component>}</ResponsiveContainer>
    </div></div>}
    {pie && <div className="legend-scroll">{data.map((d,i)=><span key={d.name}><i style={{background:colors[i%colors.length]}}/>{d.name} <b>{d.count}</b></span>)}</div>}
  </section>;
}

function DataTable({rows, columns, filters, openFilter, name, filterable=true, onClose, id, onEdit, editDisabled=false,renderActions,toolbar,renderCell,beforeTable,columnFilterState}) {
  const [page, setPage] = useState(0), [size, setSize] = useState(50), [sort, setSort] = useState(null);
  const [exporting,setExporting]=useState(false),[exportError,setExportError]=useState('');
  const tableFilters=useColumnFilters(rows,columns,columnFilterState),visible=tableFilters.rows;
  useEffect(()=>setPage(0),[rows,size,tableFilters.state]);
  const sorted = useMemo(()=>sort ? [...visible].sort((a,b)=>str(a[sort.column]).localeCompare(str(b[sort.column]),undefined,{numeric:true})*(sort.desc?-1:1)) : visible,[visible,sort]);
  const pages = Math.max(1,Math.ceil(visible.length/size)), safePage = Math.min(page,pages-1);
  async function exportFiltered(){
    setExporting(true);setExportError('');
    try{
      const blob=await api('/api/export/filtered-excel',{
        method:'POST',headers:{'Content-Type':'application/json'},responseType:'blob',timeoutMs:180000,
        body:JSON.stringify({columns,rows:sorted.map(row=>columns.map(column=>row[column]??''))})
      });
      saveBlob(blob,`${name}-filtered.xlsx`);
    }catch(error){setExportError(error.message);}
    finally{setExporting(false);}
  }
  return <>{beforeTable?.(visible)}<section className="table-section" id={id} tabIndex={id?-1:undefined}><div className="section-heading"><h2>{name}</h2><div className="inline">{toolbar}<button type="button" className="secondary" disabled={!visible.length||exporting} onClick={exportFiltered}><ArrowDownToLine size={16}/>{exporting?'Exporting…':'Filtered Excel'}</button>{onClose&&<IconButton title="Close chart details" onClick={onClose}><X size={17}/></IconButton>}</div></div>
    {exportError&&<p role="alert">{exportError}</p>}
    <div className="table-scroll"><FilterableTable controls={tableFilters} columnNames={renderActions?[null,...columns]:columns}><thead><tr>{renderActions&&<th className="sla-row-actions">Actions</th>}{columns.map(c=><th key={c}><div className="th-inner"><span className="column-label">{c}</span><IconButton title={`Sort ${c}`} onClick={()=>setSort({column:c,desc:sort?.column===c?!sort.desc:false})}>{sort?.column===c&&sort.desc?<ArrowDown size={13}/>:<ArrowUp size={13}/>}</IconButton></div></th>)}</tr></thead><tbody>{sorted.slice(safePage*size,(safePage+1)*size).map((row,i)=><tr key={i} className={normalized(row.Status||row['Task Status'])==='completed and delivered'?'completed-order-row':undefined} style={normalized(row.Status||row['Task Status'])==='completed and delivered'?{'--order-status-bg':STATUS_COLORS['completed and delivered'],'--order-status-ink':textColorForBg(STATUS_COLORS['completed and delivered'])}:undefined}>{renderActions&&<td className="sla-row-actions">{renderActions(row)}</td>}{columns.map(c=><td key={c} className={['ETA Comments','Comment','Comments'].includes(c)?'full-comment-cell':undefined} title={str(row[c])}>{renderCell?.(row,c)??(c==='Order Number'&&onEdit?<button type="button" className="text-button" aria-label={`Edit order ${str(row[c])}`} disabled={editDisabled||row.Change==='Removed'} onClick={()=>onEdit(row)}>{label(row[c])}</button>:c==='Change'||c==='Comparison Status'?<span className={`badge ${badgeClass(row[c])}`}>{c==='Comparison Status'&&row[c]==='Missing'?'Missing Previews':str(row[c])}</span>:label(row[c]))}</td>)}</tr>)}</tbody></FilterableTable>{!visible.length&&<div className="table-empty">No matching rows</div>}</div>
    <footer className="table-footer"><span>{visible.length.toLocaleString()} rows</span><div className="inline"><label>Rows <select aria-label="Rows per page" value={size} onChange={e=>setSize(Number(e.target.value))}>{[25,50,100,250].map(n=><option key={n}>{n}</option>)}</select></label><IconButton title="Previous page" disabled={safePage===0} onClick={()=>setPage(safePage-1)}><ChevronLeft size={16}/></IconButton><span>{safePage+1} / {pages}</span><IconButton title="Next page" disabled={safePage+1===pages} onClick={()=>setPage(safePage+1)}><ChevronRight size={16}/></IconButton></div></footer>
  </section></>;
}

function completionStatus(row) { return row; }

const DAILY_SERIES = [
  {name:'Received',color:'#147d72'}, {name:'Completed',color:'#315c9b'},
  {name:'Clarification',color:'#9370a8'}, {name:'Cancelled',color:'#ba5555'},
  {name:'Vendor Pending',color:'#b99442'}, {name:'In-House Pending',color:'#596cc0'},
  {name:'SLA OnTime',color:'#30874b'}, {name:'Missing',color:'#d79a32'}
];
const DAILY_TONES = ['blue','green','amber','gray','purple','blue','green','red'];

const dailyDateLabel=value=>/^\d{4}-\d{2}-\d{2}$/.test(str(value))?`${value.slice(8,10)}-${value.slice(5,7)}-${value.slice(2,4)}`:str(value);

const calendarMonthLabel=new Intl.DateTimeFormat('en',{month:'short',year:'numeric',timeZone:'UTC'});
const calendarDayLabel=new Intl.DateTimeFormat('en',{dateStyle:'long',timeZone:'UTC'});

function DailyOrdersCalendar({history,selected,onSelect,onClose}) {
  const [month,setMonth]=useState(()=>new Date(`${selected.slice(0,7)}-01T00:00:00Z`));
  const year=month.getUTCFullYear(), index=month.getUTCMonth();
  const dates=history.map(day=>day.Date).sort();
  const available=new Set(dates);
  const monthKey=month.toISOString().slice(0,7);
  const cells=Array.from({length:42},(_,i)=>new Date(Date.UTC(year,index,1-month.getUTCDay()+i)));
  const move=offset=>setMonth(new Date(Date.UTC(year,index+offset,1)));
  return <Dialog title="Choose a Daily Orders date" onClose={onClose} className="daily-date-calendar">
    <div className="dialog-content">
      <div className="daily-calendar-nav">
        <button type="button" className="icon-button" aria-label="Previous month" disabled={monthKey<=dates[0].slice(0,7)} onClick={()=>move(-1)}><ChevronLeft size={18}/></button>
        <strong aria-live="polite">{calendarMonthLabel.format(month)}</strong>
        <button type="button" className="icon-button" aria-label="Next month" disabled={monthKey>=dates.at(-1).slice(0,7)} onClick={()=>move(1)}><ChevronRight size={18}/></button>
      </div>
      <div className="daily-calendar-grid">
        {['Sun','Mon','Tue','Wed','Thu','Fri','Sat'].map(day=><span key={day}>{day}</span>)}
        {cells.map(day=>{
          const key=day.toISOString().slice(0,10);
          return <button type="button" key={key} aria-label={calendarDayLabel.format(day)} aria-pressed={key===selected}
            disabled={day.getUTCMonth()!==index||!available.has(key)} onClick={()=>onSelect(key)}>{day.getUTCDate()}</button>;
        })}
      </div>
    </div>
  </Dialog>;
}

function DailyOrders({preview, running, revision}) {
  const [history,setHistory]=useState([]), [error,setError]=useState(''), [date,setDate]=useState('');
  const [publishError,setPublishError]=useState(null);
  const [loading,setLoading]=useState(true), [snapshot,setSnapshot]=useState(null), [publishing,setPublishing]=useState(false), [publishMessage,setPublishMessage]=useState('');
  const [highlight,setHighlight]=useState(null);
  const [calendarOpen,setCalendarOpen]=useState(false),[historyRefresh,setHistoryRefresh]=useState(0);
  const [activeGroup,setActiveGroup]=useState(null);
  useEffect(()=>{let active=true;setLoading(true);api(`/api/daily-orders${preview.id?`?preview_id=${preview.id}`:''}`).then(data=>{if(active){setHistory(data.rows);setSnapshot(data);setHighlight(data);setDate(current=>data.rows.some(row=>row.Date===current)?current:data.selected_date||'');setError('');}}).catch(e=>{if(active){setHistory([]);setError(e.message);}}).finally(()=>{if(active)setLoading(false);});return()=>{active=false;};},[preview.id,running,historyRefresh,revision]);
  useEffect(()=>{
    if(!highlight)return;
    setPublishError(null);
    const selected=highlight.selected_date||'';
    if(highlight.publication_state==='synced'&&(highlight.highlighted_date||'')===selected){setPublishMessage(selected?`${dailyDateLabel(selected)} is highlighted in Daily Status Report and filtered in All Products.`:'Daily Status Report highlight cleared; All Products shows every order.');return;}
    if(highlight.publication_state==='error'){setPublishMessage('');setPublishError({date:selected,message:highlight.sync_error});return;}
    if(!['pending','working'].includes(highlight.publication_state))return;
    setPublishMessage(selected?`Updating Google Sheets for ${dailyDateLabel(selected)}…`:'Restoring all orders in Google Sheets…');
    let active=true;
    const timer=setTimeout(()=>api('/api/report-workspace').then(data=>{if(active)setHighlight(data);}).catch(e=>{if(active){setPublishMessage('');setPublishError({date:selected,message:e.message});}}),2000);
    return()=>{active=false;clearTimeout(timer);};
  },[highlight]);
  async function chooseDate(value){
    if(publishing)return;
    setActiveGroup(null);
    setCalendarOpen(false);
    setDate(value);setPublishing(true);setError('');setPublishMessage('');setPublishError(null);
    try{const result=await api('/api/report-date',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({date:value}),timeoutMs:180000});
      if(!result.synced&&!result.queued)setPublishError({date:value,message:result.sync_error});
      else{setHighlight({selected_date:value,publication_state:result.queued?'pending':'synced',highlighted_date:result.highlighted_date});setPublishMessage(result.queued?(value?`Updating Google Sheets for ${dailyDateLabel(value)}…`:'Restoring all orders in Google Sheets…'):(value?`${dailyDateLabel(value)} is highlighted in Daily Status Report and filtered in All Products.`:'Daily Status Report highlight cleared; All Products shows every order.'));}
    }catch(e){setPublishError({date:value,message:e.message});}finally{setPublishing(false);}
  }
  const selectedDay=history.find(day=>day.Date===date)||history[0];
  const rows=selectedDay?.rows||[];
  const onTimeOrders=new Set((selectedDay?.sla_rows||[]).filter(row=>row['Free Site']==='On Time').map(orderKey));
  const missingSlaOrders=new Set((selectedDay?.sla_rows||[]).filter(row=>row['Free Site']==='Missing').map(orderKey));
  const groups=[
    ['Received',rows],
    ['Completed',rows.filter(row=>orderStatus(row)==='completed and delivered')],
    ['Clarification',rows.filter(row=>orderStatus(row)==='awaiting for clarification')],
    ['Cancelled',rows.filter(row=>orderStatus(row)==='cancelled'||orderStatus(row)==='canceled')],
    ['Vendor Pending',rows.filter(row=>orderStatus(row)==='assign to abs')],
    ['In-House Pending',rows.filter(row=>!['completed and delivered','awaiting for clarification','cancelled','canceled','assign to abs'].includes(orderStatus(row)))],
    ['SLA OnTime',rows.filter(row=>onTimeOrders.has(orderKey(row)))],
    ['Missing',rows.filter(row=>missingSlaOrders.has(orderKey(row)))],
  ];
  const names=DAILY_SERIES.map(item=>item.name);
  const selectedGroup=groups[activeGroup];
  const publishNoticeId=publishError&&`daily-sheets-${publishError.date}-${publishError.message}`;
  return <section className="daily-orders"><OfflineNotice snapshot={snapshot}/>{snapshot&&!snapshot.offline&&<p className="report-context">{snapshot.source||'Google Sheets'} production · {snapshot.updated_at?`Refreshed ${new Date(snapshot.updated_at).toLocaleString()}`:'Refresh time unavailable'}</p>}
    {publishError&&<DismissibleNotice key={publishNoticeId} noticeId={publishNoticeId} className="notice warning" role="alert" dismissLabel="Ignore"><strong>Google Sheets date update needs retry</strong>{publishError.message}</DismissibleNotice>}
    {error&&<div className="notice error" role="alert">{error}</div>}{publishMessage&&<p role="status">{publishMessage}</p>}{publishing&&<p role="status">Updating Google Sheets for the selected date…</p>}
    {loading?<LoadingScreen title="Loading daily orders..."/>:<>
      <div className="section-heading"><h2>Daily production orders</h2><div className="monthly-actions"><a className="secondary" href="/api/export/report?sheet=Daily%20Orders" download>Download Daily Orders</a><button type="button" className="secondary" disabled={publishing||!history.length} onClick={()=>chooseDate('')}>Reset date</button><button type="button" className="secondary" aria-label="Daily orders date" aria-haspopup="dialog" disabled={publishing||!selectedDay} onClick={()=>setCalendarOpen(true)}><CalendarDays size={16}/>{selectedDay?dailyDateLabel(selectedDay.Date):'Choose date'}</button></div></div>
      {snapshot?.mode!=='excel'&&<p className="report-context">Received uses each order's In-Time or received Date. Completed and pending counts show the current statuses of those received orders. A saved capture can also contain orders received on earlier dates.</p>}
      <div className="metrics">{names.map((name,index)=><button type="button" className={`metric ${DAILY_TONES[index]}`} key={name} aria-haspopup="dialog" disabled={!selectedDay} onClick={()=>setActiveGroup(index)}><span>{name}</span><strong>{selectedDay?.[name]??0}</strong></button>)}</div>
    </>}
    {calendarOpen&&selectedDay&&<DailyOrdersCalendar history={history} selected={selectedDay.Date} onSelect={chooseDate} onClose={()=>setCalendarOpen(false)}/>}
    {selectedGroup&&selectedDay&&<React.Suspense fallback={null}><DateOrdersDialog key={`${selectedDay.Date}-${activeGroup}`} kind="daily" date={selectedDay.Date} singleGroup={{label:selectedGroup[0],rows:selectedGroup[1]}} onClose={()=>setActiveGroup(null)} onUpdated={()=>setHistoryRefresh(value=>value+1)}/></React.Suspense>}
  </section>;
}

const MONTHLY_SERIES = [
  {name:'Month Orders',color:'#147d72'},
  {name:'Completed Orders',color:'#b99442'},
  {name:'Unchanged',color:'#596cc0'},
  {name:'Awaiting for Clarification',color:STATUS_COLORS['awaiting for clarification']},
  {name:'SLA On Time',color:'#30874b'},
  {name:'SLA Missed',color:'#d79a32'}
];

function monthlyPercentage(report, name) {
  const total=name.startsWith('SLA ')?(report?.['SLA On Time']||0)+(report?.['SLA Missed']||0):report?.['Month Orders'];
  return `${total?((report?.[name]||0)/total*100).toFixed(1):'0.0'}%`;
}

const SLA_COLUMNS=['Order Number','Source workbook','Product Group','Product','In Time','Out Time','SLA Expiration','Free Site'];
const slaRowKey=row=>JSON.stringify([row._record_key||orderKey(row),row.completion_date]);

function SlaOrdersTable({rows, statusFilter, onSave, running}) {
  const [search,setSearch]=useState(''), [group,setGroup]=useState(''), [page,setPage]=useState(0);
  const [editing,setEditing]=useState(null), [draft,setDraft]=useState(''), [saving,setSaving]=useState(false);
  const [error,setError]=useState(''), [message,setMessage]=useState('');
  const [selected,setSelected]=useState({}), [bulkStatus,setBulkStatus]=useState('');
  const pageCheckbox=useRef(null);
  const matching=rows.filter(row=>(!statusFilter||row['Free Site']===statusFilter)&&(!group||row['Product Group']===group)&&
    (!search||SLA_COLUMNS.some(column=>str(row[column]).toLowerCase().includes(search.toLowerCase()))));
  const tableFilters=useColumnFilters(matching,SLA_COLUMNS),filtered=tableFilters.rows;
  const pages=Math.max(1,Math.ceil(filtered.length/25)), currentPage=Math.min(page,pages-1);
  const pageRows=filtered.slice(currentPage*25,(currentPage+1)*25);
  const selectable=filtered.filter(row=>row['Order Number']);
  const selectablePage=pageRows.filter(row=>row['Order Number']);
  const selectedRows=Object.values(selected), selectedCount=selectedRows.length;
  const checkedPage=selectablePage.filter(row=>selected[slaRowKey(row)]).length;
  const allPage=selectablePage.length>0&&checkedPage===selectablePage.length;
  useEffect(()=>{setPage(0);setSelected({});setBulkStatus('');},[search,group,statusFilter,tableFilters.state]);
  useEffect(()=>{if(pageCheckbox.current)pageCheckbox.current.indeterminate=checkedPage>0&&!allPage;},[checkedPage,allPage]);
  const selectRows=(items,checked)=>{
    setEditing(null);setError('');setMessage('');
    setSelected(previous=>{const next={...previous};items.forEach(row=>{if(checked)next[slaRowKey(row)]=row;else delete next[slaRowKey(row)];});return next;});
  };
  const save=async(items,status)=>{
    setSaving(true);setError('');setMessage('');
    try{const result=await onSave(items,status);setMessage(result);setEditing(null);setSelected({});setBulkStatus('');}
    catch(e){setError(e.message);}
    finally{setSaving(false);}
  };
  return <section className="sla-orders" aria-label="SLA order details">
    <div className="section-heading"><div><h3>SLA order details</h3><p className="muted">Edit an order, or select several orders to update their SLA status together.</p></div></div>
    {message&&<div className="notice success" role="status"><Check size={16}/>{message}</div>}
    {error&&<div className="notice error" role="alert">{error}</div>}
    {editing&&<div className="sla-editor" role="group" aria-label={`Edit SLA for order ${editing['Order Number']}`}>
      <div><strong>Order {editing['Order Number']}</strong><p className="muted">{editing['Product Group']} · Out Time: {editing['Out Time']}</p></div>
      <label>Free Site (SLA status)<select aria-label="Edit Free Site" value={draft} disabled={saving} onChange={e=>setDraft(e.target.value)}><option>On Time</option><option>Missing</option></select></label>
      <button className="primary" onClick={()=>save(editing,draft)} disabled={saving||running||draft===editing['Free Site']}>{saving?<LoaderCircle size={16} className="spin"/>:<Check size={16}/>} {saving?'Saving…':'Save SLA'}</button>
      <button className="secondary" disabled={saving} onClick={()=>{setEditing(null);setError('');}}>Cancel</button>
    </div>}
    {running&&<p className="muted">SLA editing requires a live connection and an idle workspace.</p>}
    <div className="filter-toolbar">
      <div className="search-input"><Search size={16}/><input aria-label="Search SLA orders" placeholder="Search order or product" value={search} disabled={saving} onChange={e=>setSearch(e.target.value)}/></div>
      <select aria-label="Filter SLA product group" value={group} disabled={saving} onChange={e=>setGroup(e.target.value)}><option value="">All products</option><option>Full Title</option><option>Remaining Products</option></select>
      <span className="row-tally">{filtered.length} / {rows.length} orders</span>
    </div>
    {selectedCount>0&&<div className="sla-bulk-editor" role="group" aria-label="Update selected SLA orders">
      <div><strong>{selectedCount} orders selected</strong><p className="muted">Selections carry across pages. Changing filters clears the selection.</p>
        {selectedCount<selectable.length&&<button className="text-button" disabled={saving||running} onClick={()=>selectRows(selectable,true)}>Select all {selectable.length} matching orders</button>}
      </div>
      <label>Set selected orders to<select aria-label="Bulk SLA status" value={bulkStatus} disabled={saving} onChange={e=>setBulkStatus(e.target.value)}><option value="">Choose status</option><option>On Time</option><option>Missing</option></select></label>
      <button className="primary" disabled={saving||running||!bulkStatus} onClick={()=>save(selectedRows,bulkStatus)}>{saving?<LoaderCircle size={16} className="spin"/>:<Check size={16}/>} {saving?'Saving…':`Update ${selectedCount} selected`}</button>
      <button className="secondary" disabled={saving} onClick={()=>{setSelected({});setBulkStatus('');setError('');}}>Clear selection</button>
    </div>}
    <div className="table-scroll"><FilterableTable controls={tableFilters} columnNames={[null,...SLA_COLUMNS,null]} aria-label="SLA orders"><thead><tr><th className="sla-check"><input ref={pageCheckbox} type="checkbox" aria-label="Select all orders on this page" checked={allPage} disabled={saving||running||!selectablePage.length} onChange={e=>selectRows(selectablePage,e.target.checked)}/></th>{SLA_COLUMNS.map(column=><th key={column}>{column==='Free Site'?'Free Site / SLA':column}</th>)}<th>Action</th></tr></thead>
      <tbody>{pageRows.map(row=><tr key={slaRowKey(row)} className={selected[slaRowKey(row)]?'sla-selected':''}>
        <td className="sla-check"><input type="checkbox" aria-label={`Select order ${row['Order Number']}`} checked={!!selected[slaRowKey(row)]} disabled={saving||running||!row['Order Number']} onChange={e=>selectRows([row],e.target.checked)}/></td>
        {SLA_COLUMNS.map(column=><td key={column} title={str(row[column])}>{column==='Free Site'?<span className={`sla-badge ${row[column]==='On Time'?'on-time':'missed'}`}>{row[column]}</span>:str(row[column])||'—'}</td>)}
        <td><button className="secondary" aria-label={`Edit SLA for order ${row['Order Number']}`} disabled={saving||running||!row['Order Number']} onClick={()=>{setSelected({});setBulkStatus('');setEditing(row);setDraft(row['Free Site']);setError('');setMessage('');}}>Edit</button></td>
      </tr>)}</tbody></FilterableTable>{!filtered.length&&<div className="table-empty">No matching SLA orders</div>}</div>
    <div className="table-footer"><span>Page {currentPage+1} of {pages}</span><div className="inline"><button className="secondary" aria-label="Previous SLA page" disabled={currentPage===0} onClick={()=>setPage(currentPage-1)}><ChevronLeft size={16}/>Previous</button><button className="secondary" aria-label="Next SLA page" disabled={currentPage>=pages-1} onClick={()=>setPage(currentPage+1)}>Next<ChevronRight size={16}/></button></div></div>
  </section>;
}

function MonthlyOrders({preview,running,reportMode='tracker'}) {
  const [detail,setDetail]=useState(null);
  const [history,setHistory]=useState([]), [error,setError]=useState(''), [month,setMonth]=useState('');
  const [loading,setLoading]=useState(true), [snapshot,setSnapshot]=useState(null);
  const [refreshId,setRefreshId]=useState(0), [saving,setSaving]=useState(false);
  const savePending=useRef(false), reportVersion=useRef(0);
  useEffect(()=>{
    let active=true, busy=false;
    setLoading(true);
    const refresh=async()=>{
      if(busy||savePending.current)return;
      busy=true;
      const version=reportVersion.current;
      try{
        const data=await api('/api/monthly-orders');
        if(active&&version===reportVersion.current){setHistory(data.rows);setSnapshot(data);setError(data.sla_error||'');setMonth(current=>current||data.rows.find(row=>row.Month===new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit'}).format(new Date()))?.Month||data.rows[0]?.Month||'');}
      }catch(e){if(active&&version===reportVersion.current){setSnapshot(previous=>previous?{...previous,offline:true}:previous);setError(e.message);}}
      finally{busy=false;if(active)setLoading(false);}
    };
    refresh();
    const timer=setInterval(refresh,30000);
    return()=>{active=false;clearInterval(timer);};
  },[preview?.id,refreshId,running]);

  const saveSla=async(row,status)=>{
    savePending.current=true;setSaving(true);reportVersion.current++;
    try{
      const mode=snapshot?.mode||reportMode;
      const order=item=>({order_number:item['Order Number'],completion_date:item.completion_date,expected_status:item['Free Site'],
        ...(mode==='excel'?{record_key:item._record_key}:{})});
      const bulk=Array.isArray(row);
      const result=await api(bulk?'/api/sla-comments/bulk':'/api/sla-comments',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify(bulk?{orders:row.map(order),status,mode}:{...order(row),status,mode})});
      reportVersion.current++;setHistory(result.rows);setError('');
      return result.message;
    }finally{savePending.current=false;setSaving(false);}
  };

  const currentMonth=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit'}).format(new Date());
  const selectedMonth=history.find(m=>m.Month===month)||history.find(m=>m.Month===currentMonth)||history[0];
  const columns=selectedMonth?.columns||[];
  const names=MONTHLY_SERIES.map(series=>series.name);
  function showMetric(name){
    const rows=selectedMonth?.rows||[];
    const ids=field=>new Set((selectedMonth?.[field]||[]).map(value=>str(value).trim().toLowerCase()));
    const completed=ids(selectedMonth?.completed_keys?'completed_keys':'completed_ids'),unchanged=ids(selectedMonth?.unchanged_keys?'unchanged_keys':'unchanged_ids');
    let matching=rows;
    if(name==='Completed Orders')matching=rows.filter(row=>completed.has(normalized(orderKey(row))));
    if(name==='Unchanged')matching=rows.filter(row=>unchanged.has(normalized(orderKey(row))));
    if(name==='Awaiting for Clarification')matching=rows.filter(row=>orderStatus(row)==='awaiting for clarification');
    if(name.startsWith('SLA ')){
      const result=name==='SLA On Time'?'On Time':'Missing';
      setDetail({title:`${name} · ${selectedMonth?.MonthLabel||selectedMonth?.Month}`,slaStatus:result});
      return;
    }
    setDetail({title:`${name} · ${selectedMonth?.MonthLabel||selectedMonth?.Month}`,rows:matching});
  }

  return <section className="daily-orders"><OfflineNotice snapshot={snapshot}/>{snapshot&&!snapshot.offline&&<p className="report-context">{snapshot.source||'Google Sheets'} production · {snapshot.updated_at?`Refreshed ${new Date(snapshot.updated_at).toLocaleString()}`:'Refresh time unavailable'}</p>}
    {reportMode==='excel'&&<div className="notice">Import Excel report: all statuses from your saved files are included. Use Import files to replace an updated workbook or remove a saved file.</div>}
    {error&&<div className="notice error">{error}</div>}
    {reportMode==='tracker'&&<MonthlyMaintenance month={selectedMonth?.Month} running={running||saving||snapshot?.offline} onChanged={()=>setRefreshId(value=>value+1)}/>}
    {loading?<LoadingScreen title="Loading monthly orders..."/>:<>
      <div className="section-heading"><h2>Monthly production orders</h2><div className="monthly-actions"><a className="secondary" href="/api/export/report?sheet=Monthly%20Orders" download>Download Monthly Orders</a><label>Month<select aria-label="Monthly orders date" disabled={saving} value={selectedMonth?.Month||''} onChange={e=>setMonth(e.target.value)}>{history.map(m=><option key={m.Month} value={m.Month}>{m.MonthLabel || m.Month}</option>)}</select></label><MonthlyDownload month={selectedMonth?.Month} disabled={running||saving||snapshot?.offline}/></div></div>
      <div className="metrics">{names.slice(0,4).map((name,index)=><button type="button" className={`metric metric-action ${['green','gold','gray','purple'][index]}`} key={name} disabled={!selectedMonth} onClick={()=>showMetric(name)}><span>{name}</span><strong>{selectedMonth?.[name]??(error?'—':0)}</strong><small>{monthlyPercentage(selectedMonth,name)} of {selectedMonth?.['Month Orders']??0} month orders</small></button>)}</div>
      <p className="report-context">SLA percentages use completed orders with an On Time or Missed result. Orders without an SLA result are excluded.</p><div className="section-heading"><h2>SLA results</h2><button className="secondary" disabled={saving} onClick={()=>setRefreshId(value=>value+1)}>Refresh SLA</button></div>
      <div className="metrics sla-metrics">{names.slice(4).map(name=>{const value=name==='SLA On Time'?'On Time':'Missing';return <button className={`metric sla-metric ${value==='On Time'?'green':'red'}`} key={name} disabled={saving||!selectedMonth} aria-haspopup="dialog" onClick={()=>showMetric(name)}><span>{name}</span><strong>{selectedMonth?.[name]??(error?'—':0)}</strong><small>{monthlyPercentage(selectedMonth,name)} of {(selectedMonth?.['SLA On Time']||0)+(selectedMonth?.['SLA Missed']||0)} SLA results</small></button>;})}</div>
      {detail&&(detail.slaStatus
        ? <Dialog title={detail.title} onClose={()=>{if(!saving)setDetail(null);}} className="detail-dialog orders-detail-dialog"><div className="dialog-content">
            <SlaOrdersTable key={detail.title} rows={selectedMonth?.sla_rows||[]} statusFilter={detail.slaStatus} onSave={saveSla} running={running||snapshot?.offline}/>
          </div></Dialog>
        : <SideDrawer key={detail.title} {...detail} columns={columns} onClose={()=>setDetail(null)}/>)}
    </>}
  </section>;
}


export function AdvancedChart(props){const [open,setOpen]=useState(true);return <details className="analytics-status advanced-chart" open={open} onToggle={e=>setOpen(e.currentTarget.open)}><summary>Custom chart · group, format and spacing</summary>{open&&<Chart {...props}/>}</details>;}

export {DataTable, FilterPanel, DailyOrders, MonthlyOrders, OverviewDashboard, SideDrawer};
