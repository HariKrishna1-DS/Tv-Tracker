import storage from '../storage.cjs';

// The model still selects a comment and role during analysis. These local
// comparisons only decide whether an already assessed order needs another run.
export function recentCommentCandidates(comments) {
    if (!Array.isArray(comments) || !comments.length) throw new Error('No comments supplied.');
    return comments.map((comment,index)=>({...comment,id:'C'+(index+1),sourceIndex:index}))
        .sort((a,b)=>(String(b.date||'')+' '+String(b.time||'')).localeCompare(String(a.date||'')+' '+String(a.time||'')) || a.sourceIndex-b.sourceIndex)
        .slice(0,15);
}

const body=text=>text.replace(/<br\s*\/?>/gi,' ').replace(/\(\s*WFID\s*:\s*\d+\s*\)/gi,' ')
    .replace(/\s+/g,' ').trim().toLowerCase();
function meaningful(row) {
    return row?.author && row.text?.trim() && !/^(?:OWLServiceUser|system|auto[_ -])/i.test(row.author) &&
        !/^(?:ok(?:ay)?|noted|thanks|thank you|acknowledged|received)?[\s,.!]*$/i.test(
            body(row.text).replace(/^product\s*\[[^\]]*\]\s*/,'')) &&
        !/^(?:suspend:|.*\bTV auto[ -]?suspend\b|.*\bSoftRejectManagerInsertTaskType\b)/i.test(row.text);
}

const signature=row=>storage.digest(row.author.trim().toLowerCase()+'\n'+body(row.text));
const timestamp=row=>row.date+' '+(row.time?.length===5?row.time+':00':row.time);

// TitleVision times are local to the queue. Compare only with other portal
// timestamps. Identical comments on two workflow IDs are one request.
export function threadHead(comments) {
    if(!comments?.length) return null;
    const rows=recentCommentCandidates(comments).filter(meaningful);
    const first=rows[0];
    if(!first || !/^\d{4}-\d\d-\d\d$/.test(first.date) || !/^\d\d:\d\d(?::\d\d)?$/.test(first.time)) return null;
    const stamp=timestamp(first);
    const author=first.author.trim().toLowerCase();
    const client=/\b(?:outsource|client|customer)\b|_fai\b/i.test(author) && !/(?:^|[_ -])ads/i.test(author);
    const tied=rows.filter(row=>timestamp(row)===stamp).map(signature);
    return {stamp,key:signature(first),client,tied};
}

export function nextClientRequest(snapshot,previous) {
    if(!previous || !snapshot || snapshot.commentsIncomplete || snapshot.commentsVisible===false) return null;
    const rows=snapshot.comments || [];
    const head=threadHead(rows);
    if(!head?.client || head.key===previous.key || head.stamp<previous.stamp) return null;
    // On a same-second tie, only accept a newly prepended row when the
    // previously selected row is still visible behind it.
    if(head.stamp===previous.stamp && (previous.tied?.includes(head.key) || !head.tied.includes(previous.key))) return null;
    return head;
}
