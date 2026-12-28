import test from 'node:test';import assert from 'node:assert/strict';import {readFileSync,readdirSync} from 'node:fs';
import {SQLite} from '../scripts/sqlite';import sourceWorker from '../worker/index';import type {Env} from '../worker/types';
import {addDays,dateKey,jstDate,nextMonth} from '../src/lib/date';
import {limit30Warnings,monthlyRange} from '../worker/agent';
import {toolRequest} from '../scripts/mcp';
const worker=process.env.TEST_BUNDLE?(await import('../build/worker.js' as string)).default:sourceWorker;

async function fixture(){
 const db=new SQLite();for(const file of readdirSync('migrations').filter(f=>f.endsWith('.sql')).sort())db.raw.exec(readFileSync('migrations/'+file,'utf8'));
 const env:Env={MTLS_MODE:'local',DB:db,APP_ORIGIN:'http://127.0.0.1:3000',AUTH_PEPPER:'test-secret-pepper-32-bytes-long-value',SETUP_TOKEN:'test-setup-token-32-bytes-long-value',SETUP_EXPIRES:String(Date.now()+86400000)};
 let cookie='',csrf='',rev=0;
 async function call(path:string,method='GET',body?:unknown,headers:Record<string,string>={}){const res=await worker.fetch(new Request(env.APP_ORIGIN+'/api/'+path,{method,headers:{Origin:env.APP_ORIGIN,'Content-Type':'application/json',Cookie:cookie,'X-CSRF-Token':csrf,...headers},...(body!==undefined?{body:JSON.stringify(body)}:{})}),env);let data:any;try{data=await res.json();}catch{data=null;}return {res,data};}
 async function mutate(path:string,method:string,b:any){const r=await call(path,method,{...b,revision:rev});if(r.res.ok)rev=r.data.revision??rev;return r;}
 // Bearer だけで呼ぶ（Cookie・CSRF・Origin なし）。
 async function bearer(token:string,path:string,method='GET',body?:unknown){const res=await worker.fetch(new Request(env.APP_ORIGIN+'/api/'+path,{method,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},...(body!==undefined?{body:JSON.stringify(body)}:{})}),env);return {res,data:await res.json().catch(()=>null) as any};}
 let r=await call('setup','POST',{token:env.SETUP_TOKEN,login:'admin',name:'管理者',password:'test-password-long-enough'});assert.equal(r.res.status,200);
 r=await call('auth/login','POST',{login:'admin',password:'test-password-long-enough'});cookie=r.res.headers.get('set-cookie')!.split(';')[0];csrf=r.data.csrf;rev=1;const admin=r.data.staff;
 r=await mutate('staff','POST',{login:'ai-agent',name:'AIエージェント',profession:'その他',color:'#336699',role:'STAFF',active:true});assert.equal(r.res.status,200,JSON.stringify(r.data));const agentId=r.data.id as string;
 r=await mutate('staff','POST',{login:'nurse',name:'看護師A',profession:'看護師',color:'#d6336c',role:'STAFF',active:true});const nurseId=r.data.id as string;
 return {db,env,call,mutate,bearer,admin,agentId,nurseId,get revision(){return rev;}};
}
const month=nextMonth(dateKey(new Date())).slice(0,7);
// 来月の最初の指定曜日（0=日）。
function weekdayIn(m:string,weekday:number,nth=0){let d=m+'-01';while(new Date(d+'T00:00:00Z').getUTCDay()!==weekday)d=addDays(d,1);return addDays(d,nth*7);}

