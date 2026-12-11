# Hobbs Financial

A private family treasury and banking-style platform. Family members see their balances, interest, card spending and statements; the administrator runs the treasury, approves payments, reconciles bank feeds and watches risk.

> **Sandbox first.** Out of the box everything runs in **SANDBOX** mode, with simulated money and simulated bank accounts that are labelled on every screen. Live payments stay switched off until every compliance gate is attested **and** `LIVE_PAYMENTS_ENABLED=true` is set (see *Going live* below).

## Quick start

```bash
cd hobbs-financial
npm install
npm run seed -- --reset     # builds a demo sandbox with about six months of simulated history
npm start                   # http://localhost:3000
```

Requires Node.js 22.18 or later. It uses the built-in `node:sqlite` and native TypeScript, so there is no build step.

| Sandbox login | Role |
|---|---|
| admin@hobbs.example | Master admin |
| auditor@hobbs.example | Read-only auditor |
| eleanor@hobbs.example, james@hobbs.example, sophie@hobbs.example | Family members |

The password for all of them is `Sandbox-Hobbs-2026`. To use your own, set `SANDBOX_PASSWORD` before seeding. On first login every user enrols an authenticator app (TOTP); MFA is mandatory.

```bash
npm test            # automated test suite (node:test)
npm run typecheck   # strict TypeScript check
npm run backup      # writes a consistent SQLite backup to ./backups
```

## What's in it

| Area | Highlights |
|---|---|
| **Member app** | Available, savings, reserved and card balances; daily interest; transactions; monthly statements (HTML/print/CSV); withdrawal and savings moves; linked bank accounts; notifications |
| **Admin dashboard** | Capital under management, liabilities and assets, cash reserves, card repayments, pending withdrawals, NIM, P&L, member management, rates, limits and top-ups, approval queue, audit trail |
| **Treasury** | HISA, fixed-term, gilts, MMFs, cash and other assets, each with value, yield, income, maturity, restrictions, risk and liquidity. Shows weighted yield against interest payable and retained profit |
| **Interest engine** | Per-member fixed or variable rates with history; daily accrual on eligible balances; monthly run that admin approves before it is credited; carry-forward of sub-penny amounts |
| **Banking** | Starling sandbox and Open Banking (AIS) connectors, a simulated bank, CSV-style imports, auto-matching by member reference, categorisation rules, reconciliation |
| **Cards** | Pending holds and settlements move money from available to card liability without double counting; repayment workflow; ready for a JIT-funding card issuer |
| **Payments** | Request, then checks (identity, balance, limits, duplicates, liquidity), then admin approval with MFA step-up, then submission, then confirmation, then reconciliation. Covers failed-payment handling and idempotency. Nothing moves without a human approval |
| **Risk** | Liquidity coverage, maturities, bank exposure against the FSCS limit, negative-margin alerts, and a stress test for simultaneous withdrawals |
| **Expansion** | Lending, mortgages, insurance, acquisitions, PE and card issuing are registered but locked until production, every gate and written evidence |

## Architecture

```
src/
  config.ts            environment, secrets and safety checks (server-side only)
  db/                  SQLite schema and migrations (WAL, FKs, immutability triggers)
  ledger/              double-entry ledger: integer pence, entries must sum to zero, immutable, reversals only
  modules/
    members/ interest/ treasury/ cards/ payments/ banking/ risk/
    statements/ compliance/ expansion/ audit/ notifications/
  web/                 Hono server-rendered pages, auth/MFA/RBAC/CSRF, SVG charts
  scheduler.ts         daily accrual, top-ups, risk alerts, payment polling, backups
public/                CSS, JS, fonts, PWA manifest, service worker and icons
tests/                 automated tests
```

**Key design rules**

