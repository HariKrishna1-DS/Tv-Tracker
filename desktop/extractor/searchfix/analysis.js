import {issueClassificationService} from './services/issueClassification.service.js';
import {documentSelectionService} from './services/documentSelection.service.js';
import {documentAnalysisService} from './services/documentAnalysis.service.js';
import {describeDocumentTypes,missingEvidenceTypes,isBundle,relevantEvidenceFiles} from './services/evidenceCoverage.service.js';
import {attachmentFormat} from './services/documentSources.service.js';
import {decisionEngine} from './services/decision.service.js';
import {guessDocumentType,suggestedComment} from './core.js';
import {claimContext,relationToClaim} from './services/claimContext.js';
import {MODEL} from './services/gemini.service.js';
import storage from './storage.cjs';
import {threadHead} from './services/commentSelection.service.js';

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
    } catch {failures.push({name:file.fileName,type:file.fileType,failureKind:'unreadable'});}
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
  return 'verified-'+storage.digest(JSON.stringify(['claims-v4-attachment',MODEL,task.id,comment,issue,sources]));
}

// Only retain complete, independently checked files when a *different*
// source failed. The fingerprint includes the client, question, model and
// all relevant file versions. A manual restart always reads everything.
function completedSources(finding) {
  const rows=finding.evidence || [];
  if(!rows.some(item=>item.field==='documentAnalysisStatus')) return [];
  const blocked=new Set(rows.filter(item=>!item.relatedClaim &&
    !(item.evidenceStatus==='NO_MATCH' || (item.evidenceStatus==='CITED' &&
      ['text','matched'].includes(item.verification)))).map(item=>item.document));
  return rows.filter(item=>!item.relatedClaim && !blocked.has(item.document));
}

