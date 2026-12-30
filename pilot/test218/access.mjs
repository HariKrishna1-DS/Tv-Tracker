import {createHash,randomUUID} from 'node:crypto';
import {existsSync,readFileSync,writeFileSync,renameSync,unlinkSync} from 'node:fs';
import {join} from 'node:path';

function nameFor(label,people,except){
  const name=typeof label==='string'?label.normalize('NFC').replace(/\s+/g,' ').trim():'';
  if(!name||name.length>80||/[\p{Cc}\p{Cf}]/u.test(name))throw Error('Enter a name of 1 to 80 characters.');
  if(people.some(p=>p.id!==except&&p.label.toLowerCase()===name.toLowerCase()))throw Error('That name is already in use.');
  return name;
}

// Local profiles are windows within one Windows session. Only the main process
// assigns IDs. The typed word confirms an invitation and never grants a role.
export function localAccess(dir,account,safeStorage){
  const scope=createHash('sha256').update(account.trim().toLowerCase()).digest('hex');
  const path=join(dir,'members-'+scope+'.vault');
  if(!safeStorage.isEncryptionAvailable())throw Error('Windows credential storage is unavailable.');
  let people=[
    {id:1,label:'User 1',role:'owner',state:'approved'},
    {id:2,label:'User 2',role:'employee',state:'pending'}
  ];
  if(existsSync(path)){
    try{
      const data=JSON.parse(safeStorage.decryptString(readFileSync(path)));
      if(data.scope!==scope||!Array.isArray(data.people)||data.people.length<2||
        !data.people.every((p,i)=>p.id===i+1&&typeof p.label==='string'&&
          (i===0?p.role==='owner'&&p.state==='approved':
           p.state==='removed'||(p.role==='employee'||p.role==='admin')&&['pending','approved','revoked','invited'].includes(p.state))))throw Error();
      people=data.people;
    }catch{throw Error('Could not open saved approvals for this Windows profile. The original file has been preserved.');}
  }
  function save(next){
    const temp=path+'.'+randomUUID()+'.tmp';
    try{
      const bytes=safeStorage.encryptString(JSON.stringify({scope,people:next}));
      writeFileSync(temp,bytes,{flag:'wx',flush:true});
      renameSync(temp,path);
    }catch{
      try{unlinkSync(temp);}catch{}
      throw Error('Could not save user changes. Check available disk space and folder permissions.');
    }
    people=next;
  }
  const requests=new Set();
  const list=()=>people.filter(p=>p.state!=='removed').map(p=>({...p,requested:requests.has(p.id)}));
  return id=>(action,args={})=>{
    const me=people.find(p=>p.id===id);
    if(!me||me.state==='removed')throw Error('Unknown local profile.');
    const admin=me.state==='approved'&&me.role!=='employee';
    if(action==='identity')return {...me,requested:requests.has(id),...(admin?{members:list()}:{})};
    if(action==='confirm'){
      if(me.state==='approved')return;
      if(args.checked!==true||args.word!=='ADMIN')throw Error('Check the box and enter ADMIN.');
      if(me.state!=='invited'){requests.add(id);return;}
      save(people.map(p=>p===me?{...p,state:'approved',role:'employee'}:p));
      requests.delete(id);
      return;
    }
    if(!admin)throw Error('Administrator required');
    if(action==='list')return list();
    if(action==='add'){
      const user={id:people.length+1,label:nameFor(args.label,list()),role:'employee',
        state:args.approved===true?'approved':'pending'};
      save([...people,user]);
      return user.id;
    }
    const target=people.find(p=>p.id===args.id);
    if(!target||target.state==='removed')throw Error('Unknown local profile.');
    if(action==='remove'){
      if(target.state!=='revoked'||target.role!=='employee')throw Error('Revoke access first.');
      // Leave only the slot, so an old window can never inherit another employee's ID.
      save(people.map(p=>p===target?{id:p.id,label:'',state:'removed'}:p));
      requests.delete(target.id);
      return;
    }
    if(action==='rename'&&(me.role==='owner'||target.role==='employee'||target===me)){
      const label=nameFor(args.label,list(),target.id);
      save(people.map(p=>p===target?{...p,label}:p));
      return;
    }
    if(target===me||target.role==='owner'||(target.role==='admin'&&me.role!=='owner'))
      throw Error('Role change denied');
    const next={...target};
    if(action==='promote'||action==='demote'){
      if(me.role!=='owner'||target.state!=='approved')throw Error('Role change denied');
      next.role=action==='promote'?'admin':'employee';
    }else if(action==='revoke'){
      next.state='revoked';next.role='employee';
    }else if(action==='approve'||action==='invite'){
      if(target.state==='approved')throw Error('Already approved.');
      next.state=action==='approve'?'approved':'invited';
      next.role='employee';
    }else throw Error('Invalid user action.');
    save(people.map(p=>p===target?next:p));
    requests.delete(target.id);
  };
}
