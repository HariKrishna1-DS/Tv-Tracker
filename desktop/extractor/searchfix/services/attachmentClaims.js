import {guessDocumentType} from '../core.js';
import {relationToClaim,requestParts} from './claimContext.js';

// More specific than the download categories. A deed of trust, an assignment
// and an acquisition deed can all be in a package but are not interchangeable.
const kinds=[
  ['NO_MORTGAGE_CHECKLIST',/\bno (?:open )?mortgage check ?list\b/g],
  ['CHECKLIST',/\bcheck ?list\b/g],
  ['TRUST_DEED',/\b(?:deed of trust|trust deed|dot)\b/g],
  ['TA',/\btyping ?assistant\b/g],
  ['TYPED_REPORT',/\b(?:typed ?report|report typed)\b/g],
  ['THR',/\b(?:thr|transaction history(?: report)?)\b/g],
  ['TAX_CERT',/\btax ?cert(?:ificate)?\b/g],
  ['TAX',/\btax(?: ?(?:snapshot|source|sheet))?\b/g],
  ['PA',/\b(?:pa ?snap(?:shot)?|property assessment|pa)\b/g],
  ['MAP',/\b(?:plat(?: map)?|map)\b/g],
  ['INDEX',/\b(?:search )?index(?:es)?(?: snapshot)?\b/g],
  ['PACER',/\b(?:pacer|bankruptcy)(?: search)?(?: report| results?)?\b/g],
  ['PATRIOT',/\bpatriot(?: search)?(?: report| results?)?\b/g],
  ['VENDOR_MANAGEMENT',/\b(?:vendor ?management|vm)\b/g],
  ['SEARCH_PACKAGE',/\bsearch ?package\b/g],
  ['LEGAL_DESCRIPTION',/\blegal description\b/g],
  ['COST_WORKSHEET',/\bcost work ?sheet\b/g],
  ['NAME_SEARCH',/\bname search\b/g],
  ...['affidavit','deed','probate','judgment','mortgage','lien'].map(name=>[name.toUpperCase(),new RegExp('\\b'+name+'\\b','g')])
];
const normalized=s=>s.toLowerCase().replace(/[_-]+/g,' ').replace(/\s+/g,' ').trim();
function parse(text) {
  let rest=normalized(text.replace(/Product\s*\[[^\]]*\]\s*\(WFID:\s*\d+\)/gi,'').replace(/^\s*\d{1,2}[.)]\s*/,''));
  const types=new Set();
  for(const [type,pattern] of kinds) rest=rest.replace(pattern,()=>{types.add(type);return ' ';});
  const missing=/\b(?:missing|missed|not (?:attached|provided|in attachments|uploaded)|failed to attach)\b/.test(rest);
  rest=rest.replace(/\b(?:not (?:attached|provided|in attachments|uploaded)|failed to attach|please|kindly|confirm|advise|provide|missing|missed|attach(?:ed|ments?)?|the|a|is|are|was|were|and|from|to|in|files?|copies|copy|documents?|pdf|docx?|xlsx|txt)\b/g,' ')
    .replace(/[.,!?:&+()]/g,' ').replace(/\s+/g,' ').trim();
  return {types,missing,rest};
}
const same=(a,b)=>a.size===b.size && [...a].every(t=>b.has(t));
const asksForList=parsed=>parsed?.selectedRole==='CLIENT' && ['ACCEPTED','DISPUTED'].includes(parsed.disposition);

// Check the original request too. A short model summary can drop one of
// several attachments, a name or a reference number.
export function attachmentGap(text,parsed) {
  if(!asksForList(parsed) || !Array.isArray(parsed.issues)) return false;
  const request=parse(text);
  if(!request.missing || !request.types.size) return false;
  const covered=new Set(parsed.issues.flatMap(item=>typeof item?.claim==='string'?[...parse(item.claim).types]:[]));
  return !same(request.types,covered) || (request.types.size>1 && parsed.issues.length===1);
}

