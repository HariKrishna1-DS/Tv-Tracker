import React,{useState} from 'react';
import {CheckCircle2,ShieldCheck,Pencil,UserPlus,ArrowRight,Trash2} from 'lucide-react';

const roles={owner:'Super Admin',admin:'Admin',employee:'Employee'};

export function LiveAccess({profile,act,busy}){
  const [checked,setChecked]=useState(false);
  const [word,setWord]=useState('');
  if(!profile)return <p role="status">Opening shared orders…</p>;
  if(profile.state==='unknown')return <section className="panel access live-access">
    <ShieldCheck size={28}/><h2>Waiting for team access</h2>
    <p>Send this public team ID to your administrator. They can add you in the Admin Panel. Orders open automatically once approved.</p>
    <code style={{overflowWrap:'anywhere'}}>{profile.id}</code>
  </section>;
  const invited=profile.state==='invited';
  return <section className="panel access live-access">
    <ShieldCheck size={28}/>
    <h2>{profile.label}</h2>
    {profile.requested?<div role="status"><strong>Approval requested</strong>
      <p>Your orders will open automatically when an administrator approves you.</p></div>:
    <form onSubmit={event=>{event.preventDefault();act('confirm',{checked,word});}}>
      <p>{invited?'Your administrator has enabled access. Confirm once to open your orders.':
        'Ask your administrator to approve this profile. Your orders will open automatically after approval.'}</p>
      <label className="approval-check"><input type="checkbox" checked={checked} onChange={e=>setChecked(e.target.checked)}/>
        {invited?'Confirm approval':'Request approval'}</label>
      <label>Type <strong>ADMIN</strong> to confirm
        <input type="text" value={word} placeholder="ADMIN" autoComplete="off" maxLength={5}
          onChange={e=>setWord(e.target.value.toUpperCase())}/></label>
      <button type="submit" className="primary" disabled={busy||!checked||word!=='ADMIN'}>
        {invited?'Open orders':'Send request'} <ArrowRight size={15}/>
      </button>
    </form>}
  </section>;
}

function EmployeeForm({person,onClose,act,busy,team}){
  const [id,setID]=useState('');
  const [label,setLabel]=useState(person?.label||'');
  const [approved,setApproved]=useState(false);
  return <form className="line employee-form" onSubmit={async event=>{
    event.preventDefault();
    const result=person?await act('rename',{id:person.id,label}):await act('add',{label,approved,id});
    if(result)onClose();
  }}>
    <label>Employee name <input autoFocus maxLength={80} value={label} required
      onChange={e=>setLabel(e.target.value)} placeholder="Full name"/></label>
    {team&&!person&&<label>Public team ID <input required value={id} pattern="[0-9a-f]{64}"
      placeholder="Paste employee’s team ID" onChange={e=>setID(e.target.value.trim().toLowerCase())}/></label>}
    {!person&&<label className="approval-check"><input type="checkbox" checked={approved}
      onChange={e=>setApproved(e.target.checked)}/>Approve now</label>}
    <button className="primary" disabled={busy||!label.trim()}>{person?'Save name':'Create user'}</button>
    <button type="button" onClick={onClose} disabled={busy}>Cancel</button>
  </form>;
}

export function LiveAdmin({profile,act,busy,team}){
  const [edit,setEdit]=useState(null);
  const [remove,setRemove]=useState(null);
  const owner=profile.role==='owner';
  const members=profile.members||[];
  return <section className="panel admin live-admin">
    <div className="line">
      <h2>Access management <small>({members.length})</small></h2>
      <button className="primary" disabled={busy} onClick={()=>setEdit('add')}><UserPlus size={16}/>Add user</button>
    </div>
    {team?<p>Verify each employee’s public team ID before approval. One approval covers both sections. The selected source PC can publish results for everyone.</p>:
      <p>Approve directly or check <b>Allow ADMIN</b> for an employee to confirm in their window. Access stays saved on this PC for this Tracker account until revoked.</p>}
    {edit==='add'&&<EmployeeForm team={team} act={act} busy={busy} onClose={()=>setEdit(null)}/>}
    {members.map(person=>{
      const self=person.id===profile.id;
      const manage=!self&&(owner||person.role==='employee');
      const approved=person.state==='approved';
      const invited=person.state==='invited';
      const send=action=>act(action,{id:person.id});
      return <div className="member" key={person.id}>
        {edit===person.id?
          <EmployeeForm person={person} act={act} busy={busy} onClose={()=>setEdit(null)}/>:
          <div className="line">
            <div className="employee-name"><strong>{person.label}{self?' (you)':''}</strong><small>{roles[person.role]}
              {team&&' · ID …'+person.id.slice(-8)}{team?.publisher===person.id&&' · Source PC'}</small></div>
            <span className={'access-state '+(approved?'approved':'')}>
              {approved&&<CheckCircle2 size={14}/>}{person.requested?'Approval requested':approved?'Approved':invited?'Ready to confirm':person.state==='revoked'?'Revoked':'Pending'}</span>
            {(self||manage)&&<button disabled={busy} onClick={()=>setEdit(person.id)}><Pencil size={14}/>Edit name</button>}
            {team&&owner&&approved&&team.publisher!==person.id&&
              <button disabled={busy} onClick={()=>send('source')}>Set as source</button>}
            {manage&&<>
              {!team&&<button disabled={busy} onClick={()=>send('openUser')}>Open window</button>}
              {person.state==='revoked'&&(remove===person.id?
                <><span>Remove {person.label}?</span>
                <button className="revoke" disabled={busy} onClick={()=>send('remove')}>Confirm removal</button>
                <button disabled={busy} onClick={()=>setRemove(null)}>Cancel</button></>:
                <button className="revoke" disabled={busy} onClick={()=>setRemove(person.id)}><Trash2 size={14}/>Remove user</button>)}
              {!approved&&<>
                <label className="approval-check"><input type="checkbox" checked={invited} disabled={busy}
                  onChange={()=>send(invited?'revoke':'invite')}/>Allow ADMIN</label>
                <button className="primary" disabled={busy} onClick={()=>send('approve')}>Approve</button>
                {person.requested&&<button disabled={busy} onClick={()=>send('revoke')}>Decline</button>}
              </>}
              {approved&&<>
                {owner&&<button disabled={busy} onClick={()=>send(person.role==='admin'?'demote':'promote')}>
                  {person.role==='admin'?'Remove admin':'Make admin'}</button>}
                <button className="revoke" disabled={busy} onClick={()=>send('revoke')}>Revoke access</button>
              </>}
            </>}
          </div>}
      </div>;
    })}
  </section>;
}
