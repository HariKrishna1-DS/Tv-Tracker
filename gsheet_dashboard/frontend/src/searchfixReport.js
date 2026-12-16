export const labels={ACCEPTED:'Accepted',DISPUTED:'Disputed',REVIEW_REQUIRED:'Needs review',
  IGNORED:'Ignored',QUEUED:'Queued',ACTIVE:'Analyzing',SKIPPED:'Already analyzed'};
export const queueLabels={active:'Active in TitleVision',absent:'Not in last queue check'};
export const title=value=>value?.toLowerCase().replaceAll('_',' ').replace(/^./,c=>c.toUpperCase());
const istDate=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit'});
export const firstDay=order=>order.firstSeen ? istDate.format(order.firstSeen) : '';
export const stamp=time=>time ? new Date(time).toLocaleString('en-IN',{dateStyle:'medium',timeStyle:'medium',timeZone:'Asia/Kolkata'}) : '';

export function savedReason(result) {
  const primary=typeof result?.reason==='string' ? result.reason.trim() : '';
  const reason=primary || result?.issues?.find(issue=>issue.decision===result.status && issue.reason)?.reason;
  // Older previews saved a generic verdict even when the evidence named the file.
  if(reason?.startsWith('The supplied evidence could not be processed')) {
    const failed=result.issues?.flatMap(issue=>issue.evidence||[]).filter(item=>item.field==='documentAnalysisStatus')||[];
    const names=[...new Set(failed.map(item=>item.document).filter(Boolean))];
    if(names.length) {
      const detail=failed[0].finding;
      return 'Could not verify '+new Intl.ListFormat('en').format(names)+'.'+
        (names.length===1 && detail && !/^(Source analysis failed|The source could not be read):/.test(detail)?' '+detail:'');
    }
  }
  return reason||'';
}

export function totals(orders) {
  const counts={total:orders.length,accepted:0,disputed:0,review:0,ignored:0,pending:0,skipped:0};
  for(const order of orders) {
    const field={ACCEPTED:'accepted',DISPUTED:'disputed',REVIEW_REQUIRED:'review',IGNORED:'ignored',SKIPPED:'skipped'}[order.status];
    counts[field || 'pending']++;
  }
  return counts;
}

export function findings(orders) {
  const groups=new Map();
  for(const order of orders) {
    if(!['ACCEPTED','DISPUTED','REVIEW_REQUIRED'].includes(order.status)) continue;
    for(const category of new Set((order.categories || []).filter(Boolean))) {
      if(!groups.has(category)) groups.set(category,[]);
      groups.get(category).push(order);
    }
  }
  return [...groups].map(([category,items])=>({category,...totals(items)}))
    .sort((a,b)=>b.total-a.total || a.category.localeCompare(b.category));
}
