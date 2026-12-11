import { db } from '../../db/db.ts';
import { config } from '../../config.ts';
import { D, type Dec, formatGBP, formatRate, roundPence } from '../../lib/money.ts';
import { addDays, assertDate, formatPeriod, isPeriod, nowIso, periodEnd, periodStart, today } from '../../lib/dates.ts';
import { UserError } from '../../lib/errors.ts';
import { dailyBalances, memberAccount, memberAccountCode, platformAccount, postEntry } from '../../ledger/ledger.ts';
import { audit, type AuditActor } from '../audit/audit.ts';
import { notify, notifyAdmins } from '../notifications/notifications.ts';

/**
 * Interest engine
 *  - Rates are per member, per balance bucket (savings / available), fixed or variable,
 *    with full history. A rate applies from its effective date until superseded.
 *  - Interest accrues daily on the eligible end-of-day balance (negative balances earn nothing):
 *        daily = balance × annual rate ÷ day-count basis   (ACT/365 by default)
 *    Accruals are kept to sub-penny precision.
 *  - Monthly, a run totals each member's accruals (plus any sub-penny carried from last month),
 *    rounds to whole pence, carries the remainder forward, and waits for administrator approval
 *    before anything is credited.
 */

export type Bucket = 'savings' | 'available';
export const BUCKETS: Bucket[] = ['savings', 'available'];

export interface RateRow {
  id: number; user_id: number; bucket: Bucket; annual_rate: string; rate_type: 'fixed' | 'variable';
  effective_from: string; fixed_until: string | null; note: string | null; created_at: string;
}

export function rateHistory(userId?: number): (RateRow & { full_name?: string })[] {
  return userId
    ? db().all<RateRow>('SELECT * FROM interest_rates WHERE user_id = ? ORDER BY bucket, effective_from DESC', userId)
    : db().all<RateRow & { full_name: string }>('SELECT r.*, u.full_name FROM interest_rates r JOIN users u ON u.id = r.user_id ORDER BY r.effective_from DESC, u.full_name');
}

export function rateOn(userId: number, bucket: Bucket, date: string): RateRow | undefined {
  return db().one<RateRow>(
    'SELECT * FROM interest_rates WHERE user_id = ? AND bucket = ? AND effective_from <= ? ORDER BY effective_from DESC LIMIT 1',
    userId, bucket, date);
}

export function currentRates(userId: number, date = today()): Record<Bucket, RateRow | undefined> {
  return { savings: rateOn(userId, 'savings', date), available: rateOn(userId, 'available', date) };
}

function lastAccrualDate(userId: number, bucket: Bucket): string | undefined {
  return db().scalar<string>('SELECT MAX(accrual_date) FROM interest_accruals WHERE user_id = ? AND bucket = ?', userId, bucket) ?? undefined;
}

export function setRate(input: {
  userId: number; bucket: Bucket; annualRate: string; rateType: 'fixed' | 'variable'; effectiveFrom: string; fixedUntil?: string | null; note?: string;
}, actor: AuditActor): number {
  const eff = assertDate(input.effectiveFrom);
  const rate = new D(input.annualRate);
  if (rate.lt(-0.05) || rate.gt(0.25)) throw new UserError('Rate must be between -5% and 25%');
  if (input.rateType === 'fixed') {
    if (!input.fixedUntil) throw new UserError('A fixed rate needs a "fixed until" date');
    if (assertDate(input.fixedUntil) <= eff) throw new UserError('"Fixed until" must be after the effective date');
  }
  const accrued = lastAccrualDate(input.userId, input.bucket);
  if (accrued && eff <= accrued) {
    throw new UserError(`Interest has already been accrued up to ${accrued}. New rates must take effect after that date; history cannot be rewritten.`);
  }
  const current = rateOn(input.userId, input.bucket, eff);
  if (current && current.rate_type === 'fixed' && current.fixed_until && eff < current.fixed_until) {
    throw new UserError(`This member has a fixed rate of ${formatRate(current.annual_rate)} until ${current.fixed_until}. It cannot be changed before then.`);
  }
  const id = db().run(
    `INSERT INTO interest_rates (user_id, bucket, annual_rate, rate_type, effective_from, fixed_until, note, created_by, created_at)
     VALUES (?,?,?,?,?,?,?,?,?)
     ON CONFLICT(user_id, bucket, effective_from) DO UPDATE SET annual_rate = excluded.annual_rate, rate_type = excluded.rate_type,
       fixed_until = excluded.fixed_until, note = excluded.note, created_by = excluded.created_by, created_at = excluded.created_at`,
    input.userId, input.bucket, rate.toString(), input.rateType, eff, input.rateType === 'fixed' ? input.fixedUntil : null,
    input.note ?? null, actor.id ?? null, nowIso()).lastId;
  audit(actor, 'interest.rate.set', 'user', input.userId, { bucket: input.bucket, rate: rate.toString(), type: input.rateType, effectiveFrom: eff, fixedUntil: input.fixedUntil ?? null });
  notify(input.userId, 'interest', 'Interest rate update',
    `Your ${input.bucket} rate will be ${formatRate(rate)} (${input.rateType}) from ${eff}.`, '/app');
  return id;
}

