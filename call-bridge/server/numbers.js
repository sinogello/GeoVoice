const EMERGENCY = new Set(['110', '112', '119', '120', '122', '911', '999', '000', '995', '12110', '12395']);

// Spaces, dashes and brackets, plus the invisible marks iOS puts around a number copied from Contacts.
const FILLER = /[\s\p{Cf}\p{Pd}\p{Ps}\p{Pe}]/gu;

export function checkNumber(input) {
  const number = typeof input === 'string' ? input.replace(FILLER, '') : '';
  if (!/^\+?\d{3,20}$/.test(number)) return { reason: 'bad_number' };
  const digits = number.replace('+', '');
  if (EMERGENCY.has(digits) || EMERGENCY.has(digits.replace(/^(00)?86/, ''))) return { reason: 'emergency_number' };
  return { number };
}

export const maskNumber = number => number.slice(0, -2).replace(/./g, '*') + number.slice(-2);

const MAINLAND = /^(?:\+|00)?86(1[3-9]\d{9})$/, MAINLAND_AT_HOME = /^(1[3-9]\d{9})$/;
const HONG_KONG = /^(?:\+|00)?852([2-9]\d{7})$/, HONG_KONG_AT_HOME = /^([2-9]\d{7})$/;

// The other party of an SMS: one key for all the ways its number is written. `country` is that of the SIM ('cn', 'hk' or '').
// Only a mobile number of the mainland and an 8-digit number of Hong Kong are brought into one form. Everything else stays as
// it came, service numbers with +86 in front too: a thread too many is harmless, a forged "+8695588" in the bank's thread is not.
export function threadKey(address, country) {
  const bare = address.replace(FILLER, '');
  if (!/^\+?\d+$/.test(bare)) return address.replace(/\p{Cf}/gu, '').trim().replace(/\s+/g, ' ');
  const mainland = MAINLAND.exec(bare) ?? (country === 'cn' ? MAINLAND_AT_HOME.exec(bare) : null);
  if (mainland) return `+86${mainland[1]}`;
  const hongKong = HONG_KONG.exec(bare) ?? (country === 'hk' ? HONG_KONG_AT_HOME.exec(bare) : null);
  return hongKong ? `+852${hongKong[1]}` : bare;
}

// Where an SMS to `number` goes, or null if the number is no use on a line of that country: 11 digits of a mainland mobile
// typed for the Hong Kong SIM, or 8 digits of a Hong Kong number typed for the mainland one, where only 95... and 96... have 8.
export function destination(number, country) {
  const foreign = { cn: /^(?!9[56])[2-9]\d{7}$/, hk: MAINLAND_AT_HOME }[country];
  return foreign?.test(number) ? null : threadKey(number, country);
}

// Numbers for which Android asks on the phone's own screen before it sends anything (SmsUsageMonitor).
export const isShort = (number, country) => (country === 'cn' ? /^1066/.test(number) : number.replace('+', '').length <= 5);

// How many SMS a text costs at most: 70 characters fit into one, 67 into each part of a longer one.
export const smsParts = text => (text.length <= 70 ? 1 : Math.ceil(text.length / 67));
