import { Hono } from 'hono';
import { html, type Html } from '../html.ts';
import { page, pageHead, kpi, card, badge, simTag, csrf, totpField, empty, flash } from '../layout.ts';
import { type AppEnv, requireRole, requireStepUp, actorOf } from '../auth.ts';
import { lineChart, columnChart, barList, meter } from '../charts.ts';
import { form, idParam, back } from '../util.ts';
import { formatGBP, formatGBPCompact, formatRate, parsePounds, parsePercent, roundPence } from '../../lib/money.ts';
import { addDays, formatDate, formatDateTime, formatPeriod, formatShortMonth, today } from '../../lib/dates.ts';
import { ForbiddenError, UserError } from '../../lib/errors.ts';
import { db } from '../../db/db.ts';
import { config } from '../../config.ts';
import { memberPosition, memberAccountCode, dailyBalances, totalByType } from '../../ledger/ledger.ts';
import {
  addCard, addLinkedAccount, approveLinkedAccount, cards, createUser, getUser, linkedAccounts, listMembers, memberProfile, memberTransactions,
  recordDeposit, updateLimits, updateTopUp,
} from '../../modules/members/members.ts';
import { accruedUnpaid, currentRates, rateHistory, setRate } from '../../modules/interest/interest.ts';
import { approvePayment, confirmPayment, getPayment, listPayments, paymentEvents, rejectPayment, freeLiquidity } from '../../modules/payments/payments.ts';
import { bankAccounts } from '../../modules/banking/banking.ts';
import { simulateIncoming } from '../../modules/banking/providers.ts';
import { portfolioSummary, monthlyPnl, balanceSheet, netInterestMargin } from '../../modules/treasury/treasury.ts';
import { riskReport } from '../../modules/risk/risk.ts';
import { cardTransactions, importCardTransaction, outstandingCardRepayments } from '../../modules/cards/cards.ts';
import { listNotifications, markAllRead } from '../../modules/notifications/notifications.ts';
import { cardTable, notificationList, balanceSeries, statementView } from './member.ts';
import { monthlyStatement, statementPeriods } from '../../modules/statements/statements.ts';
import { audit } from '../../modules/audit/audit.ts';
import { randomUUID } from 'node:crypto';

export const adminRoutes = new Hono<AppEnv>();

// Administrators can do everything; auditors get read-only access to every admin page.
adminRoutes.use('*', requireRole('admin', 'auditor'));
adminRoutes.use('*', async (c, next) => {
  if (c.req.method !== 'GET' && c.get('user')!.role !== 'admin') throw new ForbiddenError('Auditors have read-only access');
  await next();
});

const A = (c: any, title: string, body: Html, active: string) => c.html(page(c, { title, body, area: 'admin', active, wide: true }));

// ---------------------------------------------------------------- Overview

