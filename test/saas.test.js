// Accounts, sign-in, per-customer isolation and the owner's back office, end to end over HTTP.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startServer, client } from './helpers.js';

const OWNER = { username: 'owner', password: 'owner-test-password' };
let srv, owner, anon;
before(async () => {
  srv = await startServer({ env: { ADMIN_USERNAME: OWNER.username, ADMIN_PASSWORD: OWNER.password } });
  owner = client(srv.base);
  anon = client(srv.base);
  await owner.ok('POST', '/api/auth/login', OWNER);
});
after(() => srv?.stop());

const signup = async (username, password = `${username}-password-1`) => {
  const c = client(srv.base);
  await c.ok('POST', '/api/auth/signup', { username, password });
  return c;
};
const position = { strategy: 'Staking', protocol: 'SecretProtocol', chain: 'Base', currency: 'USD', entry_date: '2026-01-01', deposit: 5000, current_value: 5100, valuation_date: '2026-02-01' };

test('without signing in, the page loads but no data does', async () => {
  assert.equal((await fetch(`${srv.base}/`)).status, 200);
  assert.equal((await fetch(`${srv.base}/healthz`)).status, 200);
  for (const u of ['/api/positions', '/api/dashboard', '/api/wallets', '/api/prices', '/api/export', '/api/meta', '/api/admin/overview']) {
    const r = await anon.call('GET', u);
    assert.equal(r.status, 401, u);
    assert.equal(r.data.code, 'signed_out');
  }
  assert.deepEqual(await anon.ok('GET', '/api/auth/me'), { user: null, signupOpen: true });
});

test('sign-up checks the username and password', async () => {
  const c = client(srv.base);
  assert.equal((await c.call('POST', '/api/auth/signup', { username: 'ab', password: 'long-enough-pw' })).status, 400);
  assert.equal((await c.call('POST', '/api/auth/signup', { username: 'has space', password: 'long-enough-pw' })).status, 400);
  assert.equal((await c.call('POST', '/api/auth/signup', { username: 'shorty', password: 'short' })).status, 400);
  await c.ok('POST', '/api/auth/signup', { username: 'Carol', password: 'carol-password-1' });
  assert.equal((await c.ok('GET', '/api/auth/me')).user.username, 'carol'); // usernames are lowercase
  assert.equal((await client(srv.base).call('POST', '/api/auth/signup', { username: 'CAROL', password: 'other-password-1' })).status, 409);
});

test('the session cookie is HttpOnly and SameSite, and the password is not stored readably', async () => {
  const r = await client(srv.base).call('POST', '/api/auth/login', OWNER);
  assert.match(r.setCookie, /HttpOnly/i);
  assert.match(r.setCookie, /SameSite=Lax/i);
  const file = path.join(srv.dir, 'accounts.db');
  const raw = Buffer.concat([file, `${file}-wal`].filter((f) => fs.existsSync(f)).map((f) => fs.readFileSync(f)));
  assert.ok(!raw.includes(Buffer.from(OWNER.password)));
  assert.ok(raw.includes(Buffer.from('scrypt$')));
});

test('each customer has their own tracker: nothing of one is visible or changeable by another', async () => {
  const alice = await signup('alice');
  const bob = await signup('bob');
  const pos = await alice.ok('POST', '/api/positions', position);
  const wallet = await alice.ok('POST', '/api/wallets', { name: 'Alice Ledger', address: '0x7777777777777777777777777777777777777777' });
  await alice.ok('POST', '/api/prices', { symbol: 'ALICECOIN' });
  await alice.ok('PUT', '/api/prices/ETH', { usd_price: 1 });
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
  assert.equal((await c.call('POST', '/api/auth/login', { username: 'alice', password: 'not-her-password' })).status, 401);
  assert.equal((await c.call('POST', '/api/auth/login', { username: 'nobody-here', password: 'whatever-123' })).status, 401);
  await c.ok('POST', '/api/auth/login', { username: 'ALICE', password: 'alice-password-1' });
  assert.equal((await c.ok('GET', '/api/positions')).length, 1);
  const cookie = c.cookie;
  await c.ok('POST', '/api/auth/logout');
  assert.equal((await c.call('GET', '/api/positions')).status, 401);
  c.cookie = cookie; // the old cookie no longer works either
  assert.equal((await c.call('GET', '/api/positions')).status, 401);

  // After 8 wrong passwords in 15 minutes the username is locked out, even with the right password.
  await signup('dave');
  const attacker = client(srv.base);
  for (let i = 0; i < 8; i++) assert.equal((await attacker.call('POST', '/api/auth/login', { username: 'dave', password: `guess-${i}-xxxx` })).status, 401);
  assert.equal((await attacker.call('POST', '/api/auth/login', { username: 'dave', password: 'dave-password-1' })).status, 429);
});