test('agent marks preview and save independently of scheduling, and blood draw expires at midnight',async t=>{
 const day='2026-12-19',nextDay=addDays(day,1),later=addDays(day,2);
 t.mock.timers.enable({apis:['Date'],now:jstDate(day,'23:59')});
 const f=await fixture();t.after(()=>f.db.close());
 const secret=(await f.call(`staff/${f.agentId}/api-tokens`,'POST',{name:'mac-mcp'})).data.secret;
 const patient=await f.mutate('patients','POST',{number:'MARKS',name:'マーク患者',address:'',movacalUrl:'',facilityId:null,visitPrefs:{preferred:[],ng:[{weekday:6,part:'am'}]}});
 assert.equal(patient.res.status,200,JSON.stringify(patient.data));
 const plan=(items:object[],dryRun?:boolean)=>f.bearer(secret,'agent/appointments/plan','POST',{items,dryRun});
 const change=(items:object[],dryRun?:boolean)=>f.bearer(secret,'agent/appointments/change','POST',{items,dryRun});
 const listed=async()=>(await f.bearer(secret,`agent/appointments?from=${day}&to=${addDays(later,1)}`)).data.data.appointments;
 const input={patientId:patient.data.id,date:day,startTime:'09:00',endTime:'09:30',staffIds:[f.nurseId],marks:['往','採'],allowNg:true};
 const preview=await plan([input]);
 assert.equal(preview.data.created,0);assert.deepEqual(preview.data.items[0].marks,['往','採']);
 assert.deepEqual(await listed(),[]);
 const created=await plan([input,{...input,date:nextDay,marks:['採']}],false);
 assert.equal(created.data.created,2,JSON.stringify(created.data));
 let [first,second]=await listed();
 assert.deepEqual(first.marks,['往','採']);assert.equal(first.mark,'往');
 const item={id:first.id,version:first.version,marks:['初','往','注','採']};
 const check=await change([item]);
 assert.equal(check.data.ok,true);assert.equal(check.data.changed,0);
 assert.equal(check.data.items[0].action,'marks');
 assert.deepEqual(check.data.items[0].from.marks,['往','採']);
 assert.deepEqual(check.data.items[0].to.marks,item.marks);
 assert.deepEqual((await listed())[0].marks,['往','採']);
 const clash=await change([item,{id:second.id,version:second.version,date:day,allowNg:true}],false);
 assert.equal(clash.data.changed,0);assert.match(clash.data.items[1].errors.join(),/重なって/);
 assert.deepEqual((await listed())[0].marks,['往','採']);
 const saved=await change([item,{id:second.id,version:second.version,date:later}],false);
 assert.equal(saved.data.changed,2,JSON.stringify(saved.data));
 [first,second]=await listed();
 assert.deepEqual(first.marks,item.marks);assert.equal(first.startTime,'09:00');
 assert.equal(second.date,later);assert.deepEqual(second.marks,['採']);
 assert.equal((await change([{...item,version:first.version,cancel:true}])).res.status,400);
 assert.equal((await change([{...item,marks:[]}],false)).data.changed,0);
 assert.deepEqual((await listed())[0].marks,item.marks);
 t.mock.timers.tick(60000);
 [first,second]=await listed();
 assert.deepEqual(first.marks,['初','往','注']);
 assert.deepEqual(second.marks,['採']);
 const patients=(await f.bearer(secret,`agent/patients?month=${day.slice(0,7)}`)).data.data.patients;
 assert.deepEqual(patients[0].lastVisit.marks,['初','往','注']);
 assert.deepEqual(patients[0].nextAppointment.marks,['採']);
 const cleared=await change([{id:second.id,version:second.version,marks:[]}],false);
 assert.equal(cleared.data.changed,1);assert.deepEqual((await listed())[1].marks,[]);
});

test('API tokens: admin-only issue, shown once, usable only on /api/agent, revocable',async t=>{
 const f=await fixture();t.after(()=>f.db.close());
 const issued=await f.call(`staff/${f.agentId}/api-tokens`,'POST',{name:'mac-mcp'});assert.equal(issued.res.status,200,JSON.stringify(issued.data));
 const secret=issued.data.secret as string;assert.match(secret,/^oc_[a-f0-9]{64}$/);
 const listed=await f.call(`staff/${f.agentId}/api-tokens`);assert.equal(listed.data.tokens.length,1);assert(!JSON.stringify(listed.data).includes(secret.slice(3)));assert(!('token_hash' in listed.data.tokens[0]));
 assert.equal((await f.call(`staff/${f.agentId}/api-tokens`,'POST',{name:'mac-mcp'})).res.status,409);
 assert.equal((await f.bearer(secret,'agent/staff')).res.status,200);
 // 他の API は Bearer では使えない。
 assert.equal((await f.bearer(secret,'bootstrap')).res.status,401);
 assert.equal((await f.bearer('oc_'+'0'.repeat(64),'agent/staff')).res.status,401);
 assert.equal((await f.bearer('bad','agent/staff')).res.status,401);
 assert.equal((await f.call('agent/staff')).res.status,401);
 const revoked=await f.call(`staff/${f.agentId}/api-tokens/${issued.data.token.id}`,'DELETE');assert.equal(revoked.res.status,200);
 assert.equal((await f.bearer(secret,'agent/staff')).res.status,401);
 // 期限切れと、持ち主の停止。
 const second=(await f.call(`staff/${f.agentId}/api-tokens`,'POST',{name:'codex'})).data;assert.equal((await f.bearer(second.secret,'agent/staff')).res.status,200);
 f.db.raw.prepare('UPDATE api_tokens SET expires_at=? WHERE id=?').run('2000-01-01T00:00:00.000Z',second.token.id);assert.equal((await f.bearer(second.secret,'agent/staff')).res.status,401);
 const third=(await f.call(`staff/${f.agentId}/api-tokens`,'POST',{name:'third'})).data;
 const staff=(await f.call('bootstrap')).data.data.staff.find((s:any)=>s.id===f.agentId);
 assert.equal((await f.mutate('staff/'+f.agentId,'PATCH',{...staff,active:false})).res.status,200);
 assert.equal((await f.bearer(third.secret,'agent/staff')).res.status,401);
 assert(f.db.raw.prepare('SELECT revoked_at FROM api_tokens WHERE id=?').get(third.token.id).revoked_at);
 const audit=f.db.raw.prepare("SELECT action FROM audit WHERE action LIKE '%api_tokens'").all().map((r:any)=>r.action);assert(audit.includes('POST_api_tokens')&&audit.includes('DELETE_api_tokens'));
});

