import { db } from '../../db/db.ts';
import { config } from '../../config.ts';
import { addDays, nowIso, today } from '../../lib/dates.ts';
import { encrypt } from '../../lib/crypto.ts';
import { UserError } from '../../lib/errors.ts';
import { formatGBP } from '../../lib/money.ts';
import { ensureAccount, memberAccount, naturalBalance, platformAccount, postEntry } from '../../ledger/ledger.ts';
import { audit, type AuditActor } from '../audit/audit.ts';
import { notifyAdmins } from '../notifications/notifications.ts';
import { recordDeposit, validateUkBankDetails } from '../members/members.ts';
import { providerFor, type BankAccountRow } from './providers.ts';

// ---------------------------------------------------------------- Platform bank accounts

export function createBankAccount(input: {
  name: string; institution: string; provider: 'simulated' | 'starling_sandbox' | 'starling' | 'open_banking' | 'manual';
  externalAccountUid?: string; externalCategoryUid?: string; sortCode?: string; accountNumber?: string; annualYield?: string;
}, actor: AuditActor): number {
  if (config.isProduction && input.provider === 'simulated') throw new UserError('Simulated bank accounts are not allowed in production');
  const d = db();
  return d.tx(() => {
    let scEnc: string | null = null, anEnc: string | null = null, last4: string | null = null;
    if (input.sortCode || input.accountNumber) {
      const v = validateUkBankDetails(input.sortCode ?? '', input.accountNumber ?? '');
      scEnc = encrypt(v.sortCode); anEnc = encrypt(v.accountNumber); last4 = v.accountNumber.slice(-4);
    }
    const tmpCode = `AST:BANK:pending:${Date.now()}:${Math.random()}`;
    const ledgerId = ensureAccount(tmpCode, `Bank – ${input.name}`, 'asset');
    const id = d.run(
      `INSERT INTO bank_accounts (name, institution, provider, external_account_uid, external_category_uid, sort_code_enc, account_number_enc, last4, annual_yield, ledger_account_id, is_simulated, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      input.name, input.institution, input.provider, input.externalAccountUid ?? null, input.externalCategoryUid ?? null, scEnc, anEnc, last4,
      input.annualYield ?? '0', ledgerId, input.provider === 'simulated' ? 1 : 0, nowIso()).lastId;
    // Ledger account codes are stable identifiers; rename the placeholder via a fresh account.
    const finalId = ensureAccount(`AST:BANK:${id}`, `Bank – ${input.name}`, 'asset');
    d.run('UPDATE bank_accounts SET ledger_account_id = ? WHERE id = ?', finalId, id);
    d.run('DELETE FROM ledger_accounts WHERE id = ?', ledgerId);
    audit(actor, 'bank_account.create', 'bank_account', id, { name: input.name, provider: input.provider });
    return id;
  });
}

export function bankAccounts(): (BankAccountRow & { ledger_balance: number })[] {
  return db().all<BankAccountRow>("SELECT * FROM bank_accounts WHERE status = 'active' ORDER BY id")
    .map((b) => ({ ...b, ledger_balance: naturalBalance(b.ledger_account_id) }));
}

export function bankAccount(id: number): BankAccountRow {
  const b = db().one<BankAccountRow>('SELECT * FROM bank_accounts WHERE id = ?', id);
  if (!b) throw new UserError('Bank account not found', 404);
  return b;
}

/** Record capital the owner puts in (Dr bank, Cr owner's capital). */
export function recordOwnerCapital(bankAccountId: number, amount: number, actor: AuditActor, date?: string): number {
  const b = bankAccount(bankAccountId);
  const id = postEntry({
    date, description: "Owner's capital introduced", kind: 'owner_capital', createdBy: actor.id,
    postings: [{ account: b.ledger_account_id, amount }, { account: platformAccount('OWNER_CAPITAL'), amount: -amount }],
  });
  mirrorToSimulatedFeed(bankAccountId, 'in', amount, 'Owner', "Owner's capital", date, id);
  audit(actor, 'capital.introduce', 'bank_account', bankAccountId, { amount });
  return id;
}

export function recordOperatingExpense(bankAccountId: number, amount: number, description: string, actor: AuditActor, date?: string): number {
  const b = bankAccount(bankAccountId);
  const id = postEntry({
    date, description: description || 'Operating expense', kind: 'operating_expense', createdBy: actor.id,
    postings: [{ account: platformAccount('OPERATING'), amount }, { account: b.ledger_account_id, amount: -amount }],
  });
  mirrorToSimulatedFeed(bankAccountId, 'out', amount, description || 'Supplier', 'Operating expense', date, id);
  audit(actor, 'expense.record', 'bank_account', bankAccountId, { amount, description });
  return id;
}

/**
 * Sandbox only: when an admin records a movement on a SIMULATED bank account directly,
 * also put it on the simulated bank's statement (already matched), so the simulated bank
 * balance and the ledger stay reconcilable. Real accounts get their lines from the bank.
 */
export function mirrorToSimulatedFeed(bankAccountId: number, direction: 'in' | 'out', amount: number, counterparty: string, reference: string, date: string | undefined, entryId: number): void {
  const b = bankAccount(bankAccountId);
  if (b.provider !== 'simulated') return;
  const d = db();
  const ext = `SIMLEDGER-${entryId}`;
  const txnDate = date ?? today();
  d.run('INSERT OR IGNORE INTO sim_bank_feed (bank_account_id, external_id, direction, amount, counterparty, reference, txn_date) VALUES (?,?,?,?,?,?,?)',
    b.id, ext, direction, amount, counterparty, reference, txnDate);
  d.run(`INSERT OR IGNORE INTO bank_transactions (bank_account_id, external_id, direction, amount, counterparty, reference, txn_date, category, status, match_type, entry_id, reconciled, is_simulated, imported_at)
         VALUES (?,?,?,?,?,?,?,?,'matched','ledger',?,1,1,?)`,
    b.id, ext, direction, amount, counterparty, reference, txnDate, categorise(`${counterparty} ${reference}`, 'bank'), entryId, nowIso());
}

// ---------------------------------------------------------------- Categorisation

const DEFAULT_RULES: [string, string][] = [
  ['tesco|sainsbury|asda|morrisons|waitrose|aldi|lidl|co-op|ocado|m&s food', 'Groceries'],
  ['shell|bp |esso|texaco|petrol|fuel', 'Fuel'],
  ['tfl|trainline|uber|bolt|national rail|parking|ringgo', 'Transport'],
  ['amazon|ebay|argos|john lewis|ikea|currys', 'Shopping'],
  ['netflix|spotify|disney|apple\\.com|google \\*|youtube|prime video', 'Subscriptions'],
  ['pret|costa|starbucks|greggs|nando|pizza|restaurant|deliveroo|just eat|ubereats|cafe', 'Eating out'],
  ['british gas|octopus|edf|eon|thames water|council tax|bt |virgin media|vodafone|ee |o2', 'Bills & utilities'],
  ['boots|superdrug|pharmacy|dentist|optician', 'Health'],
  ['booking\\.com|airbnb|easyjet|ryanair|british airways|hotel', 'Travel'],
  ['gym|puregym|david lloyd', 'Fitness'],
  ['interest', 'Interest'],
  ['hmrc', 'Tax'],
];

export function ensureDefaultRules(): void {
  const d = db();
  if ((d.scalar<number>('SELECT COUNT(*) FROM categorisation_rules') ?? 0) > 0) return;
  DEFAULT_RULES.forEach(([pattern, category], i) => d.run('INSERT INTO categorisation_rules (pattern, category, priority, created_at) VALUES (?,?,?,?)', pattern, category, 100 + i, nowIso()));
}

export function categorise(text: string, appliesTo: 'card' | 'bank'): string {
  const rules = db().all<{ pattern: string; category: string }>("SELECT pattern, category FROM categorisation_rules WHERE applies_to IN ('any', ?) ORDER BY priority, id", appliesTo);
  const t = ` ${text.toLowerCase()} `;
  for (const r of rules) {
    try {
      if (new RegExp(r.pattern, 'i').test(t)) return r.category;
    } catch {
      if (t.includes(r.pattern.toLowerCase())) return r.category;
    }
  }
  return 'Uncategorised';
}

export function addRule(pattern: string, category: string, appliesTo: 'any' | 'card' | 'bank', priority: number, actor: AuditActor): void {
  if (!pattern.trim() || !category.trim()) throw new UserError('Enter a pattern and a category');
  try { new RegExp(pattern, 'i'); } catch { throw new UserError('Pattern is not a valid expression'); }
  db().run('INSERT INTO categorisation_rules (pattern, category, applies_to, priority, created_at) VALUES (?,?,?,?,?)', pattern.trim(), category.trim(), appliesTo, priority, nowIso());
  audit(actor, 'categorisation.rule.add', 'rule', undefined, { pattern, category });
}

export function rules() {
  return db().all<any>('SELECT * FROM categorisation_rules ORDER BY priority, id');
}

export function deleteRule(id: number, actor: AuditActor): void {
  db().run('DELETE FROM categorisation_rules WHERE id = ?', id);
  audit(actor, 'categorisation.rule.delete', 'rule', id);
}

// ---------------------------------------------------------------- Import & matching

/**
 * Pull transactions from the provider, de-duplicate on the bank's own transaction id,
 * categorise, and try to match each one.
 */
export async function importTransactions(bankAccountId: number, actor: AuditActor | null, since?: string): Promise<{ imported: number; matched: number }> {
  const b = bankAccount(bankAccountId);
  const provider = providerFor(b);
  const from = since ?? (b.last_synced_at ? addDays(b.last_synced_at.slice(0, 10), -3) : addDays(today(), -90));
  const txns = await provider.getTransactions(b, from);
  const balance = await provider.getBalance(b);
  const d = db();
  let imported = 0, matched = 0;
  d.tx(() => {
    for (const t of txns) {
      const r = d.run(
        `INSERT OR IGNORE INTO bank_transactions (bank_account_id, external_id, direction, amount, counterparty, reference, txn_date, category, is_simulated, imported_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
        b.id, t.externalId, t.direction, t.amount, t.counterparty, t.reference, t.date,
        categorise(`${t.counterparty ?? ''} ${t.reference ?? ''}`, 'bank'), b.is_simulated, nowIso());
      if (r.changes === 0) continue; // already imported — never double count
      imported++;
      if (autoMatch(r.lastId, provider.dataSource)) matched++;
    }
    d.run('UPDATE bank_accounts SET provider_balance = ?, provider_balance_at = ?, last_synced_at = ? WHERE id = ?', balance, nowIso(), nowIso(), b.id);
  });
  audit(actor, 'bank.import', 'bank_account', b.id, { imported, matched, provider: provider.id });
  const unmatched = d.scalar<number>("SELECT COUNT(*) FROM bank_transactions WHERE status = 'unmatched'") ?? 0;
  if (imported && unmatched) notifyAdmins('admin', 'Bank transactions need matching', `${unmatched} imported transaction(s) could not be matched automatically.`, '/admin/banking');
  return { imported, matched };
}

