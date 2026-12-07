// 勤怠（打刻・修正の申請・管理者の修正）と勤務予定表。予定のカレンダーとは別の表で持ち、共有リビジョンは進めない（打刻のたびに全員の画面を再読込させないため）。
// 打刻は消さない。修正は元の打刻を取り消し済みにして新しい行を足し、理由と操作したスタッフを残す。
import {z} from 'zod';
import type {Actor,Doc,Env,Statement} from './types';
import type {CertificateRequest} from './client-cert';
import {assert,ApiError} from '../src/lib/errors';
import {keySchema,monthSchema,punchKindSchema,reasonSchema,shiftSchema,timeSchema} from '../src/lib/validation';
import {addDays,dateKey,jstDate} from '../src/lib/date';
import {allowedNext,monthEnd,selfDeadline,weekStartOf,type Punch,type PunchKind,type PunchRequest,type Shift,type OncallEntry,type OncallKind} from '../src/lib/attendance';
import {audit,equal} from './auth';
import {get,list} from './store';
import {getSettings} from './routes';

type PunchRow={id:string;staff_id:string;work_date:string;kind:Punch['kind'];at:string;source:Punch['source'];device:string|null;reason:string|null;created_by:string;created_at:string;voided_at:string|null;voided_by:string|null;void_reason:string|null};
type RequestRow={remove?:number;replaces_id?:string|null;replaces_kind?:PunchKind|null;replaces_at?:string|null;id:string;staff_id:string;work_date:string;kind:Punch['kind'];at:string;reason:string;status:PunchRequest['status'];created_at:string;decided_by:string|null;decided_at:string|null;decision_note:string|null};
type OncallRow={id:string;staff_id:string;work_date:string;kind:OncallKind;start_at:string;end_at:string;note:string;source:OncallEntry['source'];created_by:string;created_at:string;voided_at:string|null;voided_by:string|null;void_reason:string|null};
type ShiftRow={staff_id:string;day:string;kind:Shift['kind'];pattern:string|null;start:string|null;end:string|null;break_minutes:number;note:string;version:number;updated_at:string};
type DutyRow={staff_id:string;day:string;created_at:string};
const punchOf=(r:PunchRow):Punch=>({id:r.id,staffId:r.staff_id,workDate:r.work_date,kind:r.kind,at:r.at,source:r.source,device:r.device,reason:r.reason,createdBy:r.created_by,createdAt:r.created_at,voidedAt:r.voided_at,voidedBy:r.voided_by,voidReason:r.void_reason});
const requestOf=(r:RequestRow):PunchRequest=>({id:r.id,staffId:r.staff_id,workDate:r.work_date,kind:r.kind,at:r.at,reason:r.reason,status:r.status,createdAt:r.created_at,decidedBy:r.decided_by,decidedAt:r.decided_at,decisionNote:r.decision_note,replaces:r.replaces_id?{id:r.replaces_id,kind:r.replaces_kind!,at:r.replaces_at!}:null,remove:!!r.remove});
const oncallOf=(r:OncallRow):OncallEntry=>({id:r.id,staffId:r.staff_id,workDate:r.work_date,kind:r.kind,start:r.start_at,end:r.end_at,note:r.note,source:r.source,createdBy:r.created_by,createdAt:r.created_at,voidedAt:r.voided_at,voidedBy:r.voided_by,voidReason:r.void_reason});
const shiftOf=(r:ShiftRow):Shift=>({staffId:r.staff_id,day:r.day,kind:r.kind,pattern:r.pattern,start:r.start,end:r.end,breakMinutes:r.break_minutes,note:r.note,version:r.version});
// 申請に、直す打刻（あれば）を付けて読む。
const requestSelect='SELECT r.*,x.punch_id AS replaces_id,p.kind AS replaces_kind,p.at AS replaces_at,d.request_id IS NOT NULL AS remove FROM punch_requests r LEFT JOIN punch_request_replaces x ON x.request_id=r.id LEFT JOIN punch_request_deletes d ON d.request_id=r.id LEFT JOIN punches p ON p.id=x.punch_id';
const insertPunch=(env:Env,p:Omit<Punch,'voidedAt'|'voidedBy'|'voidReason'>)=>env.DB.prepare('INSERT INTO punches(id,staff_id,work_date,kind,at,source,device,reason,created_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)').bind(p.id,p.staffId,p.workDate,p.kind,p.at,p.source,p.device,p.reason,p.createdBy,p.createdAt);
// 直前の文が1行も変えなければ、CHECK 制約で batch 全体を取り消す（store.ts の commit と同じ仕組み）。
async function guarded(env:Env,steps:(Statement|{changed:Statement})[],message:string){
 const ids:string[]=[],statements:Statement[]=[];
 for(const s of steps){if('changed' in s){const id=crypto.randomUUID();ids.push(id);statements.push(s.changed,env.DB.prepare('INSERT INTO guards(id,ok) VALUES(?,changes())').bind(id));}else statements.push(s);}
 if(ids.length)statements.push(env.DB.prepare(`DELETE FROM guards WHERE id IN (${ids.map(()=>'?').join(',')})`).bind(...ids));
 try{await env.DB.batch(statements);}catch(e){if(String(e).includes('CHECK constraint'))throw new ApiError(409,message);if(String(e).includes('UNIQUE constraint'))throw new ApiError(409,message);throw e;}
}
// 打刻した端末。発行した端末証明書なら端末名、それ以外はフィンガープリントの先頭を残す。
async function deviceOf(req:CertificateRequest,env:Env){
 if(env.MTLS_MODE==='local')return 'local';
 const fp=(req.cf?.tlsClientAuth?.certFingerprintSHA256??'').replaceAll(':','').toLowerCase();if(!fp)return null;
 const row=await env.DB.prepare('SELECT name FROM device_certificates WHERE fingerprint=?').bind(fp).first<{name:string}>();
 return row?.name??fp.slice(0,16);
}
const validPunches=async(env:Env,staffId:string,workDate:string)=>(await env.DB.prepare('SELECT * FROM punches WHERE staff_id=? AND work_date=? AND voided_at IS NULL ORDER BY at').bind(staffId,workDate).all<PunchRow>()).results.map(punchOf);
// その時点の勤務日。退勤していない勤務が24時間以内にあればその日（夜勤の退勤は出勤した日に付ける）、なければその日。
async function currentWorkDate(env:Env,staffId:string,now:Date){
 const last=await env.DB.prepare('SELECT * FROM punches WHERE staff_id=? AND voided_at IS NULL AND at<=? ORDER BY at DESC LIMIT 1').bind(staffId,now.toISOString()).first<PunchRow>();
 return last&&last.kind!=='OUT'&&now.getTime()-Date.parse(last.at)<86400000?last.work_date:dateKey(now);
}
async function status(env:Env,staffId:string){
 const now=new Date(),workDate=await currentWorkDate(env,staffId,now),punches=await validPunches(env,staffId,workDate);
 const shift=await env.DB.prepare('SELECT * FROM shifts WHERE staff_id=? AND day=?').bind(staffId,workDate).first<ShiftRow>();
 // 前の日の勤務が閉じていなくても、今日の出勤は押せる。
 const next=allowedNext(punches);if(workDate!==dateKey(now)&&!next.includes('IN'))next.push('IN');
 return {workDate,punches,next,shift:shift?shiftOf(shift):null,serverTime:now.toISOString()};
}
export const notAllowed:Record<PunchKind,string>={IN:'すでに出勤しています。',OUT:'出勤していないか、休憩中です。',BREAK_START:'勤務中ではありません。',BREAK_END:'休憩中ではありません。'};
// 本人の打刻（アプリのボタンと Slack の投稿）。その時点の勤務日とそれまでの打刻から、押せる打刻かを決める。
// 同時に押しても二重にならないよう、打刻の件数が変わっていないことを確かめて足す。extra は同じ batch で書く文（Slack の取り込み記録など）を打刻のIDから作る。
export async function selfPunch(env:Env,staffId:string,kind:PunchKind,time:Date,device:string|null,extra:(punchId:string)=>Statement[]=()=>[]){
 // 前の日の退勤を忘れていても、別の日の出勤は新しい勤務日として受け付ける（前の日は「退勤の打刻がありません」のまま残る）。
 const iso=time.toISOString(),now=new Date().toISOString(),open=await currentWorkDate(env,staffId,time),workDate=kind==='IN'&&open!==dateKey(time)?dateKey(time):open,punches=await validPunches(env,staffId,workDate);
 // 同じ勤務日に後の打刻があるとき（アプリと Slack の行き違い）は、順番が崩れるので受け付けない。別の日の打刻は関係ない（過去の投稿の取り込み）。
 assert(!punches.some(p=>p.at>iso),409,'この時刻より後の打刻がすでにあります。');
 assert(allowedNext(punches).includes(kind),409,notAllowed[kind]);
 const punch={id:crypto.randomUUID(),staffId,workDate,kind,at:iso,source:'punch' as const,device,reason:null,createdBy:staffId,createdAt:now};
 await guarded(env,[{changed:env.DB.prepare('INSERT INTO punches(id,staff_id,work_date,kind,at,source,device,reason,created_by,created_at) SELECT ?,?,?,?,?,?,?,?,?,? WHERE (SELECT count(*) FROM punches WHERE staff_id=? AND work_date=? AND voided_at IS NULL)=?').bind(punch.id,punch.staffId,punch.workDate,punch.kind,punch.at,punch.source,punch.device,punch.reason,punch.createdBy,punch.createdAt,staffId,workDate,punches.length)},audit(env,staffId,'PUNCH_'+kind,punch.id),...extra(punch.id)],'別の画面で打刻されました。画面を更新してください。');
 return punch;
}
const at=(date:string,time:string)=>jstDate(date,time).toISOString();
const entrySchema=z.object({kind:punchKindSchema,date:keySchema,time:timeSchema});
// 打刻の日時は勤務日かその翌日（夜勤の退勤）に限る。
// 本人の申請・申告は翌月10日まで。管理者は期限の後も修正・承認できる（賃金の請求権は期限で消えないため）。
export const checkDeadline=(admin:boolean,workDate:string)=>assert(admin||dateKey(new Date())<=selfDeadline(workDate),409,`${Number(workDate.slice(5,7))}月の勤怠の申請期限（${selfDeadline(workDate)}）を過ぎています。管理者に修正を依頼してください。`);
const checkEntry=(workDate:string,e:{date:string})=>assert(e.date===workDate||e.date===addDays(workDate,1),400,'打刻の日付は勤務日か翌日にしてください。');

