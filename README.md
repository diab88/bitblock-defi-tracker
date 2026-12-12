# Lumera · DeFi Portfolio Tracker

<img src="public/logo.svg" alt="Lumera logo" width="78" height="54">

Lumera is a DeFi portfolio tracker. It started as the web version of a DeFi strategy spreadsheet: the same position
journal and formulas, plus performance charts, a strategy × chain matrix and live USD prices.
Everything about your positions is entered by hand: the app never reads a wallet, exchange or portfolio tracker.

It serves several customers from one install. Each customer signs in with their email address and password and gets their own
tracker, stored in a separate SQLite file. One admin account manages them in a **back office** on a hidden address:
accounts, sign-ins, devices and usage. It runs as a single Docker container with no separate database.

## Run

```bash
cp .env.example .env        # optional: see the settings below
scripts/update.sh           # builds and starts it; on a first install it asks you to confirm
open http://localhost:8090
```

The back office's address is printed in the log (`docker logs defi-tracker`):
`Back office (keep this address private): http://localhost:8090/bo-…/`. Open it, enter the admin username
(`Diablo_Defi` unless `ADMIN_USERNAME` says otherwise) and choose the password. It is saved, and from then on asked for.

It runs as the compose project `defi`, and its data is in the Docker volume `defi_defi-data`. A second install next to
it needs its own project, port and name: `PROJECT=defi2 HOST_PORT=9000 CONTAINER_NAME=defi-tracker-2 scripts/update.sh`.

Without Docker: `npm start` (Node ≥ 22.13), served on http://localhost:8080. Data goes to `./data` (or `DATA_DIR`).

**Hosting it online:** see [docs/HOSTING.md](docs/HOSTING.md). The recommendation is Fly.io at about $3 a month, with a
ready-made [`fly.toml`](fly.toml).

## Updates and backups

Everything customers add is stored in the data volume, not in the container. An update replaces the container and
keeps every account, tracker and sign-in. Update with:

```bash
scripts/update.sh
```

It builds the code in this folder while the app keeps running, stops the app for a few seconds, and copies every database
to `backups/<date>-before-<version>/`. That folder is outside Docker and git-ignored. Then it starts the new version and
checks that it answers. It always uses the project `defi` and never deletes the volume. Run it from the folder whose `.env`
the live app uses.

- `scripts/update.sh --backup-only`: a backup now, while the app runs. Worth doing regularly. Also copy the `backups/`
  folder somewhere else (another disk or cloud storage): it doesn't survive losing this computer.
- `scripts/update.sh --rollback`: back to the version that ran before the last update. The data stays as it is.
- `scripts/update.sh --restore backups/<folder>`: put a backup's data back. It asks first, and backs up the current data
  before replacing it.

Each backup holds `accounts.db` (accounts, sign-ins, settings), `tenants/u<id>.db` (one per customer) and `tracker.db`
(the single-user tracker, if there is one), plus `CONTENTS.txt` with the counts.

Data is lost only by deleting the volume: `docker compose -p defi down -v`, `docker volume rm` or `docker volume prune`.
Running `docker compose` without `-p defi` from a folder with another name starts a second, empty app on a new volume.
Your data is still there, but that app doesn't see it.

## Customers and the back office

- **Pages:** `/` is the public landing page (what the tracker does, how it works, privacy, FAQ) with *Sign in* and
  *Create account*. Short links: `/signin` and `/signup`. When sign-ups are set to invite only, the landing page shows
  *Sign in* only. Nothing on these pages links to the back office.
- **Customers** create an account on the sign-in page (when sign-ups are open) with their first name, last name, email
  address and a password, and sign in with the email address and password. Each email address has one account (any
  capitals). Or the admin adds them in the back office by email address (the name is optional there) and sends them a
  one-time password; they choose their own password at first sign-in. The app sends no email, and the address isn't
  verified. Behind the scenes each account still has a username, made from the email address (`lena.fischer`, then
  `lena.fischer2`…); customers never see it. Accounts made before 3.5 without an email address sign in with their
  username until the admin adds one.
