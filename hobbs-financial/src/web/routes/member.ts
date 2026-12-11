import { Hono } from 'hono';
import { html, raw, type Html } from '../html.ts';
import { page, pageHead, kpi, card, badge, simTag, csrf, totpField, empty, flash } from '../layout.ts';
import { type AppEnv, requireRole, requireStepUp, actorOf } from '../auth.ts';
import { lineChart, barList } from '../charts.ts';
import { form, idParam, back } from '../util.ts';
import { formatGBP, formatRate, parsePounds, D, roundPence } from '../../lib/money.ts';
import { addDays, formatDate, formatDateTime, formatPeriod, formatShortMonth, isPeriod, periodStart, today } from '../../lib/dates.ts';
import { UserError } from '../../lib/errors.ts';
import { verifyPassword, hashPassword, validatePasswordStrength } from '../../lib/crypto.ts';
import { db } from '../../db/db.ts';
import { dailyBalances, memberAccountCode, memberPosition } from '../../ledger/ledger.ts';
import { addLinkedAccount, cards, getUser, linkedAccounts, memberProfile, memberTransactions, moveBetweenBuckets } from '../../modules/members/members.ts';
import { accruedInPeriod, accruedUnpaid, currentRates, dailyInterest, rateHistory } from '../../modules/interest/interest.ts';
import { cardTransactions, spendByCategory, monthSpend } from '../../modules/cards/cards.ts';
import { cancelPayment, DuplicatePaymentError, listPayments, newIdempotencyKey, requestWithdrawal } from '../../modules/payments/payments.ts';
import { monthlyStatement, statementCsv, statementPeriods } from '../../modules/statements/statements.ts';
import { listNotifications, markAllRead } from '../../modules/notifications/notifications.ts';
import { audit } from '../../modules/audit/audit.ts';
import { config } from '../../config.ts';

export const memberRoutes = new Hono<AppEnv>();
memberRoutes.use('*', requireRole('member'));

const KIND_LABEL: Record<string, string> = {
  member_deposit: 'Deposit', interest_credit: 'Interest', card_spend: 'Card', card_hold: 'Card (pending)', card_settle: 'Card', internal_transfer: 'Transfer',
  payment_reserve: 'Reserved for payment', payment_settle: 'Withdrawal', reversal: 'Released', topup: 'Top-up',
};

export function balanceSeries(userId: number, days: number) {
  const to = today();
  const from = addDays(to, -days + 1);
  const series = ['available', 'savings', 'reserved'].map((b) => dailyBalances(memberAccountCode(userId, b as any), from, to));
  const pts: { x: string; y: number }[] = [];
  for (const d of series[0].keys()) pts.push({ x: d, y: series.reduce((s, m) => s + (m.get(d) ?? 0), 0) });
  return pts;
}

