// Phone numbers as they are typed, pasted and shown. Used by the dialler and by the SMS part.
export const VALID = /^\+?\d{3,20}$/;
export const clean = text => text.normalize('NFKC').replace(/[\s\p{Cf}\p{Pd}\p{Ps}\p{Pe}]/gu, '');
export const pretty = number => number
  .replace(/^(\+86)?(1\d\d)(\d{4})(\d{4})$/, (_, ...part) => part.slice(0, 4).filter(Boolean).join('\u00a0'))
  .replace(/^(\+852)(\d{4})(\d{4})$/, '$1\u00a0$2\u00a0$3');
/** One of the owner's own numbers. If the phone does not know it: 中国移动 卡 1, and with `model`, if there are several phones, also in which one. */
export const lineName = (number, name, slot, model) => (number ? pretty(number)
  : [`${name} ${slot >= 0 ? `卡 ${slot + 1}` : ''}`.trim(), model].filter(Boolean).join(' · '));
