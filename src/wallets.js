// Minimal injected-provider wallet layer (Phantom, Solflare, Backpack).
// Works inside the wallets' in-app browsers on mobile and with browser extensions on desktop.
import { PublicKey, VersionedTransaction } from '@solana/web3.js';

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

/** Ask the wallet to sign; returns wallet-returned VersionedTransactions (signatures are merged by the caller). */
export async function signAll(id, txs) {
  const p = WALLETS.find(x => x.id === id)?.get();
  if (!p) throw new Error('Wallet not available');
  let out;
  if (txs.length > 1 && p.signAllTransactions) out = await p.signAllTransactions(txs.map(copy));
  else { out = []; for (const t of txs) out.push(await p.signTransaction(copy(t))); }
  return out.map(t => (t instanceof VersionedTransaction ? t : VersionedTransaction.deserialize(t.serialize ? t.serialize() : t)));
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
