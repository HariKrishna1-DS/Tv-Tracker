import yauzl from 'yauzl';
import {SaxesParser} from 'saxes';
import {promisify} from 'node:util';

// Only worksheet XML and shared strings, in memory. Never open Excel, follow
// relationships, or evaluate a formula. Bound both declared and actual sizes.
async function worksheetXml(bytes) {
  const zip=await promisify(yauzl.fromBuffer)(bytes,{lazyEntries:true});
  const files=new Map();
  let remaining=8*1024*1024;
  try {
    if(zip.entryCount>512) throw Error('Too many workbook entries');
    await new Promise((resolve,reject)=>{
      zip.on('error',reject);
      zip.once('end',resolve);
      zip.on('entry',entry=>{
        const name=entry.fileName;
        if(!/^xl\/(?:sharedStrings|worksheets\/sheet\d+)\.xml$/.test(name)) return zip.readEntry();
        if(files.has(name) || entry.uncompressedSize>remaining) return reject(Error('Invalid worksheet size or duplicate entry'));
        zip.openReadStream(entry,(err,stream)=>{
          if(err) return reject(err);
          const data=[];
          stream.on('error',reject);
          stream.on('data',chunk=>{
            remaining-=chunk.length;
            if(remaining<0) return stream.destroy(Error('Workbook too large'));
            data.push(chunk);
          });
          stream.once('end',()=>{
            files.set(name,Buffer.concat(data).toString('utf8'));
            zip.readEntry();
          });
        });
      });
      zip.readEntry();
    });
    return files;
  } finally {zip.close();}
}

export async function checklistText(bytes) {
  const files=await worksheetXml(bytes);
  const strings=[],lines=[];
  let length=0;
  for(const [name,xml] of [...files].sort(([a],[b])=>a.localeCompare(b))) {
    const shared=name==='xl/sharedStrings.xml';
    const parser=new SaxesParser();
    let value='',type='',capture=false,formula=false,row,values;
    parser.on('doctype',()=>{throw Error('Unexpected DTD');});
    parser.on('opentag',({name,attributes})=>{
      if(name==='row') {row=attributes.r;values=[];}
      if(name==='c' || name==='si') {value='';type=attributes.t;formula=false;}
      if(name==='f') formula=true;
      if(name==='v'||name==='t') capture=true;
    });
    parser.on('text',text=>{if(capture) value+=text;});
    parser.on('closetag',({name:tag})=>{
      if(tag==='v'||tag==='t') capture=false;
      if(shared && tag==='si') strings.push(value);
      if(!shared && tag==='c') {
        const cell=formula?'[formula omitted]':type==='s'?strings[Number(value)]:value;
        if(cell==null || (length+=cell.length)>250000) throw Error('Invalid or oversized checklist');
        if(cell.trim()) values.push(cell.trim());
      }
      if(!shared && tag==='row' && values.length) lines.push(name.split('/').pop()+' row '+row+' | '+values.join(' | '));
    });
    parser.write(xml).close();
  }
  if(!lines.length) throw Error('Empty checklist');
  return lines.join('\n');
}
