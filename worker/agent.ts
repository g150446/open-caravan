// エージェント（Claude Code / Codex）用の API。来月の予定を組むのに要る情報だけを返し、単発予定の一括登録、登録済みの予定の移動・取り消し、希望/NGの更新を受け付ける。
// 住所（患者の住所、なければ施設の住所）と施設名・施設の住所は返す。電話・申し送り・モバカルURL・地図の位置・予定メモは返さない。
import {z} from 'zod';
import type {Actor,Doc,Env,Row} from './types';
import {assert,ApiError} from '../src/lib/errors';
import {keySchema,monthSchema,timeSchema,visitPrefsSchema,appointmentSchema} from '../src/lib/validation';
import {addDays,dateKey,jstDate,nextMonth,timeKey} from '../src/lib/date';
import {effectivePrefs,prefsSummary,slotLabel,slotOf} from '../src/lib/visitPrefs';
import {townName} from '../src/lib/address';
import {commit,decode,get,list,put,bulkPut,revision,snapshot} from './store';
import {makeAppointment,remove,type Entry} from './domain';
import {changeAgentShifts,listAgentShifts,type ShiftAgentToken} from './attendance';
import type {VisitPrefs,VisitSlot} from '../src/models';

const same=(a:VisitSlot,b:VisitSlot)=>a.weekday===b.weekday&&a.part===b.part;
const staffName=(staff:Doc[],id:string)=>String(staff.find(s=>s.id===id)?.name??id);
// 予定を日本時間の日付・時刻で表す。
function visit(a:Doc,staff:Doc[]){
 const startsAt=String(a.startsAt);
 return {id:a.id,version:a.version,date:dateKey(startsAt),startTime:timeKey(startsAt),endTime:timeKey(String(a.endsAt)),slot:slotLabel(slotOf(startsAt)),staffIds:a.staffIds as string[],staff:(a.staffIds as string[]).map(id=>staffName(staff,id)),mark:a.mark??'',recurring:!!a.seriesId};
}
// 「月2回」「週1回」「隔週」から1か月の訪問回数の目安を出す。読めなければ null。
export function monthlyRange(frequency:string):{min:number;max:number}|null{
 const s=frequency.normalize('NFKC');let m;
 if((m=s.match(/月\s*(\d+)\s*回/)))return {min:+m[1],max:+m[1]};
 if(/隔週/.test(s))return {min:2,max:3};
 if((m=s.match(/週\s*(\d+)\s*回/)))return {min:+m[1]*4,max:+m[1]*5};
 return null;
}
// 患者ごとに、指定時刻より前の最後の予定（DESC）または以後の最初の予定（ASC）を1件ずつ。
async function edgeVisits(env:Env,at:string,direction:'before'|'after'){
 const sql=`SELECT id,version,data,patient_id FROM (SELECT id,version,data,patient_id,ROW_NUMBER() OVER (PARTITION BY patient_id ORDER BY starts_at ${direction==='before'?'DESC':'ASC'}) AS n FROM records WHERE kind='appointments' AND cancelled=0 AND patient_id IS NOT NULL AND starts_at${direction==='before'?'<':'>='}?) WHERE n=1`;
 const rows=(await env.DB.prepare(sql).bind(at).all<Row&{patient_id:string}>()).results;
 return new Map(rows.map(r=>[r.patient_id,decode(r)]));
}
// 患者の住所。なければ施設の住所（アプリの地図・ルートと同じ規則）。
export function addressOf(p:Doc,facility:Doc|null){const own=String(p.address??'').trim(),fac=String(facility?.address??'').trim();return own?{address:own,addressSource:'patient' as const}:fac?{address:fac,addressSource:'facility' as const}:{address:'',addressSource:null};}
const activeStaff=async(env:Env)=>(await list(env.DB,'staff')).filter(s=>s.active&&!s.deleted);

