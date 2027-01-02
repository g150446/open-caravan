import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { SQLite } from '../scripts/sqlite';
import worker from '../worker/index';
import { checkVoiceHealth } from '../worker/voice-health';
import type { Env } from '../worker/types';

const secret = 'test-only-monitor-ticket-key-0123456789';
const MINUTE = 60000;

function fixture(extra: Partial<Env> = {}) {
 const db = new SQLite();
 for (const name of readdirSync('migrations').filter(name=>name.endsWith('.sql')).sort()) db.raw.exec(readFileSync('migrations/'+name,'utf8'));
 const env:Env = {MTLS_MODE:'local',DB:db,MONITOR_TICKET_SECRET:secret,APP_ORIGIN:'http://127.0.0.1:3000',AUTH_PEPPER:'test',SETUP_TOKEN:'test',SETUP_EXPIRES:'1',
  HEALTH_SLACK_BOT_TOKEN:'xoxb-health',HEALTH_SLACK_CHANNEL_ID:'C0HEALTH',...extra};
 const slack = {posts:[] as {channel:string;text:string}[],fail:false};
 const original = globalThis.fetch;
 globalThis.fetch = (async (input:any,init?:any) => {
  assert.equal(String(input),'https://slack.com/api/chat.postMessage');
  assert.equal(init.headers.Authorization,'Bearer xoxb-health');
  if (slack.fail) return Response.json({ok:false,error:'not_in_channel'});
  slack.posts.push(JSON.parse(init.body));
  return Response.json({ok:true});
 }) as typeof fetch;
 const beat = (purpose = 'voice-health',method = 'POST',age = 0) => {
  const stamp = Math.floor(Date.now()/1000) - age;
  const signature = createHmac('sha256',secret).update(purpose+':'+stamp).digest('hex');
  return worker.fetch(new Request(env.APP_ORIGIN+'/api/monitor/voice-health',{method,headers:{Authorization:'Bearer '+stamp+'.'+signature}}),env);
 };
 const seen = (at:number) => db.raw.prepare('UPDATE voice_health SET last_seen=? WHERE id=1').run(new Date(at).toISOString());
 return {db,env,slack,beat,seen,close:()=>{globalThis.fetch=original;db.close();}};
}

test('the heartbeat needs its own fresh signature and only records the time', async t => {
 const f = fixture();t.after(f.close);
 assert.equal((await worker.fetch(new Request(f.env.APP_ORIGIN+'/api/monitor/voice-health',{method:'POST'}),f.env)).status,403);
 assert.equal((await f.beat('ai-targets-sync')).status,403);
 assert.equal((await f.beat('voice-health','POST',120)).status,403);
 assert.equal((await f.beat('voice-health','GET')).status,405);
 assert.equal(f.db.raw.prepare('SELECT count(*) AS n FROM voice_health').get()!.n,0);
 assert.equal((await f.beat()).status,200);
 assert.equal((await f.beat()).status,200);
 assert.equal(f.db.raw.prepare('SELECT count(*) AS n FROM voice_health').get()!.n,1);
});

test('a stop and a recovery are each posted once, and a failed post is retried', async t => {
 const f = fixture();t.after(f.close);
 const now = Date.now();
 await checkVoiceHealth(f.env,now);
 assert.equal(f.slack.posts.length,0,'合図を受ける前は知らせない');
 await f.beat();
 f.seen(now - 14*MINUTE);await checkVoiceHealth(f.env,now);
 assert.equal(f.slack.posts.length,0);
 f.seen(now - 16*MINUTE);f.slack.fail = true;
 await assert.rejects(checkVoiceHealth(f.env,now),/not_in_channel/);
 f.slack.fail = false;
 await checkVoiceHealth(f.env,now);await checkVoiceHealth(f.env,now+MINUTE);
 assert.equal(f.slack.posts.length,1);
 assert.equal(f.slack.posts[0].channel,'C0HEALTH');
 assert.match(f.slack.posts[0].text,/応答がありません/);
 await f.beat();
 await checkVoiceHealth(f.env,now+2*MINUTE);await checkVoiceHealth(f.env,now+3*MINUTE);
 assert.equal(f.slack.posts.length,2);
 assert.match(f.slack.posts[1].text,/応答が戻りました/);
});

test('the cron runs the check, and nothing is posted without the dedicated bot', async t => {
 const f = fixture();t.after(f.close);
 await f.beat();f.seen(Date.now() - 20*MINUTE);
 const tick = async (env:Env) => {const waits:Promise<unknown>[] = [];await worker.scheduled({},env,{waitUntil:p=>{waits.push(p);}});await Promise.all(waits);};
 await tick({...f.env,HEALTH_SLACK_BOT_TOKEN:undefined});
 await tick({...f.env,HEALTH_SLACK_CHANNEL_ID:undefined});
 assert.equal(f.slack.posts.length,0);
 await tick(f.env);
 assert.equal(f.slack.posts.length,1);
});
