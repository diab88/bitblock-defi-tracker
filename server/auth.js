// Customers' sign-up, sign-in and sessions. Every /api route except these needs a signed-in customer.
// (The admin signs in only in the back office; see backoffice.js.)
import { HttpError, wrap } from './http.js';
import { normalizeUsername, SESSION_DAYS } from './accounts.js';

const COOKIE = 'bb_session';
const MAX_FAILS_PER_USER = 8; // failed sign-ins per username in 15 minutes
const MAX_FAILS_PER_IP = 40;  // failed sign-ins per IP address in 15 minutes
const SIGNUPS_PER_IP = Number(process.env.SIGNUPS_PER_HOUR || 10); // new accounts per IP address per hour

export function readCookie(req, name = COOKIE) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return null; }
    }
  }
  return null;
}
// HttpOnly (page scripts can't read it), SameSite=Lax (not sent with cross-site form posts), Secure over HTTPS.
const cookieOptions = (req) => ({ httpOnly: true, sameSite: 'lax', secure: req.secure, path: '/' });
const setSessionCookie = (req, res, token) => res.cookie(COOKIE, token, { ...cookieOptions(req), maxAge: SESSION_DAYS * 86_400_000 });
const clearSessionCookie = (req, res) => res.clearCookie(COOKIE, cookieOptions(req));

const who = (req) => ({ ip: req.ip || null, userAgent: req.get('user-agent') || null });
export const publicUser = (u) => ({ id: u.id, username: u.username, firstName: u.first_name ?? null, lastName: u.last_name ?? null, email: u.email ?? null, plan: u.plan || 'basic', mustChangePassword: !!u.must_change_password, createdAt: u.created_at });

// Requests that change something must come from this site's own pages. Browsers always send Origin on
// cross-site POST/PUT/DELETE, so a page elsewhere can't use a signed-in customer's cookie to act for them.
export function sameOriginOnly(req, _res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const origin = req.get('origin');
  if (!origin) return next();
  let host = null;
  try { host = new URL(origin).host; } catch {}
  const ours = [req.get('host'), req.get('x-forwarded-host')].filter(Boolean);
  if (!host || !ours.includes(host)) return next(new HttpError(403, 'Request refused: it did not come from this site.'));
  next();
}

export function authRoutes(app, { accounts, tenants }) {
  const signupOpen = () => accounts.getSetting('signup', process.env.SIGNUP === 'closed' ? 'closed' : 'open') === 'open';

  app.get('/api/auth/me', (req, res) => {
    const user = accounts.sessionUser(readCookie(req));
    res.json({ user: user ? publicUser(user) : null, signupOpen: signupOpen() });
  });

  app.post('/api/auth/signup', wrap(async (req, res) => {
    if (!signupOpen()) throw new HttpError(403, 'New sign-ups are closed. Ask the owner for an account.');
    const { ip, userAgent } = who(req);
    if (accounts.recentSignups(ip) >= SIGNUPS_PER_IP) throw new HttpError(429, 'Too many new accounts from this network. Try again in an hour.');
    const { firstName, lastName, email } = req.body || {};
    // Customers sign up with their email address; their username is made from it (see accounts.createUser).
    const user = await accounts.createUser({ password: req.body?.password, details: { firstName, lastName, email }, requireDetails: true });
    tenants.get(user.id); // the customer's own, empty tracker
    accounts.log('signup', { user, ip, userAgent });
    setSessionCookie(req, res, accounts.createSession(user, { ip, userAgent }));
    res.status(201).json({ user: publicUser(user) });
  }));

  app.post('/api/auth/login', wrap(async (req, res) => {
    // The email address; accounts without one (made by username before 3.5) sign in with their username.
    const login = normalizeUsername(req.body?.login ?? req.body?.email ?? req.body?.username).slice(0, 254);
    const { ip, userAgent } = who(req);
    if (!login || typeof req.body?.password !== 'string') throw new HttpError(400, 'Enter your email address and password.');
    const account = accounts.userByLogin(login);
    const fails = accounts.recentFailures(account?.username ?? login, ip);
    if (fails.user >= MAX_FAILS_PER_USER || fails.ip >= MAX_FAILS_PER_IP) throw new HttpError(429, 'Too many failed sign-ins. Wait 15 minutes and try again.');
    const user = await accounts.checkLogin(login, req.body.password);
    if (!user) {
      // Linked to the account when it exists, so the owner sees failed sign-ins per customer.
      accounts.log('failed', { user: account ?? null, username: login, ip, userAgent });
      throw new HttpError(401, 'Wrong email address or password.');
    }
    if (user.status !== 'active') {
      accounts.log('failed', { user, ip, userAgent });
      throw new HttpError(403, 'This account is disabled. Contact the owner.');
    }
    setSessionCookie(req, res, accounts.createSession(user, { ip, userAgent }));
    accounts.log('signin', { user, ip, userAgent });
    res.json({ user: publicUser(accounts.userById(user.id)) });
  }));

  app.post('/api/auth/logout', (req, res) => {
    const user = accounts.sessionUser(readCookie(req));
    if (user) { accounts.endSession(user.session); accounts.log('signout', { user, ...who(req) }); }
    clearSessionCookie(req, res);
    res.json({ ok: true });
  });

  // Change your own password (also how a customer replaces a temporary password from the admin).
  // Every other session of this account is signed out.
  app.post('/api/auth/password', wrap(async (req, res) => {
    const user = accounts.sessionUser(readCookie(req));
    if (!user) throw new HttpError(401, 'Please sign in.', 'signed_out');
    const { ip, userAgent } = who(req);
    const { current, next } = req.body || {};
    if (accounts.recentFailures(user.username, ip).user >= MAX_FAILS_PER_USER) throw new HttpError(429, 'Too many wrong passwords. Wait 15 minutes and try again.');
    if (!(await accounts.checkLogin(user.username, current))) {
      accounts.log('failed', { user, ip, userAgent });
      throw new HttpError(400, 'Your current password is not correct.');
    }
    if (current === next) throw new HttpError(400, 'Choose a new password that is different from the current one.');
    await accounts.setPassword(user.id, next);
    accounts.endAllSessions(user.id, user.session);
    accounts.log('password_changed', { user, ip, userAgent });
    res.json({ ok: true });
  }));

  // Everything below needs a signed-in, active account.
  app.use('/api', (req, res, next) => {
    const token = readCookie(req);
    const user = accounts.sessionUser(token);
    if (!user) return next(new HttpError(401, 'Please sign in.', 'signed_out'));
    if (user.sessionRefreshed) setSessionCookie(req, res, token);
    if (user.must_change_password) return next(new HttpError(403, 'Choose a new password first.', 'must_change_password'));
    req.user = user;
    next();
  });
}
