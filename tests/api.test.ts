import test from 'node:test';import assert from 'node:assert/strict';import {readFileSync,readdirSync} from 'node:fs';
import {SQLite} from '../scripts/sqlite';import sourceWorker from '../worker/index';
const worker=process.env.TEST_BUNDLE?(await import('../build/worker.js' as string)).default:sourceWorker;import type {Env} from '../worker/types';
import {dateKey,weekStart,addDays} from '../src/lib/date';
import {encodeCsv,readImportRows} from '../src/lib/csv';
function fixture(){const db=new SQLite();for(const file of readdirSync('migrations').filter(f=>f.endsWith('.sql')).sort())db.raw.exec(readFileSync('migrations/'+file,'utf8'));const env:Env={MTLS_MODE:'local',DB:db,APP_ORIGIN:'http://127.0.0.1:3000',AUTH_PEPPER:'test-secret-pepper-32-bytes-long-value',SETUP_TOKEN:'test-setup-token-32-bytes-long-value',SETUP_EXPIRES:String(Date.now()+86400000)};let cookie='',csrf='',rev=0;
 async function call(path:string,method='GET',body?:unknown,extra:Record<string,string>={}){const res=await worker.fetch(new Request(env.APP_ORIGIN+'/api/'+path,{method,headers:{Origin:env.APP_ORIGIN,'Content-Type':'application/json',Cookie:cookie,'X-CSRF-Token':csrf,...extra},...(body!==undefined?{body:JSON.stringify(body)}:{})}),env);let data:any;try{data=await res.json();}catch{data=null;}return {res,data};}
 async function initialize(){let r=await call('setup','POST',{token:env.SETUP_TOKEN,login:'admin',name:'テスト管理者',password:'test-password-long-enough'});assert.equal(r.res.status,200,JSON.stringify(r.data));r=await call('auth/login','POST',{login:'admin',password:'test-password-long-enough'});assert.equal(r.res.status,200);cookie=r.res.headers.get('set-cookie')!.split(';')[0];csrf=r.data.csrf;rev=1;return r.data.staff;}
 async function mutate(path:string,method:string,b:any){const r=await call(path,method,{...b,revision:rev});if(r.res.ok)rev=r.data.revision??rev;return r;}
 return {db,env,call,initialize,mutate,get revision(){return rev;}};}
