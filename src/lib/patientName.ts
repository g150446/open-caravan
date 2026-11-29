// 予定の件名と患者の氏名の照合。CSV取込や手入力で、患者番号なしに件名だけ患者名になった予定を患者につなぐのに使う。
// 空白（半角・全角）と文字の幅の違いだけを無視した完全一致。「さん」「様」「外来」などが付いた件名はつながない。
export const nameKey=(s:string)=>String(s??'').normalize('NFKC').replace(/\s/g,'');
// 有効な患者のうち、件名と氏名が一致するのがちょうど1人なら、その患者。0人・2人以上（同姓同名）なら null。
export function patientForTitle<P extends object>(title:string,patients:P[]):P|null{
 const key=nameKey(title);if(!key)return null;
 const hits=patients.filter(p=>{const r=p as {name?:unknown;active?:unknown};return r.active!==false&&nameKey(String(r.name??''))===key;});
 return hits.length===1?hits[0]:null;
}
