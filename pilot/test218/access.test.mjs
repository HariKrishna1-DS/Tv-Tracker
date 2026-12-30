import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {localAccess} from './access.mjs';

test('remove only revoked employees and never recycle a removed window ID',t=>{
  const load=storage(t),admin=load()(1);
  assert.throws(()=>admin('remove',{id:2}),/Revoke/);
  admin('approve',{id:2});
  assert.throws(()=>admin('remove',{id:2}),/Revoke/);
  admin('revoke',{id:2});
  admin('remove',{id:2});
  assert.deepEqual(load()(1)('list').map(p=>p.id),[1]);
  assert.throws(()=>load()(2)('identity'),/Unknown/);
  assert.equal(load()(1)('add',{label:'User 2'}),3);
});

function storage(t){
  const dir=mkdtempSync(join(tmpdir(),'tracker-users-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const mock={isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s),decryptString:b=>b.toString()};
  return (name='tracker')=>localAccess(dir,name,mock);
}
test('employees, approvals, roles and revocations persist by account',t=>{
  const load=storage(t);
  const people=load();
  const owner=people(1),employee=people(2);
  owner('rename',{id:2,label:'  Alex   Lee  '});
  const id=owner('add',{label:'Casey',approved:true});
  assert.throws(()=>owner('add',{label:'casey'}),/in use/);
  assert.throws(()=>owner('rename',{id:2,label:'   '}),/Enter a name/);
  assert.throws(()=>employee('add',{label:'Fake'}),/Administrator/);
  assert.equal(load('other')(2)('identity').label,'User 2');
  assert.equal(load('TRACKER')(2)('identity').label,'Alex Lee');
  assert.equal(load()(id)('identity').state,'approved');
  owner('promote',{id});
  const admin=people(id);
  assert.throws(()=>admin('revoke',{id:1}),/denied/);
  assert.throws(()=>admin('promote',{id:2}),/denied/);
  admin('approve',{id:2});
  assert.equal(load()(2)('identity').state,'approved');
  admin('revoke',{id:2});
  assert.equal(load()(2)('identity').state,'revoked');
  assert.equal(load()(id)('identity').role,'admin');
});
test('ADMIN can confirm only the invited profile and does not elevate privileges',t=>{
  const load=storage(t),people=load(),owner=people(1),employee=people(2);
  const args={checked:true,word:'ADMIN'};
  employee('confirm',args);
  assert.equal(employee('identity').state,'pending');
  assert.equal(owner('list')[1].requested,true);
  assert.throws(()=>employee('approve',{id:2}),/Administrator/);
  owner('invite',{id:2});
  assert.throws(()=>employee('confirm',{word:'ADMIN'}),/Check/);
  assert.throws(()=>employee('confirm',{checked:true,word:'wrong'}),/Check/);
  const other=people(owner('add',{label:'Other'}));
  other('confirm',{...args,id:2});
  assert.equal(other('identity').state,'pending');
  employee('confirm',args);
  assert.equal(load()(2)('identity').role,'employee');
  assert.equal(load()(2)('identity').state,'approved');
  assert.throws(()=>employee('list'),/Administrator/);
  owner('revoke',{id:2});
  employee('confirm',args);
  assert.equal(employee('identity').state,'revoked');
  assert.throws(()=>employee('rename',{id:2,label:'Eve'}),/Administrator/);
});