export function dailyInterest(balancePence: number, annualRate: string | Dec): Dec {
  if (balancePence <= 0) return new D(0);
  return new D(balancePence).times(annualRate).div(config.dayCountBasis);
}

/**
 * Accrue interest for every member and bucket up to and including `through`.
 * Idempotent: days already accrued are skipped. Only complete days (before today) may be accrued.
 */
export function accrueThrough(through: string, opts: { allowToday?: boolean } = {}): { days: number; rows: number } {
  assertDate(through);
  const limit = opts.allowToday ? today() : addDays(today(), -1);
  if (through > limit) through = limit;
  const d = db();
  let rows = 0;
  let days = 0;
  d.tx(() => {
    for (const m of d.all<{ id: number }>("SELECT id FROM users WHERE role = 'member'")) {
      for (const bucket of BUCKETS) {
        const firstRate = d.scalar<string>('SELECT MIN(effective_from) FROM interest_rates WHERE user_id = ? AND bucket = ?', m.id, bucket);
        if (!firstRate) continue;
        const last = lastAccrualDate(m.id, bucket);
        const from = last ? addDays(last, 1) : firstRate;
        if (from > through) continue;
        const balances = dailyBalances(memberAccountCode(m.id, bucket), from, through);
        const rates = d.all<RateRow>('SELECT * FROM interest_rates WHERE user_id = ? AND bucket = ? ORDER BY effective_from', m.id, bucket);
        let span = 0;
        for (const [date, bal] of balances) {
          let rate: RateRow | undefined;
          for (const r of rates) if (r.effective_from <= date) rate = r;
          if (!rate) continue;
          const amount = dailyInterest(bal, rate.annual_rate);
          d.run('INSERT OR IGNORE INTO interest_accruals (user_id, bucket, accrual_date, eligible_balance, annual_rate, amount) VALUES (?,?,?,?,?,?)',
            m.id, bucket, date, Math.max(bal, 0), rate.annual_rate, amount.toString());
          rows++;
          span++;
        }
        days = Math.max(days, span);
      }
    }
  });
  return { days, rows };
}

/** Interest accrued but not yet credited (the accrued interest liability), in decimal pence. */
export function accruedUnpaid(userId?: number): Dec {
  // Unpaid = not in any run, or in a run still awaiting approval.
  const unpaid = "(run_id IS NULL OR run_id IN (SELECT id FROM interest_runs WHERE status = 'pending_approval'))";
  const rows = userId
    ? db().all<{ amount: string }>(`SELECT amount FROM interest_accruals WHERE ${unpaid} AND user_id = ?`, userId)
    : db().all<{ amount: string }>(`SELECT amount FROM interest_accruals WHERE ${unpaid}`);
  let total = rows.reduce((s, r) => s.plus(r.amount), new D(0));
  total = total.plus(carryForward(userId));
  return total;
}

function carryForward(userId?: number): Dec {
  // Latest posted carry-out per member
  const rows = db().all<{ user_id: number; carry_out: string }>(
    `SELECT l.user_id, l.carry_out FROM interest_run_lines l JOIN interest_runs r ON r.id = l.run_id
     WHERE r.status = 'posted' AND l.id IN (
       SELECT MAX(l2.id) FROM interest_run_lines l2 JOIN interest_runs r2 ON r2.id = l2.run_id WHERE r2.status = 'posted' GROUP BY l2.user_id)
     ${userId ? 'AND l.user_id = ?' : ''}`, ...(userId ? [userId] : []));
  return rows.reduce((s, r) => s.plus(r.carry_out), new D(0));
}