test('a token cannot issue more tokens',async t=>{
 const f=await fixture();t.after(()=>f.db.close());
 // トークンではスタッフ管理（トークン発行を含む）を呼べない。
 const secret=(await f.call(`staff/${f.agentId}/api-tokens`,'POST',{name:'x'})).data.secret;
 assert.equal((await f.bearer(secret,`staff/${f.agentId}/api-tokens`,'POST',{name:'y'})).res.status,401);
});

test('agent patients merge facility prefs, show last/next visits and hide sensitive fields',async t=>{
 const f=await fixture();t.after(()=>f.db.close());
 const secret=(await f.call(`staff/${f.agentId}/api-tokens`,'POST',{name:'mac-mcp'})).data.secret;
 let r=await f.mutate('facilities','POST',{name:'グループホームA',address:'北海道札幌市中央区北1条西2丁目',visitPrefs:{preferred:[{weekday:2,part:'am'}],ng:[{weekday:3,part:'pm'}],note:'水曜午後は入浴'}});assert.equal(r.res.status,200,JSON.stringify(r.data));const facilityId=r.data.id;
 r=await f.mutate('patients','POST',{number:'P1',name:'架空花子',kana:'カクウハナコ',address:'',movacalUrl:'',facilityId,handover:'秘密の申し送り',phoneContacts:[{label:'長女',phone:'090-0000-0000'}],visitFrequency:'月2回',visitPrefs:{preferred:[{weekday:1,part:'am'}],ng:[],note:''}});assert.equal(r.res.status,200,JSON.stringify(r.data));const pid=r.data.id;
 const past=addDays(dateKey(new Date()),-3),future=weekdayIn(month,1);
 for(const date of [past,future])assert.equal((await f.mutate('appointments','POST',{patientId:pid,title:'',date,startTime:'09:00',endTime:'09:30',staffIds:[f.nurseId],memo:''})).res.status,200);
 const res=await f.bearer(secret,`agent/patients?month=${month}`);assert.equal(res.res.status,200,JSON.stringify(res.data));
 const p=res.data.data.patients[0];
 assert.equal(p.name,'架空花子');assert.equal(p.residence,'施設');assert.equal(p.facility.name,'グループホームA');assert.equal(p.area,'中央区');assert.equal(p.address,'北海道札幌市中央区北1条西2丁目');assert.equal(p.addressSource,'facility');assert.equal(p.facility.address,'北海道札幌市中央区北1条西2丁目');assert.equal(p.visitFrequency,'月2回');
 assert.deepEqual(p.effectivePrefs.preferred,[{weekday:1,part:'am'}]);assert.deepEqual(p.effectivePrefs.ng,[{weekday:3,part:'pm'}]);
 assert.equal(p.lastVisit.date,past);assert.equal(p.nextAppointment.date,future);assert.equal(p.appointmentsInMonth.length,1);assert.deepEqual(p.appointmentsInMonth[0].staff,['看護師A']);
 const text=JSON.stringify(res.data);for(const hidden of ['秘密の申し送り','090-0000-0000','handover','movacalUrl','phoneContacts','location'])assert(!text.includes(hidden),hidden);
 const staff=(await f.bearer(secret,'agent/staff')).data.staff;assert(staff.some((s:any)=>s.id===f.nurseId));assert(!staff.some((s:any)=>s.id===f.agentId));
 const appts=(await f.bearer(secret,`agent/appointments?from=${month}-01&to=${nextMonth(month+'-01')}`)).data.data.appointments;assert.equal(appts.length,1);assert.equal(appts[0].patientName,'架空花子');assert.equal(appts[0].facilityName,'グループホームA');assert.equal(appts[0].address,'北海道札幌市中央区北1条西2丁目');
 // 居宅の患者は自分の住所。
 await f.mutate('patients','POST',{number:'P2',name:'居宅太郎',address:'北海道夕張郡栗山町中央2-1',movacalUrl:'',facilityId:null});
 const home=(await f.bearer(secret,`agent/patients?month=${month}`)).data.data.patients.find((x:any)=>x.number==='P2');assert.equal(home.address,'北海道夕張郡栗山町中央2-1');assert.equal(home.addressSource,'patient');assert.equal(home.facility,null);assert.equal(home.residence,'居宅');
});

