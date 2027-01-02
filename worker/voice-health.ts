// 電話サーバーの停止を外から見つける。サーバーは 5 分ごとに合図だけを送る（患者情報も点検の結果も送らない）。
// 合図が STALE_MS 途絶えたら Slack に 1 回知らせ、戻ったらもう 1 回知らせる。勤怠の Slack 連携とは bot もトークンも分ける。
import { assert } from '../src/lib/errors';
import { dateKey, timeKey } from '../src/lib/date';
import { verifyBridge } from './bridge-auth';
import type { Env } from './types';

const STALE_MS = 15 * 60 * 1000;
interface Row { last_seen: string; down_since: string | null }

export async function recordVoiceHealth(req: Request, env: Env) {
 assert(req.method === 'POST',405,'操作できません。');
 await verifyBridge(req,env,'voice-health');
 await env.DB.prepare('INSERT INTO voice_health(id,last_seen) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET last_seen=excluded.last_seen')
  .bind(new Date().toISOString()).run();
 return { ok: true };
}

async function post(env: Env, text: string) {
 const res = await fetch('https://slack.com/api/chat.postMessage',{
  method:'POST',
  headers:{Authorization:'Bearer '+env.HEALTH_SLACK_BOT_TOKEN,'Content-Type':'application/json; charset=utf-8'},
  body:JSON.stringify({channel:env.HEALTH_SLACK_CHANNEL_ID,text}),
  signal:AbortSignal.timeout(20000),
 });
 if (!res.ok) throw new Error('slack_http_' + res.status);
 const data = await res.json() as { ok: boolean; error?: string };
 if (!data.ok) throw new Error('slack_' + data.error);
}

const label = (iso: string) => {
 const date = new Date(iso);
 return dateKey(date).slice(5).replace(/^0?(\d+)-0?(\d+)$/,'$1/$2') + ' ' + timeKey(date);
};

// Cron で毎分呼ぶ。投稿できたときだけ状態を変えるので、Slack が失敗したら次の 1 分でやり直す。
export async function checkVoiceHealth(env: Env, now = Date.now()) {
 if (!env.HEALTH_SLACK_BOT_TOKEN || !env.HEALTH_SLACK_CHANNEL_ID) return;
 const row = await env.DB.prepare('SELECT last_seen,down_since FROM voice_health WHERE id=1').first<Row>();
 if (!row) return;
 const stale = now - Date.parse(row.last_seen) > STALE_MS;
 if (stale && !row.down_since) {
  await post(env,`:red_circle: *電話サーバーから応答がありません*（${label(new Date(now).toISOString())}）\n`
   + `・最後に確認できた時刻: ${label(row.last_seen)}\n・サーバーか、院内のインターネット回線・電源が止まっているおそれがあります`);
  await env.DB.prepare('UPDATE voice_health SET down_since=last_seen WHERE id=1').run();
 } else if (!stale && row.down_since) {
  await post(env,`:white_check_mark: *電話サーバーの応答が戻りました*（${label(row.last_seen)}）\n・途絶える前の最後の確認: ${label(row.down_since)}`);
  await env.DB.prepare('UPDATE voice_health SET down_since=NULL WHERE id=1').run();
 }
}
