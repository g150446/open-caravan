// Claude Code / Codex から Open Caravan を使うためのローカル MCP サーバー（stdio）。
// この Mac の端末証明書（.p12）と API トークンで /api/agent/* を呼ぶ。患者データはこのプロセスとAIクライアントの間だけを通る。
// 設定（.env.mcp。Git 対象外）:
//   CARAVAN_URL=https://caravan.example.jp      ローカル開発なら http://127.0.0.1:3000（証明書なし）
//   CARAVAN_TOKEN=oc_...                         スタッフ画面の「APIトークン」で発行
//   CARAVAN_P12=certificates/open-caravan-mac.p12
//   CARAVAN_P12_PASSWORD_FILE=certificates/open-caravan-mac-password.txt
// 起動: node --env-file=.env.mcp scripts/mcp.ts（Node 24 以降は .ts をそのまま実行できる。tsx は不要なので、どのフォルダーからでも起動できる）
// Node の組み込みモジュールと、消せる型注釈だけを使うこと（enum などは使わない）。
import {readFileSync} from 'node:fs';
import {request as httpsRequest} from 'node:https';
import {request as httpRequest} from 'node:http';
import {createInterface} from 'node:readline';
import {resolve,dirname} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {legacyVisitMarks,visitMarks} from '../src/models.ts';

