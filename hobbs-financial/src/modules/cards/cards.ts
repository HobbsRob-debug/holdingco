import { db } from '../../db/db.ts';
import { config } from '../../config.ts';
import { nowIso, periodEnd, periodStart, today } from '../../lib/dates.ts';
import { UserError } from '../../lib/errors.ts';
import { D, formatGBP } from '../../lib/money.ts';
import { memberAccount, memberPosition, postEntry, reverseEntry } from '../../ledger/ledger.ts';
import { audit, type AuditActor } from '../audit/audit.ts';
import { notify, notifyAdmins } from '../notifications/notifications.ts';
import { categorise } from '../banking/banking.ts';
import { memberProfile } from '../members/members.ts';

/**
 * Card spending on members' existing personal debit/credit cards.
 *
 *   Pending authorisation:  Dr member AVAILABLE   Cr member CARD_PENDING
 *   Settled:                Dr CARD_PENDING       Cr CARD_PAYABLE        (or directly from AVAILABLE)
 *   Repaid to card issuer:  Dr CARD_PAYABLE       Cr bank cash           (via the payments workflow)
 *
 * So a £150 spend reduces the member's available balance from £10,000 to £9,850 and creates
 * a £150 repayment liability shown on the admin dashboard. Money is never counted twice:
 * the £150 moves from "owed to the member" to "owed to the card issuer on the member's behalf".
 */

export interface CardTxnInput {
  externalId: string;
  date: string;
  merchant: string;
  amount: number; // pence, positive = spend, negative = refund
  status: 'pending' | 'settled';
}

