// These checks can only withhold a decision, never create a positive one.
const normalized=s=>String(s||'').toLowerCase().replace(/[^a-z0-9]/g,'');
const containsNumber=(text,value)=>new RegExp('(?:^|\\D)'+value+'(?:\\D|$)').test(text);

export function conflictingCopies(items) {
  const values=new Map();
  for(const row of items) {
    if(!['PA','TAX','TYPED_REPORT'].includes(row.sourceType)) continue;
    const field=normalized(row.field);
    if(!/^(?:parcel(?:id|number)?|apn|taxid|acreage|acres|section|effectivedate)$/.test(field)) continue;
    const value=/^(?:acreage|acres)$/.test(field)?String(row.value||'').match(/\d+(?:\.\d+)?/)?.[0]:normalized(row.value);
    if(!value || !normalized(row.quotedText).includes(normalized(value))) continue;
    const key=[row.sourceType,field,row.timing==='after'?'after':'original'].join('/');
    const previous=values.get(key);
    if(previous && previous.value!==value && previous.file!==row.document)
      return 'Different '+row.field+' values in '+previous.file+' and '+row.document+'.';
    values.set(key,{value,file:row.document});
  }
}

export function checkVerdict(issue,cited,used,decision,reason) {
  const claim=issue.claim||'';
  const quotes=used.map(row=>row.quotedText).join('\n');
  const required=issue.requiredDocuments;
  if(issue.conditionalTHR) {
    const rule=used.some(row=>row.sourceType==='CHECKLIST' && /\b(?:thr|transaction history)\b/i.test(row.quotedText) &&
      /unavailable|not available|if available|cannot obtain|unable to obtain/i.test(row.quotedText));
    const note=used.some(row=>row.sourceType==='TYPED_REPORT' && row.timing==='before' &&
      /\b(?:thr|transaction history)\b/i.test(row.quotedText) && /unavailable|not available|unable to obtain/i.test(row.quotedText));
    if(!issue.manifestVerified || !rule || !note)
      return 'Verify the THR checklist rule and the original unavailability note.';
  }
  for(const type of required) {
    const evidence=used.filter(row=>row.sourceType===type || row.documentTypes?.includes(type));
    if(evidence.length && evidence.every(row=>row.timing==='after') &&
        !/\b(?:revised|corrected|updated|new version|latest)\b/i.test(claim))
      return 'Only later evidence was cited. Verify the original '+evidence[0].document+'.';
    if(type==='TYPED_REPORT' && cited.some(row=>row.sourceType===type && row.timing==='before') &&
        !evidence.some(row=>row.timing==='before') && !/\b(?:revised|corrected|updated|latest)\b/i.test(claim))
      return 'Check the report that predates the request.';
  }
  if(/\btax (?:cert|certificate)\b/i.test(claim) && !used.some(row=>
      ['TAX','SEARCH_PACKAGE','PROPERTY_REPORT'].includes(row.sourceType) &&
      /\b(?:tax (?:lien )?cert(?:ificate)?|certified tax|certificate of taxes)\b/i.test(row.quotedText)))
    return 'The cited tax information does not verify a tax certificate.';
  if(decision==='ACCEPTED' && (issue.issueType==='NAME_SEARCH_MISSING' ||
      /\b(?:missing|omitted|left out|not (?:listed|shown|included))\b/i.test(claim) && /\b(?:list|index|names searched)\b/i.test(claim))) {
    const lists=required.filter(t=>['TA','TYPED_REPORT','INDEX','PACER','PATRIOT'].includes(t));
    if(!used.some(row=>row.completeList) || lists.some(type=>!used.some(row=>row.completeList &&
        (row.sourceType===type || row.documentTypes?.includes(type)))))
      return 'The full list was not verified. Check the entries and any continuation pages.';
  }
  if(/\b(?:thr|transaction history)\b/i.test(claim) && cited.some(row=>row.sourceType==='CHECKLIST' &&
      /unavailable|not available|if available|cannot obtain/i.test(row.quotedText)) &&
      !used.some(row=>row.sourceType==='CHECKLIST'))
    return 'Check the checklist exception for an unavailable THR.';
  const explanation=used.reduce((text,row)=>text.replaceAll(row.document,''),reason);
  for(const match of explanation.matchAll(/\b(?:parcel(?: id| number)?|apn|tax id)\s*(?:#|:|no\.?)?\s*(\d+(?:[-./]\d+)+)\b/gi)) {
    const digits=match[1].replace(/\D/g,'');
    const references=quotes.match(/\d+(?:[-./]\d+)*/g)||[];
    if(!references.some(id=>id.replace(/\D/g,'')===digits))
      return 'Check the full parcel number against the source.';
  }
  for(const match of explanation.matchAll(/\b(?:parcel(?: id)?|apn|instrument|book|plat|map|section|tax id|document (?:number|no\.?))\s*(?:#|:|no\.?)?\s*(\d{2,})\b/gi)) {
    if(!containsNumber(quotes,match[1])) return 'The cited text does not verify '+match[0]+'.';
  }
  for(const match of explanation.matchAll(/\b(\d+(?:\.\d+)?)\s*acres?\b/gi)) {
    if(!new RegExp('(?:^|[^\\d.])'+match[1].replace('.','\\.')+'(?!\\d|\\.\\d)').test(quotes))
      return 'The quoted acreage does not support the explanation.';
  }
}
