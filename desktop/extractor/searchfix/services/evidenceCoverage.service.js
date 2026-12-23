const separate = new Set(['TA','TYPED_REPORT']);
const documentLabels={TA:'Typing Assistant text',THR:'THR',PA:'PA snapshot',PACER:'PACER results',
 PATRIOT:'Patriot search results',TYPED_REPORT:'Typed Report',SEARCH_PACKAGE:'Search Package',TAX:'tax document'};
export function describeDocumentTypes(types) {
 return new Intl.ListFormat('en').format(types.map(type=>documentLabels[type]||type.toLowerCase().replaceAll('_',' ')));
}
export const isBundle=file=>['SEARCH_PACKAGE','PROPERTY_REPORT'].includes(file.fileType);
export function relevantEvidenceFiles(issue,files){
 const needBundle=issue.requiredDocuments.some(type=>!separate.has(type) && !files.some(file=>file.fileType===type));
 return files.filter(file=>{
  if(file.fileType==='RECORDED_DOCUMENT') return issue.supportingDocuments?.includes(file.fileType) &&
   [/\bprobates?\b/i,/\baffidavits?\b/i].some(pattern=>pattern.test(file.fileName.replace(/[_-]/g,' ')) && pattern.test(issue.claim));
  return issue.requiredDocuments.includes(file.fileType) || issue.supportingDocuments?.includes(file.fileType) ||
   (isBundle(file) && needBundle);
 });
}
export function missingEvidenceTypes(required,files,evidence,issue={}){
 const isVmClaim = required.includes('VENDOR_MANAGEMENT') && (
  issue.issueType === 'VENDOR_REQUIREMENT_DISCREPANCY' ||
  /\b(?:not attached|missed to attach|missing|required but not|please confirm|as per vm)\b/i.test(issue.claim || issue.clientClaim || '')
 );
 return required.filter(type=>{
  if(files.some(file=>file.fileType===type))return false;
  if(isVmClaim && type !== 'VENDOR_MANAGEMENT' && !separate.has(type) && type!=='CHECKLIST')return false;
  if(separate.has(type))return true;
  // A bundle filename alone never proves it contains a requested component.
  return !evidence.some(item=>item.documentTypes?.includes(type) && item.quotedText?.trim() && item.finding?.trim() && files.some(file=>file.fileName===item.document && isBundle(file)));
 });
}