memberRoutes.get('/', (c) => {
  const user = c.get('user')!;
  const pos = memberPosition(user.id);
  const rates = currentRates(user.id);
  const period = today().slice(0, 7);
  const accruedMonth = accruedInPeriod(user.id, periodStart(period), today());
  const accruedTotal = accruedUnpaid(user.id);
  const dailyNow = dailyInterest(pos.savings, rates.savings?.annual_rate ?? '0').plus(dailyInterest(pos.available, rates.available?.annual_rate ?? '0'));
  const pts = balanceSeries(user.id, 120);
  const spend = spendByCategory(user.id, periodStart(period), today());
  const recent = memberTransactions(user.id, { limit: 8 });
  const pending = listPayments({ userId: user.id, status: 'open' });
  const profile = memberProfile(user.id)!;
  const accounts = linkedAccounts(user.id);
  const userCards = cards(user.id);

  const body = html`
    ${pageHead(`Good ${greeting()}, ${user.full_name.split(' ')[0]}`, html`Member ${user.member_ref} ${user.is_demo ? html`· <span class="badge sim">Demo member</span>` : ''}`)}
    <section class="hero">
      <div class="hero-main">
        <div class="hero-label">Total balance with Hobbs Financial ${simTag(config.isSandbox)}</div>
        <div class="hero-value">${formatGBP(pos.totalClaim)}</div>
        <div class="hero-sub">Interest accrued this month <b>${formatGBP(roundPence(accruedMonth))}</b> · earning about <b>${formatGBP(roundPence(dailyNow))}</b> a day</div>
      </div>
      <div class="hero-actions">
        <a class="btn gold" href="/app/payments">Move money</a>
        <a class="btn ghost-light" href="/app/statements">Statements</a>
      </div>
    </section>
    <div class="kpis">
      ${kpi('Available to spend', formatGBP(pos.available), rates.available ? `${formatRate(rates.available.annual_rate)} ${rates.available.rate_type}` : 'No interest on this balance', pos.available < 0 ? 'bad' : 'default')}
      ${kpi('Savings', formatGBP(pos.savings), rates.savings ? html`${formatRate(rates.savings.annual_rate)} ${rates.savings.rate_type}${rates.savings.fixed_until ? ` until ${formatDate(rates.savings.fixed_until)}` : ''}` : 'No rate set', 'gold')}
      ${kpi('Pending payments', formatGBP(pos.reserved), 'Reserved for withdrawals in progress')}
      ${kpi('Card spending to repay', formatGBP(pos.cardOutstanding), `Already deducted from available · ${formatGBP(monthSpend(user.id, period))} spent this month`)}
      ${kpi('Interest accrued, not yet paid', formatGBP(roundPence(accruedTotal)), 'Credited monthly after approval')}
    </div>
    <div class="grid-2">
      ${card('Balance — last 120 days', lineChart([{ name: 'Total balance', points: pts }], { title: 'Total balance over time', area: true, xLabel: (d) => formatDate(d).replace(/ \d{4}$/, '') }))}
      ${card(`Card spending — ${formatPeriod(period)}`, spend.length ? barList(spend.map((s) => ({ label: s.category, value: s.total }))) : empty('No card spending this month'))}
    </div>
    <div class="grid-2">
      ${card('Recent activity', activityTable(recent), { actions: html`<a class="link" href="/app/transactions">All activity →</a>` })}
      <div class="stack">
        ${card('Payments in progress', pending.length ? html`<ul class="list">${pending.map((p) => html`<li><span>${formatGBP(p.amount)} to •••• ${p.recipient_last4 ?? ''}<small>${formatDateTime(p.requested_at)}</small></span>${badge(p.status)}</li>`)}</ul>` : empty('Nothing in progress'))}
        ${card('Linked accounts & cards', html`<ul class="list">
          ${accounts.map((a) => html`<li><span>${a.label} · ${a.sortCodeMasked} •••• ${a.last4}<small>${a.account_name}</small></span>${a.is_simulated ? badge('simulated') : a.approved ? badge('active', 'approved') : badge('pending', 'awaiting approval')}</li>`)}
          ${userCards.map((k) => html`<li><span>${k.nickname} •••• ${k.last4}<small>${k.issuer} ${k.card_type} card</small></span>${k.is_simulated ? badge('simulated') : badge('active', 'linked')}</li>`)}
          ${!accounts.length && !userCards.length ? html`<li class="muted">None linked yet</li>` : ''}
        </ul>`, { actions: html`<a class="link" href="/app/account">Manage →</a>` })}
        ${card('Your limits', html`<dl class="dl">
          <dt>Per payment</dt><dd>${formatGBP(profile.per_payment_limit)}</dd>
          <dt>Daily</dt><dd>${formatGBP(profile.daily_limit)}</dd>
          <dt>Monthly</dt><dd>${formatGBP(profile.monthly_limit)}</dd>
          <dt>Monthly card spending</dt><dd>${formatGBP(profile.card_monthly_limit)}</dd></dl>`)}
      </div>
    </div>`;
  return c.html(page(c, { title: 'Overview', body, area: 'member', active: '/app' }));
});

function greeting(): string {
  const h = Number(new Date().toLocaleString('en-GB', { hour: 'numeric', hour12: false, timeZone: 'Europe/London' }));
  return h < 12 ? 'morning' : h < 18 ? 'afternoon' : 'evening';
}