test('setup secrets, expiry and re-use; session and CSRF enforcement',async()=>{const f=fixture();assert.equal((await f.call('bootstrap')).res.status,401);assert.equal((await f.call('setup','POST',{token:'bad'})).res.status,403);const admin=await f.initialize();assert.equal((await f.call('setup','POST',{token:f.env.SETUP_TOKEN})).res.status,409);assert.equal((await f.call('facilities','POST',{name:'test',address:'',revision:1},{'X-CSRF-Token':'bad'})).res.status,403);assert.equal((await f.call('facilities','POST',{name:'test',address:'',revision:1},{Origin:'https://evil.example'})).res.status,403);const bootstrap=await f.call('bootstrap');assert(!('passwordHash' in bootstrap.data.data.staff[0]));assert.equal(admin.role,'ADMIN');f.db.close();});
test('expired initial setup cannot create an administrator',async()=>{const f=fixture();f.env.SETUP_EXPIRES='1';assert.equal((await f.call('setup','POST',{token:f.env.SETUP_TOKEN,login:'admin',name:'admin',password:'test-password-long-enough'})).res.status,403);assert.equal(f.db.raw.prepare('SELECT initialized FROM meta').get().initialized,0);f.db.close();});
test('shared appointments, memo isolation, optimistic conflicts and atomic rollback',async()=>{const f=fixture();const admin=await f.initialize();assert.equal((await f.mutate('patients','POST',{number:'TEST001',name:'架空患者',address:'東京都千代田区',movacalUrl:'',facilityId:null,handover:'患者共通メモ'})).res.status,200);let b=(await f.call('bootstrap')).data.data;const p=b.patients[0];const monday=weekStart(dateKey(new Date()));const day=addDays(monday,7);const input={patientId:p.id,title:'',date:day,startTime:'09:00',endTime:'09:30',staffIds:[admin.id],memo:'初回メモ',recurrence:{kind:'weekly',interval:2,weekdays:[1],ordinals:[]},endDate:addDays(day,28)};
 let r=await f.mutate('appointments','POST',input);assert.equal(r.res.status,200,JSON.stringify(r.data));let a=(await f.call(`appointments?from=${day}&to=${addDays(day,35)}`)).data.data;assert.equal(a.length,3);assert.equal(a[0].memo,'初回メモ');assert.equal(a[1].memo,'');
 const stale=f.revision;r=await f.mutate('appointments/'+a[0].id+'/memo','PATCH',{memo:'更新メモ',version:a[0].version});assert.equal(r.res.status,200);
 r=await f.call('appointments/'+a[1].id+'/memo','PATCH',{memo:'競合メモ',version:a[1].version,revision:stale});assert.equal(r.res.status,409);assert.equal((await f.call('appointments/'+a[1].id)).data.data.appointment.memo,'');
 a=(await f.call(`appointments?from=${day}&to=${addDays(day,35)}`)).data.data;
 r=await f.mutate('appointments/'+a[0].id+'/copy-memo','POST',{targetId:a[1].id,sourceVersion:a[0].version,targetVersion:a[1].version,overwrite:false});assert.equal(r.res.status,200);assert.equal((await f.call('appointments/'+a[1].id)).data.data.appointment.memo,'更新メモ');
 r=await f.mutate('appointments/'+a[2].id,'PATCH',{...input,recurrence:null,date:addDays(day,28),startTime:'10:00',endTime:'10:30',memo:'個別変更',version:a[2].version,scope:'one'});assert.equal(r.res.status,200);
 a=(await f.call(`appointments?from=${day}&to=${addDays(day,35)}`)).data.data;
 r=await f.mutate('appointments/'+a[0].id,'PATCH',{...input,startTime:'11:00',endTime:'11:30',memo:a[0].memo,version:a[0].version,scope:'future'});assert.equal(r.res.status,200,JSON.stringify(r.data));a=(await f.call(`appointments?from=${day}&to=${addDays(day,35)}`)).data.data;assert.equal(a.find((x:any)=>x.exception).memo,'個別変更');assert.equal(a.find((x:any)=>x.memo==='更新メモ'&&x.id!==a[0].id)?.memo,'更新メモ');
 const before=f.revision;r=await f.mutate('patients','POST',{number:'TEST001',name:'duplicate',address:'',movacalUrl:'',facilityId:null});assert.equal(r.res.status,409);assert.equal((await f.call('changes')).data.revision,before);f.db.close();});
test('CSV preview chunks reject duplicates and commit atomically',async()=>{const f=fixture();await f.initialize();let r=await f.call('imports/patients/start','POST',{revision:f.revision});const id=r.data.id;const row=['C001','架空一郎','','東京都','','','メモ'];r=await f.call('imports/patients/preview','POST',{id,chunk:0,rows:[row,row]});assert.equal(r.res.status,200);assert.equal(r.data.valid,false);assert.equal((await f.call('imports/patients/commit','POST',{id})).res.status,400);assert.equal((await f.call('bootstrap')).data.data.patients.length,0);
 r=await f.call('imports/patients/start','POST',{revision:f.revision});const good=r.data.id;await f.call('imports/patients/preview','POST',{id:good,chunk:0,rows:[row]});assert.equal((await f.call('imports/patients/commit','POST',{id:good})).res.status,200);assert.equal((await f.call('bootstrap')).data.data.patients.length,1);assert.equal((await f.call('imports/patients/commit','POST',{id:good})).res.status,404);f.db.close();});
test('DB-backed login throttling survives requests and unknown IDs',async()=>{const f=fixture();await f.initialize();for(let i=0;i<10;i++)assert.equal((await f.call('auth/login','POST',{login:'missing',password:'wrong'})).res.status,401);assert.equal((await f.call('auth/login','POST',{login:'missing',password:'wrong'})).res.status,429);f.db.close();});