adminRoutes.get('/', (c) => {
  const pf = portfolioSummary();
  const bs = balanceSheet();
  const risk = riskReport();
  const pnl = monthlyPnl(12);
  const members = listMembers();
  const pending = listPayments({ status: 'pending_approval' });
  const year = Number(today().slice(0, 4));
  const ytd = pnl.filter((p) => p.period.startsWith(String(year)));
  const ytdProfit = ytd.reduce((s, p) => s + p.profit, 0);
  const thisMonth = pnl[pnl.length - 1];
  const nim = netInterestMargin(addDays(today(), -364), today());
  const accrued = roundPence(accruedUnpaid());
  const cardsOut = outstandingCardRepayments();
  const cardTotal = cardsOut.reduce((s, x) => s + x.payable + x.pending, 0);

  // Capital under management over 180 days: sum of member claims.
  const from = addDays(today(), -179);
  const memberSeries = members.map((m) => ['available', 'savings', 'reserved'].map((b) => dailyBalances(memberAccountCode(m.id, b as any), from, today())));
  const aum: { x: string; y: number }[] = [];
  for (let d = from; d <= today(); d = addDays(d, 1)) aum.push({ x: d, y: memberSeries.reduce((s, ms) => s + ms.reduce((t, m) => t + (m.get(d) ?? 0), 0), 0) });

  const body = html`
    ${pageHead('Master dashboard', html`Hobbs Financial · ${members.length} family member${members.length === 1 ? '' : 's'} ${simTag(config.isSandbox)}`)}
    ${risk.alerts.filter((a) => a.severity !== 'ok').length ? html`<div class="alerts">${risk.alerts.filter((a) => a.severity !== 'ok').slice(0, 4).map((a) => html`<div class="alert ${a.severity}"><b>${a.title}</b><span>${a.detail}</span></div>`)}
      <a class="link" href="/admin/risk">Risk dashboard →</a></div>` : ''}
    <div class="kpis">
      ${kpi('Capital under management', formatGBPCompact(pf.memberLiabilities), 'Family member balances', 'gold')}
      ${kpi('Total assets', formatGBPCompact(bs.assets), `Cash ${formatGBPCompact(pf.cash)} · invested ${formatGBPCompact(pf.invested)}`)}
      ${kpi('Total liabilities', formatGBPCompact(bs.liabilities + accrued), `incl. ${formatGBP(accrued)} accrued interest`)}
      ${kpi('Net assets', formatGBPCompact(bs.netAssetsAfterAccruals), 'Assets − liabilities − accrued interest', bs.netAssetsAfterAccruals < 0 ? 'bad' : 'good')}
      ${kpi('Free cash reserves', formatGBPCompact(freeLiquidity()), 'After payments in progress')}
      ${kpi('Card repayments due', formatGBPCompact(cardTotal), `${cardsOut.filter((x) => x.payable + x.pending > 0).length} member(s)`)}
      ${kpi('Pending withdrawals', String(pending.length), formatGBP(pending.reduce((s, p) => s + p.amount, 0)), pending.length ? 'warn' : 'default')}
      ${kpi('Portfolio yield', formatRate(pf.weightedYield), `vs ${formatRate(pf.weightedPayableRate)} payable · spread ${formatRate(pf.spread)}`, pf.spread.lt(0) ? 'bad' : 'good')}
      ${kpi('Net interest margin (12m)', formatRate(nim), 'Annualised on average assets')}
      ${kpi(`Profit — ${formatPeriod(thisMonth.period)}`, formatGBP(thisMonth.profit), `Year to date ${formatGBP(ytdProfit)}`, thisMonth.profit < 0 ? 'bad' : 'default')}
      ${kpi('Interest earned (12m)', formatGBP(pnl.reduce((s, p) => s + p.investmentIncome, 0)), 'Investment income recognised')}
      ${kpi('Interest payable (12m)', formatGBP(pnl.reduce((s, p) => s + p.interestExpense, 0)), `plus ${formatGBP(accrued)} accrued, unpaid`)}
    </div>
    <div class="grid-2">
      ${card('Capital under management — 180 days', lineChart([{ name: 'Member balances', points: aum }], { title: 'Capital under management', area: true, xLabel: (d) => formatDate(d).replace(/ \d{4}$/, '') }))}
      ${card('Monthly profit — last 12 months', columnChart(pnl.map((p) => ({ x: formatShortMonth(p.period), y: p.profit,
        tip: `${formatPeriod(p.period)}\nIncome ${formatGBP(p.investmentIncome)}\nGains/losses ${formatGBP(p.gains)}\nInterest paid ${formatGBP(p.interestExpense)}\nCosts ${formatGBP(p.investmentCosts + p.operating)}\nProfit ${formatGBP(p.profit)}` })), { title: 'Monthly profit' }),
        { actions: html`<a class="link" href="/admin/reports">P&L →</a>` })}
    </div>
    ${card('Family member balances', memberTable(members), { actions: html`<a class="link" href="/admin/members">Manage →</a>` })}
    <div class="grid-2">
      ${card('Allocation', barList(pf.byCategory.map((b) => ({ label: b.label, value: b.value }))), { actions: html`<a class="link" href="/admin/treasury">Treasury →</a>` })}
      ${card('Payments awaiting approval', pending.length ? paymentsTable(pending) : empty('Nothing waiting'), { actions: html`<a class="link" href="/admin/payments">All payments →</a>` })}
    </div>`;
  return A(c, 'Dashboard', body, '/admin');
});

function memberTable(members: ReturnType<typeof listMembers>): Html {
  if (!members.length) return empty('No members yet');
  return html`<div class="table-wrap"><table class="table">
    <thead><tr><th>Member</th><th class="num">Available</th><th class="num">Savings</th><th class="num">Reserved</th><th class="num">Card due</th><th>Rate</th><th class="num">Total</th></tr></thead>
    <tbody>${members.map((m) => {
      const p = memberPosition(m.id);
      const r = currentRates(m.id);
      return html`<tr><td><a class="link" href="/admin/members/${m.id}">${m.full_name}</a> <small class="muted">${m.member_ref}</small></td>
        <td class="num ${p.available < 0 ? 'neg' : ''}">${formatGBP(p.available)}</td><td class="num">${formatGBP(p.savings)}</td><td class="num">${formatGBP(p.reserved)}</td>
        <td class="num">${formatGBP(p.cardOutstanding)}</td><td>${r.savings ? formatRate(r.savings.annual_rate) : '—'}</td><td class="num"><b>${formatGBP(p.totalClaim)}</b></td></tr>`;
    })}</tbody></table></div>`;
}