test('agent plan: dry run, NG/duplicate/overlap errors, allowNg, atomic commit',async t=>{
 const f=await fixture();t.after(()=>f.db.close());
 const secret=(await f.call(`staff/${f.agentId}/api-tokens`,'POST',{name:'mac-mcp'})).data.secret;
 let r=await f.mutate('patients','POST',{number:'P1',name:'患者一',address:'東京都千代田区',movacalUrl:'',facilityId:null,visitFrequency:'月2回',visitPrefs:{preferred:[{weekday:1,part:'am'}],ng:[{weekday:3,part:'am'}],note:''}});const p1=r.data.id;
 r=await f.mutate('patients','POST',{number:'P2',name:'患者二',address:'東京都港区',movacalUrl:'',facilityId:null});const p2=r.data.id;
 const mon=weekdayIn(month,1),wed=weekdayIn(month,3),mon2=weekdayIn(month,1,1);
 const count=()=>f.db.raw.prepare("SELECT count(*) AS n FROM records WHERE kind='appointments'").get().n;
 const item=(patientId:string,date:string,startTime='09:00',endTime='09:30',extra={})=>({patientId,date,startTime,endTime,staffIds:[f.nurseId],...extra});
 // dryRun が既定。何も書かない。
 let res=await f.bearer(secret,'agent/appointments/plan','POST',{items:[item(p1,mon),item(p1,mon2)]});
 assert.equal(res.res.status,200,JSON.stringify(res.data));assert.equal(res.data.dryRun,true);assert.equal(res.data.ok,true);assert.equal(res.data.created,0);assert.equal(count(),0);
 // NG・重複・時間の重なり。
 res=await f.bearer(secret,'agent/appointments/plan','POST',{dryRun:false,items:[item(p1,wed),item(p2,mon),item(p2,mon,'13:00','13:30'),item(p1,mon,'09:15','09:45')]});
 assert.equal(res.data.ok,false);assert.equal(res.data.created,0);assert.equal(count(),0);
 assert.match(res.data.items[0].errors.join(),/NG/);assert.equal(res.data.items[1].errors.length,0);assert.match(res.data.items[2].errors.join(),/同じ日/);assert.match(res.data.items[3].errors.join(),/重なって/);
 // allowNg なら警告にとどまる。希望外は警告。エージェント自身は担当にできない。
 res=await f.bearer(secret,'agent/appointments/plan','POST',{items:[item(p1,wed,'09:00','09:30',{allowNg:true}),{...item(p2,mon2),staffIds:[f.agentId]}]});
 assert.equal(res.data.items[0].errors.length,0);assert.match(res.data.items[0].warnings.join(),/NG/);assert.match(res.data.items[1].errors.join(),/エージェント/);
 // 本登録。訪問回数（月2回）と違えば警告。
 res=await f.bearer(secret,'agent/appointments/plan','POST',{dryRun:false,items:[item(p1,mon,'09:00','09:30',{memo:'定期',mark:'往'})]});
 assert.equal(res.data.ok,true,JSON.stringify(res.data));assert.equal(res.data.created,1);assert.equal(count(),1);assert.equal(res.data.frequencyWarnings[0].count,1);
 const saved=(await f.call(`appointments/${res.data.ids[0]}`)).data.data.appointment;assert.equal(saved.memo,'定期');assert.equal(saved.mark,'往');assert.equal(saved.seriesId,null);
 assert.equal(f.db.raw.prepare("SELECT actor_id FROM audit WHERE action='POST_agent_plan'").get().actor_id,f.agentId);
 // 既存の予定と重なる担当者。
 res=await f.bearer(secret,'agent/appointments/plan','POST',{items:[item(p2,mon,'09:10','09:20')]});assert.match(res.data.items[0].errors.join(),/既存の予定/);
 // 過去日と入力不正。
 res=await f.bearer(secret,'agent/appointments/plan','POST',{items:[item(p2,addDays(dateKey(new Date()),-1))]});assert.match(res.data.items[0].errors.join(),/過去/);
 assert.equal((await f.bearer(secret,'agent/appointments/plan','POST',{items:[]})).res.status,400);
});