function activityTable(rows: ReturnType<typeof memberTransactions>): Html {
  if (!rows.length) return empty('No activity yet');
  return html`<div class="table-wrap"><table class="table">
    <thead><tr><th>Date</th><th>Description</th><th class="hide-sm">Balance</th><th class="num">Amount</th></tr></thead>
    <tbody>${rows.map((r) => html`<tr>
      <td class="nowrap">${formatDate(r.entry_date).replace(/ \d{4}$/, '')}</td>
      <td>${r.description} <small class="muted block">${KIND_LABEL[r.kind] ?? ''}</small></td>
      <td class="hide-sm"><span class="chip">${r.bucket}</span></td>
      ${r.amount === 0
        ? html`<td class="num amt-move">${formatGBP(r.moved)}<small class="block">moved</small></td>`
        : html`<td class="num ${r.amount < 0 ? 'neg' : 'pos'}">${r.amount > 0 ? '+' : ''}${formatGBP(r.amount)}</td>`}</tr>`)}
    </tbody></table></div>`;
}

memberRoutes.get('/transactions', (c) => {
  const user = c.get('user')!;
  const tab = c.req.query('tab') === 'cards' ? 'cards' : 'all';
  const body = html`
    ${pageHead('Activity', 'Every movement on your Hobbs Financial balances')}
    <div class="tabs"><a href="/app/transactions" class="${tab === 'all' ? 'active' : ''}">Balances</a><a href="/app/transactions?tab=cards" class="${tab === 'cards' ? 'active' : ''}">Card transactions</a></div>
    ${tab === 'all' ? card('Balance activity', activityTable(memberTransactions(user.id, { limit: 500 }))) : card('Card transactions', cardTable(cardTransactions({ userId: user.id, limit: 500 })))}`;
  return c.html(page(c, { title: 'Activity', body, area: 'member', active: '/app/transactions' }));
});

export function cardTable(rows: any[], showMember = false): Html {
  if (!rows.length) return empty('No card transactions');
  return html`<div class="table-wrap"><table class="table">
    <thead><tr><th>Date</th>${showMember ? html`<th>Member</th>` : ''}<th>Merchant</th><th>Category</th><th>Card</th><th>Status</th><th class="num">Amount</th></tr></thead>
    <tbody>${rows.map((t) => html`<tr>
      <td class="nowrap">${formatDate(t.txn_date)}</td>${showMember ? html`<td>${t.full_name}</td>` : ''}
      <td>${t.merchant} ${simTag(t.is_simulated)}</td><td><span class="chip">${t.category}</span></td>
      <td class="nowrap">${t.nickname} •••• ${t.last4}</td><td>${badge(t.status)}</td>
      <td class="num ${t.amount > 0 ? 'neg' : 'pos'}">${t.amount > 0 ? '−' : '+'}${formatGBP(Math.abs(t.amount))}</td></tr>`)}</tbody></table></div>`;
}

// ---------------------------------------------------------------- Move money