async function patients(env:Env,month:string){
 const from=month+'-01',to=nextMonth(from),now=new Date().toISOString();
 const [all,facilities,staff,inMonth,last,next]=await Promise.all([list(env.DB,'patients'),list(env.DB,'facilities'),list(env.DB,'staff'),list(env.DB,'appointments','AND cancelled=0 AND patient_id IS NOT NULL AND starts_at>=? AND starts_at<? ORDER BY starts_at',[jstDate(from).toISOString(),jstDate(to).toISOString()]),edgeVisits(env,now,'before'),edgeVisits(env,now,'after')]);
 return all.filter(p=>p.active).sort((a,b)=>String(a.kana||a.name).localeCompare(String(b.kana||b.name),'ja')).map(p=>{
  const facility=facilities.find(f=>f.id===p.facilityId)??null,prefs=effectivePrefs(p as {visitPrefs?:VisitPrefs},facility as {visitPrefs?:VisitPrefs}|null);
  const lastVisit=last.get(p.id),nextVisit=next.get(p.id);
  return {id:p.id,version:p.version,number:p.number,name:p.name,kana:p.kana??'',residence:facility?'施設':'居宅',facility:facility?{id:facility.id,name:facility.name,kana:facility.kana??'',address:facility.address??''}:null,...addressOf(p,facility),area:townName(String(p.address||facility?.address||'')),
   visitFrequency:p.visitFrequency??'',visitPrefs:(p.visitPrefs as VisitPrefs|undefined)??{preferred:[],ng:[],note:''},facilityVisitPrefs:(facility?.visitPrefs as VisitPrefs|undefined)??null,effectivePrefs:prefs,prefsSummary:prefsSummary(prefs),
   lastVisit:lastVisit?visit(lastVisit,staff):null,nextAppointment:nextVisit?visit(nextVisit,staff):null,appointmentsInMonth:inMonth.filter(a=>a.patientId===p.id).map(a=>visit(a,staff))};
 });
}

const planItemSchema=z.object({patientId:z.string().min(1).max(100),date:keySchema,startTime:timeSchema,endTime:timeSchema,staffIds:z.array(z.string().max(100)).min(1).max(20),memo:z.string().max(30000).default(''),mark:z.enum(['','初','往','注']).default(''),allowNg:z.boolean().default(false)});
const planSchema=z.object({items:z.array(planItemSchema).min(1,'登録する予定がありません。').max(300,'一度に登録できるのは300件までです。'),dryRun:z.boolean().default(true)});
type PlanItem=z.infer<typeof planItemSchema>;
interface Interval {staffIds:string[];start:string;end:string;label:string}
const overlaps=(a:{start:string;end:string},b:{start:string;end:string})=>a.start<b.end&&b.start<a.end;

