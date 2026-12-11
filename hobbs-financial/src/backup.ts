import { mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { db } from './db/db.ts';
import { config } from './config.ts';

/**
 * Consistent online backup using SQLite's VACUUM INTO (safe while the app is running).
 * Backups contain encrypted bank details; the encryption key is NOT in the backup,
 * so store the key separately (password manager / host secret store).
 */
export function runBackup(): { path: string; bytes: number } {
  mkdirSync(config.backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const path = join(config.backupDir, `hobbs-${config.appEnv}-${stamp}.db`);
  db().raw.exec(`VACUUM INTO '${path.replace(/'/g, "''")}'`);
  const bytes = statSync(path).size;
  db().run('INSERT INTO backups (path, bytes, created_at) VALUES (?,?,?)', path, bytes, new Date().toISOString());
  prune();
  return { path, bytes };
}

function prune(): void {
  const files = readdirSync(config.backupDir).filter((f) => f.startsWith(`hobbs-${config.appEnv}-`) && f.endsWith('.db')).sort();
  for (const f of files.slice(0, Math.max(0, files.length - config.backupRetention))) {
    try { unlinkSync(join(config.backupDir, f)); } catch { /* ignore */ }
  }
}

export function listBackups() {
  return db().all<{ path: string; bytes: number; created_at: string }>('SELECT * FROM backups ORDER BY id DESC LIMIT 50');
}
