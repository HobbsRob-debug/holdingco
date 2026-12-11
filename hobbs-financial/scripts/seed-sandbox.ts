/**
 * Builds a SANDBOX database with six months of simulated history by driving the real
 * services (bank feed import & matching, card spending, payments workflow, interest runs).
 * Every account, card and balance created here is flagged as simulated.
 *
 *   npm run seed            # creates data/hobbs-sandbox.db (refuses if it exists)
 *   npm run seed -- --reset # deletes and rebuilds it
 */
import { existsSync, rmSync } from 'node:fs';
import { config } from '../src/config.ts';
import { initDb, db } from '../src/db/db.ts';
import { addDays, addMonths, periodEnd, setBusinessDate, today } from '../src/lib/dates.ts';
import { createUser, addLinkedAccount, approveLinkedAccount, addCard, updateTopUp, updateLimits, runTopUps } from '../src/modules/members/members.ts';
import { createBankAccount, ensureDefaultRules, importTransactions, recordOperatingExpense, recordOwnerCapital } from '../src/modules/banking/banking.ts';
import { simulateIncoming } from '../src/modules/banking/providers.ts';
import { setRate, prepareMonthlyRun, approveRun } from '../src/modules/interest/interest.ts';
import { createInvestment, accrueMonthlyIncome, revalue, recordCost, investments } from '../src/modules/treasury/treasury.ts';
import { importCardTransaction } from '../src/modules/cards/cards.ts';
import { approvePayment, confirmPayment, newIdempotencyKey, requestCardRepayment, requestWithdrawal } from '../src/modules/payments/payments.ts';
import { memberPosition } from '../src/ledger/ledger.ts';

if (config.isProduction) {
  console.error('Refusing to seed: APP_ENV is production.');
  process.exit(1);
}
if (existsSync(config.databasePath)) {
  if (!process.argv.includes('--reset')) {
    console.error(`${config.databasePath} already exists. Run with --reset to rebuild it.`);
    process.exit(1);
  }
  for (const suffix of ['', '-wal', '-shm']) rmSync(config.databasePath + suffix, { force: true });
}

initDb(config.databasePath);
ensureDefaultRules();
const realToday = new Date().toISOString().slice(0, 10);
const START = addDays(realToday, -190).slice(0, 8) + '01';
const PASSWORD = process.env.SANDBOX_PASSWORD ?? 'Sandbox-Hobbs-2026';

// Deterministic pseudo-random numbers so every rebuild is identical for the same dates.
let seed = 20261211;
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const pick = <T>(a: T[]) => a[Math.floor(rand() * a.length)];

setBusinessDate(START);
const sys = { id: null, label: 'sandbox seed' };

const adminId = createUser({ email: 'admin@hobbs.example', fullName: 'Administrator', role: 'admin', password: PASSWORD }, sys);
const admin = { id: adminId, label: 'Administrator' };
createUser({ email: 'auditor@hobbs.example', fullName: 'Independent Auditor', role: 'auditor', password: PASSWORD, isDemo: true }, admin);

const people = [
  { key: 'eleanor', name: 'Eleanor Hobbs', savings: 40_000_00, available: 5_000_00 },
  { key: 'james', name: 'James Hobbs', savings: 30_000_00, available: 5_000_00 },
  { key: 'sophie', name: 'Sophie Hobbs', savings: 18_000_00, available: 2_000_00 },
];
const members = people.map((p, i) => {
  const id = createUser({ email: `${p.key}@hobbs.example`, fullName: p.name, role: 'member', password: PASSWORD, isDemo: true }, admin);
  // Simulated recipient accounts: obviously non-real 00-00-0X sort codes, flagged simulated.
  const la = addLinkedAccount({ userId: id, label: 'Current account', accountName: p.name, institution: 'Simulated Bank', sortCode: `00000${i + 1}`, accountNumber: `0000000${i + 1}`, isSimulated: true }, admin);
  approveLinkedAccount(la, 'simulated', admin);
  const card = addCard({ userId: id, nickname: i === 1 ? 'Debit card' : 'Credit card', issuer: i === 1 ? 'Simulated Bank' : 'Simulated Card Co', cardType: i === 1 ? 'debit' : 'credit', last4: `90${i}${i + 1}`, feed: 'simulated', isSimulated: true }, admin);
  return { ...p, id, card, la };
});
const [eleanor, james, sophie] = members;

const operating = createBankAccount({ name: 'Operating account', institution: 'Simulated Bank A', provider: 'simulated', annualYield: '0' }, admin);
const reserve = createBankAccount({ name: 'Reserve account', institution: 'Simulated Bank B', provider: 'simulated', annualYield: '0.0325' }, admin);

