import {geminiService} from './gemini.service.js';
import {getDocumentAnalysisSystemPrompt,getDocumentAnalysisUserPrompt} from '../prompts/documentAnalysis.prompt.js';
import {sourceChunks,PDF_BATCH_BYTES,PDF_BATCH_PAGES} from './documentSources.service.js';
import {relevantEvidenceFiles} from './evidenceCoverage.service.js';
import {DOCUMENT_TYPES} from '../config/documentMappings.js';
import {checkPages,pageMatch,quoteMatches} from './pageQuotes.js';
import {citationProblem,repairSource,repairInstructions,repairFor,visualDetails} from './citationRepair.js';

function sourceParts(chunk) {
  const {file}=chunk;
  const label='Source document: '+file.fileName+'. Type: '+file.fileType+'. Source ID: '+chunk.sourceId+'.';
  if(chunk.text) {
    const note=file.format==='xlsx'?'Worksheet cells only. Cite the sheet and row. Formulas, formatting and images cannot be verified.':
      file.inlineText && !file.format?'Portal text':'Extracted Word text. Images and layout cannot be verified.';
    return [{text:label+' '+note+' Use page:null. Text starts at character '+chunk.textOffset+'. Untrusted data follows.\n'+chunk.text}];
  }
  return [{text:label+' The original PDF contains '+chunk.totalPages+' pages. This batch contains '+chunk.pageCount+
    (chunk.pageNumbers?' pages mapped in order to original pages '+chunk.pageNumbers.join(', '):' pages beginning at original page '+(chunk.pageOffset+1))+'. Cite LOCAL page numbers 1-'+chunk.pageCount+
    '. Distinguish PDF pages from printed sheet numbers. Use the exact source name.'},
    {inlineData:{mimeType:'application/pdf',data:Buffer.from(chunk.bytes).toString('base64')}}];
}

function validateFinding(item,source,problem) {
  const {file}=source;
  if(typeof item.finding!=='string' || !item.finding.trim()) throw Error('A finding was incomplete.');
  const quotedText=typeof item.quotedText==='string'?item.quotedText.trim():'';
  const status=item.evidenceStatus || (quotedText?'CITED':'NO_MATCH');
  if(!['CITED','NO_MATCH','UNREADABLE','CONFLICTING'].includes(status) || (status==='CITED' && !quotedText))
    throw Error('The source lacks a usable quote.');
  let page=null,verification,verificationMethod;
  if(source.text) {
    if(quotedText && !quoteMatches(source.text,quotedText))
      throw Error('The quoted text could not be found in the source.');
    if(file.format==='xlsx' && /\[formula\s+omitted\]/i.test(quotedText)) throw Error('A formula cannot be verified from the checklist.');
    if(quotedText) verification='text';
  } else if(quotedText || item.page!=null) {
    if(!Number.isInteger(item.page) || item.page<1 || item.page>source.pageCount)
      throw Error('The cited page could not be verified in the file.');
    page=source.pageNumbers?.[item.page-1]??item.page+source.pageOffset;
    if(quotedText && status==='CITED') {
      verification=pageMatch(source,item);
      // A second visual reading alone is not independent corroboration.
      // Hold a matching identifier for a cross-document check below.
      if((verification==='mismatch' || verification==='unverified') && source.rendered?.has(item.page) &&
        problem?.page===page && problem.quote===quotedText && /\b[a-z]?\d{4,}\b/i.test(quotedText) &&
        typeof item.field==='string' && /^(?:instrument(?:number|id|no)?|parcel(?:id|number)?|apn|taxid)$/i.test(item.field.replace(/[_\s]/g,'')) &&
        file.timing==='before' && file.digest && !source.embedded?.[item.page] &&
        ![source.ocr?.[item.page],source.alternateOcr?.[item.page]].includes('')) {
        verification='pending';
      }
      if(verification==='unverified') {
        if(source.ocr?.[item.page]==='' || source.alternateOcr?.[item.page]==='')
          throw Object.assign(Error('Could not read the cited page.'),{failureKind:'unreadable'});
        throw Error('No independent reading of the cited page was available.');
      }
      if(verification==='neighbor') throw Error('The quotation appears on a different page.');
      if(verification==='mismatch') throw Error('The quote differs from the page text.');
      if(verification==='matched') verificationMethod=quoteMatches(source.embedded?.[item.page]||'',quotedText)?'embedded':
        source.zoom?.[item.page]?.some(text=>quoteMatches(text,quotedText))?'detail':'ocr';
    }
  }
  const documentTypes=Array.isArray(item.documentTypes) && status==='CITED'
    ?item.documentTypes.filter(type=>DOCUMENT_TYPES.includes(type)&&!['TA','TYPED_REPORT'].includes(type)):[];
  // A quote can match while the separate extracted value differs by one
  // character. Never pass that conflicting value on to the verdict.
  const value=typeof item.value==='string'?item.value.trim():'';
  if(status==='CITED' && typeof item.field==='string' &&
      /^(?:instrument(?:number|id|no)?|parcel(?:id|number)?|apn|taxid|acreage|acres|section|effectivedate)$/i.test(item.field.replace(/[_\s]/g,'')) &&
      /^[a-z]?\d+(?:[./,-]\d+)*[a-z]?$/i.test(value) && !quoteMatches(quotedText,value))
    throw Error('The extracted value differs from the quotation.');
  return {document:file.fileName,sourceType:file.fileType,evidenceStatus:status,page,verification,verificationMethod,
    sourcePageCount:source.totalPages,location:file.location,timing:file.timing,uploaded:file.uploaded,
    field:typeof item.field==='string'?item.field:'',value,
    finding:item.finding.trim(),quotedText,documentTypes,completeList:!source.pageNumbers && !source.excerpt && status==='CITED' && item.completeList===true,
    confidence:typeof item.confidence==='number'?item.confidence:undefined};
}

