import { mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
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
  prune(config.backupDir, '.db');
  if (config.backupOffsiteDir) {
    // Off-site copies leave this computer, so the whole file is encrypted (not just the sensitive fields).
    mkdirSync(config.backupOffsiteDir, { recursive: true });
    writeFileSync(join(config.backupOffsiteDir, `${path.split('/').pop()}.enc`), encryptBackup(readFileSync(path)));
    prune(config.backupOffsiteDir, '.db.enc');
  }
  return { path, bytes };
}

const MAGIC = Buffer.from('HFBK1');
const backupKey = () => createHash('sha256').update('hobbs-financial-backup:').update(config.encryptionKey).digest();

/** AES-256-GCM over the whole database file; key derived from DATA_ENCRYPTION_KEY. */
export function encryptBackup(plain: Buffer): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', backupKey(), iv);
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([MAGIC, iv, c.getAuthTag(), ct]);
}

export function decryptBackup(blob: Buffer): Buffer {
  if (!blob.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('Not a Hobbs Financial encrypted backup');
  const iv = blob.subarray(5, 17), tag = blob.subarray(17, 33);
  const d = createDecipheriv('aes-256-gcm', backupKey(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(blob.subarray(33)), d.final()]);
}

function prune(dir: string, ext: string): void {
  const files = readdirSync(dir).filter((f) => f.startsWith(`hobbs-${config.appEnv}-`) && f.endsWith(ext)).sort();
  for (const f of files.slice(0, Math.max(0, files.length - config.backupRetention))) {
    try { unlinkSync(join(dir, f)); } catch { /* ignore */ }
  }
}

export function listBackups() {
  return db().all<{ path: string; bytes: number; created_at: string }>('SELECT * FROM backups ORDER BY id DESC LIMIT 50');
}
