// The back office: where the admin manages customer accounts and sees how the tracker is used. It lives on a
// hidden address (/<ADMIN_PATH>/), has its own sign-in for the one admin account and its own cookie, which the
// browser only sends to that address. The admin has no tracker; customers can't sign in here, and the admin
// can't sign in on the customer pages.
//
// It shows counts and sign-in details, never a customer's amounts or entries.
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { HttpError, wrap } from './http.js';
import { readCookie, sameOriginOnly } from './auth.js';
import { temporaryPassword, ACTIVITY_RETENTION_DAYS, ADMIN_SESSION_HOURS } from './accounts.js';

const COOKIE = 'bb_admin';
const MAX_FAILS_PER_IP = 5;  // wrong admin passwords per IP address in 15 minutes
const MAX_FAILS_ALL = 12;    // wrong admin passwords from anywhere in 15 minutes

// Browser, operating system and kind of device, from the browser's user-agent text.
export function parseDevice(ua) {
  if (!ua) return { browser: 'Unknown', os: 'Unknown', type: 'Unknown' };
  const script = /curl|node|python|axios|Go-http|okhttp|wget|bot|spider/i.test(ua);
  const browser = script ? 'Script or bot' : /Edg\//.test(ua) ? 'Edge' : /OPR\/|Opera/.test(ua) ? 'Opera' : /Firefox\/|FxiOS/.test(ua) ? 'Firefox'
    : /SamsungBrowser/.test(ua) ? 'Samsung Internet' : /Chrome\/|CriOS/.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Other';
  const os = /iPhone|iPod/.test(ua) ? 'iOS' : /iPad/.test(ua) ? 'iPadOS' : /Android/.test(ua) ? 'Android' : /Mac OS X|Macintosh/.test(ua) ? 'macOS'
    : /Windows/.test(ua) ? 'Windows' : /CrOS/.test(ua) ? 'ChromeOS' : /Linux/.test(ua) ? 'Linux' : 'Other';
  const type = script ? 'Script or bot' : /iPad|Tablet/.test(ua) || (/Android/.test(ua) && !/Mobile/.test(ua)) ? 'Tablet'
    : /Mobi|iPhone|Android/.test(ua) ? 'Mobile' : 'Desktop';
  return { browser, os, type };
}
const deviceLabel = (ua) => { const d = parseDevice(ua); return ua ? `${d.browser} · ${d.os} · ${d.type}` : 'Unknown device'; };

