// Market prices from CoinGecko, used only to convert each position's currency into USD.
// Positions and wallets are never read from anywhere: everything about them is entered by hand.

export async function fetchCoingeckoPrices(ids) {
  const url = `https://api.coingecko.com/api/v3/simple/price?vs_currencies=usd&ids=${ids.join(',')}`;
  const res = await fetch(url, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`CoinGecko HTTP ${res.status}`);
  const data = await res.json();
  // EUR per USD, derived from USDT's EUR quote.
  const fx = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=tether&vs_currencies=eur,usd').then((r) => r.json()).catch(() => null);
  return { data, eurUsd: fx?.tether?.eur ? fx.tether.usd / fx.tether.eur : null };
}
