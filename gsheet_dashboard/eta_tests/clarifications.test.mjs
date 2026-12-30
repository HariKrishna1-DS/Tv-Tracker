import test from 'node:test';
import assert from 'node:assert/strict';
import {clarificationReason, scanClarifications} from '../eta/clarifications.js';
import {pageCommand} from '../eta/lib/page.js';
import {parseTime} from '../eta/lib/rules.js';
import {fixture, pageFixture} from './fixtures.mjs';

test('only qualifying task statuses and reasons open a clarification', () => {
  const reason = (task_status, value) => clarificationReason({task_status, queue_fields:[{name:'Comment',value}]});
  assert.equal(reason('Workflow Suspended'), 'Workflow Suspended');
  assert.equal(reason(' BLOCKED '), 'Blocked');
  assert.equal(reason('Task Suspended - Cannot Complete Order'), 'Task Suspended - Cannot Complete Order');
  assert.equal(reason('Task Suspended', 'Cannot Complete Order - need parcel'), 'Task Suspended - Cannot Complete Order');
  assert.equal(reason('Task Suspended', 'Other reason'), '');
  assert.equal(reason('Available', 'Cannot Complete Order'), '');
});

async function example() {
  const {order, account, snapshot} = await fixture();
  const workflow = snapshot.workflows[0];
  workflow.suspended = '09/22/2026 10:00 AM';
  order.task_status = 'Workflow Suspended';
  const site = {
    orders:[order], checkStop(){},
    async queue(){return {account,orders:this.orders};},
    async tab(kind,url){assert.equal(url,order.url);},
    async call(page,command){assert.equal(command,'clarification');return snapshot;}
  };
  return {site,workflow,snapshot};
}

test('the latest reply in each cycle survives queue removal, repeated scans and completion',async()=>{
  const {site,workflow,snapshot} = await example();
  snapshot.notes = [{timestamp:'2026-09-22 09:55',text:'Continue - old'}];
  const first = await scanClarifications(site,[]);
  assert.equal(first.length,1);
  assert.equal(first[0].active,true);
  assert.equal(first[0].received,null);
  snapshot.notes.push({timestamp:'2026-09-22 13:00',text:'Continue - latest'},
    {timestamp:'2026-09-22 12:00',text:'Continue - earlier'});
  const second = await scanClarifications(site,first);
  assert.equal(second[0].received,second[0].sla);
  assert.deepEqual(await scanClarifications(site,second),second);
  workflow.suspended = '09/22/2026 02:00 PM';
  const third = await scanClarifications(site,second);
  assert.equal(third.length,2);
  assert.deepEqual(third.map(row=>row.active),[false,true]);
  assert.equal(third[1].received,null);
  site.orders = [];
  workflow.suspended = '';
  workflow.completed = '09/22/2026 04:00 PM';
  snapshot.notes.push({timestamp:'2026-09-22 15:15',text:'Product [Full Title] Continue - resolved'});
  const last = await scanClarifications(site,third);
  assert.equal(last.some(row=>row.active),false);
  assert.equal(last[0].received,last[0].sla);
  assert.equal(last[1].received,parseTime('09/22/2026 03:15 PM'));
  assert.equal(last[1].completed,parseTime(workflow.completed));
  assert.deepEqual(await scanClarifications(site,last),last);
});

test('newest unfinished TitleVision task is retained after closure and duplicate queue scans',async()=>{
  const {site,workflow,snapshot} = await example();
  const old = {...workflow, public_id:'old',completed:'09/19/2026 11:00 AM'};
  workflow.arrival='09/21/2026 10:00:03 AM';
  workflow.tasks=[{arrival:'09/21/2026 11:10:10 AM'},{arrival:'09/21/2026 06:00 PM',completed:'09/21/2026 07:00 PM'},
    {arrival:'09/21/2026 02:23:42 PM'}];
  snapshot.workflows.push(old);
  site.orders.push({...site.orders[0],arrival:'09/21/2026 10:00 AM'});
  const first=await scanClarifications(site,[]);
  assert.equal(first.length,1);
  assert.equal(first[0].arrival,parseTime('09/21/2026 02:23:42 PM'));
  assert.deepEqual(await scanClarifications(site,first),first);
  site.orders=[];
  workflow.completed='09/22/2026 12:55 PM';
  workflow.tasks=[];
  snapshot.notes.push({timestamp:'2026-09-22 12:53:10',text:'Continue - received'});
  const [last]=await scanClarifications(site,first);
  assert.equal(last.arrival,first[0].arrival);
  assert.equal(last.received,parseTime('09/22/2026 12:53:10 PM'));
  assert.equal(last.completed,parseTime(workflow.completed));
});

test('retain an explicit suspension before Arrival Time for SLA comparison',async()=>{
  const {site,workflow} = await example();
  workflow.suspended = '09/10/2026 10:19 AM';
  const [row] = await scanClarifications(site,[]);
  assert.equal(row.out,parseTime(workflow.suspended));
  assert.ok(row.out < row.arrival);
});

test('unreadable details and unrelated product replies never invent an In Time',async()=>{
  const {site,workflow,snapshot} = await example();
  workflow.suspended = '';
  snapshot.notes.push({timestamp:'2026-09-22 11:00',text:'Continue - old'});
  const pending = await scanClarifications(site,[]);
  assert.match(pending[0].issue,/Suspend Time/);
  assert.equal(pending[0].received,null);
  workflow.suspended = '09/22/2026 10:00 AM';
  snapshot.workflows.push({...workflow,public_id:'other',product:'Update'});
  const unsure = await scanClarifications(site,pending);
  assert.equal(unsure.length,1);
  assert.match(unsure[0].issue,/one product/);
  snapshot.notes[0].text = 'Product [Update] Continue - for another order';
  const resolved = await scanClarifications(site,unsure);
  assert.equal(resolved[0].received,null);
  assert.equal(resolved[0].issue,'');
});

test('clarification page reader obtains suspension and comments without a reminder form',async()=>{
  const f = await fixture();
  const {document,location,workflowRow} = pageFixture(f);
  workflowRow.children[12].innerText = '09/22/2026 10:00 AM';
  const cell = innerText=>({innerText});
  const original = document.querySelector;
  document.querySelector = selector=>{
    if (selector.endsWith('_ProductsDdl')) return {selectedOptions:[{textContent:'ALL'}]};
    if (selector.endsWith('_dgComments')) return {
      rows:[{cells:['Flag','TimeStamp','User','Comments'].map(cell)},
        {cells:['','2026-09-22 11:21','Tester','Cannot Complete Order - need a deed'].map(cell)},
        {cells:['','2026-09-22 10:21','Other','Continue - ready'].map(cell)}],
      querySelectorAll:()=>[]
    };
    return selector.includes('Reminders') ? null : original(selector);
  };
  const read = new Function('document','location','return ('+pageCommand.toString()+')')(document,location);
  const result = await read('clarification',{account:f.account,order:f.order});
  assert.equal(result.workflows[0].suspended,'09/22/2026 10:00 AM');
  assert.equal(result.notes[0].timestamp,'2026-09-22 11:21');
  assert.deepEqual(result.firstComment,{timestamp:'2026-09-22 11:21',user:'Tester',text:'Cannot Complete Order - need a deed'});
  const {site,snapshot} = await example();
  Object.assign(snapshot,result);
  const [row,second] = await scanClarifications(site,[]);
  assert.deepEqual(second.firstComment,result.firstComment);
  assert.equal(row.firstComment,null);
  assert.equal(second.received,null);
  assert.equal(row.received,parseTime('09/22/2026 10:21 AM'));
});