test('agent change: move and cancel existing visits with the same checks, atomically',async t=>{
 const f=await fixture();t.after(()=>f.db.close());
 const secret=(await f.call(`staff/${f.agentId}/api-tokens`,'POST',{name:'mac-mcp'})).data.secret;
 const p1=(await f.mutate('patients','POST',{number:'P1',name:'患者一',address:'東京都千代田区',movacalUrl:'',facilityId:null,visitFrequency:'月2回',visitPrefs:{preferred:[],ng:[{weekday:3,part:'am'}],note:''}})).data.id;
 const p2=(await f.mutate('patients','POST',{number:'P2',name:'患者二',address:'東京都港区',movacalUrl:'',facilityId:null})).data.id;
 const mon=weekdayIn(month,1),tue=weekdayIn(month,2),wed=weekdayIn(month,3),thu=weekdayIn(month,4);
 const make=async(b:any)=>{const r=await f.mutate('appointments','POST',{title:'',memo:'',staffIds:[f.nurseId],...b});assert.equal(r.res.status,200,JSON.stringify(r.data));};
 await make({patientId:p1,date:mon,startTime:'09:00',endTime:'09:30',memo:'残るメモ'});
 await make({patientId:p1,date:thu,startTime:'09:00',endTime:'09:30'});
 await make({patientId:p2,date:tue,startTime:'10:00',endTime:'10:30'});
 await make({patientId:null,title:'午後休',date:tue,startTime:'13:00',endTime:'18:00'});
 // 繰り返し予定（毎週月曜、2回）
 await make({patientId:p2,date:mon,startTime:'11:00',endTime:'11:30',recurrence:{kind:'weekly',interval:1,weekdays:[1],ordinals:[]},endDate:addDays(mon,7)});
 const appts=async()=>(await f.bearer(secret,`agent/appointments?from=${month}-01&to=${nextMonth(month+'-01')}`)).data.data.appointments as any[];
 let list=await appts();
 const a1=list.find(a=>a.patientId===p1&&a.date===mon),a1b=list.find(a=>a.patientId===p1&&a.date===thu),a2=list.find(a=>a.patientId===p2&&a.date===tue),general=list.find(a=>a.title==='午後休'),series=list.find(a=>a.patientId===p2&&a.date===mon);
 assert(a1&&a1b&&a2&&general&&series?.recurring);
 const snapshot=()=>JSON.stringify(f.db.raw.prepare("SELECT id,version,data FROM records WHERE kind='appointments' ORDER BY id").all());
 // dryRun が既定。時刻だけずらすと、自分自身とは重ならない。
 const before=snapshot();
 let res=await f.bearer(secret,'agent/appointments/change','POST',{items:[{id:a1.id,version:a1.version,startTime:'09:15',endTime:'09:45'}]});
 assert.equal(res.res.status,200,JSON.stringify(res.data));assert.equal(res.data.ok,true,JSON.stringify(res.data));assert.equal(res.data.changed,0);assert.equal(snapshot(),before);
 assert.deepEqual(res.data.items[0].from,{date:mon,startTime:'09:00',endTime:'09:30',staff:['看護師A'],marks:[]});assert.deepEqual(res.data.items[0].to,{date:mon,startTime:'09:15',endTime:'09:45',staff:['看護師A'],marks:[]});assert.equal(res.data.items[0].patientName,'患者一');
 // error が1件でもあれば何も変えない: NG、担当の重なり、同じ日の重複、一般予定、古い version、同じ予定2回。
 res=await f.bearer(secret,'agent/appointments/change','POST',{dryRun:false,items:[
  {id:a1.id,version:a1.version,date:wed},
  {id:a2.id,version:a2.version,startTime:'13:30',endTime:'14:00'},
  {id:a1b.id,version:a1b.version,date:wed,startTime:'15:00',endTime:'15:30'},
  {id:general.id,version:general.version,cancel:true},
  {id:series.id,version:series.version+1,startTime:'12:00',endTime:'12:30'},
  {id:a2.id,version:a2.version,cancel:true}]});
 assert.equal(res.data.ok,false);assert.equal(res.data.changed,0);assert.equal(snapshot(),before);
 const errs=res.data.items.map((i:any)=>i.errors.join());
 assert.match(errs[0],/NG/);assert.match(errs[1],/重なって/);assert.match(errs[2],/同じ日/);assert.match(errs[3],/一般予定/);assert.match(errs[4],/読み直して/);assert.match(errs[5],/2回/);
 // allowNg なら警告。入力の誤りは 400。
 res=await f.bearer(secret,'agent/appointments/change','POST',{items:[{id:a1.id,version:a1.version,date:wed,allowNg:true}]});assert.equal(res.data.ok,true);assert.match(res.data.items[0].warnings.join(),/NG/);
 assert.equal((await f.bearer(secret,'agent/appointments/change','POST',{items:[{id:a1.id,version:a1.version}]})).res.status,400);
 assert.equal((await f.bearer(secret,'agent/appointments/change','POST',{items:[{id:a1.id,version:a1.version,cancel:true,date:wed}]})).res.status,400);
 // 本登録: 移動（同じ日に入れ替え）、繰り返しの回の移動、取り消し。
 res=await f.bearer(secret,'agent/appointments/change','POST',{dryRun:false,items:[
  {id:a1.id,version:a1.version,date:tue,startTime:'09:00',endTime:'09:30'},
  {id:series.id,version:series.version,startTime:'14:00',endTime:'14:30'},
  {id:a1b.id,version:a1b.version,cancel:true}]});
 assert.equal(res.data.ok,true,JSON.stringify(res.data));assert.equal(res.data.changed,3);
 // 患者一は月2回 → 取り消しで1回になり、警告が出ている。
 assert.deepEqual(res.data.frequencyWarnings.map((w:any)=>[w.patientName,w.count]),[['患者一',1]]);
 const moved=(await f.call(`appointments/${a1.id}`)).data.data.appointment;assert.equal(dateKey(moved.startsAt),tue);assert.equal(moved.version,a1.version+1);assert.equal(moved.memo,'残るメモ');assert.equal(moved.patientId,p1);
 const occ=(await f.call(`appointments/${series.id}`)).data.data.appointment;assert.equal(occ.exception,true);assert(occ.seriesId);
 assert.equal((await f.call(`appointments/${a1b.id}`)).res.status,404);
 list=await appts();assert.equal(list.filter(a=>a.patientId===p2&&a.recurring).length,2);assert(list.some(a=>a.id===series.id&&a.startTime==='14:00'));
 assert.equal(f.db.raw.prepare("SELECT actor_id FROM audit WHERE action='POST_agent_change'").get().actor_id,f.agentId);
 // 過去の予定は変えられない。
 f.db.raw.prepare("UPDATE records SET starts_at=? WHERE id=?").run(new Date(Date.now()-3*86400000).toISOString(),a2.id);
 const raw=JSON.parse(f.db.raw.prepare('SELECT data FROM records WHERE id=?').get(a2.id).data);raw.startsAt=new Date(Date.now()-3*86400000).toISOString();f.db.raw.prepare('UPDATE records SET data=? WHERE id=?').run(JSON.stringify(raw),a2.id);
 res=await f.bearer(secret,'agent/appointments/change','POST',{items:[{id:a2.id,version:a2.version,cancel:true}]});assert.match(res.data.items[0].errors.join(),/過去/);
});