export function backofficeRoutes(app, { accounts, tenants, adminPath, legacyDb, staticDir }) {
  const base = `/${adminPath}`;
  const r = express.Router();
  app.use(base, r);
  const a = accounts.db;

  r.use((_req, res, next) => { res.set('X-Robots-Tag', 'noindex, nofollow'); next(); });
  r.use(express.static(staticDir, { setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache') }));

  // ---------- sign-in ----------
  const cookieOptions = (req) => ({ httpOnly: true, sameSite: 'strict', secure: req.secure, path: base });
  const setCookie = (req, res, token) => res.cookie(COOKIE, token, { ...cookieOptions(req), maxAge: ADMIN_SESSION_HOURS * 3_600_000 });
  const who = (req) => ({ ip: req.ip || null, userAgent: req.get('user-agent') || null });
  const adminView = (x) => ({ username: x.username, lastLoginAt: x.last_login_at, logins: x.login_count, passwordSetAt: x.password_set_at });

  r.use('/api', sameOriginOnly);
  r.get('/api/session', (req, res) => {
    const s = accounts.adminSession(readCookie(req, COOKIE));
    res.json({ admin: s ? adminView(s) : null });
  });

  // Step 1 of signing in: the username. Answers whether to ask for the password or, on the admin's very first
  // sign-in, to choose one. Any other username is asked for a password too, so this reveals nothing else.
  r.post('/api/start', (req, res) => {
    const first = accounts.isAdminName(req.body?.username) && !accounts.admin().password_hash;
    res.json({ next: first ? 'choose-password' : 'password' });
  });

  // The admin's first sign-in: the password chosen here is saved and from then on needed to sign in.
  r.post('/api/setup', wrap(async (req, res) => {
    const { username, password } = req.body || {};
    if (!accounts.isAdminName(username)) throw new HttpError(400, 'Wrong username.');
    if (!(await accounts.claimAdminPassword(password))) throw new HttpError(409, 'A password is already set. Sign in with it.');
    accounts.logAdmin('admin_password_set', who(req));
    accounts.logAdmin('admin_signin', who(req));
    setCookie(req, res, accounts.createAdminSession(who(req)));
    res.status(201).json({ admin: adminView(accounts.admin()) });
  }));

  r.post('/api/login', wrap(async (req, res) => {
    const { username, password } = req.body || {};
    const { ip, userAgent } = who(req);
    const fails = accounts.recentAdminFailures(ip);
    if (fails.ip >= MAX_FAILS_PER_IP || fails.all >= MAX_FAILS_ALL) throw new HttpError(429, 'Too many failed sign-ins. Wait 15 minutes and try again.');
    if (!(await accounts.checkAdminLogin(username, password))) {
      accounts.logAdmin('admin_failed', { username: typeof username === 'string' ? username : '', ip, userAgent });
      throw new HttpError(401, 'Wrong username or password.');
    }
    accounts.logAdmin('admin_signin', { ip, userAgent });
    setCookie(req, res, accounts.createAdminSession({ ip, userAgent }));
    res.json({ admin: adminView(accounts.admin()) });
  }));

  r.post('/api/logout', (req, res) => {
    const s = accounts.adminSession(readCookie(req, COOKIE));
    if (s) { accounts.endAdminSession(s.session); accounts.logAdmin('admin_signout', who(req)); }
    res.clearCookie(COOKIE, cookieOptions(req));
    res.json({ ok: true });
  });

  // Everything below needs the admin to be signed in.
  r.use('/api', (req, res, next) => {
    const token = readCookie(req, COOKIE);
    const s = accounts.adminSession(token);
    if (!s) return next(new HttpError(401, 'Please sign in.', 'signed_out'));
    if (s.sessionRefreshed) setCookie(req, res, token);
    req.admin = s;
    next();
  });

  r.post('/api/password', wrap(async (req, res) => {
    const { current, next } = req.body || {};
    if (accounts.recentAdminFailures(req.ip).ip >= MAX_FAILS_PER_IP) throw new HttpError(429, 'Too many wrong passwords. Wait 15 minutes and try again.');
    if (!(await accounts.checkAdminLogin(req.admin.username, current))) {
      accounts.logAdmin('admin_failed', who(req));
      throw new HttpError(400, 'Your current password is not correct.');
    }
    if (current === next) throw new HttpError(400, 'Choose a new password that is different from the current one.');
    await accounts.setAdminPassword(next);
    accounts.endOtherAdminSessions(req.admin.session);
    accounts.logAdmin('admin_password_changed', who(req));
    res.json({ ok: true });
  }));

  // ---------- what the back office shows ----------
  // Counts from one customer's tracker (never amounts), plus what they track added to the shared tallies.
  function usage(userId, tallies) {
    if (!tenants.exists(userId)) return null;
    const t = tenants.get(userId);
    const u = t.prepare(`SELECT (SELECT COUNT(*) FROM portfolios) portfolios, (SELECT COUNT(*) FROM wallets) wallets,
        (SELECT COUNT(*) FROM positions) positions, (SELECT COUNT(*) FROM positions WHERE closed = 1) closed,
        (SELECT COUNT(*) FROM positions WHERE created_at > datetime('now', '-30 days')) added30d,
        (SELECT COUNT(*) FROM events) entries, (SELECT MAX(date) FROM events) lastEntryDate`).get();
    if (tallies) {
      for (const p of t.prepare('SELECT strategy, chain, protocol, currency FROM positions').all()) {
        for (const field of ['strategy', 'chain', 'protocol', 'currency']) {
          const name = typeof p[field] === 'string' ? p[field].trim() : '';
          if (!name) continue;
          const e = (tallies[field][name.toLowerCase()] ??= { name, positions: 0, customers: new Set() });
          e.positions++; e.customers.add(userId);
        }
      }
    }
    // The database's own size (pages in use), not the files on disk, which include a not-yet-merged write log.
    const sizeBytes = t.prepare('SELECT page_count * page_size n FROM pragma_page_count(), pragma_page_size()').get().n;
    return { ...u, open: u.positions - u.closed, sizeBytes };
  }
  const byUser = (sql, ...args) => Object.fromEntries(a.prepare(sql).all(...args).map((x) => [x.user_id, x]));

  function customerList(tallies) {
    const users = a.prepare('SELECT * FROM users ORDER BY created_at, id').all();
    const sessions = byUser("SELECT user_id, COUNT(*) n FROM sessions WHERE expires_at > datetime('now') GROUP BY user_id");
    const last = byUser(`SELECT user_id, ip, user_agent FROM activity WHERE id IN
        (SELECT MAX(id) FROM activity WHERE kind IN ('signin', 'signup') AND user_id IS NOT NULL GROUP BY user_id)`);
    const failed = byUser("SELECT user_id, COUNT(*) n FROM activity WHERE kind = 'failed' AND user_id IS NOT NULL AND at > datetime('now', '-30 days') GROUP BY user_id");
    const signins = byUser("SELECT user_id, COUNT(*) n FROM activity WHERE kind IN ('signin', 'signup') AND user_id IS NOT NULL AND at > datetime('now', '-30 days') GROUP BY user_id");
    const days = byUser("SELECT user_id, COUNT(*) n FROM daily_active WHERE day > date('now', '-30 days') GROUP BY user_id");
    return users.map((u) => ({
      id: u.id,
      username: u.username,
      firstName: u.first_name,
      lastName: u.last_name,
      email: u.email,
      plan: u.plan || 'basic',
      status: u.status,
      createdBy: u.created_by,
      createdAt: u.created_at,
      mustChangePassword: !!u.must_change_password,
      lastLoginAt: u.last_login_at,
      lastSeenAt: u.last_seen_at,
      logins: u.login_count,
      logins30d: signins[u.id]?.n || 0,
      failedLogins30d: failed[u.id]?.n || 0,
      daysActive30d: days[u.id]?.n || 0,
      activeSessions: sessions[u.id]?.n || 0,
      lastIp: last[u.id]?.ip ?? null,
      lastDevice: last[u.id] ? deviceLabel(last[u.id].user_agent) : null,
      usage: usage(u.id, tallies),
    }));
  }

  function legacyInfo() {
    const adopted = accounts.getSetting('legacy_adopted', null);
    if (adopted) return { available: false, adopted: JSON.parse(adopted) };
    if (!legacyDb || !fs.existsSync(legacyDb)) return { available: false, adopted: null };
    let positions = null;
    try { const d = new DatabaseSync(legacyDb, { readOnly: true }); positions = d.prepare('SELECT COUNT(*) n FROM positions').get().n; d.close(); } catch {}
    return { available: true, positions, adopted: null };
  }

  const tally = (rows, key) => {
    const m = {};
    for (const x of rows) { const k = key(x); m[k] = (m[k] || 0) + 1; }
    return Object.entries(m).map(([name, n]) => ({ name, n })).sort((x, y) => y.n - x.n);
  };
  const top = (m, n = 10) => Object.values(m).map((e) => ({ name: e.name, positions: e.positions, customers: e.customers.size }))
    .sort((x, y) => y.customers - x.customers || y.positions - x.positions).slice(0, n);

  r.get('/api/overview', (req, res) => {
    const tallies = { strategy: {}, chain: {}, protocol: {}, currency: {} };
    const customers = customerList(tallies);
    const count = (sql) => a.prepare(sql).get().n;
    const sum = (k) => customers.reduce((s, c) => s + (c.usage?.[k] || 0), 0);
    const kpis = {
      customers: customers.length,
      disabled: customers.filter((c) => c.status === 'disabled').length,
      temporary: customers.filter((c) => c.mustChangePassword).length,
      pro: customers.filter((c) => c.plan === 'pro').length,
      activeToday: count("SELECT COUNT(*) n FROM daily_active WHERE day = date('now')"),
      active7d: count("SELECT COUNT(DISTINCT user_id) n FROM daily_active WHERE day > date('now', '-7 days')"),
      active30d: count("SELECT COUNT(DISTINCT user_id) n FROM daily_active WHERE day > date('now', '-30 days')"),
      new7d: count("SELECT COUNT(*) n FROM users WHERE created_at > datetime('now', '-7 days')"),
      new30d: count("SELECT COUNT(*) n FROM users WHERE created_at > datetime('now', '-30 days')"),
      signins30d: count("SELECT COUNT(*) n FROM activity WHERE kind IN ('signin', 'signup') AND at > datetime('now', '-30 days')"),
      failed24h: count("SELECT COUNT(*) n FROM activity WHERE kind = 'failed' AND at > datetime('now', '-1 day')"),
      devices: count("SELECT COUNT(*) n FROM sessions WHERE expires_at > datetime('now')"),
      positions: sum('positions'),
      openPositions: sum('open'),
      added30d: sum('added30d'),
      entries: sum('entries'),
      wallets: sum('wallets'),
      portfolios: sum('portfolios'),
      storageBytes: customers.reduce((s, c) => s + (c.usage?.sizeBytes || 0), 0),
    };

    // Per day for the last 30 days: customers active, sign-ins, new accounts and failed sign-ins.
    const daily = {};
    for (let i = 29; i >= 0; i--) daily[new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10)] = { active: 0, signin: 0, signup: 0, failed: 0 };
    for (const x of a.prepare("SELECT date(at) d, kind, COUNT(*) n FROM activity WHERE kind IN ('signup', 'signin', 'failed') AND at > datetime('now', '-30 days') GROUP BY d, kind").all()) {
      if (daily[x.d]) daily[x.d][x.kind] = x.n;
    }
    for (const x of a.prepare("SELECT day, COUNT(*) n FROM daily_active WHERE day > date('now', '-30 days') GROUP BY day").all()) {
      if (daily[x.day]) daily[x.day].active = x.n;
    }

    // Sign-ins of the last 30 days by device, and by hour of the day (UTC; the page shifts them to local time).
    const signins = a.prepare("SELECT at, user_agent FROM activity WHERE kind IN ('signin', 'signup') AND at > datetime('now', '-30 days')").all();
    const devices = signins.map((x) => parseDevice(x.user_agent));
    const hours = Array(24).fill(0);
    for (const x of signins) hours[Number(x.at.slice(11, 13))]++;

    // Things the admin may want to act on.
    const daysAgo = (n) => new Date(Date.now() - n * 86_400_000).toISOString().replace('T', ' ').slice(0, 19);
    const attention = [];
    for (const c of customers) {
      if (c.failedLogins30d >= 3 && a.prepare("SELECT 1 FROM activity WHERE kind = 'failed' AND user_id = ? AND at > datetime('now', '-1 day')").get(c.id)) {
        attention.push({ id: c.id, username: c.username, email: c.email, kind: 'failed', text: `${c.failedLogins30d} failed sign-ins in 30 days, some in the last 24 h` });
      }
      if (c.mustChangePassword) attention.push({ id: c.id, username: c.username, email: c.email, kind: 'temporary', text: 'Has not replaced the one-time password yet' });
      if (c.status === 'disabled') attention.push({ id: c.id, username: c.username, email: c.email, kind: 'disabled', text: 'Account is disabled' });
      // Inactive: not seen for 30 days, or never signed in a week after the account was made. An account still on
      // its one-time password is already listed above.
      else if (!c.mustChangePassword && (c.lastSeenAt ? c.lastSeenAt < daysAgo(30) : c.createdAt < daysAgo(7))) {
        attention.push({ id: c.id, username: c.username, kind: 'inactive', text: c.lastSeenAt ? 'Not active for more than 30 days' : 'Never signed in, a week after the account was made' });
      }
    }

    const withUsage = customers.filter((c) => c.usage);
    res.json({
      admin: adminView(req.admin),
      kpis,
      customers,
      daily: Object.entries(daily).map(([date, v]) => ({ date, ...v })),
      hours,
      devices: { types: tally(devices, (d) => d.type), browsers: tally(devices, (d) => d.browser), systems: tally(devices, (d) => d.os) },
      adoption: {
        customers: customers.length,
        withPositions: withUsage.filter((c) => c.usage.positions > 0).length,
        withWallets: withUsage.filter((c) => c.usage.wallets > 0).length,
        multiPortfolio: withUsage.filter((c) => c.usage.portfolios > 1).length,
        addedRecently: withUsage.filter((c) => c.usage.added30d > 0).length,
      },
      insights: { strategies: top(tallies.strategy), chains: top(tallies.chain), protocols: top(tallies.protocol), currencies: top(tallies.currency) },
      attention,
      activity: a.prepare(`SELECT x.id, x.at, x.user_id, x.username, u.email, x.kind, x.ip, x.user_agent, x.by_user
          FROM activity x LEFT JOIN users u ON u.id = x.user_id ORDER BY x.id DESC LIMIT 500`).all()
        .map((x) => ({ ...x, device: x.user_agent ? deviceLabel(x.user_agent) : null })),
      settings: { signupOpen: accounts.getSetting('signup', process.env.SIGNUP === 'closed' ? 'closed' : 'open') === 'open' },
      legacy: legacyInfo(),
      activityRetentionDays: ACTIVITY_RETENTION_DAYS,
    });
  });

  const target = (req) => {
    const u = accounts.userById(Number(req.params.id));
    if (!u) throw new HttpError(404, 'Account not found.');
    return u;
  };
  const by = (req) => ({ ...who(req), by: req.admin.username });

  // One customer in detail: their signed-in devices and their own recent activity.
  r.get('/api/customers/:id', (req, res) => {
    const u = target(req);
    res.json({
      customer: customerList(null).find((c) => c.id === u.id),
      sessions: accounts.sessionsOf(u.id).map((s) => ({ id: s.id, device: deviceLabel(s.user_agent), ip: s.ip, createdAt: s.created_at, lastSeenAt: s.last_seen_at })),
      activity: a.prepare('SELECT id, at, kind, ip, user_agent, by_user FROM activity WHERE user_id = ? ORDER BY id DESC LIMIT 100').all(u.id)
        .map((x) => ({ ...x, device: x.user_agent ? deviceLabel(x.user_agent) : null })),
    });
  });

  // The whole customer list as a spreadsheet file.
  r.get('/api/customers.csv', (_req, res) => {
    // Text a customer typed (names, email) that starts like a formula is kept as text in spreadsheet programs.
    const cell = (v) => {
      if (v === null || v === undefined) return '';
      const s = typeof v === 'string' && /^[=+\-@\t\r]/.test(v) ? `'${v}` : String(v);
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const cols = ['Username', 'First name', 'Last name', 'Email', 'Plan', 'Status', 'Created', 'Created by', 'Last sign-in', 'Last active', 'Sign-ins', 'Sign-ins 30 days', 'Failed sign-ins 30 days',
      'Days active 30 days', 'Signed-in devices', 'Last device', 'Portfolios', 'Wallets', 'Positions', 'Open positions', 'Entries', 'Storage (KB)'];
    const lines = [cols.join(',')];
    for (const c of customerList(null)) {
      const u = c.usage || {};
      lines.push([c.username, c.firstName, c.lastName, c.email, c.plan === 'pro' ? 'Pro' : 'Basic', c.status, c.createdAt, c.createdBy, c.lastLoginAt, c.lastSeenAt, c.logins, c.logins30d, c.failedLogins30d, c.daysActive30d,
        c.activeSessions, c.lastDevice, u.portfolios, u.wallets, u.positions, u.open, u.entries, u.sizeBytes ? Math.round(u.sizeBytes / 1024) : ''].map(cell).join(','));
    }
    res.set('Content-Type', 'text/csv').set('Content-Disposition', `attachment; filename="customers-${new Date().toISOString().slice(0, 10)}.csv"`).send(lines.join('\n'));
  });

  // ---------- managing customers ----------
  // New customer with a one-time password; they sign in with their email address and choose their own password.
  // (A username instead of an email still works, for API use; that customer then signs in with the username.)
  r.post('/api/customers', wrap(async (req, res) => {
    const password = temporaryPassword();
    const { firstName, lastName, email } = req.body || {};
    const user = await accounts.createUser({ username: req.body?.username, password, createdBy: 'admin', mustChange: true, details: { firstName, lastName, email } });
    tenants.get(user.id);
    accounts.log('created', { user, ...by(req) });
    res.status(201).json({ username: user.username, email: user.email, temporaryPassword: password });
  }));

  // Corrects or fills in a customer's name and email address.
  r.put('/api/customers/:id/details', (req, res) => {
    const u = target(req);
    const { firstName, lastName, email } = req.body || {};
    accounts.updateDetails(u.id, { firstName, lastName, email });
    accounts.log('details_changed', { user: u, ...by(req) });
    res.json({ customer: customerList(null).find((c) => c.id === u.id) });
  });

  // Basic (one portfolio) or Pro (can add portfolios). Going back to Basic keeps the portfolios they have.
  r.put('/api/customers/:id/plan', (req, res) => {
    const u = target(req);
    const plan = req.body?.plan;
    const changed = accounts.setPlan(u.id, plan).plan !== u.plan;
    if (changed) accounts.log(plan === 'pro' ? 'plan_pro' : 'plan_basic', { user: u, ...by(req) });
    res.json({ customer: customerList(null).find((c) => c.id === u.id) });
  });

  r.post('/api/customers/:id/reset-password', wrap(async (req, res) => {
    const u = target(req);
    const password = temporaryPassword();
    await accounts.setPassword(u.id, password, { mustChange: true });
    accounts.endAllSessions(u.id);
    accounts.log('password_reset', { user: u, ...by(req) });
    res.json({ temporaryPassword: password });
  }));

  r.post('/api/customers/:id/disable', (req, res) => {
    const u = target(req);
    a.prepare("UPDATE users SET status = 'disabled' WHERE id = ?").run(u.id);
    accounts.endAllSessions(u.id);
    accounts.log('disabled', { user: u, ...by(req) });
    res.json({ ok: true });
  });

  r.post('/api/customers/:id/enable', (req, res) => {
    const u = target(req);
    a.prepare("UPDATE users SET status = 'active' WHERE id = ?").run(u.id);
    accounts.log('enabled', { user: u, ...by(req) });
    res.json({ ok: true });
  });

  r.post('/api/customers/:id/sign-out', (req, res) => {
    const u = target(req);
    const n = accounts.endAllSessions(u.id);
    accounts.log('signed_out', { user: u, ...by(req) });
    res.json({ ok: true, sessions: n });
  });

  // Signs one device out.
  r.post('/api/customers/:id/sessions/:sid/end', (req, res) => {
    const u = target(req);
    if (!accounts.endSessionById(u.id, Number(req.params.sid))) throw new HttpError(404, 'That device is no longer signed in.');
    accounts.log('session_ended', { user: u, ...by(req) });
    res.json({ ok: true });
  });

  // Deletes the account and its whole tracker. The email address (or, for an account without one, the username)
  // must be typed to confirm.
  r.delete('/api/customers/:id', (req, res) => {
    const u = target(req);
    const typed = typeof req.body?.confirm === 'string' ? req.body.confirm.trim().toLowerCase() : '';
    if (!typed || typed !== (u.email || u.username)) throw new HttpError(400, `Type ${u.email ? 'the email address' : 'the username'} “${u.email || u.username}” to confirm.`);
    accounts.log('deleted', { user: u, ...by(req) });
    tenants.remove(u.id);
    a.prepare('DELETE FROM users WHERE id = ?').run(u.id);
    res.json({ ok: true });
  });

  r.put('/api/settings', (req, res) => {
    if (typeof req.body?.signupOpen === 'boolean') {
      accounts.setSetting('signup', req.body.signupOpen ? 'open' : 'closed');
      accounts.logAdmin(req.body.signupOpen ? 'signups_opened' : 'signups_closed', who(req));
    }
    res.json({ ok: true });
  });

  // The tracker from the single-user version (before accounts) goes into a new customer account, with a
  // one-time password. The original file is left as it was.
  r.post('/api/legacy/adopt', wrap(async (req, res) => {
    if (!legacyInfo().available) throw new HttpError(409, 'There is no earlier tracker to move, or it was already moved.');
    const password = temporaryPassword();
    const user = await accounts.createUser({ username: req.body?.username, password, createdBy: 'legacy', mustChange: true });
    tenants.adopt(user.id, legacyDb);
    accounts.setSetting('legacy_adopted', JSON.stringify({ username: user.username, at: new Date().toISOString() }));
    accounts.log('created', { user, ...by(req) });
    accounts.log('legacy_moved', { user, ...by(req) });
    res.status(201).json({ username: user.username, temporaryPassword: password });
  }));

  r.use('/api', (_req, res) => res.status(404).json({ error: 'not found' }));
}
