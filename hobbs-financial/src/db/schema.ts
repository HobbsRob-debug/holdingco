/**
 * Database schema. Money is ALWAYS stored as INTEGER pence. Rates and sub-penny
 * interest accruals are stored as decimal TEXT and handled with decimal.js.
 * Ledger tables and the audit log are append-only (enforced by triggers).
 */
export const migrations: { version: number; sql: string; rebuild?: boolean }[] = [
  {
    version: 1,
    sql: `
CREATE TABLE users (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  full_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','member','auditor')),
  member_ref TEXT UNIQUE,
  password_hash TEXT NOT NULL,
  mfa_secret_enc TEXT,
  mfa_enabled INTEGER NOT NULL DEFAULT 0,
  mfa_last_step INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  failed_logins INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  is_demo INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_login_at TEXT
);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,               -- sha256 of the cookie token, never the token itself
  user_id INTEGER NOT NULL REFERENCES users(id),
  csrf_token TEXT NOT NULL,
  stage TEXT NOT NULL CHECK (stage IN ('mfa_pending','mfa_setup','active')),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  step_up_at TEXT,
  ip TEXT,
  user_agent TEXT
);
CREATE INDEX idx_sessions_user ON sessions(user_id);

CREATE TABLE member_profiles (
  user_id INTEGER PRIMARY KEY REFERENCES users(id),
  per_payment_limit INTEGER NOT NULL DEFAULT 500000,
  daily_limit INTEGER NOT NULL DEFAULT 1000000,
  monthly_limit INTEGER NOT NULL DEFAULT 2500000,
  card_monthly_limit INTEGER NOT NULL DEFAULT 300000,
  topup_enabled INTEGER NOT NULL DEFAULT 0,
  topup_threshold INTEGER NOT NULL DEFAULT 0,
  topup_target INTEGER NOT NULL DEFAULT 0,
  notes TEXT
);

-- Chart of accounts
CREATE TABLE ledger_accounts (
  id INTEGER PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('asset','liability','equity','income','expense')),
  member_id INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL
);

CREATE TABLE journal_entries (
  id INTEGER PRIMARY KEY,
  entry_date TEXT NOT NULL,          -- value date YYYY-MM-DD
  posted_at TEXT NOT NULL,
  description TEXT NOT NULL,
  kind TEXT NOT NULL,
  reference TEXT,
  idempotency_key TEXT UNIQUE,
  data_source TEXT NOT NULL CHECK (data_source IN ('simulated','sandbox_api','live')),
  created_by INTEGER REFERENCES users(id),
  reverses_entry_id INTEGER REFERENCES journal_entries(id)
);
CREATE INDEX idx_entries_date ON journal_entries(entry_date);
CREATE INDEX idx_entries_kind ON journal_entries(kind);

CREATE TABLE postings (
  id INTEGER PRIMARY KEY,
  entry_id INTEGER NOT NULL REFERENCES journal_entries(id),
  account_id INTEGER NOT NULL REFERENCES ledger_accounts(id),
  amount INTEGER NOT NULL CHECK (amount <> 0),  -- pence; debit positive, credit negative
  memo TEXT
);
CREATE INDEX idx_postings_account ON postings(account_id);
CREATE INDEX idx_postings_entry ON postings(entry_id);

CREATE TRIGGER journal_entries_no_update BEFORE UPDATE ON journal_entries
BEGIN SELECT RAISE(ABORT, 'journal entries are immutable; post a reversal'); END;
CREATE TRIGGER journal_entries_no_delete BEFORE DELETE ON journal_entries
BEGIN SELECT RAISE(ABORT, 'journal entries are immutable; post a reversal'); END;
CREATE TRIGGER postings_no_update BEFORE UPDATE ON postings
BEGIN SELECT RAISE(ABORT, 'postings are immutable'); END;
CREATE TRIGGER postings_no_delete BEFORE DELETE ON postings
BEGIN SELECT RAISE(ABORT, 'postings are immutable'); END;

-- Bank accounts / cards belonging to family members (where their money goes)
CREATE TABLE linked_accounts (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  label TEXT NOT NULL,
  account_name TEXT NOT NULL,
  institution TEXT,
  sort_code_enc TEXT NOT NULL,
  account_number_enc TEXT NOT NULL,
  last4 TEXT NOT NULL,
  is_simulated INTEGER NOT NULL DEFAULT 0,
  approved INTEGER NOT NULL DEFAULT 0,
  approved_by INTEGER REFERENCES users(id),
  cop_status TEXT NOT NULL DEFAULT 'not_checked',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL
);

CREATE TABLE cards (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  nickname TEXT NOT NULL,
  issuer TEXT NOT NULL,
  card_type TEXT NOT NULL CHECK (card_type IN ('debit','credit')),
  last4 TEXT NOT NULL,
  feed TEXT NOT NULL CHECK (feed IN ('simulated','csv','open_banking','issuer')),
  is_simulated INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL
);

CREATE TABLE card_transactions (
  id INTEGER PRIMARY KEY,
  card_id INTEGER NOT NULL REFERENCES cards(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  external_id TEXT NOT NULL,
  txn_date TEXT NOT NULL,
  merchant TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'Uncategorised',
  amount INTEGER NOT NULL,           -- positive = spend, negative = refund
  status TEXT NOT NULL CHECK (status IN ('pending','settled','reversed')),
  hold_entry_id INTEGER REFERENCES journal_entries(id),
  settle_entry_id INTEGER REFERENCES journal_entries(id),
  is_simulated INTEGER NOT NULL DEFAULT 0,
  imported_at TEXT NOT NULL,
  UNIQUE (card_id, external_id)
);

CREATE TABLE interest_rates (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  bucket TEXT NOT NULL CHECK (bucket IN ('savings','available')),
  annual_rate TEXT NOT NULL,
  rate_type TEXT NOT NULL CHECK (rate_type IN ('fixed','variable')),
  effective_from TEXT NOT NULL,
  fixed_until TEXT,
  note TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL,
  UNIQUE (user_id, bucket, effective_from)
);

CREATE TABLE interest_runs (
  id INTEGER PRIMARY KEY,
  period TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending_approval','posted','rejected')),
  total_pence INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  created_by INTEGER REFERENCES users(id),
  decided_by INTEGER REFERENCES users(id),
  decided_at TEXT,
  decision_note TEXT,
  entry_id INTEGER REFERENCES journal_entries(id)
);
CREATE UNIQUE INDEX idx_interest_run_period ON interest_runs(period) WHERE status <> 'rejected';

CREATE TABLE interest_accruals (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  bucket TEXT NOT NULL,
  accrual_date TEXT NOT NULL,
  eligible_balance INTEGER NOT NULL,
  annual_rate TEXT NOT NULL,
  amount TEXT NOT NULL,              -- decimal pence, high precision
  run_id INTEGER REFERENCES interest_runs(id),
  UNIQUE (user_id, bucket, accrual_date)
);

CREATE TABLE interest_run_lines (
  id INTEGER PRIMARY KEY,
  run_id INTEGER NOT NULL REFERENCES interest_runs(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  accrued TEXT NOT NULL,
  carried_in TEXT NOT NULL,
  credited_pence INTEGER NOT NULL,
  carry_out TEXT NOT NULL
);

-- The platform's own bank accounts (cash reserves)
CREATE TABLE bank_accounts (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  institution TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('simulated','starling_sandbox','open_banking','manual')),
  external_account_uid TEXT,
  external_category_uid TEXT,
  sort_code_enc TEXT,
  account_number_enc TEXT,
  last4 TEXT,
  annual_yield TEXT NOT NULL DEFAULT '0',
  ledger_account_id INTEGER NOT NULL REFERENCES ledger_accounts(id),
  is_simulated INTEGER NOT NULL DEFAULT 0,
  provider_balance INTEGER,
  provider_balance_at TEXT,
  last_synced_at TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL
);

CREATE TABLE bank_transactions (
  id INTEGER PRIMARY KEY,
  bank_account_id INTEGER NOT NULL REFERENCES bank_accounts(id),
  external_id TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('in','out')),
  amount INTEGER NOT NULL CHECK (amount > 0),
  counterparty TEXT,
  reference TEXT,
  txn_date TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'Uncategorised',
  status TEXT NOT NULL DEFAULT 'unmatched' CHECK (status IN ('unmatched','matched','ignored')),
  match_type TEXT,
  matched_user_id INTEGER REFERENCES users(id),
  matched_payment_id INTEGER,
  entry_id INTEGER REFERENCES journal_entries(id),
  reconciled INTEGER NOT NULL DEFAULT 0,
  is_simulated INTEGER NOT NULL DEFAULT 0,
  imported_at TEXT NOT NULL,
  UNIQUE (bank_account_id, external_id)
);

CREATE TABLE categorisation_rules (
  id INTEGER PRIMARY KEY,
  pattern TEXT NOT NULL,
  category TEXT NOT NULL,
  applies_to TEXT NOT NULL DEFAULT 'any' CHECK (applies_to IN ('any','card','bank')),
  priority INTEGER NOT NULL DEFAULT 100,
  created_at TEXT NOT NULL
);

-- Simulated bank (sandbox only): the feed a real provider would return
CREATE TABLE sim_bank_feed (
  id INTEGER PRIMARY KEY,
  bank_account_id INTEGER NOT NULL REFERENCES bank_accounts(id),
  external_id TEXT NOT NULL UNIQUE,
  direction TEXT NOT NULL,
  amount INTEGER NOT NULL,
  counterparty TEXT,
  reference TEXT,
  txn_date TEXT NOT NULL
);
CREATE TABLE sim_payments (
  id INTEGER PRIMARY KEY,
  external_id TEXT NOT NULL UNIQUE,  -- idempotency key from our side
  bank_account_id INTEGER NOT NULL,
  amount INTEGER NOT NULL,
  reference TEXT,
  status TEXT NOT NULL,
  fail_reason TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE treasury_investments (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  institution TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('easy_access','notice','fixed_term','gilt','money_market','other')),
  annual_yield TEXT NOT NULL,
  start_date TEXT NOT NULL,
  maturity_date TEXT,
  notice_days INTEGER NOT NULL DEFAULT 0,
  liquidity TEXT NOT NULL CHECK (liquidity IN ('instant','notice','locked')),
  risk TEXT NOT NULL CHECK (risk IN ('low','medium','high')),
  withdrawal_restrictions TEXT,
  deposit_protected INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','closed')),
  ledger_account_id INTEGER NOT NULL REFERENCES ledger_accounts(id),
  is_simulated INTEGER NOT NULL DEFAULT 0,
  notes TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE payment_requests (
  id INTEGER PRIMARY KEY,
  user_id INTEGER REFERENCES users(id),
  kind TEXT NOT NULL CHECK (kind IN ('withdrawal','transfer','card_repayment')),
  amount INTEGER NOT NULL CHECK (amount > 0),
  source_bucket TEXT,
  recipient_id INTEGER REFERENCES linked_accounts(id),
  card_id INTEGER REFERENCES cards(id),
  bank_account_id INTEGER REFERENCES bank_accounts(id),
  reference TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending_approval','approved','submitted','completed','rejected','failed','cancelled')),
  idempotency_key TEXT NOT NULL UNIQUE,
  possible_duplicate_of INTEGER REFERENCES payment_requests(id),
  checks_json TEXT NOT NULL,
  provider TEXT,
  provider_payment_id TEXT,
  reserve_entry_id INTEGER REFERENCES journal_entries(id),
  settle_entry_id INTEGER REFERENCES journal_entries(id),
  release_entry_id INTEGER REFERENCES journal_entries(id),
  failure_reason TEXT,
  requested_by INTEGER REFERENCES users(id),
  requested_at TEXT NOT NULL,
  decided_by INTEGER REFERENCES users(id),
  decided_at TEXT,
  decision_note TEXT,
  submitted_at TEXT,
  completed_at TEXT,
  is_simulated INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_payments_status ON payment_requests(status);

CREATE TABLE payment_events (
  id INTEGER PRIMARY KEY,
  payment_id INTEGER NOT NULL REFERENCES payment_requests(id),
  from_status TEXT,
  to_status TEXT NOT NULL,
  actor_id INTEGER REFERENCES users(id),
  note TEXT,
  at TEXT NOT NULL
);

CREATE TABLE notifications (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  link TEXT,
  read_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_notifications_user ON notifications(user_id, read_at);

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  actor_id INTEGER,
  actor_label TEXT,
  action TEXT NOT NULL,
  entity TEXT,
  entity_id TEXT,
  details TEXT,
  ip TEXT,
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL
);
CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;

CREATE TABLE compliance_attestations (
  id INTEGER PRIMARY KEY,
  gate TEXT NOT NULL,
  attested_by INTEGER NOT NULL REFERENCES users(id),
  attested_at TEXT NOT NULL,
  evidence TEXT NOT NULL,
  revoked_at TEXT,
  revoked_by INTEGER REFERENCES users(id)
);

CREATE TABLE feature_modules (
  id TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 0,
  changed_by INTEGER REFERENCES users(id),
  changed_at TEXT
);

CREATE TABLE provider_connections (
  id INTEGER PRIMARY KEY,
  provider TEXT NOT NULL,
  label TEXT NOT NULL,
  access_token_enc TEXT,
  refresh_token_enc TEXT,
  expires_at TEXT,
  consent_expires_at TEXT,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE oauth_states (
  state TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE backups (
  id INTEGER PRIMARY KEY,
  path TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
`,
  },
  {
    version: 2,
    sql: `
ALTER TABLE provider_connections ADD COLUMN client_id_enc TEXT;
ALTER TABLE provider_connections ADD COLUMN client_secret_enc TEXT;
ALTER TABLE provider_connections ADD COLUMN last_error TEXT;
`,
  },
  {
    // Live Starling ('starling') alongside the developer sandbox; in-app request-signing keys for payments.
    version: 3,
    rebuild: true,
    sql: `
CREATE TABLE bank_accounts_v3 (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  institution TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('simulated','starling_sandbox','starling','open_banking','manual')),
  external_account_uid TEXT,
  external_category_uid TEXT,
  sort_code_enc TEXT,
  account_number_enc TEXT,
  last4 TEXT,
  annual_yield TEXT NOT NULL DEFAULT '0',
  ledger_account_id INTEGER NOT NULL REFERENCES ledger_accounts(id),
  is_simulated INTEGER NOT NULL DEFAULT 0,
  provider_balance INTEGER,
  provider_balance_at TEXT,
  last_synced_at TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL
);
INSERT INTO bank_accounts_v3 SELECT id, name, institution, provider, external_account_uid, external_category_uid, sort_code_enc, account_number_enc, last4,
  annual_yield, ledger_account_id, is_simulated, provider_balance, provider_balance_at, last_synced_at, status, created_at FROM bank_accounts;
DROP TABLE bank_accounts;
ALTER TABLE bank_accounts_v3 RENAME TO bank_accounts;
ALTER TABLE provider_connections ADD COLUMN signing_key_enc TEXT;
ALTER TABLE provider_connections ADD COLUMN signing_public_pem TEXT;
ALTER TABLE provider_connections ADD COLUMN signing_key_uid TEXT;
`,
  },
];