const slot={type:'object',properties:{weekday:{type:'integer',minimum:0,maximum:6,description:'0=日〜6=土'},part:{type:'string',enum:['am','pm'],description:'am=午前（12:00より前に開始）, pm=午後'}},required:['weekday','part'],additionalProperties:false};
const date={type:'string',pattern:'^\\d{4}-\\d{2}-\\d{2}$'},time={type:'string',pattern:'^\\d{2}:\\d{2}$'};
const shiftMonth={type:'string',pattern:'^\\d{4}-(0[1-9]|1[0-2])$'};
const shiftStaffId={type:'string',minLength:1,maxLength:100};
const shiftCell={staffId:shiftStaffId,day:date};
const shiftVersion={type:'integer',minimum:0,description:'list_shifts で得た version。空のセルは 0'};
const optionalShiftTime={...time,type:['string','null']};
const appointmentMarks={type:'array',items:{type:'string',enum:visitMarks},uniqueItems:true,maxItems:visitMarks.length,description:'初=初診、往=往診、注=注射予定、採=採血予定。複数指定可。訪問日の翌日（日本時間）から採は一覧に表示されない'};
export const tools=[
 {name:'list_patients',description:'有効な患者の一覧。名前、居宅／施設、施設（名前・住所）、住所（address。患者の住所がなければ施設の住所。訪問の順番や移動を考えるのに使う）、訪問回数（例: 月2回）、30日処方制限（limit30=true なら前回の訪問から30日以内に次回を入れる。limit30Drugs は該当する薬）、希望曜日とNG（曜日×午前/午後。effectivePrefs が施設の設定と合わせた実際に使う値）、前回の訪問（lastVisit）、次回の予定（nextAppointment）、指定月の予定（appointmentsInMonth）を返す。日時はすべて日本時間。effectivePrefs.note（施設と患者の備考）は曜日表で表せない条件なので、予定を組むときに必ず守り、守れない場合はユーザーに確認すること。',
  inputSchema:{type:'object',properties:{month:{type:'string',pattern:'^\\d{4}-\\d{2}$',description:'YYYY-MM。省略時は来月'}},additionalProperties:false}},
 {name:'list_staff',description:'予定の担当にできる有効なスタッフ（id, name, profession）。',inputSchema:{type:'object',properties:{},additionalProperties:false}},
 {name:'list_shifts',description:'指定月の勤務予定表。勤務、休日、法定休日、有休、オンコール当番、月の確定状態、勤務パターンを返す。staffId を省略すると有効な全スタッフが対象。shifts にないセルは未設定。日時は日本時間。',
  inputSchema:{type:'object',properties:{month:shiftMonth,staffId:shiftStaffId},required:['month'],additionalProperties:false}},
 {name:'change_shifts',description:'勤務予定表を修正する（同じ月の登録・修正・削除・当番変更を合計40件まで）。勤務予定の修正が許可されたAPIトークンが必要。items は勤務セルを上書きするため、既存の時刻・休憩・備考など残したい値も渡す。勤務は開始・終了時刻を指定。remove は勤務セルを未設定に戻し、oncall はオンコール当番の付け外し。先に dryRun=true（既定）で変更前後と確定状態を取得し、ユーザーに提示して承認を得る。同じ変更内容と previewToken を dryRun=false で送って一括保存する。競合した場合は読み直して再確認する。',
  inputSchema:{type:'object',properties:{month:shiftMonth,dryRun:{type:'boolean',default:true},previewToken:{type:'string',pattern:'^[a-f0-9]{64}$'},
   items:{type:'array',maxItems:40,items:{type:'object',properties:{...shiftCell,version:shiftVersion,kind:{type:'string',enum:['WORK','OFF','LEGAL_OFF','PAID_LEAVE']},pattern:{type:['string','null'],maxLength:10},start:optionalShiftTime,end:optionalShiftTime,breakMinutes:{type:'integer',minimum:0,maximum:600},note:{type:'string',maxLength:200}},required:['staffId','day','version','kind'],additionalProperties:false}},
   remove:{type:'array',maxItems:40,items:{type:'object',properties:{...shiftCell,version:{type:'integer',minimum:1}},required:['staffId','day','version'],additionalProperties:false}},
   oncall:{type:'array',maxItems:40,items:{type:'object',properties:{...shiftCell,on:{type:'boolean'}},required:['staffId','day','on'],additionalProperties:false}}},required:['month'],additionalProperties:false}},
 {name:'list_appointments',description:'期間内のすべての予定（患者のない一般予定も含む）。表示中のマークは marks に入る。担当者の空き時間を調べるのに使う。期間は最大62日、to は含まない。',
  inputSchema:{type:'object',properties:{from:date,to:date},required:['from','to'],additionalProperties:false}},
 {name:'plan_appointments',description:'単発の訪問予定をまとめて登録する。既定は dryRun=true（確認だけで登録しない）。NG の曜日・時間帯、同じ患者の同じ日の重複、担当者の時間の重なり、過去日は error になり、error が1件でもあれば1件も登録しない。希望外の曜日や訪問回数との差、30日処方制限（limit30）の患者で前後の訪問と30日を超えて空く予定は warning。備考（effectivePrefs.note）の条件は自動では検査しないので、自分で確かめること。必ず先に dryRun で確認し、結果をユーザーに見せて承認を得てから dryRun=false で登録すること。',
  inputSchema:{type:'object',properties:{dryRun:{type:'boolean',default:true},items:{type:'array',maxItems:300,items:{type:'object',properties:{patientId:{type:'string'},date,startTime:time,endTime:time,staffIds:{type:'array',items:{type:'string'},minItems:1,description:'先頭が担当、2人目以降が同行'},memo:{type:'string'},marks:appointmentMarks,mark:{type:'string',enum:['',...legacyVisitMarks],description:'旧形式の単一マーク。marks が指定されていれば marks を使う'},allowNg:{type:'boolean',description:'ユーザーが NG の枠への登録を明示的に認めたときだけ true'}},required:['patientId','date','startTime','endTime','staffIds'],additionalProperties:false}}},required:['items'],additionalProperties:false}},
 {name:'change_appointments',description:'登録済みの訪問予定の日付・時刻・担当・マークを変更するか、予定を取り消す（最大300件）。marks は全マークを置き換える（空配列で全解除、省略すると保持）。マークだけの変更もできる。id と version は list_patients（appointmentsInMonth / nextAppointment）か list_appointments で得た値を使い、変える項目だけ渡す（省略した項目は今のまま）。取り消しは cancel=true だけを渡す。患者につながった今日以降の予定だけが対象で、繰り返し予定はその回だけ変わる。検査は plan_appointments と同じ（NG・同じ患者の同じ日・担当者の時間の重なり・過去日は error、希望外や訪問回数との差・30日処方制限の患者で前後の訪問と30日を超えて空く予定は warning。動かす予定自身とは重ならない）。error が1件でもあれば1件も変えない。既定は dryRun=true。必ず先に dryRun で確認し、変更前（from）と変更後（to）の日時・マーク、取り消す予定を一覧でユーザーに見せて承認を得てから dryRun=false で実行すること。',
  inputSchema:{type:'object',properties:{dryRun:{type:'boolean',default:true},items:{type:'array',maxItems:300,items:{type:'object',properties:{id:{type:'string'},version:{type:'integer'},cancel:{type:'boolean',enum:[true],description:'取り消すときだけ true（日付・時刻・担当・マークは渡さない）'},date,startTime:time,endTime:time,marks:appointmentMarks,staffIds:{type:'array',items:{type:'string'},minItems:1,description:'先頭が担当、2人目以降が同行'},allowNg:{type:'boolean',description:'ユーザーが NG の枠への移動を明示的に認めたときだけ true'}},required:['id','version'],additionalProperties:false}}},required:['items'],additionalProperties:false}},
 {name:'update_visit_prefs',description:'患者の希望曜日・NG（患者自身の設定。施設の設定は変えない）や訪問回数を更新する。visitPrefs は丸ごと置き換え。曜日表で表せない条件は visitPrefs.note に書く（200文字まで）。version は list_patients で得た値（競合したら読み直す）。更新前にユーザーの承認を得ること。',
  inputSchema:{type:'object',properties:{patientId:{type:'string'},version:{type:'integer'},visitFrequency:{type:'string',maxLength:40},visitPrefs:{type:'object',properties:{preferred:{type:'array',items:slot},ng:{type:'array',items:slot},note:{type:'string',maxLength:200}},required:['preferred','ng'],additionalProperties:false}},required:['patientId','version'],additionalProperties:false}},
] as const;

