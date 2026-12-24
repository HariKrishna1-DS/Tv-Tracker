export const labels={ACCEPTED:'Accepted',DISPUTED:'Disputed',REVIEW_REQUIRED:'Needs review',
  IGNORED:'Ignored',QUEUED:'Queued',ACTIVE:'Analyzing',SKIPPED:'Already analyzed'};
export const queueLabels={active:'Active in TitleVision',absent:'Not in last queue check'};
export const isClientTask=order=>order?.decisionBasis==='CLIENT_TASK' && order.status==='ACCEPTED' && !order.review;
export const title=value=>value?.toLowerCase().replaceAll('_',' ').replace(/^./,c=>c.toUpperCase());
const istDate=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit'});
export const firstDay=order=>order.firstSeen ? istDate.format(order.firstSeen) : '';
export const stamp=time=>time ? new Date(time).toLocaleString('en-IN',{dateStyle:'medium',timeStyle:'medium',timeZone:'Asia/Kolkata'}) : '';

const documentLabels={TA:'Typing Assistant text',PA:'PA snapshot',PACER:'PACER',THR:'THR',
  TYPED_REPORT:'Typed Report',SEARCH_PACKAGE:'Search Package',HOA_DOCUMENT:'HOA document'};
export const documentName=type=>documentLabels[type]||title(type);

// Count a source once across claims, pages and retries. A verified negative
// search is a completed read, while a download alone proves nothing.
export function documentReport(result) {
  const check=result.documentCheck,documents=result.documents||[],issues=result.issues||[];
  const required=[...new Set(issues.flatMap(issue=>issue.requiredDocuments||[]))];
  const listed=documents.filter(file=>file.type==='LISTED');
  const mode=check?.mode || (listed.length?'list':result.decisionBasis==='CLIENT_TASK'?'comment':'history');
  const warnings=check?.warnings || documents.filter(file=>file.type==='Unavailable').map(file=>file.name);
  const sources=documents.filter(file=>!['LISTED','Unavailable'].includes(file.type));
  const rows=new Map();
  for(const issue of issues) for(const item of issue.evidence||[]) {
    if(!item.document || item.relatedClaim) continue;
    if(!rows.has(item.document)) rows.set(item.document,[]);
    rows.get(item.document).push(item);
  }
  const groups={analyzed:[],partial:[],verification:[],unreadable:[],unavailable:[],incomplete:[],skipped:[],unknown:[]};
  for(const file of sources) {
    if(file.unavailable) {
      if(file.failureKind==='unreadable') groups.unreadable.push({...file,note:'Could not open the downloaded file.'});
      else if(file.failureKind==='unavailable') groups.unavailable.push({...file,note:'Could not retrieve this file.'});
      else groups.skipped.push({...file,note:'Could not retrieve or open this file.'});
      continue;
    }
    const matches=rows.get(file.name)||[];
    const errors=matches.filter(item=>item.field==='documentAnalysisStatus'||item.evidenceStatus==='UNREADABLE');
    const read=matches.some(item=>item.field!=='documentAnalysisStatus' &&
      (['CITED','NO_MATCH','CONFLICTING'].includes(item.evidenceStatus)||(!item.evidenceStatus && item.quotedText)));
    if(errors.length) {
      const category=item=>{
        if(item.failureKind==='verification' || /quot(?:e|ation)|different page|cited page/i.test(item.finding)) return 'verification';
        if(item.failureKind==='unreadable' || item.evidenceStatus==='UNREADABLE' || /could not read|unreadable/i.test(item.finding)) return 'unreadable';
        return 'incomplete';
      };
      const notes=errors.map(item=>(item.page?'Page '+item.page+' · ':'')+(item.finding||'No usable result.'));
      const key=read?'partial':errors.map(category).includes('verification')?'verification':category(errors[0]);
      groups[key].push({...file,note:[...new Set(notes)].join(' ')});
    } else if(read) {
      groups.analyzed.push(file);
    } else if(mode==='files') {
      groups.skipped.push({...file,note:'Collected but skipped before document analysis.'});
    } else groups.unknown.push(file);
  }
  const missing=check?.missing||[],absent=check?.absentTypes||[];
  const unverified=missing.filter(type=>!absent.includes(type) && !sources.some(f=>f.type===type && f.failureKind));
  return {mode,required,missing,absent,unverified,warnings,listed,groups,total:sources.length};
}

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
  const counts={total:orders.length,accepted:0,instructions:0,disputed:0,review:0,ignored:0,pending:0,skipped:0};
  for(const order of orders) {
    const field={ACCEPTED:'accepted',DISPUTED:'disputed',REVIEW_REQUIRED:'review',IGNORED:'ignored',SKIPPED:'skipped'}[order.status];
    counts[field || 'pending']++;
    if(isClientTask(order)) counts.instructions++;
  }
  return counts;
}

export function findings(orders) {
  const groups=new Map();
  for(const order of orders) {
    if(isClientTask(order) || !['ACCEPTED','DISPUTED','REVIEW_REQUIRED'].includes(order.status)) continue;
    for(const category of new Set((order.categories || []).filter(Boolean))) {
      if(!groups.has(category)) groups.set(category,[]);
      groups.get(category).push(order);
    }
  }
  return [...groups].map(([category,items])=>({category,...totals(items)}))
    .sort((a,b)=>b.total-a.total || a.category.localeCompare(b.category));
}
