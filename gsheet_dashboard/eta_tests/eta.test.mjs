import test from 'node:test';
import assert from 'node:assert/strict';
import { parseClock, parseDate, resolveETA, defaultETA, etaFields, inEastern } from '../eta/lib/eta.js';
import { createPreviewWorkbook, encodeWorkbook, decodeWorkbook, validateWorkbook } from '../eta/lib/excel.js';
import { reviewETA, parseTime, makePlan } from '../eta/lib/rules.js';
import { Engine } from '../eta/lib/engine.js';
import { fixture, FakeSite, FakeJournal, NOW } from './fixtures.mjs';

test('Excel fractions, Date values and 12/24-hour strings resolve identically', () => {
  for (const [time, values] of [['17:00', [17/24, 0.7083, '5 PM', '5:00 PM', '17:00', {t:'n',v:17/24,w:'5:00 PM'}, new Date('1899-12-30T17:00:00Z')]], ['14:30', [14.5/24, '2:30 PM', '14:30', new Date('1899-12-30T14:30:00Z')]], ['00:00', [0,'12:00 AM']], ['12:00',[0.5,'12:00 PM']]]) {
    for (const value of values) assert.equal(parseClock(value).time,time);
  }
  for (const bad of ['',null,NaN,-0.1,'24:00','13:00 PM','5:70 PM','17:00:01',17/24+10/86400]) assert.throws(()=>parseClock(bad));
});
test('Day five uses scan date, excludes weekends, and uses Eastern across DST and year boundaries', () => {
  for (const [scan,date] of [['2026-09-25T12:00:00-04:00','2026-10-02'],['2026-09-28T12:00:00-04:00','2026-10-05'],['2026-10-30T12:00:00-04:00','2026-11-06'],['2026-12-31T12:00:00-05:00','2027-01-07']]) {
    assert.equal(defaultETA(Date.parse(scan)).date,date); assert.equal(defaultETA(Date.parse(scan)).time,'17:00');
  }
  assert.equal(new Date(resolveETA('2026-11-06','17:00').target).toISOString(),'2026-11-06T22:00:00.000Z');
  assert.throws(()=>resolveETA('2026-03-08','02:30')); assert.throws(()=>resolveETA('2026-11-01','01:30'));
  assert.throws(()=>parseDate('2026-02-30')); assert.throws(()=>parseDate(60));
  assert.equal(parseDate(1,true).date,'1904-01-02');
});
test('Eastern fall-back rejects every second in the repeated hour without preparing an overdue revision', async () => {
  for (const second of [0, 1, 30, 59]) {
    assert.throws(() => inEastern(2026, 11, 1, 1, 30, second), /occurs twice/);
    assert.throws(() => parseTime(`11/01/2026 01:30:${String(second).padStart(2, '0')} AM`), /occurs twice/);
  }
  assert.equal(new Date(inEastern(2026, 11, 1, 2, 30, 59)).toISOString(), '2026-11-01T07:30:59.000Z');
  const f = await fixture('sla'); f.order.mode = 'Ground'; f.order.eta_due = 'Expired'; f.order.eta_red = true;
  f.snapshot.reminders[0].due = '11/01/2026 01:30:01 AM';
  await assert.rejects(() => makePlan('ground', f.order, f.snapshot, f.account, Date.parse('2026-11-01T05:35:00Z')), /occurs twice/);
});
test('Precise Excel fractions reject seconds while exact minutes and legacy four-decimal fractions remain supported', () => {
  for (const second of [1, 2, 3, 4, 10, 57, 58, 59]) {
    assert.throws(() => parseClock((14.5 * 3600 + second) / 86400), /whole minutes/);
    assert.throws(() => parseClock(45900 + (14.5 * 3600 + second) / 86400), /whole minutes/);
  }
  for (const minute of [0, 1, 30, 870, 1020, 1439]) {
    assert.equal(parseClock(minute / 1440).minutes, minute);
    assert.equal(parseClock(45900 + minute / 1440).minutes, minute);
  }
  assert.equal(parseClock(0.7083).time, '17:00');
  assert.equal(parseClock(45900.7083).time, '17:00');
  assert.equal(parseClock(0.6042).time, '14:30');
  assert.throws(() => parseClock(0.7084), /whole minutes/);
  assert.throws(() => parseClock(0.99999), /whole minutes/);
});
test('Shared conversion is independent of the operating-system timezone', () => {
  const old=process.env.TZ; const results=['UTC','Asia/Kolkata','America/Los_Angeles'].map(TZ=>{ process.env.TZ=TZ; return JSON.stringify(resolveETA('2026-10-05',14.5/24)); });
  if(old===undefined) delete process.env.TZ; else process.env.TZ=old;
  assert.equal(new Set(results).size,1);
});
test('Uploaded 5 PM and 2:30 PM values survive fresh recheck, form preparation, save and verification', async () => {
  for (const mode of ['ground','sla']) for (const time of ['17:00','14:30']) {
    const site=new FakeSite(await fixture(mode)), journal=new FakeJournal(), events=[];
    const engine=new Engine(site,journal,async e=>events.push(e),()=>NOW), rows=await engine.preview(mode), row=rows[0];
    const model=createPreviewWorkbook({rows,account:site.account,mode,previewId:'roundtrip',revision:1});
    const raw=await decodeWorkbook(await encodeWorkbook(model),model.filename), main=raw.sheets[0];
    main.rows[1][main.rows[0].indexOf('ETA Time')]=time==='17:00'?17/24:14.5/24;
    main.rows[1][main.rows[0].indexOf('ETA Comment')]='Exact uploaded wording — '+time;
    const checked=validateWorkbook(model,raw); assert(checked.valid,JSON.stringify(checked.errors));
    const before=row.plan.target; row.plan=reviewETA(row.plan,checked.entries[0],{reviewer:site.account,now:NOW});
    assert.equal(row.plan.eta_review.baseline_target,before);
    await engine.apply(rows,[{id:row.id}]);
    assert.equal(site.clicks,1,JSON.stringify(events)); assert.equal(etaFields(site.plan.target).time,time);
    assert.equal(site.plan.comment,'Exact uploaded wording — '+time); assert.equal(journal.records[0].status,'saved');
    assert.equal(journal.records[0].eta,checked.entries[0].target);
  }
});
test('A large flat workbook retains 1200 separate product identities and validates without quadratic matching', async () => {
  const f=await fixture('ground'), engine=new Engine(new FakeSite(f),new FakeJournal(),async()=>{},()=>NOW), [base]=await engine.preview('ground');
  const rows=Array.from({length:1200},(_,i)=>({...base,id:'task'+i,order:{...base.order,key:'task'+i,number:'TPS-'+Math.floor(i/2),product:i%2?'Update Search':'Full Title'},plan:{...base.plan,workflow:{...base.plan.workflow,product:i%2?'Update Search':'Full Title'}}}));
  const model=createPreviewWorkbook({rows,account:f.account,mode:'ground',previewId:'large',revision:1}), bytes=await encodeWorkbook(model);
  const started=performance.now(), parsed=await decodeWorkbook(bytes,model.filename,{expectedRows:1200}), checked=validateWorkbook(model,parsed);
  assert(checked.valid,JSON.stringify(checked.errors)); assert.equal(checked.entries.length,1200); assert.equal(new Set(checked.entries.map(e=>e.id)).size,1200);
  console.log('Flat workbook benchmark:',JSON.stringify({rows:1200,bytes:bytes.length,parseAndValidateMs:Math.round(performance.now()-started)}));
});
