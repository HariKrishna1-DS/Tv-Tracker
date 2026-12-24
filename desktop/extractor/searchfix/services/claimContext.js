// Normalize only for matching. Preserve the original text in the archive,
// selected comment and citations. Mirrored workflows differ only by WFID.
export const body=text=>text.replace(/<br\s*\/?>/gi,' ').replace(/\(\s*WFID\s*:\s*\d+\s*\)/gi,' ')
  .replace(/\s+/g,' ').trim().toLowerCase();
export const messageKey=row=>row.author.trim().toLowerCase()+'\n'+body(row.text);

export function meaningful(row) {
  if(!row?.author || !row.text?.trim() || /^(?:OWLServiceUser|system|auto[_ -])/i.test(row.author)) return false;
  const text=body(row.text).replace(/^product\s*\[[^\]]*\]\s*/,'');
  return !/^(?:ok(?:ay)?|noted|thanks|thank you|acknowledged|received)?[\s,.!]*$/i.test(text) &&
    !/^(?:suspend\s*:|auto[ -]?suspend\b)|\b(?:TV auto[ -]?suspend|(?:SoftReject|CancelPartner)ManagerInsertTaskType)\b/i.test(text);
}

const product=row=>row.text.match(/\bproduct\s*\[([^\]]+)\]/i)?.[1].trim().toLowerCase();
export const workflow=row=>row.text.match(/\bWFID\s*:\s*(\d+)/i)?.[1];
export const sameCycle=(current,other)=>Math.abs(Date.parse(current.date)-Date.parse(other.date))<=30*86400000;
export function relatedWindow(current,other) {
  if(workflow(current) && workflow(current)===workflow(other)) return true;
  if(product(current) && product(other) && product(current)!==product(other)) return false;
  // Avoid mixing separate orders for different products or old search cycles.
  return sameCycle(current,other);
}

// All dates compared here are TitleVision wall times, not queue check times.
// Comments often only have minute precision. Never infer sequence within a minute.
export function relationToClaim(timestamp,comment) {
  const at=Date.parse(comment?.date+'T'+comment?.time);
  if(!Number.isFinite(at) || !Number.isFinite(timestamp)) return 'unknown';
  const delta=Math.floor(timestamp/60000)-Math.floor(at/60000);
  return delta>0?'after':delta<0?'before':'same minute';
}

const words=text=>new Set((text.toLowerCase().match(/[a-z0-9]+/g)||[])
  .filter(w=>!/^(?:please|check|review|order|search|this|that|from|with|advise|product|wfid|title|have|there|what|current|missing)$/.test(w) &&
    (w.length>=4 || /^\d{2,}$|^(?:apn|thr|vm|tax|pa)$/i.test(w))));
export function claimContext(issue,analysis,comments) {
  const client=analysis.selectedComment;
  const tokens=words(issue.claim);
  const seen=new Set([messageKey(client)]);
  const ranked=[];
  for(const row of [...analysis.contextCommentsUsed,...comments]) {
    const {text,author,date,time}=row;
    if(!meaningful(row) || !relatedWindow(client,row)) continue;
    const key=messageKey(row);
    if(seen.has(key)) continue;
    seen.add(key);
    const overlap=[...words(text)].filter(word=>tokens.has(word));
    const instruction=/\b(?:instructions?|as per|requested|guidelines?|requirement|checklist|original|unavailable|unable to|not available|revised|corrected|completed|vm)\b/i.test(text);
    const property=/\b(?:apn|parcel|tax id|section|acres?|acreage|legal description)\b/i;
    const priority=row.purpose ? 10 : (property.test(issue.claim)&&property.test(text)?3:0);
    const score=priority+overlap.length+(instruction && overlap.length?2:0);
    if(!score) continue;
    ranked.push({score,entry:{author,date,time,text:text.slice(0,1000),truncated:text.length>1000,
      timing:relationToClaim(Date.parse(date+'T'+time),client)}});
  }
  return ranked.sort((a,b)=>b.score-a.score).slice(0,6).map(item=>item.entry);
}

// A standalone checklist question sometimes follows an instrument request
// without a new heading or even a full stop. Require both explicit intents.
export function separateChecklist(text) {
  const start=text.search(/\b(?:for|as per|per|regarding)\s+(?:the\s+)?(?:no\s+(?:open\s+)?mortgage\s+)?check\s*list\b(?=[\s,:.-]*(?:the\s+)?(?:thr\b|transaction history\b))/i);
  if(start<1 || !/\b(?:instruments?|recording references?|recorded documents?)\b/i.test(text.slice(0,start)) ||
      !/\b(?:not (?:available|attached|provided)|unavailable|missing|absent)\b/i.test(text.slice(start))) return [text];
  return [text.slice(0,start).trim(),text.slice(start).trim()];
}

// Use explicit boundaries only. A decimal acreage or instrument number
// inside a sentence must not turn into a separate client request.
export function requestParts(text) {
  const starts=[];
  for(const match of text.matchAll(/(?:^|[\s.)])(\d{1,2})[.)]\s*(?=[a-z])/gi)) {
    if(Number(match[1])===starts.length+1) starts.push(match.index+match[0].indexOf(match[1]));
  }
  if(starts.length<2) {
    const sections=[...text.matchAll(/(?:^|[.)!?\n]\s*)(vesting|legal description|chain of title|missing documents?|parcel id|tax(?:es)?|probate|liens?|mortgages?|(?:no (?:open )?mortgage )?checklist|thr|transaction history report)\s*:/gi)]
      .map((match,i,all)=>text.slice(match.index+match[0].indexOf(match[1]),all[i+1]?.index).trim());
    if(sections.length) return sections.flatMap(separateChecklist);
    const pair=separateChecklist(text);
    if(pair.length>1) return pair;
    // A partial staff response can cause a second, unnumbered check to
    // disappear. Split only explicit checks about different subjects.
    const checks=text.split(/(?:\s+and\s+|;\s*|[.!?]\s+)(?=(?:also\s+)?(?:(?:please|kindly)\s+)?(?:check|verify|investigate|locate)\s+)/i);
    if(checks.length<2) return [];
    const topics=checks.map(part=>part.match(/\b(?:check|verify|investigate|locate)\s+(?:the\s+)?(?:missing\s+)?(vesting|deed|tax|parcel|legal description|acreage|pacer|patriot|mortgage|lien|probate|thr|plat map|judgment)\b/i)?.[1].toLowerCase());
    return topics.every(Boolean) && new Set(topics).size===checks.length ? checks : [];
  }
  return starts.map((start,i)=>text.slice(start,starts[i+1]).trim()).flatMap(separateChecklist);
}

export function missingParts(text,parsed) {
  if(parsed?.selectedRole!=='CLIENT' || !['ANALYZE','ACCEPTED','DISPUTED'].includes(parsed.disposition)) return false;
  const parts=requestParts(text);
  if(parts.length<2) return false;
  if(!Array.isArray(parsed.issues) || parts.length>parsed.issues.length) return true;
  return parsed.issues.some(i=>typeof i?.claim==='string' && separateChecklist(i.claim).length>1);
}
