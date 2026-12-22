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
  const seen=new Set([client.text.trim()]);
  const ranked=[];
  for(const row of [...analysis.contextCommentsUsed,...comments]) {
    const {text,author,date,time}=row;
    if(!text || !author || seen.has(text.trim()) || /auto[- ]?suspend|softrejectmanagerinserttasktype/i.test(text)) continue;
    seen.add(text.trim());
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

// Use explicit boundaries only. A decimal acreage or instrument number
// inside a sentence must not turn into a separate client request.
export function requestParts(text) {
  const starts=[];
  for(const match of text.matchAll(/(?:^|[\s.)])(\d{1,2})[.)]\s*(?=[a-z])/gi)) {
    if(Number(match[1])===starts.length+1) starts.push(match.index+match[0].indexOf(match[1]));
  }
  if(starts.length<2) {
    return [...text.matchAll(/(?:^|[.)!?\n]\s*)(vesting|legal description|chain of title|missing documents?|parcel id|tax(?:es)?|probate|liens?|mortgages?)\s*:/gi)]
      .map((match,i,all)=>text.slice(match.index+match[0].indexOf(match[1]),all[i+1]?.index).trim());
  }
  return starts.map((start,i)=>text.slice(start,starts[i+1]).trim());
}

export function missingParts(text,parsed) {
  if(parsed?.selectedRole!=='CLIENT' || !['ANALYZE','ACCEPTED','DISPUTED'].includes(parsed.disposition)) return false;
  const count=requestParts(text).length;
  return count>1 && count>(parsed.issues?.length||0);
}