memberRoutes.get('/payments', (c) => {
  const user = c.get('user')!;
  const pos = memberPosition(user.id);
  const accounts = linkedAccounts(user.id).filter((a) => a.approved);
  const history = listPayments({ userId: user.id, limit: 50 });
  const dupOf = c.req.query('dup');
  const body = html`
    ${pageHead('Move money', 'Withdraw to your own bank account or move money between your balances')}
    <div class="grid-2">
      ${card('Withdraw to your bank', accounts.length ? html`
        <form method="post" action="/app/payments/withdraw" class="stack" data-confirm="Request this withdrawal?">${csrf(c)}
          <input type="hidden" name="idempotency_key" value="${newIdempotencyKey()}">
          <label class="field"><span>Amount (£)</span><input name="amount" inputmode="decimal" required placeholder="0.00" autocomplete="off"></label>
          <label class="field"><span>From</span><select name="bucket">
            <option value="available">Available — ${formatGBP(pos.available)}</option>
            <option value="savings">Savings — ${formatGBP(pos.savings)}</option></select></label>
          <label class="field"><span>To</span><select name="recipient_id">${accounts.map((a) => html`<option value="${a.id}">${a.label} · ${a.sortCodeMasked} •••• ${a.last4}${a.is_simulated ? ' (simulated)' : ''}</option>`)}</select></label>
          <label class="field"><span>Reference <small>(optional)</small></span><input name="reference" maxlength="18"></label>
          ${dupOf ? html`<label class="check warn"><input type="checkbox" name="confirm_not_duplicate" value="1"> This is not a duplicate of request #${dupOf}</label>` : ''}
          ${totpField('Confirm with your authenticator code')}
          <button class="btn primary" type="submit">Request withdrawal</button>
          <p class="fine">Funds are reserved straight away and sent once the administrator approves. Payments only go to your approved accounts.</p>
        </form>` : html`<p>You don't have an approved bank account yet. <a class="link" href="/app/account">Add one</a> and the administrator will verify it.</p>`)}
      ${card('Move between your balances', html`
        <form method="post" action="/app/transfer" class="stack">${csrf(c)}
          <label class="field"><span>Amount (£)</span><input name="amount" inputmode="decimal" required placeholder="0.00"></label>
          <label class="field"><span>Direction</span><select name="direction">
            <option value="savings_to_available">Savings → Available (${formatGBP(pos.savings)} in savings)</option>
            <option value="available_to_savings">Available → Savings (${formatGBP(pos.available)} available)</option></select></label>
          <button class="btn" type="submit">Move money</button>
          <p class="fine">Instant. Interest is calculated on each balance at the end of every day.</p>
        </form>`)}
    </div>
    ${card('Your payment requests', history.length ? html`<div class="table-wrap"><table class="table">
      <thead><tr><th>Ref</th><th class="hide-sm">Requested</th><th>To</th><th>Status</th><th class="num">Amount</th><th></th></tr></thead>
      <tbody>${history.map((p) => html`<tr>
        <td class="mono">HFP${p.id}<small class="block muted">${formatDate(p.requested_at)}</small></td><td class="nowrap hide-sm">${formatDateTime(p.requested_at)}</td>
        <td>${p.kind === 'card_repayment' ? 'Card repayment' : html`•••• ${p.recipient_last4}`}</td>
        <td>${badge(p.status)}${p.failure_reason ? html`<small class="muted block">${p.failure_reason}</small>` : ''}${p.decision_note && p.status === 'rejected' ? html`<small class="muted block">${p.decision_note}</small>` : ''}</td>
        <td class="num">${formatGBP(p.amount)}</td>
        <td>${p.status === 'pending_approval' && p.kind !== 'card_repayment' ? html`<form method="post" action="/app/payments/${p.id}/cancel" data-confirm="Cancel this request?">${csrf(c)}<button class="btn small ghost" type="submit">Cancel</button></form>` : ''}</td></tr>`)}
      </tbody></table></div>` : empty('No payment requests yet'))}`;
  return c.html(page(c, { title: 'Move money', body, area: 'member', active: '/app/payments' }));
});

memberRoutes.post('/payments/withdraw', async (c) => {
  const user = c.get('user')!;
  const f = await form(c);
  requireStepUp(c, f.totp);
  try {
    const id = requestWithdrawal({
      userId: user.id,
      amount: parsePounds(f.amount),
      recipientId: Number(f.recipient_id),
      sourceBucket: f.bucket === 'savings' ? 'savings' : 'available',
      reference: f.reference,
      idempotencyKey: f.idempotency_key ?? '',
      identityVerified: true,
      confirmNotDuplicate: f.confirm_not_duplicate === '1',
    }, actorOf(c));
    flash(c, 'ok', `Withdrawal HFP${id} requested. The funds are reserved and awaiting approval.`);
    return c.redirect('/app/payments', 303);
  } catch (e) {
    if (e instanceof DuplicatePaymentError) {
      flash(c, 'err', e.message);
      return c.redirect(`/app/payments?dup=${e.duplicateOf}`, 303);
    }
    throw e;
  }
});

memberRoutes.post('/payments/:id/cancel', (c) => {
  cancelPayment(idParam(c), c.get('user')!.id, actorOf(c));
  flash(c, 'ok', 'Request cancelled and funds released.');
  return c.redirect('/app/payments', 303);
});

memberRoutes.post('/transfer', async (c) => {
  const f = await form(c);
  const [from, to] = f.direction === 'available_to_savings' ? ['available', 'savings'] as const : ['savings', 'available'] as const;
  moveBetweenBuckets(c.get('user')!.id, from, to, parsePounds(f.amount), actorOf(c));
  flash(c, 'ok', 'Transfer complete.');
  return c.redirect('/app/payments', 303);
});

// ---------------------------------------------------------------- Statements

memberRoutes.get('/statements', (c) => {
  const user = c.get('user')!;
  const periods = statementPeriods(user.id);
  const body = html`${pageHead('Statements', 'Monthly statements of your total balance')}
    ${card('Available statements', periods.length ? html`<ul class="list">${periods.map((p) => html`<li>
      <span>${formatPeriod(p)}${p === today().slice(0, 7) ? html` <small>month to date</small>` : ''}</span>
      <span class="row-actions"><a class="btn small" href="/app/statements/${p}">View / print</a><a class="btn small ghost" href="/app/statements/${p}.csv">CSV</a></span></li>`)}</ul>` : empty('No statements yet'))}`;
  return c.html(page(c, { title: 'Statements', body, area: 'member', active: '/app/statements' }));
});

memberRoutes.get('/statements/:file', (c) => {
  const user = c.get('user')!;
  const file = c.req.param('file');
  const csv = file.endsWith('.csv');
  const period = csv ? file.slice(0, -4) : file;
  if (!isPeriod(period)) throw new UserError('Statement not found', 404);
  audit(actorOf(c), 'statement.download', 'user', user.id, { period, format: csv ? 'csv' : 'html' });
  const s = monthlyStatement(user.id, period);
  if (csv) {
    return c.body(statementCsv(s), 200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="hobbs-financial-${user.member_ref}-${period}.csv"` });
  }
  return c.html(page(c, { title: `Statement ${formatPeriod(period)}`, body: statementView(s, `/app/statements/${period}.csv`), area: 'member', active: '/app/statements' }));
});

