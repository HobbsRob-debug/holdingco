import type { Context, MiddlewareHandler } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { db } from '../db/db.ts';
import { config } from '../config.ts';
import { decrypt, encrypt, generateTotpSecret, randomToken, sha256, verifyPassword, verifyTotp } from '../lib/crypto.ts';
import { ForbiddenError, UserError } from '../lib/errors.ts';
import { audit } from '../modules/audit/audit.ts';
import { getUser, getUserByEmail, type Role, type User } from '../modules/members/members.ts';

export const SESSION_COOKIE = config.cookieSecure ? '__Host-hf_session' : 'hf_session';
const IDLE_MINUTES = 30;

export interface Session {
  id: string; user_id: number; csrf_token: string; stage: 'mfa_pending' | 'mfa_setup' | 'active';
  created_at: string; expires_at: string; last_seen_at: string; step_up_at: string | null;
}

export type AppEnv = { Variables: { user?: User; session?: Session; ip: string } };

export function clientIp(c: Context): string {
  // Behind a reverse proxy (Fly/Render) the platform sets X-Forwarded-For.
  // Behind Cloudflare Tunnel the app listens on 127.0.0.1 only, so CF-Connecting-IP is set by Cloudflare.
  return (c.req.header('cf-connecting-ip') ?? c.req.header('fly-client-ip') ?? c.req.header('x-forwarded-for')?.split(',')[0] ?? 'local').trim();
}

export function actorOf(c: Context<AppEnv>) {
  const u = c.get('user');
  return { id: u?.id ?? null, label: u ? `${u.full_name} (${u.role})` : 'anonymous', ip: c.get('ip') };
}

// ---------------------------------------------------------------- Login

const DUMMY_HASH = 'scrypt$32768$8$1$AAAAAAAAAAAAAAAAAAAAAA==$' + 'A'.repeat(86) + '==';

export function attemptLogin(email: string, password: string, ip: string): User {
  const user = getUserByEmail(email ?? '');
  const generic = new UserError('Email or password not recognised', 401);
  if (!user) {
    try { verifyPassword(password ?? '', DUMMY_HASH); } catch { /* equalise timing */ }
    audit({ ip, label: email }, 'auth.login.unknown_user');
    throw generic;
  }
  if (user.status !== 'active') throw generic;
  if (user.locked_until && user.locked_until > new Date().toISOString()) {
    throw new UserError(`Too many attempts. Try again after ${new Date(user.locked_until).toLocaleTimeString('en-GB')}.`, 429);
  }
  if (!verifyPassword(password ?? '', user.password_hash)) {
    const fails = user.failed_logins + 1;
    const lock = fails >= config.maxFailedLogins ? new Date(Date.now() + config.lockoutMinutes * 60_000).toISOString() : null;
    db().run('UPDATE users SET failed_logins = ?, locked_until = ? WHERE id = ?', lock ? 0 : fails, lock, user.id);
    audit({ id: user.id, ip }, lock ? 'auth.login.locked' : 'auth.login.failed', 'user', user.id);
    throw generic;
  }
  db().run('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = ?', user.id);
  return user;
}

export function createSession(c: Context<AppEnv>, user: User): Session {
  const token = randomToken(32);
  const now = new Date();
  const stage: Session['stage'] = user.mfa_enabled ? 'mfa_pending' : config.requireMfa ? 'mfa_setup' : 'active';
  const s: Session = {
    id: sha256(token), user_id: user.id, csrf_token: randomToken(24), stage,
    created_at: now.toISOString(), expires_at: new Date(now.getTime() + config.sessionHours * 3600_000).toISOString(),
    last_seen_at: now.toISOString(), step_up_at: null,
  };
  db().run('INSERT INTO sessions (id, user_id, csrf_token, stage, created_at, expires_at, last_seen_at, ip, user_agent) VALUES (?,?,?,?,?,?,?,?,?)',
    s.id, s.user_id, s.csrf_token, s.stage, s.created_at, s.expires_at, s.last_seen_at, c.get('ip'), c.req.header('user-agent')?.slice(0, 200) ?? null);
  setCookie(c, SESSION_COOKIE, token, { httpOnly: true, secure: config.cookieSecure, sameSite: 'Strict', path: '/', maxAge: config.sessionHours * 3600 });
  return s;
}

export function destroySession(c: Context<AppEnv>): void {
  const s = c.get('session');
  if (s) db().run('DELETE FROM sessions WHERE id = ?', s.id);
  deleteCookie(c, SESSION_COOKIE, { path: '/', secure: config.cookieSecure });
}

/** Loads the session (if any) on every request. */
export const sessionMiddleware: MiddlewareHandler<AppEnv> = async (c, next) => {
  c.set('ip', clientIp(c));
  const token = getCookie(c, SESSION_COOKIE);
  if (token) {
    const s = db().one<Session>('SELECT * FROM sessions WHERE id = ?', sha256(token));
    const now = new Date();
    if (s && s.expires_at > now.toISOString() && Date.parse(s.last_seen_at) + IDLE_MINUTES * 60_000 > now.getTime()) {
      const user = getUser(s.user_id);
      if (user && user.status === 'active') {
        c.set('session', s);
        c.set('user', user);
        if (now.getTime() - Date.parse(s.last_seen_at) > 60_000) db().run('UPDATE sessions SET last_seen_at = ? WHERE id = ?', now.toISOString(), s.id);
      }
    } else if (s) {
      db().run('DELETE FROM sessions WHERE id = ?', s.id);
    }
  }
  await next();
};

