import {findings,firstDay,isClientTask,labels,queueLabels,savedReason,stamp,title,totals} from './searchfixReport';
import {utils,write,CFB} from '../../eta/vendor/xlsx.mjs';

const values=counts=>[counts.total,counts.accepted,counts.disputed,counts.review,counts.ignored,counts.pending,counts.skipped];
const metrics=['Orders','Accepted','Disputed','Needs review','Ignored','Pending','Skipped'];
const status=value=>labels[value]||value||'';
const widths={
  Summary:[20,8,9,9,14,8,9,8],
  Orders:[24,24,23,21,22,14,22,56],
  Findings:[28,8,9,9,14]
};

function assessmentReason(order,result) {
  const reason=String(savedReason(result)||order.reason||'');
  if(!order.review) return reason||{QUEUED:'Awaiting analysis',ACTIVE:'Analysis in progress'}[order.status]||'';
  const analysis=status(result?.status||order.analysisStatus)+(isClientTask(result)?' · Client instruction':'');
  return [
    order.review.reason ? 'Review note · '+order.review.reason : 'Manually reviewed',
    [analysis&&'Original analysis · '+analysis,reason].filter(Boolean).join(' · ')
  ].filter(Boolean).join('\n');
}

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
    Summary:[['First seen (IST)',...metrics],['Selection total',...values(totals(orders))],
      ...[...days.keys()].sort().reverse().map(day=>[day||'Unknown',...values(totals(days.get(day)))])],
    Orders:[['Order number','First seen (IST)','Arrival (TitleVision)','Location','Last queue check','Status','Issue types','Reason']],
    Findings:[['Issue type',...metrics.slice(0,4)],...findings(orders).map(item=>[title(item.category),...values(item).slice(0,4)])]
  };
  for(const order of orders) {
    const result=order.ready ? await call('details',{id:order.runId,index:order.index}) : null;
    if(order.ready && !result?.status) throw Error('Could not load the saved assessment for '+order.orderNumber+'.');
    const reason=assessmentReason(order,result);
    // Keep one row per order even if an unusually long reason exceeds the
    // Excel cell limit. The full assessment remains available in SearchFix.
    sheets.Orders.push([order.orderNumber,stamp(order.firstSeen),order.arrivalTime,[order.county,order.state].filter(Boolean).join(', '),
      queueLabels[order.presence]||'Unknown',status(order.status),
      !order.review && isClientTask(result)?'Client instruction':[...new Set(order.categories||[])].map(title).join(', '),
      reason.length>32000?reason.slice(0,31900)+'… View the full assessment in SearchFix.':reason]);
  }
  return sheets;
}