export function accruedInPeriod(userId: number, from: string, to: string): Dec {
  const rows = db().all<{ amount: string }>('SELECT amount FROM interest_accruals WHERE user_id = ? AND accrual_date BETWEEN ? AND ?', userId, from, to);
  return rows.reduce((s, r) => s.plus(r.amount), new D(0));
}

export function accrualSeries(userId: number, from: string, to: string) {
  return db().all<{ accrual_date: string; amount: string }>(
    'SELECT accrual_date, SUM(CAST(amount AS REAL)) AS amount FROM interest_accruals WHERE user_id = ? AND accrual_date BETWEEN ? AND ? GROUP BY accrual_date ORDER BY accrual_date',
    userId, from, to);
}

// ---------------- Monthly runs ----------------

export function prepareMonthlyRun(period: string, actor: AuditActor): number {
  if (!isPeriod(period)) throw new UserError('Period must be YYYY-MM');
  const end = periodEnd(period);
  if (end >= today()) throw new UserError(`${formatPeriod(period)} has not finished yet`);
  const d = db();
  const existing = d.one<{ id: number; status: string }>("SELECT id, status FROM interest_runs WHERE period = ? AND status <> 'rejected'", period);
  if (existing) throw new UserError(`A run for ${formatPeriod(period)} already exists (${existing.status.replace('_', ' ')})`);
  const earlierPending = d.one<{ period: string }>("SELECT period FROM interest_runs WHERE status = 'pending_approval' AND period < ?", period);
  if (earlierPending) throw new UserError(`Approve or reject the ${formatPeriod(earlierPending.period)} run first`);

  accrueThrough(end);
  return d.tx(() => {
    const runId = d.run('INSERT INTO interest_runs (period, status, total_pence, created_at, created_by) VALUES (?,?,?,?,?)',
      period, 'pending_approval', 0, nowIso(), actor.id ?? null).lastId;
    let total = 0;
    for (const m of d.all<{ id: number }>("SELECT id FROM users WHERE role = 'member'")) {
      // Include any earlier un-run days too, so nothing is ever skipped.
      const accrued = d.all<{ amount: string }>('SELECT amount FROM interest_accruals WHERE user_id = ? AND run_id IS NULL AND accrual_date <= ?', m.id, end)
        .reduce((s, r) => s.plus(r.amount), new D(0));
      const carriedIn = carryForward(m.id);
      const gross = accrued.plus(carriedIn);
      if (gross.isZero()) continue;
      const credited = Math.max(0, Math.floor(gross.toNumber())); // whole pence; remainder carried forward
      const carryOut = gross.minus(credited);
      d.run('INSERT INTO interest_run_lines (run_id, user_id, accrued, carried_in, credited_pence, carry_out) VALUES (?,?,?,?,?,?)',
        runId, m.id, accrued.toString(), carriedIn.toString(), credited, carryOut.toString());
      d.run('UPDATE interest_accruals SET run_id = ? WHERE user_id = ? AND run_id IS NULL AND accrual_date <= ?', runId, m.id, end);
      total += credited;
    }
    d.run('UPDATE interest_runs SET total_pence = ? WHERE id = ?', total, runId);
    audit(actor, 'interest.run.prepare', 'interest_run', runId, { period, total });
    notifyAdmins('interest', 'Interest run ready for approval', `${formatPeriod(period)}: ${formatGBP(total)} to credit to members.`, '/admin/interest');
    return runId;
  });
}

