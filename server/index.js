import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHAINS, STRATEGIES } from './db.js';
import { computePosition, summarizeByCurrency, portfolioSeries, positionSeries } from './calc.js';
import { fetchCoingeckoPrices } from './prices.js';
import { HttpError, wrap, text } from './http.js';
import { openAccounts } from './accounts.js';
import { createTenants, db, runAs } from './tenants.js';
import { authRoutes, sameOriginOnly } from './auth.js';
import { backofficeRoutes } from './backoffice.js';

// A multi-customer tracker: each customer signs in with a username and password and gets their own tracker,
// stored in its own database file (see tenants.js). Every position, value, withdrawal, reward and fee is
// entered by hand; the one outside call is the CoinGecko price refresh (USD conversion).
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = Number(process.env.PORT || 8080);
// AUTO_SYNC_HOURS is the older name for this setting, from when the background job also synced wallets.
const PRICE_REFRESH_HOURS = Number(process.env.PRICE_REFRESH_HOURS ?? process.env.AUTO_SYNC_HOURS ?? 12);
const DATA_DIR = process.env.DATA_DIR || path.join(root, 'data');
// The single-user database from before accounts existed. The admin moves it into a customer account from the
// back office; the file itself is never changed.
const LEGACY_DB = process.env.DB_PATH || path.join(DATA_DIR, 'tracker.db');
const accounts = openAccounts(path.join(DATA_DIR, 'accounts.db'));
// A new customer's tracker gets market prices right away, not at the next background refresh.
const tenants = createTenants(path.join(DATA_DIR, 'tenants'), { onCreate: (userId) => fillMissingPrices(userId) });

// ---------- the admin and the back office ----------
// There is one admin, named by ADMIN_USERNAME (default Diablo_Defi). It has no tracker: it only manages customer
// accounts, in the back office. It chooses its password at its first sign-in there; nobody can add another admin.
const ADMIN_USERNAME = (process.env.ADMIN_USERNAME || 'Diablo_Defi').trim();
if (!/^[A-Za-z0-9][A-Za-z0-9._-]{2,31}$/.test(ADMIN_USERNAME)) {
  console.error(`ADMIN_USERNAME "${ADMIN_USERNAME}" is not valid: 3–32 letters, digits, dot, dash or underscore.`);
  process.exit(1);
}
const adminAccount = accounts.ensureAdmin(ADMIN_USERNAME);
if (accounts.userByName(ADMIN_USERNAME)) console.warn(`A customer account is also called "${ADMIN_USERNAME.toLowerCase()}". It stays a customer; the admin signs in only in the back office.`);
for (const name of accounts.formerAdmins) console.log(`"${name}" was an admin before the back office had its own account; it is now a customer and keeps its tracker.`);

// The back office's address is hard to guess: ADMIN_PATH if set, otherwise a random one made on first start and
// kept in accounts.db, so it stays the same across restarts and deploys.
const RESERVED_PATHS = new Set(['api', 'vendor', 'healthz', 'signin', 'signup', 'login', 'admin']);
function backofficePath() {
  const fromEnv = (process.env.ADMIN_PATH || '').replace(/^\/+|\/+$/g, '');
  if (fromEnv) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/.test(fromEnv) || RESERVED_PATHS.has(fromEnv.toLowerCase())) {
      console.error(`ADMIN_PATH "${fromEnv}" is not valid: 8–64 letters, digits, dash or underscore, and not a name the app uses.`);
      process.exit(1);
    }
    return fromEnv;
  }
  let p = accounts.getSetting('admin_path', null);
  if (!p) {
    p = `bo-${crypto.randomBytes(8).toString('hex')}`; // 64 random bits: not guessable, and still a password behind it
    accounts.setSetting('admin_path', p);
  }
  return p;
}
const ADMIN_PATH = backofficePath();

// A tracker copied into an admin's account by version 3.0 counts as already moved.
if (!accounts.getSetting('legacy_adopted', null) && fs.existsSync(LEGACY_DB)) {
  const prior = accounts.db.prepare("SELECT id, username FROM users WHERE created_by = 'setup' ORDER BY id LIMIT 1").get();
  if (prior && tenants.exists(prior.id)) accounts.setSetting('legacy_adopted', JSON.stringify({ username: prior.username, at: null }));
}
accounts.prune();
setInterval(() => accounts.prune(), 86_400_000).unref();

const app = express();
app.disable('x-powered-by');
// Behind a hosting platform's proxy, the visitor's IP address and https come from X-Forwarded-* headers.
// Only proxies on private networks are trusted by default; override with TRUST_PROXY (e.g. "1" for one hop).
app.set('trust proxy', process.env.TRUST_PROXY ?? 'loopback, linklocal, uniquelocal');

// Browser security headers: no framing (clickjacking), no scripts from anywhere but this site.
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'same-origin',
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
  });
  if (req.secure) res.set('Strict-Transport-Security', 'max-age=15552000');
  next();
});
app.use(express.json({ limit: '5mb' }));

