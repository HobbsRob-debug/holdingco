import { db } from '../../db/db.ts';
import { nowIso } from '../../lib/dates.ts';
import { UserError } from '../../lib/errors.ts';
import { audit, type AuditActor } from '../audit/audit.ts';
import { allGatesPassed } from '../compliance/compliance.ts';
import { config } from '../../config.ts';

/**
 * Future business lines. Each is registered here so routes, menus and jobs can check
 * `isModuleEnabled`. They cannot be switched on until the listed permissions exist:
 * enabling requires production, all core go-live gates, and a module-specific
 * attestation recorded in the audit trail.
 */
export const EXPANSION_MODULES = [
  { id: 'business_lending', name: 'Business lending', requires: ['Legal opinion on lending to businesses', 'Credit policy & affordability framework', 'Loan agreement templates reviewed by a solicitor'] },
  { id: 'personal_lending', name: 'Personal lending', requires: ['FCA consumer credit authorisation (or legal confirmation of exemption)', 'Affordability & creditworthiness procedures', 'Consumer Duty framework'] },
  { id: 'mortgages', name: 'Mortgage management', requires: ['FCA home finance permissions (MCOB)', 'Professional indemnity insurance'] },
  { id: 'insurance', name: 'Insurance underwriting', requires: ['PRA/FCA authorisation as an insurer', 'Solvency II capital model'] },
  { id: 'acquisitions', name: 'Business acquisitions', requires: ['Corporate structure & legal advice', 'Due-diligence process'] },
  { id: 'private_equity', name: 'Private equity management', requires: ['FCA AIFM permissions (or legal confirmation of exemption)', 'Investor eligibility checks'] },
  { id: 'card_issuing', name: 'Card issuing (real-time controls & JIT funding)', requires: ['Contract with an FCA-regulated card issuer / programme manager', 'PCI DSS scope assessment', 'Issuer production credentials'] },
  { id: 'external_payments', name: 'External payment providers', requires: ['Regulated payment provider contract', 'Safeguarding arrangements reviewed'] },
] as const;

export type ModuleId = (typeof EXPANSION_MODULES)[number]['id'];

export function isModuleEnabled(id: ModuleId): boolean {
  return db().scalar<number>('SELECT enabled FROM feature_modules WHERE id = ?', id) === 1;
}

export function moduleStatus() {
  return EXPANSION_MODULES.map((m) => ({ ...m, enabled: isModuleEnabled(m.id) }));
}

export function enableModule(id: ModuleId, evidence: string, actor: AuditActor): void {
  const m = EXPANSION_MODULES.find((x) => x.id === id);
  if (!m) throw new UserError('Unknown module');
  if (!config.isProduction) throw new UserError('Expansion modules stay disabled in sandbox');
  if (!allGatesPassed()) throw new UserError('All core go-live gates must be attested first');
  if (evidence.trim().length < 20) throw new UserError(`Provide evidence for: ${m.requires.join('; ')}`);
  db().run('INSERT INTO feature_modules (id, enabled, changed_by, changed_at) VALUES (?,1,?,?) ON CONFLICT(id) DO UPDATE SET enabled = 1, changed_by = excluded.changed_by, changed_at = excluded.changed_at', id, actor.id ?? null, nowIso());
  audit(actor, 'module.enable', 'module', id, { evidence });
}

export function disableModule(id: ModuleId, actor: AuditActor): void {
  db().run('INSERT INTO feature_modules (id, enabled, changed_by, changed_at) VALUES (?,0,?,?) ON CONFLICT(id) DO UPDATE SET enabled = 0, changed_by = excluded.changed_by, changed_at = excluded.changed_at', id, actor.id ?? null, nowIso());
  audit(actor, 'module.disable', 'module', id);
}