const oncallSchema=z.object({kind:z.enum(['CALL','DISPATCH']),note:z.string().trim().max(200).default('')});
// オンコール中の対応の報告（アプリと Slack）。開始〜終了の1件で、同じスタッフのほかの報告と重なるものは受け付けない。
export async function addOncall(env:Env,staffId:string,e:{kind:OncallKind;start:Date;end:Date;note:string},createdBy:string,source:OncallEntry['source'],extra:(id:string)=>Statement[]=()=>[]){
 const start=e.start.toISOString(),end=e.end.toISOString(),now=new Date().toISOString(),workDate=dateKey(e.start);
 assert(end>start,400,'終了は開始より後にしてください。');assert(e.end.getTime()-e.start.getTime()<=86400000,400,'1件の対応は24時間以内にしてください。');assert(end<=now,400,'これからの時刻は報告できません。');
 const id=crypto.randomUUID();
 await guarded(env,[{changed:env.DB.prepare('INSERT INTO oncall_entries(id,staff_id,work_date,kind,start_at,end_at,note,source,created_by,created_at) SELECT ?,?,?,?,?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM oncall_entries WHERE staff_id=? AND voided_at IS NULL AND start_at<? AND end_at>?)').bind(id,staffId,workDate,e.kind,start,end,e.note,source,createdBy,now,staffId,end,start)},audit(env,createdBy,'ONCALL_ADDED',staffId+':'+workDate),...extra(id)],'同じ時間帯のオンコール対応がすでに報告されています。');
 return {id,workDate};
}

