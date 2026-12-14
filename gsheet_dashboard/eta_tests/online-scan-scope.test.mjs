import test from 'node:test';
import assert from 'node:assert/strict';
import {Engine} from '../eta/lib/engine.js';
import {queueEligibility,orderKey} from '../eta/lib/rules.js';
import {fixture,FakeSite,FakeJournal,NOW} from './fixtures.mjs';

test('Online blank comments cannot bypass healthy, missing or current ETA timers; Ground still fills blanks',async()=>{
  const {order}=await fixture('ground');
  for(const patch of [{sla_expiration:'3d 0m',sla_red:false},{sla_expiration:'',sla_red:false},{sla_expiration:'-1d 0m',sla_red:true,eta_due:'09/30/2026 05:00 PM'}]) {
    const online={...order,...patch,mode:'Online'};
    assert.equal(queueEligibility('sla',online,NOW).candidate,false);
    assert.equal(queueEligibility('ground',{...online,mode:'Ground'},NOW).candidate,true);
  }
  assert.equal(queueEligibility('sla',{...order,mode:'Online',sla_expiration:'-1m',sla_red:true},NOW).candidate,true);
  assert.equal(queueEligibility('sla',{...order,mode:'Online',task_status:'Workflow Suspended'},NOW).candidate,false);
});

test('A queue with 112 blank Online products opens only overdue or soon-due details',async()=>{
  const f=await fixture('ground'),site=new FakeSite(f),events=[];site.orders=[];
  for(let i=0;i<112;i++){
    const order={...f.order,number:'TPS-SCOPE-'+i,url:f.order.url.replace('11111111-',String(i).padStart(8,'0')+'-'),mode:'Online',sla_expiration:i===0?'-1h':i===1?'1h':'3d',sla_red:i===0};order.key=await orderKey(order);site.orders.push(order);
  }
  const engine=new Engine(site,new FakeJournal(),async e=>events.push(e),()=>NOW),rows=await engine.preview('sla',true);
  assert.equal(site.opens,2);assert.equal(rows.filter(r=>r.candidate).length,2);
  assert.equal(events.filter(e=>e.progress).at(-1).progress.total,2);
  assert.equal(events.find(e=>e.stats).stats.rawTotal,112);assert.equal(site.clicks,0);
});