/** Double-submit protection for every state-changing request (in addition to SameSite=Strict cookies). */
export const csrfMiddleware: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
    const origin = c.req.header('origin');
    if (origin && origin !== new URL(config.baseUrl).origin && !config.isSandbox) throw new ForbiddenError('Cross-site request blocked');
    const s = c.get('session');
    if (s) {
      const ct = c.req.header('content-type') ?? '';
      let token = c.req.header('x-csrf-token');
      if (!token && (ct.includes('form'))) {
        const body = await c.req.parseBody();
        token = typeof body._csrf === 'string' ? body._csrf : undefined;
      }
      if (token !== s.csrf_token) throw new ForbiddenError('Your session form has expired. Go back, reload the page and try again.');
    }
  }
  await next();
};

export function requireRole(...roles: Role[]): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const user = c.get('user');
    const s = c.get('session');
    if (!user || !s) return c.redirect('/login');
    if (s.stage === 'mfa_pending') return c.redirect('/login/mfa');
    if (s.stage === 'mfa_setup') return c.redirect('/security/mfa-setup');
    if (!roles.includes(user.role)) {
      audit(actorOf(c), 'auth.forbidden', 'route', c.req.path);
      throw new ForbiddenError();
    }
    await next();
  };
}

// ---------------------------------------------------------------- MFA

export function verifyUserTotp(user: User, code: string): boolean {
  if (!user.mfa_secret_enc) return false;
  if (isLocked(user)) return false;
  const step = verifyTotp(decrypt(user.mfa_secret_enc), code, user.mfa_last_step);
  if (step === null) {
    // Wrong codes count towards the same lockout as wrong passwords, so codes cannot be guessed.
    const fails = user.failed_logins + 1;
    const lock = fails >= config.maxFailedLogins ? new Date(Date.now() + config.lockoutMinutes * 60_000).toISOString() : null;
    db().run('UPDATE users SET failed_logins = ?, locked_until = ? WHERE id = ?', lock ? 0 : fails, lock, user.id);
    if (lock) audit({ id: user.id }, 'auth.mfa.locked', 'user', user.id);
    return false;
  }
  db().run('UPDATE users SET mfa_last_step = ?, failed_logins = 0 WHERE id = ?', step, user.id); // a code can never be reused
  return true;
}

export function isLocked(user: User): boolean {
  const fresh = getUser(user.id);
  return Boolean(fresh?.locked_until && fresh.locked_until > new Date().toISOString());
}

export function beginMfaSetup(user: User): string {
  // Secret is stored encrypted but not active until the user proves they can generate a code.
  const secret = generateTotpSecret();
  db().run('UPDATE users SET mfa_secret_enc = ?, mfa_enabled = 0 WHERE id = ? AND mfa_enabled = 0', encrypt(secret), user.id);
  return secret;
}

export function pendingMfaSecret(user: User): string | null {
  return user.mfa_secret_enc && !user.mfa_enabled ? decrypt(user.mfa_secret_enc) : null;
}

export function completeMfaSetup(c: Context<AppEnv>, user: User, code: string): void {
  const fresh = getUser(user.id)!;
  if (!verifyUserTotp(fresh, code)) throw new UserError('That code did not match. Check the time on your phone and try again.');
  db().run('UPDATE users SET mfa_enabled = 1 WHERE id = ?', user.id);
  activate(c);
  audit(actorOf(c), 'auth.mfa.enrolled', 'user', user.id);
}

export function activate(c: Context<AppEnv>): void {
  const s = c.get('session')!;
  // Rotate the session id on privilege change to prevent fixation.
  db().run('DELETE FROM sessions WHERE id = ?', s.id);
  const user = getUser(s.user_id)!;
  const token = randomToken(32);
  const now = new Date().toISOString();
  db().run('INSERT INTO sessions (id, user_id, csrf_token, stage, created_at, expires_at, last_seen_at, step_up_at, ip, user_agent) VALUES (?,?,?,?,?,?,?,?,?,?)',
    sha256(token), user.id, randomToken(24), 'active', s.created_at, s.expires_at, now, now, c.get('ip'), c.req.header('user-agent')?.slice(0, 200) ?? null);
  setCookie(c, SESSION_COOKIE, token, { httpOnly: true, secure: config.cookieSecure, sameSite: 'Strict', path: '/', maxAge: config.sessionHours * 3600 });
  db().run('UPDATE users SET last_login_at = ? WHERE id = ?', now, user.id);
}

/** Step-up: sensitive actions require a fresh TOTP code entered with the request. */
export function requireStepUp(c: Context<AppEnv>, code: unknown): void {
  const user = c.get('user')!;
  if (!config.requireMfa && !user.mfa_enabled) return;
  if (!verifyUserTotp(getUser(user.id)!, String(code ?? ''))) {
    audit(actorOf(c), 'auth.stepup.failed', 'user', user.id);
    if (isLocked(user)) {
      destroySession(c);
      throw new UserError('Too many wrong authenticator codes. You have been signed out; try again later.', 429);
    }
    throw new UserError('Authenticator code not accepted. Enter the current 6-digit code.', 403);
  }
  db().run('UPDATE sessions SET step_up_at = ? WHERE id = ?', new Date().toISOString(), c.get('session')!.id);
}