export function statementView(s: ReturnType<typeof monthlyStatement>, csvHref: string): Html {
  return html`<article class="statement">
    <div class="no-print actions-row"><button class="btn" type="button" data-print>Print / save as PDF</button><a class="btn ghost" href="${csvHref}">Download CSV</a></div>
    ${s.isSimulated ? html`<div class="sim-watermark">SIMULATED — NOT REAL MONEY</div>` : ''}
    <header class="statement-head">
      <div class="statement-brand">${raw('<svg class="crest" viewBox="0 0 48 48"><path d="M24 3 6 10v13c0 11 7.6 18.6 18 22 10.4-3.4 18-11 18-22V10L24 3Z" fill="#0B1F3A" stroke="#C9A24B" stroke-width="1.6"/><text x="24" y="29.5" text-anchor="middle" font-family="Cormorant Garamond, Georgia, serif" font-weight="700" font-size="15" fill="#E3C67B">HF</text></svg>')}<div><div class="wordmark"><b>Hobbs</b> Financial</div><div class="tagline">Statement of account</div></div></div>
      <dl class="dl compact"><dt>Member</dt><dd>${s.user.name}</dd><dt>Reference</dt><dd>${s.user.ref}</dd><dt>Period</dt><dd>${formatDate(s.from)} – ${formatDate(s.to)}</dd></dl>
    </header>
    <div class="kpis small">
      ${kpi('Opening balance', formatGBP(s.opening.totalClaim))}
      ${kpi('Money in', formatGBP(s.totalIn))}
      ${kpi('Money out', formatGBP(s.totalOut))}
      ${kpi('Closing balance', formatGBP(s.closing.totalClaim), undefined, 'gold')}
    </div>
    <div class="table-wrap"><table class="table statement-table">
      <thead><tr><th>Date</th><th>Description</th><th class="num">Money in</th><th class="num">Money out</th><th class="num">Balance</th></tr></thead>
      <tbody>
        <tr class="sub"><td>${formatDate(s.from)}</td><td>Opening balance</td><td></td><td></td><td class="num">${formatGBP(s.opening.totalClaim)}</td></tr>
        ${s.lines.map((l) => html`<tr><td class="nowrap">${formatDate(l.date)}</td><td>${l.description}</td><td class="num pos">${l.moneyIn ? formatGBP(l.moneyIn) : ''}</td><td class="num">${l.moneyOut ? formatGBP(l.moneyOut) : ''}</td><td class="num">${formatGBP(l.balance)}</td></tr>`)}
        <tr class="sub"><td>${formatDate(s.to)}</td><td>Closing balance</td><td></td><td></td><td class="num"><b>${formatGBP(s.closing.totalClaim)}</b></td></tr>
      </tbody></table></div>
    <div class="grid-2">
      <dl class="dl"><dt>Available at close</dt><dd>${formatGBP(s.closing.available)}</dd><dt>Savings at close</dt><dd>${formatGBP(s.closing.savings)}</dd><dt>Reserved for payments</dt><dd>${formatGBP(s.closing.reserved)}</dd><dt>Card spending awaiting repayment</dt><dd>${formatGBP(s.closing.cardOutstanding)}</dd></dl>
      <dl class="dl"><dt>Interest credited in period</dt><dd>${formatGBP(s.interestCredited)}</dd><dt>Interest accrued in period</dt><dd>${formatGBP(s.interestAccruedInPeriod)}</dd><dt>Savings rate</dt><dd>${s.rates.savings ? `${formatRate(s.rates.savings.annual_rate)} ${s.rates.savings.rate_type}` : '—'}</dd><dt>Available rate</dt><dd>${s.rates.available ? `${formatRate(s.rates.available.annual_rate)} ${s.rates.available.rate_type}` : '—'}</dd></dl>
    </div>
    <p class="fine">Interest accrues daily on end-of-day balances (actual/365) and is credited monthly. Balances held with Hobbs Financial are a private family arrangement and are not protected by the Financial Services Compensation Scheme.</p>
  </article>`;
}

