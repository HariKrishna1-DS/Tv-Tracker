import storage from '../storage.cjs';
import {body,meaningful,messageKey,relatedWindow,requestParts,sameCycle,workflow} from './claimContext.js';

const signature=row=>storage.digest(messageKey(row));
const timestamp=row=>row.date+' '+(row.time?.length===5?row.time+':00':row.time);

export function authorRole(row) {
    const author=row.author.trim();
    const employee=/(?:^|[_ -])ads/i.test(author);
    const client=/\b(?:outsource|client|customer)\b|_fai\b/i.test(author);
    if(employee===client) return 'unknown';
    return employee?'employee':'client';
}

const content=row=>body(row.text).replace(/^product\s*\[[^\]]*\]\s*/,'');
const eta=/^(?:eta(?:\s+(?:added|updated) by|\s*[:\-])|due date\s*:)/;
function messageOf(row) {
    const raw=content(row);
    // Strip the ETA header, never a claim headed "Legal Description:".
    return (eta.test(raw)?raw.replace(/^.*?\bdescription\s*:\s*/,''):raw)
        .replace(/\bsend email notification\s*:.*$/,'').trim();
}

const received=message=>!/\b(?:not|never|haven't|hasn't) (?:yet )?received\b/.test(message) &&
    /\b(?:received (?:the )?(?:client |your )?(?:response|clarification|reply)|(?:response|clarification|reply) (?:was )?received)\b/.test(message);

