import { Hono } from 'hono';
import { html, type Html } from '../html.ts';
import { page, pageHead, kpi, card, badge, simTag, csrf, totpField, empty, flash } from '../layout.ts';
import { type AppEnv, requireRole, requireStepUp, actorOf } from '../auth.ts';
import { columnChart, barList, meter } from '../charts.ts';
import { form, idParam, back } from '../util.ts';
import { D, formatGBP, formatGBPCompact, formatRate, parsePounds, parsePercent, roundPence } from '../../lib/money.ts';
import { addDays, addMonths, formatDate, formatDateTime, formatPeriod, formatShortMonth, isPeriod, today } from '../../lib/dates.ts';
import { ForbiddenError, UserError } from '../../lib/errors.ts';
import { db } from '../../db/db.ts';
import { config } from '../../config.ts';
import { entryWithPostings, recentEntries, trialBalance, memberPosition } from '../../ledger/ledger.ts';
import { listMembers } from '../../modules/members/members.ts';
import {
  CATEGORY_LABELS, accrueMonthlyIncome, annualPnl, balanceSheet, createInvestment, investments, monthlyPnl, netInterestMargin, portfolioSummary,
  recordCost, recordIncome, revalue, withdraw, type Category,
} from '../../modules/treasury/treasury.ts';
import { accrueThrough, accruedUnpaid, approveRun, currentRates, prepareMonthlyRun, projectAnnualMargin, rateHistory, rejectRun, runLines, runs } from '../../modules/interest/interest.ts';
import {
  addRule, allocateTransaction, bankAccounts, bankTransactions, createBankAccount, deleteRule, importTransactions, reconcile, reconciliationMessage,
  recordOperatingExpense, recordOwnerCapital, rules,
} from '../../modules/banking/banking.ts';
import { OpenBankingProvider, StarlingProvider, simulateIncoming, starlingConnection, saveStarlingConnection, disconnectStarling, starlingMode, generateStarlingSigningKey, setStarlingSigningKeyUid } from '../../modules/banking/providers.ts';
import { riskReport, stressTest, setSetting, getSetting } from '../../modules/risk/risk.ts';
import { recentAudit, verifyAuditChain, audit } from '../../modules/audit/audit.ts';
import { GATES, attestGate, gateStatus, livePaymentsStatus, revokeGate, type GateId } from '../../modules/compliance/compliance.ts';
import { disableModule, enableModule, moduleStatus, type ModuleId } from '../../modules/expansion/modules.ts';
import { listBackups, runBackup } from '../../backup.ts';
import { randomToken } from '../../lib/crypto.ts';

export const financeRoutes = new Hono<AppEnv>();
financeRoutes.use('*', requireRole('admin', 'auditor'));
financeRoutes.use('*', async (c, next) => {
  if (c.req.method !== 'GET' && c.get('user')!.role !== 'admin') throw new ForbiddenError('Auditors have read-only access');
  await next();
});

const A = (c: any, title: string, body: Html, active: string) => c.html(page(c, { title, body, area: 'admin', active, wide: true }));

// ---------------------------------------------------------------- Treasury

