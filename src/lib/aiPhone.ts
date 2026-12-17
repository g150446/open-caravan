export function normalizeAiPhone(input: string) {
 const digits = input.normalize('NFKC').replace(/[ー‐‑–—−() -]/g, '').replace(/^\+81/, '0');
 return /^0[1-9][0-9]{8,9}$/.test(digits) ? digits : null;
}

function normalizePatientSearch(value: string) {
 return value.normalize('NFKC').toLowerCase().replace(/\s/g, '')
  .replace(/[ぁ-ゖ]/g, char => String.fromCharCode(char.charCodeAt(0) + 0x60));
}

export function findAiPatients<P extends {name: string; kana?: string; number: string; deleted?: boolean}>(patients: P[], query: string) {
 const search = normalizePatientSearch(query);
 if (!search) return [];
 return patients.filter(patient => !patient.deleted &&
  [patient.name, patient.kana ?? '', patient.number].some(value => normalizePatientSearch(value).includes(search))
 ).slice(0, 50);
}