type Args=Record<string,any>;
export function toolRequest(name:string,args:Args):{method:string;path:string;body?:unknown}{
 const q=(o:Record<string,string|undefined>)=>{const s=new URLSearchParams(Object.entries(o).filter(([,v])=>v!==undefined) as [string,string][]).toString();return s?'?'+s:'';};
 switch(name){
  case 'list_patients':return {method:'GET',path:'agent/patients'+q({month:args.month})};
  case 'list_staff':return {method:'GET',path:'agent/staff'};
  case 'list_shifts':return {method:'GET',path:'agent/shifts'+q({month:args.month,staffId:args.staffId})};
  case 'change_shifts':return {method:'POST',path:'agent/shifts/change',body:{...args,dryRun:args.dryRun??true}};
  case 'list_appointments':return {method:'GET',path:'agent/appointments'+q({from:args.from,to:args.to})};
  case 'plan_appointments':return {method:'POST',path:'agent/appointments/plan',body:{items:args.items,dryRun:args.dryRun??true}};
  case 'change_appointments':return {method:'POST',path:'agent/appointments/change',body:{items:args.items,dryRun:args.dryRun??true}};
  case 'update_visit_prefs':{const {patientId,...body}=args;return {method:'PATCH',path:`agent/patients/${encodeURIComponent(String(patientId))}/visit-prefs`,body};}
 }
 throw new Error('不明なツールです: '+name);
}

const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
function config(){
 const url=process.env.CARAVAN_URL,token=process.env.CARAVAN_TOKEN;
 if(!url||!token)throw new Error('CARAVAN_URL と CARAVAN_TOKEN を .env.mcp に設定してください。');
 const base=new URL(url),local=base.protocol==='http:';
 if(local&&!['127.0.0.1','localhost'].includes(base.hostname))throw new Error('http はローカル開発（127.0.0.1）だけで使えます。');
 let pfx:Buffer|undefined,passphrase:string|undefined;
 if(!local){
  if(!process.env.CARAVAN_P12)throw new Error('CARAVAN_P12（端末証明書）を設定してください。');
  pfx=readFileSync(resolve(root,process.env.CARAVAN_P12));
  passphrase=process.env.CARAVAN_P12_PASSWORD_FILE?readFileSync(resolve(root,process.env.CARAVAN_P12_PASSWORD_FILE),'utf8').trim():process.env.CARAVAN_P12_PASSWORD;
 }
 return {base,token,pfx,passphrase,local};
}
function call(cfg:ReturnType<typeof config>,req:{method:string;path:string;body?:unknown}):Promise<{status:number;data:any}>{
 const url=new URL('/api/'+req.path,cfg.base),payload=req.body===undefined?undefined:JSON.stringify(req.body);
 const options={method:req.method,headers:{Authorization:'Bearer '+cfg.token,Accept:'application/json',...(payload?{'Content-Type':'application/json','Content-Length':String(Buffer.byteLength(payload))}:{})},...(cfg.local?{}:{pfx:cfg.pfx,passphrase:cfg.passphrase})};
 return new Promise((ok,fail)=>{
  const r=(cfg.local?httpRequest:httpsRequest)(url,options,res=>{const chunks:Buffer[]=[];res.on('data',c=>chunks.push(c));res.on('end',()=>{const text=Buffer.concat(chunks).toString('utf8');let data:any=text;try{data=JSON.parse(text);}catch{}ok({status:res.statusCode??0,data});});});
  r.on('error',fail);r.setTimeout(30000,()=>r.destroy(new Error('タイムアウトしました。')));if(payload)r.write(payload);r.end();
 });
}

async function main(){
 const cfg=config();
 const send=(msg:unknown)=>process.stdout.write(JSON.stringify(msg)+'\n');
 const rl=createInterface({input:process.stdin});
 for await(const line of rl){
  if(!line.trim())continue;let msg:any;try{msg=JSON.parse(line);}catch{send({jsonrpc:'2.0',id:null,error:{code:-32700,message:'Parse error'}});continue;}
  const {id,method,params}=msg;if(id===undefined)continue; // 通知には返信しない
  try{
   if(method==='initialize')send({jsonrpc:'2.0',id,result:{protocolVersion:params?.protocolVersion??'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'open-caravan',version:'0.1.0'},instructions:'訪問診療の予定組みとスタッフの勤務予定を扱う。訪問予定の登録・移動・取り消し、希望/NGの更新、勤務予定の修正は、必ず内容をユーザーに見せて承認を得てから行う。'}});
   else if(method==='ping')send({jsonrpc:'2.0',id,result:{}});
   else if(method==='tools/list')send({jsonrpc:'2.0',id,result:{tools}});
   else if(method==='tools/call'){
    let text:string,isError=false;
    try{const r=await call(cfg,toolRequest(params?.name,params?.arguments??{}));isError=r.status>=400;text=isError?`エラー ${r.status}: ${r.data?.error??JSON.stringify(r.data)}`:JSON.stringify(r.data);}
    catch(e){isError=true;text=(e as Error).message;}
    send({jsonrpc:'2.0',id,result:{content:[{type:'text',text}],isError}});
   }
   else send({jsonrpc:'2.0',id,error:{code:-32601,message:'Method not found: '+method}});
  }catch(e){send({jsonrpc:'2.0',id,error:{code:-32603,message:(e as Error).message}});}
 }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)main().catch(e=>{console.error((e as Error).message);process.exit(1);});
