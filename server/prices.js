// Market prices from CoinGecko, used only to convert each position's currency into USD.
// Positions and wallets are never read from anywhere: everything about them is entered by hand.
//
// Prices are cached for a few minutes and shared by all customers, so many customers pressing "Refresh"
// (or the background refresh going through every customer) costs one CoinGecko call per batch of currencies.
const CACHE_MS = 10 * 60_000;
// COINGECKO_API points at another CoinGecko-compatible address (the tests use a stand-in).
const API = (process.env.COINGECKO_API || 'https://api.coingecko.com/api/v3').replace(/\/+$/, '');
const BATCH = 100;
const cache = new Map(); // coingecko id → { usd, at }
let fx = null;           // { eurUsd, at }

const getJson = async (url) => {
  const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`CoinGecko HTTP ${res.status}`);
  return res.json();
};

export async function fetchCoingeckoPrices(ids) {
  const now = Date.now();
  const stale = [...new Set(ids)].filter((id) => !(now - (cache.get(id)?.at ?? 0) < CACHE_MS));
  for (let i = 0; i < stale.length; i += BATCH) {
    const batch = stale.slice(i, i + BATCH);
    const data = await getJson(`${API}/simple/price?vs_currencies=usd&ids=${batch.map(encodeURIComponent).join(',')}`);
    for (const id of batch) cache.set(id, { usd: data[id]?.usd ?? null, at: now });
  }
  // EUR per USD, derived from USDT's EUR quote.
  if (!fx || now - fx.at >= CACHE_MS) {
    const t = await getJson(`${API}/simple/price?ids=tether&vs_currencies=eur,usd`).catch(() => null);
    fx = { eurUsd: t?.tether?.eur ? t.tether.usd / t.tether.eur : fx?.eurUsd ?? null, at: now };
  }
  return { data: Object.fromEntries(ids.map((id) => [id, { usd: cache.get(id)?.usd }])), eurUsd: fx.eurUsd };
}
