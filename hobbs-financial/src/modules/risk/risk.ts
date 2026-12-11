import { db } from '../../db/db.ts';
import { D, formatGBP, formatRate, roundPence } from '../../lib/money.ts';
import { addDays, today } from '../../lib/dates.ts';
import { memberPosition } from '../../ledger/ledger.ts';
import { accruedUnpaid, currentRates } from '../interest/interest.ts';
import { bankAccounts } from '../banking/banking.ts';
import { investments, portfolioSummary, balanceSheet } from '../treasury/treasury.ts';
import { outstandingCardRepayments } from '../cards/cards.ts';

export type Severity = 'ok' | 'warning' | 'critical';
export interface RiskAlert { severity: Severity; title: string; detail: string }

export function getSetting(key: string, fallback: string): string {
  return db().scalar<string>('SELECT value FROM settings WHERE key = ?', key) ?? fallback;
}
export function setSetting(key: string, value: string): void {
  db().run('INSERT INTO settings (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value);
}

/** Deposit protection limit per banking licence (FSCS: £120,000 from 1 Dec 2025). Configurable. */
export function protectionLimit(): number {
  return Number(getSetting('deposit_protection_limit_pence', '12000000'));
}

/** Minimum liquid cover as a share of member balances. */
export function liquidityTarget(): string {
  return getSetting('liquidity_target_ratio', '0.20');
}

export function riskReport(horizonDays = 30) {
  const now = today();
  const horizon = addDays(now, horizonDays);
  const banks = bankAccounts();
  const invs = investments();
  const cash = banks.reduce((s, b) => s + b.ledger_balance, 0);
  const instant = invs.filter((i) => i.liquidity === 'instant').reduce((s, i) => s + i.currentValue, 0);
  const maturing = invs.filter((i) => i.maturity_date && i.maturity_date <= horizon);
  const maturingValue = maturing.reduce((s, i) => s + i.currentValue, 0);
  const notice = invs.filter((i) => i.liquidity === 'notice');
  const noticeWithinHorizon = notice.filter((i) => i.notice_days <= horizonDays).reduce((s, i) => s + i.currentValue, 0);
  const locked = invs.filter((i) => i.liquidity === 'locked' && !(i.maturity_date && i.maturity_date <= horizon)).reduce((s, i) => s + i.currentValue, 0);

  const pendingWithdrawals = db().scalar<number>("SELECT COALESCE(SUM(amount),0) FROM payment_requests WHERE kind <> 'card_repayment' AND status IN ('pending_approval','approved','submitted')") ?? 0;
  const cards = outstandingCardRepayments();
  const cardPayable = cards.reduce((s, c) => s + c.payable, 0);
  const cardPending = cards.reduce((s, c) => s + c.pending, 0);
  const accrued = roundPence(accruedUnpaid());

  let memberBalances = 0;
  const negativeMargins: { name: string; rate: string }[] = [];
  const pf = portfolioSummary();
  for (const m of db().all<{ id: number; full_name: string }>("SELECT id, full_name FROM users WHERE role = 'member'")) {
    const pos = memberPosition(m.id);
    memberBalances += pos.totalClaim;
    const r = currentRates(m.id);
    for (const rate of [r.savings, r.available]) {
      if (rate && new D(rate.annual_rate).gt(pf.weightedYield)) negativeMargins.push({ name: m.full_name, rate: rate.annual_rate });
    }
  }

  const liquidNow = cash + instant;
  const liquidInHorizon = liquidNow + maturingValue + noticeWithinHorizon;
  const obligationsNow = pendingWithdrawals + cardPayable + cardPending;
  const obligationsHorizon = obligationsNow + accrued;
  const coverage = obligationsHorizon > 0 ? new D(liquidNow).div(obligationsHorizon) : null;

  // Exposure per institution (cash + deposits). Gilts/MMFs are not bank deposits.
  const exposure = new Map<string, { institution: string; value: number; protectedPart: number }>();
  const add = (inst: string, value: number, isDeposit: boolean) => {
    const e = exposure.get(inst) ?? { institution: inst, value: 0, protectedPart: 0 };
    e.value += value;
    if (isDeposit) e.protectedPart += value;
    exposure.set(inst, e);
  };
  for (const b of banks) add(b.institution, b.ledger_balance, true);
  for (const i of invs) add(i.institution, i.currentValue, Boolean(i.deposit_protected));
  const limit = protectionLimit();
  const totalAssets = cash + invs.reduce((s, i) => s + i.currentValue, 0);
  const exposures = [...exposure.values()].sort((a, b) => b.value - a.value).map((e) => ({
    ...e,
    share: totalAssets > 0 ? e.value / totalAssets : 0,
    unprotected: Math.max(0, e.protectedPart - limit),
  }));

  const losses = invs.filter((i) => i.gainLoss < 0).map((i) => ({ name: i.name, loss: i.gainLoss, value: i.currentValue }));
  const bs = balanceSheet();

  const alerts: RiskAlert[] = [];
  if (liquidNow < obligationsNow) alerts.push({ severity: 'critical', title: 'Insufficient liquidity', detail: `Liquid funds ${formatGBP(liquidNow)} do not cover current obligations of ${formatGBP(obligationsNow)}.` });
  else if (liquidInHorizon < obligationsHorizon) alerts.push({ severity: 'warning', title: `Liquidity tight over ${horizonDays} days`, detail: `${formatGBP(liquidInHorizon)} available vs ${formatGBP(obligationsHorizon)} due.` });
  const targetCover = roundPence(new D(memberBalances).times(liquidityTarget()));
  if (liquidNow < targetCover) alerts.push({ severity: 'warning', title: 'Below liquidity target', detail: `Liquid funds ${formatGBP(liquidNow)} are below the ${formatRate(liquidityTarget(), 0)} target of ${formatGBP(targetCover)} of member balances.` });
  if (bs.netAssetsAfterAccruals < 0) alerts.push({ severity: 'critical', title: 'Liabilities exceed assets', detail: `Net assets after accrued interest: ${formatGBP(bs.netAssetsAfterAccruals)}.` });
  if (pf.spread.lt(0)) alerts.push({ severity: 'critical', title: 'Negative interest margin', detail: `Portfolio yield ${formatRate(pf.weightedYield)} is below the rate payable ${formatRate(pf.weightedPayableRate)}.` });
  for (const n of negativeMargins) alerts.push({ severity: 'warning', title: 'Member rate above portfolio yield', detail: `${n.name} earns ${formatRate(n.rate)}, above the portfolio yield of ${formatRate(pf.weightedYield)}.` });
  for (const e of exposures) if (e.unprotected > 0) alerts.push({ severity: 'warning', title: `Deposit protection exceeded at ${e.institution}`, detail: `${formatGBP(e.unprotected)} above the ${formatGBP(limit)} protection limit.` });
  for (const e of exposures) if (e.share > 0.5) alerts.push({ severity: 'warning', title: `Concentration: ${e.institution}`, detail: `${(e.share * 100).toFixed(0)}% of assets with one institution.` });
  for (const l of losses) alerts.push({ severity: 'warning', title: `Investment loss: ${l.name}`, detail: `Unrealised loss of ${formatGBP(-l.loss)}.` });
  for (const i of maturing) alerts.push({ severity: 'ok', title: `Maturing: ${i.name}`, detail: `${formatGBP(i.currentValue)} matures on ${i.maturity_date}. Decide whether to reinvest.` });
  const negativeMembers = db().all<{ id: number; full_name: string }>("SELECT id, full_name FROM users WHERE role = 'member'").filter((m) => memberPosition(m.id).available < 0);
  for (const m of negativeMembers) alerts.push({ severity: 'warning', title: `Overspent: ${m.full_name}`, detail: `Available balance ${formatGBP(memberPosition(m.id).available)}.` });

  return {
    horizonDays, cash, instant, maturingValue, noticeWithinHorizon, locked, liquidNow, liquidInHorizon,
    pendingWithdrawals, cardPayable, cardPending, accrued, obligationsNow, obligationsHorizon, coverage, memberBalances,
    exposures, limit, losses, maturing, negativeMargins, balanceSheet: bs, portfolio: pf, alerts,
  };
}

/**
 * Stress test: a share of every member's balance is withdrawn at once.
 * Funds are raised in order: cash → instant-access → notice accounts (after their notice
 * period, with an optional penalty) → early break of locked deposits/sale of gilts (with a haircut).
 */
export function stressTest(withdrawShare: number, opts: { breakHaircut?: number; noticePenalty?: number } = {}) {
  const r = riskReport();
  const invs = investments();
  const demand = roundPence(new D(r.memberBalances).times(withdrawShare)) + r.cardPayable + r.cardPending;
  const breakHaircut = opts.breakHaircut ?? 0.03;
  const noticePenalty = opts.noticePenalty ?? 0.01;
  const tiers = [
    { label: 'Cash at bank', available: r.cash, cost: 0, when: 'Immediately' },
    { label: 'Instant-access investments', available: r.instant, cost: 0, when: 'Same / next day' },
    { label: 'Notice accounts', available: invs.filter((i) => i.liquidity === 'notice').reduce((s, i) => s + i.currentValue, 0), cost: noticePenalty, when: 'After notice period' },
    { label: 'Locked deposits & bonds (early exit)', available: invs.filter((i) => i.liquidity === 'locked').reduce((s, i) => s + i.currentValue, 0), cost: breakHaircut, when: 'Subject to provider terms' },
  ];
  let remaining = demand;
  let losses = 0;
  const steps = tiers.map((t) => {
    const net = roundPence(new D(t.available).times(1 - t.cost));
    const used = Math.min(remaining, Math.max(net, 0));
    const lossHere = t.cost > 0 ? roundPence(new D(used).div(1 - t.cost).minus(used)) : 0;
    remaining -= used;
    losses += lossHere;
    return { ...t, used, loss: lossHere };
  });
  return { withdrawShare, demand, steps, shortfall: Math.max(remaining, 0), losses, survives: remaining <= 0, immediateCover: r.cash + r.instant };
}
