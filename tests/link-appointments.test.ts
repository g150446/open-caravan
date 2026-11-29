import test from 'node:test';import assert from 'node:assert/strict';import {readFileSync,readdirSync} from 'node:fs';
import {SQLite} from '../scripts/sqlite';import sourceWorker from '../worker/index';import type {Env} from '../worker/types';
import {addDays,dateKey} from '../src/lib/date';
import {nameKey,patientForTitle} from '../src/lib/patientName';
const worker=process.env.TEST_BUNDLE?(await import('../build/worker.js' as string)).default:sourceWorker;

async function fixture(){
 const db=new SQLite();for(const file of readdirSync('migrations').filter(f=>f.endsWith('.sql')).sort())db.raw.exec(readFileSync('migrations/'+file,'utf8'));
 const env:Env={MTLS_MODE:'local',DB:db,APP_ORIGIN:'http://127.0.0.1:3000',AUTH_PEPPER:'test-secret-pepper-32-bytes-long-value',SETUP_TOKEN:'test-setup-token-32-bytes-long-value',SETUP_EXPIRES:String(Date.now()+86400000)};
 let rev=0;
 const session={cookie:'',csrf:''};
 async function call(path:string,method='GET',body?:unknown,as=session){const res=await worker.fetch(new Request(env.APP_ORIGIN+'/api/'+path,{method,headers:{Origin:env.APP_ORIGIN,'Content-Type':'application/json',Cookie:as.cookie,'X-CSRF-Token':as.csrf},...(body!==undefined?{body:JSON.stringify(body)}:{})}),env);let data:any;try{data=await res.json();}catch{data=null;}return {res,data};}
 async function mutate(path:string,method:string,b:any){const r=await call(path,method,{...b,revision:rev});if(r.res.ok)rev=r.data.revision??rev;return r;}
 async function login(login:string,password:string){const r=await call('auth/login','POST',{login,password},{cookie:'',csrf:''});assert.equal(r.res.status,200,JSON.stringify(r.data));return {cookie:r.res.headers.get('set-cookie')!.split(';')[0],csrf:r.data.csrf as string,staff:r.data.staff};}
 await call('setup','POST',{token:env.SETUP_TOKEN,login:'admin',name:'管理者',password:'test-password-long-enough'});
 const a=await login('admin','test-password-long-enough');session.cookie=a.cookie;session.csrf=a.csrf;rev=1;
 return {db,env,call,mutate,login,admin:a.staff,get revision(){return rev;},set revision(v:number){rev=v;}};
}
const day=addDays(dateKey(new Date()),7);
const general=(title:string,staffId:string,startTime='09:00',extra={})=>({patientId:null,title,date:day,startTime,endTime:startTime.replace(/:00$/,':30'),staffIds:[staffId],memo:'',...extra});

test('nameKey and patientForTitle match exact names ignoring spaces and width only',()=>{
 const ps=[{id:'1',name:'佐藤 潤',active:true},{id:'2',name:'山田 花子',active:true},{id:'3',name:'山田　花子',active:true},{id:'4',name:'停止 太郎',active:false}];
 assert.equal(nameKey('佐藤　潤'),nameKey('佐藤潤'));
 assert.equal(patientForTitle('佐藤潤',ps)?.id,'1');assert.equal(patientForTitle(' 佐藤　潤 ',ps)?.id,'1');
 assert.equal(patientForTitle('山田花子',ps),null,'同姓同名はつながない');
 assert.equal(patientForTitle('停止 太郎',ps),null,'停止中の患者はつながない');
 assert.equal(patientForTitle('佐藤 潤さん',ps),null);assert.equal(patientForTitle('佐藤潤 外来',ps),null);assert.equal(patientForTitle('',ps),null);
});