- **Money** is stored as integer pence and calculated with `decimal.js`. Accrued interest is kept in exact decimals and floored to pence only when credited.
- **Double entry.** Every movement is a balanced journal entry. Member balances are liability accounts split into buckets (`available`, `savings`, `reserved`, `card_pending`, `card_payable`), so one pound can never sit in two buckets at once.
- **Audit.** The audit log is append-only and hash-chained, enforced by database triggers. Verify the chain from *Admin → Audit*.
- **Security**
  - Passwords use scrypt. Login requires TOTP MFA with replay protection.
  - Session tokens are stored only as hashes, rotate on login and expire after 30 minutes idle.
  - Accounts lock out after repeated failed logins. Sensitive actions need an MFA step-up.
  - Every form carries a CSRF token, cookies are SameSite=Strict and the CSP allows no inline script.
  - Roles: admin, auditor (read-only) and member.
  - Bank details, MFA secrets and provider tokens are encrypted with AES-256-GCM.
  - The browser never receives a banking credential, token or full card number. The app stores only the last four digits of a card.
- **Environments.** `sandbox`, `test` and `production` use separate databases. In sandbox, sort codes are dummy `00-00-0X` values flagged *simulated* and are never presented as real accounts.

## Configuration

Copy `.env.example` and set values in your host's secret store, never in git.

| Variable | Purpose |
|---|---|
| `APP_ENV` | `sandbox` (default) or `production` |
| `DATA_ENCRYPTION_KEY` | 32-byte base64 key; **required in production**. Keep a copy in your password manager, because backups cannot be read without it |
| `COOKIE_SECURE` | `true` behind HTTPS |
| `LIVE_PAYMENTS_ENABLED` | Hard kill switch; defaults to `false` |
| `SETUP_TOKEN` | One-time code for creating the first admin at `/setup` on an empty database |
| `STARLING_SANDBOX_TOKEN` | Token from the Starling developer sandbox (api-sandbox only) |
| `STARLING_SIGNING_KEY_PATH` / `STARLING_SIGNING_KEY_UID` | Request-signing key for Starling payments. Payments are refused without it |
| `OPEN_BANKING_CLIENT_ID` / `OPEN_BANKING_CLIENT_SECRET` | Authorised Open Banking provider credentials (TrueLayer-compatible, sandbox by default) |
| `BACKUP_DIR`, `BACKUP_RETENTION`, `BACKUP_INTERVAL_HOURS` | Backup location and schedule |

### Connecting Starling sandbox

Enter the tokens in the app under *Admin → Banking → Connect Starling sandbox*. They're encrypted on the server and never shown again. Alternatively, set `STARLING_SANDBOX_TOKEN` as an environment variable; that takes priority.

## Put it online (Render, about $7/month)

1. In Render, choose **New → Blueprint** and connect the `holdingco` GitHub repository. Render reads `render.yaml` and builds the app from branch `claude/hobbs-financial-platform-0xq7ph`. Click **Apply**.
2. When it's live, open the service, then **Environment**. Copy `DATA_ENCRYPTION_KEY` into your password manager, then copy `SETUP_TOKEN`.
3. Visit the site's URL. It opens **First-time setup**: enter the setup code and create your admin login. Then scan the QR code with your authenticator app.
4. Go to **Admin → Banking → Connect Starling sandbox** and paste the sandbox customer's access token and refresh token, plus the application's client ID and secret. The app then renews the token itself, so you don't have to paste a new one each day. Click **Link & import**. Linked accounts sync every 15 minutes.
5. Under **Admin → Members**, add your family members. Each one signs in and sets up their own authenticator app.

On iPhone, open the site in Safari, tap Share, then **Add to Home Screen** to install it as an app.

## Go live on your Mac (production)

This runs Hobbs Financial in **production mode**: no simulated data, live Starling, and the go-live gates enforced. It runs on your Mac as an always-on service at your own domain, through a named Cloudflare Tunnel, so no router ports are opened.

**You need:**
- Node.js LTS
- a free Cloudflare account
- a domain whose DNS is on Cloudflare. You can buy one there for about £8 a year.

1. Download the ZIP from the `claude/hobbs-financial-platform-0xq7ph` branch, open Terminal in its `hobbs-financial` folder and run:
   `bash scripts/go-live-mac.sh hobbs.yourdomain.co.uk`
   A browser window opens once so you can authorise Cloudflare for your domain.
