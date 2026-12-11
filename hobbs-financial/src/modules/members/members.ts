import { db } from '../../db/db.ts';
import { config } from '../../config.ts';
import { encrypt, decrypt, hashPassword, validatePasswordStrength } from '../../lib/crypto.ts';
import { nowIso, today } from '../../lib/dates.ts';
import { UserError } from '../../lib/errors.ts';
import { formatGBP } from '../../lib/money.ts';
import { memberAccount, memberPosition, postEntry, type MemberBucket } from '../../ledger/ledger.ts';
import { audit, type AuditActor } from '../audit/audit.ts';
import { notify } from '../notifications/notifications.ts';
import { assertDepositsPermitted } from '../compliance/compliance.ts';

export type Role = 'admin' | 'member' | 'auditor';

export interface User {
  id: number;
  email: string;
  full_name: string;
  role: Role;
  member_ref: string | null;
  password_hash: string;
  mfa_secret_enc: string | null;
  mfa_enabled: number;
  mfa_last_step: number;
  status: 'active' | 'disabled';
  failed_logins: number;
  locked_until: string | null;
  is_demo: number;
  created_at: string;
  last_login_at: string | null;
}

export function getUser(id: number): User | undefined {
  return db().one<User>('SELECT * FROM users WHERE id = ?', id);
}

export function getUserByEmail(email: string): User | undefined {
  return db().one<User>('SELECT * FROM users WHERE email = ?', email.trim());
}

export function createUser(input: { email: string; fullName: string; role: Role; password: string; isDemo?: boolean }, actor?: AuditActor): number {
  const email = input.email.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new UserError('Enter a valid email address');
  if (!input.fullName.trim()) throw new UserError('Enter a name');
  const weak = validatePasswordStrength(input.password);
  if (weak) throw new UserError(weak);
  if (getUserByEmail(email)) throw new UserError('A user with that email already exists');
  const d = db();
  return d.tx(() => {
    const id = d.run(
      'INSERT INTO users (email, full_name, role, password_hash, is_demo, created_at) VALUES (?,?,?,?,?,?)',
      email, input.fullName.trim(), input.role, hashPassword(input.password), input.isDemo ? 1 : 0, nowIso(),
    ).lastId;
    if (input.role === 'member') {
      d.run('UPDATE users SET member_ref = ? WHERE id = ?', `HF${String(id).padStart(5, '0')}`, id);
      d.run('INSERT INTO member_profiles (user_id) VALUES (?)', id);
      for (const b of ['available', 'savings', 'reserved', 'card_pending', 'card_payable'] as MemberBucket[]) memberAccount(id, b);
    }
    audit(actor ?? null, 'user.create', 'user', id, { email, role: input.role });
    return id;
  });
}

export function listMembers() {
  return db().all<User & { profile: any }>("SELECT * FROM users WHERE role = 'member' ORDER BY full_name");
}

export function memberProfile(userId: number) {
  return db().one<{
    user_id: number; per_payment_limit: number; daily_limit: number; monthly_limit: number; card_monthly_limit: number;
    topup_enabled: number; topup_threshold: number; topup_target: number; notes: string | null;
  }>('SELECT * FROM member_profiles WHERE user_id = ?', userId);
}

export function updateLimits(userId: number, limits: { perPayment: number; daily: number; monthly: number; cardMonthly: number }, actor: AuditActor): void {
  if (limits.perPayment > limits.daily || limits.daily > limits.monthly) {
    throw new UserError('Limits must satisfy: per payment ≤ daily ≤ monthly');
  }
  const before = memberProfile(userId);
  db().run('UPDATE member_profiles SET per_payment_limit = ?, daily_limit = ?, monthly_limit = ?, card_monthly_limit = ? WHERE user_id = ?',
    limits.perPayment, limits.daily, limits.monthly, limits.cardMonthly, userId);
  audit(actor, 'member.limits.update', 'user', userId, { before, after: limits });
}

export function updateTopUp(userId: number, cfg: { enabled: boolean; threshold: number; target: number }, actor: AuditActor): void {
  if (cfg.enabled && cfg.target <= cfg.threshold) throw new UserError('Top-up target must be above the threshold');
  db().run('UPDATE member_profiles SET topup_enabled = ?, topup_threshold = ?, topup_target = ? WHERE user_id = ?', cfg.enabled, cfg.threshold, cfg.target, userId);
  audit(actor, 'member.topup.update', 'user', userId, cfg);
}

// ---------------- Linked bank accounts (recipients) ----------------

export function validateUkBankDetails(sortCode: string, accountNumber: string): { sortCode: string; accountNumber: string } {
  const sc = sortCode.replace(/[\s-]/g, '');
  const an = accountNumber.replace(/\s/g, '');
  if (!/^\d{6}$/.test(sc)) throw new UserError('Sort code must be 6 digits');
  if (!/^\d{8}$/.test(an)) throw new UserError('Account number must be 8 digits');
  return { sortCode: sc, accountNumber: an };
}