// ---------------------------------------------------------------- Notifications & account

memberRoutes.get('/notifications', (c) => {
  const user = c.get('user')!;
  const list = listNotifications(user.id, 100);
  const body = html`${pageHead('Notifications', undefined, html`<form method="post" action="/app/notifications/read">${csrf(c)}<button class="btn small ghost">Mark all read</button></form>`)}
    ${card('Latest', notificationList(list))}`;
  return c.html(page(c, { title: 'Notifications', body, area: 'member' }));
});

export function notificationList(list: any[]): Html {
  if (!list.length) return empty('No notifications');
  return html`<ul class="notifs">${list.map((n) => html`<li class="${n.read_at ? '' : 'unread'}">
    <span class="nt ${n.type}">${n.type}</span>
    <div><b>${n.title}</b><p>${n.body}</p><small>${formatDateTime(n.created_at)}</small></div>
    ${n.link ? html`<a class="link" href="${n.link}">View</a>` : ''}</li>`)}</ul>`;
}

memberRoutes.post('/notifications/read', (c) => {
  markAllRead(c.get('user')!.id);
  return back(c, '/app/notifications');
});

memberRoutes.get('/account', (c) => {
  const user = c.get('user')!;
  const accounts = linkedAccounts(user.id);
  const rates = rateHistory(user.id);
  const body = html`${pageHead('Account & security', `${user.full_name} · ${user.email}`)}
    <div class="grid-2">
      ${card('Bank accounts for withdrawals', html`
        <ul class="list">${accounts.map((a) => html`<li><span>${a.label} · ${a.sortCodeMasked} •••• ${a.last4}<small>${a.account_name}${a.institution ? ` · ${a.institution}` : ''} · Confirmation of Payee: ${a.cop_status.replace('_', ' ')}</small></span>${a.is_simulated ? badge('simulated') : a.approved ? badge('active', 'approved') : badge('pending', 'awaiting approval')}</li>`)}
        ${!accounts.length ? html`<li class="muted">No accounts yet</li>` : ''}</ul>
        <details class="disclose"><summary>Add your bank account</summary>
          <form method="post" action="/app/account/linked" class="stack">${csrf(c)}
            <label class="field"><span>Nickname</span><input name="label" placeholder="e.g. Current account" maxlength="40"></label>
            <label class="field"><span>Name on the account</span><input name="account_name" required maxlength="70"></label>
            <label class="field"><span>Bank</span><input name="institution" maxlength="60"></label>
            <div class="row"><label class="field"><span>Sort code</span><input name="sort_code" inputmode="numeric" required placeholder="00-00-00" maxlength="8"></label>
            <label class="field"><span>Account number</span><input name="account_number" inputmode="numeric" required maxlength="8"></label></div>
            ${totpField()}
            <button class="btn" type="submit">Add account</button>
            <p class="fine">Account details are encrypted and only the last four digits are ever shown. The administrator verifies new accounts before money can be sent to them.</p>
          </form></details>`)}
      ${card('Interest rate history', rates.length ? html`<div class="table-wrap"><table class="table"><thead><tr><th>From</th><th>Balance</th><th>Rate</th><th>Type</th></tr></thead><tbody>
        ${rates.map((r) => html`<tr><td>${formatDate(r.effective_from)}</td><td>${r.bucket}</td><td>${formatRate(r.annual_rate)}</td><td>${badge(r.rate_type)}${r.fixed_until ? html` <small>until ${formatDate(r.fixed_until)}</small>` : ''}</td></tr>`)}</tbody></table></div>` : empty('No rates set yet'))}
    </div>
    <div class="grid-2">
      ${card('Change password', html`<form method="post" action="/app/account/password" class="stack">${csrf(c)}
        <label class="field"><span>Current password</span><input type="password" name="current" autocomplete="current-password" required></label>
        <label class="field"><span>New password</span><input type="password" name="next" autocomplete="new-password" required minlength="12"></label>
        ${totpField()}
        <button class="btn" type="submit">Update password</button></form>`)}
      ${card('Two-step verification', html`<p>${badge('active', 'On')} Your account is protected with an authenticator app. Contact the administrator if you lose access to your device.</p>`)}
    </div>`;
  return c.html(page(c, { title: 'Account', body, area: 'member', active: '/app/account' }));
});

