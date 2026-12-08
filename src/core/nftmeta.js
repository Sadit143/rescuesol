// Optional NFT image lookup. The on-chain metadata account only stores a URI; the picture lives in the JSON
// behind it. This is display-only, never needed to move an NFT, and failures are silently ignored.
// Only https (or ipfs:// / ar:// via public gateways) URLs are fetched; no cookies or referrer are sent.
const IPFS_GATEWAY = 'https://ipfs.io/ipfs/';
const AR_GATEWAY = 'https://arweave.net/';

export function resolveUri(u) {
  if (!u || typeof u !== 'string') return null;
  u = u.trim();
  if (u.startsWith('ipfs://')) return IPFS_GATEWAY + u.slice(7).replace(/^ipfs\//, '');
  if (u.startsWith('ar://')) return AR_GATEWAY + u.slice(5);
  if (/^https:\/\//i.test(u)) return u;
  return null;
}

async function fetchJson(url, ms) {
  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctl.signal, credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'force-cache' });
    if (!r.ok) return null;
    const txt = await r.text();
    if (txt.length > 200_000) return null;
    return JSON.parse(txt);
  } catch { return null; } finally { clearTimeout(timer); }
}

/** Fills item.image (a safe URL or data:image/*) for NFT items. Calls onUpdate after each one. */
export async function loadNftImages(items, onUpdate = () => {}, { timeoutMs = 8000, concurrency = 4 } = {}) {
  const list = items.filter(i => i.isNft && i.uri && !i.image);
  let next = 0;
  const worker = async () => {
    while (next < list.length) {
      const it = list[next++];
      const url = resolveUri(it.uri);
      if (!url) continue;
      const json = await fetchJson(url, timeoutMs);
      let img = json && (json.image || json.properties?.files?.find?.(f => /image/.test(f?.type || ''))?.uri);
      if (typeof img === 'string') {
        img = /^data:image\/(png|jpe?g|gif|webp);base64,/i.test(img) ? img : resolveUri(img);
        if (img) { it.image = img; onUpdate(it); }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, list.length) }, worker));
}
