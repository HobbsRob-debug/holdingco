import { createHash, createSign, generateKeyPairSync, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { db } from '../../db/db.ts';
import { config } from '../../config.ts';
import { nowIso, today } from '../../lib/dates.ts';
import { decrypt, encrypt } from '../../lib/crypto.ts';
import { UserError } from '../../lib/errors.ts';
import { D } from '../../lib/money.ts';

/**
 * Bank provider abstraction. Every provider implements the same interface so that
 * Starling, an Open Banking aggregator, or a future white-label bank can be swapped in.
 * Credentials live only on the server (env vars / encrypted DB fields).
 */

export interface ProviderTransaction {
  externalId: string;
  direction: 'in' | 'out';
  amount: number; // pence, positive
  counterparty: string | null;
  reference: string | null;
  date: string;
}

export interface PaymentInstruction {
  idempotencyKey: string; // sent to the bank so retries never create a second payment
  amount: number;
  reference: string;
  payee: { accountName: string; sortCode: string; accountNumber: string };
}

export type ProviderPaymentStatus = 'pending' | 'settled' | 'failed';

export interface BankProvider {
  readonly id: string;
  readonly dataSource: 'simulated' | 'sandbox_api' | 'live';
  /** Whether this provider can initiate payments itself (otherwise: manual, made in the bank's own app). */
  readonly canInitiatePayments: boolean;
  getBalance(account: BankAccountRow): Promise<number>;
  getTransactions(account: BankAccountRow, since: string): Promise<ProviderTransaction[]>;
  submitPayment(account: BankAccountRow, p: PaymentInstruction): Promise<{ providerPaymentId: string; status: ProviderPaymentStatus; failureReason?: string }>;
  getPaymentStatus(account: BankAccountRow, providerPaymentId: string): Promise<{ status: ProviderPaymentStatus; failureReason?: string }>;
}

export interface BankAccountRow {
  id: number; name: string; institution: string; provider: string; external_account_uid: string | null;
  external_category_uid: string | null; ledger_account_id: number; is_simulated: number; annual_yield: string;
  provider_balance: number | null; provider_balance_at: string | null; last_synced_at: string | null; last4: string | null; status: string;
}

// ---------------------------------------------------------------- Simulated (sandbox only)

export class SimulatedBankProvider implements BankProvider {
  readonly id = 'simulated';
  readonly dataSource = 'simulated' as const;
  readonly canInitiatePayments = true;

  constructor() {
    if (config.isProduction) throw new Error('The simulated bank cannot be used in production');
  }

  async getBalance(account: BankAccountRow): Promise<number> {
    const d = db();
    const feed = d.scalar<number>("SELECT COALESCE(SUM(CASE WHEN direction = 'in' THEN amount ELSE -amount END),0) FROM sim_bank_feed WHERE bank_account_id = ?", account.id) ?? 0;
    return feed;
  }

  async getTransactions(account: BankAccountRow, since: string): Promise<ProviderTransaction[]> {
    return db().all<any>('SELECT * FROM sim_bank_feed WHERE bank_account_id = ? AND txn_date >= ? ORDER BY txn_date, id', account.id, since)
      .map((r) => ({ externalId: r.external_id, direction: r.direction, amount: r.amount, counterparty: r.counterparty, reference: r.reference, date: r.txn_date }));
  }

  async submitPayment(account: BankAccountRow, p: PaymentInstruction) {
    const d = db();
    const existing = d.one<any>('SELECT * FROM sim_payments WHERE external_id = ?', p.idempotencyKey);
    if (existing) return { providerPaymentId: `SIM-${existing.id}`, status: existing.status as ProviderPaymentStatus, failureReason: existing.fail_reason ?? undefined };
    // Deterministic failure hook for testing failed-payment handling.
    const fail = /FAIL/i.test(p.reference) ? 'Simulated bank rejection (reference contained FAIL)' : null;
    const id = d.run('INSERT INTO sim_payments (external_id, bank_account_id, amount, reference, status, fail_reason, created_at) VALUES (?,?,?,?,?,?,?)',
      p.idempotencyKey, account.id, p.amount, p.reference, fail ? 'failed' : 'pending', fail, nowIso()).lastId;
    return { providerPaymentId: `SIM-${id}`, status: (fail ? 'failed' : 'pending') as ProviderPaymentStatus, failureReason: fail ?? undefined };
  }

  async getPaymentStatus(account: BankAccountRow, providerPaymentId: string) {
    const d = db();
    const id = Number(providerPaymentId.replace('SIM-', ''));
    const row = d.one<any>('SELECT * FROM sim_payments WHERE id = ?', id);
    if (!row) return { status: 'failed' as const, failureReason: 'Unknown payment' };
    if (row.status === 'pending') {
      // Simulated settlement: the payment leaves the bank account and appears in the feed.
      d.tx(() => {
        d.run("UPDATE sim_payments SET status = 'settled' WHERE id = ?", id);
        d.run('INSERT OR IGNORE INTO sim_bank_feed (bank_account_id, external_id, direction, amount, counterparty, reference, txn_date) VALUES (?,?,?,?,?,?,?)',
          row.bank_account_id, `SIMPAY-${id}`, 'out', row.amount, 'Outgoing payment', row.reference, today());
      });
      return { status: 'settled' as const };
    }
    return { status: row.status as ProviderPaymentStatus, failureReason: row.fail_reason ?? undefined };
  }
}

/** Sandbox helper: put a transaction onto the simulated bank feed (as if it arrived at the bank). */
export function simulateIncoming(bankAccountId: number, amount: number, counterparty: string, reference: string, date = today()): string {
  if (config.isProduction) throw new UserError('Not available in production');
  const ext = `SIM-${randomUUID()}`;
  db().run('INSERT INTO sim_bank_feed (bank_account_id, external_id, direction, amount, counterparty, reference, txn_date) VALUES (?,?,?,?,?,?,?)',
    bankAccountId, ext, 'in', amount, counterparty, reference, date);
  return ext;
}

export function simulateOutgoing(bankAccountId: number, amount: number, counterparty: string, reference: string, date = today()): string {
  if (config.isProduction) throw new UserError('Not available in production');
  const ext = `SIM-${randomUUID()}`;
  db().run('INSERT INTO sim_bank_feed (bank_account_id, external_id, direction, amount, counterparty, reference, txn_date) VALUES (?,?,?,?,?,?,?)',
    bankAccountId, ext, 'out', amount, counterparty, reference, date);
  return ext;
}

// ---------------------------------------------------------------- Starling Bank (developer sandbox)

type FetchFn = typeof fetch;

/**
 * Starling Bank Public API v2. Sandbox mode talks to the developer sandbox (api-sandbox.starlingbank.com);
 * production talks to the live API (api.starlingbank.com) with a personal access token for the
 * platform's own account. Payments require Starling's request signing (RSA-SHA512 over
 * "(request-target) Date Digest") with a key registered at Starling; without one, payments are refused.
 */
export class StarlingProvider implements BankProvider {
  readonly id: 'starling' | 'starling_sandbox';
  readonly dataSource: 'live' | 'sandbox_api';
  readonly canInitiatePayments: boolean;
  private readonly fixedToken: string | null;
  private readonly base: string;
  private readonly fetchFn: FetchFn;

  constructor(opts: { token?: string; base?: string; fetchFn?: FetchFn } = {}) {
    if (config.offlineDemo && !opts.fetchFn) throw new UserError('Offline demo: Starling is not contacted. The data shown is a snapshot from the Starling developer sandbox; live syncing works in the hosted app.');
    this.base = opts.base ?? config.starling.apiBase;
    const live = !this.base.includes('sandbox');
    if (live && !config.isProduction) throw new UserError('The live Starling API is only used in production; this installation is a sandbox.');
    if (!live && config.isProduction && !opts.fetchFn) throw new UserError('Production uses the live Starling API, not the developer sandbox.');
    this.id = live ? 'starling' : 'starling_sandbox';
    this.dataSource = live ? 'live' : 'sandbox_api';
    this.fixedToken = opts.token ?? config.starling.sandboxToken ?? null;
    const conn = starlingConnection();
    if (!this.fixedToken && !conn) {
      throw new UserError(`Starling is not connected yet. Add the ${live ? 'personal access token' : 'sandbox tokens'} under Admin → Banking → Starling.`);
    }
    this.fetchFn = opts.fetchFn ?? fetch;
    this.canInitiatePayments = Boolean((config.starling.signingKeyPath && config.starling.signingKeyUid) || (conn?.signing_key_enc && conn.signing_key_uid));
  }

  /** Access token: env override, else the stored connection, refreshed automatically before it expires. */
  private async token(): Promise<string> {
    if (this.fixedToken) return this.fixedToken;
    return starlingAccessToken(this.base, this.fetchFn);
  }

  private async get<T>(path: string): Promise<T> {
    const res = await this.fetchFn(this.base + path, { headers: { Authorization: `Bearer ${await this.token()}`, Accept: 'application/json' } });
    if (!res.ok) {
      if (res.status === 401 && !this.fixedToken) markStarlingError('Starling rejected the access token (401). Re-enter the tokens.');
      throw new UserError(`Starling API ${res.status} on ${path.split('?')[0]}`, 502);
    }
    return (await res.json()) as T;
  }

  /** The sandbox customer who holds the accounts (name only; used to set them up as a member). */
  async accountHolder(): Promise<{ uid: string; type: string; name: string; firstName?: string; lastName?: string }> {
    const h = await this.get<{ accountHolderUid: string; accountHolderType: string }>('/api/v2/account-holder');
    const n = await this.get<{ accountHolderName: string }>('/api/v2/account-holder/name');
    let first: string | undefined, last: string | undefined;
    if (h.accountHolderType === 'INDIVIDUAL') {
      try { const i = await this.get<{ firstName: string; lastName: string }>('/api/v2/account-holder/individual'); first = i.firstName; last = i.lastName; } catch { /* name is enough */ }
    }
    return { uid: h.accountHolderUid, type: h.accountHolderType, name: n.accountHolderName, firstName: first, lastName: last };
  }

  /** Discover accounts so an admin can link one. */
  async listAccounts(): Promise<{ accountUid: string; defaultCategory: string; name: string; currency: string }[]> {
    const r = await this.get<{ accounts: any[] }>('/api/v2/accounts');
    return r.accounts.map((a) => ({ accountUid: a.accountUid, defaultCategory: a.defaultCategory, name: a.name, currency: a.currency }));
  }

  async getBalance(account: BankAccountRow): Promise<number> {
    const r = await this.get<any>(`/api/v2/accounts/${account.external_account_uid}/balance`);
    return r.effectiveBalance.minorUnits as number;
  }

  async getTransactions(account: BankAccountRow, since: string): Promise<ProviderTransaction[]> {
    const qs = new URLSearchParams({
      minTransactionTimestamp: `${since}T00:00:00.000Z`,
      maxTransactionTimestamp: new Date().toISOString(),
    });
    const r = await this.get<{ feedItems: any[] }>(
      `/api/v2/feed/account/${account.external_account_uid}/category/${account.external_category_uid}/transactions-between?${qs}`);
    return r.feedItems
      .filter((f) => f.status !== 'DECLINED' && f.status !== 'REVERSED')
      .map((f) => ({
        externalId: f.feedItemUid,
        direction: f.direction === 'IN' ? 'in' : 'out',
        amount: f.amount.minorUnits,
        counterparty: f.counterPartyName ?? null,
        reference: f.reference ?? null,
        date: String(f.transactionTime).slice(0, 10),
      }));
  }

  private signedHeaders(token: string, method: string, path: string, body: string): Record<string, string> {
    let key: string, keyUid: string;
    if (config.starling.signingKeyPath && config.starling.signingKeyUid) {
      key = readFileSync(config.starling.signingKeyPath, 'utf8'); keyUid = config.starling.signingKeyUid;
    } else {
      const c = starlingConnection();
      if (!c?.signing_key_enc || !c.signing_key_uid) throw new UserError('No Starling signing key is registered.');
      key = decrypt(c.signing_key_enc); keyUid = c.signing_key_uid;
    }
    return starlingSignedHeaders({ token, key, keyUid, method, path, body });
  }

  async submitPayment(account: BankAccountRow, p: PaymentInstruction) {
    if (!this.canInitiatePayments) {
      throw new UserError('No Starling signing key is registered (Admin → Banking → Starling). Make this payment in the Starling app and confirm it manually.');
    }
    const path = `/api/v2/payments/local/account/${account.external_account_uid}/category/${account.external_category_uid}`;
    const body = JSON.stringify({
      externalIdentifier: p.idempotencyKey,
      paymentRecipient: { payeeName: p.payee.accountName, payeeType: 'INDIVIDUAL', countryCode: 'GB', accountIdentifier: p.payee.accountNumber, bankIdentifier: p.payee.sortCode, bankIdentifierType: 'SORT_CODE' },
      reference: p.reference.slice(0, 18),
      amount: { currency: 'GBP', minorUnits: p.amount },
    });
    const res = await this.fetchFn(this.base + path, { method: 'PUT', headers: this.signedHeaders(await this.token(), 'PUT', path, body), body });
    if (!res.ok) return { providerPaymentId: '', status: 'failed' as const, failureReason: `Starling rejected the payment (HTTP ${res.status})` };
    const r = (await res.json()) as any;
    return { providerPaymentId: r.paymentOrderUid, status: 'pending' as const };
  }

  async getPaymentStatus(_account: BankAccountRow, providerPaymentId: string) {
    const r = await this.get<any>(`/api/v2/payments/local/payment-order/${providerPaymentId}/payments`);
    const latest = r.payments?.[0];
    if (!latest) return { status: 'pending' as const };
    if (latest.status === 'ACCEPTED' || latest.status === 'SETTLED') return { status: 'settled' as const };
    if (['REJECTED', 'RETURNED', 'FAILED'].includes(latest.status)) return { status: 'failed' as const, failureReason: `Starling status ${latest.status}` };
    return { status: 'pending' as const };
  }
}

// ---------------------------------------------------------------- Starling connection (tokens stored encrypted, server-side)

/** Compatibility name used across the app and tests. */
export const StarlingSandboxProvider = StarlingProvider;

/** Starling request signature (Starling's HTTP signature scheme). Exported for tests. */
export function starlingSignedHeaders(o: { token: string; key: string; keyUid: string; method: string; path: string; body: string; date?: string }): Record<string, string> {
  const date = o.date ?? new Date().toISOString();
  const digest = createHash('sha512').update(o.body).digest('base64');
  const toSign = `(request-target): ${o.method.toLowerCase()} ${o.path}\nDate: ${date}\nDigest: ${digest}`;
  const signature = createSign('RSA-SHA512').update(toSign).sign(o.key, 'base64');
  return {
    Authorization: `Bearer ${o.token};Signature keyid="${o.keyUid}",algorithm="rsa-sha512",headers="(request-target) Date Digest",signature="${signature}"`,
    Date: date,
    Digest: digest,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
}

interface StarlingConnectionRow {
  id: number; access_token_enc: string | null; refresh_token_enc: string | null; expires_at: string | null;
  client_id_enc: string | null; client_secret_enc: string | null; status: string; last_error: string | null; created_at: string;
  signing_key_enc: string | null; signing_public_pem: string | null; signing_key_uid: string | null;
}

/** 'starling' (live) in production, 'starling_sandbox' otherwise. Connections never cross between the two. */
export function starlingMode(): 'starling' | 'starling_sandbox' {
  return config.isProduction ? 'starling' : 'starling_sandbox';
}

export function starlingConnection(): StarlingConnectionRow | undefined {
  return db().one<StarlingConnectionRow>("SELECT * FROM provider_connections WHERE provider = ? AND status = 'active' ORDER BY id DESC LIMIT 1", starlingMode());
}

/**
 * Create the RSA key pair Starling uses to verify payment requests. The private key never leaves the
 * server (stored encrypted); the public key is shown so the administrator can register it at Starling.
 */
export function generateStarlingSigningKey(): string {
  const c = starlingConnection();
  if (!c) throw new UserError('Connect Starling first.');
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  db().run('UPDATE provider_connections SET signing_key_enc = ?, signing_public_pem = ?, signing_key_uid = NULL WHERE id = ?', encrypt(privateKey), publicKey, c.id);
  return publicKey;
}

export function setStarlingSigningKeyUid(uid: string): void {
  const c = starlingConnection();
  if (!c?.signing_key_enc) throw new UserError('Generate a signing key first.');
  const v = uid.trim();
  if (!/^[0-9a-f-]{8,64}$/i.test(v)) throw new UserError('Paste the Key UID exactly as Starling shows it.');
  db().run('UPDATE provider_connections SET signing_key_uid = ? WHERE id = ?', v, c.id);
}

/** Store (replace) the Starling sandbox connection. Values are encrypted at rest and never sent back to the browser. */
export function saveStarlingConnection(input: { accessToken?: string; refreshToken?: string; clientId?: string; clientSecret?: string }): void {
  const clean = (v?: string) => (v ?? '').trim() || null;
  const access = clean(input.accessToken), refresh = clean(input.refreshToken), cid = clean(input.clientId), secret = clean(input.clientSecret);
  if (!access && !refresh) throw new UserError('Enter the access token, the refresh token, or both.');
  if (refresh && (!cid || !secret)) throw new UserError('Automatic refresh needs the application\'s client ID and client secret as well.');
  for (const v of [access, refresh, cid, secret]) if (v && (v.length > 4000 || /\s/.test(v))) throw new UserError('Tokens must be pasted exactly, with no spaces.');
  const d = db();
  const mode = starlingMode();
  const prev = starlingConnection(); // a registered signing key survives a token change
  // Live personal access tokens do not expire daily; sandbox tokens last 24 hours.
  const expires = !access ? new Date(0).toISOString() : new Date(Date.now() + (mode === 'starling' ? 3650 * 86400_000 : 23 * 3600_000)).toISOString();
  d.tx(() => {
    d.run("UPDATE provider_connections SET status = 'replaced' WHERE provider = ? AND status = 'active'", mode);
    d.run(`INSERT INTO provider_connections (provider, label, access_token_enc, refresh_token_enc, expires_at, client_id_enc, client_secret_enc, status, created_at, signing_key_enc, signing_public_pem, signing_key_uid)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
      mode, mode === 'starling' ? 'Starling (live)' : 'Starling developer sandbox',
      access ? encrypt(access) : null, refresh ? encrypt(refresh) : null, expires,
      cid ? encrypt(cid) : null, secret ? encrypt(secret) : null, nowIso(),
      prev?.signing_key_enc ?? null, prev?.signing_public_pem ?? null, prev?.signing_key_uid ?? null);
  });
}

export function disconnectStarling(): void {
  db().run("UPDATE provider_connections SET status = 'disconnected' WHERE provider = ? AND status = 'active'", starlingMode());
}

function markStarlingError(msg: string | null): void {
  db().run("UPDATE provider_connections SET last_error = ? WHERE provider = ? AND status = 'active'", msg, starlingMode());
}

let refreshing: Promise<string> | null = null;

export async function starlingAccessToken(base: string, fetchFn: FetchFn = fetch): Promise<string> {
  const c = starlingConnection();
  if (!c) throw new UserError('Starling is not connected.');
  const fresh = c.access_token_enc && c.expires_at && Date.parse(c.expires_at) - Date.now() > 5 * 60_000;
  if (fresh) return decrypt(c.access_token_enc!);
  if (!c.refresh_token_enc || !c.client_id_enc || !c.client_secret_enc) {
    if (c.access_token_enc) return decrypt(c.access_token_enc); // no way to refresh: try what we have
    throw new UserError('The Starling access token has expired. Enter a new one under Admin → Banking.');
  }
  refreshing ??= (async () => {
    try {
      const res = await fetchFn(`${base}/oauth/access-token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams({
          grant_type: 'refresh_token', refresh_token: decrypt(c.refresh_token_enc!),
          client_id: decrypt(c.client_id_enc!), client_secret: decrypt(c.client_secret_enc!),
        }),
      });
      if (!res.ok) {
        markStarlingError(`Token refresh failed (HTTP ${res.status}). Enter new tokens from the Starling developer portal.`);
        throw new UserError(`Starling token refresh failed (${res.status})`, 502);
      }
      const t = (await res.json()) as { access_token: string; refresh_token?: string; expires_in?: number };
      const expires = new Date(Date.now() + Math.max(60, (t.expires_in ?? 86400) - 60) * 1000).toISOString();
      db().run('UPDATE provider_connections SET access_token_enc = ?, refresh_token_enc = ?, expires_at = ?, last_error = NULL WHERE id = ?',
        encrypt(t.access_token), t.refresh_token ? encrypt(t.refresh_token) : c.refresh_token_enc, expires, c.id);
      return t.access_token;
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

// ---------------------------------------------------------------- Manual (pay in your bank's own app)

/**
 * Lowest-cost real-world option: the platform prepares the payment instruction, the
 * administrator makes it in their own banking app (which applies the bank's own strong
 * customer authentication), then confirms here. Reconciliation later matches the
 * outgoing transaction from the imported statement.
 */
export class ManualBankProvider implements BankProvider {
  readonly id = 'manual';
  readonly dataSource = config.isSandbox ? ('simulated' as const) : ('live' as const);
  readonly canInitiatePayments = false;
  async getBalance(account: BankAccountRow): Promise<number> {
    return account.provider_balance ?? 0;
  }
  async getTransactions(): Promise<ProviderTransaction[]> {
    return [];
  }
  async submitPayment(_a: BankAccountRow, p: PaymentInstruction) {
    return { providerPaymentId: `MANUAL-${p.idempotencyKey.slice(0, 12)}`, status: 'pending' as const };
  }
  async getPaymentStatus() {
    return { status: 'pending' as const };
  }
}

// ---------------------------------------------------------------- Open Banking (AIS) via an authorised provider

/**
 * Read-only account information through an FCA-authorised Open Banking provider
 * (TrueLayer-compatible endpoints). Consent is given by the account holder at their
 * own bank; tokens are stored encrypted and refreshed server-side.
 */
export class OpenBankingProvider implements BankProvider {
  readonly id = 'open_banking';
  readonly dataSource = config.openBanking.apiBase.includes('sandbox') ? ('sandbox_api' as const) : ('live' as const);
  readonly canInitiatePayments = false;
  private readonly fetchFn: FetchFn;
  constructor(fetchFn: FetchFn = fetch) {
    this.fetchFn = fetchFn;
  }

  static authLink(state: string): string {
    if (!config.openBanking.clientId) throw new UserError('Open Banking provider is not configured (OPEN_BANKING_CLIENT_ID)');
    const qs = new URLSearchParams({
      response_type: 'code', client_id: config.openBanking.clientId, redirect_uri: config.openBanking.redirectUri,
      scope: 'info accounts balance cards transactions offline_access', providers: 'uk-ob-all uk-oauth-all', state,
    });
    return `${config.openBanking.authBase}/?${qs}`;
  }

  async exchangeCode(code: string): Promise<{ access_token: string; refresh_token: string; expires_in: number }> {
    const res = await this.fetchFn(`${config.openBanking.authBase}/connect/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', client_id: config.openBanking.clientId!, client_secret: config.openBanking.clientSecret!, redirect_uri: config.openBanking.redirectUri, code }),
    });
    if (!res.ok) throw new UserError(`Open Banking token exchange failed (${res.status})`, 502);
    return (await res.json()) as any;
  }

  private token(): string {
    const c = db().one<any>("SELECT * FROM provider_connections WHERE provider = 'open_banking' AND status = 'active' ORDER BY id DESC LIMIT 1");
    if (!c?.access_token_enc) throw new UserError('No active Open Banking connection');
    return decrypt(c.access_token_enc);
  }

  private async get(path: string): Promise<any> {
    const res = await this.fetchFn(config.openBanking.apiBase + path, { headers: { Authorization: `Bearer ${this.token()}` } });
    if (!res.ok) throw new UserError(`Open Banking API ${res.status}`, 502);
    return res.json();
  }

  async getBalance(account: BankAccountRow): Promise<number> {
    const r = await this.get(`/data/v1/accounts/${account.external_account_uid}/balance`);
    return new D(r.results[0].current).times(100).toNumber();
  }

  async getTransactions(account: BankAccountRow, since: string): Promise<ProviderTransaction[]> {
    const r = await this.get(`/data/v1/accounts/${account.external_account_uid}/transactions?from=${since}&to=${today()}`);
    return r.results.map((t: any) => ({
      externalId: t.transaction_id,
      direction: t.amount >= 0 ? 'in' : 'out',
      amount: Math.abs(new D(t.amount).times(100).toNumber()),
      counterparty: t.merchant_name ?? t.meta?.counter_party_preferred_name ?? null,
      reference: t.description ?? null,
      date: String(t.timestamp).slice(0, 10),
    }));
  }

  /** Card transactions for a linked credit card (AIS "cards" endpoint). */
  async getCardTransactions(cardExternalId: string, since: string) {
    const r = await this.get(`/data/v1/cards/${cardExternalId}/transactions?from=${since}&to=${today()}`);
    return r.results as any[];
  }

  async submitPayment(): Promise<never> {
    throw new UserError('Payment initiation via Open Banking is not enabled. Use manual confirmation.');
  }
  async getPaymentStatus() {
    return { status: 'pending' as const };
  }
}

export function providerFor(account: BankAccountRow): BankProvider {
  if (config.offlineDemo && (account.provider === 'starling_sandbox' || account.provider === 'starling' || account.provider === 'open_banking')) {
    throw new UserError('Offline demo: the Starling data here is a snapshot taken from the Starling developer sandbox. Live syncing works in the hosted app.');
  }
  switch (account.provider) {
    case 'simulated': return new SimulatedBankProvider();
    case 'starling_sandbox':
    case 'starling': {
      if ((account.provider === 'starling') !== config.isProduction) throw new UserError(`${account.name} is a ${account.provider === 'starling' ? 'live' : 'sandbox'} Starling account and cannot be used in ${config.appEnv}.`);
      return new StarlingProvider();
    }
    case 'open_banking': return new OpenBankingProvider();
    case 'manual': return new ManualBankProvider();
    default: throw new Error(`Unknown provider ${account.provider}`);
  }
}
