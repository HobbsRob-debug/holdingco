import { db } from '../db/db.ts';
import { config } from '../config.ts';
import { assertDate, nowIso, today } from '../lib/dates.ts';
import { assertPence } from '../lib/money.ts';

/**
 * Double-entry ledger.
 *
 * Sign convention: every posting is signed pence, debit positive, credit negative.
 * Every journal entry must sum to exactly zero. Entries are immutable; mistakes are
 * corrected by posting a reversal. Liability/equity/income balances are therefore
 * negative in raw form; use `naturalBalance` to read them the "normal" way round.
 */

export type AccountType = 'asset' | 'liability' | 'equity' | 'income' | 'expense';
export type MemberBucket = 'available' | 'savings' | 'reserved' | 'card_pending' | 'card_payable';
export type DataSource = 'simulated' | 'sandbox_api' | 'live';

export const PLATFORM = {
  OWNER_CAPITAL: { code: 'EQ:OWNER_CAPITAL', name: "Owner's capital", type: 'equity' },
  INVESTMENT_INCOME: { code: 'INC:INVESTMENT_INCOME', name: 'Investment income', type: 'income' },
  INVESTMENT_GAINS: { code: 'INC:INVESTMENT_GAINS', name: 'Investment gains / (losses)', type: 'income' },
  INTEREST_EXPENSE: { code: 'EXP:INTEREST', name: 'Interest paid to members', type: 'expense' },
  INVESTMENT_COSTS: { code: 'EXP:INVESTMENT_COSTS', name: 'Investment costs & fees', type: 'expense' },
  OPERATING: { code: 'EXP:OPERATING', name: 'Operating expenses', type: 'expense' },
  UNALLOCATED: { code: 'LIA:UNALLOCATED', name: 'Unallocated receipts', type: 'liability' },
} as const satisfies Record<string, { code: string; name: string; type: AccountType }>;

const BUCKET_NAMES: Record<MemberBucket, string> = {
  available: 'Available balance',
  savings: 'Savings balance',
  reserved: 'Reserved for pending payments',
  card_pending: 'Pending card transactions',
  card_payable: 'Card repayments payable',
};

export interface PostingInput {
  account: string | number; // account code or id
  amount: number; // signed pence: + debit, - credit
  memo?: string;
}

export interface EntryInput {
  date?: string;
  description: string;
  kind: string;
  reference?: string;
  idempotencyKey?: string;
  createdBy?: number | null;
  dataSource?: DataSource;
  reversesEntryId?: number;
  postings: PostingInput[];
}

export function defaultDataSource(): DataSource {
  return config.isSandbox ? 'simulated' : 'live';
}

export function ensureAccount(code: string, name: string, type: AccountType, memberId?: number): number {
  const d = db();
  const existing = d.one<{ id: number; type: string }>('SELECT id, type FROM ledger_accounts WHERE code = ?', code);
  if (existing) {
    if (existing.type !== type) throw new Error(`Account ${code} exists with type ${existing.type}`);
    return existing.id;
  }
  return d.run('INSERT INTO ledger_accounts (code, name, type, member_id, created_at) VALUES (?,?,?,?,?)', code, name, type, memberId ?? null, nowIso()).lastId;
}

export function platformAccount(key: keyof typeof PLATFORM): number {
  const a = PLATFORM[key];
  return ensureAccount(a.code, a.name, a.type);
}

export function memberAccountCode(userId: number, bucket: MemberBucket): string {
  return `LIA:MEM:${userId}:${bucket.toUpperCase()}`;
}

export function memberAccount(userId: number, bucket: MemberBucket): number {
  return ensureAccount(memberAccountCode(userId, bucket), BUCKET_NAMES[bucket], 'liability', userId);
}

function resolveAccount(ref: string | number): number {
  if (typeof ref === 'number') return ref;
  const row = db().one<{ id: number }>('SELECT id FROM ledger_accounts WHERE code = ?', ref);
  if (!row) throw new Error(`Unknown ledger account ${ref}`);
  return row.id;
}