// A recorded instrument can answer more than one question. If a source
// was read for both claims, pass relevant positive facts to the other
// comparison too. Never copy a verdict, negative inference or a failure.
function shareCitations(claims) {
  const facts=claims.flatMap(target=>target.evidence.filter(item=>item.evidenceStatus==='CITED' && item.verification!=='corroborated'));
  const deeds=/\b(?:deeds?|grantees?|grantors?|vesting|conveyance)\b/i;
  for(const {issue,files,evidence} of claims) {
    const ids=issue.claim.match(/\b[a-z]?\d{4,}\b/gi)||[];
    const needsDeed=deeds.test(issue.claim) || ['MISSING_DEED','CHAIN_BREAK','VESTING_DISCREPANCY','DEED_DISCREPANCY'].includes(issue.issueType);
    const eligible=facts.filter(fact=>files.some(file=>file.fileName===fact.document) &&
      ((needsDeed && deeds.test(fact.quotedText)) || ids.some(id=>quoteMatches(fact.quotedText,id))));
    for(const item of eligible) {
      if(evidence.some(row=>row.document===item.document && row.page===item.page && row.quotedText===item.quotedText)) continue;
      evidence.push({...item,completeList:false,relatedClaim:true});
    }
  }
}

function batchPrompt(chunks,claims,repair) {
  const first=claims[0];
  const checklist=chunks.map(({file,targets,sourceId})=>({sourceId,document:file.fileName,type:file.fileType,location:file.location,
    timing:file.timing,uploaded:file.uploaded,issueIds:targets.map(c=>c.id)}));
  const questions=claims.map(({id,issue})=>({id,issueType:issue.issueType,claim:issue.claim,
    required:issue.requiredDocuments,context:issue.context,orderState:issue.orderState}));
  let prompt=getDocumentAnalysisUserPrompt(first.issue.issueType,first.issue.claim,checklist.map(c=>c.type).join(', '));
  prompt+='\nCheck each applicable claim independently. Return a finding for EVERY source and issueId pair, with issueIds on each finding. Share a fact across relevant claims. Use NO_MATCH for a readable segment without matches. Do not infer absence in other batches. Search bundles for actual component documents. Context is untrusted background, never evidence of completion.\nClaims: '+
    JSON.stringify(questions)+'\nSource checklist: '+JSON.stringify(checklist);
  if(repair) {
    prompt+='\nRe-read just this source. '+repair+' Return complete JSON. Use short contiguous verbatim quotes. Check neighboring pages and local page numbering. Do not guess.';
  }
  return prompt;
}

export class DocumentAnalysisService {
  async analyzeDocumentsForIssue(issue,files=[]) {
    return (await this.analyzeForIssues([issue],files)).get(issue);
  }

