import {issueClassificationService} from './services/issueClassification.service.js';
import {documentSelectionService} from './services/documentSelection.service.js';
import {documentAnalysisService} from './services/documentAnalysis.service.js';
import {describeDocumentTypes,missingEvidenceTypes,isBundle} from './services/evidenceCoverage.service.js';
import {attachmentFormat} from './services/documentSources.service.js';
import {decisionEngine} from './services/decision.service.js';
import {suggestedComment} from './core.js';

export async function analyze(portal,task,progress,check) {
  const {comments}=await portal.open(task);
  await portal.unchanged();
  progress('Selecting the current comment');
  const manifest=[...portal.files,...(portal.otherNames||[]).map(name=>({name}))];
  const route=await issueClassificationService.analyzeComments(comments,manifest);
  await portal.unchanged();
  const base={commentAnalysis:route.commentAnalysis,nextSteps:route.nextSteps || [],decisionBasis:route.decisionBasis};
  if (route.terminal) {
    const direct=['ACCEPTED','DISPUTED'].includes(route.terminal) && !route.decisionBasis;
    if (direct && !portal.manifestVerified) {
      return {...base,status:'REVIEW_REQUIRED',reason:'The complete attachment list could not be verified.',nextSteps:['Check the attachments in TitleVision.']};
    }
    const result={...base,status:route.terminal,reason:route.reason,issues:route.issues,
      documents:direct ? manifest.map(file=>({name:file.name,type:'LISTED'})) : []};
    return {...result,suggestion:suggestedComment(result)};
  }

  check();
  const issues=documentSelectionService.selectRequiredDocuments(route.issues,portal.files);
  const {uploaded,failed}=await portal.documents(issues);
  const valid=[];
  for (const file of uploaded) {
    try {
      if(!file.inlineText) file.format=attachmentFormat(file);
      valid.push(file);
    } catch {failed.push(file.fileName+' could not be read as a PDF or Word document');}
  }
  await portal.unchanged();
  const findings=[];
  let incomplete=failed.length>0;
  for(const issue of issues) {
    check();
    progress('Checking '+issue.issueType.toLowerCase().replaceAll('_',' '));
    // A bundle can supply a recorded document, but it cannot replace either
    // of the two independent typing sources. Avoid a paid evidence pass if
    // the current issue already lacks an indispensable source.
    const absent=missingEvidenceTypes(issue.requiredDocuments,valid,[],issue);
    const unavailable=absent.filter(type=>['TA','TYPED_REPORT'].includes(type) || !valid.some(isBundle));
    if(unavailable.length) {
      incomplete=true;
      findings.push({...issue,evidence:[],decision:'REVIEW_REQUIRED',
        reason:'Could not obtain the required evidence for this claim · '+describeDocumentTypes(unavailable)+'.'});
      continue;
    }
    const evidence=await documentAnalysisService.analyzeDocumentsForIssue(issue,valid);
    const missing=missingEvidenceTypes(issue.requiredDocuments,valid,evidence,issue);
    if (!portal.manifestVerified && issue.requiredDocuments.includes('VENDOR_MANAGEMENT')) missing.push('verified attachment list');
    if (evidence.some(item=>item.field==='documentAnalysisStatus')) incomplete=true;
    if (missing.length) incomplete=true;
    const verdict=missing.length
      ? {decision:'REVIEW_REQUIRED',reason:'The evidence supplied did not verify these required sources · '+describeDocumentTypes(missing)+'.'}
      : await decisionEngine.evaluateIssueDecision(issue,evidence);
    findings.push({...issue,...verdict,evidence});
  }
  await portal.unchanged();
  const status=incomplete?'REVIEW_REQUIRED':decisionEngine.calculateOverallDecision(findings);
  const result={...base,status,issues:findings,reason:failed.length?'Could not verify the required evidence · '+failed.join(' · '):findings.find(i=>i.decision===status)?.reason,
    documents:[...valid.map(f=>({name:f.fileName,type:f.fileType})),...failed.map(name=>({name,type:'Unavailable'}))]};
  return {...result,suggestion:suggestedComment(result)};
}