export function paymentsTable(rows: any[]): Html {
  return html`<div class="table-wrap"><table class="table">
    <thead><tr><th>Ref</th><th>Member</th><th>Type</th><th>Requested</th><th>Status</th><th class="num">Amount</th></tr></thead>
    <tbody>${rows.map((p) => html`<tr>
      <td><a class="link mono" href="/admin/payments/${p.id}">HFP${p.id}</a></td><td>${p.full_name ?? '—'}</td><td>${p.kind.replace('_', ' ')}</td>
      <td class="nowrap">${formatDateTime(p.requested_at)}</td><td>${badge(p.status)} ${p.possible_duplicate_of ? badge('warning', 'possible duplicate') : ''} ${simTag(p.is_simulated)}</td>
      <td class="num">${formatGBP(p.amount)}</td></tr>`)}</tbody></table></div>`;
}

// ---------------------------------------------------------------- Members

adminRoutes.get('/members', (c) => {
  const members = listMembers();
  const body = html`${pageHead('Family members')}
    ${card('Members', memberTable(members))}
    ${card('Add a family member', html`<form method="post" action="/admin/members" class="stack narrow">${csrf(c)}
      <label class="field"><span>Full name</span><input name="full_name" required maxlength="80"></label>
      <label class="field"><span>Email (login)</span><input name="email" type="email" required></label>
      <label class="field"><span>Temporary password</span><input name="password" type="password" required minlength="12" autocomplete="new-password"></label>
      <label class="field"><span>Role</span><select name="role"><option value="member">Family member</option><option value="auditor">Auditor (read-only admin)</option><option value="admin">Administrator</option></select></label>
      ${totpField()}
      <button class="btn primary" type="submit">Create login</button>
      <p class="fine">They will set up two-step verification the first time they sign in.</p></form>`)}`;
  return A(c, 'Members', body, '/admin/members');
});

adminRoutes.post('/members', async (c) => {
  const f = await form(c);
  requireStepUp(c, f.totp);
  const role = (['member', 'auditor', 'admin'].includes(f.role) ? f.role : 'member') as 'member' | 'auditor' | 'admin';
  const id = createUser({ email: f.email ?? '', fullName: f.full_name ?? '', role, password: f.password ?? '' }, actorOf(c));
  flash(c, 'ok', 'Login created.');
  return c.redirect(role === 'member' ? `/admin/members/${id}` : '/admin/members', 303);
});