- **Each tracker is separate:** every account has its own file, `DATA_DIR/tenants/u<id>.db`, holding its portfolios,
  wallets, positions, history and prices. Requests can only reach the signed-in account's file.
- **The admin** is one account, separate from the customers: it has no tracker, signs in only in the back office, and
  can't sign in on the customer pages; customers can't sign in to the back office. Its username is `ADMIN_USERNAME`
  (default `Diablo_Defi`, any capitals). At the first sign-in the back office asks it to choose a password, which is then
  saved. Nobody can create a second admin, and no customer can take the admin's username.
- **The back office** is at `/<ADMIN_PATH>/`: random (`bo-` and 16 characters) unless `ADMIN_PATH` is set, kept in
  `accounts.db` and printed in the log at every start. It has its own cookie, sent only to that address, and is marked
  not to be indexed by search engines.
  - **Overview:** customers, active today / 7 / 30 days, new accounts, sign-ins and failed sign-ins, signed-in devices,
    positions and entries tracked, storage; daily activity and sign-ins by hour; device type, browser and operating
    system; how customers use the tracker; what they track (strategy, chain, protocol and currency names); and a
    *Needs attention* list (repeated failed sign-ins, unused one-time passwords, disabled or inactive accounts).
  - **Customers:** each customer's name and email address; search (name, email, username, IP address) and filters, CSV download, add customer. Each customer opens with their details, sign-in history, days
    active, usage counts, signed-in devices (with IP address, each can be signed out) and their own activity.
    Actions: switch between Basic and Pro (Pro can add portfolios), edit name and email, reset password, sign out
    everywhere, disable/enable, delete (type the email address to confirm). The email address can be changed but not
    removed. Accounts made before 3.2 have no name or email until the admin fills them in.
  - **Activity:** every sign-in, failed sign-in, account change and back-office sign-in, kept 90 days.
  - **Settings:** *Sign-ups open / Invite only*, the admin's password, the back office address, and moving the tracker
    from the single-user version into a customer account.
  - It shows counts and sign-in details only, never a customer's amounts or entries.
- **Security:**
  - Passwords are stored as scrypt hashes; sessions are random tokens stored only as hashes. The cookie is HttpOnly,
    SameSite=Lax and Secure over HTTPS, and lasts 30 days from the last visit.
  - After 8 wrong passwords for an account, or 40 from one IP address, sign-in is paused for 15 minutes.
    New accounts are limited per IP address per hour. The back office allows 5 wrong passwords per IP address (12 in
    all) in 15 minutes; its sessions end after 12 hours without use.
  - Changes must come from the app's own pages (cross-site requests are refused). Security headers include a strict
    Content-Security-Policy.
  - Changing a password signs out the account's other devices. The app sends no email: a customer who forgets their
    password asks the admin for a reset.

### Settings (`.env`)

| Variable | Default | Meaning |
|---|---|---|
| `ADMIN_USERNAME` | `Diablo_Defi` | The admin's username (the password is chosen at the first sign-in) |
| `ADMIN_PATH` | random | The back office's address, `/<ADMIN_PATH>/`: 8–64 letters, digits, `-` or `_` |
| `PUBLIC_URL` | – | The site's address for the startup log, e.g. `https://tracker.example.com`. On Fly.io the log shows `https://<app>.fly.dev` without it |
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
for your own tracker. A new account, and a currency added with a CoinGecko id, gets its price right away; prices typed
by hand are only replaced by a refresh. Prices are fetched once and shared between accounts (cached 10 minutes).

## API

Every `/api` route except `/api/auth/*` needs a signed-in session (the `bb_session` cookie) and acts on that account's
tracker. Tracker routes act on the portfolio in the `X-Portfolio` header or `?portfolio=` (default: the first one).

