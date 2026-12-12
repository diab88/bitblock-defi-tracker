// Customer accounts, sign-in, per-customer isolation and the admin's back office, end to end over HTTP.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startServer, client, adminClient, person, ADMIN, BACK_OFFICE } from './helpers.js';

let srv, anon, admin;
before(async () => {
  srv = await startServer();
  anon = client(srv.base);
});
after(() => srv?.stop());

// Signs up <name>@example.com; the account's username is made from the email address, so it is <name> too.
const signup = async (username, password = `${username}-password-1`) => {
  const c = client(srv.base);
  await c.ok('POST', '/api/auth/signup', { password, ...person(username) });
  return c;
};
// Switches an account to Pro as the back office does (that route is tested below), for tests that run before the
// admin has signed in.
const makePro = (username) => {
  const db = new DatabaseSync(path.join(srv.dir, 'accounts.db'));
  try { db.prepare("UPDATE users SET plan = 'pro' WHERE username = ?").run(username); } finally { db.close(); }
};
const position = { strategy: 'Staking', protocol: 'SecretProtocol', chain: 'Base', currency: 'USD', entry_date: '2026-01-01', deposit: 5000, current_value: 5100, valuation_date: '2026-02-01' };

test('without signing in, the page loads but no data does', async () => {
  assert.equal((await fetch(`${srv.base}/`)).status, 200);
  assert.equal((await fetch(`${srv.base}/healthz`)).status, 200);
  for (const u of ['/api/positions', '/api/dashboard', '/api/wallets', '/api/prices', '/api/export', '/api/meta']) {
    const r = await anon.call('GET', u);
    assert.equal(r.status, 401, u);
    assert.equal(r.data.code, 'signed_out');
  }
  assert.deepEqual(await anon.ok('GET', '/api/auth/me'), { user: null, signupOpen: true });
});

test('sign-up takes an email address and a password; each email address has one account', async () => {
  const c = client(srv.base);
  assert.equal((await c.call('POST', '/api/auth/signup', { ...person('shorty'), password: 'short' })).status, 400);
  await c.ok('POST', '/api/auth/signup', { ...person('Carol'), password: 'carol-password-1' });
  const me = (await c.ok('GET', '/api/auth/me')).user;
  assert.deepEqual([me.email, me.username, me.firstName], ['carol@example.com', 'carol', 'Test']); // emails are lowercase
  const again = await client(srv.base).call('POST', '/api/auth/signup', { ...person('CAROL'), password: 'other-password-1' });
  assert.equal(again.status, 409);
  assert.match(again.data.error, /already exists/);
  // The username is made from the address and never shown to the customer; it doesn't have to be free beforehand.
  const other = client(srv.base);
  await other.ok('POST', '/api/auth/signup', { ...person('x'), email: 'Carol@Other.org', password: 'carol-password-2' });
  assert.equal((await other.ok('GET', '/api/auth/me')).user.username, 'carol2');
  await other.ok('POST', '/api/auth/signup', { ...person('x'), email: 'a+b@mail.example', password: 'ab-password-12' });
  assert.equal((await other.ok('GET', '/api/auth/me')).user.username, 'userab');
});

test('the session cookie is HttpOnly and SameSite, and the password is not stored readably', async () => {
  const r = await client(srv.base).call('POST', '/api/auth/signup', { ...person('dora'), username: 'dora', password: 'dora-password-1' });
  assert.match(r.setCookie, /HttpOnly/i);
  assert.match(r.setCookie, /SameSite=Lax/i);
  const file = path.join(srv.dir, 'accounts.db');
  const raw = Buffer.concat([file, `${file}-wal`].filter((f) => fs.existsSync(f)).map((f) => fs.readFileSync(f)));
  assert.ok(!raw.includes(Buffer.from('dora-password-1')));
  assert.ok(raw.includes(Buffer.from('scrypt$')));
});

