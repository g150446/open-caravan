import type {Recurrence} from './lib/date';
import type {ShiftPattern,WorkSystem} from './lib/attendance';
import type {BankTransferStatus} from './lib/bankTransfer';
export interface Staff {id:string;version:number;login:string;name:string;kana?:string;profession:string;color:string;role:'ADMIN'|'STAFF';active:boolean;deleted?:boolean;mustChangePassword?:boolean;temporaryExpires?:string;workSystem?:WorkSystem;slackUserId?:string;canMonitor?:boolean;}
// 診察希望日・NG: 曜日（0=日〜6=土）と午前／午後の組み合わせで登録する。
export type DayPart='am'|'pm';export interface VisitSlot {weekday:number;part:DayPart;}
export interface VisitPrefs {preferred:VisitSlot[];ng:VisitSlot[];note:string;}
// 処方箋薬局。患者・施設から pharmacyId で選ぶ（患者の指定がなければ施設の薬局を使う）。
export interface Organization {id:string;version:number;name:string;kana?:string;address:string;phone?:string;fax?:string;}
export interface Pharmacy extends Organization {phone:string;fax:string;openDays:number[];holidayClosed:boolean;hours:string;note:string;}
export interface Facility extends Organization {location?:string;color?:string;visitPrefs?:VisitPrefs;pharmacyId?:string|null;}
export interface PatientPhoneContact {label:string;phone:string;}
export interface Patient {id:string;version:number;number:string;name:string;kana:string;address:string;movacalUrl:string;handover:string;phoneContacts?:PatientPhoneContact[];visitFrequency?:string;bankTransfer?:BankTransferStatus;limit30?:boolean;limit30Drugs?:string;facilityId:string|null;location?:string;active:boolean;visitPrefs?:VisitPrefs;pharmacyId?:string|null;nursingStationId?:string|null;careSupportOfficeId?:string|null;}
export const legacyVisitMarks=['初','往','注'] as const;
export const visitMarks=[...legacyVisitMarks,'採'] as const;
export type VisitMark=typeof visitMarks[number];
export type LegacyVisitMark=typeof legacyVisitMarks[number]|'';
export interface Appointment {id:string;version:number;patientId:string|null;title:string;staffIds:string[];startsAt:string;endsAt:string;memo:string;mark?:LegacyVisitMark;marks?:VisitMark[];seriesId:string|null;occurrenceDate:string|null;exception:boolean;cancelled:boolean;}
export interface Series {id:string;version:number;startDate:string;endDate:string;rule:Recurrence;}
export interface Masters {staff:Staff[];patients:Patient[];facilities:Facility[];pharmacies:Pharmacy[];nursingStations:Organization[];careSupportOffices:Organization[];}
export type MasterResource=keyof Masters;
export type MasterRecord=Masters[MasterResource][number];
export interface Detail {appointment:Appointment;previous:Appointment[];next:Appointment[];series:Series|null;}
export type Api=(path:string,method?:string,body?:unknown)=>Promise<any>;
export interface DatabaseUsage {sizeBytes:number;limitBytes:number|null;checkedAt:string;}
export interface Settings {officeName:string;officeAddress:string;marginMinutes:number;officeLocation:string;detourFactor:number;speedKmh:number;shiftPatterns:ShiftPattern[];legalHolidayWeekday:number;weekStartWeekday:number;autoBreakMinutes:number;routeMode?:'google'|'estimate';slack?:{configured:boolean;polledAt:string|null};version:number;}
export interface RouteResult {stops:{ids:string[];address:string}[];legs:{minutes:number;meters:number}[];skipped:string[];map:string|null;points?:({lat:number;lng:number}|null)[];estimated?:boolean;unlocated?:string[];}