2. Copy `DATA_ENCRYPTION_KEY` from `~/HobbsFinancial/production.env` into your password manager.
3. Open `https://hobbs.yourdomain.co.uk`, enter the setup code it printed and create your admin login.
4. **Starling.** Go to *Banking → Connect Starling* and paste a **personal access token**, created at developer.starlingbank.com → Personal Access, with the permissions listed on that page. Then click **Link & import** on the account.
5. **Automatic payments.** On the same page, click *Create signing key*. Register the public key at Starling (Personal Access → Keys → RSA), then paste the Key UID back.
6. **Gates.** Under *Compliance*, attest each gate with its evidence.
7. Set `LIVE_PAYMENTS_ENABLED=true` in `~/HobbsFinancial/production.env`, then run the script again to restart.
8. Add family members under *Members*.

**Running it:**
- The app, tunnel and keep-awake run as background services. They start when you log in and restart if they stop.
- Keep the Mac plugged in and logged in. For a laptop, keep the lid open.
- If iCloud Drive is on, nightly backups are also copied, fully encrypted, to *iCloud Drive → Hobbs Financial Backups*. Restore one with `scripts/restore-backup.ts`.
- To update, download the new ZIP and run the same command again. Your data and settings are kept.

**Optional extra protection.** In Cloudflare Zero Trust (free for up to 50 users), add an *Access* application for your hostname that only lets in your family's email addresses. Everyone then also has to verify their email before they can reach the sign-in page.

## Run it free on your own computer (Cloudflare Tunnel)

Your computer runs the app, and Cloudflare's free quick tunnel gives it a secure `https://…trycloudflare.com` address that works from your phone anywhere. Your data stays on your computer in `hobbs-financial/data`.

1. Install **Node.js LTS** from nodejs.org.
2. Download this repository's ZIP from GitHub, from the `claude/hobbs-financial-platform-0xq7ph` branch, and unzip it.
3. Start the app:
   - **Mac:** open Terminal, type `cd ` (with a space), drag the `hobbs-financial` folder into the window, press Enter. Then run `bash scripts/start-tunnel.sh`.
   - **Windows:** right-click `hobbs-financial\scripts\start-tunnel.ps1` and choose **Run with PowerShell**.
4. The script installs what it needs, downloading cloudflared the first time. It then prints the web address and a **setup code**. Open the address, enter the code and create your admin login.

Leave the window open: closing it, or the computer sleeping or switching off, takes the site offline. The address changes each time you start it. For a permanent address, use a named Cloudflare tunnel with your own domain.

## Low-cost hosting alternatives

The app is one Node process with one SQLite file, so it needs no database server.

- **Fly.io** (`fly.toml` included): one shared-CPU machine with a 1 GB volume in London costs a few pounds a month and scales to zero when idle. Run `fly volumes create hobbs_data --size 1 --region lhr`, set secrets with `fly secrets set`, then `fly deploy`.
- **Any small VM** (for example a £4–6/month VPS) with the `Dockerfile` behind Caddy for automatic HTTPS.
- **Backups.** Copy `backups/` off the server daily, for example to an encrypted cloud bucket. Store the encryption key separately.

GitHub Actions (`.github/workflows/hobbs-financial.yml`) runs the type check, the tests and `npm audit` on every push.

## Going live: what must happen first

Live payments and real member funds are blocked in code until all of the following are recorded on *Admin → Compliance*, each with evidence:

1. **Legal clearance.** Taking repayable funds from family members and paying them interest may amount to accepting deposits, which is an FCA-regulated activity. It may also raise consumer-credit questions. Get written advice from a solicitor before going live.
2. **Tax advice.** Interest paid to members is taxable income for them and may carry reporting obligations for you.
3. **Family agreements.** Each member needs a signed agreement covering how their money is held, the risks, how notice and withdrawals work, and what happens if investments fall in value. **Money held here is not protected by the FSCS.**
4. **Provider approval.** Approval and production credentials from the bank or payment provider, for example Starling or an FCA-authorised PISP.
5. **Independent security testing.** A penetration test by a qualified third party.
6. **Data protection.** ICO registration if required, a privacy notice and a DPIA.

Even when every gate is attested, each payment still needs an admin approval with an MFA step-up. The app never authorises a transaction on its own.