adminRoutes.get('/members/:id', (c) => {
  const id = idParam(c);
  const m = getUser(id);
  if (!m || m.role !== 'member') throw new UserError('Member not found', 404);
  const pos = memberPosition(id);
  const profile = memberProfile(id)!;
  const rates = rateHistory(id);
  const cur = currentRates(id);
  const accts = linkedAccounts(id);
  const memberCards = cards(id);
  const banks = bankAccounts();
  const pts = balanceSeries(id, 180);
  const periods = statementPeriods(id).slice(0, 6);

  const body = html`
    ${pageHead(m.full_name, html`${m.member_ref} · ${m.email} · MFA ${m.mfa_enabled ? 'on' : 'not set up'} ${m.is_demo ? html`<span class="badge sim">Demo member</span>` : ''}`)}
    <div class="kpis">
      ${kpi('Total balance', formatGBP(pos.totalClaim), undefined, 'gold')}
      ${kpi('Available', formatGBP(pos.available), cur.available ? `${formatRate(cur.available.annual_rate)} ${cur.available.rate_type}` : 'no rate', pos.available < 0 ? 'bad' : 'default')}
      ${kpi('Savings', formatGBP(pos.savings), cur.savings ? `${formatRate(cur.savings.annual_rate)} ${cur.savings.rate_type}` : 'no rate')}
      ${kpi('Reserved', formatGBP(pos.reserved), 'Pending withdrawals')}
      ${kpi('Card pending / payable', `${formatGBP(pos.cardPending)} / ${formatGBP(pos.cardPayable)}`)}
      ${kpi('Accrued interest', formatGBP(roundPence(accruedUnpaid(id))), 'Not yet credited')}
    </div>
    <div class="grid-2">
      ${card('Balance — 180 days', lineChart([{ name: 'Total', points: pts }], { title: 'Member balance', area: true, xLabel: (d) => formatDate(d).replace(/ \d{4}$/, '') }))}
      ${card('Interest rates', html`
        ${rates.length ? html`<div class="table-wrap"><table class="table"><thead><tr><th>From</th><th>Balance</th><th>Rate</th><th>Type</th><th>Note</th></tr></thead><tbody>
          ${rates.map((r) => html`<tr><td>${formatDate(r.effective_from)}</td><td>${r.bucket}</td><td>${formatRate(r.annual_rate)}</td><td>${badge(r.rate_type)}${r.fixed_until ? html` <small>to ${formatDate(r.fixed_until)}</small>` : ''}</td><td><small>${r.note ?? ''}</small></td></tr>`)}</tbody></table></div>` : empty('No rates yet')}
        <details class="disclose"><summary>Set a new rate</summary>
        <form method="post" action="/admin/members/${id}/rate" class="stack">${csrf(c)}
          <div class="row"><label class="field"><span>Balance</span><select name="bucket"><option value="savings">Savings</option><option value="available">Available</option></select></label>
          <label class="field"><span>Annual rate %</span><input name="rate" inputmode="decimal" required placeholder="3.00"></label></div>
          <div class="row"><label class="field"><span>Type</span><select name="rate_type"><option value="variable">Variable</option><option value="fixed">Fixed</option></select></label>
          <label class="field"><span>Effective from</span><input type="date" name="effective_from" required value="${addDays(today(), 1)}"></label>
          <label class="field"><span>Fixed until</span><input type="date" name="fixed_until"></label></div>
          <label class="field"><span>Note</span><input name="note" maxlength="120"></label>
          ${totpField()}<button class="btn" type="submit">Save rate</button></form></details>`)}
    </div>
    <div class="grid-3">
      ${card('Spending & payment limits', html`<form method="post" action="/admin/members/${id}/limits" class="stack">${csrf(c)}
        <label class="field"><span>Per payment (£)</span><input name="per_payment" value="${(profile.per_payment_limit / 100).toFixed(2)}" inputmode="decimal"></label>
        <label class="field"><span>Daily (£)</span><input name="daily" value="${(profile.daily_limit / 100).toFixed(2)}" inputmode="decimal"></label>
        <label class="field"><span>Monthly (£)</span><input name="monthly" value="${(profile.monthly_limit / 100).toFixed(2)}" inputmode="decimal"></label>
        <label class="field"><span>Monthly card spending (£)</span><input name="card_monthly" value="${(profile.card_monthly_limit / 100).toFixed(2)}" inputmode="decimal"></label>
        ${totpField()}<button class="btn" type="submit">Save limits</button></form>`)}
      ${card('Automatic top-ups', html`<form method="post" action="/admin/members/${id}/topup" class="stack">${csrf(c)}
        <label class="check"><input type="checkbox" name="enabled" value="1" ${profile.topup_enabled ? 'checked' : ''}> Keep the available balance topped up from savings</label>
        <label class="field"><span>When available falls below (£)</span><input name="threshold" value="${(profile.topup_threshold / 100).toFixed(2)}" inputmode="decimal"></label>
        <label class="field"><span>Top up to (£)</span><input name="target" value="${(profile.topup_target / 100).toFixed(2)}" inputmode="decimal"></label>
        <button class="btn" type="submit">Save top-up rule</button><p class="fine">Runs daily. Moves money internally — no bank payment is made.</p></form>`)}
      ${card('Record money received', html`
        ${config.isSandbox ? html`<form method="post" action="/admin/members/${id}/simulate-deposit" class="stack">${csrf(c)}
          <p class="fine">Sandbox: places a simulated incoming transfer on the simulated bank feed with this member's reference, then imports and matches it — exactly as a real deposit would flow.</p>
          <label class="field"><span>Amount (£)</span><input name="amount" inputmode="decimal" required></label>
          <label class="field"><span>Into</span><select name="bucket"><option value="savings">Savings</option><option value="available">Available</option></select></label>
          <label class="field"><span>Bank account</span><select name="bank_account_id">${banks.filter((b) => b.provider === 'simulated').map((b) => html`<option value="${b.id}">${b.name}</option>`)}</select></label>
          <button class="btn" type="submit">Simulate deposit</button></form>`
          : html`<p class="fine">Members pay in by bank transfer using reference <b class="mono">${m.member_ref}</b> (add "SAV" to credit savings). Deposits are matched from the imported bank statement under Banking.</p>`}`)}
    </div>
    <div class="grid-2">
      ${card('Bank accounts (withdrawal recipients)', html`<ul class="list">${accts.map((a) => html`<li><span>${a.label} · ${a.sortCodeMasked} •••• ${a.last4}<small>${a.account_name} · CoP ${a.cop_status.replace('_', ' ')}</small></span>
        ${a.approved ? badge('active', 'approved') : html`<form method="post" action="/admin/linked/${a.id}/approve" class="inline">${csrf(c)}
          <select name="cop" aria-label="Confirmation of Payee result"><option value="match">CoP: full match</option><option value="close_match">CoP: close match</option><option value="manual_verified">Verified manually</option>${a.is_simulated ? html`<option value="simulated">Simulated</option>` : ''}</select>
          <input name="totp" inputmode="numeric" maxlength="6" placeholder="Code" required aria-label="Authenticator code"><button class="btn small">Approve</button></form>`}</li>`)}
        ${!accts.length ? html`<li class="muted">None</li>` : ''}</ul>`)}
      ${card('Linked cards', html`<ul class="list">${memberCards.map((k) => html`<li><span>${k.nickname} •••• ${k.last4}<small>${k.issuer} · ${k.card_type} · feed: ${k.feed}</small></span>${k.is_simulated ? badge('simulated') : ''}</li>`)}${!memberCards.length ? html`<li class="muted">None</li>` : ''}</ul>
        <details class="disclose"><summary>Link a card</summary><form method="post" action="/admin/members/${id}/cards" class="stack">${csrf(c)}
          <div class="row"><label class="field"><span>Nickname</span><input name="nickname" required maxlength="40"></label><label class="field"><span>Issuer</span><input name="issuer" required maxlength="40"></label></div>
          <div class="row"><label class="field"><span>Type</span><select name="card_type"><option value="credit">Credit</option><option value="debit">Debit</option></select></label>
          <label class="field"><span>Last 4 digits</span><input name="last4" inputmode="numeric" maxlength="4" required></label>
          <label class="field"><span>Transaction feed</span><select name="feed"><option value="csv">CSV statement upload</option><option value="open_banking">Open Banking</option>${config.isSandbox ? html`<option value="simulated">Simulated</option>` : ''}</select></label></div>
          <button class="btn" type="submit">Link card</button><p class="fine">Never enter the full card number, expiry or CVV. Only the last four digits are stored.</p></form></details>`)}
    </div>
    <div class="grid-2">
      ${card('Recent activity', html`<div class="table-wrap"><table class="table"><thead><tr><th>Date</th><th>Description</th><th>Balance</th><th class="num">Amount</th></tr></thead><tbody>
        ${memberTransactions(id, { limit: 15 }).map((r) => html`<tr><td class="nowrap">${formatDate(r.entry_date)}</td><td>${r.description}</td><td><span class="chip">${r.bucket}</span></td>${r.amount === 0 ? html`<td class="num muted">${formatGBP(r.moved)} moved</td>` : html`<td class="num ${r.amount < 0 ? 'neg' : 'pos'}">${formatGBP(r.amount)}</td>`}</tr>`)}</tbody></table></div>`)}
      ${card('Statements', periods.length ? html`<ul class="list">${periods.map((p) => html`<li><span>${formatPeriod(p)}</span><a class="btn small" href="/admin/members/${id}/statements/${p}">View</a></li>`)}</ul>` : empty('None'))}
    </div>`;
  return A(c, m.full_name, body, '/admin/members');
});

