import { db } from '../../db/db.ts';
import { config } from '../../config.ts';
import { D, type Dec, formatGBP, roundPence } from '../../lib/money.ts';
import { addDays, assertDate, daysBetween, nowIso, periodEnd, periodStart, today } from '../../lib/dates.ts';
import { UserError } from '../../lib/errors.ts';
import { ensureAccount, naturalBalance, platformAccount, postEntry, totalByType, movement, memberPosition, PLATFORM } from '../../ledger/ledger.ts';
import { audit, type AuditActor } from '../audit/audit.ts';
import { bankAccount, bankAccounts, mirrorToSimulatedFeed } from '../banking/banking.ts';
import { accruedUnpaid, currentRates } from '../interest/interest.ts';

export type Category = 'easy_access' | 'notice' | 'fixed_term' | 'gilt' | 'money_market' | 'other';
export const CATEGORY_LABELS: Record<Category, string> = {
  easy_access: 'High-interest savings',
  notice: 'Notice account',
  fixed_term: 'Fixed-term deposit',
  gilt: 'Government bonds & gilts',
  money_market: 'Money market fund',
  other: 'Other permitted investment',
};

export interface InvestmentRow {
  id: number; name: string; institution: string; category: Category; annual_yield: string; start_date: string;
  maturity_date: string | null; notice_days: number; liquidity: 'instant' | 'notice' | 'locked'; risk: 'low' | 'medium' | 'high';
  withdrawal_restrictions: string | null; deposit_protected: number; status: string; ledger_account_id: number; is_simulated: number; notes: string | null;
}

export interface InvestmentView extends InvestmentRow {
  invested: number; currentValue: number; interestEarned: number; gainLoss: number; availableLiquidity: number; daysToMaturity: number | null;
}

