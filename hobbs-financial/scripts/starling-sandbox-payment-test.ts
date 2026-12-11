/**
 * Send one small, signed test payment through the Starling DEVELOPER SANDBOX using the app's own
 * payment code (the same request signing and submission used for approved withdrawals).
 *
 *   node --no-warnings=ExperimentalWarning scripts/starling-sandbox-payment-test.ts <sort code> <account number> "<payee name>" [amount in pence]
 *
 * First run: creates a signing key in data/starling-sandbox-test/ and prints the public key to register
 * at developer.starlingbank.com (your application's Keys). Then asks for the Key UID and the paying
 * sandbox customer's access token (typed in, never stored). Sandbox only: no real money can move.
 */
import { createInterface } from 'node:readline/promises';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { stdin, stdout } from 'node:process';

const [sortCodeArg, accountArg, payeeArg, amountArg] = process.argv.slice(2);
const sortCode = (sortCodeArg ?? '').replace(/\D/g, '');
const accountNumber = (accountArg ?? '').replace(/\D/g, '');
const amount = Number(amountArg ?? 100);
if (sortCode.length !== 6 || accountNumber.length !== 8 || !payeeArg || !(amount > 0 && amount <= 1000)) {
  console.error('Usage: starling-sandbox-payment-test.ts <sort code> <account number> "<payee name>" [pence, max 1000]');
  process.exit(1);
}

const dir = 'data/starling-sandbox-test';
mkdirSync(dir, { recursive: true, mode: 0o700 });
const keyFile = `${dir}/private-key.pem`, pubFile = `${dir}/public-key.pem`, uidFile = `${dir}/key-uid.txt`;
const rl = createInterface({ input: stdin, output: stdout });

if (!existsSync(keyFile)) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  writeFileSync(keyFile, privateKey, { mode: 0o600 });
  writeFileSync(pubFile, publicKey);
}
if (!existsSync(uidFile)) {
  console.log('\n1) Register this PUBLIC key with Starling (developer.starlingbank.com → Applications → Hobbs Financial → Keys → Add, type RSA):\n');
  console.log(readFileSync(pubFile, 'utf8'));
  const uid = (await rl.question('2) Paste the Key UID Starling shows for it: ')).trim();
  if (!/^[0-9a-f-]{8,64}$/i.test(uid)) { console.error('That does not look like a Key UID.'); process.exit(1); }
  writeFileSync(uidFile, uid);
}

// Hidden input for the token.
async function askHidden(q: string): Promise<string> {
  const write = (rl as any)._writeToOutput;
  (rl as any)._writeToOutput = (s: string) => { if (s.includes(q)) stdout.write(s); };
  const v = await rl.question(q);
  (rl as any)._writeToOutput = write; stdout.write('\n');
  return v.trim();
}
const token = process.env.STARLING_SANDBOX_TOKEN || await askHidden('3) Paste the PAYING sandbox customer\'s access token (hidden): ');
rl.close();

process.env.APP_ENV = 'sandbox';
process.env.STARLING_SIGNING_KEY_PATH = keyFile;
process.env.STARLING_SIGNING_KEY_UID = readFileSync(uidFile, 'utf8').trim();
const { initDb } = await import('../src/db/db.ts');
const { StarlingProvider } = await import('../src/modules/banking/providers.ts');
initDb(':memory:');

const starling = new StarlingProvider({ token, base: process.env.STARLING_SANDBOX_TEST_BASE ?? 'https://api-sandbox.starlingbank.com' });
if (!starling.canInitiatePayments) { console.error('Signing key not configured.'); process.exit(1); }
const [acct] = await starling.listAccounts();
const account: any = { id: 0, name: 'test', provider: 'starling_sandbox', external_account_uid: acct.accountUid, external_category_uid: acct.defaultCategory };
const before = await starling.getBalance(account);
console.log(`\nPaying from sandbox account "${acct.name}" (balance £${(before / 100).toFixed(2)}) to ${payeeArg} ${sortCode} ${accountNumber}: £${(amount / 100).toFixed(2)}`);

const r = await starling.submitPayment(account, { idempotencyKey: randomUUID(), amount, reference: 'HF signing test', payee: { accountName: payeeArg, sortCode, accountNumber } });
if (r.status === 'failed') { console.error(`\n✗ ${r.failureReason}`); process.exit(2); }
console.log(`✓ Starling accepted the signed payment (order ${r.providerPaymentId}). Checking status…`);
let status = 'pending';
for (let i = 0; i < 10 && status === 'pending'; i++) {
  await new Promise((res) => setTimeout(res, 3000));
  status = (await starling.getPaymentStatus(account, r.providerPaymentId)).status;
}
const after = await starling.getBalance(account);
console.log(`Status: ${status}. Balance now £${(after / 100).toFixed(2)}.`);
console.log(status === 'failed' ? '\n✗ The payment failed at Starling.' : '\n✓ Signed payments work. Hobbs Financial can send approved payments to Starling.');
