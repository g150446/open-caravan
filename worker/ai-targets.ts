import { normalizeAiPhone } from '../src/lib/aiPhone';
import { assert } from '../src/lib/errors';
import { audit } from './auth';
import { get } from './store';
import type { Actor, Env } from './types';

interface Contact { label: string; phone: string }
interface TargetRow { patientId: string; phone: string; patientData: string }

function findContact(contacts: unknown, phone: string): Contact | undefined {
 if (!Array.isArray(contacts)) return;
 return contacts.find((contact): contact is Contact =>
  typeof contact?.label === 'string' && typeof contact.phone === 'string' && normalizeAiPhone(contact.phone) === phone);
}

async function activeTargets(env: Env) {
 const { results } = await env.DB.prepare(
  "SELECT t.patient_id AS patientId,t.phone,r.data AS patientData FROM ai_phone_targets t JOIN records r ON r.id=t.patient_id AND r.kind='patients' ORDER BY t.patient_id,t.phone"
 ).all<TargetRow>();
 return results.flatMap(({ patientId, phone, patientData }) => {
  const patient = JSON.parse(patientData);
  if (patient.active !== true || patient.deleted) return [];
  const contact = findContact(patient.phoneContacts, phone);
  return contact ? [{ patientId, phone, name: String(patient.name ?? ''), label: contact.label }] : [];
 });
}

export async function manageAiTargets(env: Env, actor: Actor, method: string, body?: Record<string, unknown>) {
 assert(actor.canMonitor === true,403,'会話モニタリングの権限がありません。');
 if (method === 'GET') return { targets: await activeTargets(env) };
 assert(method === 'POST',405,'操作できません。');
 assert(body && typeof body.patientId === 'string' && typeof body.phone === 'string' &&
  (body.action === 'add' || body.action === 'remove'),400,'患者と電話番号を選択してください。');
 const { patientId, action } = body;
 const phone = normalizeAiPhone(body.phone);
 assert(phone,400,'AI 応答には国内の電話番号を選択してください。');
 if (action === 'add') {
  const patient = await get(env.DB,patientId,'patients');
  assert(patient?.active === true && !patient.deleted && findContact(patient.phoneContacts,phone),
   409,'患者の電話連絡先が変更されました。画面を読み込み直してください。');
  // 保存までの間に患者情報が更新された場合も、古い番号を登録しない。
  const [result] = await env.DB.batch([
   env.DB.prepare("INSERT OR IGNORE INTO ai_phone_targets (patient_id,phone) SELECT id,? FROM records WHERE id=? AND kind='patients' AND version=?").bind(phone,patientId,patient.version),
   audit(env,actor.id,'AI_PHONE_TARGET_ADDED',patientId),
  ]);
  const insert = result as {meta?: {changes?: number}};
  const targets = await activeTargets(env);
  assert(insert.meta?.changes !== 0 || targets.some(target=>target.patientId===patientId && target.phone===phone),
   409,'患者の電話連絡先が変更されました。画面を読み込み直してください。');
  return { targets };
 }
 await env.DB.batch([
  env.DB.prepare('DELETE FROM ai_phone_targets WHERE patient_id=? AND phone=?').bind(patientId,phone),
  audit(env,actor.id,'AI_PHONE_TARGET_REMOVED',patientId),
 ]);
 return { targets: await activeTargets(env) };
}

export async function syncAiTargets(req: Request, env: Env) {
 const match = /^Bearer ([0-9]{10})\.([0-9a-f]{64})$/.exec(req.headers.get('Authorization') ?? '');
 const secret = env.MONITOR_TICKET_SECRET;
 assert(req.method === 'GET',405,'操作できません。');
 assert(match && secret && secret.length >= 32 && Math.abs(Math.floor(Date.now()/1000)-Number(match[1])) <= 60,
  403,'同期の認証に失敗しました。');
 const encoder = new TextEncoder();
 const key = await crypto.subtle.importKey('raw',encoder.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['verify']);
 const signature = Uint8Array.from(match[2].match(/../g)!, value => Number.parseInt(value,16));
 const valid = await crypto.subtle.verify('HMAC',key,signature,encoder.encode('ai-targets-sync:' + match[1]));
 assert(valid,403,'同期の認証に失敗しました。');
 return { numbers: [...new Set((await activeTargets(env)).map(target=>target.phone))] };
}
