import { freshDb } from './helpers.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db/db.ts';
import { memberPosition, naturalBalance, trialBalance } from '../src/ledger/ledger.ts';
import { recordDeposit } from '../src/modules/members/members.ts';
import { bankAccount, importTransactions, reconcile } from '../src/modules/banking/banking.ts';
import { simulateIncoming } from '../src/modules/banking/providers.ts';
import { approvePayment, confirmPayment, DuplicatePaymentError, getPayment, newIdempotencyKey, rejectPayment, requestWithdrawal, cancelPayment, freeLiquidity } from '../src/modules/payments/payments.ts';
import { importCardTransaction } from '../src/modules/cards/cards.ts';
import { requestCardRepayment } from '../src/modules/payments/payments.ts';

async function funded() {
  const ctx = freshDb();
  simulateIncoming(ctx.bank, 5_000_00, 'Member One', 'HF00002', '2026-01-01');
  const r = await importTransactions(ctx.bank, ctx.admin, '2026-01-01');
  assert.equal(r.matched, 1, 'deposit auto-matched by member reference');
  return ctx;
}

const req = (ctx: any, amount: number, extra: any = {}) => requestWithdrawal({ userId: ctx.memberId, amount, recipientId: ctx.la, sourceBucket: 'available', idempotencyKey: newIdempotencyKey(), identityVerified: true, ...extra }, { id: ctx.memberId });

test('withdrawal: verify, reserve, approve (MFA), submit, settle, reconcile', async () => {
  const ctx = await funded();
  assert.equal(memberPosition(ctx.memberId).available, 5_000_00);
  const id = req(ctx, 1_000_00);
  let pos = memberPosition(ctx.memberId);
  assert.equal(pos.available, 4_000_00);
  assert.equal(pos.reserved, 1_000_00);
  assert.equal(freeLiquidity(), 4_000_00);
  await assert.rejects(approvePayment(id, { bankAccountId: ctx.bank, mfaVerified: false }, ctx.admin), /authenticator/);
  await assert.rejects(approvePayment(id, { bankAccountId: ctx.bank, mfaVerified: true }, { id: ctx.memberId }), /yourself/);
  await approvePayment(id, { bankAccountId: ctx.bank, mfaVerified: true }, ctx.admin);
  assert.equal(getPayment(id).status, 'submitted');
  assert.equal(await confirmPayment(id, null), 'completed');
  pos = memberPosition(ctx.memberId);
  assert.equal(pos.reserved, 0);
  assert.equal(pos.totalClaim, 4_000_00);
  assert.equal(naturalBalance(bankAccount(ctx.bank).ledger_account_id), 4_000_00);
  await importTransactions(ctx.bank, ctx.admin, '2026-01-01');
  const rec = reconcile()[0];
  assert.equal(rec.difference, 0, 'ledger agrees with the bank');
  const tb = trialBalance();
  assert.equal(tb.debits, tb.credits);
  assert.ok(db().scalar<number>("SELECT COUNT(*) FROM notifications WHERE user_id = ? AND title = 'Withdrawal paid'", ctx.memberId) === 1);
});

test('checks: balance, limits, recipient, identity', async () => {
  const ctx = await funded();
  assert.throws(() => req(ctx, 6_000_00), /Insufficient/);
  assert.throws(() => req(ctx, 100_00, { identityVerified: false }), /code/);
  db().run('UPDATE member_profiles SET per_payment_limit = ? WHERE user_id = ?', 500_00, ctx.memberId);
  assert.throws(() => req(ctx, 600_00), /per-payment limit/);
  db().run('UPDATE linked_accounts SET approved = 0');
  assert.throws(() => req(ctx, 100_00), /approved bank accounts/);
});