test('admins list candidates and link them atomically; staff cannot',async t=>{
 const f=await fixture();t.after(()=>f.db.close());
 const p1=(await f.mutate('patients','POST',{number:'P1',name:'佐藤 潤',address:'北海道夕張郡栗山町',movacalUrl:'',facilityId:null})).data.id;
 const p2=(await f.mutate('patients','POST',{number:'P2',name:'播磨 道子',address:'',movacalUrl:'',facilityId:null})).data.id;
 await f.mutate('patients','POST',{number:'P3',name:'同名 次郎',address:'',movacalUrl:'',facilityId:null});await f.mutate('patients','POST',{number:'P4',name:'同名　次郎',address:'',movacalUrl:'',facilityId:null});
 for(const [title,time] of [['佐藤　潤','09:00'],['播磨道子','10:00'],['同名 次郎','11:00'],['佐藤 潤さん 外来','12:00'],['午後休','13:00']] as const)assert.equal((await f.mutate('appointments','POST',general(title,f.admin.id,time))).res.status,200);
 // すでにつながっている予定と、取り消した予定は出ない。
 assert.equal((await f.mutate('appointments','POST',{...general('',f.admin.id,'14:00'),patientId:p1})).res.status,200);
 const cancelled=(await f.mutate('appointments','POST',general('播磨 道子',f.admin.id,'15:00'))).data;
 let list=(await f.call(`appointments?from=${day}&to=${addDays(day,1)}`)).data.data;const c=list.find((a:any)=>a.startsAt.includes('T06:00'));
 assert.equal((await f.mutate('appointments/'+c.id,'DELETE',{version:c.version,scope:'one'})).res.status,200);void cancelled;
 let r=await f.call('appointments/link-candidates');assert.equal(r.res.status,200,JSON.stringify(r.data));
 const cands=r.data.data;assert.deepEqual(cands.map((x:any)=>x.patient.number),['P1','P2']);assert.equal(cands[0].title,'佐藤　潤');
 // 一般スタッフは使えない。
 const temp=(await f.mutate('staff','POST',{login:'nurse',name:'看護師',profession:'看護師',color:'#d6336c',role:'STAFF',active:true})).data.temporaryPassword;
 const nurse=await f.login('nurse',temp);assert.equal((await f.call('auth/password','POST',{current:temp,next:'nurse-password-long'},nurse)).res.status,200);
 assert.equal((await f.call('appointments/link-candidates','GET',undefined,nurse)).res.status,403);
 f.revision=(await f.call('changes')).data.revision;
 assert.equal((await f.call('appointments/link-patients','POST',{items:[{id:cands[0].id,version:cands[0].version}],revision:f.revision},nurse)).res.status,403);
 f.revision=(await f.call('changes')).data.revision;
 // 件名が患者に決まらない予定を混ぜると、何も変えない。
 list=(await f.call(`appointments?from=${day}&to=${addDays(day,1)}`)).data.data;const holiday=list.find((a:any)=>a.title==='午後休');
 r=await f.mutate('appointments/link-patients','POST',{items:[{id:cands[0].id,version:cands[0].version},{id:holiday.id,version:holiday.version}]});assert.equal(r.res.status,400);
 assert.equal((await f.call('appointments/link-candidates')).data.data.length,2);
 // 古い版は 409。
 r=await f.mutate('appointments/link-patients','POST',{items:[{id:cands[0].id,version:cands[0].version+1}]});assert.equal(r.res.status,409);
 r=await f.mutate('appointments/link-patients','POST',{items:cands.map((x:any)=>({id:x.id,version:x.version}))});assert.equal(r.res.status,200,JSON.stringify(r.data));assert.equal(r.data.linked,2);
 const linked=(await f.call('appointments/'+cands[0].id)).data.data.appointment;assert.equal(linked.patientId,p1);assert.equal(linked.title,'');assert.equal(linked.version,cands[0].version+1);
 assert.equal((await f.call('appointments/'+cands[1].id)).data.data.appointment.patientId,p2);
 assert.equal((await f.call('appointments/link-candidates')).data.data.length,0);
 assert.equal(f.db.raw.prepare("SELECT count(*) AS n FROM audit WHERE action='POST_appointments_link-patients'").get().n,1);
 // つないだ予定をもう一度つなごうとすると 409。
 assert.equal((await f.mutate('appointments/link-patients','POST',{items:[{id:cands[0].id,version:linked.version}]})).res.status,409);
});

test('a linked occurrence of a recurring series becomes an exception',async t=>{
 const f=await fixture();t.after(()=>f.db.close());
 const pid=(await f.mutate('patients','POST',{number:'P1',name:'繰返 一郎',address:'',movacalUrl:'',facilityId:null})).data.id;
 assert.equal((await f.mutate('appointments','POST',{...general('繰返 一郎',f.admin.id),recurrence:{kind:'weekly',interval:1,weekdays:[new Date(day+'T00:00:00Z').getUTCDay()],ordinals:[]},endDate:addDays(day,14)})).res.status,200);
 const cands=(await f.call('appointments/link-candidates')).data.data;assert.equal(cands.length,3);assert(cands[0].seriesId);
 assert.equal((await f.mutate('appointments/link-patients','POST',{items:[{id:cands[0].id,version:cands[0].version}]})).res.status,200);
 const a=(await f.call('appointments/'+cands[0].id)).data.data.appointment;assert.equal(a.patientId,pid);assert.equal(a.exception,true);
});

test('appointment CSV rows without a patient number link to the patient whose name matches the title',async t=>{
 const f=await fixture();t.after(()=>f.db.close());
 const pid=(await f.mutate('patients','POST',{number:'P1',name:'取込 花子',address:'',movacalUrl:'',facilityId:null})).data.id;
 await f.mutate('patients','POST',{number:'P2',name:'同名 三郎',address:'',movacalUrl:'',facilityId:null});await f.mutate('patients','POST',{number:'P3',name:'同名三郎',address:'',movacalUrl:'',facilityId:null});
 let r=await f.call('imports/appointments/start','POST',{revision:f.revision});assert.equal(r.res.status,200,JSON.stringify(r.data));const id=r.data.id;
 const rows=[['','取込　花子',day,'09:00','09:30','admin',''],['','同名 三郎',day,'10:00','10:30','admin',''],['','午前休',day,'11:00','12:00','admin','']];
 r=await f.call('imports/appointments/preview','POST',{id,chunk:0,rows});assert.equal(r.res.status,200,JSON.stringify(r.data));assert.equal(r.data.valid,true,JSON.stringify(r.data));
 assert.equal(r.data.rows[0].action,'追加（患者: 取込 花子）');assert.equal(r.data.rows[1].action,'追加');
 assert.equal((await f.call('imports/appointments/commit','POST',{id})).res.status,200);
 const list=(await f.call(`appointments?from=${day}&to=${addDays(day,1)}`)).data.data;
 const linked=list.find((a:any)=>a.patientId===pid);assert(linked);assert.equal(linked.title,'');
 assert.equal(list.find((a:any)=>a.title==='同名 三郎')?.patientId,null);assert.equal(list.find((a:any)=>a.title==='午前休')?.patientId,null);
});
