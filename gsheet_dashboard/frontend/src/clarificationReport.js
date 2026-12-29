import {csvDownload} from './workspaceUtils';

const zone = {timeZone:'America/New_York'};
const dayKey = new Intl.DateTimeFormat('sv-SE',{...zone,year:'numeric',month:'2-digit',day:'2-digit'});
export const portalDate = new Intl.DateTimeFormat('en-US',{...zone,year:'numeric',month:'short',day:'numeric'});
export const portalTime = new Intl.DateTimeFormat('en-US',{...zone,hour:'numeric',minute:'2-digit',second:'2-digit'});
export const easternDay = value => dayKey.format(value);
export const dateLabel = day => portalDate.format(Date.parse(day+'T12:00:00Z'));
export const periods = ['1 Day','This Month','Last Month','Custom Date'];
export function periodDates(period,today,custom) {
  if (period==='Custom Date') return custom;
  if (period==='1 Day') return [today,today];
  const [year,month]=today.split('-').map(Number);
  const offset=period==='Last Month'?2:1;
  const day=n=>new Date(Date.UTC(year,month-offset+(n===0?1:0),n)).toISOString().slice(0,10);
  return [day(1),day(0)];
}

export function remaining(ms) {
  if (ms==null) return '—';
  if (!ms) return '0 min';
  const minutes=Math.floor(Math.abs(ms)/60000);
  const h=Math.floor(minutes/60),m=minutes%60;
  const label=minutes===0?'<1 min':[h && h+' hr',m && m+' min'].filter(Boolean).join(' ');
  return (ms>0?'+':'−')+label;
}

export function sortedCycles(rows,sort) {
  const {key,ascending} = sort;
  // Queue Date is the Eastern calendar day of this cycle's suspension.
  // Keep newest first within a day and put undated queue entries last.
  const field=key==='queueDate'?'out':key;
  return [...rows].sort((a,b)=>{
    if (a[field]==null || b[field]==null) return Number(a[field]==null)-Number(b[field]==null);
    const diff=key==='queueDate'?easternDay(a.out).localeCompare(easternDay(b.out)):
      key==='number'?a.number.localeCompare(b.number,undefined,{numeric:true}):a[key]-b[key];
    return (ascending?diff:-diff) || b.out-a.out;
  });
}

export function exportCycles(rows,from,to,queue=false) {
  const stamp = t=>t?portalDate.format(t)+' '+portalTime.format(t):'';
  const data=rows.map(row=>({
    'Queue Date (ET)':row.out?easternDay(row.out):'',
    'Order Number':row.number, Product:row.product, 'Arrival Time (ET)':stamp(row.arrival),
    'SLA / NB (ET)':stamp(row.sla),'Out Time (ET)':stamp(row.out),'In Time (ET)':stamp(row.received),
    'SLA Remaining at Receipt':row.remainingMs==null?'':remaining(row.remainingMs),
    'Completed Time (ET)':stamp(row.completed),'SLA Status at Receipt':row.waiting?'Waiting for Clarification':row.receiptStatus || '',
    'SLA Status at Completion':row.completionStatus || '', 'Missed SLA':row.missed?'Yes':'No',
    'Data issue':row.issue || ''
  }));
  if (data.length) csvDownload(data,Object.keys(data[0]),queue?'Clarifications-Active-Queue.csv':'Clarifications-'+from+'-to-'+to+'.csv');
}