test('agent visit-prefs update checks version and validation',async t=>{
 const f=await fixture();t.after(()=>f.db.close());
 const secret=(await f.call(`staff/${f.agentId}/api-tokens`,'POST',{name:'mac-mcp'})).data.secret;
 const pid=(await f.mutate('patients','POST',{number:'P1',name:'患者一',address:'',movacalUrl:'',facilityId:null,handover:'保持される'})).data.id;
 const prefs={preferred:[{weekday:2,part:'pm'}],ng:[{weekday:5,part:'am'}],note:'金曜午前はデイ'};
 let res=await f.bearer(secret,`agent/patients/${pid}/visit-prefs`,'PATCH',{visitPrefs:prefs,visitFrequency:'月1回',version:1});assert.equal(res.res.status,200,JSON.stringify(res.data));assert.equal(res.data.version,2);
 const p=(await f.call('bootstrap')).data.data.patients[0];assert.deepEqual(p.visitPrefs,prefs);assert.equal(p.visitFrequency,'月1回');assert.equal(p.handover,'保持される');
 assert.equal((await f.bearer(secret,`agent/patients/${pid}/visit-prefs`,'PATCH',{visitFrequency:'月2回',version:1})).res.status,409);
 assert.equal((await f.bearer(secret,`agent/patients/${pid}/visit-prefs`,'PATCH',{visitPrefs:{preferred:[{weekday:1,part:'am'}],ng:[{weekday:1,part:'am'}],note:''},version:2})).res.status,400);
 assert.equal((await f.bearer(secret,`agent/patients/${pid}/visit-prefs`,'PATCH',{version:2})).res.status,400);
 assert.equal((await f.bearer(secret,'agent/patients/missing/visit-prefs','PATCH',{visitFrequency:'',version:1})).res.status,404);
 assert.equal(f.db.raw.prepare("SELECT actor_id FROM audit WHERE action='PATCH_patients_visit-prefs'").get().actor_id,f.agentId);
});

test('agent shifts: read with existing tokens and preview and save with a scoped token',async t=>{
 const f=await fixture();t.after(()=>f.db.close());
 const tokenPath=`staff/${f.agentId}/api-tokens`;
 const reader=(await f.call(tokenPath,'POST',{name:'reader'})).data;
 const writer=(await f.call(tokenPath,'POST',{name:'writer',canWriteShifts:true})).data;
 assert.equal(reader.token.canWriteShifts,false);
 assert.equal(writer.token.canWriteShifts,true);
 const listed=(await f.call(tokenPath)).data.tokens;
 assert.deepEqual(Object.fromEntries(listed.map((token:any)=>[token.name,token.canWriteShifts])),{reader:false,writer:true});

 const day=month+'-03',staffId=f.nurseId;
 const original={staffId,day,kind:'WORK',start:'08:00',end:'17:00',breakMinutes:60,note:'引き継ぎ',version:0};
 const remove={staffId,day:month+'-04',version:1};
 assert.equal((await f.call('shifts','POST',{month,items:[original,{...remove,kind:'OFF',version:0}],oncall:[{staffId,day,on:true}]})).res.status,200);
 assert.equal((await f.call('shifts/confirm','POST',{month})).res.status,200);
 const read=()=>f.bearer(reader.secret,`agent/shifts?month=${month}&staffId=${staffId}`);
 const before=await read();
 assert.equal(before.res.status,200);
 assert.deepEqual(before.data.staff,[{id:staffId,name:'看護師A',profession:'看護師'}]);
 assert.equal(before.data.shifts.length,2);
 assert.equal(before.data.shiftPatterns[0].code,'日');
 assert.equal(before.data.confirmed.by,f.admin.id);
 assert.deepEqual(before.data.oncall,[{staffId,day}]);
 assert.equal((await f.bearer(reader.secret,'agent/shifts?month=2026-13')).res.status,400);
 assert.equal((await f.bearer(reader.secret,`agent/shifts?month=${month}&staffId=missing`)).res.status,404);

 const change=(body:unknown,token=writer.secret)=>f.bearer(token,'agent/shifts/change','POST',body);
 const edited={...original,start:'09:00',end:'18:00',version:1};
 const newCell={staffId,day:month+'-05',kind:'PAID_LEAVE',version:0};
 const request={month,items:[edited,newCell],remove:[remove],oncall:[{staffId,day,on:false},{staffId,day:newCell.day,on:true}]};
 assert.equal((await change(request,reader.secret)).res.status,403);
 assert.equal((await change({...request,dryRun:false})).res.status,400);
 const preview=await change(request);
 assert.equal(preview.res.status,200,JSON.stringify(preview.data));
 assert.equal(preview.data.dryRun,true);
 assert.equal(preview.data.confirmed.by,f.admin.id);
 const diff=preview.data.changes.find((i:any)=>i.day===day);
 assert.equal(diff.staffName,'看護師A');
 assert.equal(diff.before.shift.start,'08:00');
 assert.equal(diff.after.shift.start,'09:00');
 assert.equal(diff.after.shift.note,'引き継ぎ');
 assert.equal(diff.before.oncall,true);
 assert.equal(diff.after.oncall,false);
 assert.equal(preview.data.changes.find((i:any)=>i.day===remove.day).after.shift,null);
 assert.deepEqual((await read()).data,before.data);
 assert.equal(f.db.raw.prepare("SELECT count(*) AS count FROM audit WHERE action='SHIFTS_CHANGED_AFTER_CONFIRM'").get().count,0);

 const save={...request,dryRun:false,previewToken:preview.data.previewToken};
 const second=(await f.call(tokenPath,'POST',{name:'second-writer',canWriteShifts:true})).data;
 assert.equal((await change(save,second.secret)).res.status,409);
 assert.equal((await change({...save,items:[{...edited,note:'別の変更'},newCell]})).res.status,409);
 assert.deepEqual((await read()).data,before.data);
 const saved=await change(save);
 assert.equal(saved.res.status,200,JSON.stringify(saved.data));
 assert.equal(saved.data.dryRun,false);
 assert.equal((await change(save)).res.status,409);
 const after=(await f.call(`shifts?month=${month}`)).data;
 assert.deepEqual(after.shifts.map((s:any)=>[s.day,s.kind,s.version]).sort(),[[day,'WORK',2],[newCell.day,'PAID_LEAVE',1]]);
 assert.deepEqual(after.oncall,[{staffId,day:newCell.day}]);
 assert.equal(f.db.raw.prepare("SELECT actor_id FROM audit WHERE action='SHIFTS_CHANGED_AFTER_CONFIRM'").get().actor_id,f.agentId);
});