/** Members pay in using their member reference (e.g. HF00002) as the payment reference. */
function autoMatch(txnId: number, dataSource: 'simulated' | 'sandbox_api' | 'live'): boolean {
  const d = db();
  const t = d.one<any>('SELECT * FROM bank_transactions WHERE id = ?', txnId);
  const b = bankAccount(t.bank_account_id);
  if (t.direction === 'in') {
    const ref = `${t.reference ?? ''}`.toUpperCase().replace(/\s/g, '');
    const m = ref.match(/HF\d{5}/);
    const member = m ? d.one<{ id: number }>("SELECT id FROM users WHERE member_ref = ? AND role = 'member'", m[0]) : undefined;
    if (!member) return false;
    const bucket: 'savings' | 'available' = /SAV/.test(ref) ? 'savings' : 'available';
    const entryId = recordDeposit({
      userId: member.id, amount: t.amount, bucket, bankLedgerAccountId: b.ledger_account_id, date: t.txn_date,
      description: `Deposit – ${t.counterparty ?? 'bank transfer'}`, reference: t.reference, idempotencyKey: `banktxn:${t.id}`, dataSource,
    });
    d.run("UPDATE bank_transactions SET status = 'matched', match_type = 'member_deposit', matched_user_id = ?, entry_id = ?, reconciled = 1 WHERE id = ?", member.id, entryId, t.id);
    return true;
  }
  // Outgoing: match to a payment we prepared, by our reference.
  const pm = `${t.reference ?? ''}`.toUpperCase().match(/HFP(\d+)/);
  if (pm) {
    const p = d.one<any>("SELECT * FROM payment_requests WHERE id = ? AND amount = ? AND status IN ('submitted','completed')", Number(pm[1]), t.amount);
    if (p) {
      d.run("UPDATE bank_transactions SET status = 'matched', match_type = 'payment', matched_payment_id = ?, matched_user_id = ?, entry_id = ?, reconciled = 1 WHERE id = ?",
        p.id, p.user_id, p.settle_entry_id, t.id);
      return true;
    }
  }
  return false;
}