test('each customer has their own tracker: nothing of one is visible or changeable by another', async () => {
  const alice = await signup('alice');
  const bob = await signup('bob');
  const pos = await alice.ok('POST', '/api/positions', position);
  const wallet = await alice.ok('POST', '/api/wallets', { name: 'Alice Ledger', address: '0x7777777777777777777777777777777777777777' });
  await alice.ok('POST', '/api/prices', { symbol: 'ALICECOIN' });
  await alice.ok('PUT', '/api/prices/ETH', { usd_price: 1 });
  makePro('alice');
  await alice.ok('POST', '/api/portfolios', { name: 'Alice second' });

  // Bob starts empty and sees none of it.
  assert.deepEqual(await bob.ok('GET', '/api/positions'), []);
  assert.deepEqual(await bob.ok('GET', '/api/wallets'), []);
  assert.deepEqual((await bob.ok('GET', '/api/portfolios')).portfolios.map((p) => p.name), ['Main portfolio']);
  const bobPrices = await bob.ok('GET', '/api/prices');
  assert.ok(!bobPrices.some((p) => p.symbol === 'ALICECOIN'));
  assert.notEqual(bobPrices.find((p) => p.symbol === 'ETH').usd_price, 1);
  assert.equal((await bob.ok('GET', '/api/dashboard')).kpis.positions, 0);
  const bobBackup = await bob.ok('GET', '/api/export');
  assert.ok(!JSON.stringify(bobBackup).includes('SecretProtocol'));

  // Alice's ids mean nothing in Bob's tracker, whatever he sends.
  for (const [m, u, b] of [['GET', `/api/positions/${pos.id}/series`], ['PUT', `/api/positions/${pos.id}`, { deposit: 1 }], ['DELETE', `/api/positions/${pos.id}`],
    ['POST', `/api/positions/${pos.id}/events`, { type: 'valuation', date: '2026-03-01', amount: 1 }], ['PUT', `/api/wallets/${wallet.id}`, { name: 'x' }], ['DELETE', `/api/wallets/${wallet.id}`]]) {
    assert.equal((await bob.call(m, u, b)).status, 404, `${m} ${u}`);
  }
  // Restoring a backup replaces only Bob's own data.
  await bob.ok('POST', '/api/import', { version: 2, portfolios: [{ id: 1, name: 'Bob main' }], positions: [{ id: pos.id, portfolio_id: 1, strategy: 'Vault', deposit: 1 }], events: [], wallets: [] });
  const a = await alice.ok('GET', '/api/positions');
  assert.equal(a.length, 1);
  assert.equal(a[0].protocol, 'SecretProtocol');
  assert.equal(a[0].deposit, 5000);
  assert.equal((await alice.ok('GET', '/api/prices')).find((p) => p.symbol === 'ETH').usd_price, 1);
  // Each customer's data is its own file.
  assert.ok(fs.readdirSync(path.join(srv.dir, 'tenants')).filter((f) => f.endsWith('.db')).length >= 3);
});

test('signing in and out; wrong passwords are refused and limited', async () => {
  const c = client(srv.base);
  const wrong = await c.call('POST', '/api/auth/login', { login: 'alice@example.com', password: 'not-her-password' });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.data.error, 'Wrong email address or password.');
  assert.equal((await c.call('POST', '/api/auth/login', { login: 'nobody@example.com', password: 'whatever-123' })).status, 401);
  assert.equal((await c.call('POST', '/api/auth/login', { login: '', password: 'whatever-123' })).status, 400);
  await c.ok('POST', '/api/auth/login', { login: ' ALICE@Example.com ', password: 'alice-password-1' });
  assert.equal((await c.ok('GET', '/api/positions')).length, 1);
  const cookie = c.cookie;
  await c.ok('POST', '/api/auth/logout');
  assert.equal((await c.call('GET', '/api/positions')).status, 401);
  c.cookie = cookie; // the old cookie no longer works either
  assert.equal((await c.call('GET', '/api/positions')).status, 401);

  // After 8 wrong passwords in 15 minutes the username is locked out, even with the right password.
  await signup('dave');
  const attacker = client(srv.base);
  for (let i = 0; i < 8; i++) assert.equal((await attacker.call('POST', '/api/auth/login', { login: 'dave@example.com', password: `guess-${i}-xxxx` })).status, 401);
  assert.equal((await attacker.call('POST', '/api/auth/login', { login: 'dave@example.com', password: 'dave-password-1' })).status, 429);
});

test('changing your password signs out your other devices', async () => {
  const phone = await signup('erin');
  const laptop = client(srv.base);
  await laptop.ok('POST', '/api/auth/login', { login: 'erin@example.com', password: 'erin-password-1' });
  assert.equal((await phone.call('POST', '/api/auth/password', { current: 'wrong-password', next: 'erin-new-password' })).status, 400);
  assert.equal((await phone.call('POST', '/api/auth/password', { current: 'erin-password-1', next: 'short' })).status, 400);
  await phone.ok('POST', '/api/auth/password', { current: 'erin-password-1', next: 'erin-new-password' });
  assert.equal((await phone.call('GET', '/api/positions')).status, 200);
  assert.equal((await laptop.call('GET', '/api/positions')).status, 401);
  assert.equal((await client(srv.base).call('POST', '/api/auth/login', { login: 'erin@example.com', password: 'erin-password-1' })).status, 401);
  await client(srv.base).ok('POST', '/api/auth/login', { login: 'erin@example.com', password: 'erin-new-password' });
});