recordOwnerCapital(operating, 20_000_00, admin, START);

// Rates
setRate({ userId: eleanor.id, bucket: 'savings', annualRate: '0.03', rateType: 'variable', effectiveFrom: START, note: 'Opening rate' }, admin);
setRate({ userId: eleanor.id, bucket: 'available', annualRate: '0.01', rateType: 'variable', effectiveFrom: START }, admin);
setRate({ userId: james.id, bucket: 'savings', annualRate: '0.0325', rateType: 'fixed', effectiveFrom: START, fixedUntil: addDays(START, 365), note: '12-month fixed' }, admin);
setRate({ userId: sophie.id, bucket: 'savings', annualRate: '0.0275', rateType: 'variable', effectiveFrom: START }, admin);
updateTopUp(sophie.id, { enabled: true, threshold: 500_00, target: 1_500_00 }, admin);
updateLimits(eleanor.id, { perPayment: 10_000_00, daily: 10_000_00, monthly: 25_000_00, cardMonthly: 4_000_00 }, admin);

// Member deposits arrive by bank transfer with their reference → imported → auto-matched.
for (const m of members) {
  const ref = db().scalar<string>('SELECT member_ref FROM users WHERE id = ?', m.id);
  simulateIncoming(operating, m.savings, m.name, `${ref} SAV`, START);
  simulateIncoming(operating, m.available, m.name, `${ref}`, START);
}
await importTransactions(operating, admin, START);

// Treasury placements
const d2 = addDays(START, 1);
setBusinessDate(d2);
const ftdMaturity = addDays(realToday, 17);
createInvestment({ name: '6-month fixed-term deposit', institution: 'Simulated Bank C', category: 'fixed_term', annualYield: '0.0460', startDate: d2, maturityDate: ftdMaturity, liquidity: 'locked', risk: 'low', restrictions: 'No access before maturity', depositProtected: true, amount: 30_000_00, fundedFrom: { bankAccountId: operating }, isSimulated: true }, admin);
const gilt = createInvestment({ name: 'UK Treasury gilt 2028', institution: 'Simulated Broker', category: 'gilt', annualYield: '0.0410', startDate: d2, maturityDate: addDays(d2, 640), noticeDays: 2, liquidity: 'notice', risk: 'low', restrictions: 'Saleable at market price (T+1)', amount: 20_000_00, fundedFrom: { bankAccountId: operating }, isSimulated: true }, admin);
const mmf = createInvestment({ name: 'Sterling money market fund', institution: 'Simulated Fund Manager', category: 'money_market', annualYield: '0.0465', startDate: d2, liquidity: 'instant', risk: 'low', restrictions: 'Same-day dealing', amount: 20_000_00, fundedFrom: { bankAccountId: operating }, isSimulated: true }, admin);
createInvestment({ name: 'Easy-access saver', institution: 'Simulated Bank D', category: 'easy_access', annualYield: '0.0430', startDate: d2, liquidity: 'instant', risk: 'low', depositProtected: true, amount: 15_000_00, fundedFrom: { bankAccountId: operating }, isSimulated: true }, admin);
createInvestment({ name: '95-day notice account', institution: 'Simulated Bank A', category: 'notice', annualYield: '0.0475', startDate: d2, noticeDays: 95, liquidity: 'notice', risk: 'low', restrictions: '95 days notice', depositProtected: true, amount: 15_000_00, fundedFrom: { bankAccountId: operating }, isSimulated: true }, admin);

// Move some cash to the reserve account via owner capital top-up.
recordOwnerCapital(reserve, 5_000_00, admin, d2);

const merchants: [string, number, number][] = [
  ['Tesco Stores', 2500, 9500], ['Sainsbury\'s', 1800, 7600], ['Shell Fuel', 4000, 7800], ['Amazon UK', 900, 6500], ['Pret A Manger', 450, 1400],
  ['Netflix', 1099, 1099], ['TfL Travel', 280, 2400], ['Boots', 600, 3200], ['John Lewis', 2500, 18000], ['Deliveroo', 1600, 4200], ['Octopus Energy', 9500, 14500], ['Booking.com', 12000, 42000],
];

