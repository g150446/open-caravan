import {patientForTitle} from '../lib/patientName';
import {useEffect,useRef,useState,type ReactNode,type FormEvent} from 'react';
import {visitMarks,type Appointment,type Patient,type PatientPhoneContact,type MasterResource,type MasterRecord,type Staff,type Masters,type Api,type Series} from '../models';
import {VisitPrefsEditor} from './VisitPrefsEditor';
import {effectivePrefs,hasPrefs,prefsSummary,slotLabel,slotOfForm} from '../lib/visitPrefs';
import {effectivePharmacy,emptyPharmacy,isOpenOn} from '../lib/pharmacy';
import {markClass,markLabel,storedVisitMarks} from '../lib/visitMark';
import {matchesPatient} from '../lib/patientSearch';
import {dateKey,timeKey,addDays,type Recurrence} from '../lib/date';
import {uniqueLogin} from '../lib/romaji';
import {facilityColor,nextFacilityColor} from '../lib/facilityColor';
import {organizationLabels,patientOrganizationLinks} from '../lib/organizations';
import {bankTransferLabels,bankTransferStatuses} from '../lib/bankTransfer';
export function Dialog({title,children,onClose,focusSelector}:{title:string;children:ReactNode;onClose:()=>void;focusSelector?:string}){
 const ref=useRef<HTMLDialogElement>(null);
 useEffect(()=>{
  const dialog=ref.current;
  if(!dialog)return;
  dialog.showModal();
  if(focusSelector)dialog.querySelector<HTMLElement>(focusSelector)?.focus();
  return ()=>dialog.close();
 },[focusSelector]);
 return <dialog ref={ref} onCancel={e=>{e.preventDefault();onClose();}} aria-label={title}><div className="dialog-head"><h2>{title}</h2><button type="button" className="icon" aria-label="閉じる" onClick={onClose}>×</button></div>{children}</dialog>;}