adminRoutes.get('/members/:id/statements/:period', (c) => {
  const id = idParam(c);
  const period = c.req.param('period');
  if (!/^\d{4}-\d{2}$/.test(period)) throw new UserError('Not found', 404);
  audit(actorOf(c), 'statement.view', 'user', id, { period });
  return A(c, 'Statement', statementView(monthlyStatement(id, period), `/admin/members/${id}/statements/${period}`), '/admin/members');
});

adminRoutes.post('/members/:id/rate', async (c) => {
  const id = idParam(c);
  const f = await form(c);
  requireStepUp(c, f.totp);
  setRate({ userId: id, bucket: f.bucket === 'available' ? 'available' : 'savings', annualRate: parsePercent(f.rate), rateType: f.rate_type === 'fixed' ? 'fixed' : 'variable',
    effectiveFrom: f.effective_from ?? '', fixedUntil: f.fixed_until || null, note: f.note }, actorOf(c));
  flash(c, 'ok', 'Rate saved.');
  return c.redirect(`/admin/members/${id}`, 303);
});

adminRoutes.post('/members/:id/limits', async (c) => {
  const id = idParam(c);
  const f = await form(c);
  requireStepUp(c, f.totp);
  updateLimits(id, { perPayment: parsePounds(f.per_payment), daily: parsePounds(f.daily), monthly: parsePounds(f.monthly), cardMonthly: parsePounds(f.card_monthly) }, actorOf(c));
  flash(c, 'ok', 'Limits updated.');
  return c.redirect(`/admin/members/${id}`, 303);
});

adminRoutes.post('/members/:id/topup', async (c) => {
  const id = idParam(c);
  const f = await form(c);
  updateTopUp(id, { enabled: f.enabled === '1', threshold: parsePounds(f.threshold, { allowZero: true }), target: parsePounds(f.target, { allowZero: true }) }, actorOf(c));
  flash(c, 'ok', 'Top-up rule saved.');
  return c.redirect(`/admin/members/${id}`, 303);
});

adminRoutes.post('/members/:id/simulate-deposit', async (c) => {
  if (!config.isSandbox) throw new ForbiddenError('Sandbox only');
  const id = idParam(c);
  const f = await form(c);
  const m = getUser(id)!;
  const amount = parsePounds(f.amount);
  const { importTransactions } = await import('../../modules/banking/banking.ts');
  simulateIncoming(Number(f.bank_account_id), amount, m.full_name, `${m.member_ref}${f.bucket === 'savings' ? ' SAV' : ''}`);
  const r = await importTransactions(Number(f.bank_account_id), actorOf(c), today());
  flash(c, 'ok', `Simulated deposit of ${formatGBP(amount)} imported (${r.matched} matched).`);
  return c.redirect(`/admin/members/${id}`, 303);
});

