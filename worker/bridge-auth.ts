import { assert } from '../src/lib/errors';
import type { Env } from './types';

// 電話サーバーからの定期的なリクエストの認証（端末証明書の確認は fetch() で済んでいる）。
// Authorization: Bearer <UNIX 秒>.<HMAC-SHA256("<purpose>:<UNIX 秒>") の hex>。用途ごとに署名が異なり、60 秒で無効になる。
export async function verifyBridge(req: Request, env: Env, purpose: string) {
 const match = /^Bearer ([0-9]{10})\.([0-9a-f]{64})$/.exec(req.headers.get('Authorization') ?? '');
 const secret = env.MONITOR_TICKET_SECRET;
 assert(match && secret && secret.length >= 32 && Math.abs(Math.floor(Date.now()/1000)-Number(match[1])) <= 60,
  403,'同期の認証に失敗しました。');
 const encoder = new TextEncoder();
 const key = await crypto.subtle.importKey('raw',encoder.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['verify']);
 const signature = Uint8Array.from(match[2].match(/../g)!, value => Number.parseInt(value,16));
 const valid = await crypto.subtle.verify('HMAC',key,signature,encoder.encode(purpose + ':' + match[1]));
 assert(valid,403,'同期の認証に失敗しました。');
}