export function Field({label,children}:{label:string;children:ReactNode}){return <label className="field"><span>{label}</span>{children}</label>;}
function Footer({busy,onClose}:{busy:boolean;onClose:()=>void}){return <div className="form-footer"><button type="button" onClick={onClose}>キャンセル</button><button className="primary" disabled={busy}>{busy?'保存中…':'保存する'}</button></div>;}
const quarterHours=Array.from({length:96},(_,i)=>`${String(Math.floor(i/4)).padStart(2,'0')}:${String(i%4*15).padStart(2,'0')}`);
function ScheduleTimeSelect({value,onChange,latest='23:45'}:{value:string;onChange:(value:string)=>void;latest?:string}){
 // Keep imported or previously saved times selectable without rounding them.
 const options=[...new Set([...quarterHours.filter(t=>t<=latest),value])].sort();
 return <select required value={value} onChange={e=>onChange(e.target.value)}>{options.map(time=><option key={time} value={time}>{time}</option>)}</select>;
}
// 患者名・ふりがな・患者番号の一部で候補を絞り込んで選ぶ（クロスログの患者選択と同じ操作）。
function PatientPicker({value,masters,onChange}:{value:string;masters:Masters;onChange:(id:string)=>void}){
 const selected=masters.patients.find(p=>p.id===value);const [query,Q]=useState(''),[open,OP]=useState(false),[cursor,C]=useState(0);const box=useRef<HTMLDivElement>(null);
 useEffect(()=>{if(!open)return;const close=(e:MouseEvent)=>{if(!box.current?.contains(e.target as Node))OP(false);};document.addEventListener('mousedown',close);return ()=>document.removeEventListener('mousedown',close);},[open]);
 const candidates=masters.patients.filter(p=>(p.active||p.id===value)&&matchesPatient(p,query)).sort((a,b)=>(a.kana||a.name).localeCompare(b.kana||b.name,'ja'));const shown=candidates.slice(0,100);
 const options:{id:string;label:string;sub?:string}[]=[...(query?[]:[{id:'',label:'一般予定（患者なし）'}]),...shown.map(p=>({id:p.id,label:`${p.name}（${p.number}）`,sub:p.facilityId?(masters.facilities.find(f=>f.id===p.facilityId)?.name??'施設'):'居宅'}))];
 const pick=(id:string)=>{onChange(id);Q('');OP(false);};
 return <div className="patient-picker" ref={box}><input role="combobox" aria-expanded={open} aria-autocomplete="list" placeholder={selected?'':'患者名・ふりがな・番号で検索'} value={open?query:selected?`${selected.name}（${selected.number}）`:query?query:'一般予定（患者なし）'} onFocus={e=>{OP(true);Q('');C(0);e.target.select();}} onChange={e=>{Q(e.target.value);OP(true);C(0);}} onKeyDown={e=>{if(e.nativeEvent.isComposing||e.keyCode===229)return;/* 日本語入力の変換確定のEnterで候補を選ばない */if(e.key==='ArrowDown'){e.preventDefault();OP(true);C(c=>Math.min(c+1,options.length-1));}else if(e.key==='ArrowUp'){e.preventDefault();C(c=>Math.max(c-1,0));}else if(e.key==='Enter'&&open){e.preventDefault();if(options[cursor])pick(options[cursor].id);}else if(e.key==='Escape'){OP(false);}}}/>
 {open&&<ul className="patient-options" role="listbox">{options.length?options.map((o,i)=><li key={o.id||'none'} role="option" aria-selected={o.id===value} className={i===cursor?'active':''} onMouseDown={e=>{e.preventDefault();pick(o.id);}} onMouseEnter={()=>C(i)}><span>{o.label}</span>{o.sub&&<small>{o.sub}</small>}</li>):<li className="empty">該当する患者がいません</li>}{candidates.length>shown.length&&<li className="empty">ほか {candidates.length-shown.length} 件。名前を続けて入力して絞り込んでください。</li>}</ul>}</div>;
}
export function ScheduleForm({appointment,series,date,initialStaffIds,masters,revision,api,onSaved,onClose}:{appointment?:Appointment;series?:Series|null;date:string;initialStaffIds?:string[];masters:Masters;revision:number;api:Api;onSaved:()=>Promise<void>;onClose:()=>void}){
 const [v,set]=useState({patientId:appointment?.patientId??'',title:appointment?.title??'',date:appointment?dateKey(appointment.startsAt):date,startTime:appointment?timeKey(appointment.startsAt):'09:00',endTime:appointment?timeKey(appointment.endsAt):'09:30',memo:appointment?.memo??'',marks:appointment?storedVisitMarks(appointment):[],staffIds:appointment?.staffIds??initialStaffIds??masters.staff.filter(s=>s.active).slice(0,1).map(s=>s.id),scope:'one',repeat:false,kind:series?.rule.kind??'weekly',interval:series?.rule.interval??1,weekdays:series?.rule.weekdays??[new Date(date+'T00:00:00Z').getUTCDay()],ordinals:series?.rule.ordinals??[1,3],endDate:series?.endDate??addDays(date,180)});
 const [busy,B]=useState(false),[error,E]=useState('');const change=(key:string,value:unknown)=>set(x=>({...x,[key]:value}));
 // 患者を選ばずに予定名へ患者名を入れると、患者につながらない予定になる。氏名が1人と一致したら知らせ、押せば患者の予定にする。
 const titleMatch=v.patientId?null:patientForTitle(v.title,masters.patients),[keepGeneral,KG]=useState(false);
 useEffect(()=>{KG(false);},[v.title,v.patientId]);
 const matchBox=useRef<HTMLDivElement>(null);useEffect(()=>{if(keepGeneral)matchBox.current?.scrollIntoView({block:'center',behavior:'smooth'});},[keepGeneral]);
 const linkTitle=()=>{if(titleMatch)set(x=>({...x,patientId:titleMatch.id,title:''}));};
 function changeStart(startTime:string){
  const [hours,minutes]=startTime.split(':').map(Number),endMinutes=hours*60+minutes+30;
  set(x=>({...x,startTime,...(!appointment?.id&&endMinutes<1440?{endTime:`${String(Math.floor(endMinutes/60)).padStart(2,'0')}:${String(endMinutes%60).padStart(2,'0')}`}:{})}));
 }
 const recurring=v.repeat||!!appointment?.seriesId&&v.scope==='future';
 async function submit(e:FormEvent){e.preventDefault();if(titleMatch&&!keepGeneral){KG(true);return;}B(true);E('');try{await api(appointment?.id?`appointments/${appointment.id}`:'appointments',appointment?.id?'PATCH':'POST',{...v,patientId:v.patientId||null,marks:v.patientId?v.marks:v.marks.filter(m=>m!=='採'),version:appointment?.version,revision,recurrence:recurring?{kind:v.kind,interval:Number(v.interval),weekdays:v.weekdays,ordinals:v.ordinals}:null});await onSaved();onClose();}catch(e){E((e as Error).message);}finally{B(false);}}
 return <form onSubmit={submit}>{error&&<p className="error" role="alert">{error}</p>}<div className="form-grid"><Field label="患者"><PatientPicker value={v.patientId} masters={masters} onChange={id=>change('patientId',id)}/></Field><Field label="予定名"><input value={v.title} maxLength={200} required={!v.patientId} placeholder="訪問診療 / ミーティングなど" onChange={e=>change('title',e.target.value)}/></Field>{titleMatch&&<div ref={matchBox} className={'title-match'+(keepGeneral?' confirm':'')} role="status"><p>予定名が患者「{titleMatch.name}」（No. {titleMatch.number}・{titleMatch.facilityId?(masters.facilities.find(f=>f.id===titleMatch.facilityId)?.name??'施設'):'居宅'}）と同じです。患者の予定にしないと、ルートや前回・次回の予定、AI の予定組みで、この患者の訪問として扱われません。</p>{keepGeneral&&<p><strong>一般予定のまま保存するには、もう一度「保存する」を押してください。</strong></p>}<button type="button" className="primary" onClick={linkTitle}>{titleMatch.name}さんの予定にする</button></div>}<Field label="日付"><input type="date" required value={v.date} onChange={e=>change('date',e.target.value)}/></Field><div className="form-grid"><Field label="開始"><ScheduleTimeSelect value={v.startTime} latest={appointment?.id?'23:45':'23:15'} onChange={changeStart}/></Field><Field label="終了"><ScheduleTimeSelect value={v.endTime} onChange={time=>change('endTime',time)}/></Field></div></div>
 {(()=>{const p=masters.patients.find(x=>x.id===v.patientId);if(!p)return null;const f=masters.facilities.find(x=>x.id===p.facilityId),prefs=effectivePrefs(p,f),slot=slotOfForm(v.date,v.startTime),ng=prefs.ng.some(x=>x.weekday===slot.weekday&&x.part===slot.part),ph=effectivePharmacy(p,f,masters),closed=ph&&ph.pharmacy.openDays.length>0&&v.date&&!isOpenOn(ph.pharmacy,v.date);if(!hasPrefs(prefs)&&!closed)return null;return <div className="prefs-notice">{(prefs.preferred.length>0||prefs.ng.length>0)&&<p className="hint">診察希望日・NG: {prefsSummary(prefs)}{prefs.note&&`（${prefs.note}）`}</p>}{!prefs.preferred.length&&!prefs.ng.length&&prefs.note&&<p className="hint">希望・NGの備考: {prefs.note}</p>}{ng&&<p className="hint error-text" role="status">この{p.facilityId&&f?.visitPrefs?.ng.some(x=>x.weekday===slot.weekday&&x.part===slot.part)?'施設':'患者'}は{slotLabel(slot)}がNGです。</p>}{closed&&<p className="hint error-text" role="status">処方箋薬局（{ph!.pharmacy.name}）はこの曜日は休みです。</p>}</div>;})()}
 <fieldset className="mark-field">
  <legend>マーク（複数選択可）</legend>
  <div className="mark-choices">
   {visitMarks.filter(m=>m!=='採'||(v.patientId&&v.date>=dateKey(new Date()))).map(m=><label key={m} className="mark-choice">
    <input type="checkbox" checked={v.marks.includes(m)} onChange={e=>change('marks',e.target.checked?[...v.marks,m]:v.marks.filter(mark=>mark!==m))}/>
    <span className={'visit-mark mark-'+markClass[m]} aria-hidden="true">{m}</span>{markLabel[m]}
   </label>)}
   {v.marks.length>0&&<button type="button" className="link" onClick={()=>change('marks',[])}>すべて外す</button>}
  </div>
  <p className="hint">マークはこの回の予定に付きます。採血予定は訪問日の翌日に表示が消えます。</p>
 </fieldset><Field label="担当スタッフ"><select required value={v.staffIds[0]??''} onChange={e=>change('staffIds',[e.target.value,...v.staffIds.slice(1).filter(id=>id!==e.target.value)])}><option value="">選択してください</option>{masters.staff.filter(s=>s.active||s.id===v.staffIds[0]).map(s=><option key={s.id} value={s.id}>{s.name}{s.deleted?'（削除済み）':!s.active?'（無効）':''}</option>)}</select></Field>
 <fieldset><legend>同行スタッフ（任意・複数可）</legend><div className="checks">{masters.staff.filter(s=>s.id!==v.staffIds[0]&&(s.active||v.staffIds.includes(s.id))).map(s=><label key={s.id}><input type="checkbox" checked={v.staffIds.slice(1).includes(s.id)} onChange={e=>change('staffIds',[v.staffIds[0]??'',...(e.target.checked?[...v.staffIds.slice(1),s.id]:v.staffIds.slice(1).filter(id=>id!==s.id))])}/><i style={{background:s.color}}/>{s.name}{s.deleted?'（削除済み）':!s.active?'（無効）':''}</label>)}</div></fieldset>
 {appointment?.seriesId&&<Field label="変更する範囲"><select value={v.scope} onChange={e=>change('scope',e.target.value)}><option value="one">この回のみ</option><option value="future">この回以降</option></select></Field>}
 {!appointment?.id&&<label className="check"><input type="checkbox" checked={v.repeat} onChange={e=>change('repeat',e.target.checked)}/>定期訪問として繰り返す</label>}
 {recurring&&<fieldset><legend>繰り返し</legend><div className="form-grid"><Field label="パターン"><select value={v.kind==='monthly'?'monthly':String(v.interval)} onChange={e=>{change('kind',e.target.value==='monthly'?'monthly':'weekly');change('interval',e.target.value==='monthly'?1:Number(e.target.value));}}><option value="1">毎週</option><option value="2">隔週</option><option value="monthly">毎月 第N曜日</option></select></Field><Field label="終了日（最大3年）"><input type="date" required value={v.endDate} min={v.date} max={addDays(v.date,1096)} onChange={e=>change('endDate',e.target.value)}/></Field></div><div className="checks">{'日月火水木金土'.split('').map((day,i)=><label key={day}><input type="checkbox" checked={v.weekdays.includes(i)} onChange={e=>change('weekdays',e.target.checked?[...v.weekdays,i]:v.weekdays.filter(d=>d!==i))}/>{day}</label>)}</div>{v.kind==='monthly'&&<div className="checks">{[1,2,3,4,5].map(i=><label key={i}><input type="checkbox" checked={v.ordinals.includes(i)} onChange={e=>change('ordinals',e.target.checked?[...v.ordinals,i]:v.ordinals.filter(n=>n!==i))}/>第{i}</label>)}</div>}<p className="hint">メモは各回で独立します。単回変更済みの予定は一括変更から除外します。</p></fieldset>}
 <Field label="予定メモ"><textarea rows={6} maxLength={30000} value={v.memo} onChange={e=>change('memo',e.target.value)}/></Field><Footer busy={busy} onClose={onClose}/></form>;
}
export function MemoForm({title,value,onSubmit,onClose}:{title:string;value:string;onSubmit:(value:string)=>Promise<void>;onClose:()=>void}){const [v,V]=useState(value),[busy,B]=useState(false),[error,E]=useState('');return <form onSubmit={async e=>{e.preventDefault();B(true);E('');try{await onSubmit(v);onClose();}catch(e){E((e as Error).message);}finally{B(false);}}}>{error&&<p className="error" role="alert">{error}</p>}<Field label={title}><textarea autoFocus rows={12} maxLength={30000} value={v} onChange={e=>V(e.target.value)}/></Field><p className="hint">空欄で保存するとメモを削除します。</p><Footer busy={busy} onClose={onClose}/></form>;}
interface DeviceCertificate {id:string;name:string;fingerprint:string;expires:string;issued_at:string;revoked_at:string|null;}
// 管理者がスタッフの端末証明書を発行・失効する。秘密鍵と.p12のパスワードはブラウザの中で作り、パスワードは画面に1回だけ表示する。
export function CertificateSection({staffId,active,api}:{staffId:string;active:boolean;api:Api}){
 const [list,L]=useState<DeviceCertificate[]|null>(null),[name,N]=useState(''),[busy,B]=useState(false),[error,E]=useState(''),[issued,I]=useState<{name:string;password:string}|null>(null),[confirming,C]=useState('');
 const load=async()=>{try{L((await api(`staff/${staffId}/certificates`)).certificates);}catch(e){E((e as Error).message);}};
 useEffect(()=>{load();},[staffId]);
 async function issue(){if(!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)){E('端末名は英小文字・数字・ハイフンで入力してください（例: tanaka-iphone）。');return;}B(true);E('');I(null);try{
  const {createDeviceKey,createP12,createPassword}=await import('../lib/device-cert');const key=await createDeviceKey(name);
  const r=await api(`staff/${staffId}/certificates`,'POST',{name,csr:key.csr});const password=createPassword();
  const url=URL.createObjectURL(createP12(key,r.pem,password,name));const link=document.createElement('a');link.href=url;link.download=`open-caravan-${name}.p12`;link.click();setTimeout(()=>URL.revokeObjectURL(url),60000);
  I({name,password});N('');await load();
 }catch(e){E((e as Error).message);}finally{B(false);}}
 async function revoke(id:string){if(confirming!==id){C(id);return;}B(true);E('');C('');try{const r=await api(`staff/${staffId}/certificates/${id}`,'DELETE');if(!r.cloudflareRevoked)E('アクセスは止めましたが、Cloudflare側の失効に失敗しました。ダッシュボードで失効してください。');await load();}catch(e){E((e as Error).message);}finally{B(false);}}
 return <fieldset className="certificates"><legend>端末証明書</legend>{error&&<p className="error" role="alert">{error}</p>}
  {issued&&<div className="issued" role="status"><strong>open-caravan-{issued.name}.p12 をダウンロードしました。</strong><p>読み込み用パスワード（この画面を閉じると二度と表示しません）</p><div className="password-row"><code>{issued.password}</code><button type="button" onClick={()=>navigator.clipboard?.writeText(issued.password)}>コピー</button></div><p className="hint">.p12 とパスワードは別の経路で渡してください。端末に入れたら、どちらも端末から削除します。</p></div>}
  {list===null?<p className="hint">読み込み中…</p>:list.length===0?<p className="hint">発行した証明書はありません。</p>:<ul className="certificate-list">{list.map(c=><li key={c.id} className={c.revoked_at?'revoked':''}><span><strong>{c.name}</strong><small>{c.revoked_at?'失効済み':`期限 ${c.expires.slice(0,10)}`}</small></span>{!c.revoked_at&&<button type="button" className="danger" disabled={busy} onClick={()=>revoke(c.id)}>{confirming===c.id?'本当に失効する':'失効'}</button>}</li>)}</ul>}
  {active?<div className="issue-row"><input value={name} placeholder="端末名（例: tanaka-iphone）" maxLength={63} aria-label="端末名" onChange={e=>N(e.target.value.trim().toLowerCase())}/><button type="button" className="primary" disabled={busy||!name} onClick={issue}>{busy?'処理中…':'証明書を発行'}</button></div>:<p className="hint">無効なアカウントには発行できません。無効にすると、そのスタッフの証明書はすべて失効します。</p>}
 </fieldset>;
}
interface ApiToken {id:string;name:string;created_at:string;expires_at:string;last_used_at:string|null;revoked_at:string|null;canWriteShifts:boolean;}
// Claude Code / Codex のローカル MCP サーバー用のトークン。/api/agent/* だけに使え、平文は発行時に1回だけ表示する。
export function ApiTokenSection({staffId,active,api}:{staffId:string;active:boolean;api:Api}){
 const [list,L]=useState<ApiToken[]|null>(null),[name,N]=useState(''),[busy,B]=useState(false),[error,E]=useState(''),[issued,I]=useState<{name:string;secret:string}|null>(null),[confirming,C]=useState('');
 const [canWriteShifts,setCanWriteShifts]=useState(false);
 const load=async()=>{try{L((await api(`staff/${staffId}/api-tokens`)).tokens);}catch(e){E((e as Error).message);}};
 useEffect(()=>{setCanWriteShifts(false);load();},[staffId]);
 const day=(iso:string)=>new Date(iso).toLocaleDateString('ja-JP',{timeZone:'Asia/Tokyo'});
 async function issue(){if(!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)){E('トークン名は英小文字・数字・ハイフンで入力してください（例: mac-mcp）。');return;}B(true);E('');I(null);try{const r=await api(`staff/${staffId}/api-tokens`,'POST',{name,canWriteShifts});I({name,secret:r.secret});N('');setCanWriteShifts(false);await load();}catch(e){E((e as Error).message);}finally{B(false);}}
 async function revoke(id:string){if(confirming!==id){C(id);return;}B(true);E('');C('');try{await api(`staff/${staffId}/api-tokens/${id}`,'DELETE');await load();}catch(e){E((e as Error).message);}finally{B(false);}}
 const expired=(t:ApiToken)=>Date.parse(t.expires_at)<=Date.now();
 return <fieldset className="certificates"><legend>APIトークン（Claude Code / Codex）</legend>{error&&<p className="error" role="alert">{error}</p>}
  {issued&&<div className="issued" role="status"><strong>{issued.name} を発行しました。</strong><p>.env.mcp の CARAVAN_TOKEN に設定してください（この画面を閉じると二度と表示しません）</p><div className="password-row"><code>{issued.secret}</code><button type="button" onClick={()=>navigator.clipboard?.writeText(issued.secret)}>コピー</button></div><p className="hint">MCPで使うには端末証明書も必要です。変更はこのスタッフの名前で記録されます。</p></div>}
  {list===null?<p className="hint">読み込み中…</p>:list.length===0?<p className="hint">発行したトークンはありません。</p>:<ul className="certificate-list">{list.map(t=><li key={t.id} className={t.revoked_at||expired(t)?'revoked':''}><span><strong>{t.name}</strong><small>{t.revoked_at?'失効済み':expired(t)?'期限切れ':`期限 ${day(t.expires_at)}${t.last_used_at?`・最終利用 ${day(t.last_used_at)}`:''}`}</small><small>{t.canWriteShifts?'勤務予定の修正可':'勤務予定の閲覧のみ'}</small></span>{!t.revoked_at&&!expired(t)&&<button type="button" className="danger" disabled={busy} onClick={()=>revoke(t.id)}>{confirming===t.id?'本当に失効する':'失効'}</button>}</li>)}</ul>}
  {active?<><label><input type="checkbox" checked={canWriteShifts} disabled={busy} onChange={e=>setCanWriteShifts(e.target.checked)}/>勤務予定の修正を許可</label><div className="issue-row"><input value={name} placeholder="トークン名（例: mac-mcp）" maxLength={63} aria-label="トークン名" onChange={e=>N(e.target.value.trim().toLowerCase())}/><button type="button" className="primary" disabled={busy||!name} onClick={issue}>{busy?'処理中…':'トークンを発行（90日）'}</button></div></>:<p className="hint">無効なアカウントには発行できません。無効にすると、そのスタッフのトークンはすべて失効します。</p>}
 </fieldset>;
}
// 仮パスワードを1回だけ表示する。閉じると二度と表示しない。
function TemporaryPassword({password,expires}:{password:string;expires:string}){
 return <div className="certificates"><div className="issued" role="status"><strong>仮パスワード</strong><p>本人に伝えてください。この画面を閉じると二度と表示しません。</p><div className="password-row"><code>{password}</code><button type="button" onClick={()=>navigator.clipboard?.writeText(password)}>コピー</button></div><p className="hint">期限 {new Date(expires).toLocaleString('ja-JP',{timeZone:'Asia/Tokyo',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})}。本人は初回ログインで自分のパスワードを設定します。期限が切れたら、スタッフ情報の「仮パスワードを再発行」から発行し直してください。</p></div></div>;
}
// 自分のパスワードを変える。仮パスワードでログインした直後は、これを終えるまで他の画面に進めない。
export function PasswordForm({api,forced=false,onDone,onClose}:{api:Api;forced?:boolean;onDone:()=>Promise<void>|void;onClose?:()=>void}){
 const [v,V]=useState({current:'',next:'',confirm:''}),[busy,B]=useState(false),[error,E]=useState('');const change=(key:string,value:string)=>V(x=>({...x,[key]:value}));
 return <form onSubmit={async e=>{e.preventDefault();if(v.next!==v.confirm){E('新しいパスワードが確認用と一致しません。');return;}B(true);E('');try{await api('auth/password','POST',{current:v.current,next:v.next});await onDone();}catch(e){E((e as Error).message);}finally{B(false);}}}>{error&&<p className="error" role="alert">{error}</p>}
  <Field label={forced?'仮パスワード':'現在のパスワード'}><input type="password" required autoComplete="current-password" value={v.current} maxLength={128} onChange={e=>change('current',e.target.value)}/></Field>
  <Field label="新しいパスワード（12文字以上）"><input type="password" required minLength={12} maxLength={128} autoComplete="new-password" value={v.next} onChange={e=>change('next',e.target.value)}/></Field>
  <Field label="新しいパスワード（確認）"><input type="password" required minLength={12} maxLength={128} autoComplete="new-password" value={v.confirm} onChange={e=>change('confirm',e.target.value)}/></Field>
  {forced?<button className="primary wide" disabled={busy}>{busy?'設定中…':'パスワードを設定して始める'}</button>:<Footer busy={busy} onClose={onClose??(()=>{})}/>}</form>;
}
function PatientPhoneEditor({contacts,onChange}:{contacts:PatientPhoneContact[];onChange:(contacts:PatientPhoneContact[])=>void}){
 const update=(index:number,field:keyof PatientPhoneContact,value:string)=>{
  onChange(contacts.map((contact,i)=>i===index?{...contact,[field]:value}:contact));
 };
 return <fieldset>
  <legend>電話連絡先</legend>
  {contacts.map((contact,index)=><div key={index} className="patient-phone-row">
   <Field label="ラベル"><input required value={contact.label} maxLength={60} placeholder="例：本人・携帯、家族" onChange={e=>update(index,'label',e.target.value)}/></Field>
   <Field label="電話番号"><input type="tel" required value={contact.phone} maxLength={40} onChange={e=>update(index,'phone',e.target.value)}/></Field>
   <button type="button" aria-label={`電話連絡先${index+1}を削除`} onClick={()=>onChange(contacts.filter((_,i)=>i!==index))}>削除</button>
  </div>)}
  <button type="button" onClick={()=>onChange([...contacts,{label:'',phone:''}])}>電話連絡先を追加</button>
 </fieldset>;
}