export async function analyze(portal,task,progress,check,db) {
  const {comments,history=[]}=await portal.open(task);
  await portal.unchanged();
  progress('Selecting the current comment');
  const manifest=[...portal.files,...(portal.otherNames||[]).map(name=>({name}))];
  const route=await issueClassificationService.analyzeComments(comments,manifest,!!(task.newRequest || task.reviewRetryId),history);
  await portal.unchanged();
  const base={commentAnalysis:route.commentAnalysis,nextSteps:route.nextSteps || [],decisionBasis:route.decisionBasis,
    threadHead:threadHead(comments)};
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
      documents:direct ? manifest.map(file=>({name:file.name||file.fileName,type:'LISTED'})) : []};
    return {...result,suggestion:suggestedComment(result)};
  }

  check();
  const issues=documentSelectionService.selectRequiredDocuments(
    route.issues.filter(issue=>!issue.decision),portal.files);
  const {uploaded,failed=[],failures=[]}=await portal.documents(issues);
  const client=route.commentAnalysis.selectedComment;
  const valid=prepareSources(uploaded,client,failures);
  const attachments=manifest.map(f=>({name:f.name,location:f.location,timing:relationToClaim(f.timestamp,client)}));
  await portal.unchanged();
  const resolved=new Map(),pending=[],keys=new Map(),retained=new Map();
  for(const issue of issues) {
    check();
    issue.context=claimContext(issue,route.commentAnalysis,[...comments,...history]);
    if(task.state && (issue.requiredDocuments.includes('CHECKLIST') || issue.requiredDocuments.includes('VENDOR_MANAGEMENT')))
      issue.orderState=task.state;
    issue.manifestVerified=portal.manifestVerified;
    if(issue.requiredDocuments.includes('VENDOR_MANAGEMENT') || issue.issueType==='MISSING_DOCUMENT' || issue.conditionalTHR)
      issue.attachments=attachments;
    const absent=missingEvidenceTypes(issue.requiredDocuments,valid,[],issue);
    const unavailable=absent.filter(type=>['TA','TYPED_REPORT','VENDOR_MANAGEMENT','CHECKLIST'].includes(type) || !valid.some(isBundle));
    const missingFile=failures.find(f=>issue.requiredDocuments.includes(f.type) &&
      !(f.type==='TYPED_REPORT' && !valid.some(v=>v.fileType==='TYPED_REPORT' && v.location) &&
        valid.some(v=>v.fileType==='TYPED_REPORT')));
    const review=reason=>resolved.set(issue,{...issue,evidence:[],decision:'REVIEW_REQUIRED',reason});
    if(missingFile) {
      review((missingFile.failureKind==='unavailable'?'Could not retrieve ':'Could not read ')+missingFile.name+'.');
    } else if(unavailable.length) {
      review('Could not obtain '+describeDocumentTypes(unavailable)+'.');
    } else if(!portal.manifestVerified && (issue.attachments || failed.includes(portal.attachmentProblem))) {
      review('Could not verify the attachment list.');
    } else {
      const key=fingerprint(task,issue,valid,client);
      keys.set(issue,key);
      const saved=task.reviewRetryId && db?.read(key);
      if(saved && ['ACCEPTED','DISPUTED'].includes(saved.decision)) {
        resolved.set(issue,{...saved,reused:true});
      } else {
        if(saved?.completedSources?.length) retained.set(issue,saved.completedSources);
        pending.push(issue);
      }
    }
  }

  const extracted=await documentAnalysisService.analyzeForIssues(pending,valid,{check,progress,retained});
  for(const issue of pending) {
    check();
    progress('Checking '+issue.issueType.toLowerCase().replaceAll('_',' '));
    const evidence=extracted.get(issue);
    const missing=missingEvidenceTypes(issue.requiredDocuments,valid,evidence,issue);
    const failure=evidence.find(item=>item.field==='documentAnalysisStatus' && !issue.supportingDocuments?.includes(item.sourceType));
    let verdict;
    if(missing.length && !failure) {
      verdict={decision:'REVIEW_REQUIRED',reason:'Could not verify '+describeDocumentTypes(missing)+'.'};
    } else {
      try {
        verdict=await decisionEngine.evaluateIssueDecision(issue,evidence,valid,check);
      } catch(error) {
        if(error.pause || error.code) throw error;
        const names=[...new Set(evidence.map(item=>item.document))];
        verdict={decision:'REVIEW_REQUIRED',reason:'Could not finish comparing '+(names.slice(0,2).join(' and ')||
          describeDocumentTypes(issue.requiredDocuments))+'. Recheck this claim.'};
      }
    }
    resolved.set(issue,{...issue,...verdict,evidence});
  }
  await portal.unchanged();
  const findings=issues.map(issue=>{
    const finding=resolved.get(issue);
    if(!finding.reused && keys.has(issue)) {
      const key=keys.get(issue);
      if(['ACCEPTED','DISPUTED'].includes(finding.decision)) db?.write(key,finding);
      else if(db) {
        const completed=completedSources(finding);
        if(completed.length) db.write(key,{completedSources:completed});
        else if(db.read(key)) db.write(key,null);
      }
    }
    return finding;
  });
  // Preserve independent list checks and unresolved requests in client order.
  route.issues.forEach((issue,index)=>{
    if(!issue.decision) return;
    const unverified=issue.decision!=='REVIEW_REQUIRED' && !portal.manifestVerified;
    findings.splice(index,0,unverified?{...issue,decision:'REVIEW_REQUIRED',
      reason:'The complete attachment list could not be verified.'}:issue);
  });
  const status=decisionEngine.calculateOverallDecision(findings);
  const decisive=findings.find(i=>i.decision===status);
  const unavailable=failed.find(name=>decisive?.requiredDocuments?.some(type=>
    (type==='TYPED_REPORT' && /Typed Report/i.test(name)) || (type==='TA' && /Typing Assistant/i.test(name))));
  // Keep document requirements distinct from files. A package can supply
  // several types, but only a cited component proves it was in the package.
  const required=[...new Set(issues.flatMap(issue=>issue.requiredDocuments))];
  const nameChecks=new Set(findings.filter(issue=>issue.decision==='DISPUTED' && !issue.requiredDocuments.length)
    .flatMap(issue=>issue.targetAttachmentNames||[]));
  const missing=missingEvidenceTypes(required,valid,findings.flatMap(issue=>issue.evidence||[]));
  // An inaccessible file or unverified bundle component isn't a confirmed absence.
  const listedTypes=new Set(manifest.map(file=>guessDocumentType(file.name)));
  const absentTypes=missing.filter(type=>portal.manifestVerified && !failures.some(f=>f.type===type) &&
    !listedTypes.has(type) && !['TYPED_REPORT','TA'].includes(type) && !valid.some(isBundle) &&
    !listedTypes.has('SEARCH_PACKAGE') && !listedTypes.has('PROPERTY_REPORT') &&
    !failures.some(f=>isBundle({fileType:f.type})));
  const result={...base,status,issues:findings,reason:status==='REVIEW_REQUIRED' && unavailable || decisive?.reason,
    documentCheck:{mode:'files',missing,absentTypes,emptyManifest:portal.manifestVerified && !manifest.length,warnings:failed},
    documents:[...valid.map(f=>({name:f.fileName,type:f.fileType,location:f.location,uploaded:f.uploaded,timing:f.timing})),
      ...[...nameChecks].filter(name=>!valid.some(f=>f.fileName===name)).map(name=>({name,type:'LISTED'})),
      ...failures.map(f=>({name:f.name,type:f.type,unavailable:true,failureKind:f.failureKind}))]};
  return {...result,suggestion:suggestedComment(result)};
}