// 登録前の確認。error が1件でもあれば登録しない。dryRun でも本登録でも同じ結果になる。
// 予定の移動・取り消しでは、動かす予定（replacing）を既存の予定から外して調べる（今の位置の自分とは重ならず、取り消す分は月の件数から減る）。
// months・patientIds は、元の日付の月と取り消す患者を訪問回数の確認に加えるためのもの。
async function checkPlan(env:Env,actor:Actor,items:PlanItem[],opts:{replacing?:Set<string>;months?:string[];patientIds?:string[]}={}){
 const today=dateKey(new Date());
 const months=[...new Set([...items.map(i=>i.date.slice(0,7)),...(opts.months??[])])].sort(),rangeFrom=months[0]+'-01',rangeTo=nextMonth(months[months.length-1]+'-01');
 const [patientsList,facilities,staff,inRange]=await Promise.all([list(env.DB,'patients'),list(env.DB,'facilities'),activeStaff(env),list(env.DB,'appointments','AND cancelled=0 AND starts_at>=? AND starts_at<?',[jstDate(rangeFrom).toISOString(),jstDate(rangeTo).toISOString()])]);
 const existing=inRange.filter(a=>!opts.replacing?.has(a.id));
 const busy:Interval[]=existing.map(a=>({staffIds:a.staffIds as string[],start:String(a.startsAt),end:String(a.endsAt),label:`既存の予定 ${dateKey(String(a.startsAt))} ${timeKey(String(a.startsAt))}-${timeKey(String(a.endsAt))}`}));
 const booked=new Set(existing.filter(a=>a.patientId).map(a=>a.patientId+'@'+dateKey(String(a.startsAt))));
 const monthly=new Map<string,number>();for(const a of existing)if(a.patientId){const k=a.patientId+'@'+dateKey(String(a.startsAt)).slice(0,7);monthly.set(k,(monthly.get(k)??0)+1);}
 const results=items.map((item,index)=>{
  const errors:string[]=[],warnings:string[]=[],p=patientsList.find(x=>x.id===item.patientId);
  if(!p?.active)errors.push('有効な患者ではありません。');
  if(item.endTime<=item.startTime)errors.push('終了時刻は開始時刻より後にしてください。');
  if(item.date<today)errors.push('過去の日付には登録できません。');
  if(new Set(item.staffIds).size!==item.staffIds.length||!item.staffIds.every(id=>staff.some(s=>s.id===id)))errors.push('有効な担当者を選んでください。');
  if(item.staffIds.includes(actor.id))errors.push('エージェント自身は担当にできません。');
  const start=jstDate(item.date,item.startTime).toISOString(),end=jstDate(item.date,item.endTime).toISOString();
  if(p){
   const facility=facilities.find(f=>f.id===p.facilityId)??null,prefs=effectivePrefs(p as {visitPrefs?:VisitPrefs},facility as {visitPrefs?:VisitPrefs}|null),slot=slotOf(start);
   if(prefs.ng.some(x=>same(x,slot)))(item.allowNg?warnings:errors).push(`${slotLabel(slot)}はNGです${item.allowNg?'（allowNg で許可）':''}。`);
   else if(prefs.preferred.length&&!prefs.preferred.some(x=>same(x,slot)))warnings.push(`${slotLabel(slot)}は希望の曜日・時間帯ではありません。`);
   const key=p.id+'@'+item.date;if(booked.has(key))errors.push('同じ日にこの患者の予定がすでにあります。');booked.add(key);
   const mk=p.id+'@'+item.date.slice(0,7);monthly.set(mk,(monthly.get(mk)??0)+1);
  }
  const mine:Interval={staffIds:item.staffIds,start,end,label:`この計画の${index+1}件目`};
  const clash=busy.find(b=>overlaps(b,mine)&&b.staffIds.some(id=>item.staffIds.includes(id)));
  if(clash)errors.push(`担当者の時間が重なっています（${clash.label}）。`);
  busy.push(mine);
  return {index,patientId:item.patientId,patientName:p?.name??null,date:item.date,startTime:item.startTime,endTime:item.endTime,staff:item.staffIds.map(id=>staffName(staff,id)),errors,warnings};
 });
 // 訪問回数と月内の件数（既存＋今回）の差は警告にとどめる。
 const frequency:{patientId:string;patientName:string;month:string;count:number;visitFrequency:string}[]=[];
 for(const pid of new Set([...items.map(i=>i.patientId),...(opts.patientIds??[])])){const p=patientsList.find(x=>x.id===pid);const range=p?monthlyRange(String(p.visitFrequency??'')):null;if(!p||!range)continue;
  for(const month of months){const count=monthly.get(pid+'@'+month)??0;if(count&&(count<range.min||count>range.max))frequency.push({patientId:pid,patientName:String(p.name),month,count,visitFrequency:String(p.visitFrequency)});}}
 return {results,frequency,ok:results.every(r=>!r.errors.length)};
}

async function plan(env:Env,actor:Actor,body:Record<string,unknown>){
 const {items,dryRun}=planSchema.parse(body);
 for(let attempt=0;;attempt++){
  const expected=(await revision(env.DB)).revision,check=await checkPlan(env,actor,items);
  const summary={dryRun,ok:check.ok,errorCount:check.results.filter(r=>r.errors.length).length,warningCount:check.results.filter(r=>r.warnings.length).length,items:check.results,frequencyWarnings:check.frequency};
  if(dryRun||!check.ok)return {...summary,created:0};
  const docs=items.map(i=>makeAppointment(appointmentSchema.parse({patientId:i.patientId,title:'',date:i.date,startTime:i.startTime,endTime:i.endTime,staffIds:i.staffIds,memo:i.memo,mark:i.mark})));
  const months=[...new Set(items.map(i=>i.date.slice(0,7)))].sort().join(',');
  try{await commit(env.DB,expected,[bulkPut(env.DB,docs.map(doc=>({kind:'appointments',doc})))],actor.id,'POST_agent_plan',months+':'+docs.length);}
  catch(e){if(attempt===0&&e instanceof ApiError&&e.status===409)continue;throw e;}
  return {...summary,created:docs.length,revision:expected+1,ids:docs.map(d=>d.id)};
 }
}

// 登録済みの予定の移動（日付・時刻・担当）と取り消し。患者につながった、今日以降の予定だけ。繰り返し予定はその回だけ変わる。
const changeItemSchema=z.object({id:z.string().min(1).max(100),version:z.number().int().positive(),cancel:z.literal(true).optional(),date:keySchema.optional(),startTime:timeSchema.optional(),endTime:timeSchema.optional(),staffIds:z.array(z.string().max(100)).min(1).max(20).optional(),allowNg:z.boolean().default(false)})
 .refine(x=>!x.cancel||[x.date,x.startTime,x.endTime,x.staffIds].every(v=>v===undefined),'取り消す予定には日付・時刻・担当を指定しないでください。')
 .refine(x=>x.cancel||[x.date,x.startTime,x.endTime,x.staffIds].some(v=>v!==undefined),'変える項目（date, startTime, endTime, staffIds）か cancel を指定してください。');
