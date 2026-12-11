/** Dates are ISO calendar strings (YYYY-MM-DD) in the platform's business calendar. */

let override: string | null = null;

/** Sandbox/test only: pin the business date so history can be simulated. */
export function setBusinessDate(date: string | null): void {
  if (date !== null) assertDate(date);
  override = date;
}

export function today(): string {
  return override ?? new Date().toISOString().slice(0, 10);
}

export function nowIso(): string {
  if (override) return `${override}T12:00:00.000Z`;
  return new Date().toISOString();
}

export function assertDate(d: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(d + 'T00:00:00Z'))) {
    throw new Error(`Invalid date: ${d}`);
  }
  return d;
}

export function addDays(d: string, n: number): string {
  const t = new Date(d + 'T00:00:00Z');
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}

export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86_400_000);
}

export function periodOf(d: string): string {
  return d.slice(0, 7);
}

export function periodStart(period: string): string {
  return `${period}-01`;
}

export function periodEnd(period: string): string {
  const [y, m] = period.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

export function addMonths(period: string, n: number): string {
  const [y, m] = period.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1 + n, 1));
  return t.toISOString().slice(0, 7);
}

export function isPeriod(p: string): boolean {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(p);
}

const monthFmt = new Intl.DateTimeFormat('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const shortMonthFmt = new Intl.DateTimeFormat('en-GB', { month: 'short', timeZone: 'UTC' });
const dayFmt = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

export function formatPeriod(period: string): string {
  return monthFmt.format(new Date(period + '-01T00:00:00Z'));
}
export function formatShortMonth(period: string): string {
  return shortMonthFmt.format(new Date(period + '-01T00:00:00Z'));
}
export function formatDate(d: string | null | undefined): string {
  if (!d) return '—';
  return dayFmt.format(new Date(d.slice(0, 10) + 'T00:00:00Z'));
}
export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/London' });
}
