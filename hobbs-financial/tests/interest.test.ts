import { freshDb } from './helpers.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db/db.ts';
import { setBusinessDate } from '../src/lib/dates.ts';
import { D } from '../src/lib/money.ts';
import { memberPosition, platformAccount, naturalBalance } from '../src/ledger/ledger.ts';
import { recordDeposit } from '../src/modules/members/members.ts';
import { bankAccount } from '../src/modules/banking/banking.ts';
import { accrueThrough, accruedUnpaid, approveRun, dailyInterest, prepareMonthlyRun, projectAnnualMargin, rejectRun, setRate } from '../src/modules/interest/interest.ts';

test('illustration: £100,000 at 5% earned vs 3% paid gives £2,000 gross interest profit', () => {
  const r = projectAnnualMargin(100_000_00, '0.05', '0.03');
  assert.deepEqual(r, { grossIncome: 5_000_00, interestPayable: 3_000_00, grossProfit: 2_000_00 });
});

test('daily accrual on eligible end-of-day balances, monthly credit after approval with carry-forward', () => {
  const { memberId, bank, admin } = freshDb('2026-01-01');
  setRate({ userId: memberId, bucket: 'savings', annualRate: '0.03', rateType: 'variable', effectiveFrom: '2026-01-01' }, admin);
  recordDeposit({ userId: memberId, amount: 10_000_00, bucket: 'savings', bankLedgerAccountId: bankAccount(bank).ledger_account_id, date: '2026-01-01' });
  setBusinessDate('2026-02-05');
  accrueThrough('2026-01-31');
  const daily = dailyInterest(10_000_00, '0.03'); // 82.1917...p per day
  assert.equal(new D(db().scalar<string>('SELECT amount FROM interest_accruals WHERE accrual_date = ?', '2026-01-15')).toFixed(6), daily.toFixed(6));
  const jan = daily.times(31);
  assert.equal(accruedUnpaid(memberId).toFixed(6), jan.toFixed(6));
  // accrual is idempotent
  accrueThrough('2026-01-31');
  assert.equal(accruedUnpaid(memberId).toFixed(6), jan.toFixed(6));

  const runId = prepareMonthlyRun('2026-01', admin);
  assert.equal(memberPosition(memberId).savings, 10_000_00, 'nothing credited before approval');
  assert.equal(accruedUnpaid(memberId).toFixed(6), jan.toFixed(6), 'pending run still counts as a liability');
  approveRun(runId, admin);
  const credited = Math.floor(jan.toNumber()); // 2547p = £25.47
  assert.equal(credited, 2547);
  assert.equal(memberPosition(memberId).savings, 10_000_00 + credited);
  assert.equal(naturalBalance(platformAccount('INTEREST_EXPENSE')), credited);
  // sub-penny remainder carried forward
  assert.equal(accruedUnpaid(memberId).toFixed(6), jan.minus(credited).toFixed(6));
  assert.throws(() => approveRun(runId, admin), /already been decided/);
  assert.throws(() => prepareMonthlyRun('2026-01', admin), /already exists/);
});

test('rejected run releases accruals; negative balances earn nothing', () => {
  const { memberId, admin } = freshDb('2026-01-01');
  setRate({ userId: memberId, bucket: 'available', annualRate: '0.02', rateType: 'variable', effectiveFrom: '2026-01-01' }, admin);
  setBusinessDate('2026-02-02');
  const runId = prepareMonthlyRun('2026-01', admin);
  rejectRun(runId, 'check', admin);
  assert.equal(db().scalar('SELECT COUNT(*) FROM interest_accruals WHERE run_id IS NOT NULL'), 0);
  assert.equal(dailyInterest(-5000, '0.05').toNumber(), 0);
});

test('rate rules: fixed rates locked, no retrospective changes, history kept', () => {
  const { memberId, admin, bank } = freshDb('2026-01-01');
  recordDeposit({ userId: memberId, amount: 1000_00, bucket: 'savings', bankLedgerAccountId: bankAccount(bank).ledger_account_id });
  setRate({ userId: memberId, bucket: 'savings', annualRate: '0.035', rateType: 'fixed', effectiveFrom: '2026-01-01', fixedUntil: '2026-07-01' }, admin);
  assert.throws(() => setRate({ userId: memberId, bucket: 'savings', annualRate: '0.02', rateType: 'variable', effectiveFrom: '2026-03-01' }, admin), /fixed rate/);
  setBusinessDate('2026-02-10');
  accrueThrough('2026-02-09');
  setBusinessDate('2026-07-10');
  assert.throws(() => setRate({ userId: memberId, bucket: 'savings', annualRate: '0.02', rateType: 'variable', effectiveFrom: '2026-02-01' }, admin), /already been accrued/);
  setRate({ userId: memberId, bucket: 'savings', annualRate: '0.025', rateType: 'variable', effectiveFrom: '2026-07-01' }, admin);
  accrueThrough('2026-07-05');
  const r = db().all<any>("SELECT annual_rate FROM interest_accruals WHERE accrual_date IN ('2026-06-30','2026-07-02') ORDER BY accrual_date");
  assert.deepEqual(r.map((x) => x.annual_rate), ['0.035', '0.025']);
  assert.equal(db().scalar('SELECT COUNT(*) FROM interest_rates WHERE user_id = ?', memberId), 2);
});
