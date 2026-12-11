# BitBlock DeFi Tracker

Web version of `BitBlock_Finance_DeFi_Strategy_Tracker-V02.xlsx`: the same position journal and formulas,
plus performance charts, a strategy × chain matrix and live USD prices.
Everything about your positions is entered by hand: the app never reads a wallet, exchange or portfolio tracker.

It serves several customers from one install. Each customer signs in with a username and password and gets their own
tracker, stored in a separate SQLite file. The owner also gets an **Admin** page for accounts, sign-in activity and
usage. It runs as a single Docker container with no separate database.

## Run

```bash
cp .env.example .env        # set ADMIN_USERNAME and ADMIN_PASSWORD (10+ characters) for the owner account
docker compose up -d --build
open http://localhost:8090
```

Sign in with the owner account and change its password (lock icon at the bottom of the sidebar). After that,
`ADMIN_PASSWORD` in `.env` is no longer used.

Change the port or container name with `HOST_PORT=9000 CONTAINER_NAME=defi-tracker-2 docker compose up -d`. Data persists
in the `defi-data` volume. Wipe everything (all accounts and trackers) with `docker compose down -v`.

Without Docker: `ADMIN_USERNAME=… ADMIN_PASSWORD=… npm start` (Node ≥ 22.13), served on http://localhost:8080. Data goes to
`./data` (or `DATA_DIR`).

**Hosting it online:** see [docs/HOSTING.md](docs/HOSTING.md). The recommendation is Fly.io at about $3 a month, with a
ready-made [`fly.toml`](fly.toml).

## Accounts and the Admin page

- **Pages:** `/` is the public landing page (what the tracker does, how it works, privacy, FAQ) with *Sign in* and
  *Create account*. Short links: `/signin`, `/signup` and `/admin` (the owner's Admin page; it asks for the sign-in
  first and opens after it). When sign-ups are set to invite only, the landing page shows *Sign in* only.
- **Customers** create an account on the sign-in page (when sign-ups are open), or the owner adds them on the Admin page
  and sends them a one-time password. They choose their own password at first sign-in.
- **Each tracker is separate:** every account has its own file, `DATA_DIR/tenants/u<id>.db`, holding its portfolios,
  wallets, positions, history and prices. Requests can only reach the signed-in account's file.
- **Admin page** (owner only):
  - Figures: customers, active in the last 7 and 30 days, new accounts, sign-ins and failed sign-ins, plus a 30-day chart.
  - Each account: when it was created and how, last sign-in and last activity, number of sign-ins, failed sign-ins,
    signed-in devices, last IP address and device, and usage (portfolios, wallets, positions, entries, storage).
  - What customers track: the most used strategies, chains, protocols and currencies.
  - Sign-in activity log, kept 90 days.
  - Actions: add account, reset password, sign out everywhere, disable/enable, delete (type the username to confirm).
    *Sign-ups open / Invite only* switch.
  - The Admin page shows counts only. It never shows a customer's amounts or entries.
- **Security:**
  - Passwords are stored as scrypt hashes; sessions are random tokens stored only as hashes. The cookie is HttpOnly,
    SameSite=Lax and Secure over HTTPS, and lasts 30 days from the last visit.
  - After 8 wrong passwords for a username, or 40 from one IP address, sign-in is paused for 15 minutes.
    New accounts are limited per IP address per hour.
  - Changes must come from the app's own pages (cross-site requests are refused). Security headers include a strict
    Content-Security-Policy.
  - Changing a password signs out the account's other devices. The app sends no email: a customer who forgets their
    password asks the owner for a reset.

### Settings (`.env`)

| Variable | Default | Meaning |
|---|---|---|
| `ADMIN_USERNAME`, `ADMIN_PASSWORD` | – | Owner account, created on first start |
| `SIGNUP` | `open` | Starting value of the *Sign-ups open / Invite only* switch (`closed` = invite only) |
| `PRICE_REFRESH_HOURS` | `12` | CoinGecko price refresh for every account; `0` turns it off |
| `SIGNUPS_PER_HOUR` | `10` | New accounts allowed per IP address per hour |
| `TRUST_PROXY` | private networks | Which proxies to trust for the visitor's IP address and HTTPS |
| `DATA_DIR` | `/data` in Docker, `./data` otherwise | Where accounts and trackers are stored |

## What maps to what

| Spreadsheet | App |
|---|---|
| Strategies + Inputs sheets | **Positions**: one row per wallet/deposit; *Update value*, *Withdrawal*, *Reward*, *Fee*, *Close* are dated events |
| Inputs E ("withdrawals already reflected") | Not needed: inferred from dates (withdrawals after the latest valuation reduce current value) |
| Overview sheet | **Dashboard**: USD KPIs across all currencies, plus the per-currency table in native units |
| Lists sheet (prices, chains, wallets) | **Prices** page (manual or CoinGecko refresh) and **Wallets** page |
| Column R status | Same rules: Complete inputs / Enter position value / Check withdrawals / Check dates / Open / Closed |

Formulas are identical: P/L = value + withdrawals + rewards − fees − deposit; total return = P/L ÷ deposit;
simple annualized = total return × 365 ÷ days. `npm test` checks them against the worked examples in the workbook.

## Manual tracking