const changeSchema=z.object({items:z.array(changeItemSchema).min(1,'変更する予定がありません。').max(300,'一度に変更できるのは300件までです。'),dryRun:z.boolean().default(true)});
type ChangeItem=z.infer<typeof changeItemSchema>;
const when=(a:Doc,staff:Doc[])=>({date:dateKey(String(a.startsAt)),startTime:timeKey(String(a.startsAt)),endTime:timeKey(String(a.endsAt)),staff:(a.staffIds as string[]).map(id=>staffName(staff,id))});

async function checkChange(env:Env,actor:Actor,items:ChangeItem[]){
 const today=dateKey(new Date()),seen=new Set<string>();
 const [current,patientsList,staff]=await Promise.all([Promise.all(items.map(i=>get(env.DB,i.id,'appointments'))),list(env.DB,'patients'),list(env.DB,'staff')]);
 const pre=items.map((item,index)=>{
  const errors:string[]=[],found=current[index],a=found&&!found.cancelled?found:null;
  if(seen.has(item.id))errors.push('同じ予定が2回含まれています。');seen.add(item.id);
  if(!a)errors.push('予定が見つかりません（取り消し済みかもしれません）。');
  else{
   if(!a.patientId)errors.push('患者につながっていない予定（一般予定）は変更できません。');
   if(a.version!==item.version)errors.push('予定が変更されています。list_patients か list_appointments で読み直してください。');
   if(dateKey(String(a.startsAt))<today)errors.push('過去の予定は変更できません。');
  }
  return {a,errors};
 });
 const usable=pre.filter(x=>x.a?.patientId).map(x=>x.a!);
 const moves=items.map((item,index)=>({item,index,a:pre[index].a})).filter(x=>!x.item.cancel&&x.a?.patientId);
 const planItems:PlanItem[]=moves.map(({item,a})=>({patientId:String(a!.patientId),date:item.date??dateKey(String(a!.startsAt)),startTime:item.startTime??timeKey(String(a!.startsAt)),endTime:item.endTime??timeKey(String(a!.endsAt)),staffIds:item.staffIds??(a!.staffIds as string[]),memo:'',mark:'',allowNg:item.allowNg}));
 const check=await checkPlan(env,actor,planItems,{replacing:new Set(usable.map(a=>a.id)),months:usable.map(a=>dateKey(String(a.startsAt)).slice(0,7)),patientIds:usable.map(a=>String(a.patientId))});
 const moved=new Map(moves.map((m,i)=>[m.index,{plan:planItems[i],result:check.results[i]}]));
 const results=items.map((item,index)=>{
  const {a,errors}=pre[index],m=moved.get(index),p=a?.patientId?patientsList.find(x=>x.id===a.patientId):null;
  return {index,id:item.id,action:item.cancel?'cancel' as const:'move' as const,patientId:a?.patientId??null,patientName:p?String(p.name??''):null,from:a?when(a,staff):null,
   to:m?{date:m.plan.date,startTime:m.plan.startTime,endTime:m.plan.endTime,staff:m.result.staff}:null,errors:[...errors,...(m?.result.errors??[])],warnings:m?.result.warnings??[]};
 });
 return {results,frequency:check.frequency,ok:results.every(r=>!r.errors.length),current:pre.map(x=>x.a),plans:moved};
}

async function change(env:Env,actor:Actor,body:Record<string,unknown>){
 const {items,dryRun}=changeSchema.parse(body);
 for(let attempt=0;;attempt++){
  const expected=(await revision(env.DB)).revision,check=await checkChange(env,actor,items);
  const summary={dryRun,ok:check.ok,errorCount:check.results.filter(r=>r.errors.length).length,warningCount:check.results.filter(r=>r.warnings.length).length,items:check.results,frequencyWarnings:check.frequency};
  if(dryRun||!check.ok)return {...summary,changed:0};
  const entries:Entry[]=[],months=new Set<string>();
  for(const [index,item] of items.entries()){
   const a=check.current[index]!;months.add(dateKey(String(a.startsAt)).slice(0,7));
   if(item.cancel){entries.push(...await remove(env.DB,a,'one'));continue;}
   const to=check.plans.get(index)!.plan;months.add(to.date.slice(0,7));
   entries.push({kind:'appointments',doc:{...a,startsAt:jstDate(to.date,to.startTime).toISOString(),endsAt:jstDate(to.date,to.endTime).toISOString(),staffIds:to.staffIds,version:a.version+1,exception:!!a.seriesId}});
  }
  try{await commit(env.DB,expected,[bulkPut(env.DB,entries)],actor.id,'POST_agent_change',[...months].sort().join(',')+':'+items.length);}
  catch(e){if(attempt===0&&e instanceof ApiError&&e.status===409)continue;throw e;}
  return {...summary,changed:items.length,revision:expected+1};
 }
}

