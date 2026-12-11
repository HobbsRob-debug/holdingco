import { Hono } from 'hono';
import QRCode from 'qrcode';
import { html, raw } from '../html.ts';
import { page, csrf, crest, flash } from '../layout.ts';
import {
  type AppEnv, attemptLogin, createSession, destroySession, verifyUserTotp, isLocked, beginMfaSetup, pendingMfaSecret, completeMfaSetup, activate, actorOf,
} from '../auth.ts';
import { form } from '../util.ts';
import { audit } from '../../modules/audit/audit.ts';
import { getUser, createUser } from '../../modules/members/members.ts';
import { db } from '../../db/db.ts';
import { timingSafeEqual } from 'node:crypto';
import { totpUri } from '../../lib/crypto.ts';
import { UserError } from '../../lib/errors.ts';
import { config } from '../../config.ts';

export const authRoutes = new Hono<AppEnv>();

function home(role: string): string {
  return role === 'member' ? '/app' : '/admin';
}

authRoutes.get('/', (c) => {
  const u = c.get('user');
  const s = c.get('session');
  if (u && s?.stage === 'active') return c.redirect(home(u.role));
  return c.redirect('/login');
});

function authShell(title: string, body: ReturnType<typeof html>) {
  return html`<div class="auth">
    <div class="auth-card">
      <div class="auth-brand">${crest}<div><div class="wordmark"><b>Hobbs</b> Financial</div><div class="tagline">Private family treasury</div></div></div>
      <h1>${title}</h1>
      ${body}
    </div>
    <p class="auth-foot">Protected by multi-factor authentication. ${config.isSandbox ? 'Sandbox environment — simulated money only.' : ''}</p>
  </div>`;
}

// ---------------------------------------------------------------- First-run setup (empty database only)

const noUsers = () => (db().scalar<number>('SELECT COUNT(*) FROM users') ?? 0) === 0;

