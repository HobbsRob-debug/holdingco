import { db } from '../../db/db.ts';
import { config } from '../../config.ts';
import { nowIso } from '../../lib/dates.ts';
import { UserError } from '../../lib/errors.ts';
import { audit, type AuditActor } from '../audit/audit.ts';

/**
 * Go-live gates. In production, real deposits and live payments stay switched off
 * until every gate below has a current attestation from an administrator, backed by
 * evidence (e.g. a solicitor's letter reference, a provider approval email, a
 * penetration-test report ID). The LIVE_PAYMENTS_ENABLED env flag is a further,
 * independent kill-switch for payments.
 */
export const GATES = [
  { id: 'legal_clearance', title: 'Legal clearance', detail: 'Written advice from a UK solicitor that the arrangement (holding and investing repayable family funds and paying interest) does not require FCA/PRA authorisation, or that authorisation is in place. Covers deposit-taking (FSMA s.19 / RAO art.5), consumer credit, payment services (PSRs 2017) and e-money rules.' },
  { id: 'tax_advice', title: 'Tax & accounting advice', detail: 'Accountant sign-off on how interest paid to family members and retained margin are taxed and reported (including tax on interest received by members).' },
  { id: 'family_agreements', title: 'Signed family agreements', detail: 'Each participating family member has signed written terms covering rates, access, risks (funds are NOT protected by the FSCS when held via Hobbs Financial) and how withdrawals work.' },
  { id: 'provider_approval', title: 'Banking provider approval', detail: 'The bank / Open Banking provider has approved this use of its API (production credentials, permitted use case, payment initiation consent).' },
  { id: 'security_testing', title: 'Independent security testing', detail: 'Independent penetration test completed and critical/high findings fixed.' },
  { id: 'data_protection', title: 'Data protection', detail: 'ICO registration (if required), privacy notice, and data processing records in place.' },
] as const;

export type GateId = (typeof GATES)[number]['id'];

export function gateStatus() {
  const rows = db().all<any>('SELECT c.*, u.full_name FROM compliance_attestations c JOIN users u ON u.id = c.attested_by WHERE c.revoked_at IS NULL ORDER BY c.id DESC');
  return GATES.map((g) => ({ ...g, attestation: rows.find((r) => r.gate === g.id) ?? null }));
}

export function allGatesPassed(): boolean {
  return gateStatus().every((g) => g.attestation);
}

export function attestGate(gate: GateId, evidence: string, actor: AuditActor): void {
  if (!GATES.some((g) => g.id === gate)) throw new UserError('Unknown gate');
  if (evidence.trim().length < 10) throw new UserError('Describe the evidence (document reference, date, who provided it)');
  db().run('INSERT INTO compliance_attestations (gate, attested_by, attested_at, evidence) VALUES (?,?,?,?)', gate, actor.id!, nowIso(), evidence.trim());
  audit(actor, 'compliance.attest', 'gate', gate, { evidence: evidence.trim() });
}

export function revokeGate(gate: GateId, actor: AuditActor): void {
  db().run('UPDATE compliance_attestations SET revoked_at = ?, revoked_by = ? WHERE gate = ? AND revoked_at IS NULL', nowIso(), actor.id!, gate);
  audit(actor, 'compliance.revoke', 'gate', gate);
}

/** Simulated/sandbox money is always allowed outside production. */
export function assertDepositsPermitted(): void {
  if (config.isSandbox) return;
  if (!allGatesPassed()) {
    throw new UserError('Recording real member deposits is disabled until every go-live gate is attested (Admin → Compliance).', 403);
  }
}

export function livePaymentsStatus(): { allowed: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (!config.isProduction) reasons.push('Running in sandbox: payments are simulated');
  if (!config.livePaymentsEnabled) reasons.push('LIVE_PAYMENTS_ENABLED is off');
  for (const g of gateStatus()) if (!g.attestation) reasons.push(`Gate not attested: ${g.title}`);
  return { allowed: reasons.length === 0, reasons };
}
