import { db } from '../../db/db.ts';
import { roundPence, penceToPoundsString } from '../../lib/money.ts';
import { addDays, periodEnd, periodStart, today } from '../../lib/dates.ts';
import { memberPosition } from '../../ledger/ledger.ts';
import { accruedInPeriod, currentRates } from '../interest/interest.ts';
import { getUser } from '../members/members.ts';

export interface StatementLine { date: string; description: string; moneyIn: number; moneyOut: number; balance: number; detail: string }

/**
 * Monthly statement of the member's total balance with Hobbs Financial
 * (available + savings + money reserved for pending withdrawals).
 * Moves between the member's own balances net to zero and are shown as notes only.
 */
export function monthlyStatement(userId: number, period: string) {
  const user = getUser(userId);
  if (!user) throw new Error('User not found');
  const from = periodStart(period), to = periodEnd(period);
  const opening = memberPosition(userId, addDays(from, -1));
  const closing = memberPosition(userId, to);
  const codes = ['AVAILABLE', 'SAVINGS', 'RESERVED'].map((b) => `LIA:MEM:${userId}:${b}`);
  const rows = db().all<{ entry_id: number; entry_date: string; description: string; kind: string; net: number; data_source: string }>(
    `SELECT e.id AS entry_id, e.entry_date, e.description, e.kind, e.data_source, -SUM(p.amount) AS net
     FROM postings p JOIN ledger_accounts a ON a.id = p.account_id JOIN journal_entries e ON e.id = p.entry_id
     WHERE a.code IN (?,?,?) AND e.entry_date BETWEEN ? AND ?
     GROUP BY e.id ORDER BY e.entry_date, e.id`, ...codes, from, to);
  let balance = opening.totalClaim;
  const lines: StatementLine[] = [];
  let totalIn = 0, totalOut = 0, interest = 0;
  for (const r of rows) {
    if (r.net === 0) continue; // internal move between own balances / reservation
    balance += r.net;
    if (r.net > 0) totalIn += r.net; else totalOut -= r.net;
    if (r.kind === 'interest_credit') interest += r.net;
    lines.push({ date: r.entry_date, description: r.description, moneyIn: r.net > 0 ? r.net : 0, moneyOut: r.net < 0 ? -r.net : 0, balance, detail: r.kind });
  }
  const accrued = roundPence(accruedInPeriod(userId, from, to));
  const rates = currentRates(userId, to);
  return {
    user: { id: user.id, name: user.full_name, ref: user.member_ref, email: user.email, isDemo: user.is_demo },
    period, from, to, opening, closing, lines, totalIn, totalOut, interestCredited: interest, interestAccruedInPeriod: accrued, rates,
    isSimulated: rows.some((r) => r.data_source !== 'live'),
  };
}

export function statementCsv(s: ReturnType<typeof monthlyStatement>): string {
  const esc = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  const out = [
    `Hobbs Financial statement,${esc(s.user.name)},${s.user.ref},${s.period}${s.isSimulated ? ',SIMULATED DATA - NOT REAL MONEY' : ''}`,
    'Date,Description,Money in,Money out,Balance',
    `${s.from},Opening balance,,,${penceToPoundsString(s.opening.totalClaim)}`,
    ...s.lines.map((l) => [l.date, esc(l.description), l.moneyIn ? penceToPoundsString(l.moneyIn) : '', l.moneyOut ? penceToPoundsString(l.moneyOut) : '', penceToPoundsString(l.balance)].join(',')),
    `${s.to},Closing balance,,,${penceToPoundsString(s.closing.totalClaim)}`,
  ];
  return out.join('\r\n') + '\r\n';
}

/** Periods for which the member has any activity, newest first. */
export function statementPeriods(userId: number): string[] {
  const first = db().scalar<string>(
    `SELECT MIN(e.entry_date) FROM postings p JOIN ledger_accounts a ON a.id = p.account_id JOIN journal_entries e ON e.id = p.entry_id WHERE a.member_id = ?`, userId);
  if (!first) return [];
  const out: string[] = [];
  let p = first.slice(0, 7);
  const end = today().slice(0, 7);
  while (p <= end) {
    out.push(p);
    const [y, m] = p.split('-').map(Number);
    p = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 7);
  }
  return out.reverse();
}
