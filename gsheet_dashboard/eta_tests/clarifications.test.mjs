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
  assert.equal(first[0].replyComment,null);
  const reply={timestamp:'2026-09-22 13:00',user:'Reviewer',text:'Continue - latest'};
  snapshot.notes.push(reply,
    {timestamp:'2026-09-22 12:00',text:'Continue - earlier'});
  const second = await scanClarifications(site,first);
  assert.equal(second[0].received,second[0].sla);
  assert.deepEqual(second[0].replyComment,reply);
  assert.deepEqual(await scanClarifications(site,second),second);
  snapshot.notes.splice(1,1);
  workflow.suspended = '09/22/2026 02:00 PM';
  const third = await scanClarifications(site,second);
  assert.equal(third.length,2);
  assert.deepEqual(third.map(row=>row.active),[false,true]);
  assert.equal(third[1].received,null);
  assert.equal(third[1].replyComment,null);
  assert.deepEqual(third[0].replyComment,reply);
  site.orders = [];
  workflow.suspended = '';
  workflow.completed = '09/22/2026 04:00 PM';
  snapshot.notes.push({timestamp:'2026-09-22 15:15',text:'Product [Full Title] Continue - resolved'});
  const last = await scanClarifications(site,third);
  assert.equal(last.some(row=>row.active),false);
  assert.equal(last[0].received,last[0].sla);
  assert.equal(last[1].received,parseTime('09/22/2026 03:15 PM'));
  assert.deepEqual(last[0].replyComment,reply);
  assert.equal(last[1].replyComment.text,'Product [Full Title] Continue - resolved');
  assert.equal(last[1].completed,parseTime(workflow.completed));
  assert.deepEqual(await scanClarifications(site,last),last);
});

test('the reply stays with its workflow and cycle when the same product is suspended again',async()=>{
  const {site,workflow,snapshot}=await example();
  workflow.wfid='111';
  workflow.suspended='';
  snapshot.notes=[
    ['13:50','111','Cannot Complete Order - new request'],
    ['12:40','222','Continue - different workflow'],
    ['12:40','111','Continue - use the other website'],
    ['12:40','111','Continue - checking'],
    ['12:17','111','Cannot Complete Order - website unavailable']
  ].map(([time,id,text],position)=>({position,timestamp:'2026-09-22 '+time,user:'User '+position,
    text:'Product [Full Title] (WFID:'+id+') '+text}));
  const [first,second]=await scanClarifications(site,[]);
  assert.equal(first.firstComment.user,'User 4');
  assert.equal(first.received,parseTime('09/22/2026 12:40 PM'));
  assert.deepEqual(first.replyComment,{timestamp:'2026-09-22 12:40',user:'User 2',text:snapshot.notes[2].text});
  assert.equal(second.replyComment,null);
});

test('an older completed file recovers its reply once without changing saved outcomes',async()=>{
  const {site,workflow,snapshot}=await example();
  const note={timestamp:'2026-09-22 11:00',user:'Reviewer',text:'Continue - resolved'};
  snapshot.notes=[note];
  workflow.completed='09/22/2026 12:00 PM';
  const [saved]=await scanClarifications(site,[]);
  delete saved.replyComment;
  saved.active=false;
  site.orders=[];
  workflow.sla='09/22/2026 03:00 PM';
  const result=await scanClarifications(site,[saved]);
  assert.deepEqual(result,[{...saved,replyComment:note}]);
  site.tab=()=>assert.fail('closed file was fetched twice');
  assert.deepEqual(await scanClarifications(site,result),result);
});

test('legacy completed orders recover both saved times even across intervening requests and mirrored workflows',async()=>{
  const {site,workflow,snapshot}=await example();
  workflow.wfid='101';
  workflow.completed='09/22/2026 01:01 PM';
  const note=(at,id,text)=>({timestamp:'2026-09-22 '+at,user:'Reviewer',text:'Product [Full Title] (WFID:'+id+') '+text});
  const later=note('11:25',101,'[Int] - Suspended for further review');
  const sent=note('10:00',102,'[Ext] - Partner cannot complete order');
  const reply=note('11:11',101,'Continue - proceed with the search');
  snapshot.notes=[later,note('11:11',102,'Continue - proceed with the search'),reply,
    note('10:52',101,'Cannot Complete Order - prior documents unavailable'),
    note('10:00',101,'CancelPartnerManagerInsertTaskType suspended partner wf:102'),sent];
  const [base]=await scanClarifications(site,[]);
  site.orders=[];
  const {cycleId,replyComment,...legacy}=base;
  const saved={...legacy,active:false,out:parseTime(workflow.suspended),received:parseTime('09/22/2026 11:11 AM'),
    firstComment:later,issue:'',closedCycle:false};
  for (const row of [saved,{...saved,replyComment:null}]) {
    assert.deepEqual(await scanClarifications(site,[row]),[{...row,firstComment:sent,replyComment:reply}]);
  }
  snapshot.notes=[later,note('11:11',102,'Continue - another workflow'),note('11:12',101,'Continue - wrong minute')];
  const [result]=await scanClarifications(site,[{...saved,replyComment:null}]);
  assert.equal(result.replyComment,null);
  assert.equal(result.firstComment,null);
});

test('a failed lookup can be retried and the check reaches more than ten closed files',async()=>{
  const {site,workflow,snapshot}=await example();
  const reply={timestamp:'2026-09-22 11:00',user:'Reviewer',text:'Continue - proceed'};
  snapshot.notes=[reply];
  workflow.completed='09/22/2026 12:00 PM';
  const [saved]=await scanClarifications(site,[]);
  site.orders=[];
  const rows=Array.from({length:12},(_,i)=>({...saved,active:false,replyComment:null,key:String(i),
    url:saved.url.replace('11111111-',String(i).padStart(8,'0')+'-')}));
  let reads=0;
  site.tab=async()=>{if(++reads===1) throw Error('Temporary failure');};
  const first=await scanClarifications(site,rows);
  assert.equal(reads,12);
  assert.equal(first[0].replyComment,null);
  assert.ok(first.slice(1).every(row=>row.replyComment.text===reply.text));
  const second=await scanClarifications(site,first);
  assert.equal(reads,13);
  assert.deepEqual(second[0].replyComment,reply);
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
  assert.equal(unsure[0].replyComment,null);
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
  assert.deepEqual(row.replyComment,{timestamp:'2026-09-22 10:21',user:'Other',text:'Continue - ready'});
});