// An ETA can contain a real answer. Never apply these employee rules to
// an outsourced client quoting our earlier message.
function activity(row) {
    const role=authorRole(row);
    if(role!=='employee') return role;
    const message=messageOf(row);
    if(!received(message) && (/\b(?:awaiting|waiting (?:for|on)|pending) (?:a |the )?(?:client['’]s? |client |your )?(?:response|reply|clarification|confirmation|instructions?)\b/.test(message) ||
       /\bcannot complete order\b.*\b(?:please |kindly )?(?:advise|confirm|clarify|how (?:to|should))\b/.test(message) ||
       /\b(?:on hold|contact manager)\b.*\b(?:no response|not received|please (?:advise|confirm))\b/.test(message))) return 'waiting';
    if(!/\b(?:not|never|will|still|pending|cannot|remaining|except|partially|once|if|in progress|unable|awaiting|but|however|need|to be|we can|should|could|would|may|please (?:have|get|ensure|make|send))\b|\?/.test(message) &&
        /\b(?:we (?:have )?(?:corrected|fixed|revised|resolved)|(?:corrections?|changes?|fix(?:es)?|issues?|requests?|report|search(?:es)?|documents?) (?:has been |have been |was |were |is |are )?(?:completed|corrected|fixed|revised|resolved|addressed)|(?:corrected|revised) (?:report|documents?) (?:has been |have been )?(?:uploaded|attached|delivered))\b/.test(message)) return 'addressed';
    if(eta.test(content(row)) || received(message) || /\b(?:in progress|being reviewed|will (?:be )?deliver(?:ed)? by|will (?:review|correct|revise|check|update)|working on)\b/.test(message)) return 'update';
    return 'employee';
}

// A local shortcut skips evidence collection entirely. Require a specific
// match, retaining names, document types and complete record references.
// Ambiguous prose goes through the ordinary client analysis instead.
function subject(text) {
    return text.replace(/^(?:hello|hi|dear team)[,\s]+/,'')
        .replace(/\b(?:please|kindly|check|verify|confirm|advise|about|regarding|the|missing|incorrect|we|have|has|been|was|were|is|are|corrected|fixed|revised|resolved|completed|addressed)\b/g,' ')
        .replace(/[,.!?;:]+(?=\s|$)/g,' ').replace(/\s+/g,' ').trim();
}

function allCompleted(message,parts) {
    const scope=message.replace(/^we (?:have )?(?:corrected|fixed|resolved) /,'')
        .replace(/ (?:have been |were |are )?(?:completed|corrected|fixed|resolved|addressed)[.!]*$/,'');
    return /^(?:both|all|every) (?:the )?(?:items?|requests?|fixes|issues?|corrections?|changes?|points?)[.!]*$/.test(scope) &&
        (!scope.startsWith('both ') || parts.length===2);
}

function holdSubject(message) {
    return message.replace(/^on hold[\s.:-]*/,'')
        .replace(/^(?:awaiting|waiting for|pending|we have not received) (?:the |a )?(?:client |your )?(?:response|reply|clarification|confirmation|instructions?)(?: to inquiry(?: sent [\d/]+)?)?[\s.:-]*/,'')
        .replace(/^cannot complete order[\s.:-]*/,'')
        .replace(/(?:please |kindly )?advise how (?:we should|to) proceed[.!?]*$/,'').trim();
}

function coversRequest(response,client) {
    const kind=activity(response);
    if(!['addressed','waiting'].includes(kind) || !relatedWindow(response,client) ||
        (workflow(response) && workflow(client) && workflow(response)!==workflow(client))) return false;
    const message=messageOf(response);
    const request=content(client);
    const parts=requestParts(request);
    if(kind==='addressed' && allCompleted(message,parts)) return true;
    let answer=message;
    if(kind==='waiting') {
        answer=holdSubject(message);
        // An explicit order-wide hold has no narrower subject.
        if(!answer) return true;
        // The update workflow asks why two reports share an effective date.
        if(/^(?:prior|previous|old)(?: update report)? (?:and|vs|&) (?:new|current) update reports?$/.test(subject(request)) &&
            /^(?:(?:prior|previous) and (?:current|new) )?effective dates (?:match|same|identical)$/.test(subject(answer))) return true;
    }
    if(parts.length>1 || /\b(?:and|also|or)\b|[;"“”]/.test(request)) return false;
    const target=subject(request);
    return !!target && !/^(?:it|this|that|order|report|documents?|issues?|corrections?|search|request|attached|files?)$/.test(target) &&
        target===subject(answer);
}

const followUp=text=>/\b(?:continue|proceed|as (?:advised|requested|discussed)|previous|earlier|above|below|same (?:request|issue)|clarification|again|still|as noted|per your|in response|yes)\b|\bno\s*[,!.]/i.test(text);

// Selection and queue comparison share the same timeline. Keep IDs tied to
// the original visible rows. The saved archive never supplies a new request.
export function conversation(comments,history=[]) {
    const seen=new Set();
    const rows=comments.map((comment,index)=>({...comment,id:'C'+(index+1),sourceIndex:index}))
        .filter(meaningful).sort((a,b)=>timestamp(b).localeCompare(timestamp(a)) || a.sourceIndex-b.sourceIndex)
        .filter(row=>{
            const key=timestamp(row)+' '+messageKey(row);
            if(seen.has(key)) return false;
            seen.add(key);
            return true;
        });
    const latest=rows[0];
    if(!latest) return {candidates:[],context:[]};
    // Only look through a contiguous block of known employee messages.
    // A different task label on this order is not evidence of a resolution.
    const previous=rows.find(row=>authorRole(row)!=='employee');
    const current=previous && previous!==latest && authorRole(previous)==='client' &&
        (sameCycle(latest,previous) || relatedWindow(latest,previous));
    const response=rows.find(row=>activity(row)!=='update' && (current || relatedWindow(latest,row))) || latest;
    const update=latest!==response?latest:null;
    const partial=current && response!==previous && (timestamp(response)===timestamp(previous) ||
        !coversRequest(response,previous) || (activity(response)==='waiting' &&
            rows.slice(0,rows.indexOf(response)).some(row=>received(messageOf(row)))));
    const first=partial?previous:response;
    const kind=activity(first);
    const reply=kind==='client' && followUp(first.text);
    // Keep one recent status update for context, without letting a backlog
    // of ETA rows or workflow mirrors crowd out the actual request.
    const required=new Set([first,update,response].filter(Boolean));
    const nearby=rows.filter(row=>!required.has(row) && relatedWindow(first,row) &&
        activity(row)!=='update' && (reply || row.sourceIndex<15)).slice(0,15-required.size);
    const candidates=rows.filter(row=>required.has(row) || nearby.includes(row));
    const context=[];
    if(reply && candidates.length<15) {
        const known=new Set(candidates.map(messageKey));
        for(const row of [...history].filter(meaningful).sort((a,b)=>timestamp(b).localeCompare(timestamp(a)))) {
            if(!relatedWindow(first,row) || timestamp(row)>=timestamp(first) || activity(row)==='update' ||
                known.has(messageKey(row))) continue;
            known.add(messageKey(row));
            context.push({author:row.author,date:row.date,time:row.time,text:row.text.slice(0,1200)});
            if(context.length===3) break;
        }
    }
    return {first,kind,candidates,context,update,partialReply:partial?response:null};
}

// TitleVision times are local to the queue. Compare only with other portal
// timestamps. Identical comments on two workflow IDs are one request.
export function threadHead(comments) {
    if(!comments?.length) return null;
    const {first:action,kind,candidates}=conversation(comments);
    // A scan containing only system events still needs a timestamp for
    // comparison when the first real client request arrives.
    const first=action || comments.filter(row=>row?.text && row.author)
        .sort((a,b)=>timestamp(b).localeCompare(timestamp(a)))[0];
    if(!first || !/^\d{4}-\d\d-\d\d$/.test(first.date) || !/^\d\d:\d\d(?::\d\d)?$/.test(first.time)) return null;
    const stamp=timestamp(first);
    const tied=(action?candidates:[first]).filter(row=>timestamp(row)===stamp).map(signature);
    return {stamp,key:signature(first),client:kind==='client',tied};
}

export function nextClientRequest(snapshot,previous) {
    if(!previous || !snapshot || snapshot.commentsIncomplete || snapshot.commentsVisible===false) return null;
    const rows=snapshot.comments || [];
    const head=threadHead(rows);
    if(!head?.client || head.stamp<previous.stamp) return null;
    if(head.key===previous.key) {
        // A mirror by itself is not a new request. The same words *after*
        // an intervening hold or completed fix can be a genuine follow-up.
        if(head.stamp===previous.stamp) return null;
        const {first,candidates}=conversation(rows);
        if(!candidates.some(row=>timestamp(row)>previous.stamp && timestamp(row)<head.stamp &&
            coversRequest(row,first))) return null;
    }
    // On a same-second tie, only accept a newly prepended row when the
    // previously selected row is still visible behind it.
    if(head.stamp===previous.stamp && (previous.tied?.includes(head.key) || !head.tied.includes(previous.key))) return null;
    return head;
}
