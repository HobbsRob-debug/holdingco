import { db } from '../../db/db.ts';
import { config } from '../../config.ts';
import { nowIso, today } from '../../lib/dates.ts';
import { UserError } from '../../lib/errors.ts';
import { formatGBP } from '../../lib/money.ts';
import { randomToken } from '../../lib/crypto.ts';
import { memberAccount, memberPosition, postEntry, reverseEntry } from '../../ledger/ledger.ts';
import { audit, type AuditActor } from '../audit/audit.ts';
import { notify, notifyAdmins } from '../notifications/notifications.ts';
import { linkedAccountSecret, memberProfile } from '../members/members.ts';
import { bankAccount, bankAccounts } from '../banking/banking.ts';
import { providerFor } from '../banking/providers.ts';
import { livePaymentsStatus } from '../compliance/compliance.ts';

/**
 * Payment workflow (withdrawals, transfers, card repayments)
 *
 *  1. verify identity (MFA step-up, enforced by the web layer and recorded here)
 *  2. check available balance            5. reserve the amount in the ledger
 *  3. check treasury liquidity           6. wait for administrator approval (with MFA)
 *  4. check limits and recipient         7. submit to the bank provider (idempotent)
 *  8. confirm settlement → post to ledger, or fail → release the reservation
 *  9. notify the member at every step
 *
 * Nothing in this module can approve a payment on its own: approval always requires an
 * authenticated administrator decision that the web layer gates behind a fresh MFA code.
 * There is deliberately no API for automated or AI-driven approval.
 */

export type PaymentStatus = 'pending_approval' | 'approved' | 'submitted' | 'completed' | 'rejected' | 'failed' | 'cancelled';
const OPEN: PaymentStatus[] = ['pending_approval', 'approved', 'submitted'];

export interface Check { check: string; ok: boolean; detail: string }

export class DuplicatePaymentError extends UserError {
  readonly duplicateOf: number;
  constructor(duplicateOf: number) {
    super('This looks like a duplicate of a payment you requested in the last 24 hours. Tick "This is not a duplicate" to continue.', 409);
    this.duplicateOf = duplicateOf;
  }
}

export function newIdempotencyKey(): string {
  return `pay_${randomToken(18)}`;
}

function transition(id: number, to: PaymentStatus, actor: AuditActor | null, note?: string): void {
  const d = db();
  const from = d.scalar<string>('SELECT status FROM payment_requests WHERE id = ?', id);
  d.run('UPDATE payment_requests SET status = ? WHERE id = ?', to, id);
  d.run('INSERT INTO payment_events (payment_id, from_status, to_status, actor_id, note, at) VALUES (?,?,?,?,?,?)', id, from ?? null, to, actor?.id ?? null, note ?? null, nowIso());
}

/** Cash in bank accounts not already earmarked for payments in progress. */
export function freeLiquidity(excludePaymentId?: number): number {
  const cash = bankAccounts().reduce((s, b) => s + b.ledger_balance, 0);
  const committed = db().scalar<number>(
    `SELECT COALESCE(SUM(amount),0) FROM payment_requests WHERE status IN ('pending_approval','approved','submitted') ${excludePaymentId ? 'AND id <> ?' : ''}`,
    ...(excludePaymentId ? [excludePaymentId] : [])) ?? 0;
  return cash - committed;
}

function spentInWindow(userId: number, sinceIso: string): number {
  return db().scalar<number>(
    "SELECT COALESCE(SUM(amount),0) FROM payment_requests WHERE user_id = ? AND kind IN ('withdrawal','transfer') AND status NOT IN ('rejected','failed','cancelled') AND requested_at >= ?",
    userId, sinceIso) ?? 0;
}

export interface WithdrawalInput {
  userId: number;
  amount: number;
  recipientId: number;
  sourceBucket: 'available' | 'savings';
  reference?: string;
  idempotencyKey: string;
  identityVerified: boolean;
  confirmNotDuplicate?: boolean;
}