test('requests from other websites are refused', async () => {
  const alice = client(srv.base);
  await alice.ok('POST', '/api/auth/login', { login: 'alice@example.com', password: 'alice-password-1' });
  const r = await alice.call('POST', '/api/wallets', { name: 'from evil' }, null, { origin: 'https://evil.example' });
  assert.equal(r.status, 403);
  assert.ok(!(await alice.ok('GET', '/api/wallets')).some((w) => w.name === 'from evil'));
  await alice.ok('POST', '/api/wallets', { name: 'from here' }, null, { origin: srv.base });
});

test('security headers are set on every response', async () => {
  const r = await fetch(`${srv.base}/`);
  assert.match(r.headers.get('content-security-policy'), /script-src 'self'/);
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r.headers.get('x-powered-by'), null);
});

test('short links open the sign-in and sign-up forms; there is no /admin', async () => {
  for (const [from, to] of [['/signin', '/#/signin'], ['/login', '/#/signin'], ['/signup', '/#/signup']]) {
    const r = await fetch(`${srv.base}${from}`, { redirect: 'manual' });
    assert.equal(r.status, 302, from);
    assert.equal(r.headers.get('location'), to, from);
  }
  const home = await fetch(`${srv.base}/`).then((r) => r.text());
  assert.match(home, /<meta name="description"/);
  assert.ok(!home.includes(BACK_OFFICE) && !(await fetch(`${srv.base}/app.js`).then((r) => r.text())).includes(BACK_OFFICE), 'no link to the back office');
  for (const u of ['/admin', '/admin/', '/api/admin/overview']) assert.equal((await fetch(`${srv.base}${u}`, { redirect: 'manual' })).status, u.startsWith('/api') ? 401 : 404, u);
});

// ---------- the back office ----------
const office = (u) => `${srv.base}/${BACK_OFFICE}${u}`;

test('the back office has its own address; the admin chooses the password at the first sign-in', async () => {
  const page = await fetch(office('/'));
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Back office/);
  assert.match(page.headers.get('x-robots-tag'), /noindex/);
  assert.equal((await fetch(office(''), { redirect: 'manual' })).status, 301);

  const c = client(srv.base, `/${BACK_OFFICE}/api`);
  assert.deepEqual(await c.ok('GET', '/session'), { admin: null });
  assert.equal((await c.ok('POST', '/start', { username: 'Diablo_Defi' })).next, 'choose-password');
  assert.equal((await c.ok('POST', '/start', { username: 'diablo_defi' })).next, 'choose-password'); // any capitals
  assert.equal((await c.ok('POST', '/start', { username: 'alice' })).next, 'password');            // reveals nothing else
  assert.equal((await c.call('GET', '/overview')).status, 401);
  assert.equal((await c.call('POST', '/setup', { username: 'someone', password: 'long-enough-pw' })).status, 400);
  assert.equal((await c.call('POST', '/setup', { username: 'Diablo_Defi', password: 'short' })).status, 400);

  const r = await c.call('POST', '/setup', { username: 'Diablo_Defi', password: ADMIN.password });
  assert.equal(r.status, 201);
  assert.match(r.setCookie, /^bb_admin=/);
  assert.match(r.setCookie, new RegExp(`Path=/${BACK_OFFICE}`));
  assert.match(r.setCookie, /HttpOnly/i);
  assert.match(r.setCookie, /SameSite=Strict/i);
  assert.equal((await c.ok('GET', '/session')).admin.username, 'Diablo_Defi');

  // The password is saved: nobody can choose it again, and from now on it is asked for.
  assert.equal((await client(srv.base, `/${BACK_OFFICE}/api`).call('POST', '/setup', { username: 'Diablo_Defi', password: 'another-password' })).status, 409);
  assert.equal((await c.ok('POST', '/start', { username: 'Diablo_Defi' })).next, 'password');
  const again = client(srv.base, `/${BACK_OFFICE}/api`);
  assert.equal((await again.call('POST', '/login', { username: 'Diablo_Defi', password: 'another-password' })).status, 401);
  await again.ok('POST', '/login', { username: 'DIABLO_DEFI', password: ADMIN.password });
  admin = c;
});

