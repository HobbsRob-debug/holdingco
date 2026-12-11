import './helpers.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { D, formatGBP, parsePounds, parsePercent } from '../src/lib/money.ts';
import { decrypt, encrypt, hotp, base32Encode, verifyTotp, hashPassword, verifyPassword, totp } from '../src/lib/crypto.ts';

test('money parsing is exact and strict', () => {
  assert.equal(parsePounds('1,234.56'), 123456);
  assert.equal(parsePounds('£0.10') + parsePounds('0.20'), 30); // no 0.30000000000000004
  assert.equal(parsePounds('150'), 15000);
  for (const bad of ['', 'abc', '1.234', '-5', '0']) assert.throws(() => parsePounds(bad));
  assert.equal(parsePercent('3.25'), '0.0325');
  assert.throws(() => parsePercent('80'));
  assert.equal(formatGBP(-12345), '−£123.45');
  assert.equal(new D('0.1').plus('0.2').toString(), '0.3');
});

test('AES-GCM field encryption round-trips and detects tampering', () => {
  const c = encrypt('12345678');
  assert.notEqual(c, encrypt('12345678')); // random IV
  assert.equal(decrypt(c), '12345678');
  const raw = Buffer.from(c.slice(3), 'base64');
  raw[raw.length - 1] ^= 1;
  assert.throws(() => decrypt('v1:' + raw.toString('base64')));
});

test('scrypt password hashing', () => {
  const h = hashPassword('Correct-Horse-9');
  assert.ok(verifyPassword('Correct-Horse-9', h));
  assert.ok(!verifyPassword('wrong-password', h));
});

test('TOTP matches RFC 6238 test vector and blocks replay', () => {
  const secret = base32Encode(Buffer.from('12345678901234567890'));
  assert.equal(hotp(secret, 1), '287082'); // RFC 4226 / 6238 at T=59s (6-digit)
  const now = Date.now();
  const code = totp(secret, now);
  const step = verifyTotp(secret, code, 0, now);
  assert.ok(step);
  assert.equal(verifyTotp(secret, code, step!, now), null, 'same code cannot be used twice');
  assert.equal(verifyTotp(secret, '000000x', 0, now), null);
});

test('off-site backups are fully encrypted and tamper-evident', async () => {
  const { encryptBackup, decryptBackup } = await import('../src/backup.ts');
  const plain = Buffer.from('SQLite format 3\u0000 Eleanor Hobbs HF00003 balance 4093685');
  const enc = encryptBackup(plain);
  assert.ok(!enc.includes(Buffer.from('Eleanor')), 'no readable content');
  assert.deepEqual(decryptBackup(enc), plain);
  enc[enc.length - 1] ^= 1;
  assert.throws(() => decryptBackup(enc));
});