let day = d2;
let ext = 0;
let lastPeriod = START.slice(0, 7);
const end = realToday;
while (day < end) {
  day = addDays(day, 1);
  setBusinessDate(day);
  const period = day.slice(0, 7);

  // Month boundary: close the previous month.
  if (period !== lastPeriod) {
    const prev = lastPeriod;
    accrueMonthlyIncome(prev, admin);
    recordOperatingExpense(operating, 1_500, 'Hosting & domain', admin, periodEnd(prev));
    if (['03', '06', '09', '12'].includes(prev.slice(5))) recordOperatingExpense(operating, 9_000, 'Bookkeeping software', admin, periodEnd(prev));
    recordCost(mmf, 750, operating, 'Fund platform fee', admin, periodEnd(prev));
    // Repay settled card balances from the operating account (approved by the administrator).
    for (const m of members) {
      const due = memberPosition(m.id).cardPayable;
      if (due > 0) {
        const pid = requestCardRepayment({ userId: m.id, cardId: m.card, amount: due }, admin);
        await approvePayment(pid, { bankAccountId: operating, mfaVerified: true, note: 'Monthly card repayment' }, admin);
        await confirmPayment(pid, admin);
      }
    }
    await importTransactions(operating, admin, `${prev}-01`);
    await importTransactions(reserve, admin, `${prev}-01`);
    // Interest: prepare and approve last month's run — except the most recent month, left for review.
    const runId = prepareMonthlyRun(prev, admin);
    if (addMonths(prev, 1) !== end.slice(0, 7)) approveRun(runId, admin);
    lastPeriod = period;
  }

  // Card spending (settled), a few per member per week.
  for (const m of members) {
    if (rand() < 0.32) {
      const [name, lo, hi] = pick(merchants);
      const amount = Math.round(lo + rand() * (hi - lo));
      importCardTransaction(m.card, { externalId: `SIMCARD-${++ext}`, date: day, merchant: name, amount, status: 'settled' }, null);
    }
  }
  runTopUps(day);

  // Scripted events
  const n = Math.round((Date.parse(day) - Date.parse(START)) / 86400000);
  if (n === 45) setRate({ userId: sophie.id, bucket: 'savings', annualRate: '0.03', rateType: 'variable', effectiveFrom: addDays(day, 14), note: 'Loyalty increase' }, admin);
  if (n === 70) {
    const id = requestWithdrawal({ userId: james.id, amount: 2_000_00, recipientId: james.la, sourceBucket: 'available', reference: 'Car service', idempotencyKey: newIdempotencyKey(), identityVerified: true }, { id: james.id });
    await approvePayment(id, { bankAccountId: operating, mfaVerified: true }, admin);
    await confirmPayment(id, admin);
  }
  if (n === 95) revalue(gilt, investments().find((i) => i.id === gilt)!.currentValue - 186_40, admin, day);
  if (n === 120) {
    // Demonstrates failed-payment handling: the simulated bank rejects references containing FAIL.
    const id = requestWithdrawal({ userId: eleanor.id, amount: 750_00, recipientId: eleanor.la, sourceBucket: 'available', reference: 'FAIL test', idempotencyKey: newIdempotencyKey(), identityVerified: true }, { id: eleanor.id });
    await approvePayment(id, { bankAccountId: operating, mfaVerified: true }, admin).catch(() => {});
  }
  if (n === 150) {
    simulateIncoming(operating, 250_00, 'M Hobbs', 'Birthday gift', day);
    await importTransactions(operating, admin, day);
  }
}

// Present-day state: pending card authorisations, a withdrawal awaiting approval.
setBusinessDate(end);
importCardTransaction(eleanor.card, { externalId: `SIMCARD-${++ext}`, date: end, merchant: 'Waitrose', amount: 86_40, status: 'pending' }, null);
importCardTransaction(sophie.card, { externalId: `SIMCARD-${++ext}`, date: end, merchant: 'Trainline', amount: 64_20, status: 'pending' }, null);
requestWithdrawal({ userId: sophie.id, amount: 1_500_00, recipientId: sophie.la, sourceBucket: 'savings', reference: 'House deposit', idempotencyKey: newIdempotencyKey(), identityVerified: true }, { id: sophie.id });
setBusinessDate(null);

const totals = members.map((m) => ({ name: m.name, ...memberPosition(m.id) }));
console.log('\nSandbox seeded through', today());
console.table(totals.map((t) => ({ member: t.name, available: t.available / 100, savings: t.savings / 100, reserved: t.reserved / 100, cardOutstanding: t.cardOutstanding / 100 })));
console.log(`\nLogins (password: ${PASSWORD})`);
console.log('  admin@hobbs.example     — administrator');
console.log('  auditor@hobbs.example   — read-only auditor');
console.log('  eleanor@hobbs.example, james@hobbs.example, sophie@hobbs.example — family members');
console.log('Each login sets up two-step verification on first sign-in.\n');
