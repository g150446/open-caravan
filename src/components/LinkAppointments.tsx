// 件名が患者名なのに患者につながっていない予定（患者番号なしで取り込んだ予定など）を、管理者が確かめてからつなぐ。
// 候補と照合はサーバーが行う（件名と、登録患者1人の氏名が、空白の違いを除いて完全に一致するもの）。
import {useCallback,useEffect,useState} from 'react';
import type {Api,Masters} from '../models';
import {dateKey,timeKey} from '../lib/date';

interface Candidate {id:string;version:number;startsAt:string;endsAt:string;title:string;staffIds:string[];seriesId:string|null;patient:{id:string;name:string;number:string}}
const dayLabel=(iso:string)=>{const d=dateKey(iso);return `${d.slice(0,4)}/${Number(d.slice(5,7))}/${Number(d.slice(8))}(${'日月火水木金土'[new Date(d+'T00:00:00Z').getUTCDay()]})`;};

export function LinkAppointments({api,masters,revision,onSaved}:{api:Api;masters:Masters;revision:number;onSaved:()=>Promise<void>}){
 const [items,I]=useState<Candidate[]|null>(null),[selected,S]=useState<Set<string>>(new Set()),[busy,B]=useState(false),[error,E]=useState(''),[done,D]=useState('');
 const load=useCallback(async()=>{try{const r=await api('appointments/link-candidates');I(r.data);S(new Set((r.data as Candidate[]).map(c=>c.id)));}catch(e){E((e as Error).message);}},[api]);
 useEffect(()=>{load();},[load]);
 const staffName=(id:string)=>masters.staff.find(s=>s.id===id)?.name??'—';
 const toggle=(id:string)=>S(s=>{const n=new Set(s);if(n.has(id))n.delete(id);else n.add(id);return n;});
 async function link(){
  if(!items)return;const chosen=items.filter(c=>selected.has(c.id));if(!chosen.length)return;B(true);E('');D('');
  let linked=0,rev=revision;
  try{for(let i=0;i<chosen.length;i+=300){const r=await api('appointments/link-patients','POST',{items:chosen.slice(i,i+300).map(c=>({id:c.id,version:c.version})),revision:rev});linked+=r.linked;rev=r.revision;}
   D(`${linked}件の予定を患者につなぎました。`);}
  catch(e){E((linked?`${linked}件はつなぎましたが、残りでエラーになりました: `:'')+(e as Error).message);}
  finally{await onSaved();await load();B(false);}
 }
 return <section className="import-card link-appointments">
  <h3>取り込んだ予定を患者につなぐ</h3>
  <p className="hint">件名が患者の氏名になっているのに、患者につながっていない予定です（患者番号なしで取り込んだ予定など）。件名と、登録している患者1人の氏名が一致するものだけを出します（空白の違いは無視。同姓同名や「さん」「外来」などが付いた件名は出ません）。つなぐと、その患者の訪問としてルート・前回／次回の予定・AI の予定組みで扱われます。</p>
  {error&&<p className="error" role="alert">{error}</p>}
  {done&&<p className="notice" role="status">{done}</p>}
  {items===null?<p className="hint">読み込み中…</p>:!items.length?<p className="hint">つながっていない予定はありません。</p>:<>
   <div className="table-wrap"><table><thead><tr><th><input type="checkbox" aria-label="すべて選ぶ" checked={selected.size===items.length} onChange={e=>S(e.target.checked?new Set(items.map(c=>c.id)):new Set())}/></th><th>日付</th><th>時刻</th><th>件名</th><th>つなぐ患者</th><th>担当</th></tr></thead>
    <tbody>{items.map(c=><tr key={c.id}><td><input type="checkbox" aria-label={`${dayLabel(c.startsAt)} ${c.title} を選ぶ`} checked={selected.has(c.id)} onChange={()=>toggle(c.id)}/></td><td>{dayLabel(c.startsAt)}</td><td>{timeKey(c.startsAt)}–{timeKey(c.endsAt)}</td><td>{c.title}{c.seriesId&&<small>繰り返しの回</small>}</td><td><strong>{c.patient.name}</strong><small>No. {c.patient.number}</small></td><td>{c.staffIds.map(staffName).join('・')}</td></tr>)}</tbody></table></div>
   <div className="form-footer"><button type="button" className="primary" disabled={busy||!selected.size} onClick={link}>{busy?'処理中…':`選んだ予定を患者につなぐ（${selected.size}件）`}</button></div>
  </>}
 </section>;
}