export async function attendance(req:Request,env:Env,actor:Actor,method:string,id:string|undefined,operation:string|undefined,params:URLSearchParams,body:Record<string,unknown>|null){
 const admin=actor.role==='ADMIN',now=new Date().toISOString();
 if(method==='GET'&&id==='status')return status(env,actor.id);
 if(method==='GET'&&!id){
  // 一般スタッフは自分の勤怠だけを見られる。通常の労働時間制の週は月をまたぐので、月初の週の前月分も返す。
  const staffId=params.get('staffId')||actor.id,month=monthSchema.parse(params.get('month'));assert(admin||staffId===actor.id,403,'自分の勤怠だけを閲覧できます。');
  assert(await get(env.DB,staffId,'staff'),404,'スタッフが見つかりません。');
  const settings=await getSettings(env.DB),from=weekStartOf(month+'-01',settings.weekStartWeekday),to=monthEnd(month);
  const [punches,requests,shifts,confirmed,pending,waivers,oncall,duties]=await Promise.all([
   env.DB.prepare('SELECT * FROM punches WHERE staff_id=? AND work_date>=? AND work_date<=? ORDER BY at').bind(staffId,from,to).all<PunchRow>(),
   env.DB.prepare(requestSelect+' WHERE r.staff_id=? AND r.work_date>=? AND r.work_date<=? ORDER BY r.created_at').bind(staffId,from,to).all<RequestRow>(),
   env.DB.prepare('SELECT * FROM shifts WHERE staff_id=? AND day>=? AND day<=?').bind(staffId,from,to).all<ShiftRow>(),
   env.DB.prepare('SELECT * FROM shift_months WHERE month=?').bind(month).first<{confirmed_at:string;confirmed_by:string}>(),
   admin?env.DB.prepare(requestSelect+" WHERE r.status='PENDING' ORDER BY r.created_at").all<RequestRow>():Promise.resolve({results:[] as RequestRow[]}),
   env.DB.prepare('SELECT * FROM break_waivers WHERE staff_id=? AND work_date>=? AND work_date<=? ORDER BY work_date').bind(staffId,from,to).all<{work_date:string;reason:string;created_by:string;created_at:string;revoked_at:string|null;revoked_by:string|null}>(),
   env.DB.prepare('SELECT * FROM oncall_entries WHERE staff_id=? AND work_date>=? AND work_date<=? ORDER BY start_at').bind(staffId,from,to).all<OncallRow>(),
   env.DB.prepare('SELECT day FROM oncall_duties WHERE staff_id=? AND day>=? AND day<=? ORDER BY day').bind(staffId,month+'-01',to).all<{day:string}>()]);
  // Slack の投稿で打刻にならなかったもの（この7日に取り込んだ分）。管理者が本人に確かめるために出す。
  const slackRejected=admin?(await env.DB.prepare("SELECT id,slack_user,staff_id,text,message,posted_at FROM slack_events WHERE status='REJECTED' AND created_at>=? ORDER BY posted_at DESC LIMIT 100").bind(new Date(Date.now()-7*86400000).toISOString()).all<{id:string;slack_user:string;staff_id:string|null;text:string;message:string;posted_at:string}>()).results.map(r=>({id:r.id,slackUser:r.slack_user,staffId:r.staff_id,text:r.text,message:r.message,postedAt:r.posted_at})):[];
  return {punches:punches.results.map(punchOf),requests:requests.results.map(requestOf),shifts:shifts.results.map(shiftOf),confirmed:confirmed?{at:confirmed.confirmed_at,by:confirmed.confirmed_by}:null,pending:pending.results.map(requestOf),slackRejected,waivers:waivers.results.map(w=>({workDate:w.work_date,reason:w.reason,createdBy:w.created_by,createdAt:w.created_at,revokedAt:w.revoked_at,revokedBy:w.revoked_by})),oncall:oncall.results.map(oncallOf),duties:duties.results.map(d=>d.day)};
 }
 assert(method==='POST'||method==='PATCH',405,'操作できません。');assert(body,400,'送信データが不正です。');
 if(id==='punch'&&!operation&&method==='POST'){
  // 時刻はサーバーの時計で決める。画面から時刻は受け取らない。
  await selfPunch(env,actor.id,punchKindSchema.parse(body.kind),new Date(),await deviceOf(req as CertificateRequest,env));
  return {ok:true,...await status(env,actor.id)};
 }
 if(id==='oncall'&&method==='POST'&&operation==='void'){
  // 報告の取り消し。理由は必須で、行は残す。本人は期限内だけ、管理者はいつでも。
  const entryId=z.string().max(100).parse(body.id),reason=reasonSchema.parse(body.reason);
  const row=await env.DB.prepare('SELECT * FROM oncall_entries WHERE id=?').bind(entryId).first<OncallRow>();assert(row,404,'報告が見つかりません。');
  assert(admin||row.staff_id===actor.id,403,'自分の報告だけを取り消せます。');checkDeadline(admin,row.work_date);
  await guarded(env,[{changed:env.DB.prepare('UPDATE oncall_entries SET voided_at=?,voided_by=?,void_reason=? WHERE id=? AND voided_at IS NULL').bind(now,actor.id,reason,entryId)},audit(env,actor.id,'ONCALL_VOIDED',row.staff_id+':'+row.work_date)],'この報告はすでに取り消されています。');
  return {ok:true};
 }
 if(id==='oncall'&&method==='POST'&&!operation){
  // 画面からの報告。本人（管理者は代わりに）。開始は勤務日か翌日。
  const staffId=z.string().max(100).optional().parse(body.staffId)??actor.id,workDate=keySchema.parse(body.workDate),o=oncallSchema.parse(body),start=entrySchema.pick({date:true,time:true}).parse(body.start),end=entrySchema.pick({date:true,time:true}).parse(body.end);
  assert(admin||staffId===actor.id,403,'自分の勤怠だけを報告できます。');const s=await get(env.DB,staffId,'staff');assert(s&&!s.deleted,404,'スタッフが見つかりません。');
  checkEntry(workDate,start);assert(end.date>=start.date&&end.date<=addDays(start.date,1),400,'終了の日付は開始の日か翌日にしてください。');
  const startAt=jstDate(start.date,start.time);checkDeadline(admin,dateKey(startAt));
  return {ok:true,...await addOncall(env,staffId,{kind:o.kind,start:startAt,end:jstDate(end.date,end.time),note:o.note},actor.id,'manual')};
 }
 if(id==='break-waiver'&&method==='POST'){
  // 「休憩を取れなかった」の申告。本人（管理者は代わりに）が理由を付けて出し、その日は休憩を自動で差し引かない。取り消しは管理者だけで、行は残す。
  const staffId=z.string().max(100).optional().parse(body.staffId)??actor.id,workDate=keySchema.parse(body.workDate);
  assert(admin||staffId===actor.id,403,'自分の勤怠だけを申告できます。');assert(await get(env.DB,staffId,'staff'),404,'スタッフが見つかりません。');
  if(operation==='revoke'){assert(admin,403,'管理者のみ操作できます。');
   await guarded(env,[{changed:env.DB.prepare('UPDATE break_waivers SET revoked_at=?,revoked_by=? WHERE staff_id=? AND work_date=? AND revoked_at IS NULL').bind(now,actor.id,staffId,workDate)},audit(env,actor.id,'BREAK_WAIVER_REVOKED',staffId+':'+workDate)],'取り消す申告がありません。');return {ok:true};}
  assert(!operation,404,'APIがありません。');assert(workDate<=dateKey(new Date()),400,'これからの日は申告できません。');checkDeadline(admin,workDate);
  const reason=reasonSchema.parse(body.reason);
  // 取り消した申告がある日は、出し直しで上書きする。有効な申告がある日は二重にしない。
  await guarded(env,[{changed:env.DB.prepare('INSERT INTO break_waivers(staff_id,work_date,reason,created_by,created_at) VALUES(?,?,?,?,?) ON CONFLICT(staff_id,work_date) DO UPDATE SET reason=excluded.reason,created_by=excluded.created_by,created_at=excluded.created_at,revoked_at=NULL,revoked_by=NULL WHERE break_waivers.revoked_at IS NOT NULL').bind(staffId,workDate,reason,actor.id,now)},audit(env,actor.id,'BREAK_WAIVED',staffId+':'+workDate)],'この日はすでに申告されています。');
  return {ok:true};
 }
 if(id==='requests'&&!operation&&method==='POST'){
  // 打ち忘れなどの申請は本人だけが出す。承認されるまで勤怠には入らない。
  const workDate=keySchema.parse(body.workDate),entry=entrySchema.parse(body),reason=reasonSchema.parse(body.reason);checkEntry(workDate,entry);checkDeadline(admin,workDate);
  let time=at(entry.date,entry.time),kind=entry.kind;assert(time<=now,400,'これからの時刻は申請できません。');
  // replaces があれば、その打刻を直す申請（remove なら削除の申請）。本人の同じ勤務日の、取り消されていない打刻に限る。
  const replaces=z.string().max(100).optional().parse(body.replaces||undefined),remove=z.boolean().default(false).parse(body.remove),r={id:crypto.randomUUID()};
  assert(!remove||replaces,400,'削除する打刻を選んでください。');
  if(replaces){
   const p=await env.DB.prepare('SELECT * FROM punches WHERE id=? AND staff_id=? AND work_date=? AND voided_at IS NULL').bind(replaces,actor.id,workDate).first<PunchRow>();assert(p,400,remove?'削除する打刻が見つかりません。':'直す打刻が見つかりません。');
   // 削除の申請は、元の打刻の種類と時刻を記録しておく（承認しても新しい打刻は足さない）。
   if(remove){kind=p.kind;time=p.at;}
   assert(!await env.DB.prepare("SELECT 1 AS ok FROM punch_request_replaces x JOIN punch_requests r ON r.id=x.request_id WHERE x.punch_id=? AND r.status='PENDING'").bind(replaces).first(),409,'この打刻には承認待ちの申請があります。');
  }
  await env.DB.batch([env.DB.prepare("INSERT INTO punch_requests(id,staff_id,work_date,kind,at,reason,status,created_at) VALUES(?,?,?,?,?,?,'PENDING',?)").bind(r.id,actor.id,workDate,kind,time,reason,now),...(replaces?[env.DB.prepare('INSERT INTO punch_request_replaces(request_id,punch_id) VALUES(?,?)').bind(r.id,replaces)]:[]),...(remove?[env.DB.prepare('INSERT INTO punch_request_deletes(request_id) VALUES(?)').bind(r.id)]:[]),audit(env,actor.id,'PUNCH_REQUESTED',r.id)]);
  return {ok:true,id:r.id};
 }
 if(id==='requests'&&operation&&method==='PATCH'){
  assert(admin,403,'管理者のみ操作できます。');
  const r=await env.DB.prepare(requestSelect+' WHERE r.id=?').bind(operation).first<RequestRow>();assert(r,404,'申請が見つかりません。');assert(r.status==='PENDING',409,'すでに処理された申請です。');
  const approve=z.boolean().parse(body.approve),note=z.string().trim().max(500).default('').parse(body.note);assert(approve||note,400,'却下の理由を入力してください。');
  const steps:(Statement|{changed:Statement})[]=[{changed:env.DB.prepare("UPDATE punch_requests SET status=?,decided_by=?,decided_at=?,decision_note=? WHERE id=? AND status='PENDING'").bind(approve?'APPROVED':'REJECTED',actor.id,now,note,r.id)}];
  // 打刻を直す申請は、元の打刻を取り消し済みにしてから足す。元の打刻がすでに変わっていれば何も反映しない。
  if(approve&&r.replaces_id)steps.push({changed:env.DB.prepare('UPDATE punches SET voided_at=?,voided_by=?,void_reason=? WHERE id=? AND voided_at IS NULL').bind(now,actor.id,r.reason,r.replaces_id)});
  if(approve&&!r.remove)steps.push(insertPunch(env,{id:crypto.randomUUID(),staffId:r.staff_id,workDate:r.work_date,kind:r.kind,at:r.at,source:'request',device:null,reason:r.reason+(note?`（承認: ${note}）`:''),createdBy:actor.id,createdAt:now}));
  steps.push(audit(env,actor.id,approve?'PUNCH_REQUEST_APPROVED':'PUNCH_REQUEST_REJECTED',r.id));
  await guarded(env,steps,r.replaces_id?'すでに処理された申請か、直す打刻が変更されています。再読込してください。':'すでに処理された申請です。');return {ok:true};
 }
 if(id==='corrections'&&!operation&&method==='POST'){
  // 管理者の修正。理由は必須。取り消す打刻は残し、全部反映されるか1件も反映されないかのどちらか。
  assert(admin,403,'管理者のみ操作できます。');
  const staffId=z.string().max(100).parse(body.staffId),workDate=keySchema.parse(body.workDate),reason=reasonSchema.parse(body.reason);
  const add=z.array(entrySchema).max(20).parse(body.add??[]),remove=z.array(z.string().max(100)).max(20).parse(body.void??[]);
  assert(add.length||remove.length,400,'修正する打刻がありません。');assert(new Set(remove).size===remove.length,400,'同じ打刻が含まれています。');
  assert(await get(env.DB,staffId,'staff'),404,'スタッフが見つかりません。');for(const e of add){checkEntry(workDate,e);assert(at(e.date,e.time)<=now,400,'これからの時刻は登録できません。');}
  const steps:(Statement|{changed:Statement})[]=remove.map(p=>({changed:env.DB.prepare('UPDATE punches SET voided_at=?,voided_by=?,void_reason=? WHERE id=? AND staff_id=? AND work_date=? AND voided_at IS NULL').bind(now,actor.id,reason,p,staffId,workDate)}));
  for(const e of add)steps.push(insertPunch(env,{id:crypto.randomUUID(),staffId,workDate,kind:e.kind,at:at(e.date,e.time),source:'correction',device:null,reason,createdBy:actor.id,createdAt:now}));
  steps.push(audit(env,actor.id,'ATTENDANCE_CORRECTED',staffId+':'+workDate));
  await guarded(env,steps,'打刻が変更されました。再読込してください。');return {ok:true};
 }
 throw new ApiError(404,'APIがありません。');
}

