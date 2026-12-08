// The owner's back office: customer accounts, sign-in activity and usage. It shows how much each customer
// uses the tracker (counts), never their entries or amounts; customers' trackers stay private.
import express from 'express';
import { HttpError, wrap } from './http.js';
import { requireAdmin, publicUser } from './auth.js';
import { temporaryPassword, ACTIVITY_RETENTION_DAYS } from './accounts.js';

export function adminRoutes(app, { accounts, tenants }) {
  const r = express.Router();
  r.use(requireAdmin);
  app.use('/api/admin', r);
  const a = accounts.db;
  const who = (req) => ({ ip: req.ip || null, userAgent: req.get('user-agent') || null, by: req.user.username });

  // Usage of one customer's tracker, plus what they track (strategies, chains…) added to the shared tallies.
  function usage(userId, tallies) {
    if (!tenants.exists(userId)) return null;
    const t = tenants.get(userId);
    const u = t.prepare(`SELECT (SELECT COUNT(*) FROM portfolios) portfolios, (SELECT COUNT(*) FROM wallets) wallets,
        (SELECT COUNT(*) FROM positions) positions, (SELECT COUNT(*) FROM positions WHERE closed = 1) closed,
        (SELECT COUNT(*) FROM events) entries, (SELECT MAX(date) FROM events) lastEntryDate`).get();
    for (const p of t.prepare('SELECT strategy, chain, protocol, currency FROM positions').all()) {
      for (const field of ['strategy', 'chain', 'protocol', 'currency']) {
        const name = typeof p[field] === 'string' ? p[field].trim() : '';
        if (!name) continue;
        const key = name.toLowerCase();
        const e = (tallies[field][key] ??= { name, positions: 0, customers: new Set() });
        e.positions++; e.customers.add(userId);
      }
    }
    // The database's own size (pages in use), not the files on disk, which include a not-yet-merged write log.
    const sizeBytes = t.prepare('SELECT page_count * page_size n FROM pragma_page_count(), pragma_page_size()').get().n;
    return { ...u, open: u.positions - u.closed, sizeBytes };
  }
  const top = (m, n = 10) => Object.values(m).map((e) => ({ name: e.name, positions: e.positions, customers: e.customers.size }))
    .sort((x, y) => y.customers - x.customers || y.positions - x.positions).slice(0, n);

  r.get('/overview', (_req, res) => {
    const users = a.prepare('SELECT * FROM users ORDER BY created_at, id').all();
    const sessions = Object.fromEntries(a.prepare("SELECT user_id, COUNT(*) n FROM sessions WHERE expires_at > datetime('now') GROUP BY user_id").all().map((x) => [x.user_id, x.n]));
    const lastSignin = Object.fromEntries(a.prepare(`SELECT user_id, ip, user_agent, at FROM activity WHERE id IN
        (SELECT MAX(id) FROM activity WHERE kind IN ('signin', 'signup') AND user_id IS NOT NULL GROUP BY user_id)`).all().map((x) => [x.user_id, x]));
    const failed30 = Object.fromEntries(a.prepare("SELECT user_id, COUNT(*) n FROM activity WHERE kind = 'failed' AND user_id IS NOT NULL AND at > datetime('now', '-30 days') GROUP BY user_id").all().map((x) => [x.user_id, x.n]));
    const tallies = { strategy: {}, chain: {}, protocol: {}, currency: {} };
    const customers = users.map((u) => ({
      ...publicUser(u),
      status: u.status,
      createdBy: u.created_by,
      lastLoginAt: u.last_login_at,
      lastSeenAt: u.last_seen_at,
      logins: u.login_count,
      failedLogins30d: failed30[u.id] || 0,
      activeSessions: sessions[u.id] || 0,
      lastIp: lastSignin[u.id]?.ip ?? null,
      lastUserAgent: lastSignin[u.id]?.user_agent ?? null,
      usage: usage(u.id, tallies),
    }));
    const count = (sql, ...args) => a.prepare(sql).get(...args).n;
    const onlyCustomers = customers.filter((c) => c.role === 'customer');
    const sumUsage = (k) => customers.reduce((s, c) => s + (c.usage?.[k] || 0), 0);
    const kpis = {
      customers: onlyCustomers.length,
      disabled: onlyCustomers.filter((c) => c.status === 'disabled').length,
      admins: customers.length - onlyCustomers.length,
      active7d: count("SELECT COUNT(*) n FROM users WHERE last_seen_at > datetime('now', '-7 days')"),
      active30d: count("SELECT COUNT(*) n FROM users WHERE last_seen_at > datetime('now', '-30 days')"),
      new30d: count("SELECT COUNT(*) n FROM users WHERE created_at > datetime('now', '-30 days')"),
      signins30d: count("SELECT COUNT(*) n FROM activity WHERE kind = 'signin' AND at > datetime('now', '-30 days')"),
      failed24h: count("SELECT COUNT(*) n FROM activity WHERE kind = 'failed' AND at > datetime('now', '-1 day')"),
      positions: sumUsage('positions'),
      openPositions: sumUsage('open'),
      wallets: sumUsage('wallets'),
      entries: sumUsage('entries'),
      storageBytes: customers.reduce((s, c) => s + (c.usage?.sizeBytes || 0), 0),
    };
    // Sign-ups, sign-ins and failed sign-ins per day for the last 30 days.
    const daily = {};
    for (let i = 29; i >= 0; i--) daily[new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10)] = { signup: 0, signin: 0, failed: 0 };
    for (const x of a.prepare("SELECT date(at) d, kind, COUNT(*) n FROM activity WHERE kind IN ('signup', 'signin', 'failed') AND at > datetime('now', '-30 days') GROUP BY d, kind").all()) {
      if (daily[x.d]) daily[x.d][x.kind] = x.n;
    }
    res.json({
      kpis,
      customers,
      daily: Object.entries(daily).map(([date, v]) => ({ date, ...v })),
      insights: { strategies: top(tallies.strategy), chains: top(tallies.chain), protocols: top(tallies.protocol), currencies: top(tallies.currency) },
      activity: a.prepare('SELECT id, at, username, kind, ip, user_agent, by_user FROM activity ORDER BY id DESC LIMIT 150').all(),
      settings: { signupOpen: accounts.getSetting('signup', process.env.SIGNUP === 'closed' ? 'closed' : 'open') === 'open' },
      activityRetentionDays: ACTIVITY_RETENTION_DAYS,
    });
  });

  const target = (req, { notSelf } = {}) => {
    const u = accounts.userById(Number(req.params.id));
    if (!u) throw new HttpError(404, 'account not found');
    if (notSelf && u.id === req.user.id) throw new HttpError(400, notSelf);
    return u;
  };

  // New account with a one-time password; the customer chooses their own at first sign-in.
  r.post('/customers', wrap(async (req, res) => {
    const role = req.body?.role === 'admin' ? 'admin' : 'customer';
    const password = temporaryPassword();
    const user = await accounts.createUser({ username: req.body?.username, password, role, createdBy: 'admin', mustChange: true });
    tenants.get(user.id);
    accounts.log('created', { user, ...who(req) });
    res.status(201).json({ user: publicUser(user), temporaryPassword: password });
  }));

  r.post('/customers/:id/reset-password', wrap(async (req, res) => {
    const u = target(req, { notSelf: 'Use “Change password” for your own account.' });
    const password = temporaryPassword();
    await accounts.setPassword(u.id, password, { mustChange: true });
    accounts.endAllSessions(u.id);
    accounts.log('password_reset', { user: u, ...who(req) });
    res.json({ temporaryPassword: password });
  }));

  r.post('/customers/:id/disable', (req, res) => {
    const u = target(req, { notSelf: 'You can’t disable your own account.' });
    a.prepare("UPDATE users SET status = 'disabled' WHERE id = ?").run(u.id);
    accounts.endAllSessions(u.id);
    accounts.log('disabled', { user: u, ...who(req) });
    res.json({ ok: true });
  });

  r.post('/customers/:id/enable', (req, res) => {
    const u = target(req);
    a.prepare("UPDATE users SET status = 'active' WHERE id = ?").run(u.id);
    accounts.log('enabled', { user: u, ...who(req) });
    res.json({ ok: true });
  });

  r.post('/customers/:id/sign-out', (req, res) => {
    const u = target(req);
    const n = accounts.endAllSessions(u.id, u.id === req.user.id ? req.user.session : null);
    accounts.log('signed_out', { user: u, ...who(req) });
    res.json({ ok: true, sessions: n });
  });

  // Deletes the account and its whole tracker. The username must be typed to confirm.
  r.delete('/customers/:id', (req, res) => {
    const u = target(req, { notSelf: 'You can’t delete your own account.' });
    if (req.body?.confirm !== u.username) throw new HttpError(400, `Type the username “${u.username}” to confirm.`);
    accounts.log('deleted', { user: u, ...who(req) });
    tenants.remove(u.id);
    a.prepare('DELETE FROM users WHERE id = ?').run(u.id);
    res.json({ ok: true });
  });

  r.put('/settings', (req, res) => {
    if (typeof req.body?.signupOpen === 'boolean') accounts.setSetting('signup', req.body.signupOpen ? 'open' : 'closed');
    res.json({ ok: true });
  });
}
