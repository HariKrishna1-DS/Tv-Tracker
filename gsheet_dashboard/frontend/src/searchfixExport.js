import {findings,firstDay,labels,stamp,title,totals} from './searchfixReport';

const values=counts=>[counts.total,counts.accepted,counts.disputed,counts.review,counts.ignored,counts.pending,counts.skipped];
const metrics=['Orders','Accepted','Disputed','Needs review','Ignored','Pending','Skipped'];
const status=value=>labels[value]||value||'';

// Use the whole filtered set, including rows beyond Show more. All reads are
// from the desktop archive. Neither the portal nor Gemini is contacted here.
async function report(orders,call) {
  const days=new Map();
  for(const order of orders) {
    const date=firstDay(order);
    if(!days.has(date)) days.set(date,[]);
    days.get(date).push(order);
  }
  const sheets={
    Summary:[['First seen (IST)',...metrics],['Selection',...values(totals(orders))],
      ...[...days.keys()].sort().reverse().map(day=>[day,...values(totals(days.get(day)))])],
    Findings:[['Issue type (once per order)',...metrics.slice(0,4)],...findings(orders).map(item=>[title(item.category),...values(item).slice(0,4)])],
    Orders:[['Order','First seen (IST)','Arrival (TitleVision)','County','State','Final status','Review note','Original status',
      'Analysis reason','Issue types','Analyzed (IST)','Last queue','Comments saved','Capture']],
    Issues:[['Order','Issue type','Claim','Analysis','Reason','Next steps']],
    Evidence:[['Order','Issue type','Document','Page','Quote','Finding']],
    Comments:[['Order','Date (TitleVision)','Time (TitleVision)','Author','Comment']],
    Reviews:[['Order','Reviewed (IST)','Decision','Note']],
    Checks:[['Order','Seen in queue (IST)']]
  };
  for(const order of orders) {
    const ref={id:order.runId,index:order.index};
    const [result,thread]=await Promise.all([call('details',ref),call('comments',ref)]);
    if(order.ready && !result?.status) throw Error('Could not load the saved assessment for '+order.orderNumber+'.');
    const number=order.orderNumber;
    const capture=!thread?'Not captured':thread.previousAssessment?'Selected comment only':
      thread.incomplete?'Partial capture':'Saved '+stamp(thread.captured)+' IST';
    sheets.Orders.push([number,stamp(order.firstSeen),order.arrivalTime,order.county,order.state,status(order.status),
      order.review?.reason,status(result?.status),result?.reason||order.reason,[...new Set(order.categories||[])].map(title).join(', '),
      stamp(order.finished),order.presence,thread?.comments.length||0,capture]);
    for(const issue of result?.issues||[]) {
      const type=title(issue.issueType);
      sheets.Issues.push([number,type,issue.claim,status(issue.decision),issue.reason,issue.nextSteps?.join('\n')]);
      for(const item of issue.evidence||[]) sheets.Evidence.push([number,type,item.document,item.page,item.quotedText,item.finding]);
    }
    for(const c of thread?.comments||[]) sheets.Comments.push([number,c.date,c.time,c.author,c.text]);
    for(const edit of result?.reviews||[]) sheets.Reviews.push([number,stamp(edit.at),status(edit.status),edit.reason]);
    for(const time of result?.checks||[]) sheets.Checks.push([number,stamp(time)]);
  }
  return sheets;
}

function spreadsheet(sheets,{utils,write}) {
  const book=utils.book_new();
  for(const [name,[headers,...rows]] of Object.entries(sheets)) {
    const matrix=[headers];
    for(const row of rows) {
      // Excel cells are limited to 32,767 UTF-16 units. Continue long text on
      // subsequent rows with the same order reference, without truncating it.
      const parts=row.map(v=>typeof v==='string' && v.length>32767 ? v.match(/[\s\S]{1,16000}/gu) : [v]);
      for(let i=0;i<Math.max(...parts.map(p=>p.length));i++)
        matrix.push(parts.map((p,j)=>j===0?p[0]:p[i]));
    }
    const sheet=utils.aoa_to_sheet(matrix);
    sheet['!cols']=headers.map((label,i)=>({wch:matrix.reduce((w,row)=>Math.min(72,Math.max(w,String(row[i]??'').length+3)),14)}));
    sheet['!autofilter']={ref:sheet['!ref']};
    utils.book_append_sheet(book,sheet,name);
  }
  return new Blob([write(book,{bookType:'xlsx',type:'array',compression:true})],
    {type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'});
}

function paragraphs(sheets,period) {
  const lines=[['SearchFix · '+period,true],['Orders grouped by first seen in IST. Findings count orders once per issue type, by final order status.']];
  for(const [name,[headers,...rows]] of Object.entries(sheets)) {
    if(!rows.length && name!=='Findings') continue;
    lines.push([name,true]);
    if(!rows.length) lines.push(['No categorized findings']);
    for(const row of rows) {
      const fields=row.map((value,i)=>value==null||value===''?'':headers[i]+' · '+value).filter(Boolean);
      if(name==='Orders') {
        lines.push([fields.shift(),true]);
        lines.push([fields.join('\n')]);
      } else if(name==='Summary'||name==='Findings') {
        lines.push([row[0]+'   —   '+row.slice(1).map((value,i)=>value+' '+headers[i+1].toLowerCase()).join('   |   ')]);
      } else lines.push([fields.join('  |  ')]);
    }
  }
  return lines;
}

function word(lines,CFB) {
  const xml=value=>value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g,'')
    .replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
    .replace(/\r?\n/g,'</w:t><w:br/><w:t xml:space="preserve">');
  const body=lines.map(([text,heading])=>'<w:p><w:r>'+
    (heading?'<w:rPr><w:b/><w:color w:val="155D62"/><w:sz w:val="26"/></w:rPr>':'')+
    '<w:t xml:space="preserve">'+xml(text)+'</w:t></w:r></w:p>').join('');
  const zip=CFB.utils.cfb_new();
  const add=(path,content)=>CFB.utils.cfb_add(zip,path,new TextEncoder().encode('<?xml version="1.0" encoding="UTF-8"?>'+content));
  add('[Content_Types].xml','<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'+
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'+
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  add('_rels/.rels','<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'+
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  add('word/document.xml','<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'+body+
    '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body></w:document>');
  return new Blob([new Uint8Array(CFB.write(zip,{fileType:'zip',type:'buffer',compression:true}))],
    {type:'application/vnd.openxmlformats-officedocument.wordprocessingml.document'});
}

export async function exportReport(orders,format,call,period) {
  const sheets=await report(orders,call);
  if(format==='txt') return new Blob(['\ufeff',paragraphs(sheets,period).map(([text,heading])=>(heading?'\r\n':'')+text).join('\r\n')],
    {type:'text/plain;charset=utf-8'});
  const office=await import('../../eta/vendor/xlsx.mjs');
  return format==='xlsx'?spreadsheet(sheets,office):word(paragraphs(sheets,period),office.CFB);
}