const shiftCellKey=(i:{staffId:string;day:string})=>i.staffId+'|'+i.day;
const shiftConflict='別のスタッフが勤務予定を更新しました。再読込してください。';
const previewConflict='勤務予定または変更内容が確認時と異なります。再読込し、変更内容を再確認してください。';
const shiftConfirmation=(env:Env,month:string)=>env.DB.prepare('SELECT confirmed_at,confirmed_by FROM shift_months WHERE month=?').bind(month).first<{confirmed_at:string;confirmed_by:string}>();

async function readShiftMonth(env:Env,month:string){
 const range=[month+'-01',monthEnd(month)];
 const [shifts,confirmed,oncall]=await Promise.all([
  env.DB.prepare('SELECT * FROM shifts WHERE day>=? AND day<=?').bind(...range).all<ShiftRow>(),
  shiftConfirmation(env,month),
  env.DB.prepare('SELECT staff_id,day,created_at FROM oncall_duties WHERE day>=? AND day<=?').bind(...range).all<DutyRow>(),
 ]);
 return {shifts:shifts.results,confirmed:confirmed?{at:confirmed.confirmed_at,by:confirmed.confirmed_by}:null,oncall:oncall.results};
}
function shiftMonthView(data:Awaited<ReturnType<typeof readShiftMonth>>,staffIds?:Set<string>){
 return {shifts:data.shifts.filter(r=>!staffIds||staffIds.has(r.staff_id)).map(shiftOf),confirmed:data.confirmed,oncall:data.oncall.filter(d=>!staffIds||staffIds.has(d.staff_id)).map(d=>({staffId:d.staff_id,day:d.day}))};
}
function parseShiftChanges(body:Record<string,unknown>){
 const month=monthSchema.parse(body.month);
 const items=z.array(shiftSchema).max(500).parse(body.items??[]),removes=z.array(z.object({staffId:z.string().max(100),day:keySchema,version:z.number().int().positive()})).max(500).parse(body.remove??[]);
 const oncall=z.array(z.object({staffId:z.string().max(100),day:keySchema,on:z.boolean()})).max(500).parse(body.oncall??[]);
 const keys=[...items,...removes].map(shiftCellKey);
 assert(keys.length||oncall.length,400,'変更する予定がありません。');
 assert(new Set(oncall.map(shiftCellKey)).size===oncall.length,400,'同じ日の当番が重複しています。');
 assert(new Set(keys).size===keys.length,400,'同じ日の予定が重複しています。');
 for(const i of [...items,...removes,...oncall])assert(i.day.slice(0,7)===month,400,'対象の月の日付を指定してください。');
 return {month,items,removes,oncall};
}
type ShiftChanges=ReturnType<typeof parseShiftChanges>;
const shiftChangeStaffIds=({items,removes,oncall}:ShiftChanges)=>new Set([...items,...removes,...oncall].map(i=>i.staffId));
const savedShift=(i:Shift):Shift=>({...i,...(i.kind==='WORK'?{}:{pattern:null,start:null,end:null,breakMinutes:0}),version:i.version+1});