function originalRequest(text,claim) {
  const parts=requestParts(text);
  if(parts.length<2) return text;
  const matches=parts.filter(p=>normalized(p).includes(normalized(claim)));
  if(matches.length===1) return matches[0];
  const requested=parse(claim).types;
  const candidates=parts.filter(p=>same(parse(p).types,requested));
  return candidates.length===1?candidates[0]:text;
}

// A name, month or record reference requires a quotation from the appropriate
// document. Never infer a missing name from a filename or an OCR miss.
export function scopedAttachment(issue,text,files) {
  if(issue.issueType!=='MISSING_DOCUMENT') return;
  const original=originalRequest(text,issue.claim);
  const item=parse(issue.claim), source=parse(original);
  if(!source.missing || source.types.size!==1 || !same(source.types,item.types)) return;
  const [type]=source.types;
  // A "missing THR" shortcut can miss an order-specific exception. Reuse
  // the checklist + original report comparison rather than assuming a fault.
  if(type==='THR' && !source.rest) {
    const available=new Set(files.map(file=>guessDocumentType(file.name||file.fileName)));
    if(available.has('CHECKLIST') && !available.has('THR')) return {
      issueType:'THR_DISCREPANCY',claim:original.trim(),
      requiredDocuments:[...new Set(['THR','CHECKLIST',...(issue.requiredDocuments||[])])]};
  }
  if(!['PACER','PATRIOT','TAX','PA','INDEX'].includes(type)) return;
  const detail=source.rest.match(/^(?:for (?:borrower |name )?|(?:ref(?:erence)?|number|id|no) #?\s*|#)(.+)$/)?.[1] ||
    source.rest.match(/^(?:january|february|march|april|may|june|july|august|september|october|november|december)(?: \d{4})?$/)?.[0];
  if(!detail || detail.length>90 || /\b(?:vm|per|checklist|requirement|page|missing|except|without|not|wrong|incorrect|or)\b/.test(detail)) return;
  return {issueType:issue.issueType,claim:original.trim(),attachmentScope:{type,detail},
    requiredDocuments:[...new Set([type,...(issue.requiredDocuments||[])])]};
}

export function verifyAttachment(issue,text,comment,files) {
  const item=parse(issue.claim);
  const source=parse(originalRequest(text,issue.claim));
  if(!item.missing || !item.types.size || item.types.has('TAX_CERT') || item.rest || !source.missing || source.rest ||
      [...item.types].some(t=>!source.types.has(t))) return false;
  const targets=new Set(issue.targetAttachmentNames);
  const listed=files.flatMap(file=>{
    const name=file.name||file.fileName;
    if(typeof name!=='string' || !name.trim()) return [];
    return [{name,types:parse(name).types,timing:relationToClaim(file.timestamp,comment)}];
  });
  if(issue.decision==='ACCEPTED') {
    // A package or a generic checklist may contain the requested record.
    // Only attest to the lack of a separate file for an explicit request.
    if(targets.size || listed.length!==files.length || listed.some(f=>!f.types.size && !guessDocumentType(f.name)) ||
       (item.types.has('THR') && listed.some(f=>guessDocumentType(f.name)==='CHECKLIST'))) return false;
    if(!/\b(?:attach(?:ed|ments?)?|files?)\b/i.test(text) && listed.some(f=>f.types.has('SEARCH_PACKAGE'))) return false;
    return !listed.some(f=>[...item.types].some(type=>f.types.has(type) || type===guessDocumentType(f.name) ||
      (type==='NO_MORTGAGE_CHECKLIST' && f.types.has('CHECKLIST')) || (type==='CHECKLIST' && f.types.has('NO_MORTGAGE_CHECKLIST'))));
  }
  if(issue.decision!=='DISPUTED' || !targets.size) return false;
  const covered=new Set();
  for(const name of targets) {
    const file=listed.find(f=>f.name===name && f.timing!=='after' && f.timing!=='same minute');
    if(!file || file.types.size!==1 || /\b(?:assignment|release|satisfaction|request|sample|draft|instructions?|missing|partial|exception|unavailable|placeholder|incomplete|unrecorded|unsigned)\b/.test(normalized(name))) return false;
    const [type]=file.types;
    if(!item.types.has(type)) return false;
    covered.add(type);
  }
  return same(item.types,covered);
}
