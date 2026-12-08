// Live SOL/USD price for the USD-denominated service fee. Several keyless, CORS-friendly sources are asked in
// parallel and the median is used, so one wrong or slow source cannot skew the fee.
const WSOL = 'So11111111111111111111111111111111111111112';
export const PRICE_SOURCES = [
  { name: 'Jupiter', url: `https://lite-api.jup.ag/price/v3?ids=${WSOL}`, pick: (j) => j?.[WSOL]?.usdPrice },
  { name: 'Coinbase', url: 'https://api.coinbase.com/v2/prices/SOL-USD/spot', pick: (j) => j?.data?.amount },
  { name: 'CoinGecko', url: 'https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd', pick: (j) => j?.solana?.usd },
  { name: 'Kraken', url: 'https://api.kraken.com/0/public/Ticker?pair=SOLUSD', pick: (j) => j?.result?.SOLUSD?.c?.[0] },
  { name: 'Binance', url: 'https://api.binance.com/api/v3/ticker/price?symbol=SOLUSDT', pick: (j) => j?.price },
];

async function one(src, timeoutMs) {
  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(src.url, { signal: ctl.signal, cache: 'no-store', referrerPolicy: 'no-referrer' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const v = Number(src.pick(await r.json()));
    if (!(v > 1 && v < 100000)) throw new Error('implausible price');
    return { name: src.name, price: v };
  } finally { clearTimeout(timer); }
}

/** -> { price, sources: [names] } or null when no source answered. */
export async function getSolUsd({ timeoutMs = 5000, sources = PRICE_SOURCES } = {}) {
  const res = (await Promise.allSettled(sources.map(s => one(s, timeoutMs)))).filter(r => r.status === 'fulfilled').map(r => r.value);
  if (!res.length) return null;
  const sorted = res.map(r => r.price).sort((a, b) => a - b);
  const mid = sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
  return { price: mid, sources: res.map(r => r.name) };
}

/** Lamports worth `usd` dollars at `price`, rounded UP to a multiple of 1000 lamports (so the fee is never short). */
export function usdToLamports(usd, price) { return Math.ceil((usd / price) * 1e9 / 1000) * 1000; }
