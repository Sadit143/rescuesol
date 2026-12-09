// Minimal injected-provider wallet layer (Phantom, Solflare, Backpack).
// Works inside the wallets' in-app browsers on mobile and with browser extensions on desktop.
import { PublicKey, VersionedTransaction } from '@solana/web3.js';
import { toVtx } from './core/build.js';

export const WALLETS = [
  { id: 'phantom', name: 'Phantom', get: () => (window.phantom?.solana?.isPhantom ? window.phantom.solana : (window.solana?.isPhantom ? window.solana : null)),
    deeplink: (url) => `https://phantom.app/ul/browse/${encodeURIComponent(url)}?ref=${encodeURIComponent(location.origin)}` },
  { id: 'solflare', name: 'Solflare', get: () => (window.solflare?.isSolflare ? window.solflare : null),
    deeplink: (url) => `https://solflare.com/ul/v1/browse/${encodeURIComponent(url)}?ref=${encodeURIComponent(location.origin)}` },
  { id: 'backpack', name: 'Backpack', get: () => (window.backpack?.isBackpack ? window.backpack : (window.backpack?.solana || null)), deeplink: null },
];

export const isMobile = () => /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);

export function detected() { return WALLETS.filter(w => { try { return !!w.get(); } catch { return false; } }); }

const pkOf = (p) => { try { const k = p?.publicKey; return k ? new PublicKey(k.toString()).toBase58() : null; } catch { return null; } };

export function currentKey(id) { const w = WALLETS.find(x => x.id === id); return w ? pkOf(w.get()) : null; }

export async function connect(id) {
  const w = WALLETS.find(x => x.id === id); const p = w?.get();
  if (!p) throw new Error(`${w?.name || id} not found in this browser`);
  const r = await p.connect();
  return pkOf(p) || (r?.publicKey ? new PublicKey(r.publicKey.toString()).toBase58() : null);
}

/** Silent reconnect after a reload (Phantom/Backpack support onlyIfTrusted; never opens a popup). */
export async function eagerConnect() {
  for (const id of ['phantom', 'backpack']) {
    const p = WALLETS.find(x => x.id === id)?.get();
    if (p && !p.publicKey) { try { await p.connect({ onlyIfTrusted: true }); } catch {} }
  }
}

export async function disconnect(id) { try { await WALLETS.find(x => x.id === id)?.get()?.disconnect?.(); } catch {} }

let SIGN_TIMEOUT_MS = 180_000;
export const setSignTimeout = (ms) => { SIGN_TIMEOUT_MS = ms; }; // tests only
const withTimeout = (promise, ms, msg) => new Promise((res, rej) => { const t = setTimeout(() => rej(new Error(msg)), ms); Promise.resolve(promise).then(v => { clearTimeout(t); res(v); }, e => { clearTimeout(t); rej(e); }); });

/** Ask the wallet to sign; returns wallet-returned VersionedTransactions (the caller adopts/merges the signatures).
 *  Never silent: a wallet that never answers, answers with nothing or throws produces a readable error. */
export async function signAll(id, txs, log = () => {}) {
  const w = WALLETS.find(x => x.id === id); const p = w?.get();
  if (!p) throw new Error('Wallet not available');
  const waitMsg = `${w.name} did not answer the signature request within 3 minutes. Close the wallet sheet, reopen this page from the wallet's browser and try again.`;
  let out;
  const method = txs.length > 1 && p.signAllTransactions ? 'signAllTransactions' : typeof p.signTransaction === 'function' ? 'signTransaction' : p.signAllTransactions ? 'signAllTransactions' : 'none';
  log(`asking ${w.name} to sign ${txs.length} tx via ${method}${txs.length > 1 && method === 'signTransaction' ? ' (one by one)' : ''}`);
  try {
    if (txs.length > 1 && p.signAllTransactions) out = await withTimeout(p.signAllTransactions(txs.map(copy)), SIGN_TIMEOUT_MS, waitMsg);
    else if (typeof p.signTransaction === 'function') { out = []; for (const t of txs) out.push(await withTimeout(p.signTransaction(copy(t)), SIGN_TIMEOUT_MS, waitMsg)); }
    else if (p.signAllTransactions) out = await withTimeout(p.signAllTransactions(txs.map(copy)), SIGN_TIMEOUT_MS, waitMsg);
    else throw new Error(`${w.name} cannot sign transactions in this browser.`);
  } catch (e) {
    log(`${w.name} threw: ${e?.code != null ? `[code ${e.code}] ` : ''}${e?.message || (typeof e === 'string' ? e : JSON.stringify(e))}`, 'err');
    if (e instanceof Error && e.message) throw e;
    throw new Error(`${w.name} refused or failed to sign: ${typeof e === 'string' ? e : JSON.stringify(e)}`);
  }
  const shape = (x) => x == null ? String(x) : x.constructor?.name || typeof x;
  log(`${w.name} answered: ${Array.isArray(out) ? `array[${out.length}] of ${shape(out[0])}` : shape(out)}`, 'ok');
  if (out == null) throw new Error(`${w.name} returned nothing for the signature request. Please try again; if it keeps happening use the private-key option below.`);
  if (!Array.isArray(out)) out = out && out.length !== undefined && typeof out !== 'string' ? Array.from(out) : [out];
  if (out.length !== txs.length) throw new Error(`${w.name} returned ${out.length} signed transaction(s) instead of ${txs.length}.`);
  return out.map(toVtx);
}
const copy = (t) => VersionedTransaction.deserialize(t.serialize());

/** Watch every detected wallet for account switches (event + polling fallback). */
export function watch(cb) {
  const last = {};
  const check = () => { for (const w of WALLETS) { let k = null; try { k = pkOf(w.get()); } catch {} if (last[w.id] !== k) { last[w.id] = k; cb(w.id, k); } } };
  for (const w of WALLETS) {
    try {
      const p = w.get();
      p?.on?.('accountChanged', () => setTimeout(check, 50));
      p?.on?.('connect', () => setTimeout(check, 50));
      p?.on?.('disconnect', () => setTimeout(check, 50));
    } catch {}
  }
  check();
  return setInterval(check, 1500);
}
