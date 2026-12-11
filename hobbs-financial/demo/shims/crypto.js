// node:crypto subset for the browser, backed by audited @noble libraries.
import { Buffer } from 'buffer';
import { sha256, sha512 } from '@noble/hashes/sha2.js';
import { sha1 } from '@noble/hashes/legacy.js';
import { hmac } from '@noble/hashes/hmac.js';
import { scrypt } from '@noble/hashes/scrypt.js';
import { gcm } from '@noble/ciphers/aes.js';

const toBytes = (d, enc) => (typeof d === 'string' ? Buffer.from(d, enc || 'utf8') : d instanceof Uint8Array ? d : Buffer.from(d));
const out = (bytes, enc) => { const b = Buffer.from(bytes); return enc ? b.toString(enc) : b; };

export function randomBytes(n) { const b = Buffer.alloc(n); crypto.getRandomValues(b); return b; }
export function randomUUID() {
  if (globalThis.crypto?.randomUUID) { try { return crypto.randomUUID(); } catch { /* insecure context */ } }
  const b = randomBytes(16); b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const HASHES = { sha256, sha512, sha1 };
function hasher(fn) {
  const parts = [];
  const api = {
    update(d, enc) { parts.push(toBytes(d, enc)); return api; },
    digest(enc) { return out(fn(Buffer.concat(parts)), enc); },
  };
  return api;
}
export function createHash(alg) { const h = HASHES[alg]; if (!h) throw new Error('hash ' + alg); return hasher(h); }
export function createHmac(alg, key) { const h = HASHES[alg]; if (!h) throw new Error('hmac ' + alg); return hasher((m) => hmac(h, toBytes(key), m)); }

export function scryptSync(pw, salt, keylen, o = {}) {
  return Buffer.from(scrypt(toBytes(pw), toBytes(salt), { N: o.N ?? 16384, r: o.r ?? 8, p: o.p ?? 1, dkLen: keylen, maxmem: 2 ** 31 }));
}
export function timingSafeEqual(a, b) {
  if (a.length !== b.length) throw new RangeError('Input buffers must have the same byte length');
  let d = 0; for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i]; return d === 0;
}

export function createCipheriv(_alg, key, iv) {
  const parts = []; let tag = null;
  return {
    update(d, enc) { parts.push(toBytes(d, enc)); return Buffer.alloc(0); },
    final() { const ct = gcm(toBytes(key), toBytes(iv)).encrypt(Buffer.concat(parts)); tag = Buffer.from(ct.subarray(ct.length - 16)); return Buffer.from(ct.subarray(0, ct.length - 16)); },
    getAuthTag() { return tag; },
  };
}
export function createDecipheriv(_alg, key, iv) {
  const parts = []; let tag = null;
  return {
    setAuthTag(t) { tag = toBytes(t); },
    update(d) { parts.push(toBytes(d)); return Buffer.alloc(0); },
    final() { return Buffer.from(gcm(toBytes(key), toBytes(iv)).decrypt(Buffer.concat([...parts, tag]))); },
  };
}
export function createSign() { throw new Error('Request signing is not available in the offline demo'); }
export default { randomBytes, randomUUID, createHash, createHmac, scryptSync, timingSafeEqual, createCipheriv, createDecipheriv, createSign };
