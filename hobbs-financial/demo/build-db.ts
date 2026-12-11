/**
 * Builds the database baked into the offline demo, using the real app code.
 * Default: one admin login plus the Starling developer-sandbox customer, set up as a member,
 * with their account and transactions imported live from the Starling sandbox and posted to them.
 * With the seed run first (--with-demo-family), the fictional family is kept as well.
 */
import { config } from '../src/config.ts';
import { initDb, db } from '../src/db/db.ts';
import { encrypt, generateTotpSecret } from '../src/lib/crypto.ts';
import { StarlingSandboxProvider } from '../src/modules/banking/providers.ts';
import { allocateTransaction, createBankAccount, ensureDefaultRules, importTransactions } from '../src/modules/banking/banking.ts';
import { createUser } from '../src/modules/members/members.ts';

const PASSWORD = 'Sandbox-Hobbs-2026';
initDb(config.databasePath);
ensureDefaultRules();
if (!db().one("SELECT id FROM users WHERE role = 'admin'")) {
  createUser({ email: 'admin@hobbs.example', fullName: 'Rob Hobbs', role: 'admin', password: PASSWORD });
}
const adminId = db().one<{ id: number }>("SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1")!.id;
const admin = { id: adminId, label: 'demo build' } as any;

if (process.env.STARLING_SANDBOX_TOKEN) {
  const starling = new StarlingSandboxProvider();
  const holder = await starling.accountHolder();
  const slug = (holder.name || 'starling customer').toLowerCase().replace(/[^a-z]+/g, '.').replace(/^\.|\.$/g, '');
  const email = `${slug}@starling-sandbox.example`;
  const memberId = db().one<{ id: number }>('SELECT id FROM users WHERE email = ?', email)?.id
    ?? createUser({ email, fullName: holder.name, role: 'member', password: PASSWORD }, admin);
  console.log(`Starling sandbox customer: ${holder.name} (${holder.type}) -> member ${memberId}`);
  for (const a of await starling.listAccounts()) {
    const existing = db().one<{ id: number }>("SELECT id FROM bank_accounts WHERE provider = 'starling_sandbox' AND external_account_uid = ?", a.accountUid);
    const id = existing?.id ?? createBankAccount({ name: `Starling · ${holder.name} · ${a.name}`.slice(0, 60), institution: 'Starling Bank (sandbox)', provider: 'starling_sandbox', externalAccountUid: a.accountUid, externalCategoryUid: a.defaultCategory }, admin);
    if (existing) db().run("UPDATE bank_accounts SET name = ? WHERE id = ? AND name LIKE 'Starling sandbox · %'", `Starling · ${holder.name} · ${a.name}`.slice(0, 60), id);
    const r = await importTransactions(id, null);
    // Everything on the customer's account is theirs: money in to their available balance, then money out from it.
    const txns = db().all<{ id: number }>("SELECT id FROM bank_transactions WHERE bank_account_id = ? AND status = 'unmatched' ORDER BY direction = 'out', txn_date, id", id);
    for (const t of txns) allocateTransaction(t.id, { type: 'member', userId: memberId, bucket: 'available' }, admin);
    console.log(`  ${a.name}${existing ? ' (already linked)' : ''}: ${r.imported} new transaction(s), ${txns.length} posted to ${holder.name}`);
  }
  // Label older Starling accounts with their owner's name.
  for (const b of db().all<{ id: number; name: string }>("SELECT id, name FROM bank_accounts WHERE provider = 'starling_sandbox' AND name LIKE 'Starling sandbox · %'")) {
    const owner = db().one<{ full_name: string }>('SELECT u.full_name FROM bank_transactions t JOIN users u ON u.id = t.matched_user_id WHERE t.bank_account_id = ? LIMIT 1', b.id);
    if (owner) db().run('UPDATE bank_accounts SET name = ? WHERE id = ?', `Starling · ${owner.full_name} · ${b.name.replace('Starling sandbox · ', '')}`.slice(0, 60), b.id);
  }
} else {
  console.log('No STARLING_SANDBOX_TOKEN: building without Starling data');
}
for (const u of db().all<{ id: number }>('SELECT id FROM users WHERE mfa_enabled = 0')) {
  db().run('UPDATE users SET mfa_secret_enc = ?, mfa_enabled = 1, mfa_last_step = 0 WHERE id = ?', encrypt(generateTotpSecret()), u.id);
}
db().raw.exec(`VACUUM INTO '${process.env.DEMO_OUT}'`);
console.log('demo database written', process.env.DEMO_OUT);