app.get('/healthz', (_req, res) => res.json({ ok: true }));
// Short links to the sign-in and sign-up forms, e.g. https://tracker.example.com/signup.
for (const [from, to] of [['/signin', 'signin'], ['/login', 'signin'], ['/signup', 'signup']]) {
  app.get(from, (_req, res) => res.redirect(302, `/#/${to}`));
}
// The back office, on its hidden address, with its own sign-in (see backoffice.js).
backofficeRoutes(app, { accounts, tenants, adminPath: ADMIN_PATH, legacyDb: LEGACY_DB, staticDir: path.join(root, 'backoffice') });

// The page's own files must be re-checked on every load: a cached app.js from before an update would talk to
// the new server with old expectations. ("no-cache" = revalidate via ETag, so unchanged files cost a 304.)
// They hold no data, so they're served before sign-in; all data comes from /api, which needs it.
app.use(express.static(path.join(root, 'public'), { setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache') }));
app.use('/vendor/chart.js', express.static(path.join(root, 'node_modules/chart.js/dist')));

app.use('/api', sameOriginOnly);
authRoutes(app, { accounts, tenants });   // /api/auth/*, then: every other /api route needs a signed-in customer

// Everything below runs against the signed-in customer's own database.
app.use('/api', (req, _res, next) => runAs(tenants.get(req.user.id), next));

// Active portfolio: every API call is scoped to one (X-Portfolio header or ?portfolio=). Unknown or missing →
// the first portfolio, so older clients and bookmarks keep working.
app.use('/api', (req, _res, next) => {
  const asked = Number(req.get('x-portfolio') || req.query.portfolio);
  const found = asked ? db.prepare('SELECT id FROM portfolios WHERE id = ?').get(asked) : null;
  req.pid = found ? found.id : db.prepare('SELECT MIN(id) id FROM portfolios').get().id;
  next();
});

// ---------- helpers ----------
const today = () => new Date().toISOString().slice(0, 10);
const isDate = (d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d));
const num = (v) => (v === '' || v === null || v === undefined ? null : Number(v));

function priceMap() {
  return Object.fromEntries(db.prepare('SELECT * FROM prices').all().map((p) => [p.symbol, p]));
}

function loadPositions(pid) {
  const prices = priceMap();
  const wallets = Object.fromEntries(db.prepare('SELECT id, name FROM wallets WHERE portfolio_id = ?').all(pid).map((w) => [w.id, w.name]));
  const events = db.prepare('SELECT e.* FROM events e JOIN positions p ON p.id = e.position_id WHERE p.portfolio_id = ?').all(pid);
  const revised = new Set(db.prepare('SELECT DISTINCT event_id FROM event_revisions WHERE position_id IN (SELECT id FROM positions WHERE portfolio_id = ?)').all(pid).map((r) => r.event_id));
  const byPos = {};
  for (const e of events) (byPos[e.position_id] ??= []).push(revised.has(e.id) ? { ...e, corrected: true } : e);
  return db.prepare('SELECT * FROM positions WHERE portfolio_id = ? ORDER BY closed, entry_date DESC, id DESC').all(pid).map((p) => {
    const evs = byPos[p.id] || [];
    return { ...p, wallet: wallets[p.wallet_id] ?? null, events: evs, metrics: computePosition(p, evs, prices[p.currency]) };
  });
}

function positionFields(b) {
  const f = {
    wallet_id: num(b.wallet_id),
    strategy: text(b.strategy), protocol: text(b.protocol), chain: text(b.chain), currency: text(b.currency),
    entry_date: text(b.entry_date), exit_date: text(b.exit_date),
    deposit: num(b.deposit), expected_return: num(b.expected_return),
    comments: text(b.comments),
  };
  for (const k of ['entry_date', 'exit_date']) if (f[k] && !isDate(f[k])) throw new HttpError(400, `${k} must be YYYY-MM-DD`);
  if (f.deposit !== null && !(f.deposit >= 0)) throw new HttpError(400, 'deposit must be a non-negative number');
  return f;
}

const EVENT_TYPES = ['valuation', 'withdrawal', 'reward', 'reward_total', 'fee', 'deposit'];

function addEvent(positionId, { type, date, amount, note }) {
  if (!EVENT_TYPES.includes(type)) throw new HttpError(400, 'invalid event type');
  if (!isDate(date)) throw new HttpError(400, 'date must be YYYY-MM-DD');
  const a = Number(amount);
  if (!Number.isFinite(a) || a < 0) throw new HttpError(400, 'amount must be a non-negative number');
  return db.prepare("INSERT INTO events (position_id, type, date, amount, note, source) VALUES (?, ?, ?, ?, ?, 'manual')")
    .run(positionId, type, date, a, text(note)).lastInsertRowid;
}

// With `pid`, anything outside that portfolio is "not found": one portfolio can't read or change another's data.
const getPosition = (id, pid = null) => {
  const p = db.prepare('SELECT * FROM positions WHERE id = ?').get(id);
  if (!p || (pid !== null && p.portfolio_id !== pid)) throw new HttpError(404, 'position not found');
  return p;
};
const getWallet = (id, pid = null) => {
  const w = db.prepare('SELECT * FROM wallets WHERE id = ?').get(id);
  if (!w || (pid !== null && w.portfolio_id !== pid)) throw new HttpError(404, 'wallet not found');
  return w;
};
// A position's wallet must be in the same portfolio as the position.
const checkWalletFor = (walletId, pid) => { if (walletId !== null && walletId !== undefined) getWallet(walletId, pid); };

// ---------- portfolios ----------
// Adding portfolios is a Pro feature. Basic accounts keep every portfolio they already have (rename, switch, delete
// empty ones) but can't add one, by hand or by restoring a backup with more portfolios than they have.
const PRO_ONLY = 'Adding portfolios is a Pro feature. It will be released soon.';
const isPro = (req) => req.user?.plan === 'pro';
const portfolioRows = () => db.prepare(`SELECT p.id, p.name, p.created_at,
    (SELECT COUNT(*) FROM wallets w WHERE w.portfolio_id = p.id) wallets,
    (SELECT COUNT(*) FROM positions x WHERE x.portfolio_id = p.id) positions
  FROM portfolios p ORDER BY p.id`).all();

app.get('/api/portfolios', (req, res) => res.json({ current: req.pid, portfolios: portfolioRows() }));

app.post('/api/portfolios', (req, res) => {
  if (!isPro(req)) throw new HttpError(403, PRO_ONLY, 'pro_required');
  const name = text(req.body.name);
  if (!name) throw new HttpError(400, 'portfolio name is required');
  if (name.length > 60) throw new HttpError(400, 'portfolio name is too long (max 60)');
  try {
    const id = Number(db.prepare('INSERT INTO portfolios (name) VALUES (?)').run(name).lastInsertRowid);
    res.status(201).json(portfolioRows().find((p) => p.id === id));
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) throw new HttpError(409, 'a portfolio with that name already exists');
    throw e;
  }
});

app.put('/api/portfolios/:id', (req, res) => {
  const name = text(req.body.name);
  if (!name) throw new HttpError(400, 'portfolio name is required');
  if (!db.prepare('SELECT 1 FROM portfolios WHERE id = ?').get(req.params.id)) throw new HttpError(404, 'portfolio not found');
  try { db.prepare('UPDATE portfolios SET name = ? WHERE id = ?').run(name, req.params.id); }
  catch (e) { if (String(e.message).includes('UNIQUE')) throw new HttpError(409, 'a portfolio with that name already exists'); throw e; }
  res.json({ ok: true });
});

// Deleting is only allowed for an empty portfolio (and never the last one), so nothing is lost by accident.
app.delete('/api/portfolios/:id', (req, res) => {
  const p = portfolioRows().find((x) => x.id === Number(req.params.id));
  if (!p) throw new HttpError(404, 'portfolio not found');
  if (portfolioRows().length === 1) throw new HttpError(400, 'you need at least one portfolio');
  if (p.wallets || p.positions) throw new HttpError(400, `“${p.name}” still has ${p.wallets} wallet(s) and ${p.positions} position(s); remove or move them first`);
  db.prepare('DELETE FROM portfolios WHERE id = ?').run(p.id);
  res.json({ ok: true });
});

// ---------- meta ----------
app.get('/api/meta', (req, res) => {
  res.json({
    portfolio: portfolioRows().find((p) => p.id === req.pid),
    portfolios: portfolioRows(),
    plan: isPro(req) ? 'pro' : 'basic',
    chains: CHAINS,
    strategies: STRATEGIES,
    currencies: db.prepare('SELECT symbol FROM prices ORDER BY rowid').all().map((r) => r.symbol),
    wallets: db.prepare('SELECT * FROM wallets WHERE portfolio_id = ? ORDER BY name').all(req.pid),
    protocols: db.prepare('SELECT DISTINCT protocol FROM positions WHERE protocol IS NOT NULL AND portfolio_id = ? ORDER BY protocol').all(req.pid).map((r) => r.protocol),
    priceRefreshHours: PRICE_REFRESH_HOURS,
  });
});

// ---------- positions ----------
app.get('/api/positions', (req, res) => res.json(loadPositions(req.pid)));

app.post('/api/positions', (req, res) => {
  const f = positionFields(req.body);
  checkWalletFor(f.wallet_id, req.pid);
  const id = db.prepare(`INSERT INTO positions (portfolio_id, wallet_id, strategy, protocol, chain, currency, entry_date, exit_date, deposit, expected_return, comments)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(req.pid, f.wallet_id, f.strategy, f.protocol, f.chain, f.currency, f.entry_date, f.exit_date, f.deposit, f.expected_return, f.comments).lastInsertRowid;
  const cv = num(req.body.current_value);
  const vd = text(req.body.valuation_date) || f.entry_date || today();
  if (cv !== null) addEvent(id, { type: 'valuation', date: vd, amount: cv });
  res.status(201).json({ id: Number(id) });
});

app.put('/api/positions/:id', (req, res) => {
  const p = getPosition(req.params.id, req.pid);
  const f = positionFields({ ...p, ...req.body });
  checkWalletFor(f.wallet_id, req.pid);
  db.prepare(`UPDATE positions SET wallet_id=?, strategy=?, protocol=?, chain=?, currency=?, entry_date=?, exit_date=?, deposit=?, expected_return=?, comments=? WHERE id=?`)
    .run(f.wallet_id, f.strategy, f.protocol, f.chain, f.currency, f.entry_date, f.exit_date, f.deposit, f.expected_return, f.comments, p.id);
  res.json({ ok: true });
});

app.delete('/api/positions/:id', (req, res) => {
  db.prepare('DELETE FROM positions WHERE id = ?').run(getPosition(req.params.id, req.pid).id);
  res.json({ ok: true });
});

app.get('/api/positions/:id/series', (req, res) => {
  const p = getPosition(req.params.id, req.pid);
  res.json(positionSeries(p, db.prepare('SELECT * FROM events WHERE position_id = ?').all(p.id)));
});

app.post('/api/positions/:id/events', (req, res) => {
  const p = getPosition(req.params.id, req.pid);
  res.status(201).json({ id: Number(addEvent(p.id, req.body)) });
});

// ---------- corrections ----------
// Entries are edited in place (no delete-and-recreate), and every change is kept in event_revisions with
// the values before and after, so a correction can be reviewed and undone. Calculations always read the
// current events, so a corrected amount flows through P/L, returns and charts immediately.
const getEvent = (id, pid) => {
  const e = db.prepare('SELECT * FROM events WHERE id = ?').get(id);
  if (!e) throw new HttpError(404, 'entry not found');
  getPosition(e.position_id, pid);
  return e;
};
const snapshotOf = (e) => ({ id: e.id, type: e.type, date: e.date, amount: e.amount, note: e.note, source: e.source });
const logRevision = (e, action, before, after, reason) => db.prepare('INSERT INTO event_revisions (event_id, position_id, action, before, after, reason) VALUES (?, ?, ?, ?, ?, ?)')
  .run(e.id, e.position_id, action, before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null, text(reason));

function updateEvent(e, b, action = 'update') {
  const next = { ...e,
    type: b.type ?? e.type,
    date: b.date ?? e.date,
    amount: b.amount === undefined ? e.amount : Number(b.amount),
    note: b.note === undefined ? e.note : text(b.note) };
  if (!EVENT_TYPES.includes(next.type)) throw new HttpError(400, 'invalid event type');
  // Only swaps within the same family are allowed: a correction mustn't turn a fee into a valuation.
  const family = (t) => (t === 'reward' || t === 'reward_total' ? 'reward' : t);
  if (family(next.type) !== family(e.type)) throw new HttpError(400, `can't change a ${e.type} entry into ${next.type}`);
  if (!isDate(next.date)) throw new HttpError(400, 'date must be YYYY-MM-DD');
  if (!Number.isFinite(next.amount) || next.amount < 0) throw new HttpError(400, 'amount must be a non-negative number');
  const before = snapshotOf(e), after = snapshotOf(next);
  if (JSON.stringify(before) === JSON.stringify(after)) return { changed: false };
  db.exec('BEGIN');
  try {
    db.prepare('UPDATE events SET type = ?, date = ?, amount = ?, note = ? WHERE id = ?').run(next.type, next.date, next.amount, next.note, e.id);
    logRevision(e, action, before, after, b.reason);
    db.exec('COMMIT');
  } catch (err) { db.exec('ROLLBACK'); throw err; }
  return { changed: true, before, after };
}

app.put('/api/events/:id', (req, res) => res.json(updateEvent(getEvent(req.params.id, req.pid), req.body)));

app.delete('/api/events/:id', (req, res) => {
  const e = getEvent(req.params.id, req.pid);
  db.exec('BEGIN');
  try {
    logRevision(e, 'delete', snapshotOf(e), null, req.query.reason || req.body?.reason);
    db.prepare('DELETE FROM events WHERE id = ?').run(e.id);
    db.exec('COMMIT');
  } catch (err) { db.exec('ROLLBACK'); throw err; }
  res.json({ ok: true });
});

app.get('/api/positions/:id/revisions', (req, res) => {
  const p = getPosition(req.params.id, req.pid);
  res.json(db.prepare('SELECT * FROM event_revisions WHERE position_id = ? ORDER BY id DESC').all(p.id)
    .map((r) => ({ ...r, before: r.before ? JSON.parse(r.before) : null, after: r.after ? JSON.parse(r.after) : null })));
});

// Undo a change: put the entry back the way it was before that revision (re-creating it if it was deleted).
app.post('/api/revisions/:id/restore', (req, res) => {
  const r = db.prepare('SELECT * FROM event_revisions WHERE id = ?').get(req.params.id);
  if (!r?.before) throw new HttpError(404, 'nothing to restore');
  const p = getPosition(r.position_id, req.pid);
  const before = JSON.parse(r.before);
  const current = db.prepare('SELECT * FROM events WHERE id = ?').get(r.event_id);
  if (current) return res.json(updateEvent(current, { ...before, reason: `restored revision #${r.id}` }, 'restore'));
  db.exec('BEGIN');
  try {
    db.prepare('INSERT INTO events (id, position_id, type, date, amount, note, source) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(before.id, p.id, before.type, before.date, before.amount, before.note, before.source || 'manual');
    logRevision({ id: before.id, position_id: p.id }, 'restore', null, before, `restored revision #${r.id}`);
    db.exec('COMMIT');
  } catch (err) { db.exec('ROLLBACK'); throw err; }
  res.json({ changed: true, restored: before });
});

// Close = final valuation at the exit date (exit proceeds) + mark closed. Mirrors sheet column X + G.
app.post('/api/positions/:id/close', (req, res) => {
  const p = getPosition(req.params.id, req.pid);
  const { exit_date, exit_value } = req.body;
  if (!isDate(exit_date)) throw new HttpError(400, 'exit_date must be YYYY-MM-DD');
  if (p.entry_date && exit_date < p.entry_date) throw new HttpError(400, 'exit date is before entry date');
  if (num(exit_value) !== null) addEvent(p.id, { type: 'valuation', date: exit_date, amount: exit_value, note: 'Exit proceeds' });
  db.prepare('UPDATE positions SET closed = 1, exit_date = ? WHERE id = ?').run(exit_date, p.id);
  res.json({ ok: true });
});

app.post('/api/positions/:id/reopen', (req, res) => {
  db.prepare('UPDATE positions SET closed = 0, exit_date = NULL WHERE id = ?').run(getPosition(req.params.id, req.pid).id);
  res.json({ ok: true });
});

// ---------- dashboard ----------
app.get('/api/dashboard', (req, res) => {
  const { wallet, currency, status } = req.query;
  let rows = loadPositions(req.pid);
  if (wallet === 'none') rows = rows.filter((r) => !r.wallet_id);
  else if (wallet) rows = rows.filter((r) => String(r.wallet_id) === wallet);
  if (currency) rows = rows.filter((r) => r.currency === currency);
  if (status === 'open') rows = rows.filter((r) => r.metrics.status === 'Open');
  if (status === 'closed') rows = rows.filter((r) => r.metrics.status === 'Closed');

  const counted = rows.filter((r) => ['Open', 'Closed'].includes(r.metrics.status));
  const priced = counted.filter((r) => r.metrics.usdPrice);
  const sum = (arr, f) => arr.reduce((s, r) => s + (f(r) || 0), 0);
  const open = priced.filter((r) => r.metrics.status === 'Open');
  const closedRows = priced.filter((r) => r.metrics.status === 'Closed');

  const kpis = {
    positions: rows.length,
    open: counted.filter((r) => r.metrics.status === 'Open').length,
    closed: counted.filter((r) => r.metrics.status === 'Closed').length,
    incomplete: rows.length - counted.length,
    unpriced: counted.length - priced.length,
    investedOpenUsd: sum(open, (r) => r.metrics.depositUsd),
    valueOpenUsd: sum(open, (r) => r.metrics.valueUsd),
    pnlOpenUsd: sum(open, (r) => r.metrics.pnlUsd),
    pnlClosedUsd: sum(closedRows, (r) => r.metrics.pnlUsd),
    withdrawalsUsd: sum(priced, (r) => r.metrics.withdrawals * r.metrics.usdPrice),
    rewardsUsd: sum(priced, (r) => r.metrics.rewards * r.metrics.usdPrice),
    depositedUsd: sum(priced, (r) => r.metrics.depositUsd),
  };
  kpis.pnlUsd = kpis.pnlOpenUsd + kpis.pnlClosedUsd;
  kpis.totalReturn = kpis.depositedUsd ? kpis.pnlUsd / kpis.depositedUsd : null;
  // Deposit-weighted simple annualized return, matching the sheet's per-row definition.
  // Only positions held long enough for an annual figure to mean something (see MIN_DAYS_FOR_ANNUALIZED).
  const w = priced.filter((r) => r.metrics.annualized !== null && r.metrics.annualizedReliable);
  kpis.weightedApr = sum(w, (r) => r.metrics.depositUsd) ? sum(w, (r) => r.metrics.annualized * r.metrics.depositUsd) / sum(w, (r) => r.metrics.depositUsd) : null;

  const group = (key) => {
    const g = {};
    for (const r of priced) {
      const k = r[key] || '—';
      const o = (g[k] ??= { name: k, deposit: 0, value: 0, pnl: 0, count: 0 });
      o.deposit += r.metrics.depositUsd; o.value += r.metrics.valueUsd || 0; o.pnl += r.metrics.pnlUsd; o.count++;
    }
    return Object.values(g).map((o) => ({ ...o, ret: o.deposit ? o.pnl / o.deposit : null })).sort((a, b) => b.deposit - a.deposit);
  };

  // Strategy × Chain and Strategy × Venue matrices. Venue = protocol without its sub-label
  // ("Lighter · LLP" → "Lighter"), so exchanges show by name rather than by settlement chain.
  const venueOf = (r) => { const v = (r.protocol || '—').split(' · ')[0]; return v.startsWith('Wallet') ? 'Wallet' : v; };
  const buildMatrix = (colOf) => {
    const m = {};
    for (const r of priced) {
      const cell = ((m[r.strategy] ??= {})[colOf(r) || '—'] ??= { deposit: 0, pnl: 0, value: 0, count: 0 });
      cell.deposit += r.metrics.depositUsd; cell.pnl += r.metrics.pnlUsd; cell.value += r.metrics.valueUsd || 0; cell.count++;
    }
    return m;
  };

  res.json({
    kpis,
    series: portfolioSeries(counted),
    byStrategy: group('strategy'),
    byChain: group('chain'),
    byProtocol: group('protocol'),
    byWallet: group('wallet'),
    matrix: buildMatrix((r) => r.chain),
    matrixByVenue: buildMatrix(venueOf),
    currencySummary: summarizeByCurrency(rows),
    positions: rows.map(({ events, ...r }) => r),
  });
});

// ---------- wallets ----------
// Wallets are labels that positions are assigned to. The address is optional and only shown for reference:
// nothing is ever read from it.
const isEvmAddress = (a) => /^0x[0-9a-fA-F]{40}$/.test(a);
const isSolanaAddress = (a) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a);

app.get('/api/wallets', (req, res) => {
  const wallets = db.prepare('SELECT * FROM wallets WHERE portfolio_id = ? ORDER BY name').all(req.pid);
  const count = db.prepare('SELECT COUNT(*) n FROM positions WHERE wallet_id = ?');
  res.json(wallets.map(({ key_ref, track_from, ...w }) => ({ ...w, positions: count.get(w.id).n })));
});

app.post('/api/wallets', (req, res) => {
  const name = text(req.body.name);
  const address = text(req.body.address);
  if (!name) throw new HttpError(400, 'wallet name is required');
  let kind = 'manual';
  if (address) {
    if (isEvmAddress(address)) kind = 'evm';
    else if (isSolanaAddress(address)) kind = 'solana';
    else throw new HttpError(400, 'address is neither a valid EVM (0x…) nor Solana address');
    // The same address may be used in several portfolios (each keeps its own positions); within one
    // portfolio it's added once.
    const existing = db.prepare('SELECT * FROM wallets WHERE lower(address) = lower(?) AND portfolio_id = ?').get(address, req.pid);
    if (existing) return res.json(existing);
  }
  try {
    const id = db.prepare('INSERT INTO wallets (portfolio_id, name, address, kind, source) VALUES (?, ?, ?, ?, ?)').run(req.pid, name, address, kind, address ? 'address' : 'manual').lastInsertRowid;
    res.status(201).json(db.prepare('SELECT * FROM wallets WHERE id = ?').get(id));
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) throw new HttpError(409, 'a wallet with that name already exists in this portfolio');
    throw e;
  }
});

app.put('/api/wallets/:id', (req, res) => {
  const w = getWallet(req.params.id, req.pid);
  const name = req.body.name === undefined ? w.name : text(req.body.name);
  if (!name) throw new HttpError(400, 'wallet name is required');
  try { db.prepare('UPDATE wallets SET name = ? WHERE id = ?').run(name, w.id); }
  catch (e) { if (String(e.message).includes('UNIQUE')) throw new HttpError(409, 'a wallet with that name already exists in this portfolio'); throw e; }
  res.json({ ok: true });
});

app.delete('/api/wallets/:id', (req, res) => {
  db.prepare('DELETE FROM wallets WHERE id = ?').run(getWallet(req.params.id, req.pid).id);
  res.json({ ok: true });
});

// ---------- prices ----------
app.get('/api/prices', wrap(async (req, res) => {
  // Fill in currencies that have no price yet (new account, newly added currency); after 6 s show what there is.
  await Promise.race([fillMissingPrices(req.user.id), new Promise((r) => setTimeout(r, 6_000).unref())]);
  res.json(db.prepare('SELECT * FROM prices ORDER BY rowid').all());
}));

app.post('/api/prices', (req, res) => {
  const symbol = text(req.body.symbol);
  if (!symbol) throw new HttpError(400, 'symbol is required');
  db.prepare('INSERT OR IGNORE INTO prices (symbol, coingecko_id) VALUES (?, ?)').run(symbol, text(req.body.coingecko_id));
  res.status(201).json({ ok: true });
});

app.put('/api/prices/:symbol', (req, res) => {
  const price = num(req.body.usd_price);
  if (price !== null && !(price > 0)) throw new HttpError(400, 'price must be positive');
  const date = text(req.body.price_date) || (price !== null ? today() : null);
  db.prepare('UPDATE prices SET usd_price = ?, price_date = ?, coingecko_id = ? WHERE symbol = ?')
    .run(price, date, text(req.body.coingecko_id), req.params.symbol);
  res.json({ ok: true });
});

app.delete('/api/prices/:symbol', (req, res) => {
  db.prepare('DELETE FROM prices WHERE symbol = ?').run(req.params.symbol);
  res.json({ ok: true });
});

// Each customer has their own currency list (and can type prices by hand); market prices are fetched once
// for all of them and written into each customer's list.
// With onlyMissing, only currencies without a price are filled, so prices typed by hand stay as they are.
async function refreshPrices(userIds, { onlyMissing = false } = {}) {
  const sql = `SELECT * FROM prices${onlyMissing ? ' WHERE usd_price IS NULL' : ''}`;
  const lists = userIds.map((id) => ({ t: tenants.get(id) })).map((x) => ({ ...x, rows: x.t.prepare(sql).all() }));
  const ids = [...new Set(lists.flatMap((x) => x.rows.map((r) => r.coingecko_id).filter(Boolean)))];
  const { data, eurUsd } = await fetchCoingeckoPrices(ids);
  const d = today();
  let updated = 0, total = 0;
  for (const { t, rows } of lists) {
    const upd = t.prepare('UPDATE prices SET usd_price = ?, price_date = ? WHERE symbol = ?');
    for (const r of rows) {
      total++;
      const p = r.symbol === 'USD' ? 1 : r.symbol === 'EUR' ? eurUsd : data[r.coingecko_id]?.usd;
      if (p > 0) { upd.run(p, d, r.symbol); updated++; }
    }
  }
  return { updated, total, customers: lists.length };
}
// Market prices for a customer's currencies that have a CoinGecko id (or are EUR) but no price yet. Runs when a
// tracker is created and when the Prices page loads, unless the price refresh is off. Never throws. After CoinGecko
// fails, waits 2 minutes before asking again, so a page load doesn't wait on an outage every time.
const filling = new Map(); // user id → the fill in progress
let priceFillFailedAt = 0;
function fillMissingPrices(userId) {
  if (!(PRICE_REFRESH_HOURS > 0) || Date.now() - priceFillFailedAt < 120_000) return Promise.resolve();
  if (filling.has(userId)) return filling.get(userId);
  const missing = tenants.get(userId).prepare(
    "SELECT 1 FROM prices WHERE usd_price IS NULL AND (coingecko_id IS NOT NULL OR symbol = 'EUR') LIMIT 1").get();
  if (!missing) return Promise.resolve();
  const p = refreshPrices([userId], { onlyMissing: true })
    .catch((e) => { priceFillFailedAt = Date.now(); console.warn(`price fill failed: ${e.message}`); })
    .finally(() => filling.delete(userId));
  filling.set(userId, p);
  return p;
}

app.post('/api/prices/refresh', wrap(async (req, res) => {
  const { updated, total } = await refreshPrices([req.user.id]);
  res.json({ updated, total });
}));

// Background price refresh for every customer, so USD figures stay current without clicking.
// Positions are never touched.
if (PRICE_REFRESH_HOURS > 0) {
  const autoRefresh = () => refreshPrices(tenants.ids())
    .then((r) => console.log(`price refresh: ${r.updated} of ${r.total} updated across ${r.customers} customer(s)`))
    .catch((e) => console.warn(`price refresh failed: ${e.message}`));
  setTimeout(autoRefresh, 60_000).unref();
  setInterval(autoRefresh, PRICE_REFRESH_HOURS * 3_600_000).unref();
}

// ---------- backup ----------
// Full backup of the signed-in customer's tracker, every portfolio (version 2 adds portfolios and correction
// history; version 1 files still import). Restoring replaces only that customer's own data.
app.get('/api/export', (_req, res) => {
  res.set('Content-Disposition', `attachment; filename="defi-tracker-${today()}.json"`);
  res.json({
    version: 2,
    exportedAt: new Date().toISOString(),
    portfolios: db.prepare('SELECT * FROM portfolios').all(),
    event_revisions: db.prepare('SELECT * FROM event_revisions').all(),
    wallets: db.prepare('SELECT * FROM wallets').all(),
    positions: db.prepare('SELECT * FROM positions').all(),
    events: db.prepare('SELECT * FROM events').all(),
    prices: db.prepare('SELECT * FROM prices').all(),
  });
});

const csvCell = (v) => (v === null || v === undefined ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
app.get('/api/export.csv', (req, res) => {
  const cols = ['Wallet', 'Strategy', 'Protocol', 'Chain', 'Currency', 'Entry Date', 'Exit Date', 'Valuation Date', 'Deposit', 'Current Value', 'Distributed Rewards', 'Additional Fees', 'Expected Annual Return', 'Profit / Loss', 'Total Return', 'Annualized Return', 'Duration (Days)', 'Status', 'Comments', 'USD Price', 'Profit / Loss USD', 'USD Price Date', 'Withdrawal'];
  const lines = [cols.join(',')];
  for (const p of loadPositions(req.pid)) {
    const m = p.metrics;
    lines.push([p.wallet, p.strategy, p.protocol, p.chain, p.currency, p.entry_date, p.exit_date, m.valuationDate, p.deposit, m.currentValue, m.rewards, m.fees, p.expected_return, m.pnl, m.totalReturn, m.annualized, m.duration, m.status, p.comments, m.usdPrice, m.pnlUsd, m.usdPriceDate, m.withdrawals].map(csvCell).join(','));
  }
  res.set('Content-Type', 'text/csv').set('Content-Disposition', `attachment; filename="defi-positions-${today()}.csv"`).send(lines.join('\n'));
});

app.post('/api/import', (req, res) => {
  const b = req.body;
  if (![1, 2].includes(b?.version) || !Array.isArray(b.positions)) throw new HttpError(400, 'not a BitBlock DeFi Tracker export file');
  const incoming = Array.isArray(b.portfolios) && b.portfolios.length ? b.portfolios.length : 1;
  const have = db.prepare('SELECT COUNT(*) n FROM portfolios').get().n;
  if (!isPro(req) && incoming > Math.max(have, 1)) {
    throw new HttpError(403, `This backup has ${incoming} portfolios and your account has ${have}. ${PRO_ONLY}`, 'pro_required');
  }
  db.exec('BEGIN');
  try {
    db.exec('DELETE FROM dex_accounts; DELETE FROM suggestions; DELETE FROM event_revisions; DELETE FROM events; DELETE FROM positions; DELETE FROM debank_snapshots; DELETE FROM wallets; DELETE FROM portfolios;');
    const ins = (table, rows) => {
      const allowed = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
      for (const r of rows || []) {
        const keys = Object.keys(r).filter((k) => allowed.has(k));
        db.prepare(`INSERT OR REPLACE INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...keys.map((k) => r[k]));
      }
    };
    // Version 1 backups predate portfolios: everything goes into one "Main portfolio".
    ins('portfolios', b.portfolios?.length ? b.portfolios : [{ id: 1, name: 'Main portfolio' }]);
    const pid1 = db.prepare('SELECT MIN(id) id FROM portfolios').get().id;
    ins('wallets', (b.wallets || []).map((w) => ({ portfolio_id: pid1, ...w })));
    ins('positions', (b.positions || []).map((x) => ({ portfolio_id: (b.wallets || []).find((w) => w.id === x.wallet_id)?.portfolio_id ?? pid1, ...x })));
    ins('events', b.events); ins('prices', b.prices); ins('event_revisions', b.event_revisions);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw new HttpError(400, `import failed: ${e.message}`); }
  res.json({ ok: true, positions: b.positions.length });
});

// ---------- errors ----------
app.use('/api', (_req, res) => res.status(404).json({ error: 'not found' }));
// Internal errors are logged here and not shown to the browser.
app.use((err, _req, res, _next) => {
  const status = err.status || err.statusCode || 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ error: status >= 500 ? 'Something went wrong on the server.' : err.message, ...(err instanceof HttpError && err.code ? { code: err.code } : {}) });
});

// The address people use, for the startup log: PUBLIC_URL if set (e.g. your own domain), the app's fly.dev address on
// Fly.io (Fly sets FLY_APP_NAME), otherwise this computer.
function siteAddress() {
  const url = (process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
  if (/^https?:\/\/[^\s/]+$/.test(url)) return url;
  if (url) console.warn(`PUBLIC_URL "${url}" is not a site address like https://tracker.example.com; ignoring it.`);
  if (/^[a-z0-9-]+$/.test(process.env.FLY_APP_NAME || '')) return `https://${process.env.FLY_APP_NAME}.fly.dev`;
  return `http://localhost:${process.env.PUBLIC_PORT || PORT}`;
}

app.listen(PORT, () => {
  const users = accounts.db.prepare('SELECT COUNT(*) n FROM users').get().n;
  const site = siteAddress();
  console.log(`BitBlock DeFi Tracker is running: open ${site} (${users} customer account(s); price refresh: ${PRICE_REFRESH_HOURS ? `every ${PRICE_REFRESH_HOURS}h` : 'off'})`);
  console.log(`Back office (keep this address private): ${site}/${ADMIN_PATH}/`);
  if (!accounts.admin().password_hash) console.log(`First sign-in to the back office: enter the username "${adminAccount.username}" and choose your password there.`);
});