test('only the admin signs in to the back office, and only there; there is no second admin', async () => {
  // A customer can't sign in to the back office, and their cookie doesn't open it.
  const alice = client(srv.base);
  await alice.ok('POST', '/api/auth/login', { login: 'alice@example.com', password: 'alice-password-1' });
  assert.equal((await client(srv.base, `/${BACK_OFFICE}/api`).call('POST', '/login', { username: 'alice', password: 'alice-password-1' })).status, 401);
  assert.equal((await fetch(office('/api/overview'), { headers: { cookie: alice.cookie } })).status, 401);
  assert.equal((await alice.call('GET', '/api/admin/overview')).status, 404);
  // The admin can't sign in on the customer pages, has no tracker, and its name can't be taken by a customer.
  assert.equal((await client(srv.base).call('POST', '/api/auth/login', ADMIN)).status, 401);
  assert.equal((await fetch(`${srv.base}/api/positions`, { headers: { cookie: `bb_admin=${admin.jar.bb_admin}` } })).status, 401);
  const lookalike = client(srv.base);
  await lookalike.ok('POST', '/api/auth/signup', { ...person('diablo_defi'), password: 'customer-password' });
  assert.equal((await lookalike.ok('GET', '/api/auth/me')).user.username, 'diablo_defi2');
  // Accounts added in the back office are always customers.
  const { username, temporaryPassword } = await admin.ok('POST', '/customers', { username: 'ivan', role: 'admin' });
  assert.equal(username, 'ivan');
  assert.equal((await client(srv.base, `/${BACK_OFFICE}/api`).call('POST', '/login', { username: 'ivan', password: temporaryPassword })).status, 401);
});

test('the back office shows customers, sign-ins, devices and usage counts, never amounts', async () => {
  const d = await admin.ok('GET', '/overview');
  assert.equal(d.admin.username, 'Diablo_Defi');
  const alice = d.customers.find((c) => c.username === 'alice');
  assert.equal(alice.status, 'active');
  assert.ok(alice.logins >= 2 && alice.logins30d >= 2);
  assert.ok(alice.failedLogins30d >= 1);
  assert.ok(alice.daysActive30d >= 1);
  assert.ok(alice.lastIp);
  assert.ok(alice.lastDevice);
  assert.equal(alice.usage.positions, 1);
  assert.equal(alice.usage.portfolios, 2);
  assert.equal(alice.usage.added30d, 1);
  assert.ok(alice.usage.sizeBytes > 0);
  assert.ok(!d.customers.some((c) => c.username.toLowerCase() === 'diablo_defi'), 'the admin is not a customer');
  assert.ok(!JSON.stringify(d).includes('scrypt$') && !JSON.stringify(d).includes('password_hash'));
  assert.ok(!JSON.stringify(d).includes('5000') && !JSON.stringify(d).includes('5100'), 'no amounts');
  assert.equal(d.kpis.customers, d.customers.length);
  assert.ok(d.kpis.activeToday >= 3);
  assert.ok(d.kpis.failed24h >= 9);
  assert.ok(d.kpis.devices >= 3);
  assert.equal(d.daily.length, 30);
  assert.ok(d.daily.at(-1).active >= 3);
  assert.equal(d.hours.length, 24);
  assert.ok(d.devices.types.length && d.devices.browsers.length && d.devices.systems.length);
  assert.ok(d.adoption.withPositions >= 1);
  assert.ok(d.insights.strategies.some((s) => s.name === 'Staking'));
  assert.ok(d.attention.some((x) => x.username === 'ivan' && x.kind === 'temporary'));
  assert.ok(d.activity.some((e) => e.kind === 'signup' && e.username === 'alice'));
  assert.ok(d.activity.some((e) => e.kind === 'admin_password_set') && d.activity.some((e) => e.kind === 'admin_signin'));
  assert.deepEqual(d.legacy, { available: false, adopted: null });
  assert.equal((await admin.call('POST', '/legacy/adopt', { username: 'nobody' })).status, 409);

  const csv = await fetch(office('/api/customers.csv'), { headers: { cookie: `bb_admin=${admin.jar.bb_admin}` } });
  assert.match(csv.headers.get('content-type'), /text\/csv/);
  const lines = (await csv.text()).split('\n');
  assert.match(lines[0], /^Username,First name,Last name,Email,Plan,Status,Created/);
  assert.ok(lines.some((l) => l.startsWith('alice,Test,Customer,alice@example.com,Pro,active,')));
});