test('agent shifts: invalid batches and changes after preview leave the batch unapplied',async t=>{
 const f=await fixture();t.after(()=>f.db.close());
 const {secret}=(await f.call(`staff/${f.agentId}/api-tokens`,'POST',{name:'writer',canWriteShifts:true})).data;
 const change=(body:unknown)=>f.bearer(secret,'agent/shifts/change','POST',body);
 const item={staffId:f.nurseId,day:month+'-03',kind:'LEGAL_OFF',version:0};
 const duty={staffId:f.nurseId,day:month+'-04',on:true};
 const request={month,items:[item],oncall:[duty]};
 const preview=async()=>{const result=await change(request);assert.equal(result.res.status,200,JSON.stringify(result.data));return result.data.previewToken;};
 const save=(previewToken:string)=>change({...request,dryRun:false,previewToken});
 assert.equal((await change({month,items:[item,{...item,day:month+'-32'}]})).res.status,400);
 assert.equal((await change({month,items:[item,item]})).res.status,400);
 assert.equal((await change({month,items:[item],oncall:[duty,duty]})).res.status,400);
 assert.equal((await change({month,items:[item,{...item,day:nextMonth(month+'-01')}]})).res.status,400);

 const beforeConfirmation=await preview();
 assert.equal((await f.call('shifts/confirm','POST',{month})).res.status,200);
 assert.equal((await save(beforeConfirmation)).res.status,409);
 const beforeDutyEdit=await preview();
 assert.equal((await f.call('shifts','POST',{month,oncall:[duty]})).res.status,200);
 assert.equal((await save(beforeDutyEdit)).res.status,409);
 assert.equal((await f.call('shifts','POST',{month,oncall:[{...duty,on:false}]})).res.status,200);

 const beforeRace=await preview();
 const batch=f.db.batch.bind(f.db);
 f.db.batch=async statements=>{
  f.db.batch=batch;
  f.db.raw.prepare('INSERT INTO oncall_duties(staff_id,day,created_by,created_at) VALUES(?,?,?,?)').run(duty.staffId,duty.day,f.admin.id,new Date().toISOString());
  return batch(statements);
 };
 assert.equal((await save(beforeRace)).res.status,409);
 const after=(await f.call(`shifts?month=${month}`)).data;
 assert.deepEqual(after.shifts,[]);
 assert.deepEqual(after.oncall,[{staffId:duty.staffId,day:duty.day}]);
 assert.equal(f.db.raw.prepare('SELECT count(*) AS count FROM audit WHERE actor_id=? AND action=?').get(f.agentId,'SHIFTS_CHANGED_AFTER_CONFIRM').count,0);
});

test('monthlyRange reads visit frequency labels',()=>{
 assert.deepEqual(monthlyRange('月2回'),{min:2,max:2});assert.deepEqual(monthlyRange('月２回'),{min:2,max:2});assert.deepEqual(monthlyRange('週1回'),{min:4,max:5});assert.deepEqual(monthlyRange('隔週'),{min:2,max:3});assert.equal(monthlyRange(''),null);
});

