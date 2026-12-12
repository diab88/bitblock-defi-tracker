// Market prices for new accounts and new currencies, against a stand-in for CoinGecko (no network needed).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startServer, client, person } from './helpers.js';

// Every coin costs $2; EUR is $1.25 (from USDT's quote). `failing` makes it answer HTTP 500.
const coingecko = { calls: 0, failing: false };
const fake = http.createServer((req, res) => {
  coingecko.calls++;
  const q = new URL(req.url, 'http://x').searchParams;
  if (coingecko.failing) { res.writeHead(500).end(); return; }
  const body = q.get('vs_currencies') === 'eur,usd'
    ? { tether: { usd: 1, eur: 0.8 } }
    : Object.fromEntries(q.get('ids').split(',').filter((id) => id !== 'no-such-coin').map((id) => [id, { usd: 2 }]));
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
});
let api;
before(async () => {
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  api = `http://127.0.0.1:${fake.address().port}`;
});
after(() => fake.close());

const signup = async (srv, username) => {
  const c = client(srv.base);
  await c.ok('POST', '/api/auth/signup', { username, password: `${username}-password-1`, ...person(username) });
  return c;
};
const price = (prices, symbol) => prices.find((p) => p.symbol === symbol)?.usd_price;

test('a new account has market prices right away, without pressing Refresh', async () => {
  const srv = await startServer({ env: { PRICE_REFRESH_HOURS: '12', COINGECKO_API: api } });
  try {
    coingecko.failing = false;
    const c = await signup(srv, 'newcomer');
    const prices = await c.ok('GET', '/api/prices');
    assert.equal(price(prices, 'ETH'), 2);
    assert.equal(price(prices, 'USDC'), 2);
    assert.equal(price(prices, 'EUR'), 1.25);
    assert.equal(price(prices, 'USD'), 1);
    assert.ok(prices.every((p) => p.usd_price > 0), 'every currency has a price');

    // A price typed by hand stays; a newly added currency gets its market price; an unknown id stays empty.
    await c.ok('PUT', '/api/prices/ETH', { usd_price: 1234, coingecko_id: 'ethereum' });
    await c.ok('POST', '/api/prices', { symbol: 'NEWCOIN', coingecko_id: 'new-coin' });
    await c.ok('POST', '/api/prices', { symbol: 'TYPO', coingecko_id: 'no-such-coin' });
    const after = await c.ok('GET', '/api/prices');
    assert.equal(price(after, 'ETH'), 1234);
    assert.equal(price(after, 'NEWCOIN'), 2);
    assert.equal(price(after, 'TYPO'), null);
  } finally { srv.stop(); }
});

test('with the price refresh off, nothing is fetched by itself', async () => {
  const srv = await startServer({ env: { PRICE_REFRESH_HOURS: '0', COINGECKO_API: api } });
  try {
    const before = coingecko.calls;
    const c = await signup(srv, 'offline');
    const prices = await c.ok('GET', '/api/prices');
    assert.equal(price(prices, 'ETH'), null);
    assert.equal(coingecko.calls, before);
    assert.equal((await c.ok('POST', '/api/prices/refresh')).updated > 0, true, 'Refresh still works');
  } finally { srv.stop(); }
});

test('when CoinGecko is down, pages still load and it is not asked again on every load', async () => {
  const srv = await startServer({ env: { PRICE_REFRESH_HOURS: '12', COINGECKO_API: api } });
  try {
    coingecko.failing = true;
    const before = coingecko.calls;
    const c = await signup(srv, 'unlucky');
    for (let i = 0; i < 3; i++) assert.equal(price(await c.ok('GET', '/api/prices'), 'ETH'), null);
    assert.equal(coingecko.calls - before, 1);
    assert.match(srv.output(), /price fill failed: CoinGecko HTTP 500/);
  } finally { coingecko.failing = false; srv.stop(); }
});