/** Post a balanced journal entry. Returns the entry id. Idempotent on `idempotencyKey`. */
export function postEntry(input: EntryInput): number {
  const d = db();
  if (input.idempotencyKey) {
    const existing = d.one<{ id: number }>('SELECT id FROM journal_entries WHERE idempotency_key = ?', input.idempotencyKey);
    if (existing) return existing.id;
  }
  const postings = input.postings.filter((p) => p.amount !== 0);
  if (postings.length < 2) throw new Error('A journal entry needs at least two non-zero postings');
  let sum = 0;
  for (const p of postings) {
    assertPence(p.amount, 'posting amount');
    sum += p.amount;
  }
  if (sum !== 0) throw new Error(`Unbalanced journal entry (out by ${sum}p): ${input.description}`);
  const date = assertDate(input.date ?? today());

  return d.tx(() => {
    const entryId = d.run(
      `INSERT INTO journal_entries (entry_date, posted_at, description, kind, reference, idempotency_key, data_source, created_by, reverses_entry_id)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      date, nowIso(), input.description, input.kind, input.reference ?? null, input.idempotencyKey ?? null,
      input.dataSource ?? defaultDataSource(), input.createdBy ?? null, input.reversesEntryId ?? null,
    ).lastId;
    for (const p of postings) {
      d.run('INSERT INTO postings (entry_id, account_id, amount, memo) VALUES (?,?,?,?)', entryId, resolveAccount(p.account), p.amount, p.memo ?? null);
    }
    return entryId;
  });
}

/** Post the exact opposite of an earlier entry. */
export function reverseEntry(entryId: number, description: string, createdBy?: number | null, date?: string): number {
  const d = db();
  const original = d.one<any>('SELECT * FROM journal_entries WHERE id = ?', entryId);
  if (!original) throw new Error('Entry not found');
  const already = d.one<{ id: number }>('SELECT id FROM journal_entries WHERE reverses_entry_id = ?', entryId);
  if (already) return already.id;
  const postings = d.all<{ account_id: number; amount: number; memo: string | null }>('SELECT account_id, amount, memo FROM postings WHERE entry_id = ?', entryId);
  return postEntry({
    date,
    description,
    kind: 'reversal',
    reference: original.reference,
    createdBy,
    dataSource: original.data_source,
    reversesEntryId: entryId,
    postings: postings.map((p) => ({ account: p.account_id, amount: -p.amount, memo: p.memo ?? undefined })),
  });
}

/** Raw signed balance (debit positive) of an account, optionally as at end of a date. */
export function rawBalance(account: string | number, asOf?: string): number {
  const id = typeof account === 'number' ? account : db().one<{ id: number }>('SELECT id FROM ledger_accounts WHERE code = ?', account)?.id;
  if (!id) return 0;
  if (asOf) {
    return db().scalar<number>(
      'SELECT COALESCE(SUM(p.amount),0) FROM postings p JOIN journal_entries e ON e.id = p.entry_id WHERE p.account_id = ? AND e.entry_date <= ?', id, asOf) ?? 0;
  }
  return db().scalar<number>('SELECT COALESCE(SUM(amount),0) FROM postings WHERE account_id = ?', id) ?? 0;
}

/** Balance shown the natural way round (liabilities, equity and income as positive numbers). */
export function naturalBalance(account: string | number, asOf?: string): number {
  const id = typeof account === 'number' ? account : db().one<{ id: number }>('SELECT id FROM ledger_accounts WHERE code = ?', account)?.id;
  if (!id) return 0;
  const type = db().scalar<string>('SELECT type FROM ledger_accounts WHERE id = ?', id);
  const raw = rawBalance(id, asOf);
  return type === 'asset' || type === 'expense' ? raw : 0 - raw;
}

export function memberBalance(userId: number, bucket: MemberBucket, asOf?: string): number {
  return naturalBalance(memberAccountCode(userId, bucket), asOf);
}

export interface MemberPosition {
  available: number;
  savings: number;
  reserved: number;
  cardPending: number;
  cardPayable: number;
  /** What the member owns on the platform: available + savings + reserved. */
  totalClaim: number;
  /** Card spend not yet repaid to the issuer (already deducted from available). */
  cardOutstanding: number;
}

export function memberPosition(userId: number, asOf?: string): MemberPosition {
  const available = memberBalance(userId, 'available', asOf);
  const savings = memberBalance(userId, 'savings', asOf);
  const reserved = memberBalance(userId, 'reserved', asOf);
  const cardPending = memberBalance(userId, 'card_pending', asOf);
  const cardPayable = memberBalance(userId, 'card_payable', asOf);
  return {
    available, savings, reserved, cardPending, cardPayable,
    totalClaim: available + savings + reserved,
    cardOutstanding: cardPending + cardPayable,
  };
}

/**
 * End-of-day balances for an account over a date range, computed in one pass.
 * Returns natural-sign balances keyed by date.
 */
export function dailyBalances(account: string | number, from: string, to: string): Map<string, number> {
  const d = db();
  const id = typeof account === 'number' ? account : d.one<{ id: number }>('SELECT id FROM ledger_accounts WHERE code = ?', account)?.id;
  const out = new Map<string, number>();
  if (!id) {
    for (let x = from; x <= to; x = addDay(x)) out.set(x, 0);
    return out;
  }
  const type = d.scalar<string>('SELECT type FROM ledger_accounts WHERE id = ?', id);
  const sign = type === 'asset' || type === 'expense' ? 1 : -1;
  let running = rawBalance(id, addDay(from, -1));
  const moves = new Map<string, number>();
  for (const r of d.all<{ entry_date: string; total: number }>(
    `SELECT e.entry_date, SUM(p.amount) AS total FROM postings p JOIN journal_entries e ON e.id = p.entry_id
     WHERE p.account_id = ? AND e.entry_date BETWEEN ? AND ? GROUP BY e.entry_date`, id, from, to)) {
    moves.set(r.entry_date, r.total);
  }
  for (let x = from; x <= to; x = addDay(x)) {
    running += moves.get(x) ?? 0;
    out.set(x, running * sign + 0);
  }
  return out;
}

function addDay(d: string, n = 1): string {
  const t = new Date(d + 'T00:00:00Z');
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}

export interface TrialBalanceRow { id: number; code: string; name: string; type: AccountType; balance: number; member_name: string | null }

export function trialBalance(asOf?: string): { rows: TrialBalanceRow[]; debits: number; credits: number } {
  const rows = db().all<TrialBalanceRow>(
    `SELECT a.id, a.code, a.name, a.type, u.full_name AS member_name,
       COALESCE((SELECT SUM(p.amount) FROM postings p JOIN journal_entries e ON e.id = p.entry_id
                 WHERE p.account_id = a.id ${asOf ? 'AND e.entry_date <= ?' : ''}),0) AS balance
     FROM ledger_accounts a LEFT JOIN users u ON u.id = a.member_id ORDER BY a.code`, ...(asOf ? [asOf] : []));
  let debits = 0, credits = 0;
  for (const r of rows) {
    if (r.balance > 0) debits += r.balance;
    else credits -= r.balance;
  }
  return { rows, debits, credits };
}

/** Sum of natural balances for all accounts of a type, optionally filtered by code prefix. */
export function totalByType(type: AccountType, codePrefix?: string, asOf?: string): number {
  const raw = db().scalar<number>(
    `SELECT COALESCE(SUM(p.amount),0) FROM postings p JOIN ledger_accounts a ON a.id = p.account_id
     JOIN journal_entries e ON e.id = p.entry_id
     WHERE a.type = ? ${codePrefix ? 'AND a.code LIKE ?' : ''} ${asOf ? 'AND e.entry_date <= ?' : ''}`,
    type, ...(codePrefix ? [codePrefix + '%'] : []), ...(asOf ? [asOf] : [])) ?? 0;
  return type === 'asset' || type === 'expense' ? raw : 0 - raw;
}

/** Natural-sign movement on an account between two dates inclusive. */
export function movement(account: string | number, from: string, to: string): number {
  const id = typeof account === 'number' ? account : db().one<{ id: number }>('SELECT id FROM ledger_accounts WHERE code = ?', account)?.id;
  if (!id) return 0;
  const type = db().scalar<string>('SELECT type FROM ledger_accounts WHERE id = ?', id);
  const raw = db().scalar<number>(
    'SELECT COALESCE(SUM(p.amount),0) FROM postings p JOIN journal_entries e ON e.id = p.entry_id WHERE p.account_id = ? AND e.entry_date BETWEEN ? AND ?', id, from, to) ?? 0;
  return type === 'asset' || type === 'expense' ? raw : 0 - raw;
}

export function entryWithPostings(entryId: number) {
  const entry = db().one<any>('SELECT * FROM journal_entries WHERE id = ?', entryId);
  const postings = db().all<any>(
    'SELECT p.*, a.code, a.name FROM postings p JOIN ledger_accounts a ON a.id = p.account_id WHERE p.entry_id = ? ORDER BY p.id', entryId);
  return { entry, postings };
}

export function recentEntries(limit = 100) {
  return db().all<any>(
    `SELECT e.*, (SELECT SUM(CASE WHEN amount > 0 THEN amount ELSE 0 END) FROM postings WHERE entry_id = e.id) AS total
     FROM journal_entries e ORDER BY e.id DESC LIMIT ?`, limit);
}
