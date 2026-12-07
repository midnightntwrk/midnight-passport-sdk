/** The color of unshielded NIGHT, in lowercase hex. */
export const NIGHT_COLOR: string = '00'.repeat(32);
export const NIGHT_DECIMALS = 6;

function checkDecimals(decimals: number): void {
  if (!Number.isSafeInteger(decimals) || decimals < 0) {
    throw new RangeError('decimals must be a whole number, 0 or more.');
  }
}

/** Parses a nonnegative decimal amount without rounding. Throws RangeError for excess precision. */
export function parseAmount(text: string, decimals: number): bigint {
  checkDecimals(decimals);
  const [whole, fraction = ''] = text.split('.');
  if (!whole || !/^\d+(?:\.\d+)?$/.test(text) || fraction.length > decimals) {
    throw new RangeError(`Enter an amount with at most ${String(decimals)} decimal places.`);
  }
  return BigInt(whole + fraction.padEnd(decimals, '0'));
}

/** Exact at any size. A whole amount has no point, and the fraction has no trailing zero. */
export function formatAmount(amount: bigint, decimals: number): string {
  checkDecimals(decimals);
  const sign = amount < 0n ? '-' : '';
  const digits = (amount < 0n ? -amount : amount).toString().padStart(decimals + 1, '0');
  const whole = digits.slice(0, digits.length - decimals);
  const fraction = digits.slice(digits.length - decimals).replace(/0+$/, '');
  return fraction === '' ? `${sign}${whole}` : `${sign}${whole}.${fraction}`;
}
