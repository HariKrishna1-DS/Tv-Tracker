import React,{useState} from 'react';
import {Controls} from '../gsheet_dashboard/frontend/src/ClarificationOrders.jsx';
import {labels,stamp} from '../gsheet_dashboard/frontend/src/searchfixReport.js';

const decisions=['ACCEPTED','DISPUTED','REVIEW_REQUIRED'];
const status=row=>row.review?.decision||row.status;

export default function SearchFixSample({data,act,busy}){
  const [draft,setDraft]=useState(null);
  const [filter,setFilter]=useState('');
  const [query,setQuery]=useState('');
  const readOnly=data.role==='employee';
  const update=async value=>{
    if(value.action)await act('sf:check');
    else if(await act('sf:configure',{config:value}))setDraft(null);
  };
  const rows=data.rows.filter(row=>(!filter||status(row)===filter) &&
    [row.number,row.category,row.finding].join(' ').toLowerCase().includes(query.trim().toLowerCase()));
  return <div className="clarification-view">
    {data.running&&<div className="progress" role="status">Checking sample report · {data.progress}%<progress max="100" value={data.progress}/></div>}
    <Controls data={data} config={draft||data.config} dirty={!!draft} pending={busy||!data.available}
      readOnly={readOnly} update={update} setConfig={setDraft} controlsLabel="SearchFix controls">
      <div><strong>Sample report</strong><p>Checks use three saved findings. Reviews stay in place after each check.</p></div>
    </Controls>
    <section className="panel sf-sample">
      <div className="line">
        {['',...decisions].map(key=><button key={key} aria-pressed={filter===key} onClick={()=>setFilter(key)}>
          {labels[key]||'All orders'} <b>{data.rows.filter(r=>!key||status(r)===key).length}</b></button>)}
        <input className="push" type="search" aria-label="Search findings" placeholder="Find an order or issue"
          value={query} onChange={e=>setQuery(e.target.value)}/>
      </div>
      <table><thead><tr><th>Order / Issue</th><th>Finding</th><th>Original result</th><th>Team review</th></tr></thead>
        <tbody>{rows.map(row=><tr key={row.number}>
          <td><strong>{row.number}</strong><small>{row.category}</small></td>
          <td>{row.finding}</td>
          <td><span className="pill" data-result={row.status}>{labels[row.status]}</span></td>
          <td><select aria-label={'Review '+row.number} value={row.review?.decision||''}
            disabled={busy||data.running||!data.available}
            onChange={e=>act('sf:review',{number:row.number,decision:e.target.value,version:data.version})}>
            <option disabled value="">Select decision</option>
            {decisions.map(key=><option key={key} value={key}>{labels[key]}</option>)}
          </select>{row.review&&<small>{row.review.by} · {stamp(row.review.at)} IST</small>}</td>
        </tr>)}</tbody>
      </table>
      {!rows.length&&<p>{data.last?'No matching orders.':'Waiting for the first sample check.'}</p>}
    </section>
  </div>;
}
