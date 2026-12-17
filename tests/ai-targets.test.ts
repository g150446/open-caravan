import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { SQLite } from '../scripts/sqlite';
import { manageAiTargets, syncAiTargets } from '../worker/ai-targets';
import { put } from '../worker/store';
import { findAiPatients } from '../src/lib/aiPhone';
import type { Actor, Env } from '../worker/types';

test('AI targets authorize, select one patient contact, and remove stale numbers', async t => {
 const db = new SQLite();
 t.after(() => db.close());
 for (const name of readdirSync('migrations').filter(name=>name.endsWith('.sql')).sort()) {
  db.raw.exec(readFileSync('migrations/'+name,'utf8'));
 }
 const secret = 'test-only-monitor-ticket-key-0123456789';
 const env:Env = {DB:db,MONITOR_TICKET_SECRET:secret,APP_ORIGIN:'https://example.com',AUTH_PEPPER:'test',SETUP_TOKEN:'test',SETUP_EXPIRES:'1'};
 const actor:Actor = {id:'staff-1',version:1,role:'STAFF',active:true,name:'Staff',login:'staff',canMonitor:true};
 const patient = {id:'patient-1',version:1,active:true,number:'001',name:'架空患者',
  phoneContacts:[{label:'自宅',phone:'011-000-0000'},{label:'携帯',phone:'+81 (90) 0000-0000'}]};
 await put(db,'patients',patient).run();
 const add = {action:'add',patientId:patient.id,phone:'09000000000'};
 await assert.rejects(manageAiTargets(env,{...actor,canMonitor:false},'GET'),{status:403});
 await assert.rejects(manageAiTargets(env,actor,'POST',{...add,phone:'08000000000'}),{status:409});
 const added = await manageAiTargets(env,actor,'POST',add);
 assert.deepEqual(added.targets,[{patientId:patient.id,name:patient.name,label:'携帯',phone:add.phone}]);
 assert.equal((await manageAiTargets(env,actor,'POST',add)).targets.length,1);
 const url = 'https://example.com/api/monitor/ai-targets-sync';
 await assert.rejects(syncAiTargets(new Request(url),env),{status:403});
 const stamp = Math.floor(Date.now()/1000);
 const signature = createHmac('sha256',secret).update('ai-targets-sync:'+stamp).digest('hex');
 const sync = () => syncAiTargets(new Request(url,{headers:{Authorization:'Bearer '+stamp+'.'+signature}}),env);
 assert.deepEqual(await sync(),{numbers:[add.phone]});
 await put(db,'patients',{...patient,version:2,phoneContacts:patient.phoneContacts.slice(0,1)}).run();
 assert.deepEqual(await sync(),{numbers:[]});
 await put(db,'patients',{...patient,version:3}).run();
 assert.deepEqual(await sync(),{numbers:[]});
 await manageAiTargets(env,actor,'POST',add);
 await put(db,'patients',{...patient,version:4,active:false}).run();
 assert.deepEqual(await sync(),{numbers:[]});
});

test('AI patient search includes patients without contact numbers and normalizes input', () => {
 const patients = [
  {id:'1',name:'山田 太郎',kana:'ヤマダタロウ',number:'001'},
  {id:'2',name:'山田 花子',kana:'ヤマダハナコ',number:'002',phoneContacts:[{phone:'0110000000'}]},
  {id:'3',name:'山田 次郎',number:'003',deleted:true},
  {id:'4',name:'佐藤 三郎',number:'004',active:false},
 ];
 assert.deepEqual(findAiPatients(patients,'山田').map(patient=>patient.id),['1','2']);
 assert.equal(findAiPatients(patients,'やまだ たろう')[0]?.id,'1');
 assert.equal(findAiPatients(patients,'山田太郎')[0]?.id,'1');
 assert.equal(findAiPatients(patients,'００４')[0]?.id,'4');
 assert.deepEqual(findAiPatients(patients,' '),[]);
});