async function saveShiftChanges(env:Env,actor:Actor,changes:ShiftChanges,confirmed:boolean,checks:Statement[]=[]){
 const {month,items,removes,oncall}=changes,now=new Date().toISOString();
 const steps:(Statement|{changed:Statement})[]=[...checks];
 for(const input of items){
  const i=savedShift(input),v=[i.kind,i.pattern,i.start,i.end,i.breakMinutes,i.note,i.version,actor.id,now];
  // version 0 は空のセルへの登録。変更・削除は読み取った version が一致した場合だけ反映する。
  steps.push({changed:input.version?env.DB.prepare('UPDATE shifts SET kind=?,pattern=?,start=?,end=?,break_minutes=?,note=?,version=?,updated_by=?,updated_at=? WHERE staff_id=? AND day=? AND version=?').bind(...v,i.staffId,i.day,input.version):env.DB.prepare('INSERT INTO shifts(kind,pattern,start,end,break_minutes,note,version,updated_by,updated_at,staff_id,day) VALUES(?,?,?,?,?,?,?,?,?,?,?)').bind(...v,i.staffId,i.day)});
 }
 for(const r of removes)steps.push({changed:env.DB.prepare('DELETE FROM shifts WHERE staff_id=? AND day=? AND version=?').bind(r.staffId,r.day,r.version)});
 for(const d of oncall)steps.push(d.on?env.DB.prepare('INSERT OR IGNORE INTO oncall_duties(staff_id,day,created_by,created_at) VALUES(?,?,?,?)').bind(d.staffId,d.day,actor.id,now):env.DB.prepare('DELETE FROM oncall_duties WHERE staff_id=? AND day=?').bind(d.staffId,d.day));
 // 確定した後の変更も受け付けるが、変更履歴で分かるようにする。
 steps.push(audit(env,actor.id,confirmed?'SHIFTS_CHANGED_AFTER_CONFIRM':'SHIFTS_SAVED',month+':'+(items.length+removes.length)+(oncall.length?`+oncall${oncall.length}`:'')));
 await guarded(env,steps,checks.length?previewConflict:shiftConflict);
 return {ok:true};
}