export function addLinkedAccount(input: {
  userId: number; label: string; accountName: string; institution?: string; sortCode: string; accountNumber: string; isSimulated?: boolean;
}, actor: AuditActor): number {
  const { sortCode, accountNumber } = validateUkBankDetails(input.sortCode, input.accountNumber);
  if (!input.accountName.trim()) throw new UserError('Enter the name on the account');
  if (config.isProduction && input.isSimulated) throw new UserError('Simulated accounts are not allowed in production');
  const id = db().run(
    `INSERT INTO linked_accounts (user_id, label, account_name, institution, sort_code_enc, account_number_enc, last4, is_simulated, cop_status, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
    input.userId, input.label.trim() || 'Bank account', input.accountName.trim(), input.institution?.trim() || null,
    encrypt(sortCode), encrypt(accountNumber), accountNumber.slice(-4), input.isSimulated ? 1 : 0,
    input.isSimulated ? 'simulated' : 'not_checked', nowIso(),
  ).lastId;
  audit(actor, 'linked_account.add', 'linked_account', id, { userId: input.userId, last4: accountNumber.slice(-4) });
  return id;
}

export function approveLinkedAccount(id: number, copStatus: string, actor: AuditActor): void {
  db().run('UPDATE linked_accounts SET approved = 1, approved_by = ?, cop_status = ? WHERE id = ?', actor.id ?? null, copStatus, id);
  audit(actor, 'linked_account.approve', 'linked_account', id, { copStatus });
  const la = db().one<any>('SELECT user_id, last4 FROM linked_accounts WHERE id = ?', id);
  if (la) notify(la.user_id, 'security', 'Bank account approved', `Your account ending ${la.last4} can now receive withdrawals.`, '/app/accounts');
}

export interface LinkedAccountView {
  id: number; user_id: number; label: string; account_name: string; institution: string | null; last4: string;
  is_simulated: number; approved: number; cop_status: string; status: string; sortCodeMasked: string;
}

export function linkedAccounts(userId?: number): LinkedAccountView[] {
  const rows = userId
    ? db().all<any>('SELECT * FROM linked_accounts WHERE user_id = ? AND status = ? ORDER BY id', userId, 'active')
    : db().all<any>("SELECT * FROM linked_accounts WHERE status = 'active' ORDER BY user_id, id");
  return rows.map((r) => {
    const sc = decrypt(r.sort_code_enc);
    return { ...r, sortCodeMasked: `${sc.slice(0, 2)}-••-••`, sort_code_enc: undefined, account_number_enc: undefined };
  });
}

/** Full details, for server-side payment preparation only. Never render these in full. */
export function linkedAccountSecret(id: number): { sortCode: string; accountNumber: string; accountName: string } {
  const r = db().one<any>('SELECT * FROM linked_accounts WHERE id = ?', id);
  if (!r) throw new UserError('Recipient not found', 404);
  return { sortCode: decrypt(r.sort_code_enc), accountNumber: decrypt(r.account_number_enc), accountName: r.account_name };
}

// ---------------- Cards ----------------

export function addCard(input: { userId: number; nickname: string; issuer: string; cardType: 'debit' | 'credit'; last4: string; feed: 'simulated' | 'csv' | 'open_banking' | 'issuer'; isSimulated?: boolean }, actor: AuditActor): number {
  if (!/^\d{4}$/.test(input.last4)) throw new UserError('Enter only the last 4 digits of the card. Full card numbers are never stored.');
  if (config.isProduction && (input.isSimulated || input.feed === 'simulated')) throw new UserError('Simulated cards are not allowed in production');
  const id = db().run('INSERT INTO cards (user_id, nickname, issuer, card_type, last4, feed, is_simulated, created_at) VALUES (?,?,?,?,?,?,?,?)',
    input.userId, input.nickname.trim() || 'Card', input.issuer.trim(), input.cardType, input.last4, input.feed, input.isSimulated ? 1 : 0, nowIso()).lastId;
  audit(actor, 'card.link', 'card', id, { userId: input.userId, last4: input.last4, type: input.cardType });
  return id;
}

export function cards(userId?: number) {
  return userId
    ? db().all<any>("SELECT * FROM cards WHERE user_id = ? AND status = 'active' ORDER BY id", userId)
    : db().all<any>("SELECT c.*, u.full_name FROM cards c JOIN users u ON u.id = c.user_id WHERE c.status = 'active' ORDER BY u.full_name");
}

// ---------------- Money movements on member balances ----------------

/** Record money received from a member (matched from the bank feed or recorded by admin). */
export function recordDeposit(input: {
  userId: number; amount: number; bucket: 'available' | 'savings'; bankLedgerAccountId: number; date?: string;
  description?: string; reference?: string; idempotencyKey?: string; createdBy?: number | null; dataSource?: 'simulated' | 'sandbox_api' | 'live';
}): number {
  assertDepositsPermitted();
  const entryId = postEntry({
    date: input.date,
    description: input.description ?? 'Deposit received',
    kind: 'member_deposit',
    reference: input.reference,
    idempotencyKey: input.idempotencyKey,
    createdBy: input.createdBy,
    dataSource: input.dataSource,
    postings: [
      { account: input.bankLedgerAccountId, amount: input.amount },
      { account: memberAccount(input.userId, input.bucket), amount: -input.amount },
    ],
  });
  notify(input.userId, 'payment', 'Deposit received', `${formatGBP(input.amount)} has been added to your ${input.bucket} balance.`, '/app/transactions');
  return entryId;
}

/** Instant internal move between a member's own savings and available balances. */
export function moveBetweenBuckets(userId: number, from: 'available' | 'savings', to: 'available' | 'savings', amount: number, actor: AuditActor): number {
  if (from === to) throw new UserError('Choose two different balances');
  const pos = memberPosition(userId);
  const have = from === 'available' ? pos.available : pos.savings;
  if (amount > have) throw new UserError(`Insufficient ${from} balance (${formatGBP(have)} available)`);
  const id = postEntry({
    description: `Transfer from ${from} to ${to}`,
    kind: 'internal_transfer',
    createdBy: actor.id,
    postings: [
      { account: memberAccount(userId, from), amount },
      { account: memberAccount(userId, to), amount: -amount },
    ],
  });
  audit(actor, 'member.internal_transfer', 'user', userId, { from, to, amount });
  notify(userId, 'transfer', 'Transfer complete', `${formatGBP(amount)} moved from ${from} to ${to}.`, '/app/transactions');
  return id;
}

/** Automatic top-ups: keep the available balance above the configured threshold using savings. */
export function runTopUps(date = today()): { userId: number; amount: number }[] {
  const done: { userId: number; amount: number }[] = [];
  for (const p of db().all<any>('SELECT * FROM member_profiles WHERE topup_enabled = 1')) {
    const pos = memberPosition(p.user_id);
    if (pos.available >= p.topup_threshold) continue;
    const amount = Math.min(p.topup_target - pos.available, pos.savings);
    if (amount <= 0) continue;
    postEntry({
      date,
      description: 'Automatic top-up from savings',
      kind: 'topup',
      idempotencyKey: `topup:${p.user_id}:${date}`,
      postings: [
        { account: memberAccount(p.user_id, 'savings'), amount },
        { account: memberAccount(p.user_id, 'available'), amount: -amount },
      ],
    });
    notify(p.user_id, 'transfer', 'Spending balance topped up', `${formatGBP(amount)} moved from savings to keep your available balance topped up.`);
    audit(null, 'member.topup.run', 'user', p.user_id, { amount, date });
    done.push({ userId: p.user_id, amount });
  }
  return done;
}

/**
 * Member-facing activity: one line per journal entry touching the member's own
 * available / savings / reserved balances. Entries that only move money between those
 * balances (internal transfers, reservations) show as a "moved" line with the total moved.
 */
export interface ActivityRow { entry_id: number; entry_date: string; description: string; kind: string; data_source: string; bucket: string; amount: number; moved: number }

export function memberTransactions(userId: number, opts: { from?: string; to?: string; limit?: number } = {}): ActivityRow[] {
  const codes = ['available', 'savings', 'reserved'].map((b) => `LIA:MEM:${userId}:${b.toUpperCase()}`);
  const rows = db().all<{ entry_id: number; entry_date: string; description: string; kind: string; data_source: string; bucket: string; amount: number }>(
    `SELECT e.id AS entry_id, e.entry_date, e.description, e.kind, e.data_source,
            LOWER(REPLACE(a.code, 'LIA:MEM:${userId}:', '')) AS bucket, 0 - p.amount AS amount
     FROM postings p JOIN ledger_accounts a ON a.id = p.account_id JOIN journal_entries e ON e.id = p.entry_id
     WHERE a.code IN (?,?,?) AND e.id IN (
       SELECT e2.id FROM journal_entries e2 JOIN postings p2 ON p2.entry_id = e2.id JOIN ledger_accounts a2 ON a2.id = p2.account_id
       WHERE a2.code IN (?,?,?) ${opts.from ? 'AND e2.entry_date >= ?' : ''} ${opts.to ? 'AND e2.entry_date <= ?' : ''}
       GROUP BY e2.id ORDER BY e2.entry_date DESC, e2.id DESC LIMIT ?)
     ORDER BY e.entry_date DESC, e.id DESC, p.id`,
    ...codes, ...codes, ...(opts.from ? [opts.from] : []), ...(opts.to ? [opts.to] : []), opts.limit ?? 500);
  const out: ActivityRow[] = [];
  for (const r of rows) {
    const last = out[out.length - 1];
    if (last && last.entry_id === r.entry_id) {
      last.amount += r.amount;
      if (r.amount < 0) last.bucket = `${r.bucket} → ${last.bucket}`; else last.bucket = `${last.bucket} → ${r.bucket}`;
      last.moved = Math.max(last.moved, Math.abs(r.amount));
    } else {
      out.push({ ...r, moved: 0 });
    }
  }
  return out;
}
