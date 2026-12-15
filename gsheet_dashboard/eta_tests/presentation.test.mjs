import test from 'node:test';
import assert from 'node:assert/strict';
import { whyFlagged } from '../eta/lib/presentation.js';

const AT=Date.parse('2026-09-28T14:00:00Z');
const row=extra=>({candidate:true,status:'Proposed',trigger:'overdue',order:{mode:'Online',task_status:'Available',eta_comment:'Existing comment',eta_due:'',sla_expiration:'-1d'},...extra});

test('Flag labels follow verified SLA versus current ETA source without inferring a delay cause',()=>{
  for(const timing of ['overdue','soon']) {
    const label=timing==='soon'?' due within 2 hours':' overdue';
    assert.equal(whyFlagged(row({plan:{action:'revision',timing,old_reminder:null}})),'SLA'+label);
    assert.equal(whyFlagged(row({plan:{action:'revision',timing,old_reminder:{due:'09/28/2026 11:00 AM'}}})),'ETA'+label);
  }
});

test('Blank, correction, pending and suspended labels retain distinct operational meaning',()=>{
  assert.equal(whyFlagged(row({plan:{action:'initial',timing:'overdue'}})),'Blank ETA comment');
  assert.equal(whyFlagged(row({plan:{action:'correction'}})),'Current ETA correction');
  assert.equal(whyFlagged(row({pending_key:'uncertain-save',plan:null})),'Earlier save awaiting verification');
  assert.equal(whyFlagged(row({status_count_only:true,plan:{action:'revision',timing:'overdue'}})),'Workflow Suspended — not edited');
  assert.equal(whyFlagged(row({raw:[{task_status:'Workflow Suspended'}]})),'Workflow Suspended — not edited');
});

test('Queue source uses the retained scan trigger and cannot age a soon-due scan into overdue',()=>{
  const r=row({trigger:'soon',plan:null,order:{mode:'Online',task_status:'Available',eta_comment:'Existing',eta_due:'09/28 11:00 AM',sla_expiration:'-20d'}});
  assert.equal(whyFlagged(r),'ETA due within 2 hours');
  assert.equal(whyFlagged(r,{scannedAt:AT+7*86400000}),'ETA due within 2 hours');
  assert.equal(whyFlagged({...r,trigger:'covered'}),'Current ETA outside update window');
});

test('Unverified red labels ask for verification and never substitute a guessed SLA expiry',()=>{
  const r=row({trigger:'overdue',plan:null,order:{mode:'Online',task_status:'Available',eta_comment:'Existing',eta_due:'Expired',eta_red:true,sla_expiration:'3d'}});
  assert.equal(whyFlagged(r),'Red ETA timer — verify deadline');
  assert.equal(whyFlagged({...r,order:{...r.order,eta_red:false,sla_red:true,sla_expiration:'Unreadable'}}),'Red SLA timer — verify deadline');
  assert.equal(whyFlagged({...r,order:{...r.order,eta_red:false,sla_expiration:'Unreadable'}}),'Deadline overdue');
});

test('Malformed ETA dates never masquerade as a verified ETA overdue label',()=>{
  for(const eta_due of ['02/30 05:00 PM','02/29 05:00 PM','09/28 13:00 PM','09/28 05:61 PM','09/28/2026 13:00 PM']) {
    const r=row({order:{mode:'Online',task_status:'Available',eta_comment:'Existing',eta_due,sla_expiration:'-1d'}});
    assert.equal(whyFlagged(r,{scannedAt:AT}),'SLA overdue');
    assert.equal(whyFlagged(r),'SLA overdue');
  }
});

test('Saved labels use their verified receipt without current-clock reinterpretation',()=>{
  const r=row({status:'Saved',plan:null,saved_update:{action:'revision',base_eta:'2026-09-28T11:00:00-04:00',base_source:'Previous ETA'}});
  assert.equal(whyFlagged(r),'ETA overdue');
  assert.equal(whyFlagged({...r,saved_update:{...r.saved_update,base_source:'Product SLA'}}),'SLA overdue');
  assert.equal(whyFlagged({...r,saved_update:{action:'initial'}}),'Blank ETA comment');
});
