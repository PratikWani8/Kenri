// National identifier guard: rejects SSN & Verhoeff-valid Aadhaar numbers before storage.
const D = [
  [0,1,2,3,4,5,6,7,8,9],[1,2,3,4,0,6,7,8,9,5],[2,3,4,0,1,7,8,9,5,6],[3,4,0,1,2,8,9,5,6,7],[4,0,1,2,3,9,5,6,7,8],
  [5,9,8,7,6,0,4,3,2,1],[6,5,9,8,7,1,0,4,3,2],[7,6,5,9,8,2,1,0,4,3],[8,7,6,5,9,3,2,1,0,4],[9,8,7,6,5,4,3,2,1,0],
];
const P = [
  [0,1,2,3,4,5,6,7,8,9],[1,5,7,6,2,8,3,0,9,4],[5,8,0,3,7,9,6,1,4,2],[8,9,1,6,0,4,3,5,2,7],[9,4,5,3,1,2,6,8,7,0],
  [4,2,8,6,5,7,3,9,0,1],[2,7,9,3,8,0,6,4,1,5],[7,0,4,6,9,1,3,2,5,8],
];

export function verhoeffCheck(numStr) {
  let c = 0;
  const digits = numStr.split('').reverse().map(Number);
  for (let i = 0; i < digits.length; i++) {
    c = D[c][P[i % 8][digits[i]]];
  }
  return c === 0;
}

function luhnCheck(numStr) {
  let sum = 0;
  let alt = false;
  for (let i = numStr.length - 1; i >= 0; i--) {
    let d = Number(numStr[i]);
    if (alt) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    alt = !alt;
  }
  return sum % 10 === 0;
}

function isPlausibleSin(digits) {
  // Service Canada issues individual SINs starting 1-7 or 9 only; 0 is CRA-assigned,
  // 8 is reserved for business numbers (BN).
  return /^[1-79]\d{8}$/.test(digits) && luhnCheck(digits);
}

function isPlausibleUkNino(value) {
  const n = value.toUpperCase();
  if (!/^[A-Z]{2}\d{6}[A-D]$/.test(n)) return false;
  if (/[DFIQUV]/.test(n[0]) || /[DFIQUVO]/.test(n[1])) return false;
  return !['BG', 'GB', 'KN', 'NK', 'NT', 'TN', 'ZZ'].includes(n.slice(0, 2));
}

function isPlausibleZaId(digits) {
  if (!/^\d{13}$/.test(digits)) return false;
  const mm = Number(digits.slice(2, 4));
  const dd = Number(digits.slice(4, 6));
  if (mm < 1 || mm > 12 || dd < 1 || dd > 31) return false;
  // validate day/month combo (YY is ambiguous; accept either century for leap day check)
  const yy = Number(digits.slice(0, 2));
  const maxDay = new Date(Date.UTC(2000 + yy, mm, 0)).getUTCDate();
  const maxDay1900 = new Date(Date.UTC(1900 + yy, mm, 0)).getUTCDate();
  if (dd > maxDay && dd > maxDay1900) return false;
  return luhnCheck(digits);
}

const SG_NRIC_TABLES = {
  S: 'JZIHGFEDCBA',
  T: 'JZIHGFEDCBA', // S table; +4 offset applied below
  F: 'XWUTRQPNMLK',
  G: 'XWUTRQPNMLK', // F table; +4 offset applied below
  M: 'XWUTRQPNJLK', // 11 letters, excludes V; +3 offset applied below
};

function isPlausibleSgNric(value) {
  const n = value.toUpperCase();
  if (!/^[STFGM]\d{7}[A-Z]$/.test(n)) return false;
  const prefix = n[0];
  const digits = n.slice(1, 8);
  const suffix = n[8];
  const weights = [2, 7, 6, 5, 4, 3, 2];
  let total = 0;
  for (let i = 0; i < weights.length; i++) total += Number(digits[i]) * weights[i];
  if (prefix === 'T' || prefix === 'G') total += 4;
  if (prefix === 'M') total += 3;
  const table = SG_NRIC_TABLES[prefix];
  return table[total % 11] === suffix;
}

export function looksLikeNationalId(raw) {
  const normalized = String(raw).replace(/[\s-]/g, '');
  // A 9-digit value can pass both checks. The Luhn-checked SIN test is the
  // stricter one, so it runs first; anything else SSA could issue is US_SSN.
  if (isPlausibleSin(normalized)) return 'CA_SIN';
  if (/^\d{9}$/.test(normalized) && isPlausibleSsn(normalized)) return 'US_SSN';
  if (/^[2-9]\d{11}$/.test(normalized) && verhoeffCheck(normalized)) return 'IN_AADHAAR';
  if (isPlausibleZaId(normalized)) return 'ZA_ID';
  if (isPlausibleUkNino(normalized)) return 'UK_NINO';
  if (isPlausibleSgNric(normalized)) return 'SG_NRIC_FIN';
  return null;
}

// SSA never issues area 000, 666, or 900-999, group 00, or serial 0000, so
// ordinary 9-digit numbers in those ranges are not SSNs.
function isPlausibleSsn(digits) {
  const area = Number(digits.slice(0, 3));
  const group = Number(digits.slice(3, 5));
  const serial = Number(digits.slice(5));
  return area >= 1 && area <= 899 && area !== 666 && group >= 1 && serial >= 1;
}
