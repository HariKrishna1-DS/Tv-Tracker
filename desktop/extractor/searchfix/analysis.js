import {issueClassificationService} from './services/issueClassification.service.js';
import {documentSelectionService} from './services/documentSelection.service.js';
import {documentAnalysisService} from './services/documentAnalysis.service.js';
import {describeDocumentTypes,missingEvidenceTypes,isBundle,relevantEvidenceFiles} from './services/evidenceCoverage.service.js';
import {attachmentFormat} from './services/documentSources.service.js';
import {decisionEngine} from './services/decision.service.js';
import {suggestedComment} from './core.js';
import {claimContext,relationToClaim} from './services/claimContext.js';
import {MODEL} from './services/gemini.service.js';
import storage from './storage.cjs';

// A filename is not a version identifier. Collapse byte-identical copies only
// within the same source type. Keep the earliest verified upload of a copy.
export function prepareSources(uploaded,comment,failures) {
  const byContent=new Map();
  for(const input of uploaded) {
    const file={...input};
    try {
      if(!file.inlineText) file.format=attachmentFormat(file);
      file.digest=storage.digest(file.bytes||file.inlineText);
      const key=file.fileType+':'+file.digest;
      const existing=byContent.get(key);
      if(existing && (existing.timestamp??Infinity)<=(file.timestamp??Infinity)) continue;
      file.timing=relationToClaim(file.timestamp,comment);
      file.uploaded=Number.isFinite(file.timestamp)?new Date(file.timestamp).toLocaleString('en-US'):undefined;
      byContent.set(key,file);
    } catch {failures.push({name:file.fileName,type:file.fileType});}
  }
  const valid=[...byContent.values()];
  const names=new Set();
  for(const file of valid) {
    const name=file.fileName;
    let n=1;
    while(names.has(file.fileName)) file.fileName=name+' [copy '+(++n)+']';
    names.add(file.fileName);
  }
  return valid;
}

function fingerprint(task,issue,files,comment) {
  const sources=relevantEvidenceFiles(issue,files).map(f=>[f.fileName,f.fileType,f.digest,f.location,f.timestamp]);
  return 'verified-'+storage.digest(JSON.stringify(['claims-v1',MODEL,task.id,comment,issue,sources]));
}

