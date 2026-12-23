import {execFile} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';

// Best effort on Windows with the English language pack. A disabled or
// unavailable OCR engine must never be described as a successful cross-check.
async function windowsPages(bytes,pages,maxEdge,visual) {
  if(process.platform!=='win32' || !process.env.SystemRoot || !pages.length) return {};
  return new Promise(resolve=>{
    const script=fileURLToPath(new URL('./read-pages.ps1',import.meta.url));
    const command=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
    const child=execFile(command,['-NoProfile','-NonInteractive','-File',script],
      {windowsHide:true,timeout:25000,maxBuffer:visual?6000000:1500000},(error,stdout)=>{
        if(error) return resolve({});
        try {resolve(JSON.parse(stdout.replace(/^\uFEFF/,'')));} catch {resolve({});}
      });
    child.stdin.on('error',()=>{ /* The child can exit before reading stdin. */ });
    child.stdin.end(JSON.stringify({pdf:Buffer.from(bytes).toString('base64'),pages,maxEdge,visual}));
  });
}

export const readPages=(bytes,pages,maxEdge=2200)=>windowsPages(bytes,pages,maxEdge);

// The only visual supplement sent to Gemini is a rendering of the PDF.
// Any local reading of that image stays in this process for comparison.
export async function renderDetail(bytes,page,box) {
  const valid=Array.isArray(box) && box.length===4 && box.every(n=>Number.isFinite(n) && n>=0 && n<=1000)
    && box[2]-box[0]>=3 && box[3]-box[1]>=3;
  const result=await windowsPages(bytes,[page],3100,{box:valid?box:null});
  return result[page];
}

// PDF.js may take ownership of its input. Preserve the source bytes for
// page-specific retries and the final visual comparison.
async function embeddedPages(source,pages,check) {
  if(!source.bytes || !pages.length) return;
  const cache=source.embedded??={};
  const pending=pages.filter(p=>!(p in cache));
  if(!pending.length) return;
  let pdf;
  try {
    const {getDocumentProxy}=await import('unpdf');
    pdf=await getDocumentProxy(new Uint8Array(source.bytes),{verbosity:0,isEvalSupported:false,useSystemFonts:false});
    for(const n of pending) {
      check();
      try {
        const page=await pdf.getPage(n);
        const {items}=await page.getTextContent();
        cache[n]=items.map(item=>item.str||'').join(' ').trim();
        page.cleanup();
      } catch { cache[n]=''; }
    }
  } catch(error) {
    if(error.pause) throw error;
    // Scans, damaged text layers and unsupported fonts still get OCR.
  } finally { if(pdf) await pdf.loadingTask.destroy().catch(()=>{}); }
}

// Compare normalized copies only. Keep spelling, numeric precision and
// identifier separators intact, even when Windows adds spaces around them.
const normalized=text=>text.normalize('NFC').toLowerCase()
  .replace(/[\u00ad\u200b]/g,'').replace(/[‘’]/g,"'").replace(/[“”]/g,'"')
  .replace(/[‐‑‒–—]/g,'-').replace(/\s+/g,' ').trim()
  // Keep a sentence/list boundary in "Section 20, 7.83 acres". A spaced
  // decimal point inside a scanned number still belongs to that number.
  .replace(/(\d) \. *(?=\d)/g,'$1.')
  .replace(/(\d) *, *(?=\d{3}(?:\D|$))/g,'$1,')
  .replace(/ *([/:'-]) */g,'$1')
  .replace(/ *([,;]) *(?![\d ])/g,'$1 ')
  .replace(/\b([a-z])\. (?=[a-z])/g,'$1 ').trim();

export function quoteMatches(text,quotedText) {
  const haystack=normalized(text),quote=normalized(quotedText);
  if(!/[\p{L}\p{N}]/u.test(quote)) return false;
  // "7.83" must not verify against "17.83", nor "62433" against "I62433".
  const cutsWord=(a,b)=>/[\p{L}\p{N}]$/u.test(a) && /^[\p{L}\p{N}]/u.test(b);
  for(let index=haystack.indexOf(quote);index!==-1;index=haystack.indexOf(quote,index+1)) {
    const before=haystack.slice(0,index),after=haystack.slice(index+quote.length);
    if(cutsWord(before,quote)||cutsWord(quote,after)) continue;
    if(/^[\p{L}\p{N}]/u.test(quote) && /[\p{L}\p{N}][/'-]$/u.test(before)) continue;
    if(/[\p{L}\p{N}]$/u.test(quote) && /^[/'-][\p{L}\p{N}]/u.test(after)) continue;
    if(/^\d/.test(quote) && /(?:\d[.,]|(?:^|\s)[.-])$/.test(before)) continue;
    if(/\d$/.test(quote) && /^[.,]\d/.test(after)) continue;
    return true;
  }
  return false;
}

function texts(source,page) {
  return [source.embedded?.[page],source.ocr?.[page],source.alternateOcr?.[page],...(source.zoom?.[page]||[])].filter(text=>text?.trim());
}
export function matchingNeighbors(source,item) {
  return [item.page-1,item.page+1].filter(p=>texts(source,p).some(text=>quoteMatches(text,item.quotedText)));
}
export function pageMatch(source,item) {
  const readings=texts(source,item.page);
  if(readings.some(text=>quoteMatches(text,item.quotedText))) return 'matched';
  if(!readings.length && !(item.page in (source.ocr||{})) && !(item.page in (source.alternateOcr||{}))) return 'unverified';
  if(matchingNeighbors(source,item).length) return 'neighbor';
  return readings.length?'mismatch':'unverified';
}

export async function checkPages(source,items,read=readPages,check=()=>{}) {
  if(source.text) return;
  const candidates=items.filter(i=>i?.evidenceStatus!=='NO_MATCH' &&
    (i?.evidenceStatus==='UNREADABLE' || (typeof i?.quotedText==='string' && i.quotedText.trim())) &&
    Number.isInteger(i.page) && i.page>=1 && i.page<=source.pageCount);
  async function scan(pages,cache,size) {
    const pending=[...new Set(pages)].filter(p=>p>=1 && p<=source.pageCount && !(p in cache));
    while(pending.length) {
      check();
      const batch=pending.splice(0,8);
      const result=await read(source.bytes,batch,size);
      // Empty text is a completed scan of an unreadable page. A missing
      // entry means OCR was unavailable and remains explicitly unverified.
      for(const page of batch) cache[page]=typeof result?.[page]==='string'?result[page].trim():null;
    }
  }
  const unresolved=i=>typeof i.quotedText!=='string' || !i.quotedText || pageMatch(source,i)!=='matched';
  await embeddedPages(source,[...new Set(candidates.map(i=>i.page))],check);
  await scan(candidates.filter(unresolved).map(i=>i.page),source.ocr??={},2200);
  // Never splice two OCR readings into a quote. A whole quote must occur in
  // one reading of one page. Do the second local pass before spending quota.
  await scan(candidates.filter(unresolved).map(i=>i.page),source.alternateOcr??={},3100);
  const neighbors=[...new Set(candidates.filter(unresolved).flatMap(i=>[i.page-1,i.page+1]))]
    .filter(p=>p>=1 && p<=source.pageCount);
  await embeddedPages(source,neighbors,check);
  await scan(neighbors,source.ocr,2200);
}