function setupCodeOk(given: string): boolean {
  const want = config.setupToken;
  if (!want) return false;
  const a = Buffer.from(given.trim()), b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

authRoutes.get('/setup', (c) => {
  if (!noUsers()) return c.redirect('/login');
  return c.html(page(c, {
    title: 'Set up Hobbs Financial',
    body: authShell('First-time setup', config.setupToken ? html`<p class="muted">Create the master administrator. You will set up your authenticator app on first sign-in.</p>
      <form method="post" action="/setup" class="stack" autocomplete="off">
        <label class="field"><span>Setup code</span><input name="setup_code" type="password" required autocomplete="off"><small class="muted">The SETUP_TOKEN value from your hosting dashboard.</small></label>
        <label class="field"><span>Your name</span><input name="full_name" required maxlength="80" autocomplete="name"></label>
        <label class="field"><span>Email</span><input name="email" type="email" required autocomplete="username"></label>
        <label class="field"><span>Password</span><input name="password" type="password" required minlength="12" autocomplete="new-password"><small class="muted">At least 12 characters.</small></label>
        <button class="btn primary block" type="submit">Create administrator</button>
      </form>` : html`<p>This installation has no users yet. Set a <b>SETUP_TOKEN</b> environment variable on the server, restart, and reload this page.</p>`),
  }));
});

authRoutes.post('/setup', async (c) => {
  if (!noUsers()) return c.redirect('/login', 303);
  const f = await form(c);
  if (!setupCodeOk(f.setup_code ?? '')) {
    audit(null, 'auth.setup.bad_code', undefined, undefined, { ip: c.get('ip') });
    flash(c, 'err', 'Setup code is not correct.');
    return c.redirect('/setup', 303);
  }
  try {
    const id = createUser({ email: f.email ?? '', fullName: f.full_name ?? '', role: 'admin', password: f.password ?? '' });
    audit({ id, ip: c.get('ip') }, 'auth.setup.admin_created', 'user', id);
  } catch (e) {
    if (e instanceof UserError) { flash(c, 'err', e.message); return c.redirect('/setup', 303); }
    throw e;
  }
  flash(c, 'ok', 'Administrator created. Sign in to set up two-step verification.');
  return c.redirect('/login', 303);
});

authRoutes.get('/login', (c) => {
  if (noUsers()) return c.redirect('/setup');
  if (c.get('user') && c.get('session')?.stage === 'active') return c.redirect(home(c.get('user')!.role));
  return c.html(page(c, {
    title: 'Sign in',
    body: authShell('Sign in', html`<form method="post" action="/login" class="stack">
      <label class="field"><span>Email</span><input name="email" type="email" autocomplete="username" required autofocus></label>
      <label class="field"><span>Password</span><input name="password" type="password" autocomplete="current-password" required></label>
      <button class="btn primary block" type="submit">Continue</button>
    </form>`),
  }));
});

authRoutes.post('/login', async (c) => {
  const f = await form(c);
  try {
    const user = attemptLogin(f.email ?? '', f.password ?? '', c.get('ip'));
    const s = createSession(c, user);
    c.set('user', user);
    audit({ id: user.id, ip: c.get('ip') }, 'auth.login.password_ok', 'user', user.id);
    return c.redirect(s.stage === 'mfa_pending' ? '/login/mfa' : s.stage === 'mfa_setup' ? '/security/mfa-setup' : home(user.role), 303);
  } catch (e) {
    if (e instanceof UserError) {
      flash(c, 'err', e.message);
      return c.redirect('/login', 303);
    }
    throw e;
  }
});

authRoutes.get('/login/mfa', (c) => {
  const s = c.get('session');
  if (!s || s.stage !== 'mfa_pending') return c.redirect('/login');
  return c.html(page(c, {
    title: 'Verify',
    body: authShell('Two-step verification', html`<p class="muted">Enter the 6-digit code from your authenticator app.</p>
      <form method="post" action="/login/mfa" class="stack">${csrf(c)}
        <label class="field"><span>Authenticator code</span><input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required autofocus></label>
        <button class="btn primary block" type="submit">Verify</button>
      </form>`),
  }));
});

authRoutes.post('/login/mfa', async (c) => {
  const s = c.get('session');
  const user = c.get('user');
  if (!s || !user || s.stage !== 'mfa_pending') return c.redirect('/login', 303);
  const f = await form(c);
  if (!verifyUserTotp(getUser(user.id)!, f.code ?? '')) {
    audit(actorOf(c), 'auth.mfa.failed', 'user', user.id);
    if (isLocked(user)) {
      destroySession(c);
      flash(c, 'err', 'Too many wrong codes. Try again later.');
      return c.redirect('/login', 303);
    }
    flash(c, 'err', 'That code was not accepted. Try the current code.');
    return c.redirect('/login/mfa', 303);
  }
  activate(c);
  audit(actorOf(c), 'auth.login.success', 'user', user.id);
  return c.redirect(home(user.role), 303);
});

authRoutes.get('/security/mfa-setup', async (c) => {
  const s = c.get('session');
  const user = c.get('user');
  if (!s || !user) return c.redirect('/login');
  if (s.stage === 'mfa_pending') return c.redirect('/login/mfa');
  const fresh = getUser(user.id)!;
  if (fresh.mfa_enabled && s.stage === 'active') return c.redirect(home(user.role));
  const secret = pendingMfaSecret(fresh) ?? beginMfaSetup(fresh);
  const uri = totpUri(secret, fresh.email);
  const qr = await QRCode.toString(uri, { type: 'svg', margin: 1, color: { dark: '#0B1F3A', light: '#FFFFFF' } });
  return c.html(page(c, {
    title: 'Set up two-step verification',
    body: authShell('Secure your account', html`
      <p class="muted">Two-step verification is required. Scan this code with an authenticator app (Apple Passwords, Google Authenticator, Microsoft Authenticator or 1Password), then enter the 6-digit code it shows.</p>
      <div class="qr">${raw(qr)}</div>
      <details class="secret"><summary>Can't scan? Enter this key manually</summary><code class="mono" data-testid="totp-secret">${secret.match(/.{1,4}/g)!.join(' ')}</code></details>
      <form method="post" action="/security/mfa-setup" class="stack">${csrf(c)}
        <label class="field"><span>6-digit code</span><input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required></label>
        <button class="btn primary block" type="submit">Turn on two-step verification</button>
      </form>`),
  }));
});

authRoutes.post('/security/mfa-setup', async (c) => {
  const user = c.get('user');
  const s = c.get('session');
  if (!user || !s || s.stage === 'mfa_pending') return c.redirect('/login', 303);
  const f = await form(c);
  try {
    completeMfaSetup(c, user, f.code ?? '');
  } catch (e) {
    if (e instanceof UserError) {
      flash(c, 'err', e.message);
      return c.redirect('/security/mfa-setup', 303);
    }
    throw e;
  }
  flash(c, 'ok', 'Two-step verification is on.');
  return c.redirect(home(user.role), 303);
});

authRoutes.post('/logout', (c) => {
  const u = c.get('user');
  if (u) audit(actorOf(c), 'auth.logout', 'user', u.id);
  destroySession(c);
  return c.redirect('/login', 303);
});