/** Manually allocate an unmatched incoming transaction to a member, or to an expense/capital. */
export function allocateTransaction(txnId: number, allocation:
  { type: 'member'; userId: number; bucket: 'available' | 'savings' } |
  { type: 'owner_capital' } | { type: 'operating_expense'; description?: string } | { type: 'investment_income' } | { type: 'ignore'; reason: string },
actor: AuditActor): void {
  const d = db();
  const t = d.one<any>('SELECT * FROM bank_transactions WHERE id = ?', txnId);
  if (!t) throw new UserError('Transaction not found', 404);
  if (t.status !== 'unmatched') throw new UserError('This transaction has already been allocated');
  const b = bankAccount(t.bank_account_id);
  const signed = t.direction === 'in' ? t.amount : -t.amount;
  const ds = b.provider === 'starling_sandbox' ? 'sandbox_api' : b.is_simulated ? 'simulated' : 'live';
  d.tx(() => {
    let entryId: number | null = null;
    let userId: number | null = null;
    switch (allocation.type) {
      case 'member':
        if (t.direction === 'out') {
          // Money the member paid out of their own available balance (already left the bank).
          const avail = naturalBalance(memberAccount(allocation.userId, 'available'));
          if (avail < t.amount) throw new UserError(`The member's available balance (${formatGBP(avail)}) does not cover this payment of ${formatGBP(t.amount)}.`);
          entryId = postEntry({ date: t.txn_date, description: `Payment out – ${t.counterparty ?? 'bank transfer'}${t.reference ? ` (${t.reference})` : ''}`, kind: 'member_payment_out',
            idempotencyKey: `banktxn:${t.id}`, createdBy: actor.id, dataSource: ds,
            postings: [{ account: b.ledger_account_id, amount: signed }, { account: memberAccount(allocation.userId, 'available'), amount: t.amount }] });
          userId = allocation.userId;
          break;
        }
        entryId = recordDeposit({ userId: allocation.userId, amount: t.amount, bucket: allocation.bucket, bankLedgerAccountId: b.ledger_account_id,
          date: t.txn_date, description: `Deposit – ${t.counterparty ?? 'bank transfer'}`, reference: t.reference, idempotencyKey: `banktxn:${t.id}`, createdBy: actor.id, dataSource: ds });
        userId = allocation.userId;
        break;
      case 'owner_capital':
        entryId = postEntry({ date: t.txn_date, description: t.direction === 'in' ? "Owner's capital introduced" : "Owner's drawings", kind: 'owner_capital',
          idempotencyKey: `banktxn:${t.id}`, createdBy: actor.id, dataSource: ds,
          postings: [{ account: b.ledger_account_id, amount: signed }, { account: platformAccount('OWNER_CAPITAL'), amount: -signed }] });
        break;
      case 'operating_expense':
        entryId = postEntry({ date: t.txn_date, description: allocation.description || `Expense – ${t.counterparty ?? ''}`, kind: 'operating_expense',
          idempotencyKey: `banktxn:${t.id}`, createdBy: actor.id, dataSource: ds,
          postings: [{ account: b.ledger_account_id, amount: signed }, { account: platformAccount('OPERATING'), amount: -signed }] });
        break;
      case 'investment_income':
        entryId = postEntry({ date: t.txn_date, description: `Investment income – ${t.counterparty ?? ''}`, kind: 'investment_income',
          idempotencyKey: `banktxn:${t.id}`, createdBy: actor.id, dataSource: ds,
          postings: [{ account: b.ledger_account_id, amount: signed }, { account: platformAccount('INVESTMENT_INCOME'), amount: -signed }] });
        break;
      case 'ignore':
        d.run("UPDATE bank_transactions SET status = 'ignored', match_type = ? WHERE id = ?", `ignored: ${allocation.reason}`, t.id);
        audit(actor, 'bank.txn.ignore', 'bank_transaction', t.id, { reason: allocation.reason });
        return;
    }
    d.run("UPDATE bank_transactions SET status = 'matched', match_type = ?, matched_user_id = ?, entry_id = ?, reconciled = 1 WHERE id = ?", allocation.type, userId, entryId, t.id);
    audit(actor, 'bank.txn.allocate', 'bank_transaction', t.id, allocation);
  });
}