test('initial runtime check validates secret without creating accounts',async()=>{const f=fixture();assert.equal((await f.call('setup/check','POST',{token:'bad'})).res.status,403);assert.equal((await f.call('setup/check','POST',{token:f.env.SETUP_TOKEN})).res.status,200);assert.equal(f.db.raw.prepare('SELECT COUNT(*) AS n FROM records').get()!.n,0);await f.initialize();assert.equal((await f.call('setup/check','POST',{token:f.env.SETUP_TOKEN})).res.status,409);f.db.close();});

test('database usage reports size and configured limits to administrators',async t=>{
 const f=fixture();
 t.after(()=>f.db.close());
 assert.equal((await f.call('database-usage')).res.status,401);
 await f.initialize();
 const initial=await f.call('database-usage');
 assert.equal(initial.res.status,200);
 assert.equal(initial.res.headers.get('cache-control'),'no-store');
 assert(initial.data.sizeBytes>0);
 assert.equal(initial.data.limitBytes,null);
 assert(Number.isFinite(Date.parse(initial.data.checkedAt)));
 f.env.D1_PLAN='free';
 assert.equal((await f.call('database-usage')).data.limitBytes,500_000_000);
 f.env.D1_PLAN='paid';
 assert.equal((await f.call('database-usage')).data.limitBytes,10_000_000_000);
 assert.equal((await f.call('changes')).data.revision,f.revision);
 const prepare=f.db.prepare.bind(f.db);
 f.db.prepare=sql=>{
  const statement=prepare(sql);
  if(sql==='SELECT 1')statement.run=async()=>({meta:{changes:0}});
  return statement;
 };
 assert.equal((await f.call('database-usage')).res.status,503);
 assert.equal((await f.call('bootstrap')).res.status,200);
});

test('patient phone contacts persist through edits and the existing CSV format',async t=>{
 const f=fixture();
 t.after(()=>f.db.close());
 await f.initialize();
 const input={number:'CONTACT01',name:'架空患者',address:'',movacalUrl:'',facilityId:null};
 const visitPrefs={preferred:[{weekday:1,part:'am'}],ng:[{weekday:1,part:'pm'}],note:''};
 const phoneContacts=[{label:'本人・携帯',phone:'０９０－００００－００００'},{label:'家族',phone:'+81 (11) 000-0000'}];
 const expected=[{...phoneContacts[0],phone:'090-0000-0000'},phoneContacts[1]];
 const saved=await f.mutate('patients','POST',{...input,phoneContacts,visitPrefs});
 assert.equal(saved.res.status,200);
 const readPatient=async()=>(await f.call('bootstrap')).data.data.patients[0];
 const patientPath='patients/'+saved.data.id;
 let patient=await readPatient();
 assert.deepEqual(patient.phoneContacts,expected);
 assert.deepEqual(patient.visitPrefs,visitPrefs);
 assert.equal((await f.mutate(patientPath,'PATCH',{...input,version:patient.version})).res.status,200);
 const csv=await f.call('imports/patients/start','POST',{revision:f.revision});
 const id=csv.data.id;
 const preview=await f.call('imports/patients/preview','POST',{id,chunk:0,rows:[[input.number,'架空患者 更新','','','','','']]});
 assert.equal(preview.data.valid,true);
 const commit=await f.call('imports/patients/commit','POST',{id});
 assert.equal(commit.res.status,200);
 patient=await readPatient();
 assert.deepEqual(patient.phoneContacts,expected);
 assert.deepEqual(patient.visitPrefs,visitPrefs);
 const update={...input,version:patient.version,revision:(await f.call('changes')).data.revision};
 assert.equal((await f.call(patientPath,'PATCH',{...update,phoneContacts:[{label:'本人',phone:'---'}]})).res.status,400);
 assert.equal((await f.call(patientPath,'PATCH',{...update,phoneContacts:[]})).res.status,200);
 assert.deepEqual((await readPatient()).phoneContacts,[]);
});

