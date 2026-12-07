// 口座振替の手続き状況。値のない既存の患者は「未提出」として扱う。
export const bankTransferStatuses=['NOT_SUBMITTED','IN_PROGRESS','REGISTERED'] as const;
export type BankTransferStatus=typeof bankTransferStatuses[number];
export const bankTransferLabels:Record<BankTransferStatus,string>={NOT_SUBMITTED:'未提出',IN_PROGRESS:'手続き中',REGISTERED:'登録済'};
export const bankTransferOf=(p:{bankTransfer?:BankTransferStatus}):BankTransferStatus=>p.bankTransfer??'NOT_SUBMITTED';