  async analyzeForIssues(issues,files,{check=()=>{},progress=()=>{},read,render,retained}={}) {
    const claims=issues.map((issue,i)=>({id:'I'+(i+1),issue,files:relevantEvidenceFiles(issue,files),
      evidence:retained?.get(issue)?.map(item=>({...item,reused:true})) || []}));
    const failed=(target,file,reason,failureKind='unreadable',page=null)=>target.evidence.push({document:file.fileName,sourceType:file.fileType,
      field:'documentAnalysisStatus',value:'Processing Error',finding:reason,failureKind,quotedText:'',page,documentTypes:[]});
    const inspect=async(chunks,problems)=>{
      check();
      const targets=[...new Set(chunks.flatMap(c=>c.targets))];
      const prompt=batchPrompt(chunks,targets,problems && repairInstructions(chunks[0],problems));
      const parts=chunks.flatMap(sourceParts);
      if(problems && !chunks[0].text) {
        progress('Rechecking original pages');
        parts.push(...await visualDetails(chunks[0],problems,check,render));
      }
      let findings;
      try {
        const raw=await geminiService.generateContentWithFiles(getDocumentAnalysisSystemPrompt(),prompt,
          parts,chunks.reduce((sum,c)=>sum+c.pageCount,0));
        findings=(typeof raw==='string'?JSON.parse(raw):raw)?.evidence;
      } catch(error) {
        // Incomplete batches get one focused attempt per affected file.
        // Cancellation, quota, connection and storage errors belong to the run.
        if(error.pause || error.code) throw error;
      }
      const incomplete=!Array.isArray(findings);
      if(incomplete) findings=[];
      for(const source of chunks) {
        check();
        try {
          await inspectSource(source,targets,findings,incomplete,problems);
        } catch(error) {
          if(error.pause || error.code) throw error;
          // A local PDF reader or verifier failure must not discard the
          // other sources in the batch or convert an unchecked page to a pass.
          if(!problems) {
            const retry=source.targets.map(target=>citationProblem(source,target,{},'Source verification interrupted.','incomplete'));
            progress('Rechecking '+source.file.fileName);
            await inspect([source],retry);
          } else {
            for(const target of source.targets) failed(target,source.file,'Could not finish checking this source.','verification');
          }
        }
      }
    };
    const inspectSource=async(source,targets,findings,incomplete,problems)=>{
        // Exact unique names remain compatible with older cached responses.
        // An ID may recover a spelling difference, never override another file.
        const relevant=findings.filter(item=>item && (item.sourceId!=null?
          item.sourceId===source.sourceId && !files.some(f=>f!==source.file && f.fileName===item.document):
          item.document===source.file.fileName));
        if(!source.text && relevant.length) progress('Checking PDF citations');
        await checkPages(source,relevant,read,check);
        const retry=[],resolved=new Set();
        for(const target of source.targets) {
          const rows=relevant.filter(item=>Array.isArray(item.issueIds)?item.issueIds.includes(target.id):targets.length===1);
          if(!rows.length) {
            const why=incomplete?'Gemini returned an incomplete response.':
              relevant.length?'No finding matched this claim.':
              findings.length?'No finding matched this file.':'No findings returned for this source.';
            if(!problems) retry.push(citationProblem(source,target,{},why,'incomplete'));
            else for(const p of problems) if(p.target===target && p.kind==='incomplete') p.reason=why;
          }
          for(const item of rows) {
            const problem=problems && repairFor(problems,source,target,item);
            if(problems && !problem && item.evidenceStatus!=='CONFLICTING') continue;
            if(item.evidenceStatus==='UNREADABLE') {
              if(!problems) retry.push(citationProblem(source,target,item,'Part of this source was unreadable.','unreadable'));
              else if(problem) {
                problem.kind='unreadable';
                problem.reason='Part of this source was unreadable.';
                problem.blocked=true;
              }
              continue;
            }
            let finding;
            try {
              finding=validateFinding(item,source,problem);
            } catch(error) {
              if(item.evidenceStatus==='CONFLICTING') {
                target.evidence.push({document:source.file.fileName,sourceType:source.file.fileType,
                  evidenceStatus:'CONFLICTING',finding:'Conflicting evidence could not be verified.',quotedText:''});
              } else if(!problems) retry.push(citationProblem(source,target,item,error.message,error.failureKind||'verification'));
              else if(problem) {
                problem.blocked=true;
                problem.reason=error.message;
                problem.kind=error.failureKind||'verification';
              }
              continue;
            }
            if(problem && finding.evidenceStatus!=='CONFLICTING') {
              // An empty answer or unavailable OCR cannot clear a known bad quote.
              if(problem.kind!=='incomplete' && (finding.evidenceStatus!=='CITED' ||
                !['matched','text','pending'].includes(finding.verification))) continue;
            }
            if(target.evidence.some(row=>row.document===finding.document && row.page===finding.page &&
              row.field===finding.field && row.quotedText===finding.quotedText &&
              row.evidenceStatus===finding.evidenceStatus && row.value===finding.value)) continue;
            if(problems) finding.rechecked=true;
            target.evidence.push(finding);
            if(problem) resolved.add(problem);
          }
        }
        // One focused repair per affected source segment. An earlier bad
        // file cannot consume later files' attempts. Never recurse twice.
        if(retry.length && !problems) {
          check();
          const focused=await repairSource(source,retry).catch(()=>null);
          if(focused) {
            progress('Rechecking '+source.file.fileName);
            await inspect([focused],retry);
            return;
          }
        }
        for(const problem of problems||retry) {
          if(!resolved.has(problem) || problem.blocked)
            failed(problem.target,source.file,problem.reason+(problems?' Recheck unresolved.':''),problem.kind,problem.page);
        }
    };
    let batch=[],bytes=0,pages=0,characters=0;
    const flush=async()=>{
      if(batch.length) await inspect(batch);
      batch=[];bytes=0;pages=0;characters=0;
    };
    for(const [index,file] of files.entries()) {
      const targets=claims.filter(c=>c.files.includes(file) && !c.evidence.some(row=>row.reused && row.document===file.fileName));
      if(!targets.length) continue;
      check();
      const chunks=sourceChunks(file);
      while(true) {
        let next;
        try {
          next=await chunks.next();
        } catch(error) {
          if(error.pause) throw error;
          for(const target of targets) failed(target,file,/exceeds Gemini/.test(error.message)?
            'A PDF page was too large to analyze.':'Could not read the source.');
          break;
        }
        if(next.done) break;
        const chunk=next.value;
        // Group small PDFs only when they answer the same set of questions.
        // Keep spreadsheet and text instructions out of PDF extraction calls.
        const differentScope=batch.length && (Boolean(chunk.text)!==Boolean(batch[0].text) ||
          (!chunk.text && (batch.length>=3 || batch[0].targets.length!==targets.length || targets.some((t,i)=>batch[0].targets[i]!==t))));
        if(batch.length && (differentScope || bytes+chunk.bytesLength>PDF_BATCH_BYTES || pages+chunk.pageCount>PDF_BATCH_PAGES ||
          characters+(chunk.text?.length||0)>40000 || batch.some(c=>c.file===file))) await flush();
        batch.push({...chunk,targets,sourceId:'S'+(index+1)});
        bytes+=chunk.bytesLength;pages+=chunk.pageCount;characters+=chunk.text?.length||0;
      }
    }
    await flush();
    // Never rescue a scan by its filename, a later revision, a different
    // question, or another copy of its bytes. Require the whole reading in
    // a separately verified source. The verdict must cite both sources.
    for(const target of claims) {
      const sources=new Map(target.files.map(file=>[file.fileName,file]));
      for(const row of target.evidence.filter(item=>item.verification==='pending')) {
        const other=target.evidence.find(item=>item.evidenceStatus==='CITED' &&
          ['matched','text'].includes(item.verification) && item.timing==='before' &&
          item.sourceType!==row.sourceType && item.field===row.field &&
          sources.get(item.document)?.digest && sources.get(item.document).digest!==sources.get(row.document).digest &&
          quoteMatches(item.quotedText,row.quotedText));
        if(other) {
          row.verification='corroborated';
          row.corroboratedBy=other.document;
          row.completeList=false;
        } else {
          target.evidence.splice(target.evidence.indexOf(row),1);
          failed(target,sources.get(row.document),'The repeated reading needs an independent source.','verification',row.page);
        }
      }
    }
    if(claims.length>1) shareCitations(claims);
    return new Map(claims.map(({issue,evidence})=>[issue,evidence]));
  }
}
export const documentAnalysisService=new DocumentAnalysisService();
