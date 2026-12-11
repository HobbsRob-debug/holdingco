import { createHash } from 'node:crypto';
import { db } from '../../db/db.ts';
import { nowIso } from '../../lib/dates.ts';

const GENESIS = '0'.repeat(64);

export interface AuditActor {
  id?: number | null;
  label?: string;
  ip?: string | null;
}

function digest(prev: string, at: string, actorId: number | null, action: string, entity: string | null, entityId: string | null, details: string | null): string {
  return createHash('sha256')
    .update([prev, at, actorId ?? '', action, entity ?? '', entityId ?? '', details ?? ''].join('|'))
    .digest('hex');
}

/** Append a tamper-evident audit record. Each record hashes the previous one. */
export function audit(actor: AuditActor | null, action: string, entity?: string, entityId?: string | number, details?: unknown): void {
  const d = db();
  d.tx(() => {
    const prev = d.one<{ hash: string }>('SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1')?.hash ?? GENESIS;
    const at = new Date().toISOString();
    const det = details === undefined ? null : JSON.stringify(details);
    const eid = entityId === undefined ? null : String(entityId);
    const hash = digest(prev, at, actor?.id ?? null, action, entity ?? null, eid, det);
    d.run(
      'INSERT INTO audit_log (at, actor_id, actor_label, action, entity, entity_id, details, ip, prev_hash, hash) VALUES (?,?,?,?,?,?,?,?,?,?)',
      at, actor?.id ?? null, actor?.label ?? (actor?.id ? null : 'system'), action, entity ?? null, eid, det, actor?.ip ?? null, prev, hash,
    );
  });
}

export function verifyAuditChain(): { ok: boolean; checked: number; brokenAt?: number } {
  const rows = db().all<any>('SELECT * FROM audit_log ORDER BY id');
  let prev = GENESIS;
  for (const r of rows) {
    const h = digest(prev, r.at, r.actor_id, r.action, r.entity, r.entity_id, r.details);
    if (r.prev_hash !== prev || r.hash !== h) return { ok: false, checked: rows.length, brokenAt: r.id };
    prev = r.hash;
  }
  return { ok: true, checked: rows.length };
}

export function recentAudit(limit = 200, filter?: string) {
  if (filter) {
    const f = `%${filter}%`;
    return db().all<any>(
      `SELECT a.*, u.full_name FROM audit_log a LEFT JOIN users u ON u.id = a.actor_id
       WHERE a.action LIKE ? OR a.entity LIKE ? OR a.details LIKE ? ORDER BY a.id DESC LIMIT ?`, f, f, f, limit);
  }
  return db().all<any>('SELECT a.*, u.full_name FROM audit_log a LEFT JOIN users u ON u.id = a.actor_id ORDER BY a.id DESC LIMIT ?', limit);
}

export { nowIso };