test('patient visit frequency persists, legacy defaults and CSV updates preserve it',async()=>{
 const f=fixture();await f.initialize();const input={number:'FREQ001',name:'架空患者',kana:'',address:'',movacalUrl:'',handover:'',facilityId:null,visitFrequency:'月1回'};
 assert.equal((await f.mutate('patients','POST',input)).res.status,200);
 let p=(await f.call('bootstrap')).data.data.patients[0];assert.equal(p.visitFrequency,'月1回');assert.equal(p.facilityId,null);
 assert.equal((await f.mutate('patients/'+p.id,'PATCH',{...input,version:p.version,visitFrequency:'月2回'})).res.status,200);
 p=(await f.call('bootstrap')).data.data.patients[0];const {visitFrequency,...legacyInput}=input;assert.equal((await f.mutate('patients/'+p.id,'PATCH',{...legacyInput,version:p.version})).res.status,200);assert.equal((await f.call('bootstrap')).data.data.patients[0].visitFrequency,'月2回');
 let r=await f.call('imports/patients/start','POST',{revision:f.revision});const id=r.data.id;
 await f.call('imports/patients/preview','POST',{id,chunk:0,rows:[['FREQ001','架空患者','','','','','']]});
 assert.equal((await f.call('imports/patients/commit','POST',{id})).res.status,200);p=(await f.call('bootstrap')).data.data.patients[0];assert.equal(p.visitFrequency,'月2回');
 const rev=(await f.call('changes')).data.revision;assert.equal((await f.call('patients','POST',{...input,number:'TOOLONG',visitFrequency:'x'.repeat(41),revision:rev})).res.status,400);
 assert.equal((await f.call('patients','POST',{number:'LEGACY',name:'架空',address:'',movacalUrl:'',facilityId:null,revision:rev})).res.status,200);
 assert.equal((await f.call('bootstrap')).data.data.patients.find((x:any)=>x.number==='LEGACY').visitFrequency,'');f.db.close();
});
test('patient bank transfer status persists, defaults to not submitted and survives legacy saves and CSV updates',async()=>{
 const f=fixture();await f.initialize();const input={number:'BANK001',name:'架空患者',kana:'',address:'',movacalUrl:'',handover:'',facilityId:null};
 assert.equal((await f.mutate('patients','POST',input)).res.status,200);
 let p=(await f.call('bootstrap')).data.data.patients[0];assert.equal(p.bankTransfer,'NOT_SUBMITTED');
 assert.equal((await f.mutate('patients/'+p.id,'PATCH',{...input,version:p.version,bankTransfer:'IN_PROGRESS'})).res.status,200);
 p=(await f.call('bootstrap')).data.data.patients[0];assert.equal(p.bankTransfer,'IN_PROGRESS');
 assert.equal((await f.mutate('patients/'+p.id,'PATCH',{...input,version:p.version,bankTransfer:'NOT_APPLICABLE'})).res.status,200);p=(await f.call('bootstrap')).data.data.patients[0];assert.equal(p.bankTransfer,'NOT_APPLICABLE');
 assert.equal((await f.mutate('patients/'+p.id,'PATCH',{...input,version:p.version,bankTransfer:'IN_PROGRESS'})).res.status,200);p=(await f.call('bootstrap')).data.data.patients[0];
 assert.equal((await f.mutate('patients/'+p.id,'PATCH',{...input,version:p.version})).res.status,200);assert.equal((await f.call('bootstrap')).data.data.patients[0].bankTransfer,'IN_PROGRESS');
 const r=await f.call('imports/patients/start','POST',{revision:f.revision});const id=r.data.id;
 await f.call('imports/patients/preview','POST',{id,chunk:0,rows:[['BANK001','架空患者','','','','','']]});
 assert.equal((await f.call('imports/patients/commit','POST',{id})).res.status,200);assert.equal((await f.call('bootstrap')).data.data.patients[0].bankTransfer,'IN_PROGRESS');
 p=(await f.call('bootstrap')).data.data.patients[0];const rev=(await f.call('changes')).data.revision;assert.equal((await f.call('patients/'+p.id,'PATCH',{...input,version:p.version,bankTransfer:'DONE',revision:rev})).res.status,400);f.db.close();
});
test('facility display color is saved, validated and returned by bootstrap',async()=>{const f=fixture();await f.initialize();let r=await f.mutate('facilities','POST',{name:'色テスト施設',address:'',color:'#1f6feb'});assert.equal(r.res.status,200,JSON.stringify(r.data));const id=r.data.id;let b=(await f.call('bootstrap')).data.data;let fac=b.facilities.find((x:any)=>x.id===id);assert.equal(fac.color,'#1f6feb');r=await f.mutate('facilities/'+id,'PATCH',{name:'色テスト施設',address:'',color:'#d6336c',version:fac.version});assert.equal(r.res.status,200,JSON.stringify(r.data));b=(await f.call('bootstrap')).data.data;assert.equal(b.facilities.find((x:any)=>x.id===id).color,'#d6336c');r=await f.mutate('facilities','POST',{name:'不正色',address:'',color:'red'});assert.equal(r.res.status,400);f.db.close();});
test('visit marks are saved on the chosen occurrence only and validated',async()=>{const f=fixture();const admin=await f.initialize();await f.mutate('patients','POST',{number:'M001',name:'マーク患者',address:'',movacalUrl:'',facilityId:null,handover:''});let b=(await f.call('bootstrap')).data.data;const p=b.patients[0];const day=addDays(weekStart(dateKey(new Date())),7);
let r=await f.mutate('appointments','POST',{patientId:p.id,title:'',date:day,startTime:'09:00',endTime:'09:30',staffIds:[admin.id],memo:'',mark:'初',recurrence:{kind:'weekly',interval:1,weekdays:[1],ordinals:[]},endDate:addDays(day,14)});assert.equal(r.res.status,200,JSON.stringify(r.data));
let a=(await f.call(`appointments?from=${day}&to=${addDays(day,21)}`)).data.data;a=a.filter((x:any)=>!x.cancelled).sort((x:any,y:any)=>x.startsAt.localeCompare(y.startsAt));assert.deepEqual(a.map((x:any)=>x.mark),['初','','']);
r=await f.mutate('appointments/'+a[1].id,'PATCH',{patientId:p.id,title:'',date:addDays(day,7),startTime:'09:00',endTime:'09:30',staffIds:[admin.id],memo:'',mark:'注',version:a[1].version});assert.equal(r.res.status,200,JSON.stringify(r.data));a=(await f.call(`appointments?from=${day}&to=${addDays(day,21)}`)).data.data.filter((x:any)=>!x.cancelled).sort((x:any,y:any)=>x.startsAt.localeCompare(y.startsAt));assert.deepEqual(a.map((x:any)=>x.mark),['初','注','']);
r=await f.mutate('appointments','POST',{patientId:p.id,title:'',date:day,startTime:'10:00',endTime:'10:30',staffIds:[admin.id],memo:'',mark:'X'});assert.equal(r.res.status,400);f.db.close();});
test('multiple marks are saved per occurrence and old edits preserve the other marks',async t=>{
 const f=fixture();t.after(()=>f.db.close());const admin=await f.initialize();
 const patient=await f.mutate('patients','POST',{number:'MULTI',name:'マーク患者',address:'',movacalUrl:'',facilityId:null});
 const date=addDays(weekStart(dateKey(new Date())),7);
 const input={patientId:patient.data.id,title:'',date,startTime:'09:00',endTime:'09:30',staffIds:[admin.id],memo:''};
 const repeat={recurrence:{kind:'weekly',interval:1,weekdays:[1],ordinals:[]},endDate:addDays(date,14)};
 const appointments=async()=>(await f.call(`appointments?from=${date}&to=${addDays(date,21)}`)).data.data;
 const patch=async(a:any,changes:object)=>f.mutate('appointments/'+a.id,'PATCH',{...input,date:dateKey(a.startsAt),version:a.version,...changes});
 const created=await f.mutate('appointments','POST',{...input,...repeat,marks:['初','往','注','採']});
 assert.equal(created.res.status,200,JSON.stringify(created.data));
 let [first,second,third]=await appointments();
 assert.deepEqual([first.marks,second.marks,third.marks],[['初','往','注','採'],[],[]]);
 // Simulate a record from before the marks array existed.
 f.db.raw.prepare("UPDATE records SET data=json_set(json_remove(data,'$.marks'),'$.mark','往') WHERE id=?").run(second.id);
 [first,second,third]=await appointments();
 assert.equal(second.mark,'往');assert.equal(second.marks,undefined);
 assert.equal((await patch(second,{marks:['往','採']})).res.status,200);
 assert.equal((await patch(first,{mark:'注'})).res.status,200);
 [first,second,third]=await appointments();
 assert.equal(first.mark,'注');assert.deepEqual(first.marks,['注','往','採']);
 assert.equal(second.exception,false);assert.deepEqual(second.marks,['往','採']);
 assert.equal((await patch(first,{...repeat,scope:'future',marks:['往'],startTime:'10:00',endTime:'10:30'})).res.status,200);
 [first,second,third]=await appointments();
 assert.deepEqual([first.marks,second.marks,third.marks],[['往'],['往','採'],[]]);
 // If rebuilding the series removes the edited visit, keep marks on the surviving visits.
 assert.equal((await patch(first,{...repeat,date:addDays(date,7),scope:'future',marks:['初','注'],startTime:'10:00',endTime:'10:30'})).res.status,200);
 [second,third]=await appointments();
 assert.deepEqual([second.marks,third.marks],[['往','採'],[]]);
 assert.equal((await patch(second,{marks:[],startTime:'10:00',endTime:'10:30'})).res.status,200);
 assert.deepEqual((await appointments())[0].marks,[]);
 assert.equal((await f.mutate('appointments','POST',{...input,marks:['採','採']})).res.status,400);
 assert.equal((await f.mutate('appointments','POST',{...input,patientId:null,title:'院内会議',marks:['採']})).res.status,400);
});
test('visit preferences and pharmacies are saved on patients and facilities',async()=>{const f=fixture();await f.initialize();
 let r=await f.mutate('pharmacies','POST',{name:'みどり薬局',address:'札幌市中央区1-1',phone:'011-123-4567',fax:'011-123-4568',openDays:[1,2,3,4,5,6],holidayClosed:true,hours:'平日 9:00〜18:00'});assert.equal(r.res.status,200,JSON.stringify(r.data));const pharmacyId=r.data.id;
 assert.equal((await f.mutate('pharmacies','POST',{name:'英字FAX',fax:'abc'})).res.status,400);
 assert.equal((await f.mutate('pharmacies','POST',{name:'営業日不正',openDays:[7]})).res.status,400);
 const prefs={preferred:[{weekday:1,part:'am'}],ng:[{weekday:3,part:'pm'}],note:'入浴日'};
 r=await f.mutate('facilities','POST',{name:'ホームA',address:'',visitPrefs:{preferred:[],ng:[{weekday:5,part:'am'}],note:''},pharmacyId});assert.equal(r.res.status,200,JSON.stringify(r.data));const facilityId=r.data.id;
 assert.equal((await f.mutate('facilities','POST',{name:'ホームB',address:'',pharmacyId:'missing'})).res.status,400);
 assert.equal((await f.mutate('facilities','POST',{name:'ホームC',address:'',visitPrefs:{preferred:[{weekday:7,part:'am'}],ng:[],note:''}})).res.status,400);
 assert.equal((await f.mutate('facilities','POST',{name:'ホームD',address:'',visitPrefs:{preferred:[{weekday:2,part:'am'}],ng:[{weekday:2,part:'am'}],note:''}})).res.status,400);
 r=await f.mutate('patients','POST',{number:'P1',name:'架空患者',address:'',movacalUrl:'',facilityId,handover:'',visitPrefs:prefs,pharmacyId});assert.equal(r.res.status,200,JSON.stringify(r.data));const patientId=r.data.id;
 let b=(await f.call('bootstrap')).data.data;assert.equal(b.pharmacies.length,1);assert.equal(b.pharmacies[0].fax,'011-123-4568');assert.deepEqual(b.pharmacies[0].openDays,[1,2,3,4,5,6]);
 let p=b.patients.find((x:any)=>x.id===patientId);assert.deepEqual(p.visitPrefs,prefs);assert.equal(p.pharmacyId,pharmacyId);
 assert.deepEqual(b.facilities.find((x:any)=>x.id===facilityId).visitPrefs.ng,[{weekday:5,part:'am'}]);
 // 古い画面のように visitPrefs と pharmacyId を送らない更新では、今の値を保つ。
 r=await f.mutate('patients/'+patientId,'PATCH',{number:'P1',name:'架空患者（改名）',address:'',movacalUrl:'',facilityId,handover:'',version:p.version});assert.equal(r.res.status,200,JSON.stringify(r.data));
 b=(await f.call('bootstrap')).data.data;p=b.patients.find((x:any)=>x.id===patientId);assert.deepEqual(p.visitPrefs,prefs);assert.equal(p.pharmacyId,pharmacyId);
 // 明示的に null を送れば薬局を外せる。
 r=await f.mutate('patients/'+patientId,'PATCH',{...p,pharmacyId:null});assert.equal(r.res.status,200);assert.equal((await f.call('bootstrap')).data.data.patients.find((x:any)=>x.id===patientId).pharmacyId,null);
 const ph=b.pharmacies[0];r=await f.mutate('pharmacies/'+ph.id,'PATCH',{...ph,hours:'平日 9:00〜19:00'});assert.equal(r.res.status,200);assert.equal((await f.call('bootstrap')).data.data.pharmacies[0].hours,'平日 9:00〜19:00');
 f.db.close();});