export function importCardTransaction(cardId: number, t: CardTxnInput, actor: AuditActor | null): { id: number; created: boolean } {
  const d = db();
  const card = d.one<any>('SELECT * FROM cards WHERE id = ?', cardId);
  if (!card) throw new UserError('Card not found', 404);
  if (!Number.isSafeInteger(t.amount) || t.amount === 0) throw new UserError('Invalid card transaction amount');
  const existing = d.one<any>('SELECT * FROM card_transactions WHERE card_id = ? AND external_id = ?', cardId, t.externalId);
  if (existing) {
    // Same transaction seen again: only allowed to progress pending → settled.
    if (existing.status === 'pending' && t.status === 'settled') settleCardTransaction(existing.id, actor, t.amount);
    return { id: existing.id, created: false };
  }
  return d.tx(() => {
    const category = categorise(t.merchant, 'card');
    const id = d.run(
      `INSERT INTO card_transactions (card_id, user_id, external_id, txn_date, merchant, category, amount, status, is_simulated, imported_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
      cardId, card.user_id, t.externalId, t.date, t.merchant, category, t.amount, t.status, card.is_simulated, nowIso()).lastId;
    const target = t.status === 'pending' ? 'card_pending' : 'card_payable';
    const label = t.amount > 0 ? `Card: ${t.merchant}` : `Card refund: ${t.merchant}`;
    const entry = postEntry({
      date: t.date, description: label, kind: t.status === 'pending' ? 'card_hold' : 'card_spend', reference: `CARD:${id}`,
      idempotencyKey: `cardtxn:${id}:${t.status}`, createdBy: actor?.id ?? null,
      dataSource: card.is_simulated ? 'simulated' : config.isSandbox ? 'simulated' : 'live',
      postings: [
        { account: memberAccount(card.user_id, 'available'), amount: t.amount },
        { account: memberAccount(card.user_id, target), amount: -t.amount },
      ],
    });
    d.run(`UPDATE card_transactions SET ${t.status === 'pending' ? 'hold_entry_id' : 'settle_entry_id'} = ? WHERE id = ?`, entry, id);
    afterSpendChecks(card.user_id, card, t);
    return { id, created: true };
  });
}

export function settleCardTransaction(txnId: number, actor: AuditActor | null, finalAmount?: number): void {
  const d = db();
  const t = d.one<any>('SELECT * FROM card_transactions WHERE id = ?', txnId);
  if (!t || t.status !== 'pending') return;
  d.tx(() => {
    const amount = finalAmount ?? t.amount;
    const postings = [
      { account: memberAccount(t.user_id, 'card_pending'), amount: t.amount },
      { account: memberAccount(t.user_id, 'card_payable'), amount: -amount },
    ];
    // If the settled amount differs from the authorisation (e.g. tips, FX), adjust available.
    if (amount !== t.amount) postings.push({ account: memberAccount(t.user_id, 'available'), amount: amount - t.amount });
    const entry = postEntry({
      date: today() < t.txn_date ? t.txn_date : today(), description: `Card settled: ${t.merchant}`, kind: 'card_settle', reference: `CARD:${t.id}`,
      idempotencyKey: `cardtxn:${t.id}:settled`, createdBy: actor?.id ?? null, postings,
    });
    d.run("UPDATE card_transactions SET status = 'settled', amount = ?, settle_entry_id = ? WHERE id = ?", amount, entry, t.id);
  });
}

/** A pending authorisation that dropped off (expired/declined at the merchant). */
export function reverseCardHold(txnId: number, actor: AuditActor | null): void {
  const d = db();
  const t = d.one<any>('SELECT * FROM card_transactions WHERE id = ?', txnId);
  if (!t || t.status !== 'pending') throw new UserError('Only pending card transactions can be reversed');
  d.tx(() => {
    reverseEntry(t.hold_entry_id, `Card authorisation released: ${t.merchant}`, actor?.id ?? null);
    d.run("UPDATE card_transactions SET status = 'reversed' WHERE id = ?", t.id);
    audit(actor, 'card.hold.reverse', 'card_transaction', t.id);
  });
}

function afterSpendChecks(userId: number, card: any, t: CardTxnInput): void {
  if (t.amount > 0) {
    notify(userId, 'card', t.status === 'pending' ? 'Card payment pending' : 'Card payment',
      `${formatGBP(t.amount)} at ${t.merchant} on your ${card.nickname} (•••• ${card.last4}).`, '/app/transactions');
  } else {
    notify(userId, 'card', 'Card refund', `${formatGBP(-t.amount)} refund from ${t.merchant}.`, '/app/transactions');
  }
  const pos = memberPosition(userId);
  if (pos.available < 0) {
    notifyAdmins('risk', 'Member overspent', `A member's available balance is ${formatGBP(pos.available)} after a card payment at ${t.merchant}.`, `/admin/members/${userId}`);
  }
  const profile = memberProfile(userId);
  const spent = monthSpend(userId, t.date.slice(0, 7));
  if (profile && spent > profile.card_monthly_limit) {
    notifyAdmins('risk', 'Card spending limit exceeded', `Monthly card spend ${formatGBP(spent)} is above the ${formatGBP(profile.card_monthly_limit)} limit.`, `/admin/members/${userId}`);
  }
}

export function monthSpend(userId: number, period: string): number {
  return db().scalar<number>("SELECT COALESCE(SUM(amount),0) FROM card_transactions WHERE user_id = ? AND status <> 'reversed' AND txn_date BETWEEN ? AND ?",
    userId, periodStart(period), periodEnd(period)) ?? 0;
}

export function cardTransactions(filter: { userId?: number; cardId?: number; limit?: number } = {}) {
  return db().all<any>(
    `SELECT t.*, c.nickname, c.last4, c.card_type, c.issuer, u.full_name FROM card_transactions t JOIN cards c ON c.id = t.card_id JOIN users u ON u.id = t.user_id
     WHERE 1=1 ${filter.userId ? 'AND t.user_id = ?' : ''} ${filter.cardId ? 'AND t.card_id = ?' : ''}
     ORDER BY t.txn_date DESC, t.id DESC LIMIT ?`,
    ...(filter.userId ? [filter.userId] : []), ...(filter.cardId ? [filter.cardId] : []), filter.limit ?? 200);
}

export function spendByCategory(userId: number, from: string, to: string) {
  return db().all<{ category: string; total: number }>(
    "SELECT category, SUM(amount) AS total FROM card_transactions WHERE user_id = ? AND status <> 'reversed' AND txn_date BETWEEN ? AND ? GROUP BY category ORDER BY total DESC",
    userId, from, to);
}

/**
 * CSV import from a card statement export. Expected columns (header row required):
 *   date, description, amount[, id]
 * Positive amounts are spending, negative amounts are refunds. A stable id column is used
 * for de-duplication when present; otherwise a fingerprint of date+description+amount+occurrence.
 */
export function importCardCsv(cardId: number, csv: string, actor: AuditActor): { imported: number; skipped: number; errors: string[] } {
  const lines = csv.replace(/\r/g, '').split('\n').filter((l) => l.trim());
  if (lines.length < 2) throw new UserError('The CSV needs a header row and at least one transaction');
  const header = splitCsv(lines[0]).map((h) => h.trim().toLowerCase());
  const col = (n: string[]) => header.findIndex((h) => n.includes(h));
  const iDate = col(['date', 'transaction date']), iDesc = col(['description', 'merchant', 'details']), iAmt = col(['amount', 'value']), iId = col(['id', 'transaction id', 'reference']);
  if (iDate < 0 || iDesc < 0 || iAmt < 0) throw new UserError('CSV must have date, description and amount columns');
  let imported = 0, skipped = 0;
  const errors: string[] = [];
  const seen = new Map<string, number>();
  for (const [n, line] of lines.slice(1).entries()) {
    const cells = splitCsv(line);
    try {
      const date = normaliseDate(cells[iDate]);
      const desc = cells[iDesc].trim();
      const raw = cells[iAmt].replace(/[£,\s]/g, '');
      if (!/^-?\d+(\.\d{1,2})?$/.test(raw)) throw new Error(`invalid amount "${cells[iAmt]}"`);
      const amount = new D(raw).times(100).toNumber();
      const fp = `${date}|${desc}|${amount}`;
      const occurrence = (seen.get(fp) ?? 0) + 1;
      seen.set(fp, occurrence);
      const externalId = iId >= 0 && cells[iId]?.trim() ? cells[iId].trim() : `csv:${fp}|${occurrence}`;
      const r = importCardTransaction(cardId, { externalId, date, merchant: desc, amount, status: 'settled' }, actor);
      r.created ? imported++ : skipped++;
    } catch (e) {
      errors.push(`Row ${n + 2}: ${(e as Error).message}`);
    }
  }
  audit(actor, 'card.csv.import', 'card', cardId, { imported, skipped, errors: errors.length });
  return { imported, skipped, errors };
}

function splitCsv(line: string): string[] {
  const out: string[] = [];
  let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') q = false;
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

function normaliseDate(s: string): string {
  const t = s.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return t;
  const m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/); // UK dd/mm/yyyy
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  throw new Error(`unrecognised date "${s}" (use YYYY-MM-DD or DD/MM/YYYY)`);
}

// ---------------------------------------------------------------- Future: issuer JIT funding

export interface JitDecision { approve: boolean; reason: string; availableAfter: number }

/**
 * Just-in-Time funding decision for a future card issuer integration: called by the
 * issuer's authorisation webhook, it approves only if the member's available balance
 * and monthly card limit cover the spend. Not reachable until the card_issuing module
 * is enabled.
 */
export function jitDecision(userId: number, amount: number, date = today()): JitDecision {
  const pos = memberPosition(userId);
  const profile = memberProfile(userId);
  if (!profile) return { approve: false, reason: 'Unknown member', availableAfter: pos.available };
  if (amount <= 0) return { approve: true, reason: 'Refund/credit', availableAfter: pos.available - amount };
  if (amount > pos.available) return { approve: false, reason: 'Insufficient available balance', availableAfter: pos.available };
  if (monthSpend(userId, date.slice(0, 7)) + amount > profile.card_monthly_limit) {
    return { approve: false, reason: 'Monthly card limit reached', availableAfter: pos.available };
  }
  return { approve: true, reason: 'Approved', availableAfter: pos.available - amount };
}

export function outstandingCardRepayments() {
  return db().all<{ user_id: number; full_name: string; pending: number; payable: number }>(
    `SELECT u.id AS user_id, u.full_name,
       -COALESCE((SELECT SUM(p.amount) FROM postings p JOIN ledger_accounts a ON a.id = p.account_id WHERE a.code = 'LIA:MEM:' || u.id || ':CARD_PENDING'),0) AS pending,
       -COALESCE((SELECT SUM(p.amount) FROM postings p JOIN ledger_accounts a ON a.id = p.account_id WHERE a.code = 'LIA:MEM:' || u.id || ':CARD_PAYABLE'),0) AS payable
     FROM users u WHERE u.role = 'member' ORDER BY u.full_name`);
}
