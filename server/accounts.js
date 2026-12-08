// Customer accounts, sign-in sessions and the account activity log. They live in their own database
// (accounts.db), apart from every customer's tracker data, which is one file per customer (see tenants.js).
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
// The activity log holds IP addresses and browser details: personal data, so it is only kept this long.
export const ACTIVITY_RETENTION_DAYS = 90;

export const normalizeUsername = (u) => (typeof u === 'string' ? u.trim().toLowerCase() : '');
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
      created_by TEXT NOT NULL DEFAULT 'signup',     -- signup | admin | setup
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
  `);

  const userById = (id) => db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  const userByName = (u) => db.prepare('SELECT * FROM users WHERE username = ?').get(normalizeUsername(u));
  const log = (kind, { user = null, username, ip = null, userAgent = null, by = null } = {}) =>
    db.prepare('INSERT INTO activity (user_id, username, kind, ip, user_agent, by_user) VALUES (?, ?, ?, ?, ?, ?)')
      .run(user?.id ?? null, user?.username ?? normalizeUsername(username) ?? '', kind, ip, userAgent ? String(userAgent).slice(0, 300) : null, by);
  const countSince = (where, minutes, ...args) =>
    db.prepare(`SELECT COUNT(*) n FROM activity WHERE ${where} AND at > datetime('now', ?)`).get(...args, `-${minutes} minutes`).n;

  return {
    db,
    userById,
    userByName,
    log,
    // Failed sign-ins in the last 15 minutes for this username and for this IP address (brute-force limit).
    recentFailures: (username, ip) => ({
      user: countSince("kind = 'failed' AND username = ?", 15, normalizeUsername(username)),
      ip: ip ? countSince("kind = 'failed' AND ip = ?", 15, ip) : 0,
    }),
    recentSignups: (ip) => (ip ? countSince("kind = 'signup' AND ip = ?", 60, ip) : 0),

    async createUser({ username, password, role = 'customer', createdBy = 'signup', mustChange = false }) {
      const u = normalizeUsername(username);
      const problem = checkUsername(u) || checkPassword(password);
      if (problem) { const e = new Error(problem); e.status = 400; throw e; }
      if (userByName(u)) { const e = new Error('That username is taken.'); e.status = 409; throw e; }
      const hash = await hashPassword(password);
      const id = db.prepare('INSERT INTO users (username, password_hash, role, created_by, must_change_password) VALUES (?, ?, ?, ?, ?)')
        .run(u, hash, role, createdBy, mustChange ? 1 : 0).lastInsertRowid;
      return userById(Number(id));
    },

    // Returns the user when the password matches, null otherwise. Always does the same amount of work.
    async checkLogin(username, password) {
      const user = userByName(username);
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
        .run(tokenHash(token), user.id, `+${SESSION_DAYS} days`, ip, userAgent ? String(userAgent).slice(0, 300) : null);
      db.prepare("UPDATE users SET last_login_at = datetime('now'), last_seen_at = datetime('now'), login_count = login_count + 1 WHERE id = ?").run(user.id);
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
      }
      return { ...user, session: h, sessionRefreshed: !!s.stale };
    },
    endSession: (hash) => db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hash),
    endAllSessions: (userId, exceptHash = null) => db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash IS NOT ?').run(userId, exceptHash).changes,

    getSetting: (key, fallback) => db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value ?? fallback,
    setSetting: (key, value) => db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value)),

    // Expired sessions and old activity entries are removed once a day.
    prune() {
      db.prepare("DELETE FROM sessions WHERE expires_at <= datetime('now')").run();
      db.prepare("DELETE FROM activity WHERE at < datetime('now', ?)").run(`-${ACTIVITY_RETENTION_DAYS} days`);
    },
  };
}
