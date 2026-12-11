/**
 * Restore an encrypted off-site backup (.db.enc) to a plain database file.
 *   node --env-file=.env --no-warnings=ExperimentalWarning scripts/restore-backup.ts <backup.db.enc> <output.db>
 * Needs the same DATA_ENCRYPTION_KEY the backup was made with. Stop the app before replacing its database.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { decryptBackup } from '../src/backup.ts';

const [src, out] = process.argv.slice(2);
if (!src || !out) { console.error('Usage: restore-backup.ts <backup.db.enc> <output.db>'); process.exit(1); }
if (existsSync(out)) { console.error(`${out} already exists; choose a new file name.`); process.exit(1); }
writeFileSync(out, decryptBackup(readFileSync(src)), { mode: 0o600 });
console.log(`Restored to ${out}. To use it, stop the app and replace the file at DATABASE_PATH (data/hobbs-<env>.db).`);
