import {execFile} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';

// Best effort on Windows with the English language pack. A disabled or
// unavailable OCR engine must never be described as a successful cross-check.
export async function readPages(bytes,pages) {
  if(process.platform!=='win32' || !process.env.SystemRoot || !pages.length) return {};
  return new Promise(resolve=>{
    const script=fileURLToPath(new URL('./read-pages.ps1',import.meta.url));
    const command=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
    const child=execFile(command,['-NoProfile','-NonInteractive','-File',script],
      {windowsHide:true,timeout:25000,maxBuffer:1500000},(error,stdout)=>{
        if(error) return resolve({});
        try {resolve(JSON.parse(stdout.replace(/^\uFEFF/,'')));} catch {resolve({});}
      });
    child.stdin.on('error',()=>{ /* The child can exit before reading stdin. */ });
    child.stdin.end(JSON.stringify({pdf:Buffer.from(bytes).toString('base64'),pages}));
  });
}

const normalized=text=>text.normalize('NFKC').replace(/\s+/g,' ').trim().toLowerCase();
export async function checkPages(source,items,read=readPages) {
  if(source.text) return;
  const candidates=items.filter(i=>i?.evidenceStatus!=='NO_MATCH' &&
    (i?.evidenceStatus==='UNREADABLE' || (typeof i?.quotedText==='string' && i.quotedText.trim())) &&
    Number.isInteger(i.page) && i.page>=1 && i.page<=source.pageCount);
  const pages=[...new Set(candidates.map(i=>i.page))].slice(0,10);
  if(!pages.length && items.some(i=>i.evidenceStatus==='UNREADABLE'))
    for(let page=1;page<=Math.min(4,source.pageCount);page++) pages.push(page);
  for(const page of pages.slice()) {
    for(const neighbor of [page-1,page+1]) if(pages.length<12 && neighbor>0 && neighbor<=source.pageCount && !pages.includes(neighbor)) pages.push(neighbor);
  }
  source.ocr??={};
  const unread=pages.filter(p=>!(p in source.ocr));
  if(unread.length) {
    const text=await read(source.bytes,unread);
    for(const p of unread) source.ocr[p]=text[p]||'';
  }
}

export function pageMatch(source,item) {
  const text=source.ocr?.[item.page];
  if(!text?.trim()) return 'unverified';
  const quote=normalized(item.quotedText);
  if(normalized(text).includes(quote)) return 'matched';
  // A neighboring match is a signal to re-read, never permission to silently
  // renumber a quote. OCR itself can also be wrong.
  if([item.page-1,item.page+1].some(p=>normalized(source.ocr[p]||'').includes(quote))) return 'neighbor';
  return 'mismatch';
}
