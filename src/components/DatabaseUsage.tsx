import {useEffect,useState} from 'react';
import type {Api,DatabaseUsage} from '../models';

const decimal=new Intl.NumberFormat('ja-JP',{maximumFractionDigits:1});
const dateTime=new Intl.DateTimeFormat('ja-JP',{dateStyle:'short',timeStyle:'medium',timeZone:'Asia/Tokyo'});

function formatSize(bytes:number){
 for(const [unit,scale] of [['GB',1e9],['MB',1e6],['KB',1e3]] as const){
  if(bytes>=scale)return decimal.format(bytes/scale)+' '+unit;
 }
 return bytes+' B';
}

export function DatabaseUsagePanel({api}:{api:Api}){
 const [usage,setUsage]=useState<DatabaseUsage|null>(null);
 const [busy,setBusy]=useState(true);
 const [failed,setFailed]=useState(false);
 const [refresh,setRefresh]=useState(0);

 useEffect(()=>{
  let active=true;
  setBusy(true);
  setFailed(false);
  api('database-usage').then((data:DatabaseUsage)=>{
   if(active)setUsage(data);
  }).catch(()=>{
   if(active)setFailed(true);
  }).finally(()=>{
   if(active)setBusy(false);
  });
  return ()=>{active=false;};
 },[api,refresh]);

 const ratio=usage?.limitBytes?usage.sizeBytes/usage.limitBytes:null;
 const percentage=ratio===null?'':ratio>0&&ratio<0.001?'0.1%未満':decimal.format(ratio*100)+'%';
 return <section className="office-settings" aria-labelledby="database-usage-title">
  <div className="section-title">
   <h3 id="database-usage-title">データベース使用量</h3>
   <button type="button" disabled={busy} onClick={()=>setRefresh(value=>value+1)}>更新</button>
  </div>
  <div aria-live="polite">
   {usage&&<>
    <p><strong>{formatSize(usage.sizeBytes)}</strong>{usage.limitBytes!==null&&<> / {formatSize(usage.limitBytes)}（{percentage}）</>}</p>
    <p className="hint">取得時刻 <time dateTime={usage.checkedAt}>{dateTime.format(new Date(usage.checkedAt))}</time></p>
   </>}
   {busy&&<p className="hint">使用量を取得中…</p>}
   {failed&&<p className="error" role="alert">使用量を取得できませんでした。「更新」で再試行できます。</p>}
  </div>
 </section>;
}
