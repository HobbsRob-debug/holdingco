import { addDays, today } from './lib/dates.ts';
import { accrueThrough } from './modules/interest/interest.ts';
import { runTopUps } from './modules/members/members.ts';
import { confirmSubmittedPayments } from './modules/payments/payments.ts';
import { runBackup } from './backup.ts';
import { config } from './config.ts';
import { audit } from './modules/audit/audit.ts';
import { riskReport } from './modules/risk/risk.ts';
import { notifyAdmins } from './modules/notifications/notifications.ts';
import { getSetting, setSetting } from './modules/risk/risk.ts';
import { syncApiAccounts } from './modules/banking/banking.ts';

/** Read-only bank feed sync. Warns admins once per day if a connection keeps failing. */
export async function bankSync(): Promise<void> {
  const res = await syncApiAccounts();
  const failed = res.filter((r) => r.error);
  const got = res.reduce((n, r) => n + (r.imported ?? 0), 0);
  setSetting('last_bank_sync', JSON.stringify({ at: new Date().toISOString(), imported: got, failed: failed.length }));
  const unmatched = res.reduce((n, r) => n + (r.imported ?? 0) - (r.matched ?? 0), 0);
  if (unmatched) notifyAdmins('banking', 'Bank transactions to allocate', `${unmatched} new bank transaction(s) could not be matched automatically.`, '/admin/banking');
  if (failed.length && getSetting('bank_sync_warned', '') !== today()) {
    notifyAdmins('banking', 'Bank sync problem', failed.map((f) => `${f.account}: ${f.error}`).join('; '), '/admin/banking');
    setSetting('bank_sync_warned', today());
  }
}

/**
 * Background jobs. They only ever do things that need no human authorisation:
 * accrue interest, internal top-ups, poll the bank for settlement of payments that an
 * administrator already approved, back up, and raise risk warnings.
 * Crediting interest and approving payments always wait for an administrator.
 */
export async function dailyJobs(): Promise<void> {
  const d = today();
  if (getSetting('last_daily_run', '') === d) return;
  const acc = accrueThrough(addDays(d, -1));
  const tops = runTopUps(d);
  const r = riskReport();
  const critical = r.alerts.filter((a) => a.severity === 'critical');
  if (critical.length) notifyAdmins('risk', 'Risk warning', critical.map((a) => a.title).join('; '), '/admin/risk');
  setSetting('last_daily_run', d);
  audit(null, 'scheduler.daily', undefined, undefined, { accrualRows: acc.rows, topUps: tops.length, criticalAlerts: critical.length });
}

export function startScheduler(): void {
  const safe = (fn: () => unknown) => async () => {
    try { await fn(); } catch (e) { console.error('[scheduler]', e); }
  };
  void safe(dailyJobs)();
  setInterval(safe(dailyJobs), 15 * 60_000);
  setInterval(safe(confirmSubmittedPayments), 5 * 60_000);
  setTimeout(safe(bankSync), 20_000);
  setInterval(safe(bankSync), 15 * 60_000);
  setInterval(safe(runBackup), config.backupIntervalHours * 3600_000);
}