memberRoutes.post('/account/linked', async (c) => {
  const f = await form(c);
  requireStepUp(c, f.totp);
  addLinkedAccount({ userId: c.get('user')!.id, label: f.label ?? '', accountName: f.account_name ?? '', institution: f.institution, sortCode: f.sort_code ?? '', accountNumber: f.account_number ?? '' }, actorOf(c));
  flash(c, 'ok', 'Account added. It will be available for withdrawals once the administrator has verified it.');
  return c.redirect('/app/account', 303);
});

memberRoutes.post('/account/password', async (c) => {
  const f = await form(c);
  requireStepUp(c, f.totp);
  const user = getUser(c.get('user')!.id)!;
  if (!verifyPassword(f.current ?? '', user.password_hash)) throw new UserError('Current password is incorrect');
  const weak = validatePasswordStrength(f.next ?? '');
  if (weak) throw new UserError(weak);
  db().run('UPDATE users SET password_hash = ? WHERE id = ?', hashPassword(f.next), user.id);
  db().run('DELETE FROM sessions WHERE user_id = ? AND id <> ?', user.id, c.get('session')!.id);
  audit(actorOf(c), 'auth.password.change', 'user', user.id);
  flash(c, 'ok', 'Password updated. Other devices have been signed out.');
  return c.redirect('/app/account', 303);
});

export { D, formatShortMonth };