- **Sign-in:** `GET /api/auth/me` · `POST /api/auth/signup|login|logout|password`
- **Tracker:** `GET /api/dashboard?wallet=&currency=&status=` · `GET/POST /api/positions` · `PUT/DELETE /api/positions/:id` ·
  `POST /api/positions/:id/events|close|reopen` · `PUT/DELETE /api/events/:id` · `GET /api/positions/:id/revisions` ·
  `GET/POST /api/portfolios` · `PUT/DELETE /api/portfolios/:id` · `GET/POST /api/wallets` · `PUT/DELETE /api/wallets/:id` ·
  `GET/POST /api/prices` · `PUT/DELETE /api/prices/:symbol` · `POST /api/prices/refresh` ·
  `GET /api/export` (JSON) · `GET /api/export.csv` · `POST /api/import`
- **Back office** (under `/<ADMIN_PATH>/api/`, admin cookie only): `GET session` · `POST start|setup|login|logout|password` ·
  `GET overview` · `GET customers/:id` · `GET customers.csv` · `POST customers` ·
  `POST customers/:id/reset-password|disable|enable|sign-out` · `POST customers/:id/sessions/:sid/end` ·
  `PUT customers/:id/details|plan` · `DELETE customers/:id` · `PUT settings` · `POST legacy/adopt`
- `GET /healthz` for health checks.

## Portfolios, rewards, corrections and targets

- **Portfolios:** every account starts on **Basic**, with one portfolio (*Main portfolio*). Adding portfolios is a
  **Pro** feature: on Basic, the **+** next to the sidebar switcher says it will be released soon, and the server refuses
  new portfolios (also from a backup with more portfolios than the account has). The admin switches an account to Pro
  in the back office; then **+** creates, renames and deletes portfolios. Back on Basic, an account keeps every
  portfolio it has. Each portfolio keeps its own wallets, positions and totals. Market prices are shared within the account.
- **Rewards:** *Rewards* → **Update total rewards to date** (replaces the total: 112 → 120 shows 120) or
  **Add one reward payment** (adds to it). Fees stay separate.
- **Corrections:** ✎ on any Activity entry corrects it in place. Every edit, deletion and restore is kept in
  *Correction history* and can be undone.
- **Your target:** the optional *Target annual return* on a position (simple APR). Never defaulted. *vs. target* =
  simple annualized − target, shown once a position has 30+ days.

### Upgrading an existing install

Update with `scripts/update.sh` (see *Updates and backups*). It backs up first, and the first start of the new version
migrates the databases automatically.

**From 2.x (one user) to 3.x (accounts):** nothing needs to be set. After the upgrade, open the back office (its
address is in the log), sign in as the admin and choose the password. Then, under **Settings → Tracker from the earlier
version**, move your existing tracker into a new customer account (e.g. your own name): you get a one-time password
for it, and sign in with that on the normal sign-in page. `tracker.db` itself is left untouched, as a fallback.
`APP_PASSWORD`, `ADMIN_PASSWORD` and the old `/admin` page are no longer used. An account that was an admin in 3.0
becomes an ordinary customer and keeps its tracker.

**From 1.x (wallet and exchange sync) to 2.0 (manual only):** nothing is deleted. Positions created by *Track* keep
their whole value history and simply stop updating; from now on you update them by hand like any other position.
Wallets keep their name and address. DEX accounts, pending suggestions and stored sync snapshots stay in the database
but are no longer shown or used. The API key lines in `.env` (`ZERION_API_KEY…`, `DEBANK_ACCESS_KEY…`,
`EXTENDED_API_KEY…`) are no longer read and can be deleted. `AUTO_SYNC_HOURS` is still honoured as the price refresh
interval if `PRICE_REFRESH_HOURS` isn't set.

Older upgrades: existing wallets and positions move into a **Main portfolio**, and JSON backups from older versions
(`version: 1`) still import, into one portfolio.

## Keeping secrets and wallet data out of git

- `.env`, `data/` and any `*.db` (accounts and positions) are git-ignored.
- `scripts/check-secrets.sh` blocks commits containing API keys/tokens, wallet or contract addresses,
  64-hex hashes/private keys and Solana addresses. Test fixtures use placeholders like `0x1111…1111`.
- Put your own identifiers (wallet addresses, exchange account numbers, position ids) in a local
  `.secrets-denylist`, one per line. It's git-ignored and checked on every commit.
- Enable the hook after cloning: `git config core.hooksPath .githooks`. CI runs the same scan on every push.