function spreadsheet(sheets) {
  const book=utils.book_new();
  for(const [name,matrix] of Object.entries(sheets)) {
    const sheet=utils.aoa_to_sheet(matrix);
    sheet['!cols']=widths[name].map(wch=>({wch}));
    sheet['!autofilter']={ref:sheet['!ref']};
    utils.book_append_sheet(book,sheet,name);
  }
  return new Blob([write(book,{bookType:'xlsx',type:'array',compression:true})],
    {type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'});
}

function reportTitle(period) {
  const titles={'active-queue':'Active queue','all-dates':'All dates'};
  const run=period.match(/^run-(\d{13})$/);
  return 'SearchFix · '+(run?'Run started '+stamp(Number(run[1]))+' IST':titles[period]||period);
}

function textTable(matrix,columns) {
  const rowBorder='+'+columns.map(width=>'-'.repeat(width+2)).join('+')+'+';
  const lines=[rowBorder];
  for(const [index,row] of matrix.entries()) {
    const wrapped=columns.map((width,i)=>{
      const pattern=new RegExp('.{1,'+width+'}(?:\\s|$)|.{1,'+width+'}','gu');
      return String(row[i]??'').split(/\r\n?|\n/).flatMap(part=>{
        const line=part.replace(/\s+/g,' ').replaceAll('|','¦').trim();
        return line.match(pattern)?.map(piece=>piece.trim())||[''];
      });
    });
    for(let i=0;i<Math.max(...wrapped.map(parts=>parts.length));i++) {
      lines.push('| '+wrapped.map((parts,j)=>(parts[i]||'').padEnd(columns[j])).join(' | ')+' |');
    }
    if(index===0)lines.push(rowBorder);
  }
  if(matrix.length>1)lines.push(rowBorder);
  return lines.join('\r\n');
}

const xml=value=>String(value??'').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g,'')
  .replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
  .replace(/\r\n?|\n/g,'</w:t><w:br/><w:t xml:space="preserve">');
const paragraph=(value,properties='')=>'<w:p><w:r>'+properties+'<w:t xml:space="preserve">'+xml(value)+'</w:t></w:r></w:p>';
const heading='<w:rPr><w:b/><w:color w:val="155D62"/><w:sz w:val="26"/></w:rPr>';
const tableHeader='<w:rPr><w:b/><w:color w:val="FFFFFF"/></w:rPr>';

function wordTable(matrix,columns) {
  const total=columns.reduce((sum,width)=>sum+width,0);
  const sizes=columns.map(width=>Math.floor(15000*width/total));
  const borders=['top','left','bottom','right','insideH','insideV']
    .map(side=>'<w:'+side+' w:val="single" w:sz="4" w:color="D3DFE3"/>').join('');
  const rows=matrix.map((row,index)=>'<w:tr>'+(index===0?'<w:trPr><w:tblHeader/></w:trPr>':'')+
    sizes.map((size,i)=>'<w:tc><w:tcPr><w:tcW w:w="'+size+'" w:type="dxa"/>'+
      (index===0?'<w:shd w:val="clear" w:fill="155D62"/>':'')+'</w:tcPr>'+
      paragraph(row[i],index===0?tableHeader:'')+'</w:tc>').join('')+'</w:tr>');
  return '<w:tbl><w:tblPr><w:tblW w:w="15000" w:type="dxa"/><w:tblBorders>'+borders+
    '</w:tblBorders><w:tblLayout w:type="fixed"/></w:tblPr><w:tblGrid>'+
    sizes.map(size=>'<w:gridCol w:w="'+size+'"/>').join('')+'</w:tblGrid>'+rows.join('')+'</w:tbl>';
}

function word(sheets,period) {
  const body=paragraph(reportTitle(period),heading)+Object.entries(sheets).map(([name,matrix])=>
    paragraph(name,heading)+wordTable(matrix,widths[name])).join('');
  const zip=CFB.utils.cfb_new();
  const add=(path,content)=>CFB.utils.cfb_add(zip,path,new TextEncoder().encode('<?xml version="1.0" encoding="UTF-8"?>'+content));
  add('[Content_Types].xml','<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'+
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'+
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  add('_rels/.rels','<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'+
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  add('word/document.xml','<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'+body+
    '<w:sectPr><w:pgSz w:w="16838" w:h="11906" w:orient="landscape"/>'+
    '<w:pgMar w:top="900" w:right="900" w:bottom="900" w:left="900" w:header="0" w:footer="0" w:gutter="0"/>'+
    '</w:sectPr></w:body></w:document>');
  return new Blob([new Uint8Array(CFB.write(zip,{fileType:'zip',type:'buffer',compression:true}))],
    {type:'application/vnd.openxmlformats-officedocument.wordprocessingml.document'});
}

export async function exportReport(orders,format,call,period) {
  const sheets=await report(orders,call);
  if(format==='txt'){
    const tables=Object.entries(sheets).map(([name,matrix])=>name+'\r\n'+textTable(matrix,widths[name]));
    return new Blob(['\ufeff',[reportTitle(period),...tables].join('\r\n\r\n')],{type:'text/plain;charset=utf-8'});
  }
  return format==='xlsx'?spreadsheet(sheets):word(sheets,period);
}
