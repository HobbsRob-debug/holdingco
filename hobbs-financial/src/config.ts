import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';

export type AppEnv = 'sandbox' | 'production' | 'test';

function env(name: string, fallback?: string): string | undefined {
  const v = process.env[name];
  return v === undefined || v === '' ? fallback : v;
}

function bool(name: string, fallback: boolean): boolean {
  const v = env(name);
  if (v === undefined) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
}

const appEnv = (env('APP_ENV', 'sandbox') as AppEnv);
if (!['sandbox', 'production', 'test'].includes(appEnv)) {
  throw new Error(`APP_ENV must be sandbox, production or test (got "${appEnv}")`);
}

const dataDir = resolve(env('DATA_DIR', 'data')!);

/**
 * The data-encryption key protects bank account numbers, sort codes, MFA secrets and
 * provider tokens at rest. In production it MUST come from the host's secret store.
 * In sandbox a random key is generated once and kept in the (git-ignored) data folder.
 */
function loadEncryptionKey(): Buffer {
  const fromEnv = env('DATA_ENCRYPTION_KEY');
  if (fromEnv) {
    const key = Buffer.from(fromEnv, 'base64');
    if (key.length === 32) return key;
    // Accept other high-entropy secrets (e.g. a hosting platform's generated value) by hashing to 32 bytes.
    if (fromEnv.length < 32) throw new Error('DATA_ENCRYPTION_KEY must be 32 random bytes (base64) or a random string of at least 32 characters');
    return createHash('sha256').update(fromEnv).digest();
  }
  if (appEnv === 'production') {
    throw new Error('DATA_ENCRYPTION_KEY is required in production');
  }
  if (appEnv === 'test') return Buffer.alloc(32, 7);
  const keyFile = resolve(dataDir, '.sandbox-encryption-key');
  if (!existsSync(keyFile)) {
    mkdirSync(dirname(keyFile), { recursive: true });
    writeFileSync(keyFile, randomBytes(32).toString('base64'), { mode: 0o600 });
  }
  return Buffer.from(readFileSync(keyFile, 'utf8').trim(), 'base64');
}

export const config = {
  appEnv,
  isSandbox: appEnv !== 'production',
  isProduction: appEnv === 'production',
  port: Number(env('PORT', '3000')),
  baseUrl: env('BASE_URL', env('RENDER_EXTERNAL_URL', 'http://localhost:3000'))!,
  dataDir,
  databasePath: env('DATABASE_PATH', resolve(dataDir, `hobbs-${appEnv}.db`))!,
  encryptionKey: loadEncryptionKey(),
  cookieSecure: bool('COOKIE_SECURE', appEnv === 'production'),
  requireMfa: bool('REQUIRE_MFA', true),
  sessionHours: Number(env('SESSION_HOURS', '8')),
  stepUpMinutes: Number(env('STEP_UP_MINUTES', '10')),
  maxFailedLogins: 5,
  lockoutMinutes: 15,
  /** Hard kill-switch. Live payments also need every compliance gate attested. */
  livePaymentsEnabled: bool('LIVE_PAYMENTS_ENABLED', false),
  /** Set only by the offline browser demo build: bank APIs are not called. */
  offlineDemo: bool('HF_OFFLINE_DEMO', false),
  /** One-time code that lets the very first administrator be created on an empty database (/setup). */
  get setupToken(): string | undefined { return env('SETUP_TOKEN'); },
  dayCountBasis: Number(env('DAY_COUNT_BASIS', '365')),
  backupDir: resolve(env('BACKUP_DIR', 'backups')!),
  backupRetention: Number(env('BACKUP_RETENTION', '30')),
  /** Optional second location (e.g. an iCloud Drive or Dropbox folder). Copies there are fully encrypted. */
  backupOffsiteDir: env('BACKUP_OFFSITE_DIR') ? resolve(env('BACKUP_OFFSITE_DIR')!) : undefined,
  backupIntervalHours: Number(env('BACKUP_INTERVAL_HOURS', '24')),
  starling: {
    // Server-side only. Never sent to the browser.
    sandboxToken: env('STARLING_SANDBOX_TOKEN'),
    apiBase: env('STARLING_API_BASE', appEnv === 'production' ? 'https://api.starlingbank.com' : 'https://api-sandbox.starlingbank.com')!,
    signingKeyPath: env('STARLING_SIGNING_KEY_PATH'),
    signingKeyUid: env('STARLING_SIGNING_KEY_UID'),
  },
  openBanking: {
    provider: env('OPEN_BANKING_PROVIDER', 'truelayer')!,
    clientId: env('OPEN_BANKING_CLIENT_ID'),
    clientSecret: env('OPEN_BANKING_CLIENT_SECRET'),
    authBase: env('OPEN_BANKING_AUTH_BASE', 'https://auth.truelayer-sandbox.com')!,
    apiBase: env('OPEN_BANKING_API_BASE', 'https://api.truelayer-sandbox.com')!,
    redirectUri: env('OPEN_BANKING_REDIRECT_URI', 'http://localhost:3000/admin/banking/open-banking/callback')!,
  },
};

if (config.isProduction) {
  if (!config.cookieSecure) throw new Error('COOKIE_SECURE must be enabled in production');
  if (!config.requireMfa) throw new Error('MFA cannot be disabled in production');
  if (config.databasePath.includes('sandbox')) throw new Error('Production must not use a sandbox database');
}