export function requestWithdrawal(input: WithdrawalInput, actor: AuditActor): number {
  const d = db();
  // Idempotency: the same form submitted twice returns the original request.
  const prior = d.one<{ id: number; user_id: number }>('SELECT id, user_id FROM payment_requests WHERE idempotency_key = ?', input.idempotencyKey);
  if (prior) {
    if (prior.user_id !== input.userId) throw new UserError('Invalid request', 400);
    return prior.id;
  }
  if (!/^pay_[A-Za-z0-9_-]{16,}$/.test(input.idempotencyKey)) throw new UserError('Invalid form token; reload the page and try again');

  const checks: Check[] = [];
  const fail = (msg: string) => { throw new UserError(msg); };

  // 1. Identity
  checks.push({ check: 'identity', ok: input.identityVerified, detail: input.identityVerified ? 'MFA code verified for this request' : 'MFA not verified' });
  if (!input.identityVerified) fail('Enter the 6-digit code from your authenticator app to confirm this request');

  // 2. Balance
  const pos = memberPosition(input.userId);
  const balance = input.sourceBucket === 'available' ? pos.available : pos.savings;
  const balOk = input.amount <= balance;
  checks.push({ check: 'balance', ok: balOk, detail: `${input.sourceBucket} balance ${formatGBP(balance)}` });
  if (!balOk) fail(`Insufficient ${input.sourceBucket} balance. You have ${formatGBP(balance)} available.`);

  // 4. Limits
  const profile = memberProfile(input.userId);
  if (!profile) fail('Member profile missing');
  const startOfDay = `${today()}T00:00:00.000Z`;
  const startOfMonth = `${today().slice(0, 7)}-01T00:00:00.000Z`;
  const day = spentInWindow(input.userId, startOfDay);
  const month = spentInWindow(input.userId, startOfMonth);
  const limitChecks: [boolean, string][] = [
    [input.amount <= profile!.per_payment_limit, `per-payment limit ${formatGBP(profile!.per_payment_limit)}`],
    [day + input.amount <= profile!.daily_limit, `daily limit ${formatGBP(profile!.daily_limit)} (used ${formatGBP(day)})`],
    [month + input.amount <= profile!.monthly_limit, `monthly limit ${formatGBP(profile!.monthly_limit)} (used ${formatGBP(month)})`],
  ];
  for (const [ok, detail] of limitChecks) {
    checks.push({ check: 'limit', ok, detail });
    if (!ok) fail(`This would exceed your ${detail}. Ask the administrator if you need a higher limit.`);
  }

  // Recipient
  const recipient = d.one<any>("SELECT * FROM linked_accounts WHERE id = ? AND status = 'active'", input.recipientId);
  const recOk = Boolean(recipient && recipient.user_id === input.userId && recipient.approved && (!config.isProduction || !recipient.is_simulated));
  checks.push({ check: 'recipient', ok: recOk, detail: recipient ? `${recipient.label} •••• ${recipient.last4} (${recipient.approved ? 'approved' : 'awaiting approval'}, CoP: ${recipient.cop_status})` : 'not found' });
  if (!recOk) fail('Choose one of your approved bank accounts');

  // Duplicate detection (same member, recipient and amount within 24h)
  const since = new Date(Date.parse(nowIso()) - 24 * 3600_000).toISOString();
  const dup = d.one<{ id: number }>(
    "SELECT id FROM payment_requests WHERE user_id = ? AND recipient_id = ? AND amount = ? AND status NOT IN ('rejected','failed','cancelled') AND requested_at >= ? ORDER BY id DESC LIMIT 1",
    input.userId, input.recipientId, input.amount, since);
  checks.push({ check: 'duplicate', ok: !dup || Boolean(input.confirmNotDuplicate), detail: dup ? `similar to request #${dup.id}${input.confirmNotDuplicate ? ' — member confirmed not a duplicate' : ''}` : 'no similar recent request' });
  if (dup && !input.confirmNotDuplicate) throw new DuplicatePaymentError(dup.id);

  // 3. Treasury liquidity (recorded; a shortfall holds the payment for admin attention rather than refusing the member)
  const liquidity = freeLiquidity();
  const liqOk = input.amount <= liquidity;
  checks.push({ check: 'liquidity', ok: liqOk, detail: `free cash ${formatGBP(liquidity)}` });

  const reference = (input.reference?.trim() || 'Hobbs Financial').replace(/[^A-Za-z0-9 \-./]/g, '').slice(0, 18);

  return d.tx(() => {
    const id = d.run(
      `INSERT INTO payment_requests (user_id, kind, amount, source_bucket, recipient_id, reference, status, idempotency_key, possible_duplicate_of, checks_json, requested_by, requested_at, is_simulated)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      input.userId, 'withdrawal', input.amount, input.sourceBucket, input.recipientId, reference, 'pending_approval', input.idempotencyKey,
      dup?.id ?? null, JSON.stringify(checks), actor.id ?? null, nowIso(), config.isSandbox ? 1 : 0).lastId;
    // 5. Reserve
    const reserve = postEntry({
      description: `Withdrawal requested (ref HFP${id})`, kind: 'payment_reserve', reference: `HFP${id}`, idempotencyKey: `pay:${id}:reserve`, createdBy: actor.id,
      postings: [
        { account: memberAccount(input.userId, input.sourceBucket), amount: input.amount },
        { account: memberAccount(input.userId, 'reserved'), amount: -input.amount },
      ],
    });
    d.run('UPDATE payment_requests SET reserve_entry_id = ? WHERE id = ?', reserve, id);
    d.run('INSERT INTO payment_events (payment_id, from_status, to_status, actor_id, note, at) VALUES (?,?,?,?,?,?)', id, null, 'pending_approval', actor.id ?? null, 'Requested; funds reserved', nowIso());
    audit(actor, 'payment.request', 'payment', id, { amount: input.amount, recipient: input.recipientId, checks });
    notify(input.userId, 'payment', 'Withdrawal requested', `${formatGBP(input.amount)} to •••• ${recipient.last4} is reserved and awaiting approval.`, `/app/payments`);
    notifyAdmins('payment', liqOk ? 'Payment awaiting approval' : 'Payment awaiting approval — LIQUIDITY SHORTFALL',
      `${formatGBP(input.amount)} withdrawal requested (#${id}).`, `/admin/payments/${id}`);
    return id;
  });
}

/** Administrator-initiated repayment of a member's card balance to the card issuer. */
export function requestCardRepayment(input: { userId: number; cardId: number; amount: number; recipientId?: number | null }, actor: AuditActor): number {
  const d = db();
  const pos = memberPosition(input.userId);
  if (input.amount > pos.cardPayable) throw new UserError(`Only ${formatGBP(pos.cardPayable)} of settled card spending is outstanding`);
  const card = d.one<any>('SELECT * FROM cards WHERE id = ? AND user_id = ?', input.cardId, input.userId);
  if (!card) throw new UserError('Card not found');
  const committed = d.scalar<number>("SELECT COALESCE(SUM(amount),0) FROM payment_requests WHERE kind = 'card_repayment' AND user_id = ? AND status IN ('pending_approval','approved','submitted')", input.userId) ?? 0;
  if (committed + input.amount > pos.cardPayable) throw new UserError('A repayment for this balance is already in progress');
  const checks: Check[] = [
    { check: 'payable', ok: true, detail: `card repayments outstanding ${formatGBP(pos.cardPayable)}` },
    { check: 'liquidity', ok: input.amount <= freeLiquidity(), detail: `free cash ${formatGBP(freeLiquidity())}` },
  ];
  const id = d.run(
    `INSERT INTO payment_requests (user_id, kind, amount, card_id, recipient_id, reference, status, idempotency_key, checks_json, requested_by, requested_at, is_simulated)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    input.userId, 'card_repayment', input.amount, input.cardId, input.recipientId ?? null, `CARD ${card.last4}`, 'pending_approval', newIdempotencyKey(),
    JSON.stringify(checks), actor.id ?? null, nowIso(), config.isSandbox ? 1 : 0).lastId;
  d.run('INSERT INTO payment_events (payment_id, from_status, to_status, actor_id, note, at) VALUES (?,?,?,?,?,?)', id, null, 'pending_approval', actor.id ?? null, 'Card repayment prepared', nowIso());
  audit(actor, 'payment.card_repayment.request', 'payment', id, { amount: input.amount, card: input.cardId });
  return id;
}

export function getPayment(id: number) {
  const p = db().one<any>(
    `SELECT p.*, u.full_name, u.member_ref, l.label AS recipient_label, l.last4 AS recipient_last4, l.cop_status, c.nickname AS card_nickname, c.last4 AS card_last4, c.issuer AS card_issuer
     FROM payment_requests p LEFT JOIN users u ON u.id = p.user_id LEFT JOIN linked_accounts l ON l.id = p.recipient_id LEFT JOIN cards c ON c.id = p.card_id WHERE p.id = ?`, id);
  if (!p) throw new UserError('Payment not found', 404);
  return { ...p, checks: JSON.parse(p.checks_json) as Check[] };
}

export function paymentEvents(id: number) {
  return db().all<any>('SELECT e.*, u.full_name FROM payment_events e LEFT JOIN users u ON u.id = e.actor_id WHERE payment_id = ? ORDER BY e.id', id);
}

export function listPayments(filter: { status?: PaymentStatus | 'open'; userId?: number; limit?: number } = {}) {
  const where: string[] = [];
  const params: any[] = [];
  if (filter.status === 'open') where.push(`p.status IN (${OPEN.map(() => '?').join(',')})`), params.push(...OPEN);
  else if (filter.status) where.push('p.status = ?'), params.push(filter.status);
  if (filter.userId) where.push('p.user_id = ?'), params.push(filter.userId);
  return db().all<any>(
    `SELECT p.*, u.full_name, l.label AS recipient_label, l.last4 AS recipient_last4 FROM payment_requests p
     LEFT JOIN users u ON u.id = p.user_id LEFT JOIN linked_accounts l ON l.id = p.recipient_id
     ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY p.id DESC LIMIT ?`, ...params, filter.limit ?? 200);
}

/**
 * Administrator approval. The caller (web layer) must have verified a fresh MFA code.
 * Approval re-checks balance/liquidity, then submits to the bank provider.
 */
export async function approvePayment(id: number, opts: { bankAccountId: number; mfaVerified: boolean; note?: string }, actor: AuditActor): Promise<void> {
  if (!opts.mfaVerified) throw new UserError('Enter your authenticator code to approve payments', 403);
  const d = db();
  const p = getPayment(id);
  if (p.status !== 'pending_approval') throw new UserError(`Payment is ${p.status.replace('_', ' ')}, not awaiting approval`);
  if (p.requested_by === actor.id && p.kind !== 'card_repayment') throw new UserError('You cannot approve a payment you requested yourself');
  const bank = bankAccount(opts.bankAccountId);
  const provider = providerFor(bank);
  if (provider.dataSource === 'live' || config.isProduction) {
    const live = livePaymentsStatus();
    if (!live.allowed) throw new UserError(`Live payments are disabled: ${live.reasons.join('; ')}`, 403);
  }
  if (p.amount > freeLiquidity(id)) throw new UserError(`Insufficient free cash to approve this payment (${formatGBP(freeLiquidity(id))} available). Move funds from treasury first.`);
  d.run('UPDATE payment_requests SET decided_by = ?, decided_at = ?, decision_note = ?, bank_account_id = ?, provider = ? WHERE id = ?',
    actor.id ?? null, nowIso(), opts.note ?? null, bank.id, provider.id, id);
  transition(id, 'approved', actor, opts.note ?? 'Approved by administrator (MFA verified)');
  audit(actor, 'payment.approve', 'payment', id, { bankAccountId: bank.id, provider: provider.id });

  // Submit to the bank (idempotent: our key goes to the bank as its external identifier).
  let payee = { accountName: p.card_issuer ?? 'Payee', sortCode: '000000', accountNumber: '00000000' };
  if (p.recipient_id) payee = linkedAccountSecret(p.recipient_id);
  else if (provider.id !== 'simulated' && provider.canInitiatePayments) {
    throw new UserError('This payment has no recipient bank details. Add the card issuer as a payee or use a manual bank account.');
  }
  try {
    const r = await provider.submitPayment(bank, { idempotencyKey: p.idempotency_key, amount: p.amount, reference: `HFP${id} ${p.reference}`.slice(0, 18), payee });
    d.run('UPDATE payment_requests SET provider_payment_id = ?, submitted_at = ? WHERE id = ?', r.providerPaymentId, nowIso(), id);
    if (r.status === 'failed') {
      failPayment(id, r.failureReason ?? 'Rejected by bank', actor);
      return;
    }
    transition(id, 'submitted', actor, provider.canInitiatePayments ? `Submitted to ${provider.id}` : 'Prepared — make this payment in your bank app, then confirm it here');
    if (p.user_id && p.kind !== 'card_repayment') notify(p.user_id, 'payment', 'Withdrawal approved', `${formatGBP(p.amount)} has been approved and sent to your bank.`, '/app/payments');
  } catch (e) {
    failPayment(id, (e as Error).message, actor);
    throw e;
  }
}

export function rejectPayment(id: number, reason: string, actor: AuditActor): void {
  const p = getPayment(id);
  if (!['pending_approval', 'approved'].includes(p.status)) throw new UserError('Only payments awaiting approval can be rejected');
  if (!reason.trim()) throw new UserError('Give a reason for rejecting the payment');
  db().tx(() => {
    releaseReservation(id, `Withdrawal rejected (ref HFP${id})`, actor);
    db().run('UPDATE payment_requests SET decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?', actor.id ?? null, nowIso(), reason, id);
    transition(id, 'rejected', actor, reason);
    audit(actor, 'payment.reject', 'payment', id, { reason });
    if (p.user_id && p.kind !== 'card_repayment') notify(p.user_id, 'payment', 'Withdrawal not approved', `${formatGBP(p.amount)}: ${reason}. The reserved funds are available again.`, '/app/payments');
  });
}

export function cancelPayment(id: number, userId: number, actor: AuditActor): void {
  const p = getPayment(id);
  if (p.user_id !== userId) throw new UserError('Payment not found', 404);
  if (p.status !== 'pending_approval') throw new UserError('Only requests awaiting approval can be cancelled');
  db().tx(() => {
    releaseReservation(id, `Withdrawal cancelled (ref HFP${id})`, actor);
    transition(id, 'cancelled', actor, 'Cancelled by member');
    audit(actor, 'payment.cancel', 'payment', id);
  });
}

function releaseReservation(id: number, description: string, actor: AuditActor | null): void {
  const p = db().one<any>('SELECT * FROM payment_requests WHERE id = ?', id);
  if (!p.reserve_entry_id || p.release_entry_id) return;
  const rel = reverseEntry(p.reserve_entry_id, description, actor?.id ?? null);
  db().run('UPDATE payment_requests SET release_entry_id = ? WHERE id = ?', rel, id);
}

export function failPayment(id: number, reason: string, actor: AuditActor | null): void {
  const p = db().one<any>('SELECT * FROM payment_requests WHERE id = ?', id);
  if (!p || ['completed', 'failed', 'rejected', 'cancelled'].includes(p.status)) return;
  db().tx(() => {
    releaseReservation(id, `Payment failed – funds released (ref HFP${id})`, actor);
    db().run('UPDATE payment_requests SET failure_reason = ? WHERE id = ?', reason, id);
    transition(id, 'failed', actor, reason);
    audit(actor, 'payment.fail', 'payment', id, { reason });
    if (p.user_id && p.kind !== 'card_repayment') notify(p.user_id, 'payment', 'Payment failed', `${formatGBP(p.amount)} could not be paid (${reason}). The funds are back in your balance.`, '/app/payments');
    notifyAdmins('payment', 'Payment failed', `Payment #${id} for ${formatGBP(p.amount)} failed: ${reason}`, `/admin/payments/${id}`);
  });
}

/**
 * Confirm settlement. For API providers this asks the bank; for manual payments the
 * administrator confirms they have made the payment in their bank app.
 */
export async function confirmPayment(id: number, actor: AuditActor | null, opts: { manualConfirmation?: boolean } = {}): Promise<PaymentStatus> {
  const d = db();
  const p = getPayment(id);
  if (p.status !== 'submitted') throw new UserError('Only submitted payments can be confirmed');
  const bank = bankAccount(p.bank_account_id);
  const provider = providerFor(bank);
  let status: 'pending' | 'settled' | 'failed';
  let failureReason: string | undefined;
  if (!provider.canInitiatePayments) {
    if (!opts.manualConfirmation) return 'submitted';
    status = 'settled';
  } else {
    ({ status, failureReason } = await provider.getPaymentStatus(bank, p.provider_payment_id));
  }
  if (status === 'pending') return 'submitted';
  if (status === 'failed') {
    failPayment(id, failureReason ?? 'Payment failed at the bank', actor);
    return 'failed';
  }
  d.tx(() => {
    const debitAccount = p.kind === 'card_repayment' ? memberAccount(p.user_id, 'card_payable') : memberAccount(p.user_id, 'reserved');
    const entry = postEntry({
      description: p.kind === 'card_repayment' ? `Card repayment to ${p.card_issuer} (•••• ${p.card_last4})` : `Withdrawal to •••• ${p.recipient_last4}`,
      kind: p.kind === 'card_repayment' ? 'card_repayment' : 'payment_settle', reference: `HFP${id}`, idempotencyKey: `pay:${id}:settle`,
      createdBy: actor?.id ?? null, dataSource: provider.dataSource,
      postings: [{ account: debitAccount, amount: p.amount }, { account: bank.ledger_account_id, amount: -p.amount }],
    });
    d.run('UPDATE payment_requests SET settle_entry_id = ?, completed_at = ? WHERE id = ?', entry, nowIso(), id);
    transition(id, 'completed', actor, opts.manualConfirmation ? 'Payment confirmed manually by administrator' : 'Settlement confirmed by bank');
    audit(actor, 'payment.complete', 'payment', id, { manual: Boolean(opts.manualConfirmation) });
    if (p.user_id) {
      notify(p.user_id, 'payment', p.kind === 'card_repayment' ? 'Card repayment made' : 'Withdrawal paid',
        p.kind === 'card_repayment' ? `${formatGBP(p.amount)} has been paid to your ${p.card_issuer} card.` : `${formatGBP(p.amount)} has been paid to your account ending ${p.recipient_last4}.`, '/app/payments');
    }
  });
  return 'completed';
}

/** Poll all submitted payments (run by the scheduler). */
export async function confirmSubmittedPayments(): Promise<number> {
  let n = 0;
  for (const p of db().all<{ id: number }>("SELECT id FROM payment_requests WHERE status = 'submitted'")) {
    try {
      if ((await confirmPayment(p.id, null)) === 'completed') n++;
    } catch {
      /* keep polling next time */
    }
  }
  return n;
}