export function bankTransactions(filter: { status?: string; bankAccountId?: number; limit?: number } = {}) {
  return db().all<any>(
    `SELECT t.*, u.full_name, b.name AS bank_name FROM bank_transactions t JOIN bank_accounts b ON b.id = t.bank_account_id
     LEFT JOIN users u ON u.id = t.matched_user_id
     WHERE 1=1 ${filter.status ? 'AND t.status = ?' : ''} ${filter.bankAccountId ? 'AND t.bank_account_id = ?' : ''}
     ORDER BY t.txn_date DESC, t.id DESC LIMIT ?`,
    ...(filter.status ? [filter.status] : []), ...(filter.bankAccountId ? [filter.bankAccountId] : []), filter.limit ?? 200);
}

// ---------------------------------------------------------------- Reconciliation

export interface Reconciliation {
  bankAccountId: number; name: string; ledgerBalance: number; providerBalance: number | null; providerBalanceAt: string | null;
  difference: number | null; unmatched: number; inTransit: number; explained: boolean;
}

/**
 * Compare the ledger's view of each bank account with the balance the bank reports.
 * Differences are explained by unmatched imported transactions and payments submitted
 * but not yet seen on the statement.
 */
export function reconcile(): Reconciliation[] {
  const d = db();
  return bankAccounts().map((b) => {
    const unmatched = d.scalar<number>(
      "SELECT COALESCE(SUM(CASE WHEN direction = 'in' THEN amount ELSE -amount END),0) FROM bank_transactions WHERE bank_account_id = ? AND status = 'unmatched'", b.id) ?? 0;
    // Payments posted to the ledger whose outgoing bank line has not been imported yet.
    const inTransit = d.scalar<number>(
      `SELECT COALESCE(SUM(p.amount),0) FROM payment_requests p WHERE p.bank_account_id = ? AND p.status = 'completed'
       AND NOT EXISTS (SELECT 1 FROM bank_transactions t WHERE t.matched_payment_id = p.id)`, b.id) ?? 0;
    const diff = b.provider_balance === null ? null : b.provider_balance - b.ledger_balance;
    return {
      bankAccountId: b.id, name: b.name, ledgerBalance: b.ledger_balance, providerBalance: b.provider_balance, providerBalanceAt: b.provider_balance_at,
      difference: diff, unmatched, inTransit,
      explained: diff !== null && diff === unmatched - inTransit,
    };
  });
}

export function reconciliationMessage(r: Reconciliation): string {
  if (r.providerBalance === null) return 'Not yet synced with the bank';
  if (r.difference === 0) return 'Reconciled';
  if (r.explained) return `Difference of ${formatGBP(r.difference!)} explained by unmatched or in-transit items`;
  return `Unexplained difference of ${formatGBP(r.difference!)} — investigate`;
}

/**
 * Pull new balances/transactions from every API-connected bank account. Read-only: it never moves money.
 * Called by the scheduler; failures are recorded and reported, not thrown.
 */
export async function syncApiAccounts(): Promise<{ account: string; imported?: number; matched?: number; error?: string }[]> {
  const out: { account: string; imported?: number; matched?: number; error?: string }[] = [];
  for (const b of bankAccounts().filter((x) => (x.provider === 'starling_sandbox' || x.provider === 'starling' || x.provider === 'open_banking') && x.status === 'active')) {
    try {
      const r = await importTransactions(b.id, null);
      out.push({ account: b.name, ...r });
    } catch (e) {
      out.push({ account: b.name, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return out;
}