export async function shifts(env:Env,actor:Actor,method:string,id:string|undefined,params:URLSearchParams,body:Record<string,unknown>|null){
 if(method==='GET'&&!id)return shiftMonthView(await readShiftMonth(env,monthSchema.parse(params.get('month'))));
 assert(method==='POST',405,'操作できません。');assert(actor.role==='ADMIN',403,'管理者のみ操作できます。');assert(body,400,'送信データが不正です。');
 const month=monthSchema.parse(body.month),confirmed=await shiftConfirmation(env,month);
 if(id==='confirm'){
  assert(!confirmed,409,'この月はすでに確定しています。');
  await guarded(env,[{changed:env.DB.prepare('INSERT OR IGNORE INTO shift_months(month,confirmed_at,confirmed_by) VALUES(?,?,?)').bind(month,new Date().toISOString(),actor.id)},audit(env,actor.id,'SHIFTS_CONFIRMED',month)],'この月はすでに確定しています。');
  return {ok:true};
 }
 assert(!id,404,'APIがありません。');
 const changes=parseShiftChanges(body);
 for(const staffId of shiftChangeStaffIds(changes)){const staff=await get(env.DB,staffId,'staff');assert(staff&&!staff.deleted,400,'スタッフが見つかりません。');}
 return saveShiftChanges(env,actor,changes,!!confirmed);
}

