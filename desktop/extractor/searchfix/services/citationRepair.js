import {PDFDocument} from 'pdf-lib';
import {PDF_BATCH_BYTES} from './documentSources.service.js';
import {matchingNeighbors,renderDetail} from './pageQuotes.js';

export function citationProblem(source,target,item,reason,kind) {
  const page=Number.isInteger(item.page) && item.page>0 && item.page<=source.pageCount ? item.page : null;
  const quote=typeof item.quotedText==='string'?item.quotedText.trim():'';
  const pages=page?[page,...(quote?matchingNeighbors(source,item):[])]:[];
  return {target,reason,kind,pages,quote,box:item.box,field:typeof item.field==='string'?item.field:'',
    page:page?source.pageOffset+page:null};
}

// Locate a bad text quote by a unique literal fragment. This only narrows
// what is sent back. Verification still requires an exact contiguous quote.
function textWindow(source,problems) {
  const {text}=source;
  if(text.length<3000) return source;
  const positions=[];
  for(const {quote} of problems) {
    const words=quote.slice(0,400).match(/\S+/g)||[];
    const anchors=words.slice(1).map((word,i)=>words[i]+' '+word).filter(term=>term.length>=9);
    const hits=anchors.filter(term=>text.includes(term) && text.indexOf(term)===text.lastIndexOf(term));
    if(!hits.length) return source;
    for(const term of hits) positions.push(text.indexOf(term));
  }
  // Use one unbroken window. Never join unrelated passages or cut a token.
  let start=Math.max(0,Math.min(...positions)-900),end=Math.min(text.length,Math.max(...positions)+1300);
  while(start>0 && !/\s/.test(text[start-1])) start--;
  while(end<text.length && !/\s/.test(text[end])) end++;
  return {...source,text:text.slice(start,end),textOffset:source.textOffset+start,excerpt:true};
}

// Keep the original untouched. Gemini always cites the local PDF it receives.
// The page map is also used for OCR cache entries on non-contiguous retries.
export async function repairSource(source,problems) {
  const retry={...source,targets:[...new Set(problems.map(p=>p.target))]};
  // A completely omitted result, with no page to locate, needs its failed
  // segment again. Never expand that retry to other segments or other files.
  if(source.text) return textWindow(retry,problems);
  if(problems.some(p=>!p.pages.length)) return retry;
  const pages=[...new Set(problems.flatMap(p=>p.pages))].sort((a,b)=>a-b);
  if(pages.length===source.pageCount) return retry;
  const pdf=await PDFDocument.load(source.bytes,{updateMetadata:false});
  const section=await PDFDocument.create({updateMetadata:false});
  const copies=await section.copyPages(pdf,pages.map(n=>n-1));
  for(const copy of copies) section.addPage(copy);
  const bytes=await section.save();
  if(bytes.length>PDF_BATCH_BYTES) return null;
  const remap=cache=>Object.fromEntries(pages.flatMap((n,i)=>cache?.[n]!=null?[[i+1,cache[n]]]:[]));
  return {...retry,bytes,bytesLength:bytes.length,pageCount:pages.length,
    pageNumbers:pages.map(n=>source.pageOffset+n),ocr:remap(source.ocr),alternateOcr:remap(source.alternateOcr),
    embedded:remap(source.embedded)};
}

function localPage(source,n) {
  return source.pageNumbers?source.pageNumbers.indexOf(n+source.pageOffset)+1:n;
}

// No OCR output or proposed answer is put in a PDF re-read request.
// Even if rendering fails, the unmodified PDF pages are always attached.
export async function visualDetails(source,problems,check,render=renderDetail) {
  const parts=[],seen=new Set();
  let remaining=4*1024*1024;
  for(const problem of problems) {
    if(!problem.pages.length) continue;
    const page=localPage(source,problem.pages[0]);
    const key=JSON.stringify([page,problem.box]);
    if(!page || seen.has(key)) continue;
    if(remaining<=0) break;
    seen.add(key);
    check();
    let view;
    try { view=await render(source.bytes,page,problem.box); }
    catch(error) {
      if(error.pause) throw error;
      continue;
    }
    if(!view?.image || view.image.length>remaining) continue;
    remaining-=view.image.length;
    (source.rendered??=new Set()).add(page);
    if(view.text) ((source.zoom??={})[page]??=[]).push(view.text);
    parts.push({text:'Detail from local PDF page '+page+'. Use the full page for placement and context. This is the same source.'},
      {inlineData:{mimeType:'image/jpeg',data:view.image}});
  }
  return parts;
}

export function repairInstructions(source,problems) {
  const requests=problems.map((problem,i)=>({
    repairId:'R'+(i+1),issueId:problem.target.id,reason:problem.reason,
    field:/^[a-zA-Z _-]{1,80}$/.test(problem.field)?problem.field:undefined,
    localPages:problem.pages.map(n=>localPage(source,n))
  }));
  return 'Only correct these failed findings. Include the matching repairId on each returned finding. '+
    'Read the original independently. Do not copy any value from the claim. Do not repeat completed findings. '+
    'Keep the supplied field name. Do not assert list completeness from a page or text subset. '+JSON.stringify(requests);
}

export function repairFor(problems,source,target,item) {
  const possible=problems.filter(p=>p.target===target);
  const problem=item.repairId?problems.find((p,i)=>p.target===target && item.repairId==='R'+(i+1)):
    possible.length===1?possible[0]:undefined;
  if(!problem || (/^[a-zA-Z _-]{1,80}$/.test(problem.field) && problem.field!==item.field)) return;
  const page=source.pageNumbers?.[item.page-1]??(item.page+source.pageOffset);
  if(problem.pages.length && !problem.pages.some(n=>n+source.pageOffset===page)) return;
  return problem;
}
