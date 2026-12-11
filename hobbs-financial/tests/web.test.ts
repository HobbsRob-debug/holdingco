import { freshDb } from './helpers.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.ts';
import { db } from '../src/db/db.ts';
import { decrypt, totp } from '../src/lib/crypto.ts';

function jar() {
  const cookies = new Map<string, string>();
  return {
    header: () => [...cookies].map(([k, v]) => `${k}=${v}`).join('; '),
    store(res: Response) {
      for (const sc of res.headers.getSetCookie()) {
        const [kv] = sc.split(';');
        const i = kv.indexOf('=');
        const k = kv.slice(0, i), v = kv.slice(i + 1);
        if (!v || /Max-Age=0/i.test(sc)) cookies.delete(k); else cookies.set(k, v);
      }
    },
  };
}

async function signIn(app: ReturnType<typeof createApp>, email: string) {
  const j = jar();
  const go = async (path: string, init: RequestInit = {}) => {
    const res = await app.request(path, { ...init, headers: { ...(init.headers as any), cookie: j.header() } });
    j.store(res);
    return res;
  };
  let res = await go('/login', { method: 'POST', body: new URLSearchParams({ email, password: 'Password-1234' }) });
  assert.equal(res.headers.get('location'), '/security/mfa-setup');
  await go('/security/mfa-setup');
  const user = db().one<any>('SELECT * FROM users WHERE email = ?', email);
  const secret = decrypt(user.mfa_secret_enc);
  const csrf = db().one<any>('SELECT csrf_token FROM sessions WHERE user_id = ? ORDER BY created_at DESC', user.id).csrf_token;
  res = await go('/security/mfa-setup', { method: 'POST', body: new URLSearchParams({ code: totp(secret), _csrf: csrf }) });
  assert.equal(res.status, 303);
  return { go, secret, userId: user.id };
}

test('authentication, MFA enrolment and role-based access', async () => {
  freshDb();
  const app = createApp();
  const anon = await app.request('/admin');
  assert.equal(anon.status, 302);
  assert.equal(anon.headers.get('location'), '/login');
  assert.ok(anon.headers.get('content-security-policy')?.includes("default-src 'self'"));

  const bad = await app.request('/login', { method: 'POST', body: new URLSearchParams({ email: 'm@test.example', password: 'nope' }) });
  assert.equal(bad.status, 303);

  const member = await signIn(app, 'm@test.example');
  assert.equal((await member.go('/app')).status, 200);
  assert.equal((await member.go('/admin')).status, 403);
  assert.equal((await member.go('/admin/payments/1')).status, 403);
  // CSRF: a POST without the token is refused
  const noCsrf = await member.go('/app/transfer', { method: 'POST', body: new URLSearchParams({ amount: '1', direction: 'savings_to_available' }) });
  assert.equal(noCsrf.status, 403);

  const admin = await signIn(app, 'admin@test.example');
  for (const p of ['/admin', '/admin/members', '/admin/payments', '/admin/treasury', '/admin/interest', '/admin/cards', '/admin/banking', '/admin/risk', '/admin/reports', '/admin/audit', '/admin/compliance', '/admin/modules']) {
    const r = await admin.go(p);
    assert.equal(r.status, 200, p);
  }
  const html = await (await admin.go('/admin')).text();
  assert.ok(html.includes('Sandbox'), 'sandbox banner shown');
});

test('account lockout after repeated failures', async () => {
  freshDb();
  const app = createApp();
  for (let i = 0; i < 5; i++) await app.request('/login', { method: 'POST', body: new URLSearchParams({ email: 'm@test.example', password: 'wrong' }) });
  assert.ok(db().scalar<string>("SELECT locked_until FROM users WHERE email = 'm@test.example'"));
});

test('first-run setup creates the first admin only with the setup code, then closes', async () => {
  const { initDb } = await import('../src/db/db.ts');
  initDb(':memory:');
  const app = createApp();
  assert.equal((await app.request('/login')).headers.get('location'), '/setup');
  assert.equal((await app.request('/setup')).status, 200);
  const body = (code: string) => new URLSearchParams({ setup_code: code, full_name: 'Rob', email: 'owner@test.example', password: 'Long-Password-2026' });
  await app.request('/setup', { method: 'POST', body: body('wrong-code') });
  assert.equal(db().scalar('SELECT COUNT(*) FROM users'), 0);
  const ok = await app.request('/setup', { method: 'POST', body: body('test-setup-code-123') });
  assert.equal(ok.headers.get('location'), '/login');
  assert.equal(db().one<any>('SELECT role FROM users').role, 'admin');
  // Once a user exists, setup is closed for good.
  assert.equal((await app.request('/setup')).headers.get('location'), '/login');
  await app.request('/setup', { method: 'POST', body: new URLSearchParams({ setup_code: 'test-setup-code-123', full_name: 'X', email: 'x@test.example', password: 'Long-Password-2026' }) });
  assert.equal(db().scalar('SELECT COUNT(*) FROM users'), 1);
});
