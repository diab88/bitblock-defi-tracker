// End-to-end API tests: a real server on a throwaway database, no network.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../server/db.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'defi-api-test-'));
const PORT = 18000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
let server;

// A position tracked by an older version that synced from Zerion: linked to a synced item, with synced valuations.
const SYNCED_KEY = 'zerion|0x1111111111111111111111111111111111111111|Aave|Base';
before(async () => {
  const db = openDb(path.join(dir, 'test.db'));
  const w = db.prepare("INSERT INTO wallets (portfolio_id, name, address, kind, source, track_from) VALUES (1, 'Old synced', '0x5555555555555555555555555555555555555555', 'evm', 'metamask', '2026-01-01')").run().lastInsertRowid;
  const p = db.prepare("INSERT INTO positions (portfolio_id, wallet_id, strategy, protocol, chain, currency, entry_date, deposit, debank_key) VALUES (1, ?, 'Lending / Supply', 'Synced-pos', 'Base', 'USD', '2026-01-01', 1000, ?)").run(w, SYNCED_KEY).lastInsertRowid;
  for (const [date, amount] of [['2026-01-01', 1000], ['2026-02-01', 1040]]) db.prepare("INSERT INTO events (position_id, type, date, amount, note, source) VALUES (?, 'valuation', ?, ?, 'Zerion sync', 'zerion')").run(p, date, amount);
  db.prepare("INSERT INTO debank_snapshots (wallet_id, provider, total_usd, items) VALUES (?, 'zerion', 1040, '[]')").run(w);
  db.close();
  server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/index.js'], {
    env: { ...process.env, PORT: String(PORT), DB_PATH: path.join(dir, 'test.db'), PRICE_REFRESH_HOURS: '0', APP_PASSWORD: '' },
    stdio: 'ignore',
  });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${BASE}/healthz`)).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start');
});
after(() => { server?.kill(); fs.rmSync(dir, { recursive: true, force: true }); });

async function call(method, url, body, portfolio) {
  const res = await fetch(BASE + url, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(portfolio ? { 'x-portfolio': String(portfolio) } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}
const ok = async (...a) => { const r = await call(...a); assert.ok(r.status < 300, `${a[0]} ${a[1]} → ${r.status} ${JSON.stringify(r.data)}`); return r.data; };
const position = (overrides = {}) => ({ strategy: 'Staking', protocol: 'Test', chain: 'Base', currency: 'USD', entry_date: '2026-01-01', deposit: 1000, current_value: 1000, valuation_date: '2026-01-01', ...overrides });

let A, B, walletA, walletsB, synced;

test('positions from the old syncing keep their history and update by hand only', async () => {
  const [p] = await ok('GET', '/api/positions');
  synced = p;
  assert.equal(p.protocol, 'Synced-pos');
  assert.deepEqual(p.events.map((e) => [e.date, e.amount, e.source]), [['2026-01-01', 1000, 'zerion'], ['2026-02-01', 1040, 'zerion']]);
  assert.equal(p.metrics.pnl, 40);
  assert.ok(!('sourceDetail' in p));
  // A value entered now is a manual entry like any other, and editing the position keeps its history.
  await ok('POST', `/api/positions/${p.id}/events`, { type: 'valuation', date: '2026-03-01', amount: 1060 });
  await ok('PUT', `/api/positions/${p.id}`, { comments: 'now tracked by hand' });
  const again = (await ok('GET', '/api/positions')).find((x) => x.id === p.id);
  assert.equal(again.events.length, 3);
  assert.equal(again.events.find((e) => e.date === '2026-03-01').source, 'manual');
  assert.equal(again.metrics.pnl, 60);
  assert.equal(again.debank_key, SYNCED_KEY); // left as it was, just no longer used
});

test('existing data starts in a default portfolio; new portfolios can be created and named', async () => {
  const p = await ok('GET', '/api/portfolios');
  assert.equal(p.portfolios.length, 1);
  A = p.portfolios[0].id;
  B = (await ok('POST', '/api/portfolios', { name: 'Long-term' })).id;
  assert.equal((await call('POST', '/api/portfolios', { name: 'Long-term' })).status, 409); // names are unique
  await ok('PUT', `/api/portfolios/${B}`, { name: 'Long-term holdings' });
  assert.deepEqual((await ok('GET', '/api/portfolios')).portfolios.map((x) => x.name), ['Main portfolio', 'Long-term holdings']);
});

test('wallets are labels: a name, and an optional address kept for reference; separate per portfolio', async () => {
  walletA = await ok('POST', '/api/wallets', { name: 'Ledger main', address: '0x1111111111111111111111111111111111111111' }, A);
  walletsB = [
    await ok('POST', '/api/wallets', { name: 'MetaMask', address: '0x2222222222222222222222222222222222222222', source: 'metamask' }, B),
    await ok('POST', '/api/wallets', { name: 'Cold storage' }, B),
    await ok('POST', '/api/wallets', { name: 'Phantom', address: '11111111111111111111111111111111' }, B),
  ];
  const listB = await ok('GET', '/api/wallets', null, B);
  assert.deepEqual(listB.map((w) => w.source).sort(), ['address', 'address', 'manual']); // how it was "connected" isn't a thing any more
  assert.deepEqual(listB.map((w) => w.kind).sort(), ['evm', 'manual', 'solana']);
  assert.ok(listB.every((w) => !('track_from' in w) && !('key_ref' in w) && !('exchanges' in w) && !('lastSync' in w)));
  assert.deepEqual((await ok('GET', '/api/wallets', null, A)).map((w) => w.name).sort(), ['Ledger main', 'Old synced']);
  assert.equal((await call('POST', '/api/wallets', { name: 'Typo', address: '0x123' }, A)).status, 400);
  // Same name is fine in another portfolio; the same address can be used separately in two portfolios.
  const copyInA = await ok('POST', '/api/wallets', { name: 'MetaMask', address: '0x2222222222222222222222222222222222222222' }, A);
  assert.notEqual(copyInA.id, walletsB[0].id);
  assert.equal(copyInA.portfolio_id, A);
  // Within one portfolio an address is added once: adding it again returns the existing wallet.
  assert.equal((await ok('POST', '/api/wallets', { name: 'Again', address: '0x2222222222222222222222222222222222222222' }, A)).id, copyInA.id);
  assert.equal((await call('POST', '/api/wallets', { name: 'MetaMask' }, B)).status, 409);
  await ok('PUT', `/api/wallets/${walletsB[1].id}`, { name: 'Cold storage 2' }, B);
  assert.ok((await ok('GET', '/api/wallets', null, B)).some((w) => w.name === 'Cold storage 2'));
});

test('positions and totals are separate per portfolio', async () => {
  await ok('POST', '/api/positions', position({ protocol: 'A-pos', wallet_id: walletA.id, deposit: 500, current_value: 600 }), A);
  await ok('POST', '/api/positions', position({ protocol: 'B-pos-1', wallet_id: walletsB[0].id, deposit: 100, current_value: 110 }), B);
  await ok('POST', '/api/positions', position({ protocol: 'B-pos-2', wallet_id: walletsB[2].id, deposit: 200, current_value: 190 }), B);
  const dashA = await ok('GET', '/api/dashboard', null, A);
  const dashB = await ok('GET', '/api/dashboard', null, B);
  assert.deepEqual(dashA.positions.map((p) => p.protocol).sort(), ['A-pos', 'Synced-pos']);
  assert.deepEqual(dashB.positions.map((p) => p.protocol).sort(), ['B-pos-1', 'B-pos-2']);
  assert.equal(dashA.kpis.pnlUsd, 160); // A-pos +100, Synced-pos +60
  assert.equal(dashB.kpis.pnlUsd, 0); // +10 and −10, both wallets of B counted together
  // A position can't use a wallet from another portfolio.
  assert.equal((await call('POST', '/api/positions', position({ wallet_id: walletA.id }), B)).status, 404);
});

test('nothing in one portfolio can be read or changed from another', async () => {
  const a = (await ok('GET', '/api/positions', null, A)).find((p) => p.protocol === 'A-pos');
  const ev = a.events[0];
  for (const [m, u, b] of [['GET', `/api/positions/${a.id}/series`], ['PUT', `/api/positions/${a.id}`, { deposit: 1 }],
    ['DELETE', `/api/positions/${a.id}`], ['POST', `/api/positions/${a.id}/events`, { type: 'fee', date: '2026-01-02', amount: 1 }],
    ['PUT', `/api/events/${ev.id}`, { amount: 1 }], ['DELETE', `/api/events/${ev.id}`], ['GET', `/api/positions/${a.id}/revisions`],
    ['PUT', `/api/wallets/${walletA.id}`, { name: 'x' }], ['DELETE', `/api/wallets/${walletA.id}`]]) {
    assert.equal((await call(m, u, b, B)).status, 404, `${m} ${u} from portfolio B should be 404`);
  }
  const again = (await ok('GET', '/api/positions', null, A)).find((p) => p.id === a.id);
  assert.equal(again.deposit, 500);
  assert.equal(again.events.length, a.events.length);
});

test('nothing syncs: wallet sync, Data sources, suggestions and hedges are gone', async () => {
  const before = (await ok('GET', '/api/positions', null, A)).flatMap((p) => p.events).length;
  for (const [m, u] of [['POST', '/api/sync-all'], ['GET', '/api/sync-status'], ['POST', `/api/wallets/${walletA.id}/sync?provider=zerion`],
    ['GET', `/api/wallets/${walletA.id}/snapshot`], ['POST', `/api/wallets/${walletA.id}/track-all`], ['GET', `/api/wallets/${walletA.id}/holdings`],
    ['POST', `/api/wallets/${walletA.id}/dex`], ['GET', '/api/settings'], ['PUT', '/api/settings/zerion'], ['GET', '/api/suggestions'], ['GET', '/api/hedges']]) {
    assert.equal((await call(m, u, null, A)).status, 404, `${m} ${u} should be gone`);
  }
  const meta = await ok('GET', '/api/meta', null, A);
  for (const k of ['zerion', 'debank', 'lighter', 'extended', 'dexes', 'autoSyncHours']) assert.ok(!(k in meta), `meta.${k}`);
  assert.equal(meta.priceRefreshHours, 0);
  const dash = await ok('GET', '/api/dashboard', null, A);
  assert.ok(!('untracked' in dash));
  assert.equal((await ok('GET', '/api/positions', null, A)).flatMap((p) => p.events).length, before);
});

test('rewards: updating the total replaces it (112 → 120 shows 120); a payment adds; fees separate', async () => {
  const { id } = await ok('POST', '/api/positions', position({ protocol: 'Rewards test', deposit: 1000, current_value: 1000 }), A);
  const get = async () => (await ok('GET', '/api/positions', null, A)).find((p) => p.id === id).metrics;
  await ok('POST', `/api/positions/${id}/events`, { type: 'reward_total', date: '2026-02-01', amount: 112 }, A);
  assert.equal((await get()).rewards, 112);
  await ok('POST', `/api/positions/${id}/events`, { type: 'reward_total', date: '2026-02-10', amount: 120 }, A);
  assert.equal((await get()).rewards, 120);
  await ok('POST', `/api/positions/${id}/events`, { type: 'reward', date: '2026-02-11', amount: 5 }, A);
  await ok('POST', `/api/positions/${id}/events`, { type: 'fee', date: '2026-02-11', amount: 3 }, A);
  const m = await get();
  assert.equal(m.rewards, 125);
  assert.equal(m.fees, 3);
  assert.equal(m.pnl, 122);
});

test('corrections: 977 → 77 in place, kept in history, flows through P/L, and can be undone', async () => {
  const { id } = await ok('POST', '/api/positions', position({ protocol: 'Correction test', deposit: 1000, current_value: 1000 }), A);
  const ev = Number((await ok('POST', `/api/positions/${id}/events`, { type: 'reward_total', date: '2026-03-01', amount: 977 }, A)).id);
  const pos = async () => (await ok('GET', '/api/positions', null, A)).find((p) => p.id === id);
  assert.equal((await pos()).metrics.pnl, 977);
  const r = await ok('PUT', `/api/events/${ev}`, { amount: 77, reason: 'typo: 977 → 77' }, A);
  assert.equal(r.before.amount, 977);
  assert.equal(r.after.amount, 77);
  let p = await pos();
  assert.equal(p.metrics.rewards, 77);
  assert.equal(p.metrics.pnl, 77);
  assert.equal(p.events.find((e) => e.id === ev).corrected, true);
  assert.equal(p.events.length, 2); // corrected in place, not duplicated
  const revs = await ok('GET', `/api/positions/${id}/revisions`, null, A);
  assert.equal(revs[0].action, 'update');
  assert.equal(revs[0].reason, 'typo: 977 → 77');
  // Reward entries can switch between "total" and "payment"; other types can't change family.
  assert.equal((await call('PUT', `/api/events/${ev}`, { type: 'fee' }, A)).status, 400);
  assert.equal((await call('PUT', `/api/events/${ev}`, { amount: -5 }, A)).status, 400);
  // Undo the correction, then delete and restore the entry.
  await ok('POST', `/api/revisions/${revs[0].id}/restore`, null, A);
  assert.equal((await pos()).metrics.rewards, 977);
  await ok('DELETE', `/api/events/${ev}?reason=test`, null, A);
  assert.equal((await pos()).metrics.rewards, 0);
  const del = (await ok('GET', `/api/positions/${id}/revisions`, null, A)).find((x) => x.action === 'delete');
  await ok('POST', `/api/revisions/${del.id}/restore`, null, A);
  p = await pos();
  assert.equal(p.metrics.rewards, 977);
  assert.ok(p.events.some((e) => e.id === ev));
});

test('vs. target over the API: none unless configured, compared after 30 days', async () => {
  const none = await ok('POST', '/api/positions', position({ protocol: 'No target', entry_date: '2026-01-01', current_value: 1020, valuation_date: '2026-03-15' }), A);
  const withT = await ok('POST', '/api/positions', position({ protocol: 'With target', entry_date: '2026-01-01', current_value: 1020, valuation_date: '2026-03-15', expected_return: 0.08 }), A);
  const rows = await ok('GET', '/api/positions', null, A);
  assert.equal(rows.find((p) => p.id === none.id).metrics.target.status, 'none');
  assert.equal(rows.find((p) => p.id === none.id).expected_return, null);
  const t = rows.find((p) => p.id === withT.id).metrics.target;
  assert.equal(t.status, 'ok');
  assert.ok(Math.abs(t.gap - 0.02) < 1e-12);
});

test('portfolios with data cannot be deleted; empty ones can', async () => {
  assert.equal((await call('DELETE', `/api/portfolios/${B}`)).status, 400);
  const C = (await ok('POST', '/api/portfolios', { name: 'Empty' })).id;
  await ok('DELETE', `/api/portfolios/${C}`);
  // An unknown portfolio id falls back to the first portfolio instead of failing.
  assert.ok((await ok('GET', '/api/positions', null, 99999)).some((p) => p.protocol === 'A-pos'));
});

test('a backup round-trips, including positions from the old syncing', async () => {
  const backup = await ok('GET', '/api/export');
  assert.ok(!('dex_accounts' in backup));
  const count = (await ok('GET', '/api/positions', null, A)).length;
  await ok('POST', '/api/import', backup);
  const after = await ok('GET', '/api/positions', null, A);
  assert.equal(after.length, count);
  assert.equal(after.find((p) => p.id === synced.id).events.length, 3);
});
