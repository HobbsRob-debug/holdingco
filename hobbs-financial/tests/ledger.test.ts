import { freshDb } from './helpers.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db/db.ts';
import { memberAccount, memberPosition, postEntry, reverseEntry, trialBalance, platformAccount, totalByType } from '../src/ledger/ledger.ts';
import { recordDeposit } from '../src/modules/members/members.ts';
import { bankAccount } from '../src/modules/banking/banking.ts';
import { importCardTransaction, settleCardTransaction, reverseCardHold, jitDecision } from '../src/modules/cards/cards.ts';
import { verifyAuditChain, audit } from '../src/modules/audit/audit.ts';

test('entries must balance and are immutable', () => {
  const { memberId } = freshDb();
  assert.throws(() => postEntry({ description: 'bad', kind: 'test', postings: [{ account: memberAccount(memberId, 'savings'), amount: 100 }, { account: platformAccount('OPERATING'), amount: -99 }] }), /Unbalanced/);
  assert.throws(() => postEntry({ description: 'float', kind: 'test', postings: [{ account: memberAccount(memberId, 'savings'), amount: 1.5 }, { account: platformAccount('OPERATING'), amount: -1.5 }] }), /whole number/);
  const id = postEntry({ description: 'ok', kind: 'test', postings: [{ account: platformAccount('OPERATING'), amount: 100 }, { account: memberAccount(memberId, 'savings'), amount: -100 }] });
  assert.throws(() => db().run('UPDATE postings SET amount = 999 WHERE entry_id = ?', id), /immutable/);
  assert.throws(() => db().run('DELETE FROM journal_entries WHERE id = ?', id), /immutable/);
  const rev = reverseEntry(id, 'undo');
  assert.equal(reverseEntry(id, 'undo again'), rev, 'reversal is idempotent');
  assert.equal(memberPosition(memberId).savings, 0);
  const tb = trialBalance();
  assert.equal(tb.debits, tb.credits);
});

test('idempotency key prevents double posting', () => {
  const { memberId, bank } = freshDb();
  const b = bankAccount(bank);
  const a = recordDeposit({ userId: memberId, amount: 5000, bucket: 'savings', bankLedgerAccountId: b.ledger_account_id, idempotencyKey: 'dep-1' });
  const c = recordDeposit({ userId: memberId, amount: 5000, bucket: 'savings', bankLedgerAccountId: b.ledger_account_id, idempotencyKey: 'dep-1' });
  assert.equal(a, c);
  assert.equal(memberPosition(memberId).savings, 5000);
});

test('card spend example: £10,000 balance, £150 spend → £9,850 available, £150 repayment due, no double counting', () => {
  const { memberId, bank, card } = freshDb();
  const b = bankAccount(bank);
  recordDeposit({ userId: memberId, amount: 10_000_00, bucket: 'available', bankLedgerAccountId: b.ledger_account_id });
  const liabilitiesBefore = totalByType('liability');
  importCardTransaction(card, { externalId: 'T1', date: '2026-01-01', merchant: 'Tesco Stores', amount: 150_00, status: 'settled' }, null);
  const pos = memberPosition(memberId);
  assert.equal(pos.available, 9_850_00);
  assert.equal(pos.cardPayable, 150_00);
  assert.equal(pos.totalClaim, 9_850_00);
  assert.equal(totalByType('liability'), liabilitiesBefore, 'total owed is unchanged: £150 moved from member to card issuer');
  // Same transaction imported again is ignored
  importCardTransaction(card, { externalId: 'T1', date: '2026-01-01', merchant: 'Tesco Stores', amount: 150_00, status: 'settled' }, null);
  assert.equal(memberPosition(memberId).available, 9_850_00);
  assert.equal(db().scalar('SELECT category FROM card_transactions WHERE external_id = ?', 'T1'), 'Groceries');
});

test('pending card holds settle or release cleanly', () => {
  const { memberId, bank, card } = freshDb();
  recordDeposit({ userId: memberId, amount: 1000_00, bucket: 'available', bankLedgerAccountId: bankAccount(bank).ledger_account_id });
  const h = importCardTransaction(card, { externalId: 'P1', date: '2026-01-01', merchant: 'Hotel', amount: 200_00, status: 'pending' }, null);
  assert.equal(memberPosition(memberId).cardPending, 200_00);
  settleCardTransaction(h.id, null, 210_00); // final amount differs (e.g. tip)
  let pos = memberPosition(memberId);
  assert.deepEqual([pos.available, pos.cardPending, pos.cardPayable], [790_00, 0, 210_00]);
  const h2 = importCardTransaction(card, { externalId: 'P2', date: '2026-01-01', merchant: 'Fuel', amount: 50_00, status: 'pending' }, null);
  reverseCardHold(h2.id, null);
  pos = memberPosition(memberId);
  assert.equal(pos.available, 790_00);
  assert.equal(pos.cardPending, 0);
});

test('JIT funding decision respects balance and card limit', () => {
  const { memberId, bank } = freshDb();
  recordDeposit({ userId: memberId, amount: 100_00, bucket: 'available', bankLedgerAccountId: bankAccount(bank).ledger_account_id });
  assert.equal(jitDecision(memberId, 50_00).approve, true);
  assert.equal(jitDecision(memberId, 150_00).approve, false);
});

test('audit log is hash-chained and append-only', () => {
  freshDb();
  audit({ id: 1 }, 'test.event', 'x', 1, { a: 1 });
  assert.equal(verifyAuditChain().ok, true);
  assert.throws(() => db().run("UPDATE audit_log SET action = 'forged'"), /append-only/);
});