export async function analyze(portal,task,progress,check,db) {
  const {comments,history=[]}=await portal.open(task);
  await portal.unchanged();
  progress('Selecting the current comment');
  const manifest=[...portal.files,...(portal.otherNames||[]).map(name=>({name}))];
  const route=await issueClassificationService.analyzeComments(comments,manifest);
  await portal.unchanged();
  const base={commentAnalysis:route.commentAnalysis,nextSteps:route.nextSteps || [],decisionBasis:route.decisionBasis};
  if (route.terminal) {
    const direct=route.manifestOnly || (['ACCEPTED','DISPUTED'].includes(route.terminal) && !route.decisionBasis);
    if (direct && !portal.manifestVerified) {
      const reason='The complete attachment list could not be verified.';
      return {...base,status:'REVIEW_REQUIRED',reason,nextSteps:['Check the attachments in TitleVision.'],
        issues:route.issues.map(({issueType,claim})=>({issueType,claim,decision:'REVIEW_REQUIRED',reason})),
        documentCheck:{mode:'unverified'}};
    }
    const result={...base,status:route.terminal,reason:route.reason,issues:route.issues,
      documentCheck:{mode:direct?'list':route.terminal==='REVIEW_REQUIRED'?'unplanned':'comment'},
      documents:direct ? manifest.map(file=>({name:file.name,type:'LISTED'})) : []};
    return {...result,suggestion:suggestedComment(result)};
  }

  check();
  const issues=documentSelectionService.selectRequiredDocuments(
    route.issues.filter(issue=>issue.issueType!=='UNCLASSIFIED'),portal.files);
  const {uploaded,failed=[],failures=[]}=await portal.documents(issues);
  const client=route.commentAnalysis.selectedComment;
  const valid=prepareSources(uploaded,client,failures);
  const attachments=manifest.map(f=>({name:f.name,location:f.location,timing:relationToClaim(f.timestamp,client)}));
  await portal.unchanged();
  const resolved=new Map(),pending=[],keys=new Map();
  for(const issue of issues) {
    check();
    issue.context=claimContext(issue,route.commentAnalysis,[...comments,...history]);
    issue.manifestVerified=portal.manifestVerified;
    if(issue.requiredDocuments.includes('VENDOR_MANAGEMENT') || issue.issueType==='MISSING_DOCUMENT' || issue.conditionalTHR)
      issue.attachments=attachments;
    const absent=missingEvidenceTypes(issue.requiredDocuments,valid,[],issue);
    const unavailable=absent.filter(type=>['TA','TYPED_REPORT','VENDOR_MANAGEMENT','CHECKLIST'].includes(type) || !valid.some(isBundle));
    const missingFile=failures.find(f=>issue.requiredDocuments.includes(f.type) &&
      !(f.type==='TYPED_REPORT' && !valid.some(v=>v.fileType==='TYPED_REPORT' && v.location) &&
        valid.some(v=>v.fileType==='TYPED_REPORT')));
    const review=reason=>resolved.set(issue,{...issue,evidence:[],decision:'REVIEW_REQUIRED',reason});
    if(unavailable.length) {
      review('Could not obtain '+describeDocumentTypes(unavailable)+'.');
    } else if(missingFile) {
      review('Could not read '+missingFile.name+'.');
    } else if(!portal.manifestVerified && (issue.attachments || failed.includes(portal.attachmentProblem))) {
      review('Could not verify the attachment list.');
    } else {
      const key=fingerprint(task,issue,valid,client);
      keys.set(issue,key);
      const saved=task.reviewRetryId && db?.read(key);
      if(saved && ['ACCEPTED','DISPUTED'].includes(saved.decision)) {
        resolved.set(issue,{...saved,reused:true});
      } else pending.push(issue);
    }
  }

  const extracted=await documentAnalysisService.analyzeForIssues(pending,valid,{check,progress});
  for(const issue of pending) {
    check();
    progress('Checking '+issue.issueType.toLowerCase().replaceAll('_',' '));
    const evidence=extracted.get(issue);
    const missing=missingEvidenceTypes(issue.requiredDocuments,valid,evidence,issue);
    const verdict=missing.length
      ? {decision:'REVIEW_REQUIRED',reason:'Could not verify '+describeDocumentTypes(missing)+'.'}
      : await decisionEngine.evaluateIssueDecision(issue,evidence);
    resolved.set(issue,{...issue,...verdict,evidence});
  }
  await portal.unchanged();
  const findings=issues.map(issue=>{
    const finding=resolved.get(issue);
    if(!finding.reused && keys.has(issue)) {
      const key=keys.get(issue);
      if(['ACCEPTED','DISPUTED'].includes(finding.decision)) db?.write(key,finding);
      else if(db?.read(key)) db.write(key,null);
    }
    return finding;
  });
  // Preserve client order without sending unclassified requests to the
  // document selector, comparison prompts or verified-result cache.
  route.issues.forEach((issue,index)=>{
    if(issue.issueType==='UNCLASSIFIED') findings.splice(index,0,issue);
  });
  const status=decisionEngine.calculateOverallDecision(findings);
  const decisive=findings.find(i=>i.decision===status);
  const unavailable=failed.find(name=>decisive?.requiredDocuments?.some(type=>
    (type==='TYPED_REPORT' && /Typed Report/i.test(name)) || (type==='TA' && /Typing Assistant/i.test(name))));
  // Keep document requirements distinct from files. A package can supply
  // several types, but only a cited component proves it was in the package.
  const required=[...new Set(issues.flatMap(issue=>issue.requiredDocuments))];
  const missing=missingEvidenceTypes(required,valid,findings.flatMap(issue=>issue.evidence||[]));
  const result={...base,status,issues:findings,reason:status==='REVIEW_REQUIRED' && unavailable || decisive?.reason,
    documentCheck:{mode:'files',missing,emptyManifest:portal.manifestVerified && !manifest.length,warnings:failed},
    documents:[...valid.map(f=>({name:f.fileName,type:f.fileType,location:f.location,uploaded:f.uploaded,timing:f.timing})),
      ...failures.map(f=>({name:f.name,type:f.type,unavailable:true}))]};
  return {...result,suggestion:suggestedComment(result)};
}