financeRoutes.get('/treasury', (c) => {
  const pf = portfolioSummary();
  const invs = investments();
  const banks = bankAccounts();
  const bs = balanceSheet();
  const year = Number(today().slice(0, 4));
  const ytd = annualPnl(year);
  const body = html`${pageHead('Treasury', 'Where the capital is held, what it earns, and what it costs')}
    <div class="kpis">
      ${kpi('Total treasury assets', formatGBPCompact(pf.totalAssets), `Cash ${formatGBPCompact(pf.cash)} · invested ${formatGBPCompact(pf.invested)}`, 'gold')}
      ${kpi('Weighted average yield', formatRate(pf.weightedYield), 'Across cash and investments')}
      ${kpi('Weighted rate payable', formatRate(pf.weightedPayableRate), `On ${formatGBPCompact(pf.memberLiabilities)} of member balances`)}
      ${kpi('Spread', formatRate(pf.spread), pf.spread.lt(0) ? 'Negative — paying more than earning' : 'Yield above rate payable', pf.spread.lt(0) ? 'bad' : 'good')}
      ${kpi('Projected annual income', formatGBP(pf.projectedAnnualIncome), 'At current yields and balances')}
      ${kpi('Projected annual interest payable', formatGBP(pf.projectedAnnualInterestPayable))}
      ${kpi('Projected annual interest margin', formatGBP(pf.projectedAnnualMargin), undefined, pf.projectedAnnualMargin < 0 ? 'bad' : 'good')}
      ${kpi(`Retained profit ${year} to date`, formatGBP(ytd.profit), `After interest ${formatGBP(ytd.interestExpense)}, costs ${formatGBP(ytd.investmentCosts)}, expenses ${formatGBP(ytd.operating)}`, ytd.profit < 0 ? 'bad' : 'default')}
    </div>
    <div class="grid-2">
      ${card('Allocation by type', barList(pf.byCategory.map((b) => ({ label: b.label, value: b.value }))))}
      ${card('Retained profit bridge (year to date)', html`<table class="table bridge"><tbody>
        <tr><td>Investment income</td><td class="num pos">${formatGBP(ytd.investmentIncome)}</td></tr>
        <tr><td>Gains / (losses) on investments</td><td class="num ${ytd.gains < 0 ? 'neg' : 'pos'}">${formatGBP(ytd.gains)}</td></tr>
        <tr><td>Interest paid to family members</td><td class="num neg">−${formatGBP(ytd.interestExpense)}</td></tr>
        <tr><td>Investment costs & fees</td><td class="num neg">−${formatGBP(ytd.investmentCosts)}</td></tr>
        <tr><td>Operating expenses</td><td class="num neg">−${formatGBP(ytd.operating)}</td></tr>
        <tr class="total"><td>Retained profit</td><td class="num">${formatGBP(ytd.profit)}</td></tr>
        <tr class="sub"><td>Interest accrued to members, not yet paid</td><td class="num">−${formatGBP(bs.accruedInterest)}</td></tr>
        <tr class="sub"><td>Profit after accrued interest</td><td class="num">${formatGBP(ytd.profit - bs.accruedInterest)}</td></tr></tbody></table>
        <p class="fine">Run-rate at today's balances: ${formatGBP(pf.totalAssets)} of assets earning ${formatRate(pf.weightedYield)} = ${formatGBP(pf.projectedAnnualIncome)} a year; ${formatGBP(pf.memberLiabilities)} of member balances at ${formatRate(pf.weightedPayableRate)} = ${formatGBP(pf.projectedAnnualInterestPayable)}; gross interest margin ${formatGBP(pf.projectedAnnualMargin)} before costs.</p>`)}
    </div>
    ${card('Investments', invs.length ? html`<div class="table-wrap"><table class="table dense">
      <thead><tr><th>Investment</th><th>Type</th><th class="num">Invested</th><th class="num">Current value</th><th class="num">Yield</th><th class="num">Interest earned</th><th>Maturity</th><th>Liquidity</th><th>Risk</th><th class="num">Available now</th></tr></thead>
      <tbody>${invs.map((i) => html`<tr>
        <td><a class="link" href="/admin/treasury/${i.id}">${i.name}</a> ${simTag(i.is_simulated)}<small class="block muted">${i.institution}${i.withdrawal_restrictions ? ` · ${i.withdrawal_restrictions}` : ''}</small></td>
        <td>${CATEGORY_LABELS[i.category]}</td><td class="num">${formatGBP(i.invested)}</td>
        <td class="num">${formatGBP(i.currentValue)}${i.gainLoss ? html`<small class="block ${i.gainLoss < 0 ? 'neg' : 'pos'}">${formatGBP(i.gainLoss)}</small>` : ''}</td>
        <td class="num">${formatRate(i.annual_yield)}</td><td class="num">${formatGBP(i.interestEarned)}</td>
        <td class="nowrap">${i.maturity_date ? html`${formatDate(i.maturity_date)}<small class="block muted">${i.daysToMaturity} days</small>` : 'None'}</td>
        <td>${badge(i.liquidity)}${i.notice_days ? html`<small class="block">${i.notice_days} days</small>` : ''}</td><td>${badge(i.risk)}</td>
        <td class="num">${formatGBP(i.availableLiquidity)}</td></tr>`)}</tbody></table></div>` : empty('No investments recorded'))}
    ${card('Cash reserves (bank accounts)', html`<div class="table-wrap"><table class="table"><thead><tr><th>Account</th><th>Provider</th><th class="num">Ledger balance</th><th class="num">Yield</th></tr></thead><tbody>
      ${banks.map((b) => html`<tr><td>${b.name} ${simTag(b.is_simulated)}<small class="block muted">${b.institution}</small></td><td>${b.provider.replace('_', ' ')}</td><td class="num">${formatGBP(b.ledger_balance)}</td><td class="num">${formatRate(b.annual_yield)}</td></tr>`)}</tbody></table></div>`)}
    <div class="grid-2">
      ${card('Add an investment', html`<form method="post" action="/admin/treasury" class="stack">${csrf(c)}
        <div class="row"><label class="field"><span>Name</span><input name="name" required maxlength="80"></label><label class="field"><span>Institution</span><input name="institution" required maxlength="60"></label></div>
        <div class="row"><label class="field"><span>Type</span><select name="category">${Object.entries(CATEGORY_LABELS).map(([k, v]) => html`<option value="${k}">${v}</option>`)}</select></label>
        <label class="field"><span>Amount (£)</span><input name="amount" inputmode="decimal" required></label><label class="field"><span>Annual yield %</span><input name="yield" inputmode="decimal" required></label></div>
        <div class="row"><label class="field"><span>Start</span><input type="date" name="start_date" value="${today()}" required></label><label class="field"><span>Maturity</span><input type="date" name="maturity_date"></label>
        <label class="field"><span>Notice days</span><input name="notice_days" inputmode="numeric" value="0"></label></div>
        <div class="row"><label class="field"><span>Liquidity</span><select name="liquidity"><option value="instant">Instant access</option><option value="notice">Notice</option><option value="locked">Locked until maturity</option></select></label>
        <label class="field"><span>Risk</span><select name="risk"><option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option></select></label>
        <label class="field"><span>Funded from</span><select name="funded_from">${banks.map((b) => html`<option value="${b.id}">${b.name} (${formatGBP(b.ledger_balance)})</option>`)}<option value="existing">Existing holding (owner's capital)</option></select></label></div>
        <label class="field"><span>Withdrawal restrictions</span><input name="restrictions" maxlength="120"></label>
        <label class="check"><input type="checkbox" name="protected" value="1"> Protected deposit (FSCS-covered bank or building society)</label>
        ${totpField()}<button class="btn primary" type="submit">Record investment</button></form>`)}
      <div class="stack">
        ${card('Monthly investment income', html`<form method="post" action="/admin/treasury/accrue" class="row wrap">${csrf(c)}
          <label class="field"><span>Month</span><input type="month" name="period" value="${addMonths(today().slice(0, 7), -1)}" required></label><button class="btn">Accrue income at stated yields</button></form>
          <p class="fine">Recognises a month of income on each holding at its stated yield (idempotent per month). Record actual amounts or revaluations on each investment where they differ.</p>`)}
        ${card("Owner's capital & expenses", html`<form method="post" action="/admin/treasury/capital" class="stack">${csrf(c)}
          <div class="row"><label class="field"><span>Type</span><select name="type"><option value="capital">Owner's capital in</option><option value="expense">Operating expense</option></select></label>
          <label class="field"><span>Amount (£)</span><input name="amount" inputmode="decimal" required></label>
          <label class="field"><span>Bank account</span><select name="bank_account_id">${banks.map((b) => html`<option value="${b.id}">${b.name}</option>`)}</select></label></div>
          <label class="field"><span>Description</span><input name="description" maxlength="100" placeholder="e.g. Hosting, accountancy"></label>
          ${totpField()}<button class="btn" type="submit">Record</button></form>`)}
      </div>
    </div>`;
  return A(c, 'Treasury', body, '/admin/treasury');
});

financeRoutes.post('/treasury', async (c) => {
  const f = await form(c);
  requireStepUp(c, f.totp);
  const cat = (Object.keys(CATEGORY_LABELS).includes(f.category) ? f.category : 'other') as Category;
  const id = createInvestment({
    name: f.name ?? '', institution: f.institution ?? '', category: cat, annualYield: parsePercent(f.yield), startDate: f.start_date ?? today(),
    maturityDate: f.maturity_date || null, noticeDays: Number(f.notice_days) || 0, liquidity: (['instant', 'notice', 'locked'].includes(f.liquidity) ? f.liquidity : 'instant') as any,
    risk: (['low', 'medium', 'high'].includes(f.risk) ? f.risk : 'low') as any, restrictions: f.restrictions, depositProtected: f.protected === '1',
    amount: parsePounds(f.amount), fundedFrom: f.funded_from === 'existing' ? 'existing_holding' : { bankAccountId: Number(f.funded_from) }, isSimulated: config.isSandbox,
  }, actorOf(c));
  flash(c, 'ok', 'Investment recorded.');
  return c.redirect(`/admin/treasury/${id}`, 303);
});

financeRoutes.post('/treasury/accrue', async (c) => {
  const f = await form(c);
  if (!isPeriod(f.period ?? '')) throw new UserError('Choose a month');
  const r = accrueMonthlyIncome(f.period, actorOf(c));
  flash(c, 'ok', `Recognised ${formatGBP(r.total)} across ${r.posted} holding(s).`);
  return c.redirect('/admin/treasury', 303);
});

financeRoutes.post('/treasury/capital', async (c) => {
  const f = await form(c);
  requireStepUp(c, f.totp);
  const amount = parsePounds(f.amount);
  if (f.type === 'expense') recordOperatingExpense(Number(f.bank_account_id), amount, f.description ?? '', actorOf(c));
  else recordOwnerCapital(Number(f.bank_account_id), amount, actorOf(c));
  flash(c, 'ok', 'Recorded.');
  return c.redirect('/admin/treasury', 303);
});

financeRoutes.get('/treasury/:id', (c) => {
  const id = idParam(c);
  const inv = investments(true).find((i) => i.id === id);
  if (!inv) throw new UserError('Investment not found', 404);
  const banks = bankAccounts();
  const entries = db().all<any>("SELECT e.*, (SELECT SUM(amount) FROM postings p WHERE p.entry_id = e.id AND p.account_id = ?) AS amt FROM journal_entries e WHERE e.reference = ? ORDER BY e.entry_date DESC, e.id DESC", inv.ledger_account_id, `INV:${id}`);
  const bankOpts = banks.map((b) => html`<option value="${b.id}">${b.name}</option>`);
  const body = html`${pageHead(inv.name, html`${inv.institution} · ${CATEGORY_LABELS[inv.category]} ${badge(inv.status)} ${simTag(inv.is_simulated)}`)}
    <div class="kpis">
      ${kpi('Current value', formatGBP(inv.currentValue), undefined, 'gold')}${kpi('Invested', formatGBP(inv.invested))}
      ${kpi('Interest earned', formatGBP(inv.interestEarned))}${kpi('Gains / losses', formatGBP(inv.gainLoss), undefined, inv.gainLoss < 0 ? 'bad' : 'default')}
      ${kpi('Annual yield', formatRate(inv.annual_yield))}${kpi('Maturity', inv.maturity_date ? formatDate(inv.maturity_date) : 'None', inv.daysToMaturity !== null ? `${inv.daysToMaturity} days` : undefined)}
      ${kpi('Liquidity', inv.liquidity, inv.withdrawal_restrictions ?? undefined)}${kpi('Available now', formatGBP(inv.availableLiquidity))}
    </div>
    <div class="grid-2">
      ${card('Record income received', html`<form method="post" action="/admin/treasury/${id}/income" class="stack">${csrf(c)}
        <label class="field"><span>Amount (£)</span><input name="amount" inputmode="decimal" required></label>
        <label class="field"><span>Paid to</span><select name="to"><option value="">Added to the holding (capitalised)</option>${bankOpts}</select></label>
        <label class="field"><span>Date</span><input type="date" name="date" value="${today()}"></label><button class="btn">Record income</button></form>`)}
      ${card('Revalue (mark to market)', html`<form method="post" action="/admin/treasury/${id}/revalue" class="stack">${csrf(c)}
        <label class="field"><span>New market value (£)</span><input name="value" inputmode="decimal" required value="${(inv.currentValue / 100).toFixed(2)}"></label>
        <label class="field"><span>Date</span><input type="date" name="date" value="${today()}"></label><button class="btn">Revalue</button></form>`)}
      ${card('Fees & costs', html`<form method="post" action="/admin/treasury/${id}/cost" class="stack">${csrf(c)}
        <label class="field"><span>Amount (£)</span><input name="amount" inputmode="decimal" required></label>
        <label class="field"><span>Paid from</span><select name="bank_account_id">${bankOpts}</select></label>
        <label class="field"><span>Description</span><input name="description" maxlength="80"></label><button class="btn">Record cost</button></form>`)}
      ${card('Withdraw / mature', html`<form method="post" action="/admin/treasury/${id}/withdraw" class="stack">${csrf(c)}
        <label class="field"><span>Amount (£)</span><input name="amount" inputmode="decimal" required value="${(inv.currentValue / 100).toFixed(2)}"></label>
        <label class="field"><span>To</span><select name="bank_account_id">${bankOpts}</select></label>
        ${inv.liquidity !== 'instant' ? html`<label class="field"><span>Reason for early withdrawal (if before maturity / without notice)</span><input name="override" maxlength="140"></label>` : ''}
        ${totpField()}<button class="btn">Withdraw</button></form>`)}
    </div>
    ${card('Ledger history', html`<div class="table-wrap"><table class="table"><thead><tr><th>Date</th><th>Entry</th><th>Kind</th><th class="num">Effect on holding</th></tr></thead><tbody>
      ${entries.map((e) => html`<tr><td>${formatDate(e.entry_date)}</td><td><a class="link" href="/admin/reports/entry/${e.id}">${e.description}</a></td><td>${e.kind.replace(/_/g, ' ')}</td><td class="num">${e.amt ? formatGBP(e.amt) : '—'}</td></tr>`)}</tbody></table></div>`)}`;
  return A(c, inv.name, body, '/admin/treasury');
});

financeRoutes.post('/treasury/:id/income', async (c) => {
  const f = await form(c);
  recordIncome(idParam(c), parsePounds(f.amount), { toBankAccountId: f.to ? Number(f.to) : undefined, date: f.date || undefined }, actorOf(c));
  flash(c, 'ok', 'Income recorded.');
  return back(c, '/admin/treasury');
});
financeRoutes.post('/treasury/:id/revalue', async (c) => {
  const f = await form(c);
  revalue(idParam(c), parsePounds(f.value, { allowZero: true }), actorOf(c), f.date || undefined);
  flash(c, 'ok', 'Revaluation posted.');
  return back(c, '/admin/treasury');
});
financeRoutes.post('/treasury/:id/cost', async (c) => {
  const f = await form(c);
  recordCost(idParam(c), parsePounds(f.amount), Number(f.bank_account_id), f.description ?? '', actorOf(c));
  flash(c, 'ok', 'Cost recorded.');
  return back(c, '/admin/treasury');
});
financeRoutes.post('/treasury/:id/withdraw', async (c) => {
  const f = await form(c);
  requireStepUp(c, f.totp);
  withdraw(idParam(c), parsePounds(f.amount), Number(f.bank_account_id), actorOf(c), { overrideRestriction: f.override?.trim() || undefined });
  flash(c, 'ok', 'Withdrawal recorded.');
  return back(c, '/admin/treasury');
});

// ---------------------------------------------------------------- Interest

financeRoutes.get('/interest', (c) => {
  const members = listMembers();
  const allRuns = runs();
  const pf = portfolioSummary();
  const lastAccrual = db().scalar<string>('SELECT MAX(accrual_date) FROM interest_accruals');
  const sel = Number(c.req.query('run')) || allRuns.find((r) => r.status === 'pending_approval')?.id;
  const lines = sel ? runLines(sel) : [];
  const selRun = allRuns.find((r) => r.id === sel);
  const q = c.req.query();
  const ill = projectAnnualMargin(q.capital ? parsePounds(q.capital) : 10_000_000, q.yield ? parsePercent(q.yield) : '0.05', q.pay ? parsePercent(q.pay) : '0.03');
  const body = html`${pageHead('Interest engine', html`Daily accrual on end-of-day balances (actual/${config.dayCountBasis}); monthly crediting after approval. Last accrued: <b>${lastAccrual ? formatDate(lastAccrual) : 'never'}</b>`)}
    <div class="kpis">
      ${kpi('Accrued interest liability', formatGBP(roundPence(accruedUnpaid())), 'Accrued, not yet credited', 'gold')}
      ${kpi('Portfolio yield', formatRate(pf.weightedYield))}${kpi('Weighted rate payable', formatRate(pf.weightedPayableRate))}
      ${kpi('Retained margin', formatRate(pf.spread), `≈ ${formatGBP(pf.projectedAnnualMargin)} a year`, pf.spread.lt(0) ? 'bad' : 'good')}
    </div>
    <div class="grid-2">
      ${card('Current rates', html`<div class="table-wrap"><table class="table"><thead><tr><th>Member</th><th>Savings</th><th>Available</th><th class="num">Balance</th><th class="num">Accrued</th></tr></thead><tbody>
        ${members.map((m) => { const r = currentRates(m.id); const p = memberPosition(m.id); return html`<tr><td><a class="link" href="/admin/members/${m.id}">${m.full_name}</a></td>
          <td>${r.savings ? html`${formatRate(r.savings.annual_rate)} ${badge(r.savings.rate_type)}` : '—'}</td><td>${r.available ? html`${formatRate(r.available.annual_rate)} ${badge(r.available.rate_type)}` : '—'}</td>
          <td class="num">${formatGBP(p.totalClaim)}</td><td class="num">${formatGBP(roundPence(accruedUnpaid(m.id)))}</td></tr>`; })}</tbody></table></div>
        <p class="fine">Change a member's rate from their page. Rates can't be changed retrospectively or during a fixed term.</p>`)}
      ${card('Run interest', html`
        <form method="post" action="/admin/interest/accrue" class="row wrap">${csrf(c)}<button class="btn">Accrue up to yesterday</button></form>
        <form method="post" action="/admin/interest/prepare" class="row wrap">${csrf(c)}
          <label class="field"><span>Month to credit</span><input type="month" name="period" value="${addMonths(today().slice(0, 7), -1)}" required></label>
          <button class="btn primary">Prepare monthly run</button></form>
        <p class="fine">Preparing a run totals each member's daily accruals (plus sub-penny remainders carried from the previous month), rounds down to whole pence and carries the remainder forward. Nothing is credited until you approve.</p>`)}
    </div>
    <div class="grid-2">
      ${card('Monthly runs', allRuns.length ? html`<div class="table-wrap"><table class="table"><thead><tr><th>Month</th><th>Status</th><th class="num">Total</th><th>Decided</th></tr></thead><tbody>
        ${allRuns.map((r) => html`<tr class="${r.id === sel ? 'selected' : ''}"><td><a class="link" href="/admin/interest?run=${r.id}">${formatPeriod(r.period)}</a></td><td>${badge(r.status)}</td><td class="num">${formatGBP(r.total_pence)}</td><td><small>${r.decided_at ? `${formatDateTime(r.decided_at)} · ${r.decided_name ?? ''}` : '—'}</small></td></tr>`)}</tbody></table></div>` : empty('No runs yet'))}
      ${selRun ? card(`Run — ${formatPeriod(selRun.period)}`, html`<div class="table-wrap"><table class="table"><thead><tr><th>Member</th><th class="num">Accrued</th><th class="num">Carried in</th><th class="num">Credit</th><th class="num">Carry out</th></tr></thead><tbody>
        ${lines.map((l) => html`<tr><td>${l.full_name}</td><td class="num">${new D(l.accrued).div(100).toFixed(4)}</td><td class="num">${new D(l.carried_in).div(100).toFixed(4)}</td><td class="num"><b>${formatGBP(l.credited_pence)}</b></td><td class="num">${new D(l.carry_out).div(100).toFixed(4)}</td></tr>`)}</tbody></table></div>
        ${selRun.status === 'pending_approval' ? html`<div class="grid-2">
          <form method="post" action="/admin/interest/runs/${selRun.id}/approve" class="stack" data-confirm="Credit ${formatGBP(selRun.total_pence)} of interest?">${csrf(c)}${totpField()}<button class="btn primary">Approve & credit</button></form>
          <form method="post" action="/admin/interest/runs/${selRun.id}/reject" class="stack">${csrf(c)}<label class="field"><span>Reason</span><input name="reason" required></label><button class="btn danger">Reject</button></form></div>` : ''}`) : ''}
    </div>
    ${card('Illustration calculator', html`<form method="get" action="/admin/interest" class="row wrap">
      <label class="field"><span>Capital (£)</span><input name="capital" value="${q.capital ?? '100000'}" inputmode="decimal"></label>
      <label class="field"><span>Portfolio return %</span><input name="yield" value="${q.yield ?? '5'}" inputmode="decimal"></label>
      <label class="field"><span>Paid to family %</span><input name="pay" value="${q.pay ?? '3'}" inputmode="decimal"></label><button class="btn">Calculate</button></form>
      <div class="kpis small">${kpi('Gross annual interest income', formatGBP(ill.grossIncome))}${kpi('Annual interest payable', formatGBP(ill.interestPayable))}${kpi('Gross interest profit', formatGBP(ill.grossProfit), undefined, ill.grossProfit < 0 ? 'bad' : 'good')}</div>
      <p class="fine">Illustrative only — before investment costs, operating expenses and tax.</p>`)}
    ${card('Rate history (all members)', html`<div class="table-wrap"><table class="table"><thead><tr><th>From</th><th>Member</th><th>Balance</th><th>Rate</th><th>Type</th><th>Set</th></tr></thead><tbody>
      ${rateHistory().map((r) => html`<tr><td>${formatDate(r.effective_from)}</td><td>${r.full_name}</td><td>${r.bucket}</td><td>${formatRate(r.annual_rate)}</td><td>${badge(r.rate_type)}${r.fixed_until ? html` <small>to ${formatDate(r.fixed_until)}</small>` : ''}</td><td><small>${formatDateTime(r.created_at)}</small></td></tr>`)}</tbody></table></div>`)}`;
  return A(c, 'Interest', body, '/admin/interest');
});

financeRoutes.post('/interest/accrue', (c) => {
  const r = accrueThrough(addDays(today(), -1));
  audit(actorOf(c), 'interest.accrue', undefined, undefined, r);
  flash(c, 'ok', `Accrual complete (${r.rows} balance-days).`);
  return c.redirect('/admin/interest', 303);
});
financeRoutes.post('/interest/prepare', async (c) => {
  const f = await form(c);
  const id = prepareMonthlyRun(f.period ?? '', actorOf(c));
  flash(c, 'ok', 'Run prepared — review and approve.');
  return c.redirect(`/admin/interest?run=${id}`, 303);
});
financeRoutes.post('/interest/runs/:id/approve', async (c) => {
  const f = await form(c);
  requireStepUp(c, f.totp);
  approveRun(idParam(c), actorOf(c));
  flash(c, 'ok', 'Interest credited and members notified.');
  return c.redirect(`/admin/interest?run=${idParam(c)}`, 303);
});
financeRoutes.post('/interest/runs/:id/reject', async (c) => {
  const f = await form(c);
  rejectRun(idParam(c), f.reason ?? '', actorOf(c));
  flash(c, 'ok', 'Run rejected. Accruals are released for a new run.');
  return c.redirect('/admin/interest', 303);
});

// ---------------------------------------------------------------- Banking

financeRoutes.get('/banking', (c) => {
  const banks = bankAccounts();
  const rec = reconcile();
  const unmatched = bankTransactions({ status: 'unmatched' });
  const recent = bankTransactions({ limit: 60 });
  const members = listMembers();
  const conns = db().all<any>('SELECT id, provider, label, status, created_at, consent_expires_at FROM provider_connections ORDER BY id DESC');
  const body = html`${pageHead('Banking', 'Bank connections, statement import, matching and reconciliation')}
    ${card('Reconciliation', html`<div class="table-wrap"><table class="table"><thead><tr><th>Account</th><th class="num">Ledger</th><th class="num">Bank reports</th><th class="num">Difference</th><th>Status</th><th></th></tr></thead><tbody>
      ${rec.map((r) => { const b = banks.find((x) => x.id === r.bankAccountId)!; return html`<tr><td>${r.name} ${simTag(b.is_simulated || (b.provider === 'starling_sandbox' ? 'sandbox_api' : 0))}<small class="block muted">${b.provider.replace('_', ' ')} · synced ${b.last_synced_at ? formatDateTime(b.last_synced_at) : 'never'}</small></td>
        <td class="num">${formatGBP(r.ledgerBalance)}</td><td class="num">${r.providerBalance === null ? '—' : formatGBP(r.providerBalance)}</td><td class="num">${r.difference === null ? '—' : formatGBP(r.difference)}</td>
        <td>${badge(r.difference === 0 ? 'ok' : r.explained ? 'warning' : r.providerBalance === null ? 'pending' : 'critical', reconciliationMessage(r))}</td>
        <td>${b.provider !== 'manual' ? html`<form method="post" action="/admin/banking/${b.id}/sync" class="inline">${csrf(c)}<button class="btn small">Import now</button></form>` : ''}</td></tr>`; })}</tbody></table></div>
      <p class="fine">Ledger balances are Hobbs Financial's own records. "Bank reports" is the balance the bank's API returned at the last import.</p>`)}
    ${card(`Unmatched transactions (${unmatched.length})`, unmatched.length ? html`<div class="table-wrap"><table class="table"><thead><tr><th>Date</th><th>Account</th><th>Counterparty / reference</th><th class="num">Amount</th><th>Allocate</th></tr></thead><tbody>
      ${unmatched.map((t) => html`<tr><td>${formatDate(t.txn_date)}</td><td>${t.bank_name}</td><td>${t.counterparty ?? ''}<small class="block mono">${t.reference ?? ''}</small></td>
        <td class="num ${t.direction === 'out' ? 'neg' : 'pos'}">${t.direction === 'out' ? '−' : '+'}${formatGBP(t.amount)}</td>
        <td><form method="post" action="/admin/banking/txn/${t.id}/allocate" class="inline">${csrf(c)}<select name="allocation" aria-label="Allocation">
          ${t.direction === 'in' ? members.map((m) => html`<option value="member:${m.id}:available">${m.full_name} → available</option><option value="member:${m.id}:savings">${m.full_name} → savings</option>`)
            : members.map((m) => html`<option value="member:${m.id}:available">Paid by ${m.full_name} (from available)</option>`)}
          <option value="owner_capital">Owner's capital</option><option value="operating_expense">Operating expense</option><option value="investment_income">Investment income</option><option value="ignore">Ignore (not ours)</option></select>
          <button class="btn small">Allocate</button></form></td></tr>`)}</tbody></table></div>` : empty('Everything is matched'))}
    <div class="grid-2">
      ${card('Bank accounts', html`<ul class="list">${banks.map((b) => html`<li><span>${b.name}<small>${b.institution} · ${b.provider.replace('_', ' ')}${b.last4 ? ` · •••• ${b.last4}` : ''}</small></span>${simTag(b.is_simulated)}</li>`)}</ul>
        <details class="disclose"><summary>Add a bank account</summary><form method="post" action="/admin/banking/accounts" class="stack">${csrf(c)}
          <div class="row"><label class="field"><span>Name</span><input name="name" required maxlength="60"></label><label class="field"><span>Institution</span><input name="institution" required maxlength="60"></label></div>
          <label class="field"><span>Connection</span><select name="provider">${config.isSandbox ? html`<option value="simulated">Simulated bank (sandbox)</option>` : ''}${config.isProduction ? '' : html`<option value="starling_sandbox">Starling developer sandbox (API)</option>`}<option value="manual">Manual (import statements, pay in your bank app)</option><option value="open_banking">Open Banking provider</option></select></label>
          <div class="row"><label class="field"><span>Starling / provider account UID</span><input name="account_uid" maxlength="64"></label><label class="field"><span>Category UID</span><input name="category_uid" maxlength="64"></label></div>
          <div class="row"><label class="field"><span>Sort code</span><input name="sort_code" maxlength="8" inputmode="numeric"></label><label class="field"><span>Account number</span><input name="account_number" maxlength="8" inputmode="numeric"></label><label class="field"><span>Interest %</span><input name="yield" value="0" inputmode="decimal"></label></div>
          ${totpField()}<button class="btn">Add account</button>
          <p class="fine">For Starling, use “Connect Starling sandbox” instead: it finds the account IDs for you.</p></form></details>`)}
      ${card('Connections', html`<dl class="dl">
        <dt>${starlingLabel()}</dt><dd>${starlingBadge()} ${starlingConnection()?.signing_key_uid || config.starling.signingKeyPath ? badge('ok', 'payments signed automatically') : badge('muted', 'no signing key — payments manual')}</dd>
        <dt>Open Banking</dt><dd>${config.openBanking.clientId ? badge('ok', `${config.openBanking.provider} configured`) : badge('pending', 'not configured')}</dd></dl>
        <a class="btn small" href="/admin/banking/starling">${config.offlineDemo ? 'About Starling in this demo' : config.starling.sandboxToken || starlingConnection() ? `${starlingLabel()}: accounts, token & payments` : `Connect ${starlingLabel()}`}</a>
        ${config.openBanking.clientId ? html`<form method="post" action="/admin/banking/open-banking/connect" class="inline">${csrf(c)}<button class="btn small">Connect a bank via Open Banking</button></form>` : ''}
        ${conns.length ? html`<ul class="list">${conns.map((k) => html`<li><span>${k.label}<small>${k.provider} · ${formatDateTime(k.created_at)}</small></span>${badge(k.status === 'active' ? 'ok' : 'muted', k.status)}</li>`)}</ul>` : ''}
        <p class="fine">Bank authentication and payment approval stay with the bank: consent and strong customer authentication happen on the bank's own screens.</p>`)}
    </div>
    <div class="grid-2">
      ${card('Categorisation rules', html`<div class="table-wrap"><table class="table dense"><thead><tr><th>Pattern</th><th>Category</th><th>Applies to</th><th></th></tr></thead><tbody>
        ${rules().map((r) => html`<tr><td class="mono">${r.pattern}</td><td>${r.category}</td><td>${r.applies_to}</td><td><form method="post" action="/admin/banking/rules/${r.id}/delete" class="inline">${csrf(c)}<button class="btn small ghost" aria-label="Delete rule">✕</button></form></td></tr>`)}</tbody></table></div>
        <form method="post" action="/admin/banking/rules" class="row wrap">${csrf(c)}<label class="field"><span>Pattern</span><input name="pattern" required placeholder="waitrose|ocado"></label><label class="field"><span>Category</span><input name="category" required></label>
          <label class="field"><span>Applies to</span><select name="applies_to"><option value="any">Any</option><option value="card">Cards</option><option value="bank">Bank</option></select></label><button class="btn small">Add rule</button></form>`)}
      ${config.isSandbox && banks.some((b) => b.provider === 'simulated') ? card('Simulate an incoming transfer (sandbox)', html`<form method="post" action="/admin/banking/simulate" class="stack">${csrf(c)}
        <label class="field"><span>Account</span><select name="bank_account_id">${banks.filter((b) => b.provider === 'simulated').map((b) => html`<option value="${b.id}">${b.name}</option>`)}</select></label>
        <div class="row"><label class="field"><span>Amount (£)</span><input name="amount" inputmode="decimal" required></label><label class="field"><span>From</span><input name="counterparty" required value="J Smith"></label></div>
        <label class="field"><span>Reference</span><input name="reference" placeholder="${members[0]?.member_ref ?? 'HF00002'} SAV"></label>
        <button class="btn">Put on simulated bank feed</button><p class="fine">Then click "Import now". Use a member reference to see automatic matching; anything else lands in Unmatched.</p></form>`) : ''}
    </div>
    ${card('Recent bank transactions', html`<div class="table-wrap"><table class="table dense"><thead><tr><th>Date</th><th>Account</th><th>Counterparty</th><th>Category</th><th>Status</th><th class="num">Amount</th></tr></thead><tbody>
      ${recent.map((t) => html`<tr><td>${formatDate(t.txn_date)}</td><td>${t.bank_name}</td><td>${t.counterparty ?? ''}<small class="block mono muted">${t.reference ?? ''}</small></td><td><span class="chip">${t.category}</span></td><td>${badge(t.status)}${t.full_name ? html` <small>${t.full_name}</small>` : ''}</td>
        <td class="num ${t.direction === 'out' ? 'neg' : 'pos'}">${t.direction === 'out' ? '−' : '+'}${formatGBP(t.amount)}</td></tr>`)}</tbody></table></div>`)}`;
  return A(c, 'Banking', body, '/admin/banking');
});

financeRoutes.post('/banking/:id/sync', async (c) => {
  const r = await importTransactions(idParam(c), actorOf(c));
  flash(c, 'ok', `Imported ${r.imported} new transaction(s); ${r.matched} matched automatically.`);
  return c.redirect('/admin/banking', 303);
});

financeRoutes.post('/banking/txn/:id/allocate', async (c) => {
  const f = await form(c);
  const a = f.allocation ?? '';
  if (a.startsWith('member:')) {
    const [, uid, bucket] = a.split(':');
    allocateTransaction(idParam(c), { type: 'member', userId: Number(uid), bucket: bucket === 'savings' ? 'savings' : 'available' }, actorOf(c));
  } else if (a === 'owner_capital' || a === 'investment_income') allocateTransaction(idParam(c), { type: a }, actorOf(c));
  else if (a === 'operating_expense') allocateTransaction(idParam(c), { type: 'operating_expense' }, actorOf(c));
  else allocateTransaction(idParam(c), { type: 'ignore', reason: 'Not a Hobbs Financial transaction' }, actorOf(c));
  flash(c, 'ok', 'Transaction allocated.');
  return c.redirect('/admin/banking', 303);
});

financeRoutes.post('/banking/accounts', async (c) => {
  const f = await form(c);
  requireStepUp(c, f.totp);
  const provider = (['simulated', 'starling_sandbox', 'manual', 'open_banking'].includes(f.provider) && !(config.isProduction && f.provider === 'starling_sandbox') ? f.provider : 'manual') as any;
  createBankAccount({ name: f.name ?? '', institution: f.institution ?? '', provider, externalAccountUid: f.account_uid || undefined, externalCategoryUid: f.category_uid || undefined,
    sortCode: f.sort_code || undefined, accountNumber: f.account_number || undefined, annualYield: f.yield ? parsePercent(f.yield) : '0' }, actorOf(c));
  flash(c, 'ok', 'Bank account added.');
  return c.redirect('/admin/banking', 303);
});

financeRoutes.post('/banking/rules', async (c) => {
  const f = await form(c);
  addRule(f.pattern ?? '', f.category ?? '', (['any', 'card', 'bank'].includes(f.applies_to) ? f.applies_to : 'any') as any, 50, actorOf(c));
  return back(c, '/admin/banking');
});
financeRoutes.post('/banking/rules/:id/delete', (c) => {
  deleteRule(idParam(c), actorOf(c));
  return back(c, '/admin/banking');
});
financeRoutes.post('/banking/simulate', async (c) => {
  if (!config.isSandbox) throw new ForbiddenError('Sandbox only');
  const f = await form(c);
  simulateIncoming(Number(f.bank_account_id), parsePounds(f.amount), f.counterparty || 'Unknown', f.reference || '');
  flash(c, 'ok', 'Placed on the simulated bank feed. Click "Import now" to pull it in.');
  return c.redirect('/admin/banking', 303);
});

const starlingLabel = () => (config.isProduction ? 'Starling' : 'Starling sandbox');

function starlingBadge(): Html {
  if (config.starling.sandboxToken) return badge('ok', 'token set on server');
  const k = starlingConnection();
  if (!k) return badge('pending', 'not connected');
  if (k.last_error) return badge('critical', 'needs attention');
  if (config.isProduction) return badge('ok', 'connected');
  return badge('ok', k.refresh_token_enc ? 'connected · auto-refresh' : 'connected · token expires daily');
}

financeRoutes.get('/banking/starling', async (c) => {
  if (config.offlineDemo) {
    const body = html`${pageHead('Starling sandbox', 'Connecting is not available in the offline demo', html`<a class="btn ghost small" href="/admin/banking">Back to banking</a>`)}
      ${card('Why this page is switched off', html`<p>This demo runs entirely inside your browser, with no server. Starling's API can only be reached from a server, so tokens cannot be used here.</p>
        <p>The Starling customers and transactions you see in this demo were imported from the Starling developer sandbox when the file was built.</p>
        <p>In the hosted version of Hobbs Financial this page is where you connect Starling. It then links the accounts and syncs them every 15 minutes.</p>`)}`;
    return c.html(page(c, { title: 'Starling sandbox', area: 'admin', active: 'banking', body }));
  }
  const live = config.isProduction;
  const k = starlingConnection();
  const envToken = Boolean(config.starling.sandboxToken);
  let accounts: { accountUid: string; defaultCategory: string; name: string; currency: string }[] = [];
  let error: string | null = null;
  if (envToken || k) {
    try { accounts = await new StarlingProvider().listAccounts(); } catch (e) { error = e instanceof Error ? e.message : String(e); }
  }
  const linked = new Set(bankAccounts().filter((b) => b.provider === starlingMode()).map((b) => b.external_account_uid));
  const signing = k?.signing_key_uid ? 'ready' : k?.signing_key_enc ? 'awaiting_uid' : 'none';
  const body = html`${pageHead(starlingLabel(), live ? 'Your Starling account: balances, transactions and payments' : 'Connect the Starling developer sandbox and link its accounts', html`<a class="btn ghost small" href="/admin/banking">Back to banking</a>`)}
    <div class="grid-2">
    ${card('Accounts at Starling', !envToken && !k ? empty('Connect Starling first (form on the right).')
      : error ? html`<p>${badge('critical', 'Could not reach Starling')} ${error}</p><p class="fine">${k?.last_error ?? 'Check the token and try again.'}</p>`
      : !accounts.length ? empty('Starling returned no accounts for this token.')
      : html`<ul class="list">${accounts.map((a) => html`<li><span>${a.name} · ${a.currency}<small>Account ${a.accountUid.slice(0, 8)}…</small></span>
          ${linked.has(a.accountUid) ? badge('ok', 'linked') : html`<form method="post" action="/admin/banking/starling/link" class="inline">${csrf(c)}
            <input type="hidden" name="account_uid" value="${a.accountUid}"><input type="hidden" name="category_uid" value="${a.defaultCategory}"><input type="hidden" name="name" value="${a.name}">
            ${totpField()}<button class="btn small">Link &amp; import</button></form>`}</li>`)}</ul>
        <p class="fine">Linked accounts sync automatically every 15 minutes (read-only).${live ? '' : ' Sandbox data is labelled “Sandbox API” and is not real money.'}</p>`)}
    ${card('Connection', html`
      <p>${starlingBadge()}${k ? html` <small class="muted">since ${formatDateTime(k.created_at)}${!live && k.expires_at && k.access_token_enc ? html` · current token valid until ${formatDateTime(k.expires_at)}` : ''}</small>` : ''}</p>
      ${k?.last_error ? html`<p class="fine">${k.last_error}</p>` : ''}
      ${envToken ? html`<p class="fine">A token is set as a server environment variable; it takes priority over anything entered here.</p>` : ''}
      <form method="post" action="/admin/banking/starling/connect" class="stack" autocomplete="off">${csrf(c)}
        <label class="field"><span>${live ? 'Personal access token' : 'Access token'}</span><input name="access_token" type="password" autocomplete="off" spellcheck="false"></label>
        ${live ? '' : html`<label class="field"><span>Refresh token</span><input name="refresh_token" type="password" autocomplete="off" spellcheck="false"></label>
        <div class="row"><label class="field"><span>Client ID</span><input name="client_id" type="password" autocomplete="off" spellcheck="false"></label>
        <label class="field"><span>Client secret</span><input name="client_secret" type="password" autocomplete="off" spellcheck="false"></label></div>`}
        ${totpField()}<button class="btn">${k ? 'Replace token' : 'Connect'}</button>
        <p class="fine">${live
          ? html`Where to find it: developer.starlingbank.com → Personal Access → Tokens → create a token for the Hobbs Financial account with these permissions: account:read, account-holder-name:read, balance:read, transaction:read, pay-local:create and pay-local:read. It is encrypted on this server and never shown again.`
          : html`Where to find these: developer.starlingbank.com → Sandbox → your sandbox customer (access &amp; refresh token), and Applications → your app (client ID &amp; secret). With the refresh token and client details the app renews the 24-hour access token itself. Everything is encrypted on the server and never shown again.`}</p></form>
      ${k ? html`<form method="post" action="/admin/banking/starling/disconnect" class="inline" data-confirm="Disconnect Starling? Linked accounts stop syncing and payments stop.">${csrf(c)}${totpField()}<button class="btn ghost small">Disconnect</button></form>` : ''}`)}
    </div>
    ${k ? card('Automatic payments (request signing)', html`
      <p>${signing === 'ready' ? badge('ok', 'ready: approved payments are sent automatically') : signing === 'awaiting_uid' ? badge('pending', 'waiting for the Key UID from Starling') : badge('muted', 'off: approved payments are made by you in the Starling app')}</p>
      <p class="fine">Starling only accepts payment instructions signed with a key you have registered with them. Hobbs Financial creates the key here; the private half never leaves this server. Every payment still needs an administrator's approval with an authenticator code${live ? ', and live payments stay blocked until every go-live gate is attested and LIVE_PAYMENTS_ENABLED is on' : ''}.</p>
      ${signing === 'none' ? html`<form method="post" action="/admin/banking/starling/signing-key" class="inline">${csrf(c)}${totpField()}<button class="btn">Create signing key</button></form>` : ''}
      ${signing === 'awaiting_uid' ? html`<ol class="steps">
          <li>Copy this public key: <textarea class="mono" readonly rows="9" aria-label="Public key">${k.signing_public_pem ?? ''}</textarea></li>
          <li>At developer.starlingbank.com go to ${live ? 'Personal Access → Keys' : 'Applications → your app → Keys'} → Add API key → type <b>RSA</b>, paste it and save.</li>
          <li>Starling shows a <b>Key UID</b>. Paste it here:</li></ol>
        <form method="post" action="/admin/banking/starling/signing-key-uid" class="row wrap">${csrf(c)}<label class="field"><span>Key UID</span><input name="key_uid" required autocomplete="off" spellcheck="false"></label>${totpField()}<button class="btn">Save Key UID</button></form>` : ''}
      ${signing === 'ready' ? html`<p class="fine">Key UID ${k.signing_key_uid}. To rotate it, disconnect and reconnect, then create a new key.</p>` : ''}`) : ''}`;
  return c.html(page(c, { title: starlingLabel(), area: 'admin', active: 'banking', body }));
});

financeRoutes.post('/banking/starling/connect', async (c) => {
  const f = await form(c);
  requireStepUp(c, f.totp);
  saveStarlingConnection({ accessToken: f.access_token, refreshToken: config.isProduction ? undefined : f.refresh_token, clientId: config.isProduction ? undefined : f.client_id, clientSecret: config.isProduction ? undefined : f.client_secret });
  audit(actorOf(c), 'bank.starling.connect', undefined, undefined, { mode: starlingMode(), autoRefresh: Boolean(f.refresh_token) && !config.isProduction });
  flash(c, 'ok', 'Starling connection saved.');
  return c.redirect('/admin/banking/starling', 303);
});

financeRoutes.post('/banking/starling/disconnect', async (c) => {
  const f = await form(c);
  requireStepUp(c, f.totp);
  disconnectStarling();
  audit(actorOf(c), 'bank.starling.disconnect');
  flash(c, 'ok', 'Starling disconnected.');
  return c.redirect('/admin/banking/starling', 303);
});

financeRoutes.post('/banking/starling/signing-key', async (c) => {
  const f = await form(c);
  requireStepUp(c, f.totp);
  generateStarlingSigningKey();
  audit(actorOf(c), 'bank.starling.signing_key.create', undefined, undefined, { mode: starlingMode() });
  flash(c, 'ok', 'Signing key created. Register the public key with Starling, then paste the Key UID.');
  return c.redirect('/admin/banking/starling', 303);
});

financeRoutes.post('/banking/starling/signing-key-uid', async (c) => {
  const f = await form(c);
  requireStepUp(c, f.totp);
  setStarlingSigningKeyUid(f.key_uid ?? '');
  audit(actorOf(c), 'bank.starling.signing_key.registered', undefined, undefined, { mode: starlingMode() });
  flash(c, 'ok', 'Key UID saved. Approved payments will now be sent to Starling automatically.');
  return c.redirect('/admin/banking/starling', 303);
});

financeRoutes.post('/banking/starling/link', async (c) => {
  const f = await form(c);
  requireStepUp(c, f.totp);
  const accounts = await new StarlingProvider().listAccounts();
  const a = accounts.find((x) => x.accountUid === f.account_uid && x.defaultCategory === f.category_uid);
  if (!a) throw new UserError('That account was not returned by Starling.');
  const mode = starlingMode();
  if (bankAccounts().some((b) => b.provider === mode && b.external_account_uid === a.accountUid)) throw new UserError('Already linked.');
  const id = createBankAccount({ name: `${starlingLabel()} · ${a.name}`.slice(0, 60), institution: mode === 'starling' ? 'Starling Bank' : 'Starling Bank (sandbox)', provider: mode, externalAccountUid: a.accountUid, externalCategoryUid: a.defaultCategory }, actorOf(c));
  const r = await importTransactions(id, actorOf(c));
  flash(c, 'ok', `Linked. Imported ${r.imported} transaction(s); ${r.matched} matched to members automatically.`);
  return c.redirect('/admin/banking', 303);
});

financeRoutes.post('/banking/open-banking/connect', (c) => {
  const state = randomToken(24);
  db().run('INSERT INTO oauth_states (state, user_id, created_at) VALUES (?,?,?)', state, c.get('user')!.id, new Date().toISOString());
  return c.redirect(OpenBankingProvider.authLink(state), 303);
});

financeRoutes.get('/banking/open-banking/callback', async (c) => {
  const state = c.req.query('state') ?? '';
  const row = db().one<any>('SELECT * FROM oauth_states WHERE state = ?', state);
  db().run('DELETE FROM oauth_states WHERE state = ?', state);
  if (!row || row.user_id !== c.get('user')!.id || Date.now() - Date.parse(row.created_at) > 10 * 60_000) throw new UserError('Connection request expired. Start again.');
  if (c.get('user')!.role !== 'admin') throw new ForbiddenError();
  const code = c.req.query('code');
  if (!code) throw new UserError(`Bank connection was not completed${c.req.query('error') ? `: ${c.req.query('error')}` : ''}`);
  const tok = await new OpenBankingProvider().exchangeCode(code);
  const { encrypt } = await import('../../lib/crypto.ts');
  db().run('INSERT INTO provider_connections (provider, label, access_token_enc, refresh_token_enc, expires_at, consent_expires_at, status, created_at) VALUES (?,?,?,?,?,?,?,?)',
    'open_banking', 'Open Banking connection', encrypt(tok.access_token), encrypt(tok.refresh_token), new Date(Date.now() + tok.expires_in * 1000).toISOString(),
    new Date(Date.now() + 90 * 86400_000).toISOString(), 'active', new Date().toISOString());
  audit(actorOf(c), 'bank.open_banking.connected');
  flash(c, 'ok', 'Bank connected. Add the account under Bank accounts using its provider account ID.');
  return c.redirect('/admin/banking', 303);
});

// ---------------------------------------------------------------- Risk

financeRoutes.get('/risk', (c) => {
  const horizon = Math.min(365, Math.max(7, Number(c.req.query('horizon')) || 30));
  const r = riskReport(horizon);
  const share = Math.min(100, Math.max(5, Number(c.req.query('share')) || 25));
  const st = stressTest(share / 100);
  const target = Number(getSetting('liquidity_target_ratio', '0.20'));
  const cov = r.obligationsHorizon > 0 ? r.liquidNow / r.obligationsHorizon : 0;
  const severe = [25, 50, 75, 100].map((s) => ({ s, t: stressTest(s / 100) }));
  const body = html`${pageHead('Risk management', `Liquidity, concentration, margins and stress tests · ${horizon}-day horizon`)}
    <div class="alerts">${r.alerts.length ? r.alerts.map((a) => html`<div class="alert ${a.severity}"><b>${a.title}</b><span>${a.detail}</span></div>`) : html`<div class="alert ok"><b>No risk alerts</b></div>`}</div>
    <div class="kpis">
      ${kpi('Liquid now', formatGBP(r.liquidNow), `Cash ${formatGBPCompact(r.cash)} + instant ${formatGBPCompact(r.instant)}`, 'gold')}
      ${kpi(`Liquid within ${horizon} days`, formatGBP(r.liquidInHorizon), `incl. maturities ${formatGBPCompact(r.maturingValue)}`)}
      ${kpi('Upcoming withdrawals', formatGBP(r.pendingWithdrawals), 'Requested, not yet paid')}
      ${kpi('Card repayments due', formatGBP(r.cardPayable + r.cardPending), `${formatGBP(r.cardPending)} still pending`)}
      ${kpi('Accrued interest due', formatGBP(r.accrued))}
      ${kpi('Assets vs liabilities', formatGBP(r.balanceSheet.netAssetsAfterAccruals), `Assets ${formatGBPCompact(r.balanceSheet.assets)} · liabilities ${formatGBPCompact(r.balanceSheet.liabilities + r.accrued)}`, r.balanceSheet.netAssetsAfterAccruals < 0 ? 'bad' : 'good')}
    </div>
    <div class="grid-2">
      ${card('Liquidity coverage', html`${meter(cov, 1, Math.max(3, cov * 1.2), 'Liquid funds ÷ obligations due')}
        ${meter(r.memberBalances ? r.liquidNow / r.memberBalances : 0, target, Math.max(0.6, target * 2), 'Liquid funds ÷ member balances')}
        <form method="get" action="/admin/risk" class="row wrap"><label class="field"><span>Horizon (days)</span><input name="horizon" value="${horizon}" inputmode="numeric"></label><input type="hidden" name="share" value="${share}"><button class="btn small">Update</button></form>
        <form method="post" action="/admin/risk/settings" class="row wrap">${csrf(c)}
          <label class="field"><span>Liquidity target % of balances</span><input name="target" value="${(target * 100).toFixed(0)}" inputmode="decimal"></label>
          <label class="field"><span>Deposit protection limit (£)</span><input name="limit" value="${(r.limit / 100).toFixed(0)}" inputmode="decimal"></label><button class="btn small">Save</button></form>`)}
      ${card('Exposure by institution', html`${barList(r.exposures.map((e) => ({ label: e.institution, value: e.value, note: e.unprotected > 0 ? `${formatGBPCompact(e.unprotected)} above protection limit` : undefined })))}
        <p class="fine">Deposit protection limit per banking licence: ${formatGBP(r.limit)} (FSCS limit since 1 December 2025 — check it is current). Note: members' money held via Hobbs Financial is not itself FSCS-protected for them.</p>`)}
    </div>
    ${card('Stress test: simultaneous withdrawals', html`
      <form method="get" action="/admin/risk" class="row wrap"><label class="field"><span>Share of member balances withdrawn at once (%)</span><input type="range" name="share" min="5" max="100" step="5" value="${share}" data-out="share-out"><output id="share-out">${share}%</output></label><input type="hidden" name="horizon" value="${horizon}"><button class="btn small">Run</button></form>
      <div class="kpis small">${kpi('Cash demanded', formatGBP(st.demand), `${share}% of balances + card repayments`)}${kpi('Shortfall', formatGBP(st.shortfall), st.survives ? 'Covered' : 'Not covered', st.survives ? 'good' : 'bad')}${kpi('Cost of raising cash', formatGBP(st.losses), 'Notice penalties / early-exit haircuts', st.losses ? 'warn' : 'default')}</div>
      <div class="table-wrap"><table class="table"><thead><tr><th>Source of funds</th><th>Timing</th><th class="num">Available</th><th class="num">Used</th><th class="num">Cost</th></tr></thead><tbody>
        ${st.steps.map((s) => html`<tr><td>${s.label}</td><td>${s.when}</td><td class="num">${formatGBP(s.available)}</td><td class="num">${formatGBP(s.used)}</td><td class="num">${formatGBP(s.loss)}</td></tr>`)}</tbody></table></div>
      ${columnChart(severe.map((x) => ({ x: `${x.s}%`, y: x.t.shortfall ? -x.t.shortfall : x.t.steps[0].available + x.t.steps[1].available - x.t.demand, tip: `${x.s}% withdrawn\nDemand ${formatGBP(x.t.demand)}\n${x.t.shortfall ? `Shortfall ${formatGBP(x.t.shortfall)}` : 'Fully covered'}` })), { title: 'Surplus or shortfall of immediately liquid funds by scenario', height: 200, width: 1100 })}
      <p class="fine">Bars show immediately-liquid funds left over (blue) or the shortfall after selling everything (red) for each scenario.</p>`)}
    <div class="grid-2">
      ${card('Upcoming maturities', r.maturing.length ? html`<ul class="list">${r.maturing.map((i) => html`<li><span>${i.name}<small>${i.institution}</small></span><span>${formatGBP(i.currentValue)} · ${formatDate(i.maturity_date)}</span></li>`)}</ul>` : empty(`Nothing matures in the next ${horizon} days`))}
      ${card('Investment losses', r.losses.length ? html`<ul class="list">${r.losses.map((l) => html`<li><span>${l.name}</span><span class="neg">${formatGBP(l.loss)}</span></li>`)}</ul>` : empty('No unrealised losses'))}
    </div>`;
  return A(c, 'Risk', body, '/admin/risk');
});

financeRoutes.post('/risk/settings', async (c) => {
  const f = await form(c);
  const t = Number(f.target);
  if (!(t >= 0 && t <= 100)) throw new UserError('Target must be 0–100%');
  setSetting('liquidity_target_ratio', String(t / 100));
  setSetting('deposit_protection_limit_pence', String(parsePounds(f.limit)));
  audit(actorOf(c), 'risk.settings.update', undefined, undefined, { target: t, limit: f.limit });
  flash(c, 'ok', 'Risk settings saved.');
  return c.redirect('/admin/risk', 303);
});

// ---------------------------------------------------------------- Reports

financeRoutes.get('/reports', (c) => {
  const pnl = monthlyPnl(12);
  const year = Number(today().slice(0, 4));
  const years = [year, year - 1].map((y) => annualPnl(y));
  const bs = balanceSheet();
  const tb = trialBalance();
  const entries = recentEntries(60);
  const nim = netInterestMargin(addDays(today(), -364), today());
  const row = (label: string, k: keyof (typeof pnl)[0], neg = false) => html`<tr><td>${label}</td>${pnl.map((p) => html`<td class="num">${neg && (p[k] as number) ? '−' : ''}${formatGBP(p[k] as number)}</td>`)}</tr>`;
  const body = html`${pageHead('Profit & loss, balance sheet and ledger', html`Net interest margin (12 months): <b>${formatRate(nim)}</b>`)}
    ${card('Monthly profit & loss', html`${columnChart(pnl.map((p) => ({ x: formatShortMonth(p.period), y: p.profit })), { title: 'Monthly profit', height: 200, width: 1100 })}
      <div class="table-wrap"><table class="table dense pnl"><thead><tr><th></th>${pnl.map((p) => html`<th class="num">${formatShortMonth(p.period)}</th>`)}</tr></thead><tbody>
      ${row('Investment income', 'investmentIncome')}${row('Gains / (losses)', 'gains')}${row('Interest paid', 'interestExpense', true)}${row('Net interest income', 'netInterestIncome')}
      ${row('Investment costs', 'investmentCosts', true)}${row('Operating expenses', 'operating', true)}<tr class="total"><td>Profit</td>${pnl.map((p) => html`<td class="num ${p.profit < 0 ? 'neg' : ''}">${formatGBP(p.profit)}</td>`)}</tr></tbody></table></div>`)}
    <div class="grid-2">
      ${card('Annual profit & loss', html`<table class="table"><thead><tr><th></th>${years.map((y) => html`<th class="num">${y.period}</th>`)}</tr></thead><tbody>
        <tr><td>Investment income</td>${years.map((y) => html`<td class="num">${formatGBP(y.investmentIncome)}</td>`)}</tr>
        <tr><td>Gains / (losses)</td>${years.map((y) => html`<td class="num">${formatGBP(y.gains)}</td>`)}</tr>
        <tr><td>Interest paid to members</td>${years.map((y) => html`<td class="num">−${formatGBP(y.interestExpense)}</td>`)}</tr>
        <tr><td>Investment costs</td>${years.map((y) => html`<td class="num">−${formatGBP(y.investmentCosts)}</td>`)}</tr>
        <tr><td>Operating expenses</td>${years.map((y) => html`<td class="num">−${formatGBP(y.operating)}</td>`)}</tr>
        <tr class="total"><td>Retained profit</td>${years.map((y) => html`<td class="num">${formatGBP(y.profit)}</td>`)}</tr></tbody></table>`)}
      ${card('Balance sheet', html`<table class="table"><tbody>
        <tr><td>Total assets</td><td class="num">${formatGBP(bs.assets)}</td></tr>
        <tr><td>Total liabilities (member balances, card payables, unallocated)</td><td class="num">${formatGBP(bs.liabilities)}</td></tr>
        <tr><td>Owner's capital</td><td class="num">${formatGBP(bs.equity)}</td></tr>
        <tr><td>Retained earnings</td><td class="num">${formatGBP(bs.retained)}</td></tr>
        <tr class="total"><td>Net assets</td><td class="num">${formatGBP(bs.netAssets)}</td></tr>
        <tr class="sub"><td>Less interest accrued, not yet credited</td><td class="num">−${formatGBP(bs.accruedInterest)}</td></tr>
        <tr class="sub"><td>Net assets after accruals</td><td class="num">${formatGBP(bs.netAssetsAfterAccruals)}</td></tr></tbody></table>
        <p class="fine">Check: assets ${formatGBP(bs.assets)} = liabilities + capital + retained earnings ${formatGBP(bs.liabilities + bs.equity + bs.retained)} ${bs.assets === bs.liabilities + bs.equity + bs.retained ? '✓' : '✗ OUT OF BALANCE'}</p>`)}
    </div>
    ${card('Trial balance', html`<div class="table-wrap"><table class="table dense"><thead><tr><th>Code</th><th>Account</th><th>Type</th><th class="num">Debit</th><th class="num">Credit</th></tr></thead><tbody>
      ${tb.rows.filter((r) => r.balance !== 0).map((r) => html`<tr><td class="mono">${r.code}</td><td>${r.name}${r.member_name ? html` <small class="muted">${r.member_name}</small>` : ''}</td><td>${r.type}</td><td class="num">${r.balance > 0 ? formatGBP(r.balance) : ''}</td><td class="num">${r.balance < 0 ? formatGBP(-r.balance) : ''}</td></tr>`)}
      <tr class="total"><td></td><td>Totals</td><td></td><td class="num">${formatGBP(tb.debits)}</td><td class="num">${formatGBP(tb.credits)}</td></tr></tbody></table></div>
      <p class="fine">${tb.debits === tb.credits ? 'Debits equal credits ✓' : 'LEDGER OUT OF BALANCE'}</p>`)}
    ${card('Journal (latest 60 entries)', html`<div class="table-wrap"><table class="table dense"><thead><tr><th>#</th><th>Date</th><th>Description</th><th>Kind</th><th>Source</th><th class="num">Amount</th></tr></thead><tbody>
      ${entries.map((e) => html`<tr><td><a class="link mono" href="/admin/reports/entry/${e.id}">${e.id}</a></td><td>${formatDate(e.entry_date)}</td><td>${e.description}</td><td>${e.kind.replace(/_/g, ' ')}</td><td>${badge(e.data_source)}</td><td class="num">${formatGBP(e.total)}</td></tr>`)}</tbody></table></div>`)}`;
  return A(c, 'Reports', body, '/admin/reports');
});

financeRoutes.get('/reports/entry/:id', (c) => {
  const { entry, postings } = entryWithPostings(idParam(c));
  if (!entry) throw new UserError('Entry not found', 404);
  const body = html`${pageHead(`Journal entry #${entry.id}`, html`${entry.description} · ${formatDate(entry.entry_date)} ${badge(entry.data_source)}`)}
    ${card('Postings', html`<table class="table"><thead><tr><th>Account</th><th class="num">Debit</th><th class="num">Credit</th></tr></thead><tbody>
      ${postings.map((p) => html`<tr><td><span class="mono">${p.code}</span> ${p.name}</td><td class="num">${p.amount > 0 ? formatGBP(p.amount) : ''}</td><td class="num">${p.amount < 0 ? formatGBP(-p.amount) : ''}</td></tr>`)}</tbody></table>
      <dl class="dl"><dt>Kind</dt><dd>${entry.kind}</dd><dt>Reference</dt><dd class="mono">${entry.reference ?? '—'}</dd><dt>Posted</dt><dd>${formatDateTime(entry.posted_at)}</dd>${entry.reverses_entry_id ? html`<dt>Reverses</dt><dd><a class="link" href="/admin/reports/entry/${entry.reverses_entry_id}">#${entry.reverses_entry_id}</a></dd>` : ''}</dl>`)}`;
  return A(c, `Entry ${entry.id}`, body, '/admin/reports');
});

// ---------------------------------------------------------------- Audit

financeRoutes.get('/audit', (c) => {
  const q = c.req.query('q')?.slice(0, 60);
  const rows = recentAudit(300, q);
  const chain = verifyAuditChain();
  const body = html`${pageHead('Audit history', html`Append-only and hash-chained. ${chain.ok ? badge('ok', `Chain verified · ${chain.checked} records`) : badge('critical', `Chain broken at record ${chain.brokenAt}`)}`)}
    <form method="get" class="row wrap"><label class="field"><span>Search</span><input name="q" value="${q ?? ''}" placeholder="payment, interest, user…"></label><button class="btn small">Filter</button></form>
    ${card('Events', html`<div class="table-wrap"><table class="table dense"><thead><tr><th>When</th><th>Who</th><th>Action</th><th>Subject</th><th>Details</th></tr></thead><tbody>
      ${rows.map((r) => html`<tr><td class="nowrap">${formatDateTime(r.at)}</td><td>${r.full_name ?? r.actor_label ?? 'system'}<small class="block muted">${r.ip ?? ''}</small></td><td class="mono">${r.action}</td><td>${r.entity ?? ''} ${r.entity_id ?? ''}</td><td><small class="mono wrap-any">${(r.details ?? '').slice(0, 240)}</small></td></tr>`)}</tbody></table></div>`)}`;
  return A(c, 'Audit', body, '/admin/audit');
});

// ---------------------------------------------------------------- Compliance & system

financeRoutes.get('/compliance', (c) => {
  const gates = gateStatus();
  const live = livePaymentsStatus();
  const backups = listBackups();
  const body = html`${pageHead('Compliance & go-live controls', 'Live payments and real member deposits stay disabled until every gate is evidenced')}
    <div class="alert ${live.allowed ? 'ok' : 'warning'}"><b>Live payments: ${live.allowed ? 'permitted' : 'disabled'}</b><span>${live.reasons.join(' · ') || 'All conditions met'}</span></div>
    ${card('Go-live gates', html`<ul class="gates">${gates.map((g) => html`<li class="${g.attestation ? 'done' : ''}">
      <div><b>${g.title}</b><p>${g.detail}</p>${g.attestation ? html`<small>Attested by ${g.attestation.full_name} on ${formatDateTime(g.attestation.attested_at)} — ${g.attestation.evidence}</small>` : ''}</div>
      ${g.attestation ? html`<form method="post" action="/admin/compliance/${g.id}/revoke" class="inline">${csrf(c)}<button class="btn small ghost">Revoke</button></form>`
        : html`<form method="post" action="/admin/compliance/${g.id}/attest" class="stack">${csrf(c)}<input name="evidence" required minlength="10" placeholder="Evidence: document, date, who provided it" aria-label="Evidence"><input name="totp" inputmode="numeric" maxlength="6" placeholder="Authenticator code" required aria-label="Authenticator code"><button class="btn small">Attest</button></form>`}</li>`)}</ul>`)}
    <div class="grid-2">
      ${card('Security controls in place', html`<ul class="checks">
        <li class="ok"><b>MFA</b> TOTP required for every login; fresh code required for payments, approvals, rate and limit changes</li>
        <li class="ok"><b>Access control</b> Roles: administrator, auditor (read-only), family member</li>
        <li class="ok"><b>Encryption</b> Bank details, MFA secrets and provider tokens encrypted with AES-256-GCM; key held outside the database</li>
        <li class="ok"><b>Credentials</b> Bank API tokens only in server environment variables; never sent to the browser</li>
        <li class="ok"><b>Ledger</b> Double-entry, integer pence, immutable postings (database triggers), corrections by reversal</li>
        <li class="ok"><b>Audit</b> Append-only, SHA-256 hash-chained audit log</li>
        <li class="ok"><b>Payments</b> Idempotency keys, duplicate detection, reservations, no automated approval path</li>
        <li class="ok"><b>Web</b> Strict CSP, SameSite=Strict cookies, CSRF tokens, session rotation, idle timeout, login lockout</li></ul>`)}
      ${card('Backups', html`<form method="post" action="/admin/compliance/backup" class="inline">${csrf(c)}<button class="btn small">Back up now</button></form>
        ${backups.length ? html`<ul class="list">${backups.slice(0, 8).map((b) => html`<li><span class="mono">${b.path.split('/').pop()}</span><small>${formatDateTime(b.created_at)} · ${(b.bytes / 1024).toFixed(0)} KB</small></li>`)}</ul>` : empty('No backups yet')}
        <p class="fine">Automatic backups every ${config.backupIntervalHours} hours, ${config.backupRetention} kept. Copy them off the server (see README) for disaster recovery.</p>`)}
    </div>`;
  return A(c, 'Compliance', body, '/admin/compliance');
});

financeRoutes.post('/compliance/:gate/attest', async (c) => {
  const f = await form(c);
  requireStepUp(c, f.totp);
  const gate = c.req.param('gate') as GateId;
  if (!GATES.some((g) => g.id === gate)) throw new UserError('Unknown gate', 404);
  attestGate(gate, f.evidence ?? '', actorOf(c));
  flash(c, 'ok', 'Attestation recorded.');
  return c.redirect('/admin/compliance', 303);
});
financeRoutes.post('/compliance/:gate/revoke', (c) => {
  revokeGate(c.req.param('gate') as GateId, actorOf(c));
  flash(c, 'ok', 'Attestation revoked.');
  return c.redirect('/admin/compliance', 303);
});
financeRoutes.post('/compliance/backup', (c) => {
  const b = runBackup();
  audit(actorOf(c), 'system.backup', undefined, undefined, { path: b.path });
  flash(c, 'ok', 'Backup written.');
  return c.redirect('/admin/compliance', 303);
});

financeRoutes.get('/modules', (c) => {
  const mods = moduleStatus();
  const body = html`${pageHead('Expansion modules', 'Future business lines — built in, switched off until the permissions and infrastructure exist')}
    <div class="module-grid">${mods.map((m) => html`<section class="module ${m.enabled ? 'on' : ''}"><div class="module-head"><h3>${m.name}</h3>${m.enabled ? badge('ok', 'enabled') : badge('muted', 'disabled')}</div>
      <p class="fine">Requires before it can be enabled:</p><ul>${m.requires.map((r) => html`<li>${r}</li>`)}</ul>
      ${m.enabled ? html`<form method="post" action="/admin/modules/${m.id}/disable">${csrf(c)}<button class="btn small ghost">Disable</button></form>`
        : html`<form method="post" action="/admin/modules/${m.id}/enable" class="stack">${csrf(c)}<input name="evidence" placeholder="Evidence of permissions" required aria-label="Evidence">${totpField()}<button class="btn small" ${config.isSandbox ? 'disabled' : ''}>Enable</button></form>`}</section>`)}</div>
    <p class="fine">Enabling a module requires production mode, every go-live gate attested, and evidence of the module's own permissions. Each change is audited.</p>`;
  return A(c, 'Modules', body, '/admin/modules');
});
financeRoutes.post('/modules/:id/enable', async (c) => {
  const f = await form(c);
  requireStepUp(c, f.totp);
  enableModule(c.req.param('id') as ModuleId, f.evidence ?? '', actorOf(c));
  return c.redirect('/admin/modules', 303);
});
financeRoutes.post('/modules/:id/disable', (c) => {
  disableModule(c.req.param('id') as ModuleId, actorOf(c));
  return c.redirect('/admin/modules', 303);
});