const prefsUpdateSchema=z.object({visitPrefs:visitPrefsSchema.optional(),visitFrequency:z.string().trim().max(40).optional(),version:z.number().int().positive()}).refine(x=>x.visitPrefs!==undefined||x.visitFrequency!==undefined,'visitPrefs か visitFrequency を指定してください。');
async function updatePrefs(env:Env,actor:Actor,id:string,body:Record<string,unknown>){
 const input=prefsUpdateSchema.parse(body);
 for(let attempt=0;;attempt++){
  const expected=(await revision(env.DB)).revision,current=await get(env.DB,id,'patients');
  assert(current,404,'患者が見つかりません。');assert(current.version===input.version,409,'別のスタッフが更新しました。患者情報を読み直してください。');
  const doc:Doc={...current,...(input.visitPrefs?{visitPrefs:input.visitPrefs}:{}),...(input.visitFrequency!==undefined?{visitFrequency:input.visitFrequency}:{}),version:current.version+1};
  try{await commit(env.DB,expected,[put(env.DB,'patients',doc)],actor.id,'PATCH_patients_visit-prefs',id);}
  catch(e){if(attempt===0&&e instanceof ApiError&&e.status===409&&!String(e.message).includes('同じ'))continue;throw e;}
  return {ok:true,id,version:doc.version,visitPrefs:doc.visitPrefs??null,visitFrequency:doc.visitFrequency??''};
 }
}

export async function agent(env:Env,actor:Actor,token:ShiftAgentToken,method:string,parts:string[],params:URLSearchParams,body:Record<string,unknown>|null){
 const [resource,id,operation,...rest]=parts;assert(!rest.length,404,'APIがありません。');
 if(resource==='patients'&&!id&&method==='GET'){const month=monthSchema.parse(params.get('month')??nextMonth(dateKey(new Date())).slice(0,7));return snapshot(env.DB,async()=>({month,patients:await patients(env,month)}));}
 if(resource==='patients'&&id&&operation==='visit-prefs'&&method==='PATCH')return updatePrefs(env,actor,id,body??{});
 if(resource==='staff'&&!id&&method==='GET')return {staff:(await activeStaff(env)).filter(s=>s.id!==actor.id).map(s=>({id:s.id,name:s.name,kana:s.kana??'',profession:s.profession,role:s.role}))};
 if(resource==='shifts'&&!id&&method==='GET')return listAgentShifts(env,params);
 if(resource==='shifts'&&id==='change'&&!operation&&method==='POST')return changeAgentShifts(env,actor,token,body??{});
 if(resource==='appointments'&&!id&&method==='GET'){
  const from=keySchema.parse(params.get('from')),to=keySchema.parse(params.get('to'));assert(to>from&&to<=addDays(from,62),400,'取得期間は1〜62日で指定してください。');
  return snapshot(env.DB,async()=>{const [items,patientsList,staff,facilities]=await Promise.all([list(env.DB,'appointments','AND cancelled=0 AND starts_at>=? AND starts_at<? ORDER BY starts_at',[jstDate(from).toISOString(),jstDate(to).toISOString()]),list(env.DB,'patients'),list(env.DB,'staff'),list(env.DB,'facilities')]);
   return {from,to,appointments:items.map(a=>{const p=a.patientId?patientsList.find(x=>x.id===a.patientId)??null:null,f=p?facilities.find(x=>x.id===p.facilityId)??null:null;return {...visit(a,staff),patientId:a.patientId??null,patientName:p?String(p.name??''):null,facilityName:f?String(f.name??''):null,address:p?addressOf(p,f).address:'',title:a.title??''};})};});
 }
 if(resource==='appointments'&&id==='plan'&&!operation&&method==='POST')return plan(env,actor,body??{});
 if(resource==='appointments'&&id==='change'&&!operation&&method==='POST')return change(env,actor,body??{});
 throw new ApiError(404,'APIがありません。');
}