export type ShiftAgentToken={id:string;canWriteShifts:boolean};
type ShiftPreviewCell={staffId:string;day:string;staffVersion:number;shiftVersion:number|null;shiftUpdatedAt:string|null;dutyCreatedAt:string|null};

// 読み直しと保存の間に画面から編集された場合も、保存と同じバッチ内で検知する。
function shiftPreviewChecks(env:Env,month:string,confirmedAt:string|null,cells:ShiftPreviewCell[]){
 const guardId=crypto.randomUUID();
 const check=env.DB.prepare(`INSERT INTO guards(id,ok)
  SELECT ?, (SELECT confirmed_at FROM shift_months WHERE month=?) IS ?
   AND NOT EXISTS (
    SELECT 1 FROM json_each(?) AS cell
    LEFT JOIN records AS staff ON staff.id=json_extract(cell.value,'$.staffId') AND staff.kind='staff'
    LEFT JOIN shifts AS shift ON shift.staff_id=staff.id AND shift.day=json_extract(cell.value,'$.day')
    LEFT JOIN oncall_duties AS duty ON duty.staff_id=staff.id AND duty.day=json_extract(cell.value,'$.day')
    WHERE staff.version IS NOT json_extract(cell.value,'$.staffVersion')
     OR shift.version IS NOT json_extract(cell.value,'$.shiftVersion')
     OR shift.updated_at IS NOT json_extract(cell.value,'$.shiftUpdatedAt')
     OR duty.created_at IS NOT json_extract(cell.value,'$.dutyCreatedAt')
   )`).bind(guardId,month,confirmedAt,JSON.stringify(cells));
 return [check,env.DB.prepare('DELETE FROM guards WHERE id=?').bind(guardId)];
}