test('MCP tools map to agent API requests',()=>{
 assert.deepEqual(toolRequest('list_patients',{month:'2026-12'}),{method:'GET',path:'agent/patients?month=2026-12'});
 assert.deepEqual(toolRequest('list_staff',{}),{method:'GET',path:'agent/staff'});
 assert.deepEqual(toolRequest('list_shifts',{month:'2026-12',staffId:'a/b'}),{method:'GET',path:'agent/shifts?month=2026-12&staffId=a%2Fb'});
 assert.deepEqual(toolRequest('change_shifts',{month:'2026-12',items:[]}),{method:'POST',path:'agent/shifts/change',body:{month:'2026-12',items:[],dryRun:true}});
 assert.deepEqual(toolRequest('list_appointments',{from:'2026-12-01',to:'2027-01-01'}),{method:'GET',path:'agent/appointments?from=2026-12-01&to=2027-01-01'});
 assert.deepEqual(toolRequest('plan_appointments',{items:[]}),{method:'POST',path:'agent/appointments/plan',body:{items:[],dryRun:true}});
 assert.deepEqual(toolRequest('change_appointments',{items:[{id:'x',version:1,cancel:true}]}),{method:'POST',path:'agent/appointments/change',body:{items:[{id:'x',version:1,cancel:true}],dryRun:true}});
 assert.deepEqual(toolRequest('update_visit_prefs',{patientId:'a/b',visitFrequency:'月1回',version:3}),{method:'PATCH',path:'agent/patients/a%2Fb/visit-prefs',body:{visitFrequency:'月1回',version:3}});
});

test('limit30Warnings: warns only when the gap to the previous or next visit is over 30 days',()=>{
 assert.deepEqual(limit30Warnings('2027-01-31',['2027-01-01'],''),[]);
 assert.deepEqual(limit30Warnings('2027-02-01',['2027-01-01'],'架空薬A'),['前回の訪問（1/1）から31日空きます。30日処方制限（架空薬A）があります。']);
 assert.deepEqual(limit30Warnings('2027-01-01',['2027-02-01','2026-12-20'],''),['次回の訪問（2/1）まで31日空きます。30日処方制限があります。']);
 // 前回は直前の訪問だけを見る。同じ日は数えない。
 assert.deepEqual(limit30Warnings('2027-03-01',['2027-01-01','2027-02-10','2027-03-01'],''),[]);
 assert.deepEqual(limit30Warnings('2027-03-01',[],''),[]);
});

test('agent plan: 30-day prescription limit warns on long gaps, list_patients exposes it',async t=>{
 const f=await fixture();t.after(()=>f.db.close());
 const secret=(await f.call(`staff/${f.agentId}/api-tokens`,'POST',{name:'mac-mcp'})).data.secret;
 const limited=(await f.mutate('patients','POST',{number:'L1',name:'架空 制限',address:'東京都千代田区',movacalUrl:'',facilityId:null,limit30:true,limit30Drugs:'架空薬A'})).data.id;
 const plain=(await f.mutate('patients','POST',{number:'L2',name:'架空 通常',address:'東京都港区',movacalUrl:'',facilityId:null})).data.id;
 const first=month+'-01',item=(patientId:string,date:string)=>({patientId,date,startTime:patientId===plain?'10:00':'09:00',endTime:patientId===plain?'10:30':'09:30',staffIds:[f.nurseId]});
 let res=await f.bearer(secret,'agent/appointments/plan','POST',{items:[item(limited,first),item(limited,addDays(first,31)),item(plain,first),item(plain,addDays(first,31))]});
 assert.equal(res.res.status,200,JSON.stringify(res.data));assert.equal(res.data.ok,true,JSON.stringify(res.data.items.map((x:any)=>x.errors)));
 const w=res.data.items.map((x:any)=>x.warnings.join(''));
 assert.match(w[0],/次回の訪問.*31日空きます.*架空薬A/);assert.match(w[1],/前回の訪問.*31日空きます/);assert.equal(w[2],'');assert.equal(w[3],'');
 // 既存の予定（登録済み）とも比べる。30日ちょうどは警告しない。
 res=await f.bearer(secret,'agent/appointments/plan','POST',{dryRun:false,items:[item(limited,first)]});assert.equal(res.data.created,1,JSON.stringify(res.data));
 res=await f.bearer(secret,'agent/appointments/plan','POST',{items:[item(limited,addDays(first,30))]});assert.deepEqual(res.data.items[0].warnings,[]);
 res=await f.bearer(secret,'agent/appointments/plan','POST',{items:[item(limited,addDays(first,40))]});assert.match(res.data.items[0].warnings.join(''),/前回の訪問.*40日空きます/);
 const ps=(await f.bearer(secret,`agent/patients?month=${month}`)).data.data.patients;
 assert.equal(ps.find((x:any)=>x.number==='L1').limit30,true);assert.equal(ps.find((x:any)=>x.number==='L1').limit30Drugs,'架空薬A');assert.equal(ps.find((x:any)=>x.number==='L2').limit30,false);
});
