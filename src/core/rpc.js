// Connection with automatic failover across several public RPC endpoints.
// Keyless public endpoints each block something when called from a browser
// (api.mainnet-beta returns 403 to browser origins, publicnode blocks indexed
// queries such as getTokenAccountsByOwner, demo keys are rate limited), so we try
// them in order per RPC method and remember which one worked.
import { Connection } from '@solana/web3.js';

const FAILOVER_ERR = /blocked|personal token|forbidden|rate limit|too many|api key|not available|upgrade|excluded|dedicated node|maximum of/i;

export function makeConnection(urls, commitment = 'confirmed') {
  const list = (Array.isArray(urls) ? urls : [urls]).filter(Boolean);
  if (list.length === 1) return new Connection(list[0], commitment);
  const preferred = new Map(); // method -> index
  const fetchWithFailover = async (_input, init) => {
    let method = 'batch';
    try { method = JSON.parse(init.body).method || 'batch'; } catch {}
    const start = preferred.get(method) ?? 0;
    let lastRes = null, lastErr = null;
    for (let k = 0; k < list.length; k++) {
      const i = (start + k) % list.length;
      try {
        const res = await fetch(list[i], { method: 'POST', headers: { 'content-type': 'application/json', ...(init.headers || {}) }, body: init.body });
        const text = await res.text();
        let bad = !res.ok || !text;
        if (!bad) {
          try { const j = JSON.parse(text); const e = Array.isArray(j) ? j[0]?.error : j.error; if (e && (FAILOVER_ERR.test(e.message || '') || e.code === 403 || e.code === 429)) bad = true; } catch { bad = true; }
        }
        lastRes = new Response(text, { status: res.status, statusText: res.statusText, headers: { 'content-type': 'application/json' } });
        if (!bad) { preferred.set(method, i); return lastRes; }
      } catch (e) { lastErr = e; }
    }
    if (lastRes) return lastRes;
    throw lastErr || new Error('All RPC endpoints failed');
  };
  return new Connection(list[0], { commitment, fetch: fetchWithFailover });
}