export function createInvestment(input: {
  name: string; institution: string; category: Category; annualYield: string; startDate: string; maturityDate?: string | null;
  noticeDays?: number; liquidity: 'instant' | 'notice' | 'locked'; risk: 'low' | 'medium' | 'high'; restrictions?: string;
  depositProtected?: boolean; amount: number; fundedFrom: { bankAccountId: number } | 'existing_holding'; notes?: string; isSimulated?: boolean;
}, actor: AuditActor): number {
  if (!input.name.trim() || !input.institution.trim()) throw new UserError('Enter a name and institution');
  assertDate(input.startDate);
  if (input.maturityDate) {
    assertDate(input.maturityDate);
    if (input.maturityDate <= input.startDate) throw new UserError('Maturity must be after the start date');
  }
  if (config.isProduction && input.isSimulated) throw new UserError('Simulated investments are not allowed in production');
  const d = db();
  return d.tx(() => {
    const placeholder = ensureAccount(`AST:INV:pending:${Date.now()}:${Math.random()}`, 'Investment', 'asset');
    const id = d.run(
      `INSERT INTO treasury_investments (name, institution, category, annual_yield, start_date, maturity_date, notice_days, liquidity, risk, withdrawal_restrictions, deposit_protected, ledger_account_id, is_simulated, notes, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      input.name.trim(), input.institution.trim(), input.category, new D(input.annualYield).toString(), input.startDate, input.maturityDate ?? null,
      input.noticeDays ?? 0, input.liquidity, input.risk, input.restrictions ?? null, input.depositProtected ? 1 : 0, placeholder,
      input.isSimulated ? 1 : 0, input.notes ?? null, nowIso()).lastId;
    const acct = ensureAccount(`AST:INV:${id}`, `Investment – ${input.name.trim()}`, 'asset');
    d.run('UPDATE treasury_investments SET ledger_account_id = ? WHERE id = ?', acct, id);
    d.run('DELETE FROM ledger_accounts WHERE id = ?', placeholder);
    if (input.fundedFrom === 'existing_holding') {
      postEntry({ date: input.startDate, description: `Existing holding recorded – ${input.name}`, kind: 'investment_purchase', reference: `INV:${id}`, createdBy: actor.id,
        postings: [{ account: acct, amount: input.amount }, { account: platformAccount('OWNER_CAPITAL'), amount: -input.amount }] });
    } else {
      const b = bankAccount(input.fundedFrom.bankAccountId);
      const cash = naturalBalance(b.ledger_account_id);
      if (input.amount > cash) throw new UserError(`Insufficient cash in ${b.name} (${formatGBP(cash)})`);
      const entry = postEntry({ date: input.startDate, description: `Investment placed – ${input.name}`, kind: 'investment_purchase', reference: `INV:${id}`, createdBy: actor.id,
        postings: [{ account: acct, amount: input.amount }, { account: b.ledger_account_id, amount: -input.amount }] });
      mirrorToSimulatedFeed(b.id, 'out', input.amount, input.institution, `Invest ${input.name}`.slice(0, 40), input.startDate, entry);
    }
    audit(actor, 'treasury.investment.create', 'investment', id, { name: input.name, amount: input.amount, yield: input.annualYield });
    return id;
  });
}

function investmentRow(id: number): InvestmentRow {
  const r = db().one<InvestmentRow>('SELECT * FROM treasury_investments WHERE id = ?', id);
  if (!r) throw new UserError('Investment not found', 404);
  return r;
}

function sumKind(investmentId: number, kind: string, accountCode: string): number {
  return db().scalar<number>(
    `SELECT COALESCE(SUM(-p.amount),0) FROM postings p JOIN journal_entries e ON e.id = p.entry_id JOIN ledger_accounts a ON a.id = p.account_id
     WHERE e.reference = ? AND e.kind = ? AND a.code = ?`, `INV:${investmentId}`, kind, accountCode) ?? 0;
}

export function investmentView(r: InvestmentRow, asOf = today()): InvestmentView {
  const currentValue = naturalBalance(r.ledger_account_id);
  const invested = db().scalar<number>(
    `SELECT COALESCE(SUM(p.amount),0) FROM postings p JOIN journal_entries e ON e.id = p.entry_id
     WHERE p.account_id = ? AND e.kind IN ('investment_purchase','investment_withdrawal')`, r.ledger_account_id) ?? 0;
  const interestEarned = sumKind(r.id, 'investment_income', PLATFORM.INVESTMENT_INCOME.code);
  const gainLoss = sumKind(r.id, 'investment_revaluation', PLATFORM.INVESTMENT_GAINS.code);
  const daysToMaturity = r.maturity_date ? daysBetween(asOf, r.maturity_date) : null;
  const availableLiquidity = r.status !== 'active' ? 0 : r.liquidity === 'instant' ? currentValue
    : r.liquidity === 'notice' ? 0 : daysToMaturity !== null && daysToMaturity <= 0 ? currentValue : 0;
  return { ...r, invested, currentValue, interestEarned, gainLoss, availableLiquidity, daysToMaturity };
}

export function investments(includeClosed = false): InvestmentView[] {
  return db().all<InvestmentRow>(`SELECT * FROM treasury_investments ${includeClosed ? '' : "WHERE status = 'active'"} ORDER BY maturity_date IS NULL, maturity_date, name`)
    .map((r) => investmentView(r));
}

/** Record income actually received or capitalised (e.g. monthly interest added to a deposit). */
export function recordIncome(investmentId: number, amount: number, opts: { toBankAccountId?: number; date?: string; description?: string; idempotencyKey?: string }, actor: AuditActor | null): number {
  const inv = investmentRow(investmentId);
  const target = opts.toBankAccountId ? bankAccount(opts.toBankAccountId).ledger_account_id : inv.ledger_account_id;
  const entry = postEntry({
    date: opts.date, description: opts.description ?? `Income – ${inv.name}`, kind: 'investment_income', reference: `INV:${inv.id}`,
    idempotencyKey: opts.idempotencyKey, createdBy: actor?.id,
    postings: [{ account: target, amount }, { account: platformAccount('INVESTMENT_INCOME'), amount: -amount }],
  });
  if (opts.toBankAccountId) mirrorToSimulatedFeed(opts.toBankAccountId, 'in', amount, inv.institution, `Income ${inv.name}`.slice(0, 40), opts.date, entry);
  audit(actor, 'treasury.income.record', 'investment', inv.id, { amount, capitalised: !opts.toBankAccountId });
  return entry;
}

/** Mark to market: post the difference between ledger value and the new valuation. */
export function revalue(investmentId: number, newValue: number, actor: AuditActor | null, date?: string): number | null {
  const inv = investmentRow(investmentId);
  const diff = newValue - naturalBalance(inv.ledger_account_id);
  if (diff === 0) return null;
  const entry = postEntry({
    date, description: `Revaluation – ${inv.name}`, kind: 'investment_revaluation', reference: `INV:${inv.id}`, createdBy: actor?.id,
    postings: [{ account: inv.ledger_account_id, amount: diff }, { account: platformAccount('INVESTMENT_GAINS'), amount: -diff }],
  });
  audit(actor, 'treasury.revalue', 'investment', inv.id, { newValue, diff });
  return entry;
}

export function recordCost(investmentId: number, amount: number, bankAccountId: number, description: string, actor: AuditActor, date?: string): number {
  const inv = investmentRow(investmentId);
  const b = bankAccount(bankAccountId);
  const entry = postEntry({
    date, description: description || `Fees – ${inv.name}`, kind: 'investment_cost', reference: `INV:${inv.id}`, createdBy: actor.id,
    postings: [{ account: platformAccount('INVESTMENT_COSTS'), amount }, { account: b.ledger_account_id, amount: -amount }],
  });
  mirrorToSimulatedFeed(b.id, 'out', amount, inv.institution, 'Investment fees', date, entry);
  audit(actor, 'treasury.cost.record', 'investment', inv.id, { amount });
  return entry;
}

/** Withdraw part or all of an investment back to a bank account. Respects restrictions. */
export function withdraw(investmentId: number, amount: number, bankAccountId: number, actor: AuditActor, opts: { date?: string; overrideRestriction?: string } = {}): number {
  const inv = investmentView(investmentRow(investmentId), opts.date ?? today());
  if (amount > inv.currentValue) throw new UserError(`Only ${formatGBP(inv.currentValue)} is held`);
  const locked = inv.liquidity === 'locked' && (inv.daysToMaturity ?? 1) > 0;
  if ((locked || inv.liquidity === 'notice') && !opts.overrideRestriction) {
    throw new UserError(`${inv.name} is ${inv.liquidity === 'locked' ? `locked until ${inv.maturity_date}` : `on ${inv.notice_days} days' notice`}. Record why it is being withdrawn early.`);
  }
  const b = bankAccount(bankAccountId);
  const d = db();
  return d.tx(() => {
    const entry = postEntry({
      date: opts.date, description: `Withdrawal from ${inv.name}`, kind: 'investment_withdrawal', reference: `INV:${inv.id}`, createdBy: actor.id,
      postings: [{ account: b.ledger_account_id, amount }, { account: inv.ledger_account_id, amount: -amount }],
    });
    mirrorToSimulatedFeed(b.id, 'in', amount, inv.institution, `Withdraw ${inv.name}`.slice(0, 40), opts.date, entry);
    if (amount === inv.currentValue) d.run("UPDATE treasury_investments SET status = 'closed' WHERE id = ?", inv.id);
    audit(actor, 'treasury.withdraw', 'investment', inv.id, { amount, override: opts.overrideRestriction ?? null });
    return entry;
  });
}

/**
 * Accrue a month of income on each active investment at its stated yield, capitalised into
 * the holding. Use for fixed-rate deposits whose interest is known; replace with actual
 * amounts from statements where they differ (post a revaluation for any difference).
 */
export function accrueMonthlyIncome(period: string, actor: AuditActor | null): { posted: number; total: number } {
  const start = periodStart(period), end = periodEnd(period);
  let posted = 0, total = 0;
  for (const inv of db().all<InvestmentRow>("SELECT * FROM treasury_investments WHERE status = 'active' AND start_date <= ?", end)) {
    const from = inv.start_date > start ? inv.start_date : start;
    const to = inv.maturity_date && inv.maturity_date < end ? inv.maturity_date : end;
    const days = daysBetween(from, to) + (from === inv.start_date ? 0 : 1);
    if (days <= 0) continue;
    const value = naturalBalance(inv.ledger_account_id, from);
    const income = roundPence(new D(value).times(inv.annual_yield).times(days).div(config.dayCountBasis));
    if (income <= 0) continue;
    recordIncome(inv.id, income, { date: to, description: `Income accrued – ${inv.name} (${period})`, idempotencyKey: `invinc:${inv.id}:${period}` }, actor);
    posted++;
    total += income;
  }
  return { posted, total };
}

// ---------------------------------------------------------------- Portfolio analytics

export interface PortfolioSummary {
  cash: number;
  invested: number;
  totalAssets: number;
  weightedYield: Dec;
  memberLiabilities: number;
  weightedPayableRate: Dec;
  projectedAnnualIncome: number;
  projectedAnnualInterestPayable: number;
  projectedAnnualMargin: number;
  spread: Dec;
  byCategory: { category: string; label: string; value: number }[];
}

export function portfolioSummary(): PortfolioSummary {
  const banks = bankAccounts();
  const invs = investments();
  let weightedNum = new D(0);
  let cash = 0, invested = 0;
  for (const b of banks) {
    cash += b.ledger_balance;
    weightedNum = weightedNum.plus(new D(Math.max(b.ledger_balance, 0)).times(b.annual_yield));
  }
  const byCat = new Map<string, number>();
  for (const i of invs) {
    invested += i.currentValue;
    weightedNum = weightedNum.plus(new D(Math.max(i.currentValue, 0)).times(i.annual_yield));
    byCat.set(i.category, (byCat.get(i.category) ?? 0) + i.currentValue);
  }
  const totalAssets = cash + invested;
  const weightedYield = totalAssets > 0 ? weightedNum.div(totalAssets) : new D(0);

  let payableNum = new D(0), memberLiabilities = 0;
  for (const m of db().all<{ id: number }>("SELECT id FROM users WHERE role = 'member'")) {
    const pos = memberPosition(m.id);
    const rates = currentRates(m.id);
    memberLiabilities += pos.totalClaim;
    payableNum = payableNum.plus(new D(Math.max(pos.savings, 0)).times(rates.savings?.annual_rate ?? 0));
    payableNum = payableNum.plus(new D(Math.max(pos.available, 0)).times(rates.available?.annual_rate ?? 0));
  }
  const weightedPayableRate = memberLiabilities > 0 ? payableNum.div(memberLiabilities) : new D(0);
  const projectedAnnualIncome = roundPence(weightedNum);
  const projectedAnnualInterestPayable = roundPence(payableNum);
  const byCategory = [{ category: 'cash', label: 'Cash reserves', value: cash }, ...[...byCat].map(([c, v]) => ({ category: c, label: CATEGORY_LABELS[c as Category], value: v }))];
  return {
    cash, invested, totalAssets, weightedYield, memberLiabilities, weightedPayableRate,
    projectedAnnualIncome, projectedAnnualInterestPayable, projectedAnnualMargin: projectedAnnualIncome - projectedAnnualInterestPayable,
    spread: weightedYield.minus(weightedPayableRate), byCategory,
  };
}

export interface PnlRow {
  period: string; investmentIncome: number; gains: number; interestExpense: number; investmentCosts: number; operating: number;
  netInterestIncome: number; profit: number;
}

export function pnlForRange(from: string, to: string, period = from.slice(0, 7)): PnlRow {
  const investmentIncome = movement(PLATFORM.INVESTMENT_INCOME.code, from, to);
  const gains = movement(PLATFORM.INVESTMENT_GAINS.code, from, to);
  const interestExpense = movement(PLATFORM.INTEREST_EXPENSE.code, from, to);
  const investmentCosts = movement(PLATFORM.INVESTMENT_COSTS.code, from, to);
  const operating = movement(PLATFORM.OPERATING.code, from, to);
  const netInterestIncome = investmentIncome - interestExpense;
  return { period, investmentIncome, gains, interestExpense, investmentCosts, operating, netInterestIncome,
    profit: investmentIncome + gains - interestExpense - investmentCosts - operating };
}

export function monthlyPnl(months = 12): PnlRow[] {
  const out: PnlRow[] = [];
  const cur = today().slice(0, 7);
  for (let i = months - 1; i >= 0; i--) {
    const [y, m] = cur.split('-').map(Number);
    const p = new Date(Date.UTC(y, m - 1 - i, 1)).toISOString().slice(0, 7);
    out.push(pnlForRange(periodStart(p), periodEnd(p), p));
  }
  return out;
}

export function annualPnl(year: number): PnlRow {
  return pnlForRange(`${year}-01-01`, `${year}-12-31`, String(year));
}

/** Net interest margin over a range: (investment income − interest expense) ÷ average earning assets, annualised. */
export function netInterestMargin(from: string, to: string): Dec {
  const pnl = pnlForRange(from, to);
  const days = daysBetween(from, to) + 1;
  const avgAssets = (totalByType('asset', 'AST:', from) + totalByType('asset', 'AST:', to)) / 2;
  if (avgAssets <= 0) return new D(0);
  return new D(pnl.netInterestIncome).div(avgAssets).times(config.dayCountBasis).div(days);
}

export function balanceSheet() {
  const assets = totalByType('asset');
  const liabilities = totalByType('liability');
  const equity = totalByType('equity');
  const income = totalByType('income');
  const expense = totalByType('expense');
  const retained = income - expense;
  const accrued = roundPence(accruedUnpaid());
  return { assets, liabilities, equity, retained, accruedInterest: accrued, netAssets: assets - liabilities, netAssetsAfterAccruals: assets - liabilities - accrued };
}

export { addDays };
