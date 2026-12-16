export const labels={ACCEPTED:'Accepted',DISPUTED:'Disputed',REVIEW_REQUIRED:'Needs review',
  IGNORED:'Ignored',QUEUED:'Queued',ACTIVE:'Analyzing',SKIPPED:'Already analyzed'};
export const title=value=>value?.toLowerCase().replaceAll('_',' ').replace(/^./,c=>c.toUpperCase());
const istDate=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit'});
export const firstDay=order=>order.firstSeen ? istDate.format(order.firstSeen) : '';
export const stamp=time=>time ? new Date(time).toLocaleString('en-IN',{dateStyle:'medium',timeStyle:'medium',timeZone:'Asia/Kolkata'}) : '';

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
