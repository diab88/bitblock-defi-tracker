// Customer accounts, sign-in sessions, the activity log and the one admin account. They live in their own
// database (accounts.db), apart from every customer's tracker data, which is one file per customer (see tenants.js).
//
// The admin is not a customer: it has no tracker, its own table and its own sessions, and signs in only on the
// back office's hidden address (see backoffice.js). There is exactly one admin; nobody can create another.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';

const scrypt = promisify(crypto.scrypt);

export const USERNAME_RULE = '3–32 characters: lowercase letters, digits, dot, dash or underscore, starting with a letter or digit';
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,31}$/;
export const MIN_PASSWORD = 10;
const MAX_PASSWORD = 200;
export const SESSION_DAYS = 30;
export const ADMIN_SESSION_HOURS = 12;
// The activity log holds IP addresses and browser details: personal data, so it is only kept this long.
export const ACTIVITY_RETENTION_DAYS = 90;

// A customer's name and email address, asked at sign-up. Returns the cleaned-up values, or { error }. With
// required, all three must be given (sign-up); otherwise empty fields are stored as empty (the admin's forms).
const NAME_MAX = 60;
const EMAIL_MAX = 254;
const EMAIL_RE = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/;
export function cleanDetails(d, { required = false } = {}) {
  const str = (v) => (typeof v === 'string' ? v.normalize('NFC').replace(/\s+/g, ' ').trim() : '');
  const out = { firstName: str(d?.firstName), lastName: str(d?.lastName), email: str(d?.email).toLowerCase() };
  for (const [key, label] of [['firstName', 'first name'], ['lastName', 'last name'], ['email', 'email address']]) {
    if (!out[key]) {
      if (required) return { error: `Enter your ${label}.` };
      out[key] = null;
    } else if (/\p{Cc}/u.test(out[key])) return { error: `The ${label} contains characters that aren’t allowed.` };
  }
  if (out.firstName?.length > NAME_MAX || out.lastName?.length > NAME_MAX) return { error: `Names can be at most ${NAME_MAX} characters.` };
  if (out.email && (out.email.length > EMAIL_MAX || !EMAIL_RE.test(out.email))) return { error: 'Enter a valid email address, like name@example.com.' };
  return out;
}

export const normalizeUsername = (u) => (typeof u === 'string' ? u.trim().toLowerCase() : '');
export const PLANS = ['basic', 'pro'];

export function checkUsername(u) {
  if (!USERNAME_RE.test(u)) return `Username must be ${USERNAME_RULE}.`;
  return null;
}
export function checkPassword(p) {
  if (typeof p !== 'string' || p.length < MIN_PASSWORD) return `Password must be at least ${MIN_PASSWORD} characters.`;
  if (p.length > MAX_PASSWORD) return `Password must be at most ${MAX_PASSWORD} characters.`;
  return null;
}

