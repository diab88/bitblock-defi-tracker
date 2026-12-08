# BitBlock DeFi Tracker

Web version of `BitBlock_Finance_DeFi_Strategy_Tracker-V02.xlsx`: the same position journal and formulas,
plus performance charts, a strategy × chain matrix and live USD prices.
Everything about your positions is entered by hand: the app never reads a wallet, exchange or portfolio tracker.
It runs as a single Docker container with a SQLite file for storage.

## Run

```bash
cp .env.example .env        # optional: app password and price refresh interval
docker compose up -d --build
open http://localhost:8090
```

Change the port or container name with `HOST_PORT=9000 CONTAINER_NAME=defi-tracker-2 docker compose up -d`. Data persists in the `defi-data` volume.
Wipe everything (including demo data) with `docker compose down -v`.

Without Docker: `npm install && npm start` (Node ≥ 22.13), served on http://localhost:8080.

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

The only outside call is to CoinGecko for USD prices of the currencies your positions use (ETH, SOL, EUR…). It runs
in the background every `PRICE_REFRESH_HOURS` (default 12; `0` turns it off) and from *Refresh from CoinGecko* on the Prices page.
Prices can also be set by hand.

## Deploying beyond localhost

Set `APP_PASSWORD` (HTTP basic auth) and put it behind HTTPS (e.g. Caddy, Traefik, Cloudflare Tunnel).
This is a single-user app. A multi-tenant SaaS would need real user accounts and per-user data (see notes in the chat).

## API

All routes act on the portfolio in the `X-Portfolio` header or `?portfolio=` (default: the first one).

`GET /api/dashboard?wallet=&currency=&status=` · `GET/POST /api/positions` · `PUT/DELETE /api/positions/:id` ·
`POST /api/positions/:id/events|close|reopen` · `PUT/DELETE /api/events/:id` · `GET /api/positions/:id/revisions` ·
`GET/POST /api/portfolios` · `PUT/DELETE /api/portfolios/:id` · `GET/POST /api/wallets` · `PUT/DELETE /api/wallets/:id` ·
`GET/POST /api/prices` · `PUT/DELETE /api/prices/:symbol` · `POST /api/prices/refresh` ·
`GET /api/export` (JSON) · `GET /api/export.csv` · `POST /api/import`

## Portfolios, rewards, corrections and targets

- **Portfolios:** the sidebar switcher creates, renames and switches portfolios. Each keeps its own wallets,
  positions and totals. Market prices are shared.
- **Rewards:** *Rewards* → **Update total rewards to date** (replaces the total: 112 → 120 shows 120) or
  **Add one reward payment** (adds to it). Fees stay separate.
- **Corrections:** ✎ on any Activity entry corrects it in place. Every edit, deletion and restore is kept in
  *Correction history* and can be undone.
- **Your target:** the optional *Target annual return* on a position (simple APR). Never defaulted. *vs. target* =
  simple annualized − target, shown once a position has 30+ days.

### Upgrading an existing install

The first start after upgrading migrates the database automatically. Existing wallets and positions move into a
**Main portfolio**, and reward entries keep their meaning. Back up first:

```bash
docker exec defi-tracker node -e "new (require('node:sqlite').DatabaseSync)('/data/tracker.db').exec(\"VACUUM INTO '/data/backup.db'\")"
```

JSON backups from older versions (`version: 1`) still import, into one portfolio.

**From 1.x (wallet and exchange sync) to 2.0 (manual only):** nothing is deleted. Positions created by *Track* keep
their whole value history and simply stop updating; from now on you update them by hand like any other position.
Wallets keep their name and address. DEX accounts, pending suggestions and stored sync snapshots stay in the database
but are no longer shown or used. The API key lines in `.env` (`ZERION_API_KEY…`, `DEBANK_ACCESS_KEY…`,
`EXTENDED_API_KEY…`) are no longer read and can be deleted. `AUTO_SYNC_HOURS` is still honoured as the price refresh
interval if `PRICE_REFRESH_HOURS` isn't set. The container no longer bind-mounts `.env`, so moving the project folder
can't stop it from starting.

## Keeping secrets and wallet data out of git

- `.env` (app password), `data/` and any `*.db` (your positions) are git-ignored.
- `scripts/check-secrets.sh` blocks commits containing API keys/tokens, wallet or contract addresses,
  64-hex hashes/private keys and Solana addresses. Test fixtures use placeholders like `0x1111…1111`.
- Put your own identifiers (wallet addresses, exchange account numbers, position ids) in a local
  `.secrets-denylist`, one per line. It's git-ignored and checked on every commit.
- Enable the hook after cloning: `git config core.hooksPath .githooks`. CI runs the same scan on every push.