test('changing your password signs out your other devices', async () => {
  const phone = await signup('erin');
  const laptop = client(srv.base);
  await laptop.ok('POST', '/api/auth/login', { username: 'erin', password: 'erin-password-1' });
  assert.equal((await phone.call('POST', '/api/auth/password', { current: 'wrong-password', next: 'erin-new-password' })).status, 400);
  assert.equal((await phone.call('POST', '/api/auth/password', { current: 'erin-password-1', next: 'short' })).status, 400);
  await phone.ok('POST', '/api/auth/password', { current: 'erin-password-1', next: 'erin-new-password' });
  assert.equal((await phone.call('GET', '/api/positions')).status, 200);
  assert.equal((await laptop.call('GET', '/api/positions')).status, 401);
  assert.equal((await client(srv.base).call('POST', '/api/auth/login', { username: 'erin', password: 'erin-password-1' })).status, 401);
  await client(srv.base).ok('POST', '/api/auth/login', { username: 'erin', password: 'erin-new-password' });
});

test('requests from other websites are refused', async () => {
  const alice = client(srv.base);
  await alice.ok('POST', '/api/auth/login', { username: 'alice', password: 'alice-password-1' });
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

test('short links open the Admin page and the sign-in and sign-up forms', async () => {
  for (const [from, to] of [['/admin', '/#/admin'], ['/signin', '/#/signin'], ['/login', '/#/signin'], ['/signup', '/#/signup']]) {
    const r = await fetch(`${srv.base}${from}`, { redirect: 'manual' });
    assert.equal(r.status, 302, from);
    assert.equal(r.headers.get('location'), to, from);
  }
  const home = await fetch(`${srv.base}/`).then((r) => r.text());
  assert.match(home, /<meta name="description"/);
});

test('customers cannot open the back office', async () => {
  const alice = client(srv.base);
  await alice.ok('POST', '/api/auth/login', { username: 'alice', password: 'alice-password-1' });
  for (const [m, u] of [['GET', '/api/admin/overview'], ['POST', '/api/admin/customers'], ['PUT', '/api/admin/settings'], ['POST', '/api/admin/customers/1/disable']]) {
    assert.equal((await alice.call(m, u, m === 'GET' ? null : {})).status, 403, `${m} ${u}`);
  }
});

test('the back office shows accounts, sign-ins and usage counts, not customers\' entries or amounts', async () => {
  const d = await owner.ok('GET', '/api/admin/overview');
  const alice = d.customers.find((c) => c.username === 'alice');
  assert.equal(alice.role, 'customer');
  assert.equal(alice.status, 'active');
  assert.ok(alice.logins >= 2);
  assert.ok(alice.failedLogins30d >= 1);
  assert.ok(alice.lastIp);
  assert.equal(alice.usage.positions, 1);
  assert.equal(alice.usage.portfolios, 2);
  assert.ok(alice.usage.sizeBytes > 0);
  assert.ok(!('password_hash' in alice) && !JSON.stringify(d).includes('scrypt$'));
  assert.ok(!JSON.stringify(d).includes('5000') && !JSON.stringify(d).includes('5100'), 'no amounts');
  assert.equal(d.kpis.customers, d.customers.filter((c) => c.role === 'customer').length);
  assert.ok(d.kpis.failed24h >= 9);
  assert.ok(d.insights.strategies.some((s) => s.name === 'Staking'));
  assert.ok(d.activity.some((e) => e.kind === 'signup' && e.username === 'alice'));
  assert.equal(d.daily.length, 30);
});

test('the owner adds an account; it starts with a one-time password that must be replaced', async () => {
  const { user, temporaryPassword } = await owner.ok('POST', '/api/admin/customers', { username: 'frank' });
  assert.equal(user.mustChangePassword, true);
  const frank = client(srv.base);
  await frank.ok('POST', '/api/auth/login', { username: 'frank', password: temporaryPassword });
  const blocked = await frank.call('GET', '/api/positions');
  assert.equal(blocked.status, 403);
  assert.equal(blocked.data.code, 'must_change_password');
  await frank.ok('POST', '/api/auth/password', { current: temporaryPassword, next: 'frank-own-password' });
  assert.deepEqual(await frank.ok('GET', '/api/positions'), []);
  assert.equal((await owner.call('POST', '/api/admin/customers', { username: 'frank' })).status, 409);
});

test('the owner resets a password, signs a customer out, disables and enables an account', async () => {
  const id = (await owner.ok('GET', '/api/admin/overview')).customers.find((c) => c.username === 'alice').id;
  const alice = client(srv.base);
  await alice.ok('POST', '/api/auth/login', { username: 'alice', password: 'alice-password-1' });

  await owner.ok('POST', `/api/admin/customers/${id}/sign-out`);
  assert.equal((await alice.call('GET', '/api/positions')).status, 401);

  await owner.ok('POST', `/api/admin/customers/${id}/disable`);
  const refused = await alice.call('POST', '/api/auth/login', { username: 'alice', password: 'alice-password-1' });
  assert.equal(refused.status, 403);
  await owner.ok('POST', `/api/admin/customers/${id}/enable`);
  await alice.ok('POST', '/api/auth/login', { username: 'alice', password: 'alice-password-1' });

  const { temporaryPassword } = await owner.ok('POST', `/api/admin/customers/${id}/reset-password`);
  assert.equal((await alice.call('GET', '/api/positions')).status, 401); // reset signs her out
  assert.equal((await alice.call('POST', '/api/auth/login', { username: 'alice', password: 'alice-password-1' })).status, 401);
  await alice.ok('POST', '/api/auth/login', { username: 'alice', password: temporaryPassword });
  await alice.ok('POST', '/api/auth/password', { current: temporaryPassword, next: 'alice-password-2' });
  assert.equal((await alice.ok('GET', '/api/positions'))[0].protocol, 'SecretProtocol'); // her data is untouched

  // The owner can't lock themselves out.
  const me = (await owner.ok('GET', '/api/auth/me')).user.id;
  for (const a of ['disable', 'reset-password']) assert.equal((await owner.call('POST', `/api/admin/customers/${me}/${a}`)).status, 400);
  assert.equal((await owner.call('DELETE', `/api/admin/customers/${me}`, { confirm: 'owner' })).status, 400);
});

test('closing sign-ups leaves only accounts the owner adds', async () => {
  await owner.ok('PUT', '/api/admin/settings', { signupOpen: false });
  assert.equal((await anon.ok('GET', '/api/auth/me')).signupOpen, false);
  assert.equal((await client(srv.base).call('POST', '/api/auth/signup', { username: 'gina', password: 'gina-password-1' })).status, 403);
  await owner.ok('PUT', '/api/admin/settings', { signupOpen: true });
  await signup('gina');
});

test('deleting an account removes it and its whole tracker, after typing the username', async () => {
  const hank = await signup('hank');
  await hank.ok('POST', '/api/positions', position);
  const { id } = (await owner.ok('GET', '/api/admin/overview')).customers.find((c) => c.username === 'hank');
  const file = path.join(srv.dir, 'tenants', `u${id}.db`);
  assert.ok(fs.existsSync(file));
  assert.equal((await owner.call('DELETE', `/api/admin/customers/${id}`, { confirm: 'wrong' })).status, 400);
  await owner.ok('DELETE', `/api/admin/customers/${id}`, { confirm: 'hank' });
  assert.ok(!fs.existsSync(file));
  assert.equal((await hank.call('GET', '/api/positions')).status, 401);
  assert.equal((await client(srv.base).call('POST', '/api/auth/login', { username: 'hank', password: 'hank-password-1' })).status, 401);
  // The username is free again, and a new account with it starts empty.
  const again = await signup('hank', 'hank-password-2');
  assert.deepEqual(await again.ok('GET', '/api/positions'), []);
  assert.ok((await owner.ok('GET', '/api/admin/overview')).activity.some((e) => e.kind === 'deleted' && e.username === 'hank' && e.by_user === 'owner'));
});
