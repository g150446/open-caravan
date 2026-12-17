import {useEffect,useRef,useState} from 'react';
import {findAiPatients,normalizeAiPhone} from '../lib/aiPhone';
import type {Api,Patient} from '../models';

interface Target {patientId:string;phone:string;name:string;label:string}

export function AiPhoneTargets({api,patients}:{api:Api;patients:Patient[]}){
 const [targets,setTargets]=useState<Target[]|null>(null);
 const [query,setQuery]=useState('');
 const [patientId,setPatientId]=useState('');
 const [phone,setPhone]=useState('');
 const [busy,setBusy]=useState(false);
 const [message,setMessage]=useState('');
 const serial=useRef(0);
 const mutating=useRef(false);
 useEffect(()=>{
  let active=true;
  async function refresh(){
   if(mutating.current)return;
   const current=++serial.current;
   try{
    const data:{targets:Target[]}=await api('monitor/ai-targets');
    if(active&&serial.current===current)setTargets(data.targets);
   }catch(err){if(active&&serial.current===current)setMessage((err as Error).message);}
  }
  void refresh();
  const timer=setInterval(()=>void refresh(),30000);
  return ()=>{active=false;clearInterval(timer);};
 },[api]);

 const search=query.trim();
 const shown=findAiPatients(patients,search);
 const picked=shown.find(patient=>patient.id===patientId);
 const contacts=new Map<string,string>();
 if(picked?.active){
  for(const contact of picked.phoneContacts??[]){
   const normalized=normalizeAiPhone(contact.phone);
   if(normalized&&!contacts.has(normalized))contacts.set(normalized,contact.label+' '+contact.phone);
  }
 }
 const selectedPhone=contacts.has(phone)?phone:'';
 const missingPhone=Boolean(picked&&!picked.phoneContacts?.length);
 const contactPlaceholder=!picked?'先に患者を選択':missingPhone?'番号なし':
  !picked.active?'無効な患者は対象にできません':
  !contacts.size?'対象にできる国内番号がありません':'番号を選択';
 const alreadySelected=targets?.some(target=>target.patientId===patientId&&target.phone===selectedPhone);
 async function change(action:'add'|'remove',chosenPatient:string,chosenPhone:string){
  if(mutating.current)return;
  mutating.current=true;
  const current=++serial.current;
  setBusy(true);setMessage('');
  try{
   const data:{targets:Target[]}=await api('monitor/ai-targets','POST',{action,patientId:chosenPatient,phone:chosenPhone});
   if(serial.current===current)setTargets(data.targets);
   if(action==='add')setPhone('');
  }catch(err){setMessage((err as Error).message);}
  finally{mutating.current=false;setBusy(false);}
 }

 return <section className="monitor-presence" aria-labelledby="ai-phone-targets-heading">
  <strong id="ai-phone-targets-heading">AI 応答の対象番号</strong>
  <div className="form-grid">
   <label>患者を検索 <input value={query} placeholder="氏名・カナ・患者番号" onChange={e=>{setQuery(e.target.value);setPatientId('');setPhone('');}}/></label>
   <label>患者 <select aria-describedby={missingPhone?'ai-phone-targets-missing-phone':undefined} size={shown.length?Math.min(shown.length+1,6):undefined} value={picked?.id??''} onChange={e=>{setPatientId(e.target.value);setPhone('');}}>
    <option value="">{search?(shown.length?'患者を選択':'該当する患者がいません'):'先に患者を検索'}</option>
    {shown.map(patient=><option key={patient.id} value={patient.id}>{patient.name}（{patient.number}）{!patient.active?' — 無効':!patient.phoneContacts?.length?' — 電話連絡先なし':''}</option>)}
   </select></label>
   <label>電話連絡先 <select value={selectedPhone} disabled={!contacts.size} onChange={e=>setPhone(e.target.value)}>
    <option value="">{contactPlaceholder}</option>
    {[...contacts].map(([number,label])=><option key={number} value={number}>{label}</option>)}
   </select></label>
   <button type="button" disabled={busy||!selectedPhone||!targets||alreadySelected} onClick={()=>void change('add',patientId,selectedPhone)}>対象に追加</button>
  </div>
  {missingPhone&&<small id="ai-phone-targets-missing-phone" className="monitor-message error" role="alert">電話番号が登録されていません</small>}
  {message&&<small role="alert">{message}</small>}
  {alreadySelected&&<small>この番号は対象に登録済みです。</small>}
  {!targets?<small>対象番号を読み込んでいます…</small>:targets.length===0?<small>対象番号は登録されていません。</small>:
   <ul>{targets.map(target=><li key={target.patientId+'-'+target.phone}>
    {target.name} · {target.label} · {target.phone}{' '}
    <button type="button" disabled={busy} aria-label={target.name+' '+target.label+'の対象番号を解除'} onClick={()=>void change('remove',target.patientId,target.phone)}>解除</button>
   </li>)}</ul>}
  <small>変更は通常30秒以内に電話に反映されます。</small>
 </section>;
}