Nothing is imported or synced. You add each position and record what happens to it:

- **Positions:** *+ New position* with the deposit, entry date, currency, chain, strategy and wallet.
- **Value updates:** *Update value* whenever you check the position (in the protocol's UI, a block explorer, your
  wallet app). Each update is one point in the position's value history and charts.
- **Pool fees and rewards:** collected fees and reward payments are entered under *Rewards*; costs under *Fee*.
- **Withdrawals and closing:** *Withdrawal* for partial exits, *Close* with the final amount received.
- **Wallets** are labels: a name, plus an optional EVM or Solana address kept for reference (with links to view it
  on DeBank, Zerion or Solscan). The app never connects to a wallet and never reads its balance.

The only outside call is to CoinGecko for USD prices of the currencies the positions use (ETH, SOL, EUR…). It runs
in the background every `PRICE_REFRESH_HOURS` for every account, and from *Refresh from CoinGecko* on the Prices page
for your own tracker. Prices are fetched once and shared between accounts (cached 10 minutes). Prices can also be set by hand.

## API

Every `/api` route except `/api/auth/*` needs a signed-in session (the `bb_session` cookie) and acts on that account's
tracker. Tracker routes act on the portfolio in the `X-Portfolio` header or `?portfolio=` (default: the first one).

- **Sign-in:** `GET /api/auth/me` · `POST /api/auth/signup|login|logout|password`
- **Tracker:** `GET /api/dashboard?wallet=&currency=&status=` · `GET/POST /api/positions` · `PUT/DELETE /api/positions/:id` ·
  `POST /api/positions/:id/events|close|reopen` · `PUT/DELETE /api/events/:id` · `GET /api/positions/:id/revisions` ·
  `GET/POST /api/portfolios` · `PUT/DELETE /api/portfolios/:id` · `GET/POST /api/wallets` · `PUT/DELETE /api/wallets/:id` ·
  `GET/POST /api/prices` · `PUT/DELETE /api/prices/:symbol` · `POST /api/prices/refresh` ·
  `GET /api/export` (JSON) · `GET /api/export.csv` · `POST /api/import`
- **Admin (owner only):** `GET /api/admin/overview` · `POST /api/admin/customers` ·
  `POST /api/admin/customers/:id/reset-password|disable|enable|sign-out` · `DELETE /api/admin/customers/:id` ·
  `PUT /api/admin/settings`
- `GET /healthz` for health checks.

## Portfolios, rewards, corrections and targets

- **Portfolios:** the sidebar switcher creates, renames and switches portfolios. Each keeps its own wallets,
  positions and totals. Market prices are shared within the account.
- **Rewards:** *Rewards* → **Update total rewards to date** (replaces the total: 112 → 120 shows 120) or
  **Add one reward payment** (adds to it). Fees stay separate.
- **Corrections:** ✎ on any Activity entry corrects it in place. Every edit, deletion and restore is kept in
  *Correction history* and can be undone.
- **Your target:** the optional *Target annual return* on a position (simple APR). Never defaulted. *vs. target* =
  simple annualized − target, shown once a position has 30+ days.

### Upgrading an existing install

The first start after upgrading migrates the database automatically. Back up first:

```bash
docker exec defi-tracker node -e "new (require('node:sqlite').DatabaseSync)('/data/tracker.db').exec(\"VACUUM INTO '/data/backup.db'\")"
```

**From 2.x (one user) to 3.0 (accounts):** add `ADMIN_USERNAME` and `ADMIN_PASSWORD` to `.env` before starting 3.0.
On first start the owner account is created and the existing `tracker.db` is copied into it, so the owner sees
everything as before. `tracker.db` itself is left untouched, as a fallback. Without these two lines the app starts
with no owner: your existing tracker isn't shown to anyone and there is no Admin page until they're set and the app
restarted. `APP_PASSWORD` is no longer used and can be removed.

**From 1.x (wallet and exchange sync) to 2.0 (manual only):** nothing is deleted. Positions created by *Track* keep
their whole value history and simply stop updating; from now on you update them by hand like any other position.
Wallets keep their name and address. DEX accounts, pending suggestions and stored sync snapshots stay in the database
but are no longer shown or used. The API key lines in `.env` (`ZERION_API_KEY…`, `DEBANK_ACCESS_KEY…`,
`EXTENDED_API_KEY…`) are no longer read and can be deleted. `AUTO_SYNC_HOURS` is still honoured as the price refresh
interval if `PRICE_REFRESH_HOURS` isn't set.

Older upgrades: existing wallets and positions move into a **Main portfolio**, and JSON backups from older versions
(`version: 1`) still import, into one portfolio.

## Keeping secrets and wallet data out of git

- `.env` (owner password), `data/` and any `*.db` (accounts and positions) are git-ignored.
- `scripts/check-secrets.sh` blocks commits containing API keys/tokens, wallet or contract addresses,
  64-hex hashes/private keys and Solana addresses. Test fixtures use placeholders like `0x1111…1111`.
- Put your own identifiers (wallet addresses, exchange account numbers, position ids) in a local
  `.secrets-denylist`, one per line. It's git-ignored and checked on every commit.
- Enable the hook after cloning: `git config core.hooksPath .githooks`. CI runs the same scan on every push.
