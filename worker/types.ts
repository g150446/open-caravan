export interface Statement {bind(...values:unknown[]):Statement;first<T=Record<string,unknown>>(column?:string):Promise<T|null>;all<T=Record<string,unknown>>():Promise<{results:T[]}>;run():Promise<{meta:{changes:number;size_after?:number}}>;}
export interface Database {prepare(sql:string):Statement;batch(statements:Statement[]):Promise<unknown[]>;}
export interface Env {DB:Database;ASSETS?:{fetch(req:Request):Promise<Response>};APP_ORIGIN:string;AUTH_PEPPER:string;D1_PLAN?:string;SETUP_TOKEN:string;SETUP_EXPIRES:string;MTLS_MODE?:'required'|'local';MTLS_HOST?:string;MTLS_ALLOWED_SHA256?:string;CLOUDFLARE_API_TOKEN?:string;CLOUDFLARE_ZONE_ID?:string;CERT_VALIDITY_DAYS?:string;GOOGLE_MAPS_API_KEY?:string;SLACK_BOT_TOKEN?:string;SLACK_CHANNEL_ID?:string;HEALTH_SLACK_BOT_TOKEN?:string;HEALTH_SLACK_CHANNEL_ID?:string;MONITOR_TICKET_SECRET?:string;MONITOR_WS_URL?:string;}
export type Doc=Record<string,unknown> & {id:string;version:number};
export type Row={id:string;version:number;data:string};
export type Actor=Doc & {role:string;active:boolean;name:string;login:string};