test('one customer in detail: their devices, which can be signed out one at a time', async () => {
  const id = (await admin.ok('GET', '/overview')).customers.find((c) => c.username === 'bob').id;
  const laptop = client(srv.base);
  await laptop.ok('POST', '/api/auth/login', { login: 'bob@example.com', password: 'bob-password-1' }, null, { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15' });
  const phone = client(srv.base);
  await phone.ok('POST', '/api/auth/login', { login: 'bob@example.com', password: 'bob-password-1' }, null, { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1' });
  const d = await admin.ok('GET', `/customers/${id}`);
  assert.equal(d.customer.username, 'bob');
  assert.ok(d.sessions.some((s) => s.device === 'Safari · iOS · Mobile'));
  assert.ok(d.sessions.some((s) => s.device === 'Safari · macOS · Desktop'));
  assert.ok(d.activity.some((e) => e.kind === 'signin'));
  const phoneSession = d.sessions.find((s) => s.device.includes('iOS'));
  await admin.ok('POST', `/customers/${id}/sessions/${phoneSession.id}/end`);
  assert.equal((await phone.call('GET', '/api/positions')).status, 401);
  assert.equal((await laptop.call('GET', '/api/positions')).status, 200);
  assert.equal((await admin.call('POST', `/customers/${id}/sessions/${phoneSession.id}/end`)).status, 404);
  assert.equal((await admin.call('GET', '/customers/99999')).status, 404);
});

test('the admin adds a customer by email; it starts with a one-time password that must be replaced', async () => {
  assert.equal((await admin.call('POST', '/customers', { firstName: 'Frank' })).status, 400); // the email is needed
  const { username, email, temporaryPassword } = await admin.ok('POST', '/customers', { email: 'Frank@Example.com' });
  assert.deepEqual([username, email], ['frank', 'frank@example.com']);
  const frank = client(srv.base);
  await frank.ok('POST', '/api/auth/login', { login: 'frank@example.com', password: temporaryPassword });
  const blocked = await frank.call('GET', '/api/positions');
  assert.equal(blocked.status, 403);
  assert.equal(blocked.data.code, 'must_change_password');
  await frank.ok('POST', '/api/auth/password', { current: temporaryPassword, next: 'frank-own-password' });
  assert.deepEqual(await frank.ok('GET', '/api/positions'), []);
  assert.equal((await admin.call('POST', '/customers', { email: 'frank@example.com' })).status, 409);
  assert.equal((await client(srv.base).call('POST', '/api/auth/signup', { ...person('frank'), password: 'frank-password-2' })).status, 409);
});

test('sign-up asks for first name, last name and email address', async () => {
  const c = client(srv.base);
  const base = { password: 'hanna-password-1', firstName: 'Hanna', lastName: 'Berg', email: 'hanna@example.com' };
  for (const [field, value, message] of [['firstName', '', /first name/], ['lastName', '  ', /last name/], ['email', undefined, /email address/],
    ['email', 'not-an-email', /valid email/], ['email', 'hanna@localhost', /valid email/], ['firstName', 'x'.repeat(61), /at most 60/]]) {
    const r = await c.call('POST', '/api/auth/signup', { ...base, [field]: value });
    assert.equal(r.status, 400, `${field}=${value}`);
    assert.match(r.data.error, message);
  }
  await c.ok('POST', '/api/auth/signup', { ...base, firstName: '  Hanna  Maria ', email: ' Hanna.Berg@Example.COM ' });

  // The back office shows them, cleaned up, and she signs in with the address in any capitals.
  const hanna = (await admin.ok('GET', '/overview')).customers.find((x) => x.email === 'hanna.berg@example.com');
  assert.deepEqual([hanna.firstName, hanna.lastName, hanna.email], ['Hanna Maria', 'Berg', 'hanna.berg@example.com']);
  const detail = await admin.ok('GET', `/customers/${hanna.id}`);
  assert.equal(detail.customer.email, 'hanna.berg@example.com');
  await client(srv.base).ok('POST', '/api/auth/login', { login: 'HANNA.BERG@example.com', password: 'hanna-password-1' });
});

test('the admin adds name and email when creating a customer, and corrects them later', async () => {
  await admin.ok('POST', '/customers', { username: 'nadia', firstName: 'Nadia', lastName: 'Petrova', email: 'nadia@example.com' });
  await admin.ok('POST', '/customers', { username: 'jules' }); // still possible through the API: signs in with the username
  let list = (await admin.ok('GET', '/overview')).customers;
  const nadia = list.find((x) => x.username === 'nadia');
  const jules = list.find((x) => x.username === 'jules');
  assert.equal(nadia.email, 'nadia@example.com');
  assert.deepEqual([jules.firstName, jules.lastName, jules.email], [null, null, null]);

  const r = await admin.ok('PUT', `/customers/${jules.id}/details`, { firstName: '=SUM(A1)', lastName: 'Verne', email: 'Jules@Example.com' });
  assert.equal(r.customer.email, 'jules@example.com');
  assert.equal((await admin.call('PUT', `/customers/${jules.id}/details`, { email: 'nope' })).status, 400);
  // An email address can be changed, not removed (it is how they sign in), and can't be another account's.
  assert.equal((await admin.call('PUT', `/customers/${nadia.id}/details`, { firstName: 'Nadia', email: '' })).status, 400);
  assert.equal((await admin.call('PUT', `/customers/${nadia.id}/details`, { firstName: 'Nadia', email: 'JULES@example.com' })).status, 409);
  await admin.ok('PUT', `/customers/${nadia.id}/details`, { firstName: 'Nadia', lastName: '', email: 'nadia.p@example.com' }); // empty clears
  list = (await admin.ok('GET', '/overview')).customers;
  assert.deepEqual(['firstName', 'lastName', 'email'].map((k) => list.find((x) => x.username === 'nadia')[k]), ['Nadia', null, 'nadia.p@example.com']);
  assert.ok((await admin.ok('GET', `/customers/${jules.id}`)).activity.some((a) => a.kind === 'details_changed' && a.by_user === 'Diablo_Defi'));

  // The CSV has the columns; a name that looks like a formula stays text in spreadsheet programs.
  const res = await fetch(`${srv.base}/${BACK_OFFICE}/api/customers.csv`, { headers: { cookie: Object.entries(admin.jar).map(([k, v]) => `${k}=${v}`).join('; ') } });
  const csv = await res.text();
  assert.match(csv.split('\n')[0], /^Username,First name,Last name,Email,Plan,Status/);
  assert.match(csv, /\njules,'=SUM\(A1\),Verne,jules@example\.com,Basic,active/);
});

test('new accounts are on Basic with one portfolio; adding portfolios is for Pro, which the admin switches on', async () => {
  const pia = await signup('pia');
  assert.equal((await pia.ok('GET', '/api/auth/me')).user.plan, 'basic');
  assert.equal((await pia.ok('GET', '/api/meta')).plan, 'basic');
  const no = await pia.call('POST', '/api/portfolios', { name: 'Second' });
  assert.equal(no.status, 403);
  assert.equal(no.data.code, 'pro_required');
  assert.equal(no.data.error, 'Adding portfolios is a Pro feature. It will be released soon.');
  // A backup can't add portfolios either; one with a single portfolio still restores, and renaming is fine.
  const backup = (...names) => ({ version: 2, portfolios: names.map((name, i) => ({ id: i + 1, name })), positions: [], wallets: [], events: [] });
  assert.equal((await pia.call('POST', '/api/import', backup('A', 'B'))).status, 403);
  await pia.ok('POST', '/api/import', backup('Mine'));
  const [main] = (await pia.ok('GET', '/api/portfolios')).portfolios;
  await pia.ok('PUT', `/api/portfolios/${main.id}`, { name: 'Pia main' });

  // The admin switches the account to Pro: it takes effect at once, without signing in again.
  const id = (await admin.ok('GET', '/overview')).customers.find((c) => c.username === 'pia').id;
  assert.equal((await admin.call('PUT', `/customers/${id}/plan`, { plan: 'gold' })).status, 400);
  assert.equal((await admin.ok('PUT', `/customers/${id}/plan`, { plan: 'pro' })).customer.plan, 'pro');
  assert.equal((await pia.ok('GET', '/api/meta')).plan, 'pro');
  await pia.ok('POST', '/api/portfolios', { name: 'Second' });
  assert.equal((await admin.ok('GET', '/overview')).kpis.pro, 2); // alice and pia

  // Back to Basic: both portfolios stay, but no new one; a backup with no more portfolios than that restores.
  await admin.ok('PUT', `/customers/${id}/plan`, { plan: 'basic' });
  await admin.ok('PUT', `/customers/${id}/plan`, { plan: 'basic' }); // no change, nothing logged
  assert.deepEqual((await pia.ok('GET', '/api/portfolios')).portfolios.map((p) => p.name), ['Pia main', 'Second']);
  assert.equal((await pia.call('POST', '/api/portfolios', { name: 'Third' })).status, 403);
  await pia.ok('POST', '/api/import', backup('A', 'B'));
  assert.equal((await pia.call('POST', '/api/import', backup('A', 'B', 'C'))).status, 403);
  const b = (await pia.ok('GET', '/api/portfolios')).portfolios.find((p) => p.name === 'B');
  await pia.ok('DELETE', `/api/portfolios/${b.id}`); // deleting an empty one is fine
  assert.equal((await pia.call('POST', '/api/import', backup('A', 'B'))).status, 403);

  const kinds = (await admin.ok('GET', `/customers/${id}`)).activity.filter((a) => a.kind.startsWith('plan_'));
  assert.deepEqual(kinds.map((a) => [a.kind, a.by_user]), [['plan_basic', 'Diablo_Defi'], ['plan_pro', 'Diablo_Defi']]);
});

test('the admin resets a password, signs a customer out, disables and enables an account', async () => {
  const id = (await admin.ok('GET', '/overview')).customers.find((c) => c.username === 'alice').id;
  const alice = client(srv.base);
  await alice.ok('POST', '/api/auth/login', { login: 'alice@example.com', password: 'alice-password-1' });

  await admin.ok('POST', `/customers/${id}/sign-out`);
  assert.equal((await alice.call('GET', '/api/positions')).status, 401);

  await admin.ok('POST', `/customers/${id}/disable`);
  const refused = await alice.call('POST', '/api/auth/login', { login: 'alice@example.com', password: 'alice-password-1' });
  assert.equal(refused.status, 403);
  await admin.ok('POST', `/customers/${id}/enable`);
  await alice.ok('POST', '/api/auth/login', { login: 'alice@example.com', password: 'alice-password-1' });

  const { temporaryPassword } = await admin.ok('POST', `/customers/${id}/reset-password`);
  assert.equal((await alice.call('GET', '/api/positions')).status, 401); // reset signs her out
  assert.equal((await alice.call('POST', '/api/auth/login', { login: 'alice@example.com', password: 'alice-password-1' })).status, 401);
  await alice.ok('POST', '/api/auth/login', { login: 'alice@example.com', password: temporaryPassword });
  await alice.ok('POST', '/api/auth/password', { current: temporaryPassword, next: 'alice-password-2' });
  assert.equal((await alice.ok('GET', '/api/positions'))[0].protocol, 'SecretProtocol'); // her data is untouched
});

test('closing sign-ups leaves only accounts the admin adds', async () => {
  await admin.ok('PUT', '/settings', { signupOpen: false });
  assert.equal((await anon.ok('GET', '/api/auth/me')).signupOpen, false);
  assert.equal((await client(srv.base).call('POST', '/api/auth/signup', { ...person('gina'), username: 'gina', password: 'gina-password-1' })).status, 403);
  await admin.ok('PUT', '/settings', { signupOpen: true });
  await signup('gina');
});

test('deleting an account removes it and its whole tracker, after typing the email address', async () => {
  const hank = await signup('hank');
  await hank.ok('POST', '/api/positions', position);
  const { id } = (await admin.ok('GET', '/overview')).customers.find((c) => c.username === 'hank');
  const file = path.join(srv.dir, 'tenants', `u${id}.db`);
  assert.ok(fs.existsSync(file));
  assert.equal((await admin.call('DELETE', `/customers/${id}`, { confirm: 'wrong' })).status, 400);
  assert.equal((await admin.call('DELETE', `/customers/${id}`, { confirm: 'hank' })).status, 400);
  await admin.ok('DELETE', `/customers/${id}`, { confirm: ' Hank@Example.com ' });
  assert.ok(!fs.existsSync(file));
  assert.equal((await hank.call('GET', '/api/positions')).status, 401);
  assert.equal((await client(srv.base).call('POST', '/api/auth/login', { login: 'hank@example.com', password: 'hank-password-1' })).status, 401);
  // The email address is free again, and a new account with it starts empty.
  const again = await signup('hank', 'hank-password-2');
  assert.deepEqual(await again.ok('GET', '/api/positions'), []);
  assert.ok((await admin.ok('GET', '/overview')).activity.some((e) => e.kind === 'deleted' && e.username === 'hank' && e.by_user === 'Diablo_Defi'));
});

test('the admin changes the password; other back-office sessions are signed out', async () => {
  const other = await adminClient(srv.base);
  assert.equal((await admin.call('POST', '/password', { current: 'wrong-password', next: 'admin-new-password' })).status, 400);
  await admin.ok('POST', '/password', { current: ADMIN.password, next: 'admin-new-password' });
  assert.equal((await other.call('GET', '/overview')).status, 401);
  assert.equal((await admin.call('GET', '/overview')).status, 200);
  await adminClient(srv.base, 'admin-new-password');
  await admin.ok('POST', '/logout');
  assert.equal((await admin.call('GET', '/overview')).status, 401);
});

test('wrong admin passwords are limited', async () => {
  // Last: this locks the back-office sign-in from this address for 15 minutes.
  // Earlier tests already made a few wrong attempts; at most 5 per address are allowed in 15 minutes.
  const c = client(srv.base, `/${BACK_OFFICE}/api`);
  let tries = 0, status;
  do { status = (await c.call('POST', '/login', { username: ADMIN.username, password: `guess-${tries}-xxxxxx` })).status; tries++; } while (status === 401 && tries < 10);
  assert.equal(status, 429);
  assert.ok(tries <= 5, `${tries} tries`);
  assert.equal((await c.call('POST', '/login', { username: ADMIN.username, password: 'admin-new-password' })).status, 429); // even the right one
});

test('accounts made before 3.2 keep working, with an empty name and email', async () => {
  const seed = (dir) => {
    const db = new DatabaseSync(path.join(dir, 'accounts.db'));
    db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'customer', status TEXT NOT NULL DEFAULT 'active', must_change_password INTEGER NOT NULL DEFAULT 0,
      created_by TEXT NOT NULL DEFAULT 'signup', created_at TEXT NOT NULL DEFAULT (datetime('now')), last_login_at TEXT, last_seen_at TEXT,
      login_count INTEGER NOT NULL DEFAULT 0)`);
    db.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)').run('oldtimer', 'scrypt$x');
    db.close();
  };
  const s = await startServer({ seed });
  try {
    const bo = await adminClient(s.base);
    const old = (await bo.ok('GET', '/overview')).customers.find((x) => x.username === 'oldtimer');
    assert.deepEqual([old.firstName, old.lastName, old.email, old.plan], [null, null, null, 'basic']);
    // Without an email address it signs in with its username; once the admin adds one, with the address.
    const { temporaryPassword } = await bo.ok('POST', `/customers/${old.id}/reset-password`);
    await client(s.base).ok('POST', '/api/auth/login', { login: 'OldTimer', password: temporaryPassword });
    await bo.ok('PUT', `/customers/${old.id}/details`, { firstName: 'Olga', lastName: 'Old', email: 'olga@example.com' });
    assert.equal((await bo.ok('GET', `/customers/${old.id}`)).customer.email, 'olga@example.com');
    await client(s.base).ok('POST', '/api/auth/login', { login: 'olga@example.com', password: temporaryPassword });
  } finally { s.stop(); }
});

test('accounts from 3.2–3.4 that share an email address still start, and sign in with their username', async () => {
  const seed = (dir) => {
    const db = new DatabaseSync(path.join(dir, 'accounts.db'));
    db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'customer', status TEXT NOT NULL DEFAULT 'active', must_change_password INTEGER NOT NULL DEFAULT 0,
      created_by TEXT NOT NULL DEFAULT 'signup', created_at TEXT NOT NULL DEFAULT (datetime('now')), last_login_at TEXT, last_seen_at TEXT,
      login_count INTEGER NOT NULL DEFAULT 0, first_name TEXT, last_name TEXT, email TEXT)`);
    for (const u of ['twin1', 'twin2']) db.prepare('INSERT INTO users (username, password_hash, email) VALUES (?, ?, ?)').run(u, 'scrypt$x', 'twins@example.com');
    db.close();
  };
  const s = await startServer({ seed });
  try {
    assert.match(s.output(), /share an email address/);
    const bo = await adminClient(s.base);
    const twin2 = (await bo.ok('GET', '/overview')).customers.find((x) => x.username === 'twin2');
    const { temporaryPassword } = await bo.ok('POST', `/customers/${twin2.id}/reset-password`);
    const c = client(s.base);
    await c.ok('POST', '/api/auth/login', { login: 'twin2', password: temporaryPassword });
    assert.equal((await c.ok('GET', '/api/auth/me')).user.username, 'twin2');
    await bo.ok('PUT', `/customers/${twin2.id}/details`, { email: 'twin2@example.com' });
    await client(s.base).ok('POST', '/api/auth/login', { login: 'twin2@example.com', password: temporaryPassword });
  } finally { s.stop(); }
});

test('the back office address is random unless ADMIN_PATH is set, and must be hard to guess', async () => {
  const other = await startServer({ env: { ADMIN_PATH: '' } });
  try {
    const found = /Back office \(keep this address private\): (\S+)/.exec(other.output())?.[1];
    assert.match(found, /\/bo-[a-z0-9]{16}\/$/);
    assert.equal((await fetch(found.replace(/^http:\/\/localhost:\d+/, other.base))).status, 200);
    assert.equal((await fetch(`${other.base}/${BACK_OFFICE}/`)).status, 404);
  } finally { other.stop(); }
  await assert.rejects(startServer({ env: { ADMIN_PATH: 'admin' } }), /not valid/);
  await assert.rejects(startServer({ env: { ADMIN_PATH: 'short' } }), /not valid/);
});

test('the log shows the address people use: fly.dev on Fly.io, or PUBLIC_URL', async () => {
  const backOffice = (s) => /Back office \(keep this address private\): (\S+)/.exec(s.output())?.[1];
  for (const [env, expected] of [
    [{ FLY_APP_NAME: 'my-tracker' }, `https://my-tracker.fly.dev/${BACK_OFFICE}/`],
    [{ FLY_APP_NAME: 'my-tracker', PUBLIC_URL: 'https://tracker.example.com/' }, `https://tracker.example.com/${BACK_OFFICE}/`],
    [{ PUBLIC_URL: 'not an address' }, new RegExp(`^http://localhost:\\d+/${BACK_OFFICE}/$`)],
  ]) {
    const s = await startServer({ env });
    try {
      if (expected instanceof RegExp) assert.match(backOffice(s), expected);
      else assert.equal(backOffice(s), expected);
    } finally { s.stop(); }
  }
});