/** Credit the run. Must be called by an administrator who has just re-confirmed MFA. */
export function approveRun(runId: number, actor: AuditActor): number {
  const d = db();
  const run = d.one<any>('SELECT * FROM interest_runs WHERE id = ?', runId);
  if (!run) throw new UserError('Run not found', 404);
  if (run.status !== 'pending_approval') throw new UserError('This run has already been decided');
  const lines = d.all<{ user_id: number; credited_pence: number }>('SELECT user_id, credited_pence FROM interest_run_lines WHERE run_id = ? AND credited_pence > 0', runId);
  return d.tx(() => {
    let entryId: number | null = null;
    if (lines.length) {
      const total = lines.reduce((s, l) => s + l.credited_pence, 0);
      entryId = postEntry({
        date: periodEnd(run.period), // expense recognised in the month it accrued
        description: `Interest for ${formatPeriod(run.period)}`,
        kind: 'interest_credit',
        reference: `INT:${run.period}`,
        idempotencyKey: `interest_run:${runId}`,
        createdBy: actor.id,
        postings: [
          { account: platformAccount('INTEREST_EXPENSE'), amount: total },
          ...lines.map((l) => ({ account: memberAccount(l.user_id, 'savings'), amount: -l.credited_pence })),
        ],
      });
    }
    d.run('UPDATE interest_runs SET status = ?, decided_by = ?, decided_at = ?, entry_id = ? WHERE id = ?', 'posted', actor.id ?? null, nowIso(), entryId, runId);
    audit(actor, 'interest.run.approve', 'interest_run', runId, { period: run.period, total: run.total_pence });
    for (const l of lines) {
      notify(l.user_id, 'interest', 'Interest received', `${formatGBP(l.credited_pence)} interest for ${formatPeriod(run.period)} has been credited to your savings.`, '/app/transactions');
    }
    return runId;
  });
}

export function rejectRun(runId: number, reason: string, actor: AuditActor): void {
  const d = db();
  const run = d.one<any>('SELECT * FROM interest_runs WHERE id = ?', runId);
  if (!run || run.status !== 'pending_approval') throw new UserError('Only pending runs can be rejected');
  d.tx(() => {
    d.run('UPDATE interest_accruals SET run_id = NULL WHERE run_id = ?', runId);
    d.run('UPDATE interest_runs SET status = ?, decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?', 'rejected', actor.id ?? null, nowIso(), reason, runId);
    audit(actor, 'interest.run.reject', 'interest_run', runId, { reason });
  });
}

/** Rebuild a rejected period's accruals (e.g. after correcting a rate) — only allowed for un-run days. */
export function rebuildAccruals(userId: number, from: string, actor: AuditActor): number {
  const d = db();
  const locked = d.scalar<number>('SELECT COUNT(*) FROM interest_accruals WHERE user_id = ? AND accrual_date >= ? AND run_id IS NOT NULL', userId, from);
  if (locked) throw new UserError('Some of those days are already included in an interest run');
  const n = d.run('DELETE FROM interest_accruals WHERE user_id = ? AND accrual_date >= ?', userId, from).changes;
  audit(actor, 'interest.accruals.rebuild', 'user', userId, { from, removed: n });
  return n;
}

export function runs() {
  return db().all<any>('SELECT r.*, u.full_name AS decided_name FROM interest_runs r LEFT JOIN users u ON u.id = r.decided_by ORDER BY r.period DESC, r.id DESC');
}

export function runLines(runId: number) {
  return db().all<any>('SELECT l.*, u.full_name FROM interest_run_lines l JOIN users u ON u.id = l.user_id WHERE l.run_id = ? ORDER BY u.full_name', runId);
}

/** Interest paid in whole pence, per period, for P&L views. */
export function interestCreditedBetween(from: string, to: string, userId?: number): number {
  return db().scalar<number>(
    `SELECT COALESCE(SUM(l.credited_pence),0) FROM interest_run_lines l JOIN interest_runs r ON r.id = l.run_id
     WHERE r.status = 'posted' AND r.period BETWEEN ? AND ? ${userId ? 'AND l.user_id = ?' : ''}`,
    from.slice(0, 7), to.slice(0, 7), ...(userId ? [userId] : [])) ?? 0;
}

/** Projected annual figures, e.g. £100,000 at 5% earned vs 3% paid → £2,000 margin. */
export function projectAnnualMargin(capitalPence: number, portfolioYield: string, payableRate: string) {
  const gross = new D(capitalPence).times(portfolioYield);
  const payable = new D(capitalPence).times(payableRate);
  return { grossIncome: roundPence(gross), interestPayable: roundPence(payable), grossProfit: roundPence(gross.minus(payable)) };
}

export { periodStart };
