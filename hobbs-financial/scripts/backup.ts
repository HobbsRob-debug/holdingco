/** Manual backup: `npm run backup`. Copy the result off-server (the scheduler also runs one daily). */
import { config } from '../src/config.ts';
import { initDb } from '../src/db/db.ts';
import { runBackup } from '../src/backup.ts';

initDb(config.databasePath);
const { path, bytes } = runBackup();
console.log(`Backup written: ${path} (${(bytes / 1024).toFixed(1)} KB)`);
console.log('Reminder: the encryption key is not in the backup — keep it in your password manager.');