adminRoutes.post('/members/:id/cards', async (c) => {
  const id = idParam(c);
  const f = await form(c);
  const feed = (['csv', 'open_banking', 'simulated'].includes(f.feed) ? f.feed : 'csv') as 'csv' | 'open_banking' | 'simulated';
  addCard({ userId: id, nickname: f.nickname ?? '', issuer: f.issuer ?? '', cardType: f.card_type === 'debit' ? 'debit' : 'credit', last4: f.last4 ?? '', feed, isSimulated: feed === 'simulated' }, actorOf(c));
  flash(c, 'ok', 'Card linked.');
  return c.redirect(`/admin/members/${id}`, 303);
});

adminRoutes.post('/linked/:id/approve', async (c) => {
  const f = await form(c);
  requireStepUp(c, f.totp);
  approveLinkedAccount(idParam(c), ['match', 'close_match', 'manual_verified', 'simulated'].includes(f.cop) ? f.cop : 'manual_verified', actorOf(c));
  flash(c, 'ok', 'Account approved for withdrawals.');
  return back(c, '/admin/members');
});

// ---------------------------------------------------------------- Payments

adminRoutes.get('/payments', (c) => {
  const status = c.req.query('status') ?? 'open';
  const rows = listPayments({ status: status === 'all' ? undefined : (status as any) });
  const tabs = [['open', 'In progress'], ['pending_approval', 'Awaiting approval'], ['completed', 'Completed'], ['failed', 'Failed'], ['rejected', 'Rejected'], ['all', 'All']];
  const body = html`${pageHead('Payments', html`Free cash for payments: <b>${formatGBP(freeLiquidity())}</b>`)}
    <div class="tabs">${tabs.map(([k, l]) => html`<a href="/admin/payments?status=${k}" class="${status === k ? 'active' : ''}">${l}</a>`)}</div>
    ${card('Requests', rows.length ? paymentsTable(rows) : empty('None'))}
    <p class="fine">Every payment needs your approval with a fresh authenticator code. Approvals cannot be automated.</p>`;
  return A(c, 'Payments', body, '/admin/payments');
});