export function MasterForm({kind,initial,masters,revision,api,admin=false,selfId,onSaved,onClose}:{kind:MasterResource;initial?:MasterRecord;masters:Masters;revision:number;api:Api;admin?:boolean;selfId?:string;onSaved:()=>Promise<void>;onClose:()=>void}){
 const [v,set]=useState<any>(initial?{...initial}:kind==='patients'?{number:'',name:'',kana:'',address:'',movacalUrl:'',handover:'',visitFrequency:'',bankTransfer:'NOT_SUBMITTED',limit30:false,limit30Drugs:'',facilityId:'',location:'',active:true}:kind==='facilities'?{name:'',address:'',location:'',color:nextFacilityColor(masters.facilities)}:kind==='pharmacies'?{...emptyPharmacy}:kind!=='staff'?{name:'',kana:'',address:'',phone:'',fax:''}:{login:'',name:'',kana:'',profession:'医師',color:'#15877f',role:'STAFF',active:true,workSystem:'standard'});
 const [error,E]=useState(''),[busy,B]=useState(false),[created,CR]=useState(''),[temp,TP]=useState<{password:string;expires:string}|null>(null),[reissuing,RI]=useState(false);const change=(key:string,value:unknown)=>set((x:any)=>({...x,[key]:value}));const input=(key:string,label:string,type='text',required=true)=><Field label={label}><input type={type} required={required} value={v[key]??''} onChange={e=>change(key,e.target.value)} maxLength={key==='address'?500:key==='movacalUrl'?1000:key==='phone'||key==='fax'?20:key==='name'||key==='kana'?(kind==='patients'||kind==='staff'?100:200):128}/></Field>;
 const ownFacility=kind==='patients'?masters.facilities.find(f=>f.id===v.facilityId):undefined,facilityPharmacy=ownFacility&&effectivePharmacy(null,ownFacility,masters);
 async function reissue(){if(!reissuing){RI(true);return;}B(true);E('');try{const r=await api(`staff/${initial!.id}/temporary-password`,'POST',{version:initial!.version,revision});TP({password:r.temporaryPassword,expires:r.temporaryExpires});await onSaved();}catch(e){E((e as Error).message);RI(false);}finally{B(false);}}
 // 仮パスワードの再発行後はスタッフの版が変わるので、フォームは閉じて結果だけ表示する。
 if(temp&&!created)return <><p className="hint" role="status">{v.name} さんの仮パスワードを再発行しました。ログイン中の画面は切れています。</p><TemporaryPassword {...temp}/><div className="form-footer"><button type="button" className="primary" onClick={onClose}>閉じる</button></div></>;
 if(created)return <><p className="hint" role="status">{v.name} さんを登録しました。{admin&&v.active&&'続けて端末証明書を発行できます。'}</p>{temp&&<TemporaryPassword {...temp}/>}{admin&&v.active&&<CertificateSection staffId={created} active api={api}/>}<div className="form-footer"><button type="button" className="primary" onClick={onClose}>閉じる</button></div></>;
 return <><form onSubmit={async e=>{e.preventDefault();B(true);E('');try{const r=await api(kind+(initial?'/'+initial.id:''),initial?'PATCH':'POST',{...v,...(kind==='patients'||kind==='facilities'?{pharmacyId:v.pharmacyId||null}:{}),...(kind==='patients'?{facilityId:v.facilityId||null,...Object.fromEntries(patientOrganizationLinks.map(({field})=>[field,v[field]||null]))}:{}),revision});await onSaved();if(kind==='staff'&&!initial){CR(r.id);TP({password:r.temporaryPassword,expires:r.temporaryExpires});}else onClose();}catch(e){E((e as Error).message);}finally{B(false);}}}>{error&&<p className="error" role="alert">{error}</p>}<div className="form-grid">{kind==='patients'&&input('number','患者番号')}{kind==='staff'?<>{initial?input('name','スタッフ名'):<Field label="スタッフ名"><div className="with-action"><input required value={v.name} maxLength={100} onChange={e=>change('name',e.target.value)}/><button type="button" onClick={()=>{const id=uniqueLogin(v.kana??'',masters.staff.filter(s=>!s.deleted).map(s=>s.login));if(id){change('login',id);E('');}else E('ログインIDを作るには、ふりがなを「こいずみ しんじろう」のように姓と名の間を空けて入力してください。');}}>IDを自動作成</button></div></Field>}{input('kana','ふりがな（姓と名の間を空ける）','text',false)}{input('login','ログインID')}</>:<>{input('name',kind==='patients'?'氏名':organizationLabels[kind]+'名')}{input('kana',kind==='patients'?'ふりがな':'カナ','text',false)}{kind==='facilities'&&<Field label="表示色"><input type="color" value={v.color??facilityColor(v)} onChange={e=>change('color',e.target.value)}/></Field>}</>}</div>{kind==='staff'&&!initial&&<p className="hint">「IDを自動作成」は、ふりがなから重複しないID（例: こいずみ しんじろう → koizumi-shinjirou1）を作ります。</p>}
 {kind!=='patients'&&kind!=='staff'&&<>{kind!=='facilities'&&input('address','住所','text',false)}<div className="form-grid">{input('phone','電話','tel',false)}{input('fax','FAX','tel',false)}</div></>}
 {kind==='pharmacies'&&<><fieldset><legend>営業日</legend><div className="checks weekday-checks">{[1,2,3,4,5,6,0].map(d=><label key={d}><input type="checkbox" checked={v.openDays.includes(d)} onChange={e=>change('openDays',e.target.checked?[...v.openDays,d]:v.openDays.filter((x:number)=>x!==d))}/>{'日月火水木金土'[d]}</label>)}<label><input type="checkbox" checked={v.holidayClosed} onChange={e=>change('holidayClosed',e.target.checked)}/>祝日は休み</label></div></fieldset><Field label="営業時間"><input value={v.hours} maxLength={200} placeholder="例: 平日 9:00〜18:00／土 9:00〜13:00" onChange={e=>change('hours',e.target.value)}/></Field><Field label="備考"><textarea rows={3} maxLength={500} value={v.note} onChange={e=>change('note',e.target.value)}/></Field></>}{(kind==='patients'||kind==='facilities')&&<>{input('address','住所','text',false)}<Field label="地図の位置（任意）"><input value={v.location??''} maxLength={60} placeholder="43.0597, 141.7790" onChange={e=>change('location',e.target.value)}/></Field><p className="hint">訪問ルートの見積もりで位置がずれるときだけ入力します。Google マップでその場所を右クリックし、表示された「緯度, 経度」をクリックしてコピーし、ここに貼り付けてください。</p></>}{kind==='patients'&&<><PatientPhoneEditor contacts={v.phoneContacts??[]} onChange={contacts=>change('phoneContacts',contacts)}/><Field label="訪問先施設"><select value={v.facilityId??''} onChange={e=>change('facilityId',e.target.value)}><option value="">居宅</option>{masters.facilities.map(f=><option key={f.id} value={f.id}>{f.name}</option>)}</select></Field><Field label="訪問回数"><input value={v.visitFrequency??''} maxLength={40} placeholder="月1回 / 月2回 / 毎週 など" onChange={e=>change('visitFrequency',e.target.value)}/></Field><fieldset className="limit30-field"><legend>処方日数</legend><label className="check"><input type="checkbox" checked={!!v.limit30} onChange={e=>change('limit30',e.target.checked)}/>30日処方制限のある薬を内服している（麻薬・向精神薬など）</label>{v.limit30&&<Field label="該当する薬（任意）"><input value={v.limit30Drugs??''} maxLength={200} placeholder="例: オキシコドン、ゾルピデム" onChange={e=>change('limit30Drugs',e.target.value)}/></Field>}{v.limit30&&<p className="hint">前回の訪問から30日以内に次の訪問を入れてください。AI の予定組みでは30日を超える間隔に警告を出します。</p>}</fieldset><Field label="口座振替"><select value={v.bankTransfer??'NOT_SUBMITTED'} onChange={e=>change('bankTransfer',e.target.value)}>{bankTransferStatuses.map(s=><option key={s} value={s}>{bankTransferLabels[s]}</option>)}</select></Field><p className="hint">住居区分は訪問先施設の選択に応じて「居宅」または「施設」と表示します。</p>{input('movacalUrl','モバカルの患者URL（HTTPS）','url',false)}<Field label="申し送り"><textarea rows={5} maxLength={30000} value={v.handover} onChange={e=>change('handover',e.target.value)}/></Field></>}
 {(kind==='patients'||kind==='facilities')&&<><fieldset id="master-visit-prefs" tabIndex={-1}><legend>診察希望・NG曜日（午前・午後別）</legend><VisitPrefsEditor value={v.visitPrefs} onChange={x=>change('visitPrefs',x)}/>{ownFacility&&hasPrefs(ownFacility.visitPrefs)&&<p className="hint">施設（{ownFacility.name}）の設定: {prefsSummary(ownFacility.visitPrefs)||ownFacility.visitPrefs?.note}。施設のNGはこの患者にも適用されます。</p>}</fieldset><Field label="処方箋薬局"><select value={v.pharmacyId??''} onChange={e=>change('pharmacyId',e.target.value)}><option value="">{kind==='patients'&&facilityPharmacy?`施設の薬局を使う（${facilityPharmacy.pharmacy.name}）`:'未設定'}</option>{masters.pharmacies.map(x=><option key={x.id} value={x.id}>{x.name}{x.address?'（'+x.address+'）':''}</option>)}</select></Field>{!masters.pharmacies.length&&<p className="hint">「連携先」で薬局を登録すると選べるようになります。</p>}</>}
 {kind==='patients'&&patientOrganizationLinks.map(({kind:linkedKind,field})=><Field key={field} label={organizationLabels[linkedKind]}>
  <select value={v[field]??''} onChange={e=>change(field,e.target.value)}>
   <option value="">未設定</option>
   {masters[linkedKind].map(x=><option key={x.id} value={x.id}>{x.name}{x.address?'（'+x.address+'）':''}</option>)}
  </select>
 </Field>)}
 {kind==='staff'&&<><div className="form-grid"><Field label="職種"><select value={v.profession} onChange={e=>change('profession',e.target.value)}>{['医師','看護師','事務','アシスタント','その他'].map(x=><option key={x}>{x}</option>)}</select></Field><Field label="表示色"><input type="color" value={v.color} onChange={e=>change('color',e.target.value)}/></Field><Field label="権限"><select value={v.role} onChange={e=>change('role',e.target.value)}><option value="STAFF">一般スタッフ</option><option value="ADMIN">管理者</option></select></Field><Field label="労働時間制"><select value={v.workSystem??'standard'} onChange={e=>change('workSystem',e.target.value)}><option value="standard">通常（1日8時間・週40時間）</option><option value="monthly_variable">1か月単位の変形労働時間制</option></select></Field></div><Field label="Slack メンバーID（任意）"><input value={v.slackUserId??''} maxLength={120} placeholder="例: U01ABCDEF23（複数はカンマ区切り）" onChange={e=>change('slackUserId',e.target.value.trim())}/></Field><p className="hint">登録すると、Slack の #出勤退勤 への「出勤」「退勤」の投稿がこのスタッフの打刻になります。メンバーIDは、Slack で本人のプロフィールを開き「⋮」→「メンバーIDをコピー」で調べられます。前のアカウントの投稿も取り込むときは、カンマで区切って並べます。</p>{admin&&<><label className="check"><input type="checkbox" checked={!!v.canMonitor} onChange={e=>change('canMonitor',e.target.checked)}/>会話モニタリングを許可する</label><p className="hint">許可すると、この人は AI が受けた電話の音声（患者の個人情報を含みます）を聴き、担当者へ転送できます。</p></>}{initial?admin&&initial.id!==selfId&&<div className="reissue"><button type="button" className={reissuing?'danger':''} disabled={busy} onClick={reissue}>{reissuing?'本当に仮パスワードを再発行する':'仮パスワードを再発行'}</button><span className="hint">パスワードを忘れたときに使います。今のパスワードは使えなくなり、ログイン中の画面も切れます。</span></div>:<p className="hint">パスワードは登録後に仮パスワードを表示します。本人が初回ログインで自分のパスワードを設定します。</p>}</>}
 {(kind==='patients'||kind==='staff')&&<label className="check"><input type="checkbox" checked={v.active} onChange={e=>change('active',e.target.checked)}/>有効な{kind==='patients'?'患者':'アカウント'}</label>}<Footer busy={busy} onClose={onClose}/></form>{kind==='staff'&&initial&&admin&&<CertificateSection staffId={initial.id} active={(initial as Staff).active} api={api}/>}{kind==='staff'&&initial&&admin&&<ApiTokenSection staffId={initial.id} active={(initial as Staff).active} api={api}/>}</>;
}

// 予定1件の削除確認。繰り返し予定は「この回のみ」か「この回以降」を選ぶ（過去の回はこの回のみ）。
export function DeleteAppointment({appointment,label,revision,api,onDone,onClose}:{appointment:Appointment;label:string;revision:number;api:Api;onDone:()=>Promise<void>;onClose:()=>void}){
 const [scope,S]=useState('one'),[busy,B]=useState(false),[error,E]=useState('');const future=!!appointment.seriesId&&String(appointment.occurrenceDate)>=dateKey(new Date());
 return <form onSubmit={async e=>{e.preventDefault();B(true);E('');try{await api('appointments/'+appointment.id,'DELETE',{version:appointment.version,scope,revision});await onDone();onClose();}catch(e){E((e as Error).message);}finally{B(false);}}}>{error&&<p className="error" role="alert">{error}</p>}
  <p className="confirm-text"><strong>{label}</strong> の予定を削除します。</p>
  {appointment.seriesId&&<fieldset><legend>削除する範囲</legend><div className="checks"><label><input type="radio" name="scope" checked={scope==='one'} onChange={()=>S('one')}/>この回のみ</label>{future&&<label><input type="radio" name="scope" checked={scope==='future'} onChange={()=>S('future')}/>この回以降すべて</label>}</div></fieldset>}
  <p className="hint">予定メモも一緒に削除されます。元に戻せません。</p>
  <div className="form-footer"><button type="button" onClick={onClose}>キャンセル</button><button className="primary danger-fill" disabled={busy}>{busy?'削除中…':'削除する'}</button></div></form>;
}
// その日に表示中の予定をまとめて削除する確認。繰り返し予定はその日の回だけ。
export function BulkDeleteAppointments({title,items,describe,filtered,revision,api,onDone,onClose}:{title:string;items:Appointment[];describe:(a:Appointment)=>string;filtered:boolean;revision:number;api:Api;onDone:()=>Promise<void>;onClose:()=>void}){
 const [busy,B]=useState(false),[error,E]=useState('');
 return <form onSubmit={async e=>{e.preventDefault();B(true);E('');try{await api('appointments/bulk-delete','POST',{items:items.map(a=>({id:a.id,version:a.version})),revision});await onDone();onClose();}catch(e){E((e as Error).message);}finally{B(false);}}}>{error&&<p className="error" role="alert">{error}</p>}
  <p className="confirm-text"><strong>{title}</strong> の予定 <strong>{items.length}件</strong> を削除します。</p>
  {filtered&&<p className="notice-inline">スタッフの絞り込みや検索で表示中の予定だけが対象です。</p>}
  <ul className="delete-list">{items.map(a=><li key={a.id}>{describe(a)}{a.seriesId&&<small>（繰り返しのこの回のみ）</small>}</li>)}</ul>
  <p className="hint">予定メモも一緒に削除されます。元に戻せません。</p>
  <div className="form-footer"><button type="button" onClick={onClose}>キャンセル</button><button className="primary danger-fill" disabled={busy}>{busy?'削除中…':`${items.length}件を削除する`}</button></div></form>;
}