async function signShiftPreview(env:Env,token:ShiftAgentToken,changes:ShiftChanges,confirmedAt:string|null,cells:ShiftPreviewCell[]){
 const encode=new TextEncoder();
 const key=await crypto.subtle.importKey('raw',encode.encode(env.AUTH_PEPPER),{name:'HMAC',hash:'SHA-256'},false,['sign']);
 const message=encode.encode(JSON.stringify(['agent-shifts',token.id,changes,confirmedAt,cells]));
 const signature=await crypto.subtle.sign('HMAC',key,message);
 return Array.from(new Uint8Array(signature),byte=>byte.toString(16).padStart(2,'0')).join('');
}

const isActiveShiftStaff=(staff:Doc|null):staff is Doc=>!!staff?.active&&!staff.deleted;

export async function listAgentShifts(env:Env,params:URLSearchParams){
 const month=monthSchema.parse(params.get('month'));
 const staffId=z.string().min(1).max(100).nullable().parse(params.get('staffId'));
 const [data,roster,settings]=await Promise.all([readShiftMonth(env,month),list(env.DB,'staff'),getSettings(env.DB)]);
 const staff=roster.filter(s=>isActiveShiftStaff(s)&&(staffId===null||s.id===staffId)).map(s=>({id:s.id,name:s.name,profession:s.profession}));
 assert(!staffId||staff.length,404,'有効なスタッフが見つかりません。');
 return {month,staff,...shiftMonthView(data,new Set(staff.map(s=>s.id))),shiftPatterns:settings.shiftPatterns};
}

export async function changeAgentShifts(env:Env,actor:Actor,token:ShiftAgentToken,body:Record<string,unknown>){
 assert(token.canWriteShifts,403,'勤務予定の修正を許可されたAPIトークンが必要です。');
 const {dryRun,previewToken}=z.object({dryRun:z.boolean().default(true),previewToken:z.string().regex(/^[a-f0-9]{64}$/).optional()}).parse(body);
 assert(dryRun||previewToken,400,'先に確認モードで変更内容を確認してください。');
 const changes=parseShiftChanges(body),{month,items,removes,oncall}=changes;
 assert(items.length+removes.length+oncall.length<=40,400,'一度に変更できるのは40件までです。');

 const staffIds=[...shiftChangeStaffIds(changes)];
 const [data,staffRows]=await Promise.all([readShiftMonth(env,month),Promise.all(staffIds.map(id=>get(env.DB,id,'staff')))]);
 const staff=new Map(staffRows.filter(isActiveShiftStaff).map(s=>[s.id,s]));
 assert(staff.size===staffIds.length,dryRun?400:409,dryRun?'有効なスタッフが見つかりません。':previewConflict);
 const byCell=(r:{staff_id:string;day:string})=>shiftCellKey({staffId:r.staff_id,day:r.day});
 const shiftsByCell=new Map(data.shifts.map(row=>[byCell(row),row]));
 const dutiesByCell=new Map(data.oncall.map(row=>[byCell(row),row]));
 const shiftChanges=new Map<string,Shift|null>(items.map(i=>[shiftCellKey(i),savedShift(i)]));
 for(const i of removes)shiftChanges.set(shiftCellKey(i),null);
 const dutyChanges=new Map(oncall.map(i=>[shiftCellKey(i),i.on]));
 for(const i of [...items,...removes])assert((shiftsByCell.get(shiftCellKey(i))?.version??0)===i.version,409,dryRun?shiftConflict:previewConflict);

 const cells:ShiftPreviewCell[]=[];
 const targets=new Map([...items,...removes,...oncall].map(i=>[shiftCellKey(i),i]));
 const diffs=[...targets].map(([key,{staffId,day}])=>{
  const employee=staff.get(staffId)!,row=shiftsByCell.get(key),duty=dutiesByCell.get(key);
  const before={shift:row?shiftOf(row):null,oncall:!!duty};
  const after={shift:shiftChanges.has(key)?shiftChanges.get(key)!:before.shift,oncall:dutyChanges.get(key)??before.oncall};
  cells.push({staffId,day,staffVersion:employee.version,shiftVersion:row?.version??null,shiftUpdatedAt:row?.updated_at??null,dutyCreatedAt:duty?.created_at??null});
  return {staffId,staffName:employee.name,day,before,after};
 });
 const confirmedAt=data.confirmed?.at??null;
 const signature=await signShiftPreview(env,token,changes,confirmedAt,cells);
 if(dryRun){
  assert(shiftChanges.size||diffs.some(d=>d.before.oncall!==d.after.oncall),400,'変更する予定がありません。');
  return {ok:true,dryRun:true,month,confirmed:data.confirmed,changes:diffs,previewToken:signature};
 }
 assert(equal(previewToken!,signature),409,previewConflict);
 const committed={...changes,oncall:oncall.filter(i=>dutiesByCell.has(shiftCellKey(i))!==i.on)};
 assert(shiftChanges.size||committed.oncall.length,409,previewConflict);
 await saveShiftChanges(env,actor,committed,!!data.confirmed,shiftPreviewChecks(env,month,confirmedAt,cells));
 return {ok:true,dryRun:false,month,confirmed:data.confirmed,changes:diffs};
}
