import React,{useState} from 'react';
import {labels,stamp,title} from '../gsheet_dashboard/frontend/src/searchfixReport.js';

const key=number=>String(number||'').trim().toUpperCase();
export function LiveSearchFixRows({data,queue}){
  const active=new Map();
  for(const row of queue.rows)if(row.active)active.set(key(row.number),row);
  const matches=new Map();
  for(const row of data.rows){
    const number=key(row.number);
    if(!matches.has(number))matches.set(number,[]);
    matches.get(number).push(row);
  }
  return Array.from(active,([number,row])=>{
    const candidates=matches.get(number)||[];
    // An order number alone cannot distinguish two different SearchFix assessments.
    if(candidates.length===1)return {...candidates[0],product:row.product};
    return {number:row.number,product:row.product,finding:candidates.length?
      'Multiple matches. Select All SearchFix and search for this number.':'No matching SearchFix result for this order.'};
  });
}

export default function LiveSearchFix({data,queue,act,busy}){
  const [filter,setFilter]=useState('clarifications');
  const [query,setQuery]=useState('');
  const [review,setReview]=useState(null);
  const matched=LiveSearchFixRows({data,queue});
  const active=data.rows.filter(r=>r.presence==='active');
  const source=filter==='clarifications'?matched:filter==='active'?active:data.rows;
  const rows=source.filter(r=>[r.number,r.category,r.product,r.finding].join(' ').toLowerCase().includes(query.toLowerCase().trim()));
  const admin=queue.role!=='employee';
  return <section className="panel sf-sample">
    <div className="line">
      <h2>Shared SearchFix results</h2>
      <small>{data.last?'Last queue check '+stamp(data.last)+' IST':'No saved SearchFix check'}</small>
      {admin&&(!queue.team||queue.team.sharing)&&<button className="primary" disabled={!data.available||busy||data.running}
        onClick={()=>act('sf:start')}>{data.running?'Checking…':data.hasKey?'Start analysis':'Check SearchFix queue'}</button>}
    </div>
    <p>{filter==='clarifications'?'Active clarifications matched by order number. A missing assessment is shown as Unmatched.':
      'SearchFix uses its own TitleVision queue and saved analysis history.'}</p>
    <nav className="line sf-scope">
      {[[ 'clarifications','Active clarifications',matched.length],['active','Active SearchFix',active.length],
        ['all','All SearchFix',data.rows.length]].map(([value,label,count])=>
        <button key={value} aria-pressed={filter===value} onClick={()=>{setFilter(value);setReview(null);setQuery('');}}>{label} ({count})</button>)}
      <input className="push" type="search" aria-label="Search findings" placeholder="Order, product or finding"
        value={query} onChange={e=>setQuery(e.target.value)}/>
    </nav>
    <table><thead><tr><th>Order / Product</th><th>Finding</th><th>SearchFix status</th><th>{queue.team?'Team review':'Local review'}</th></tr></thead>
      <tbody>{rows.map(r=>{
        const id=JSON.stringify([r.number,r.runId,r.index]);
        return <tr key={id}>
          <td><strong>{r.number}</strong><small>{r.product}</small></td>
          <td>{r.category&&<strong>{title(r.category)}</strong>}<div>{r.finding||'—'}</div></td>
          <td>{r.status?<span className="pill" data-result={r.status}>{labels[r.status]||title(r.status)}</span>:'Unmatched'}
            {!!r.reviewed&&<small>Original · {labels[r.original]||r.original}</small>}</td>
          <td>{r.ready?review?.key===id?<form onSubmit={async e=>{
            e.preventDefault();
            const {key,...input}=review;
            if(await act('sf:review',input))setReview(null);
          }}>
            <select aria-label="Decision" value={review.status} onChange={e=>setReview({...review,status:e.target.value})}>
              <option value="ACCEPTED">Accepted</option><option value="DISPUTED">Disputed</option>
            </select>
            <input aria-label="Review note" maxLength={2000} placeholder="Review note" value={review.reason} onChange={e=>setReview({...review,reason:e.target.value})}/>
            <button disabled={busy||data.running} type="submit" className="primary">Save review</button>
            <button type="button" onClick={()=>setReview(null)}>Cancel</button>
          </form>:<button disabled={busy||data.running} onClick={()=>setReview({key:id,id:r.runId,index:r.index,orderId:r.id,revision:queue.team?.revision,
              reviewCount:r.reviewCount,status:r.status==='DISPUTED'?'DISPUTED':'ACCEPTED',reason:''})}>Review</button>:'—'}
            {!!r.reviewed&&<small>{stamp(r.reviewed)} IST</small>}</td>
        </tr>;
      })}</tbody>
    </table>
    {!rows.length&&<p>No orders in this view.</p>}
  </section>;
}
