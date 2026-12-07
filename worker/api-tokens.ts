// エージェント（Claude Code / Codex のローカル MCP サーバー）用の API トークン。発行・失効は管理者のみ。
// 平文は発行時に1回だけ返し、D1 には SHA-256 だけを残す。使えるのは /api/agent/* だけで、端末証明書の代わりにはならない。
import {z} from 'zod';
import type {Actor,Env} from './types';
import {get} from './store';
import {digest,random,takeAttempt,audit} from './auth';
import {assert,ApiError} from '../src/lib/errors';

export interface ApiToken {id:string;staff_id:string;name:string;token_hash:string;created_at:string;expires_at:string;last_used_at:string|null;revoked_at:string|null;}
type TokenWithPermissions=ApiToken & {can_write_shifts:number};
const tokenSelect='SELECT t.*, w.token_id IS NOT NULL AS can_write_shifts FROM api_tokens t LEFT JOIN api_token_shift_writers w ON w.token_id=t.id';
export const TOKEN_PREFIX='oc_';
const issueSchema=z.object({name:z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,62}$/,'トークン名は英小文字・数字・ハイフンで入力してください。'),days:z.number().int().min(1).max(365).default(90),canWriteShifts:z.boolean().default(false)});
const publicView=({token_hash,staff_id,can_write_shifts,...t}:TokenWithPermissions)=>({...t,canWriteShifts:!!can_write_shifts});

export async function apiTokens(req:Request,env:Env,actor:Actor,staffId:string,tokenId:string|undefined,body:Record<string,unknown>|null){
 assert(actor.role==='ADMIN',403,'管理者のみ操作できます。');
 const staff=await get(env.DB,staffId,'staff');assert(staff&&!staff.deleted,404,'スタッフが見つかりません。');
 if(req.method==='GET'&&!tokenId)return {tokens:(await env.DB.prepare(tokenSelect+' WHERE t.staff_id=? ORDER BY t.created_at DESC').bind(staffId).all<TokenWithPermissions>()).results.map(publicView)};
 if(req.method==='POST'&&!tokenId){
  assert(staff.active,400,'無効なスタッフには発行できません。');
  const {name,days,canWriteShifts}=issueSchema.parse(body??{});await takeAttempt(env,'api-token:'+actor.id,20);
  assert(!await env.DB.prepare('SELECT 1 AS ok FROM api_tokens WHERE staff_id=? AND name=? AND revoked_at IS NULL AND expires_at>?').bind(staffId,name,new Date().toISOString()).first(),409,'同じ名前の有効なトークンがあります。先に失効してください。');
  const token=TOKEN_PREFIX+random(),now=new Date();
  const row:ApiToken={id:crypto.randomUUID(),staff_id:staffId,name,token_hash:await digest(token),created_at:now.toISOString(),expires_at:new Date(now.getTime()+days*86400000).toISOString(),last_used_at:null,revoked_at:null};
  const statements=[env.DB.prepare('INSERT INTO api_tokens(id,staff_id,name,token_hash,created_at,expires_at,last_used_at,revoked_at) VALUES(?,?,?,?,?,?,NULL,NULL)').bind(row.id,row.staff_id,row.name,row.token_hash,row.created_at,row.expires_at)];
  if(canWriteShifts)statements.push(env.DB.prepare('INSERT INTO api_token_shift_writers(token_id) VALUES(?)').bind(row.id));
  statements.push(audit(env,actor.id,'POST_api_tokens',row.id));
  await env.DB.batch(statements);
  return {token:publicView({...row,can_write_shifts:Number(canWriteShifts)}),secret:token};
 }
 if(req.method==='DELETE'&&tokenId){
  const row=await env.DB.prepare('SELECT * FROM api_tokens WHERE id=? AND staff_id=? AND revoked_at IS NULL').bind(tokenId,staffId).first<ApiToken>();assert(row,404,'有効なトークンが見つかりません。');
  await env.DB.batch([env.DB.prepare('UPDATE api_tokens SET revoked_at=? WHERE id=?').bind(new Date().toISOString(),row.id),audit(env,actor.id,'DELETE_api_tokens',row.id)]);
  return {ok:true};
 }
 throw new ApiError(405,'操作できません。');
}
// スタッフを停止・削除したときに、そのスタッフのトークンをまとめて失効する。
export const revokeTokensStatement=(env:Env,staffId:string)=>env.DB.prepare('UPDATE api_tokens SET revoked_at=? WHERE staff_id=? AND revoked_at IS NULL').bind(new Date().toISOString(),staffId);

// Authorization: Bearer oc_... を確かめる。Cookie を使わないので CSRF/Origin の確認は要らない。
export async function authenticateAgent(req:Request,env:Env){
 const header=req.headers.get('authorization')??'',token=header.match(/^Bearer\s+(oc_[a-f0-9]{64})$/)?.[1];
 assert(header.startsWith('Bearer '),401,'APIトークンが必要です。');
 if(!token){await takeAttempt(env,'agent-token:'+await digest(req.headers.get('cf-connecting-ip')??'local'),20);throw new ApiError(401,'APIトークンが不正です。');}
 const now=new Date().toISOString();
 const row=await env.DB.prepare(tokenSelect+' WHERE t.token_hash=? AND t.revoked_at IS NULL AND t.expires_at>?').bind(await digest(token),now).first<TokenWithPermissions>();
 if(!row){await takeAttempt(env,'agent-token:'+await digest(req.headers.get('cf-connecting-ip')??'local'),20);throw new ApiError(401,'APIトークンが無効か期限切れです。');}
 const staff=await get(env.DB,row.staff_id,'staff') as Actor|null;
 // エージェント専用のスタッフはパスワードでログインしないので、仮パスワードのままでもよい。
 assert(staff?.active&&!staff.deleted,401,'トークンの持ち主のアカウントが無効です。');
 await env.DB.prepare('UPDATE api_tokens SET last_used_at=? WHERE id=?').bind(now,row.id).run();
 return {staff,token:{id:row.id,canWriteShifts:!!row.can_write_shifts}};
}