test('organization CSV keeps kana and patient links survive older editing and import paths',async()=>{
 const f=fixture();
 try{
  await f.initialize();
  const rows=[
   ['施設','架空ホーム','かくうほーむ','架空市1','011-000-0001',''],
   ['薬局','架空薬局','ｶｸｳﾔｯｷｮｸ','架空市2','011-000-0002',''],
   ['訪問看護ステーション','架空看護','かくうかんご','架空市3','011-000-0003',''],
   ['居宅介護支援事業所','架空支援','かくうしえん','架空市4','011-000-0004',''],
  ];
  const raw=encodeCsv([
   ['施設名','施設名カナ','タイプ','住所','tel','fax','ログインPW','メモ'],
   ['架空ホーム','かくうほーむ','2','架空市1','011-000-0001','','sample-password','sample-private-note'],
  ]);
  assert.deepEqual(readImportRows(raw,'organizations'),[rows[0]]);
  const start=await f.mutate('imports/organizations/start','POST',{});
  const {id}=start.data;
  const first=await f.call('imports/organizations/preview','POST',{id,chunk:0,rows});
  assert.equal(first.data.valid,true);
  const duplicate=await f.call('imports/organizations/preview','POST',{id,chunk:1,rows:[
   ['薬局','架空薬局','カクウヤッキョク','北海道架空市2','011-000-0002',''],
  ]});
  assert.equal(duplicate.data.valid,true);
  assert.equal(duplicate.data.rows[0].action,'登録済み');
  assert.equal((await f.call('imports/organizations/commit','POST',{id})).res.status,200);
  const read=async()=>(await f.call('bootstrap')).data;
  let {data,revision}=await read();
  assert.equal(data.facilities[0].phone,'011-000-0001');
  assert.equal(data.pharmacies.length,1);
  assert.equal(data.pharmacies[0].kana,'カクウヤッキョク');
  assert.deepEqual(data.pharmacies[0].openDays,[]);
  const nursingStationId=data.nursingStations[0].id;
  const careSupportOfficeId=data.careSupportOffices[0].id;
  const core={number:'LINK01',name:'架空患者',address:'',movacalUrl:'',facilityId:data.facilities[0].id};
  const links={pharmacyId:data.pharmacies[0].id,nursingStationId,careSupportOfficeId};
  const wrong=await f.call('patients','POST',{...core,...links,nursingStationId:careSupportOfficeId,revision});
  assert.equal(wrong.res.status,400);
  const created=await f.call('patients','POST',{...core,...links,revision});
  assert.equal(created.res.status,200);
  const patientPath='patients/'+created.data.id;
  const legacy=await f.call(patientPath,'PATCH',{...core,version:1,revision:created.data.revision});
  assert.equal(legacy.res.status,200);
  const update=await f.call('imports/patients/start','POST',{revision:legacy.data.revision});
  assert.equal((await f.call('imports/patients/preview','POST',{id:update.data.id,chunk:0,rows:[['LINK01','架空患者','','','架空ホーム','','']]})).data.valid,true);
  assert.equal((await f.call('imports/patients/commit','POST',{id:update.data.id})).res.status,200);
  ({data,revision}=await read());
  for(const [key,value] of Object.entries(links))assert.equal(data.patients[0][key],value);
  assert.equal((await f.call(patientPath,'PATCH',{...core,nursingStationId:null,version:data.patients[0].version,revision})).res.status,200);
  assert.equal((await read()).data.patients[0].nursingStationId,null);
 }finally{f.db.close();}
});
test('next visits return each patient\'s first appointment after the given day',async()=>{const f=fixture();const admin=await f.initialize();await f.mutate('patients','POST',{number:'N001',name:'次回患者',address:'',movacalUrl:'',facilityId:null,handover:''});const p=(await f.call('bootstrap')).data.data.patients[0];const day=addDays(weekStart(dateKey(new Date())),7);
 const r=await f.mutate('appointments','POST',{patientId:p.id,title:'',date:day,startTime:'09:00',endTime:'09:30',staffIds:[admin.id],memo:'',recurrence:{kind:'weekly',interval:1,weekdays:[1],ordinals:[]},endDate:addDays(day,14)});assert.equal(r.res.status,200,JSON.stringify(r.data));
 let n=await f.call(`appointments/next-visits?after=${day}&patients=${p.id},missing`);assert.equal(n.res.status,200,JSON.stringify(n.data));assert.deepEqual(Object.keys(n.data.data),[p.id]);assert.equal(dateKey(n.data.data[p.id]),addDays(day,7));
 n=await f.call(`appointments/next-visits?after=${addDays(day,14)}&patients=${p.id}`);assert.deepEqual(n.data.data,{});
 assert.equal((await f.call(`appointments/next-visits?after=bad&patients=${p.id}`)).res.status,400);
});

