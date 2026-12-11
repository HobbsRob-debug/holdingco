/**
 * Builds the database baked into the offline demo, using the real app code:
 * the sandbox seed (demo family), authenticator apps enrolled for every demo login,
 * and - when Starling sandbox access is available - a live import from the Starling developer sandbox.
 * Run via build.mjs. Everything is fictional/sandbox data.
 */
import { config } from '../src/config.ts';
import { initDb, db } from '../src/db/db.ts';
import { encrypt, generateTotpSecret } from '../src/lib/crypto.ts';
import { StarlingSandboxProvider } from '../src/modules/banking/providers.ts';
import { createBankAccount, importTransactions } from '../src/modules/banking/banking.ts';

initDb(config.databasePath);
for (const u of db().all<{ id: number }>('SELECT id FROM users')) {
  db().run('UPDATE users SET mfa_secret_enc = ?, mfa_enabled = 1, mfa_last_step = 0 WHERE id = ?', encrypt(generateTotpSecret()), u.id);
}
if (process.env.STARLING_SANDBOX_TOKEN) {
  const accounts = await new StarlingSandboxProvider().listAccounts();
  for (const a of accounts) {
    const id = createBankAccount({ name: `Starling sandbox · ${a.name}`, institution: 'Starling Bank (sandbox)', provider: 'starling_sandbox', externalAccountUid: a.accountUid, externalCategoryUid: a.defaultCategory }, { id: 1, label: 'demo build' } as any);
    const r = await importTransactions(id, null);
    console.log(`Starling sandbox: ${a.name}: imported ${r.imported}, matched ${r.matched}`);
  }
} else {
  console.log('No STARLING_SANDBOX_TOKEN: building without Starling data');
}
db().raw.exec(`VACUUM INTO '${process.env.DEMO_OUT}'`);
console.log('demo database written', process.env.DEMO_OUT);
