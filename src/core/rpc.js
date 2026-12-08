// Connection with automatic failover across several public RPC endpoints.
// Keyless public endpoints each block something when called from a browser
// (api.mainnet-beta returns 403 to browser origins, publicnode blocks indexed
// queries such as getTokenAccountsByOwner, demo keys are rate limited), so we try
// them in order per RPC method and remember which one worked.
import { Connection } from '@solana/web3.js';

const FAILOVER_ERR = /blocked|personal token|forbidden|rate limit|too many|api key|not available|upgrade|excluded|dedicated node|maximum of/i;

const SLOW_METHODS = /sendTransaction|simulateTransaction|getParsedTransaction|getTransaction|getProgramAccounts|getSignaturesForAddress/;
const reqTimeout = (method) => SLOW_METHODS.test(method) ? 25_000 : 8_000;
const DOWN_MS = 60_000;
const hostOf = (u) => { try { return new URL(u).host; } catch { return u; } };

// Every request gets a timeout so one hanging endpoint (common on mobile networks) cannot freeze the chain.
async function timedFetch(url, init, ms) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try { return await fetch(url, { ...init, signal: ctl.signal }); }
  catch (e) { throw ctl.signal.aborted ? new Error('timeout') : e; }
  finally { clearTimeout(timer); }
}

function reqHeaders(h) { const o = new Headers(h || {}); o.set('content-type', 'application/json'); return o; }

export function makeConnection(urls, commitment = 'confirmed') {
  const list = (Array.isArray(urls) ? urls : [urls]).filter(Boolean);
  const diag = new Map(); // host -> last outcome for the most important method (for support / the scan warning)
  const note = (i, method, outcome) => { if (/^getTokenAccountsByOwner$/.test(method)) diag.set(hostOf(list[i]), outcome); };
  const preferred = new Map(); // method -> index
  const down = new Map(); // index -> timestamp until which it is deprioritised
  const fetchWithFailover = async (_input, init) => {
    let method = 'batch';
    try { method = JSON.parse(init.body).method || 'batch'; } catch {}
    const start = preferred.get(method) ?? 0;
    let lastRes = null, lastErr = null;
    // Endpoints that just timed out / dropped the connection are tried last for a minute (token listing excepted:
    // only one free endpoint can do it, so it is always tried).
    const order = Array.from({ length: list.length }, (_, k) => (start + k) % list.length);
    if (method !== 'getTokenAccountsByOwner') order.sort((a, b) => (down.get(a) > Date.now() ? 1 : 0) - (down.get(b) > Date.now() ? 1 : 0));
    for (const i of order) {
      try {
        const res = await timedFetch(list[i], { method: 'POST', headers: reqHeaders(init.headers), body: init.body }, reqTimeout(method));
        const text = await res.text();
        let bad = !res.ok || !text;
        if (!bad) {
          try { const j = JSON.parse(text); const e = Array.isArray(j) ? j[0]?.error : j.error; if (e && (FAILOVER_ERR.test(e.message || '') || e.code === 403 || e.code === 429)) bad = true; } catch { bad = true; }
        }
        let why = 'ok';
        if (bad) { try { why = JSON.parse(text).error?.message || ('HTTP ' + res.status); } catch { why = 'HTTP ' + res.status; } }
        note(i, method, bad ? String(why).slice(0, 60) : 'ok');
        lastRes = new Response(text, { status: res.status, statusText: res.statusText, headers: { 'content-type': 'application/json' } });
        if (!bad) { preferred.set(method, i); return lastRes; }
      } catch (e) { lastErr = e; down.set(i, Date.now() + DOWN_MS); note(i, method, 'network: ' + String(e?.message || e).slice(0, 40)); }
    }
    if (lastRes) return lastRes;
    throw lastErr || new Error('All RPC endpoints failed');
  };
  const conn = new Connection(list[0], { commitment, fetch: fetchWithFailover });
  conn.rescueDiag = () => [...diag].map(([h, o]) => `${h}: ${o}`).join('; ');
  return conn;
}