test('patient 30-day prescription limit persists and survives legacy saves and CSV updates',async()=>{
 const f=fixture();await f.initialize();const input={number:'LIM001',name:'架空患者',kana:'',address:'',movacalUrl:'',handover:'',facilityId:null};
 assert.equal((await f.mutate('patients','POST',input)).res.status,200);
 let p=(await f.call('bootstrap')).data.data.patients[0];assert.equal(p.limit30,false);assert.equal(p.limit30Drugs,'');
 assert.equal((await f.mutate('patients/'+p.id,'PATCH',{...input,version:p.version,limit30:true,limit30Drugs:' 架空薬A '})).res.status,200);
 p=(await f.call('bootstrap')).data.data.patients[0];assert.equal(p.limit30,true);assert.equal(p.limit30Drugs,'架空薬A');
 // 項目を送らない古い画面からの保存では残る。
 assert.equal((await f.mutate('patients/'+p.id,'PATCH',{...input,version:p.version})).res.status,200);p=(await f.call('bootstrap')).data.data.patients[0];assert.equal(p.limit30,true);assert.equal(p.limit30Drugs,'架空薬A');
 const r=await f.call('imports/patients/start','POST',{revision:f.revision});const id=r.data.id;
 await f.call('imports/patients/preview','POST',{id,chunk:0,rows:[['LIM001','架空患者','','','','','']]});
 assert.equal((await f.call('imports/patients/commit','POST',{id})).res.status,200);p=(await f.call('bootstrap')).data.data.patients[0];assert.equal(p.limit30,true);assert.equal(p.limit30Drugs,'架空薬A');
 const rev=(await f.call('changes')).data.revision;assert.equal((await f.call('patients/'+p.id,'PATCH',{...input,version:p.version,limit30Drugs:'x'.repeat(201),revision:rev})).res.status,400);
 assert.equal((await f.call('patients/'+p.id,'PATCH',{...input,version:p.version,limit30:false,revision:rev})).res.status,200);assert.equal((await f.call('bootstrap')).data.data.patients[0].limit30,false);f.db.close();
});
