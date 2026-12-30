import test from 'node:test';
import assert from 'node:assert/strict';
import {example,sampleRows} from '../sample.mjs';
import {controller} from '../client.mjs';

test('four distinct requests, mirrored partner comments, latest matching answer and historical deadlines',()=>{
  const fixture=example();
  const rows=sampleRows(fixture);
  assert.deepEqual(rows.map(r=>(r.received-r.out)/60000),[2183,451,5341,5]);
  assert.deepEqual(rows.map(r=>r.firstComment.user),['Reviewer 1','Reviewer 2','Reviewer 3','Reviewer 4']);
  assert.deepEqual(rows.map(r=>r.remainingMs/60000),[169,-1003,-6834,-6901]);
  assert.equal(rows.filter(r=>r.missed).length,1);
  assert.deepEqual(sampleRows(fixture,rows),rows);
  fixture.snapshot.workflows[0].sla='12/31/2026 03:27 PM [NB]';
  assert.deepEqual(sampleRows(fixture,rows),rows);
});

test('same-minute event order, latest reply at SLA, then a new unanswered request',()=>{
  const f=example();
  const flow=f.snapshot.workflows[0];
  flow.completed='';
  f.snapshot.notes=['Cannot Complete Order - B','Continue - final','Continue - first','Cannot Complete Order - A']
    .map((text,position)=>({text,position,user:'Pilot',timestamp:'2026-12-23 15:27'}));
  const rows=sampleRows(f);
  assert.equal(rows.length,2);
  assert.notEqual(rows[0].cycleId,rows[1].cycleId);
  assert.equal(rows[0].remainingMs,0);
  assert.equal(rows[0].receiptStatus,'SLA Positive');
  assert.equal(rows[1].waiting,true);
  assert.deepEqual(sampleRows(f,rows),rows);
  f.snapshot.notes=f.snapshot.notes.slice(1);
  flow.completed='12/23/2026 03:27 PM';
  assert(sampleRows(f)[0].completedWithin);
  flow.sla='unverified';
  assert.match(sampleRows(f)[0].issue,/deadline/);
});

test('a second product retains its own history and an ambiguous reply is flagged',()=>{
  const f=example();
  const other={...f.snapshot.workflows[0],product:'Other',public_id:'sample-B',suspended:'12/28/2026 10:30 AM'};
  f.snapshot.workflows.push(other);
  f.snapshot.notes.unshift({timestamp:'2026-12-28 10:40',text:'Product [Other] Continue - second product'});
  const second={...f,order:{...f.order,workflowId:'sample-B',product:'Other'}};
  assert.equal(sampleRows(f).length,4);
  assert.equal(sampleRows(second).length,1);
  assert.equal(sampleRows(second)[0].received-sampleRows(second)[0].out,600000);
  f.snapshot.notes.unshift({timestamp:'2026-12-28 10:41',text:'Continue - unclear'});
  assert.match(sampleRows(f).at(-1).issue,/could not be matched/);
  assert.equal(sampleRows(second)[0].received,null);
});

test('an internal suspension timestamp does not create another cycle',()=>{
  const f=example();
  f.snapshot.workflows[0].suspended='12/28/2026 01:40 PM';
  assert.equal(sampleRows(f).length,4);
});

test('interruption keeps the last viewed result, reconnect refreshes and revocation clears it',async t=>{
  const rows=sampleRows(example());
  let connected=true,allowed=true,version=1,state;
  const call=async action=>{
    if(!connected)throw Error('connection lost');
    if(action==='identity')return {state:allowed?'approved':'revoked',role:'employee'};
    if(!allowed)throw Error('Approval required');
    if(action==='rows')return rows;
    if(action==='status')return {version,last:version,role:'employee',serverTime:Date.parse('2026-12-29')};
    throw Error(action);
  };
  const service=controller(call,data=>state=data);
  t.after(()=>service.close());
  await service.command('range',{from:'2026-12-22',to:'2026-12-28'});
  assert.equal(state.rows.length,4);
  connected=false;
  await service.command('refresh');
  assert(!state.available && state.last===1 && state.rows.length===4);
  connected=true;version++;
  await service.command('refresh');
  assert(state.available && state.last===2 && state.rows.length===4);
  allowed=false;
  await service.command('refresh');
  assert(!state.rows);
  await service.command('refresh');
  assert.equal(state.profile.state,'revoked');
});