// scrypt with a random salt per password; parameters are stored with the hash so they can be raised later.
export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password.normalize('NFKC'), salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt.toString('base64')}$${key.toString('base64')}`;
}
export async function verifyPassword(password, stored) {
  const [alg, N, r, p, salt, hash] = String(stored || '').split('$');
  if (alg !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  const key = await scrypt(String(password).normalize('NFKC'), Buffer.from(salt, 'base64'), expected.length, { N: Number(N), r: Number(r), p: Number(p) });
  return crypto.timingSafeEqual(key, expected);
}
// Checked against when the username doesn't exist, so a wrong username takes as long as a wrong password.
const DUMMY_HASH = await hashPassword(crypto.randomBytes(12).toString('base64'));

// Readable one-time passwords for accounts the admin creates or resets (no 0/O, 1/l/I look-alikes).
export function temporaryPassword() {
  const alphabet = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(16);
  const chars = [...bytes].map((b) => alphabet[b % alphabet.length]).join('');
  return `${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}-${chars.slice(12, 16)}`;
}

const tokenHash = (token) => crypto.createHash('sha256').update(token).digest('hex');

export function openAccounts(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,                 -- always lowercase
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'customer' CHECK (role IN ('customer', 'admin')),
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
      must_change_password INTEGER NOT NULL DEFAULT 0, -- set after the admin creates or resets the account
      created_by TEXT NOT NULL DEFAULT 'signup',     -- signup | admin | legacy (earlier tracker moved in) | setup (3.0)
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_login_at TEXT,
      last_seen_at TEXT,
      login_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,                   -- SHA-256 of the cookie value; the cookie itself isn't stored
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
      expires_at TEXT NOT NULL,
      ip TEXT,
      user_agent TEXT
    );
    CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
    CREATE TABLE IF NOT EXISTS activity (
      id INTEGER PRIMARY KEY,
      at TEXT NOT NULL DEFAULT (datetime('now')),
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      username TEXT NOT NULL,                        -- as entered (lowercased); kept if the account is deleted
      kind TEXT NOT NULL,                            -- signin | failed | signup | signout | password_changed | created
                                                     -- | password_reset | disabled | enabled | signed_out | deleted
      ip TEXT,
      user_agent TEXT,
      by_user TEXT                                   -- the admin, for admin actions
    );
    CREATE INDEX IF NOT EXISTS activity_at ON activity(at);
    CREATE INDEX IF NOT EXISTS activity_user ON activity(username, kind, at);
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    -- Which customers used the tracker on which day (for "active today / this week" and the daily chart).
    CREATE TABLE IF NOT EXISTS daily_active (
      day TEXT NOT NULL,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      PRIMARY KEY (day, user_id)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS admin (
      id INTEGER PRIMARY KEY CHECK (id = 1),          -- one row: there is exactly one admin
      username TEXT NOT NULL,                        -- as written (e.g. Diablo_Defi); matched without case
      password_hash TEXT,                            -- empty until the admin chooses a password at first sign-in
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      password_set_at TEXT,
      last_login_at TEXT,
      login_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS admin_sessions (
      token_hash TEXT PRIMARY KEY,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
      expires_at TEXT NOT NULL,
      ip TEXT,
      user_agent TEXT
    );
  `);
  // Before the admin had its own account, admins were customers with an extra role and their own tracker.
  // They become ordinary customers (keeping their tracker); the back office belongs to the one admin only.
  const formerAdmins = db.prepare("UPDATE users SET role = 'customer' WHERE role = 'admin' RETURNING username").all().map((r) => r.username);
  // Name and email address (since 3.2). Accounts made before have them empty until the admin fills them in.
  const userColumns = new Set(db.prepare('PRAGMA table_info(users)').all().map((c) => c.name));
  for (const col of ['first_name', 'last_name', 'email']) if (!userColumns.has(col)) db.exec(`ALTER TABLE users ADD COLUMN ${col} TEXT`);
  // Plan (since 3.4): every account starts on Basic, with one portfolio; the admin switches an account to Pro,
  // which can add more portfolios.
  if (!userColumns.has('plan')) db.exec("ALTER TABLE users ADD COLUMN plan TEXT NOT NULL DEFAULT 'basic' CHECK (plan IN ('basic', 'pro'))");
  // Customers sign in with their email address (since 3.5), so an email belongs to one account. Should older
  // accounts share one, they keep signing in with their username until the admin gives each its own address.
  try { db.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_email ON users(email) WHERE email IS NOT NULL'); }
  catch { console.warn('Some accounts share an email address. Give each its own in the back office; until then they sign in with their username.'); }

  const userById = (id) => db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  const userByName = (u) => db.prepare('SELECT * FROM users WHERE username = ?').get(normalizeUsername(u));
  const userByEmail = (e) => db.prepare('SELECT * FROM users WHERE email = ? ORDER BY id').get(normalizeUsername(e));
  // What a customer types to sign in: their email address, or the username of an account that has none.
  const userByLogin = (login) => (normalizeUsername(login).includes('@') ? userByEmail(login) : userByName(login));
  const log = (kind, { user = null, username, ip = null, userAgent = null, by = null } = {}) =>
    db.prepare('INSERT INTO activity (user_id, username, kind, ip, user_agent, by_user) VALUES (?, ?, ?, ?, ?, ?)')
      .run(user?.id ?? null, user?.username ?? normalizeUsername(username) ?? '', kind, ip, userAgent ? String(userAgent).slice(0, 300) : null, by);
  const countSince = (where, minutes, ...args) =>
    db.prepare(`SELECT COUNT(*) n FROM activity WHERE ${where} AND at > datetime('now', ?)`).get(...args, `-${minutes} minutes`).n;
  const markActive = (userId) => db.prepare("INSERT OR IGNORE INTO daily_active (day, user_id) VALUES (date('now'), ?)").run(userId);
  const admin = () => db.prepare('SELECT * FROM admin WHERE id = 1').get() ?? null;
  const isAdminName = (name) => {
    const a = admin();
    return !!a && typeof name === 'string' && name.trim().toLowerCase() === a.username.toLowerCase();
  };
  const clip = (ua) => (ua ? String(ua).slice(0, 300) : null);
  // Accounts still have a username, used inside the app and in the back office. Customers who sign up with their
  // email never see it: it is made from the part of the address before the @ (lena.fischer, then lena.fischer2…).
  const usernameFor = (email) => {
    let base = email.split('@')[0].toLowerCase().replace(/[^a-z0-9._-]+/g, '').replace(/^[._-]+/, '').slice(0, 28);
    if (base.length < 3) base = `user${base}`;
    for (let i = 1; ; i++) {
      const u = i === 1 ? base : `${base}${i}`;
      if (!userByName(u) && !isAdminName(u)) return u;
    }
  };

  return {
    db,
    formerAdmins,
    userById,
    userByName,
    userByEmail,
    userByLogin,
    log,
    // Failed sign-ins in the last 15 minutes for this username and for this IP address (brute-force limit).
    recentFailures: (username, ip) => ({
      user: countSince("kind = 'failed' AND username = ?", 15, normalizeUsername(username)),
      ip: ip ? countSince("kind = 'failed' AND ip = ?", 15, ip) : 0,
    }),
    recentSignups: (ip) => (ip ? countSince("kind = 'signup' AND ip = ?", 60, ip) : 0),

    // details: first name, last name and email; requireDetails makes all three compulsory (sign-up). Without a
    // username, the email address is needed (it is how the customer signs in) and the username is made from it.
    async createUser({ username, password, role = 'customer', createdBy = 'signup', mustChange = false, details = {}, requireDetails = false }) {
      const d = cleanDetails(details, { required: requireDetails });
      const given = normalizeUsername(username);
      const problem = d.error || (given ? checkUsername(given) : !d.email && 'Enter the email address.') || checkPassword(password);
      if (problem) { const e = new Error(problem); e.status = 400; throw e; }
      if (d.email && userByEmail(d.email)) { const e = new Error('An account with this email address already exists.'); e.status = 409; throw e; }
      if (given && (userByName(given) || isAdminName(given))) { const e = new Error('That username is taken.'); e.status = 409; throw e; }
      const u = given || usernameFor(d.email);
      const hash = await hashPassword(password);
      const id = db.prepare('INSERT INTO users (username, password_hash, role, created_by, must_change_password, first_name, last_name, email) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(u, hash, role, createdBy, mustChange ? 1 : 0, d.firstName, d.lastName, d.email).lastInsertRowid;
      return userById(Number(id));
    },

    // The admin corrects or fills in a customer's name and email (empty fields are cleared). An email address can be
    // changed but not removed: it is how the customer signs in.
    updateDetails(userId, details) {
      const d = cleanDetails(details);
      if (d.error) { const e = new Error(d.error); e.status = 400; throw e; }
      if (userById(userId)?.email && !d.email) { const e = new Error('The customer signs in with their email address, so it can’t be removed. Enter a new one instead.'); e.status = 400; throw e; }
      const other = d.email && userByEmail(d.email);
      if (other && other.id !== userId) { const e = new Error('Another account already uses this email address.'); e.status = 409; throw e; }
      db.prepare('UPDATE users SET first_name = ?, last_name = ?, email = ? WHERE id = ?').run(d.firstName, d.lastName, d.email, userId);
      return userById(userId);
    },

    // The admin switches an account between Basic and Pro. Switching back to Basic keeps every portfolio.
    setPlan(userId, plan) {
      if (!PLANS.includes(plan)) { const e = new Error('The plan must be basic or pro.'); e.status = 400; throw e; }
      db.prepare('UPDATE users SET plan = ? WHERE id = ?').run(plan, userId);
      return userById(userId);
    },

    // Returns the user when the password matches, null otherwise. Always does the same amount of work.
    async checkLogin(login, password) {
      const user = userByLogin(login);
      const ok = await verifyPassword(String(password ?? ''), user?.password_hash || DUMMY_HASH);
      return ok && user ? user : null;
    },

    async setPassword(userId, password, { mustChange = false } = {}) {
      const problem = checkPassword(password);
      if (problem) { const e = new Error(problem); e.status = 400; throw e; }
      db.prepare('UPDATE users SET password_hash = ?, must_change_password = ? WHERE id = ?').run(await hashPassword(password), mustChange ? 1 : 0, userId);
    },

    // A session is a random token in an HttpOnly cookie; only its hash is stored.
    createSession(user, { ip, userAgent }) {
      const token = crypto.randomBytes(32).toString('base64url');
      db.prepare(`INSERT INTO sessions (token_hash, user_id, expires_at, ip, user_agent) VALUES (?, ?, datetime('now', ?), ?, ?)`)
        .run(tokenHash(token), user.id, `+${SESSION_DAYS} days`, ip, clip(userAgent));
      db.prepare("UPDATE users SET last_login_at = datetime('now'), last_seen_at = datetime('now'), login_count = login_count + 1 WHERE id = ?").run(user.id);
      markActive(user.id);
      return token;
    },
    // The signed-in user for a cookie token, or null. Active sessions are extended (sliding expiry), at most
    // every few minutes so a busy page doesn't write on every request.
    sessionUser(token) {
      if (!token) return null;
      const h = tokenHash(token);
      const s = db.prepare("SELECT *, last_seen_at < datetime('now', '-5 minutes') stale FROM sessions WHERE token_hash = ? AND expires_at > datetime('now')").get(h);
      if (!s) return null;
      const user = userById(s.user_id);
      if (!user || user.status !== 'active') return null;
      if (s.stale) {
        db.prepare("UPDATE sessions SET last_seen_at = datetime('now'), expires_at = datetime('now', ?) WHERE token_hash = ?").run(`+${SESSION_DAYS} days`, h);
        db.prepare("UPDATE users SET last_seen_at = datetime('now') WHERE id = ?").run(user.id);
        markActive(user.id);
      }
      return { ...user, session: h, sessionRefreshed: !!s.stale };
    },
    endSession: (hash) => db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hash),
    endAllSessions: (userId, exceptHash = null) => db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash IS NOT ?').run(userId, exceptHash).changes,
    // A customer's signed-in devices. `id` is the row number, so the back office never handles session tokens.
    sessionsOf: (userId) => db.prepare("SELECT rowid id, created_at, last_seen_at, expires_at, ip, user_agent FROM sessions WHERE user_id = ? AND expires_at > datetime('now') ORDER BY last_seen_at DESC").all(userId),
    endSessionById: (userId, id) => db.prepare('DELETE FROM sessions WHERE user_id = ? AND rowid = ?').run(userId, id).changes,

    // ---------- the admin ----------
    admin,
    isAdminName,
    // Creates the admin on first start with its username; a later change of the configured name renames it.
    ensureAdmin(username) {
      const a = admin();
      if (!a) db.prepare('INSERT INTO admin (id, username) VALUES (1, ?)').run(username);
      else if (a.username !== username) db.prepare('UPDATE admin SET username = ? WHERE id = 1').run(username);
      return admin();
    },
    async setAdminPassword(password) {
      const problem = checkPassword(password);
      if (problem) { const e = new Error(problem); e.status = 400; throw e; }
      db.prepare("UPDATE admin SET password_hash = ?, password_set_at = datetime('now') WHERE id = 1").run(await hashPassword(password));
    },
    // First sign-in: saves the admin's chosen password, only if none is set yet. False if one already was
    // (two first sign-ins at once can't both win).
    async claimAdminPassword(password) {
      const problem = checkPassword(password);
      if (problem) { const e = new Error(problem); e.status = 400; throw e; }
      const hash = await hashPassword(password);
      return db.prepare("UPDATE admin SET password_hash = ?, password_set_at = datetime('now') WHERE id = 1 AND password_hash IS NULL").run(hash).changes === 1;
    },
    // True only for the admin's username and password. Always does the same amount of work.
    async checkAdminLogin(username, password) {
      const a = admin();
      const ok = await verifyPassword(String(password ?? ''), (isAdminName(username) && a.password_hash) || DUMMY_HASH);
      return ok && isAdminName(username) && !!a.password_hash;
    },
    createAdminSession({ ip, userAgent }) {
      const token = crypto.randomBytes(32).toString('base64url');
      db.prepare(`INSERT INTO admin_sessions (token_hash, expires_at, ip, user_agent) VALUES (?, datetime('now', ?), ?, ?)`)
        .run(tokenHash(token), `+${ADMIN_SESSION_HOURS} hours`, ip, clip(userAgent));
      db.prepare("UPDATE admin SET last_login_at = datetime('now'), login_count = login_count + 1 WHERE id = 1").run();
      return token;
    },
    // The admin for a back-office cookie, or null. Sessions end after ADMIN_SESSION_HOURS without use.
    adminSession(token) {
      if (!token) return null;
      const h = tokenHash(token);
      const s = db.prepare("SELECT *, last_seen_at < datetime('now', '-5 minutes') stale FROM admin_sessions WHERE token_hash = ? AND expires_at > datetime('now')").get(h);
      if (!s) return null;
      if (s.stale) db.prepare("UPDATE admin_sessions SET last_seen_at = datetime('now'), expires_at = datetime('now', ?) WHERE token_hash = ?").run(`+${ADMIN_SESSION_HOURS} hours`, h);
      return { ...admin(), session: h, sessionRefreshed: !!s.stale };
    },
    endAdminSession: (hash) => db.prepare('DELETE FROM admin_sessions WHERE token_hash = ?').run(hash),
    endOtherAdminSessions: (exceptHash) => db.prepare('DELETE FROM admin_sessions WHERE token_hash IS NOT ?').run(exceptHash).changes,
    // Back-office events. Failed attempts count towards the admin's own, stricter limit.
    logAdmin: (kind, { username, ip = null, userAgent = null } = {}) =>
      db.prepare('INSERT INTO activity (user_id, username, kind, ip, user_agent, by_user) VALUES (NULL, ?, ?, ?, ?, NULL)')
        .run(String(username ?? admin()?.username ?? '').trim().slice(0, 64), kind, ip, clip(userAgent)),
    recentAdminFailures: (ip) => ({
      all: countSince("kind = 'admin_failed'", 15),
      ip: ip ? countSince("kind = 'admin_failed' AND ip = ?", 15, ip) : 0,
    }),

    getSetting: (key, fallback) => db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value ?? fallback,
    setSetting: (key, value) => db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value)),

    // Expired sessions and old activity entries are removed once a day.
    prune() {
      db.prepare("DELETE FROM sessions WHERE expires_at <= datetime('now')").run();
      db.prepare("DELETE FROM admin_sessions WHERE expires_at <= datetime('now')").run();
      db.prepare("DELETE FROM daily_active WHERE day < date('now', ?)").run(`-${ACTIVITY_RETENTION_DAYS} days`);
      db.prepare("DELETE FROM activity WHERE at < datetime('now', ?)").run(`-${ACTIVITY_RETENTION_DAYS} days`);
    },
  };
}