adminRoutes.get('/payments/:id', (c) => {
  const p = getPayment(idParam(c));
  const events = paymentEvents(p.id);
  const banks = bankAccounts();
  const body = html`${pageHead(`Payment HFP${p.id}`, html`${p.kind.replace('_', ' ')} · ${p.full_name ?? ''} ${badge(p.status)} ${simTag(p.is_simulated)}`)}
    <div class="grid-2">
      ${card('Details', html`<dl class="dl">
        <dt>Amount</dt><dd><b>${formatGBP(p.amount)}</b></dd>
        <dt>From</dt><dd>${p.kind === 'card_repayment' ? 'Card repayments payable' : `${p.full_name}'s ${p.source_bucket} balance (reserved)`}</dd>
        <dt>To</dt><dd>${p.kind === 'card_repayment' ? `${p.card_issuer} card •••• ${p.card_last4}` : `${p.recipient_label} •••• ${p.recipient_last4} (CoP: ${p.cop_status})`}</dd>
        <dt>Reference</dt><dd class="mono">HFP${p.id} ${p.reference}</dd>
        <dt>Requested</dt><dd>${formatDateTime(p.requested_at)}</dd>
        <dt>Provider</dt><dd>${p.provider ?? '—'} ${p.provider_payment_id ? html`<small class="mono">${p.provider_payment_id}</small>` : ''}</dd>
        ${p.possible_duplicate_of ? html`<dt>Duplicate check</dt><dd>${badge('warning', `similar to HFP${p.possible_duplicate_of}`)} member confirmed not a duplicate</dd>` : ''}
        ${p.failure_reason ? html`<dt>Failure</dt><dd class="neg">${p.failure_reason}</dd>` : ''}
        ${p.decision_note ? html`<dt>Decision note</dt><dd>${p.decision_note}</dd>` : ''}</dl>`)}
      ${card('Automated checks', html`<ul class="checks">${p.checks.map((ch: any) => html`<li class="${ch.ok ? 'ok' : 'fail'}"><b>${ch.check}</b> ${ch.detail}</li>`)}</ul>
        <p class="fine">Live liquidity now: ${formatGBP(freeLiquidity(p.id))} free cash excluding this payment.</p>`)}
    </div>
    ${p.status === 'pending_approval' ? card('Decision', html`<div class="grid-2">
      <form method="post" action="/admin/payments/${p.id}/approve" class="stack" data-confirm="Approve and send ${formatGBP(p.amount)}?">${csrf(c)}
        <label class="field"><span>Pay from</span><select name="bank_account_id">${banks.map((b) => html`<option value="${b.id}">${b.name} (${b.provider.replace('_', ' ')}) — ${formatGBP(b.ledger_balance)}</option>`)}</select></label>
        <label class="field"><span>Note</span><input name="note" maxlength="140"></label>
        ${totpField('Your authenticator code')}<button class="btn primary" type="submit">Approve payment</button></form>
      <form method="post" action="/admin/payments/${p.id}/reject" class="stack">${csrf(c)}
        <label class="field"><span>Reason (shown to the member)</span><input name="reason" required maxlength="140"></label>
        <button class="btn danger" type="submit">Reject and release funds</button></form></div>`) : ''}
    ${p.status === 'submitted' ? card('Settlement', html`<div class="row-actions">
      <form method="post" action="/admin/payments/${p.id}/check" class="inline">${csrf(c)}<button class="btn">Check status with bank</button></form>
      <form method="post" action="/admin/payments/${p.id}/confirm" class="inline" data-confirm="Confirm you have made this payment from your bank app?">${csrf(c)}<input name="totp" inputmode="numeric" maxlength="6" placeholder="Code" required aria-label="Authenticator code"><button class="btn primary">I've paid this — confirm manually</button></form>
      <form method="post" action="/admin/payments/${p.id}/fail" class="inline">${csrf(c)}<input name="reason" placeholder="Failure reason" required><button class="btn danger">Mark failed</button></form></div>
      <p class="fine">For manual accounts, make the payment in your bank's app (its own security checks apply), then confirm here. The outgoing transaction is matched when the statement is imported.</p>`) : ''}
    ${card('History', html`<ol class="timeline">${events.map((e) => html`<li><b>${e.to_status.replace('_', ' ')}</b> <small>${formatDateTime(e.at)} · ${e.full_name ?? 'system'}</small>${e.note ? html`<p>${e.note}</p>` : ''}</li>`)}</ol>`)}`;
  return A(c, `Payment HFP${p.id}`, body, '/admin/payments');
});

adminRoutes.post('/payments/:id/approve', async (c) => {
  const id = idParam(c);
  const f = await form(c);
  requireStepUp(c, f.totp);
  await approvePayment(id, { bankAccountId: Number(f.bank_account_id), mfaVerified: true, note: f.note }, actorOf(c));
  const p = getPayment(id);
  if (p.status === 'submitted') {
    // Ask the bank straight away; settlement may also arrive later via the scheduler.
    try { await confirmPayment(id, actorOf(c)); } catch { /* scheduler retries */ }
  }
  const after = getPayment(id);
  flash(c, after.status === 'failed' ? 'err' : 'ok', after.status === 'failed' ? `Payment failed: ${after.failure_reason}` : `Payment approved — now ${after.status.replace('_', ' ')}.`);
  return c.redirect(`/admin/payments/${id}`, 303);
});

adminRoutes.post('/payments/:id/reject', async (c) => {
  const f = await form(c);
  rejectPayment(idParam(c), f.reason ?? '', actorOf(c));
  flash(c, 'ok', 'Payment rejected; reserved funds released.');
  return c.redirect(`/admin/payments/${idParam(c)}`, 303);
});

adminRoutes.post('/payments/:id/check', async (c) => {
  const s = await confirmPayment(idParam(c), actorOf(c));
  flash(c, 'ok', `Status: ${s.replace('_', ' ')}`);
  return c.redirect(`/admin/payments/${idParam(c)}`, 303);
});

adminRoutes.post('/payments/:id/confirm', async (c) => {
  const f = await form(c);
  requireStepUp(c, f.totp);
  await confirmPayment(idParam(c), actorOf(c), { manualConfirmation: true });
  flash(c, 'ok', 'Payment confirmed and ledger updated.');
  return c.redirect(`/admin/payments/${idParam(c)}`, 303);
});

adminRoutes.post('/payments/:id/fail', async (c) => {
  const f = await form(c);
  const { failPayment } = await import('../../modules/payments/payments.ts');
  if (!f.reason?.trim()) throw new UserError('Enter a reason');
  failPayment(idParam(c), f.reason, actorOf(c));
  flash(c, 'ok', 'Payment marked failed; funds released to the member.');
  return c.redirect(`/admin/payments/${idParam(c)}`, 303);
});

// ---------------------------------------------------------------- Notifications

adminRoutes.get('/notifications', (c) => {
  const body = html`${pageHead('Notifications', undefined, html`<form method="post" action="/admin/notifications/read">${csrf(c)}<button class="btn small ghost">Mark all read</button></form>`)}
    ${card('Latest', notificationList(listNotifications(c.get('user')!.id, 150)))}`;
  return A(c, 'Notifications', body, '/admin/notifications');
});

adminRoutes.post('/notifications/read', (c) => {
  markAllRead(c.get('user')!.id);
  return back(c, '/admin/notifications');
});

// ---------------------------------------------------------------- Cards

adminRoutes.get('/cards', (c) => {
  const out = outstandingCardRepayments();
  const allCards = cards();
  const banks = bankAccounts();
  const body = html`${pageHead('Card spending', 'Spending on members\' own debit and credit cards, reflected against their balances')}
    <div class="grid-2">
      ${card('Outstanding card repayments', html`<div class="table-wrap"><table class="table"><thead><tr><th>Member</th><th class="num">Pending</th><th class="num">Settled, to repay</th><th></th></tr></thead><tbody>
        ${out.map((o) => html`<tr><td>${o.full_name}</td><td class="num">${formatGBP(o.pending)}</td><td class="num"><b>${formatGBP(o.payable)}</b></td><td>
          ${o.payable > 0 ? html`<form method="post" action="/admin/cards/repay" class="inline">${csrf(c)}<input type="hidden" name="user_id" value="${o.user_id}">
            <select name="card_id" aria-label="Card">${allCards.filter((k: any) => k.user_id === o.user_id).map((k: any) => html`<option value="${k.id}">${k.nickname} •••• ${k.last4}</option>`)}</select>
            <input name="amount" value="${(o.payable / 100).toFixed(2)}" inputmode="decimal" class="w-sm" aria-label="Amount"><button class="btn small">Prepare repayment</button></form>` : ''}</td></tr>`)}
        </tbody></table></div><p class="fine">Repayments go through the same approval workflow as withdrawals.</p>`)}
      ${card('Import card transactions (CSV)', allCards.length ? html`<form method="post" action="/admin/cards/import" enctype="multipart/form-data" class="stack">${csrf(c)}
        <label class="field"><span>Card</span><select name="card_id">${allCards.map((k: any) => html`<option value="${k.id}">${k.full_name} — ${k.nickname} •••• ${k.last4}</option>`)}</select></label>
        <label class="field"><span>Statement CSV (date, description, amount[, id])</span><input type="file" name="file" accept=".csv,text/csv" required></label>
        <button class="btn" type="submit">Import</button><p class="fine">Duplicates are skipped automatically. Positive amounts are spending; negative are refunds.</p></form>` : empty('Link a card to a member first'))}
    </div>
    ${config.isSandbox && allCards.length ? card('Simulate a card transaction (sandbox)', html`<form method="post" action="/admin/cards/simulate" class="row wrap">${csrf(c)}
      <label class="field"><span>Card</span><select name="card_id">${allCards.map((k: any) => html`<option value="${k.id}">${k.full_name} — ${k.nickname}</option>`)}</select></label>
      <label class="field"><span>Merchant</span><input name="merchant" required value="Tesco Stores"></label>
      <label class="field"><span>Amount (£)</span><input name="amount" required value="150.00" inputmode="decimal"></label>
      <label class="field"><span>Status</span><select name="status"><option value="settled">Settled</option><option value="pending">Pending authorisation</option></select></label>
      <button class="btn">Add</button></form>`) : ''}
    ${card('Recent card transactions', cardTable(cardTransactions({ limit: 100 }), true))}
    ${card('Future: card issuing', html`<p>The card module is built so a specialist issuer with real-time controls and Just-in-Time funding can plug in: each authorisation would call the decision engine (available balance + monthly limit) before approving. It stays disabled until an issuer contract is in place — see Modules.</p>`)}
    <input type="hidden" value="${banks.length}">`;
  return A(c, 'Cards', body, '/admin/cards');
});

adminRoutes.post('/cards/repay', async (c) => {
  const f = await form(c);
  const { requestCardRepayment } = await import('../../modules/payments/payments.ts');
  const id = requestCardRepayment({ userId: Number(f.user_id), cardId: Number(f.card_id), amount: parsePounds(f.amount) }, actorOf(c));
  flash(c, 'ok', `Card repayment HFP${id} prepared — approve it to pay.`);
  return c.redirect(`/admin/payments/${id}`, 303);
});

adminRoutes.post('/cards/import', async (c) => {
  const body = await c.req.parseBody();
  const file = body.file;
  if (!(file instanceof File)) throw new UserError('Choose a CSV file');
  if (file.size > 2_000_000) throw new UserError('File too large (2 MB max)');
  const { importCardCsv } = await import('../../modules/cards/cards.ts');
  const r = importCardCsv(Number(body.card_id), await file.text(), actorOf(c));
  flash(c, r.errors.length ? 'err' : 'ok', `Imported ${r.imported}, skipped ${r.skipped} duplicate(s).${r.errors.length ? ' Errors: ' + r.errors.slice(0, 3).join('; ') : ''}`);
  return c.redirect('/admin/cards', 303);
});

adminRoutes.post('/cards/simulate', async (c) => {
  if (!config.isSandbox) throw new ForbiddenError('Sandbox only');
  const f = await form(c);
  importCardTransaction(Number(f.card_id), { externalId: `SIM-${randomUUID()}`, date: today(), merchant: f.merchant || 'Merchant', amount: parsePounds(f.amount), status: f.status === 'pending' ? 'pending' : 'settled' }, actorOf(c));
  flash(c, 'ok', 'Simulated card transaction added.');
  return c.redirect('/admin/cards', 303);
});

export { totalByType, db, meter };
