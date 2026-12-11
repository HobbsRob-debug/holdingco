import { Decimal } from 'decimal.js';

/**
 * Money rules:
 *  - Ledger amounts are integer pence (Number, always checked with Number.isSafeInteger).
 *  - Rates and sub-penny accruals use Decimal with 40 significant digits.
 *  - Never use floating point arithmetic on money.
 */
export const D = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP });
export type Dec = InstanceType<typeof D>;

export function assertPence(n: number, label = 'amount'): number {
  if (!Number.isSafeInteger(n)) throw new Error(`${label} must be a whole number of pence`);
  return n;
}

/** Parse user input like "1,234.56" or "£50" into integer pence. Rejects >2dp, negatives, junk. */
export function parsePounds(input: string | undefined | null, { allowZero = false } = {}): number {
  const s = String(input ?? '').trim().replace(/[£,\s]/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) throw new Error('Enter an amount in pounds, e.g. 150.00');
  const pence = new D(s).times(100).toNumber();
  assertPence(pence);
  if (!allowZero && pence <= 0) throw new Error('Amount must be greater than zero');
  if (pence > 100_000_000_00) throw new Error('Amount exceeds the platform maximum');
  return pence;
}

/** Parse a percentage like "3.25" into a decimal rate string "0.0325". */
export function parsePercent(input: string | undefined | null): string {
  const s = String(input ?? '').trim().replace('%', '');
  if (!/^-?\d+(\.\d{1,4})?$/.test(s)) throw new Error('Enter a rate as a percentage, e.g. 3.25');
  const r = new D(s).div(100);
  if (r.lt(-0.05) || r.gt(0.25)) throw new Error('Rate must be between -5% and 25%');
  return r.toString();
}

const gbp = new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP', minimumFractionDigits: 2 });

export function formatGBP(pence: number | Dec): string {
  const p = typeof pence === 'number' ? new D(pence) : pence;
  const pounds = p.div(100).toDecimalPlaces(2).toNumber();
  return pounds < 0 ? `−${gbp.format(-pounds)}` : gbp.format(pounds);
}

/** Compact form for KPI tiles: £1.25m, £84.3k. */
export function formatGBPCompact(pence: number): string {
  const pounds = pence / 100;
  const abs = Math.abs(pounds);
  const sign = pounds < 0 ? '−' : '';
  if (abs >= 1_000_000) return `${sign}£${(abs / 1_000_000).toFixed(2)}m`;
  if (abs >= 10_000) return `${sign}£${(abs / 1000).toFixed(1)}k`;
  return formatGBP(pence);
}

export function formatRate(rate: string | Dec, dp = 2): string {
  return `${new D(rate).times(100).toFixed(dp)}%`;
}

export function penceToPoundsString(pence: number): string {
  return new D(pence).div(100).toFixed(2);
}

/** Round a decimal pence value to whole pence. */
export function roundPence(v: Dec): number {
  return v.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toNumber();
}