test('duplicate prevention: same form twice is one payment; similar request needs confirmation', async () => {
  const ctx = await funded();
  const key = newIdempotencyKey();
  const a = req(ctx, 200_00, { idempotencyKey: key });
  const b = req(ctx, 200_00, { idempotencyKey: key });
  assert.equal(a, b);
  assert.equal(memberPosition(ctx.memberId).reserved, 200_00);
  assert.throws(() => req(ctx, 200_00), DuplicatePaymentError);
  const c = req(ctx, 200_00, { confirmNotDuplicate: true });
  assert.equal(getPayment(c).possible_duplicate_of, a);
});

test('failed payment releases the reservation; rejection and cancellation too', async () => {
  const ctx = await funded();
  const id = req(ctx, 300_00, { reference: 'FAIL please' });
  await approvePayment(id, { bankAccountId: ctx.bank, mfaVerified: true }, ctx.admin);
  assert.equal(getPayment(id).status, 'failed');
  assert.equal(memberPosition(ctx.memberId).available, 5_000_00);
  const r = req(ctx, 100_00);
  rejectPayment(r, 'Not now', ctx.admin);
  const k = req(ctx, 150_00);
  cancelPayment(k, ctx.memberId, { id: ctx.memberId });
  const pos = memberPosition(ctx.memberId);
  assert.deepEqual([pos.available, pos.reserved], [5_000_00, 0]);
});

test('card repayment clears the card liability against cash', async () => {
  const ctx = await funded();
  importCardTransaction(ctx.card, { externalId: 'C1', date: '2026-01-01', merchant: 'Shop', amount: 150_00, status: 'settled' }, null);
  const id = requestCardRepayment({ userId: ctx.memberId, cardId: ctx.card, amount: 150_00 }, ctx.admin);
  assert.throws(() => requestCardRepayment({ userId: ctx.memberId, cardId: ctx.card, amount: 10_00 }, ctx.admin), /already in progress/);
  await approvePayment(id, { bankAccountId: ctx.bank, mfaVerified: true }, ctx.admin);
  await confirmPayment(id, null);
  const pos = memberPosition(ctx.memberId);
  assert.equal(pos.cardPayable, 0);
  assert.equal(pos.available, 4_850_00);
  assert.equal(naturalBalance(bankAccount(ctx.bank).ledger_account_id), 4_850_00);
});

test('unmatched receipts wait for manual allocation and duplicates are never re-imported', async () => {
  const ctx = await funded();
  simulateIncoming(ctx.bank, 250_00, 'Someone', 'gift', '2026-01-01');
  const r1 = await importTransactions(ctx.bank, ctx.admin, '2026-01-01');
  const r2 = await importTransactions(ctx.bank, ctx.admin, '2026-01-01');
  assert.equal(r1.imported, 1);
  assert.equal(r2.imported, 0);
  const rec = reconcile()[0];
  assert.equal(rec.difference, 250_00);
  assert.equal(rec.explained, true);
});

test('outgoing bank payment can be allocated to the member who made it (from available only)', async () => {
  const ctx = await funded();
  const { allocateTransaction } = await import('../src/modules/banking/banking.ts');
  const add = (amount: number, ext: string) => db().run(
    "INSERT INTO bank_transactions (bank_account_id, external_id, direction, amount, counterparty, reference, txn_date, category, status, is_simulated, imported_at) VALUES (?,?,?,?,?,?,?,?, 'unmatched', 1, ?)",
    ctx.bank, ext, 'out', amount, 'Shop', 'card', '2026-01-02', 'Shopping', new Date().toISOString()).lastId;
  const before = memberPosition(ctx.memberId).available;
  allocateTransaction(add(30_00, 'o1'), { type: 'member', userId: ctx.memberId, bucket: 'available' }, ctx.admin);
  assert.equal(memberPosition(ctx.memberId).available, before - 30_00);
  assert.throws(() => allocateTransaction(add(before, 'o2'), { type: 'member', userId: ctx.memberId, bucket: 'available' }, ctx.admin), /does not cover/);
  const tb = trialBalance(); assert.equal(tb.debits, tb.credits);
});
