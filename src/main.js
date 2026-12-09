import './polyfill.js';
import './style.css';
import { PublicKey, Keypair } from '@solana/web3.js';
import { makeConnection } from './core/rpc.js';
import { PUBLIC_FALLBACK_RPCS } from './config.js';
import { FEE_ADDRESS, FEE_USD, FEE_FALLBACK_LAMPORTS, DEFAULT_RPC, EXPLORER_TX, EXPLORER_ACCOUNT, REPO_URL } from './config.js';
import { scanWallet, isValidAddress, isOnCurve, sol } from './core/scan.js';
import { getSolUsd, usdToLamports } from './core/price.js';
import { buildOverview } from './core/overview.js';
import { loadNftImages } from './core/nftmeta.js';
import * as B from './core/build.js';
import { makeDas } from './core/cnft.js';
import * as W from './wallets.js';
import { t, setLang, getLang } from './i18n.js';

// ---------------------------------------------------------------- state
// A custom RPC is only honoured when it was saved by this version (key v2). Anything saved by older
// builds (old defaults, endpoints that cannot list token accounts) is dropped so it cannot hide tokens.
const RPC_KEY = 'rescuesol.rpc.v2';
function initialRpc() {
  try {
    try { localStorage.removeItem('rescuesol.rpc'); } catch {}
    const v = localStorage.getItem(RPC_KEY);
    if (!v) return DEFAULT_RPC;
    const u = new URL(v); if (!/^https?:$/.test(u.protocol)) return DEFAULT_RPC;
    return v;
  } catch { return DEFAULT_RPC; }
}
// Service fee: FEE_USD dollars, paid in SOL. FEE is the CURRENT quote (refreshed when a plan is built); the
// quote used by a plan / session is kept in S.feeEff / S.session.fee so it never changes under the user.
let FEE_TO = null; try { FEE_TO = FEE_ADDRESS ? new PublicKey(FEE_ADDRESS).toBase58() : null; } catch {}
const quoteFallback = () => ({ to: FEE_TO, lamports: FEE_FALLBACK_LAMPORTS, usd: FEE_USD, price: null, fallback: true });
let FEE = FEE_TO && FEE_USD > 0 ? quoteFallback() : null;
async function refreshFee() {
  if (!FEE) return;
  const p = await getSolUsd().catch(() => null);
  FEE = p ? { to: FEE_TO, lamports: usdToLamports(FEE_USD, p.price), usd: FEE_USD, price: p.price, sources: p.sources, fallback: false } : { ...quoteFallback(), stale: true };
}
const feeText = (f) => `$${f.usd.toFixed(2)} (≈ ${sol(f.lamports)} SOL)`;
const feeNote = (f) => f?.fallback ? `<div class="small muted">${t('feeFallback', { sol: sol(f.lamports) })}</div>` : (f?.price ? `<div class="small muted">${t('feePrice', { p: f.price.toFixed(2) })}</div>` : '');
// The service fee is only charged when something is actually moved / handed over (not for a deactivate-only run).
const feeNow = () => S.session?.fee || (S.plan ? S.feeEff : null) || null;
const SKEY = 'rescuesol.session.v1';
const S = {
  step: 1, rpc: initialRpc(), conn: null,
  compromised: '', scan: null, select: new Set(), closeAccounts: true, receiver: '',
  feePayer: null, feeWallet: null, useNonce: true, plan: null, groups: null, cuPrice: 0,
  stakeModes: {}, keys: {}, busy: '', error: '', notice: '', feeAck: false,
  session: null, // { txs:[b64], meta:[], nonces:[], useNonce, lastValid, results:[], setupSig, cleanupSig, sent:[] }
};
const connFor = (url) => makeConnection(url === DEFAULT_RPC ? PUBLIC_FALLBACK_RPCS : [url]);
S.conn = connFor(S.rpc);
const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const short = (a) => a ? `${a.slice(0, 4)}…${a.slice(-4)}` : '';
const cluster = () => /devnet/.test(S.rpc) ? '?cluster=devnet' : /testnet/.test(S.rpc) ? '?cluster=testnet' : /127\.0\.0\.1|localhost/.test(S.rpc) ? `?cluster=custom&customUrl=${encodeURIComponent(S.rpc)}` : '';
const txLink = (sig) => `${EXPLORER_TX}${sig}${cluster()}`;
const accLink = (a) => `${EXPLORER_ACCOUNT}${a}${cluster()}`;

function saveSession() {
  const s = { compromised: S.compromised, receiver: S.receiver, feePayer: S.feePayer, feeWallet: S.feeWallet, useNonce: S.useNonce, closeAccounts: S.closeAccounts, step: S.step, session: S.session, rpc: S.rpc, feeAck: S.feeAck };
  try { sessionStorage.setItem(SKEY, JSON.stringify(s)); } catch {}
}
function loadSession() {
  try {
    const s = JSON.parse(sessionStorage.getItem(SKEY) || 'null'); if (!s) return;
    Object.assign(S, { compromised: s.compromised || '', receiver: s.receiver || '', feePayer: s.feePayer || null, feeWallet: s.feeWallet || null, useNonce: s.useNonce ?? true, closeAccounts: s.closeAccounts ?? true, session: s.session || null, feeAck: !FEE || !!s.feeAck });
    if (S.session?.txs?.length) S.step = S.session.results?.length === S.session.txs.length ? 5 : 4;
  } catch {}
}
function resetAll() { sessionStorage.removeItem(SKEY); location.reload(); }

// ---------------------------------------------------------------- helpers
let RUN = 0;
async function run(label, fn) {
  const id = ++RUN; S.busy = label; S.busyStart = Date.now(); S.error = ''; render();
  const alive = () => id === RUN;
  try { await fn(alive); } catch (e) { console.error(e); if (alive()) { S.error = humanError(e); dlog('ERROR: ' + (e?.message || e), 'err'); } else dlog('a late error came after you stopped waiting (ignored): ' + (e?.message || e), 'err'); }
  if (!alive()) return;
  S.busy = ''; render();
  if (S.error) setTimeout(() => document.querySelector('.err-inline, .err')?.scrollIntoView({ block: 'center', behavior: 'smooth' }), 50); // never leave a failure off-screen
}
const LOCAL = { kp: null }; // compromised key typed in by the user: memory only, never stored or sent anywhere
// ---- on-page debug log (step by step, survives a reload in this tab; contains no secrets) ----
const BUILD = typeof __BUILD__ === 'undefined' ? 'dev' : __BUILD__;
const DBG_KEY = 'rescuesol.debug.v1';
const DBG = (() => { try { return JSON.parse(sessionStorage.getItem(DBG_KEY) || '[]'); } catch { return []; } })();
const dbgText = () => DBG.map(x => `${x.t} ${x.l === 'err' ? '✖ ' : x.l === 'ok' ? '✔ ' : '· '}${x.m}`).join('\n');
function dlog(msg, level = '') {
  DBG.push({ t: new Date().toTimeString().slice(0, 8), m: String(msg).slice(0, 600), l: level });
  if (DBG.length > 150) DBG.splice(0, DBG.length - 150);
  try { sessionStorage.setItem(DBG_KEY, JSON.stringify(DBG)); } catch {}
  const el = document.getElementById('dbglog'); if (el) { el.textContent = dbgText(); el.scrollTop = el.scrollHeight; }
}
window.addEventListener('error', (e) => dlog('page error: ' + (e.message || e.error?.message || 'unknown'), 'err'));
window.addEventListener('unhandledrejection', (e) => dlog('unhandled promise error: ' + (e.reason?.message || String(e.reason)), 'err'));
function envLine(id) {
  const w = W.WALLETS.find(x => x.id === id); let p = null; try { p = w?.get(); } catch {}
  const ua = navigator.userAgent; const os = /Android/i.test(ua) ? 'Android' : /iPhone|iPad|iPod/i.test(ua) ? 'iOS' : 'desktop';
  return `env: build ${BUILD}, ${os}${/Phantom/i.test(ua) ? ' Phantom-app' : ''}, wallet ${w?.name || id}: ${p ? `isPhantom=${!!p.isPhantom} signTransaction=${typeof p.signTransaction === 'function'} signAll=${typeof p.signAllTransactions === 'function'} account=${short(W.currentKey(id) || '')}` : 'provider NOT found'}`;
}
function sigReport(txs) {
  return txs.map((tx, i) => `tx ${i + 1}: ` + B.checkSignatures(tx).map(c => `${short(c.key)} ${c.state}`).join(', ')).join(' | ');
}
// watchdog: a long wait shows elapsed time and a "Stop waiting" button, so the page never looks frozen
setInterval(() => {
  if (!S.busy || !S.busyStart) return;
  const sec = Math.round((Date.now() - S.busyStart) / 1000); const el = document.querySelector('.busy');
  if (!el) return;
  let w = el.querySelector('.wait'); if (sec < 20) return;
  if (!w) { w = document.createElement('div'); w.className = 'wait small'; el.appendChild(w); }
  w.innerHTML = `${esc(t('waitLong', { s: sec }))} <button class="btn" data-act="unstick">${esc(t('stopWait'))}</button>`;
}, 1000);
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58decode(str) {
  let n = 0n; for (const ch of str) { const v = B58.indexOf(ch); if (v < 0) throw new Error('bad'); n = n * 58n + BigInt(v); }
  const out = []; while (n > 0n) { out.unshift(Number(n & 255n)); n >>= 8n; }
  let z = 0; while (z < str.length && str[z] === '1') z++;
  return Uint8Array.from([...new Array(z).fill(0), ...out]);
}
function parseSecret(text) {
  const s = String(text || '').trim();
  let bytes; try { bytes = s.startsWith('[') ? Uint8Array.from(JSON.parse(s)) : b58decode(s); } catch { throw new Error(t('err.badkey')); }
  if (bytes.length === 64) return Keypair.fromSecretKey(bytes);
  if (bytes.length === 32) return Keypair.fromSeed(bytes);
  throw new Error(t('err.badkey'));
}
function humanError(e) {
  const m = String(e?.message || e);
  if (e?.logs?.some(l => /Stake1111.*failed: custom program error: 0x10/.test(l))) return t('stakeEpochBusy');
  if (/429|403|Too many requests|Access forbidden|Request blocked|personal token|All RPC endpoints/i.test(m)) return t('err.ratelimit');
  if (/User rejected|rejected the request|declined/i.test(m)) return t('err.rejected');
  if (/Failed to fetch|NetworkError/i.test(m)) return t('err.network');
  return m + (e?.logs ? '\n' + e.logs.slice(-6).join('\n') : '');
}
const walletFor = (pk) => Object.entries(S.keys).find(([, k]) => k === pk)?.[0] || null;

// ---------------------------------------------------------------- actions
// Stale-bundle protection: GitHub Pages lets browsers cache index.html for ~10 minutes and a tab left open
// keeps running old JS. version.json is fetched uncached; if it names a different build we reload once.
async function checkVersion() {
  if (typeof __BUILD__ === 'undefined' || __BUILD__ === 'dev') return;
  try {
    const r = await fetch(`${import.meta.env.BASE_URL}version.json?t=${Date.now()}`, { cache: 'no-store' });
    const v = (await r.json()).build;
    if (!v || v === __BUILD__) return;
    const key = 'rescuesol.reloaded.' + v;
    if (!sessionStorage.getItem(key) && !S.session?.txs?.length) { sessionStorage.setItem(key, '1'); saveSession(); if (S.step === 1 && S.busy) { try { sessionStorage.setItem('rescuesol.autoscan', $('#addr')?.value.trim() || ''); } catch {} } location.replace(`${location.pathname}?v=${v}`); await new Promise(() => {}); }
    if (S.stale !== v) dlog(`newer build ${v} is live (this page is ${__BUILD__})`, 'err');
    S.stale = v;
  } catch {}
}
document.addEventListener('visibilitychange', () => {
  if (S.step === 4 || S.busy) dlog(`page ${document.visibilityState}`);
  if (document.visibilityState === 'visible') checkVersion().then(() => { if (S.stale && !S.busy) render(); });
});

// Test hook: on a local validator the .sol parent registry can be replaced (never honoured on real clusters).
function devSnsParent() {
  try { const v = localStorage.getItem('rescuesol.dev.snsParent'); return v && /127\.0\.0\.1|localhost/.test(S.rpc) ? new PublicKey(v) : undefined; } catch { return undefined; }
}

// Compressed NFTs need a DAS indexer: the user's own RPC first (e.g. Helius), then the free public one.
const dasUrls = () => [...new Set([...(S.rpc && S.rpc !== DEFAULT_RPC ? [S.rpc] : []), DEFAULT_RPC])];
const CNFT_DEFAULT_MAX = 20;
const jupKeys = (sc) => (sc.defi?.jup || []).flatMap(e => [...(e.canWithdraw ? [e.address] : []), ...e.partials.filter(p => p.canWithdraw).map(p => p.address)]);
const cnftDefaults = (sc) => { const m = (sc.cnfts || []).filter(c => c.canTransfer); return m.length <= CNFT_DEFAULT_MAX ? m.map(c => c.address) : []; };

// dev/test hook (localhost only): treat an extra program as a wallet "guard" program, like Phantom's Lighthouse
try { const st = localStorage.getItem('rescuesol.dev.signTimeout'); if (st && /127\.0\.0\.1|localhost/.test(location.hostname)) W.setSignTimeout(Number(st)); } catch {}
try { const g = localStorage.getItem('rescuesol.dev.guardProgram'); if (g && /127\.0\.0\.1|localhost/.test(location.hostname)) B.GUARD_PROGRAMS.add(g); } catch {}

async function doScan() {
  const addr = $('#addr').value.trim();
  if (!isValidAddress(addr)) { S.error = t('err.badaddr'); return render(); }
  await run(t('busy.scan'), async () => {
    await checkVersion();
    S.compromised = addr;
    if (S.compromised !== S.mintsFor) { S.extraMints = []; S.mintsFor = addr; }
    const progress = (d, n) => { S.busy = t('busy.history', { d, n }); const el = document.querySelector('.busy'); if (el) el.lastChild.textContent = S.busy; };
    if (addr !== S.domainsFor) { S.extraDomains = []; S.extraNonces = []; S.domainsFor = addr; }
    const scanOpts = { extraMints: S.extraMints, extraDomains: S.extraDomains, snsParent: devSnsParent(), dasUrls: dasUrls(), extraNonces: S.extraNonces || [], onProgress: progress };
    S.scan = await scanWallet(S.conn, addr, scanOpts);
    // A custom RPC that cannot list token accounts must not hide them: retry once through the public chain.
    if (S.scan.partial && S.rpc !== DEFAULT_RPC) {
      try { const alt = await scanWallet(connFor(DEFAULT_RPC), addr, scanOpts); if (!alt.partial || alt.items.length > S.scan.items.length) { S.scan = alt; S.notice = t('rpcFellBack'); } } catch {}
    }
    S.stakeModes = {}; S.nonceModes = {}; S.tab = 'overview';
    S.select = new Set([...S.scan.items.filter(i => i.canTransfer || i.canClose).map(i => i.address), ...(S.scan.stakes || []).filter(x => x.defaultMode).map(x => x.address), ...(S.scan.domains || []).filter(d => d.canTransfer).map(d => d.address), ...cnftDefaults(S.scan), ...(S.scan.nonces || []).filter(n => n.canTransfer).map(n => n.address), ...jupKeys(S.scan)]);
    S.plan = null; S.session = null; saveSession();
  });
  // NFT pictures load in the background; the scan result is already usable
  if (S.scan) { const sc = S.scan; loadNftImages(sc.items, () => { if (S.scan === sc && !S.busy && S.step === 1) render(); }).catch(() => {}); }
}

async function connectWallet(id, role) {
  await run(t('busy.connect'), async () => {
    const pk = await W.connect(id); S.keys[id] = pk;
    if (role === 'fee') {
      if (pk === S.compromised) { S.error = t('err.feeIsCompromised'); return; }
      if (S.session?.txs?.length && S.feePayer && S.feePayer !== pk) { S.error = t('err.feePayerLocked', { pk: short(S.feePayer) }); return; }
      S.feePayer = pk; S.feeWallet = id; S.plan = null; await refreshFeeBalance(); saveSession();
    }
    if (role === 'any') { if (S.step === 3 && !S.feePayer && pk !== S.compromised) { S.feePayer = pk; S.feeWallet = id; S.plan = null; await refreshFeeBalance(); saveSession(); } }
    if (role === 'auth' && pk !== S.compromised) S.error = t('err.notCompromised', { pk: short(pk), want: short(S.compromised) });
  });
}

async function refreshFeeBalance() { if (S.feePayer) S.feeBalance = await S.conn.getBalance(new PublicKey(S.feePayer)); }

async function buildPlan() {
  await run(t('busy.build'), async () => {
    if (!S.scan || S.scan.address !== S.compromised) S.scan = await scanWallet(S.conn, S.compromised);
    const select = new Set([...S.select]);
    S.groups = await B.buildGroups(S.conn, { scan: S.scan, receiver: S.receiver, feePayer: S.feePayer, closeAccounts: S.closeAccounts, select, stakeModes: S.stakeModes, nonceModes: S.nonceModes || {}, das: makeDas(dasUrls()) });
    S.skippedCnfts = S.groups.skipped || [];
    if (!S.groups.length) throw new Error(t('err.nothing'));
    await refreshFee();
    S.feeEff = B.effectiveFee(S.groups, FEE);
    S.feeAck = false; // the amount may have changed: ask again
    // always set a priority fee ourselves: Phantom adds its own to transactions that have none, which changes the message
    S.cuPrice = Math.max(1000, await B.suggestPriorityFee(S.conn, S.groups.map(g => g.item.address)) || 0);
    S.plan = await B.planTransactions(S.conn, { groups: S.groups, feePayer: S.feePayer, authority: S.compromised, fee: S.feeEff, useNonce: S.useNonce, cuPrice: S.cuPrice });
    S.nonceRent = S.useNonce ? await B.nonceRent(S.conn) : 0;
    await refreshFeeBalance();
    S.session = null; S.step = 4; saveSession();
  });
}

function txMeta() {
  return S.plan.batches.map((b, i) => ({
    items: b.groupIdx.map(gi => { const g = S.groups[gi]; return { label: itemLabel(g.item), transfers: g.transfers, closes: g.closes, stake: g.stakeAction || null, domain: !!g.domainTransfer, cnft: !!g.cnftTransfer, nonce: g.nonceAction || null, jup: g.jupAction || null }; }),
    fee: b.fee, units: b.sim.units, cuLimit: b.cuLimit, n: i + 1,
  }));
}

/** Creates the final (unsigned) transactions. In nonce mode the safe wallet first signs+sends the nonce setup tx. */
async function prepareFinal({ fresh = false } = {}) {
  const feePayer = S.feePayer;
  let nonces = null, blockhash = null, lastValid = null, setupSig = null;
  const useNonce = S.useNonce && !fresh; // with a pasted key both signatures happen at once: a fresh blockhash is enough
  dlog(`building ${S.plan.batches.length} transaction(s) (${useNonce ? 'durable nonce window' : 'recent blockhash'})`);
  if (useNonce) {
    const id = walletFor(feePayer); if (!id) throw new Error(t('err.needFeeWallet', { pk: short(feePayer) }));
    const rent = await B.nonceRent(S.conn);
    const bh = await S.conn.getLatestBlockhash('confirmed');
    // at most 3 nonce accounts per setup transaction (each adds a signature and two instructions; 5 do not fit the 1232-byte limit)
    const total = S.plan.batches.length, setups = [];
    for (let i = 0; i < total; i += 3) setups.push(B.buildNonceSetupTx({ feePayer, count: Math.min(3, total - i), rent, blockhash: bh.blockhash, cuPrice: S.cuPrice }));
    const nonceKeypairs = setups.flatMap(x => x.nonceKeypairs);
    for (const { vtx } of setups) {
      const sim = await B.simulate(S.conn, vtx, { replace: false });
      if (!sim.ok) throw Object.assign(new Error(t('err.simFail') + ' ' + JSON.stringify(sim.err)), { logs: sim.logs });
    }
    dlog(envLine(id));
    const returned = await W.signAll(id, setups.map(x => x.vtx), dlog);
    for (let k = 0; k < setups.length; k++) {
      dlog(`nonce setup ${k + 1}: ${B.describeChange(setups[k].vtx, returned[k]).text}`);
      const adopted = B.adoptSigned(setups[k].vtx, returned[k], feePayer, { resign: setups[k].nonceKeypairs, flexible: true });
      dlog(`nonce setup ${k + 1} signatures: ${sigReport([adopted.tx])}; submitting`);
      const sg = await B.sendWithRetries(S.conn, adopted.tx, { lastValidBlockHeight: B.recentBlockhashOf(adopted.tx) === bh.blockhash ? bh.lastValidBlockHeight : null });
      dlog(`nonce setup ${k + 1} confirmed ${sg}`, 'ok');
      if (!setupSig) setupSig = sg;
    }
    for (let k = 0; k < 10; k++) { try { nonces = await B.fetchNonces(S.conn, nonceKeypairs.map(x => x.publicKey)); break; } catch { await new Promise(r => setTimeout(r, 1000)); } }
    if (!nonces) throw new Error('Nonce accounts not visible yet, try again');
  } else {
    const bh = await S.conn.getLatestBlockhash('confirmed'); blockhash = bh.blockhash; lastValid = bh.lastValidBlockHeight;
  }
  const txs = S.plan.batches.map((batch, i) => B.finalTx({ batch, groups: S.groups, feePayer, fee: S.feeEff, nonce: nonces?.[i] || null, blockhash, cuPrice: S.cuPrice }));
  dlog(`built: ${txs.map(tx => B.txSize(tx) + ' bytes').join(', ')}; simulating`);
  const sims = [];
  for (const tx of txs) {
    const size = B.txSize(tx); if (size > B.MAX_TX_HARD) throw new Error(`Internal: a transaction came out ${size} bytes (limit ${B.MAX_TX_HARD}). Please report this.`);
    const r = await B.simulate(S.conn, tx, { replace: !S.useNonce });
    sims.push({ ok: r.ok, units: r.units, err: r.err });
    if (!r.ok) throw Object.assign(new Error(t('err.simFail') + ' ' + JSON.stringify(r.err)), { logs: r.logs });
  }
  dlog('simulation ok: ' + sims.map(x => (x.units || 0) + ' CU').join(', '), 'ok');
  S.session = { txs: txs.map(B.serializeTx), meta: txMeta(), fee: S.feeEff, sims, nonces, useNonce, lastValid, setupSig, results: [], createdAt: Date.now(), feePayer, authority: S.compromised, receiver: S.receiver };
  saveSession();
}

async function signAs(role) {
  await run(t('busy.sign'), async (alive) => {
    const flexible = role === 'fee' && !!LOCAL.kp;
    S.signInfo = flexible ? t('lk.ready') : ''; // the pasted key re-signs whatever the wallet returns
    dlog(`— Sign tapped: ${role === 'fee' ? 'safe wallet' : 'compromised wallet'}${flexible ? ' (+ pasted compromised key)' : ''}`);
    await checkVersion();
    if (S.stale) dlog(t('staleSign', { old: BUILD, new: S.stale }), 'err');
    if (!S.session) await prepareFinal({ fresh: flexible });
    else if (flexible && S.session.useNonce && S.plan && !S.session.results.length && !S.session.txs.map(B.deserializeTx).some(tx => B.requiredSigners(tx).some(k => B.hasSigned(tx, k)))) {
      // nothing signed yet: rebuild with a fresh blockhash (wallets may re-order durable-nonce transactions); the nonce deposits are refunded afterwards
      const old = S.session; await prepareFinal({ fresh: true }); Object.assign(S.session, { nonces: old.nonces, setupSig: old.setupSig });
    }
    const pk = role === 'fee' ? S.session.feePayer : S.session.authority;
    const id = walletFor(pk);
    if (!id) throw new Error(role === 'fee' ? t('err.needFeeWallet', { pk: short(pk) }) : t('err.needAuthWallet', { pk: short(pk) }));
    const txs = S.session.txs.map(B.deserializeTx);
    const todo = txs.map((_, i) => i).filter(i => !B.hasSigned(txs[i], pk));
    if (todo.length) {
      dlog(envLine(id));
      const t0 = Date.now();
      const returned = await W.signAll(id, todo.map(i => txs[i]), dlog);
      if (!alive()) { dlog('wallet answered after you stopped waiting (ignored, nothing sent)', 'err'); return; }
      dlog(`wallet returned after ${((Date.now() - t0) / 1000).toFixed(1)}s`, 'ok');
      let guarded = false;
      todo.forEach((i, k) => {
        dlog(`tx ${i + 1}: ${B.describeChange(txs[i], returned[k]).text}`);
        // flexible: accept Phantom's documented edits (guards, priority fee, new blockhash); adoptSigned still refuses anything that would void another signature
        const r = B.adoptSigned(txs[i], returned[k], pk, { resign: LOCAL.kp ? [LOCAL.kp] : [], flexible: true });
        if (B.recentBlockhashOf(r.tx) !== B.recentBlockhashOf(txs[i])) { S.session.lastValid = null; dlog(`tx ${i + 1}: wallet set a new blockhash`); }
        txs[i] = r.tx; guarded = guarded || r.guarded;
      });
      if (guarded) S.signInfo = t('sig.guarded');
    }
    if (LOCAL.kp) txs.forEach(tx => { if (!B.hasSigned(tx, S.session.authority)) tx.sign([LOCAL.kp]); });
    dlog('signatures: ' + sigReport(txs));
    S.session.txs = txs.map(B.serializeTx); saveSession();
    if (txs.every(tx => B.missingSigners(tx).length === 0)) await sendAll();
    else {
      dlog(`waiting for the other signature (${role === 'fee' ? 'compromised wallet' : 'safe wallet'})`);
      if (S.session.useNonce && txs.some(tx => !S.session.nonces?.some(n => n.value === B.recentBlockhashOf(tx)))) { S.signInfo = t('sig.shortWindow'); dlog('the wallet replaced the long signing window with a ~1 minute blockhash', 'err'); }
    }
  });
}

/** The compromised key pasted by the user signs locally in this page (nothing is sent anywhere). */
async function signLocal() {
  const raw = document.querySelector('#localKey')?.value || ''; S.lkOpen = true;
  let kp;
  try { kp = parseSecret(raw); } catch (e) { S.error = humanError(e); dlog('pasted key: ' + S.error, 'err'); return render(); }
  const want = S.session?.authority || S.compromised;
  if (kp.publicKey.toBase58() !== want) { S.error = t('err.keyMismatch', { got: short(kp.publicKey.toBase58()), want: short(want) }); dlog(S.error, 'err'); return render(); }
  LOCAL.kp = kp; dropLocalKey = true; S.signInfo = t('lk.ready');
  dlog(`compromised key loaded in memory (${short(want)}); the safe wallet signs first, then this page signs locally`, 'ok');
  const txs = S.session?.txs?.map(B.deserializeTx);
  if (txs && txs.every(tx => B.hasSigned(tx, S.session.feePayer))) {
    // the safe wallet already signed: add our signature to exactly that message and send
    await run(t('busy.sign'), async () => {
      txs.forEach(tx => { if (!B.hasSigned(tx, S.session.authority)) tx.sign([kp]); });
      dlog('signatures: ' + sigReport(txs));
      S.session.txs = txs.map(B.serializeTx); saveSession();
      await sendAll();
    });
    return;
  }
  return signAs('fee');
}

async function sendAll() {
  const txs = S.session.txs.map(B.deserializeTx);
  for (let i = S.session.results.length; i < txs.length; i++) {
    S.busy = t('busy.send', { n: i + 1, total: txs.length }); render();
    try {
      const bad = B.checkSignatures(txs[i]).filter(c => c.state !== 'valid');
      if (bad.length) throw new Error(`Transaction ${i + 1} is not fully signed (${bad.map(c => `${short(c.key)} ${c.state}`).join(', ')}). Nothing was sent.`);
      dlog(`submitting tx ${i + 1}/${txs.length} (${B.signatureOf(txs[i])})`);
      const sig = await B.sendWithRetries(S.conn, txs[i], { lastValidBlockHeight: S.session.useNonce ? null : S.session.lastValid, timeoutMs: 120_000 });
      S.session.results.push({ ok: true, sig });
      dlog(`tx ${i + 1} confirmed ${sig}`, 'ok');
    } catch (e) {
      dlog(`tx ${i + 1} failed: ${e?.message || e}${e?.logs ? ' | ' + e.logs.slice(-3).join(' | ') : ''}`, 'err');
      if (e.expired) { S.session = null; saveSession(); throw new Error(t('err.expired')); }
      S.session.results.push({ ok: false, sig: e.signature || null, err: humanError(e) });
    }
    saveSession();
  }
  S.step = 5; saveSession();
  refreshFeeBalance().catch(() => {});
}

async function cleanupNonces() {
  await run(t('busy.refund'), async () => {
    const id = walletFor(S.session.feePayer); if (!id) throw new Error(t('err.needFeeWallet', { pk: short(S.session.feePayer) }));
    const fresh = await B.fetchNonces(S.conn, S.session.nonces.map(n => n.pubkey));
    const bh = await S.conn.getLatestBlockhash('confirmed');
    const chunks = []; for (let i = 0; i < fresh.length; i += 8) chunks.push(fresh.slice(i, i + 8));
    const txs = chunks.map(c => B.buildNonceCleanupTx({ feePayer: S.session.feePayer, nonces: c, blockhash: bh.blockhash }));
    dlog('— refund of the signing-window deposit'); dlog(envLine(id));
    const returned = await W.signAll(id, txs, dlog);
    for (let k = 0; k < txs.length; k++) {
      dlog(`refund ${k + 1}: ${B.describeChange(txs[k], returned[k]).text}`);
      const adopted = B.adoptSigned(txs[k], returned[k], S.session.feePayer, { flexible: true });
      const sg = await B.sendWithRetries(S.conn, adopted.tx, { lastValidBlockHeight: B.recentBlockhashOf(adopted.tx) === bh.blockhash ? bh.lastValidBlockHeight : null });
      dlog(`refund ${k + 1} confirmed ${sg}`, 'ok');
      S.session.cleanupSig ||= sg;
    }
    saveSession();
  });
}

// ---------------------------------------------------------------- rendering
function itemLabel(i) { if (i.kind === 'jup') return `${t('jupWord')} ${short(i.address)} (${i.uiAmount} JUP)`; if (i.kind === 'nonce') return `${t('nonceWord')} ${short(i.address)}`; if (i.kind === 'cnft') return `${i.name} (cNFT ${short(i.address)})`; if (i.kind === 'domain') return `${t('domainWord')} ${i.name}`; if (i.kind === 'stake') return `${t('stakeWord')} ${short(i.address)} (${i.uiAmount} SOL)`; return i.isNft ? `${i.name !== 'NFT' ? i.name : 'NFT'} ${short(i.mint)}` : `${i.uiAmount} ${i.symbol || short(i.mint)}`; }

const connectedList = () => Object.entries(S.keys).filter(([, k]) => k);
function headerWalletLabel() {
  const c = connectedList();
  if (!c.length) return '🔌 ' + t('connectWallet');
  return '🟢 ' + [...new Set(c.map(([, k]) => short(k)))].join(' · ');
}

/** Panel opened from the header: connect, see which accounts are connected, deep links for mobile browsers. */
function walletPanel() {
  if (!S.showWalletPanel) return '';
  const found = W.detected();
  const url = location.href;
  const rows = connectedList().map(([id, k]) => `<li><b>${esc(W.WALLETS.find(w => w.id === id)?.name || id)}</b>: <span class="mono">${esc(k)}</span>${k === S.compromised ? ` <span class="tag bad">${t('tag.compromised')}</span>` : ''}</li>`).join('');
  let body;
  if (found.length) {
    body = `<div class="wallets">${found.map(w => `<button class="btn wallet-btn" data-act="connect" data-w="${w.id}" data-role="any"><span class="wname">${w.name}</span><span class="small muted">${S.keys[w.id] ? '✓ ' + short(S.keys[w.id]) : t('tapConnect')}</span></button>`).join('')}</div>`;
  } else if (W.isMobile()) {
    body = `<div class="note">${t('mobileNoWallet')}</div><div class="wallets">${W.WALLETS.filter(w => w.deeplink).map(w => `<a class="btn wallet-btn primary" href="${esc(w.deeplink(url))}"><span class="wname">${t('openIn', { w: w.name })}</span></a>`).join('')}</div>`;
  } else {
    body = `<div class="note">${t('desktopNoWallet')}</div>`;
  }
  return `<div class="card walletpanel"><div class="txh"><h3 style="margin:0">🔌 ${t('connectWallet')}</h3><button class="linkbtn" data-act="walletPanel">${t('close')}</button></div>
    ${rows ? `<ul class="connlist">${rows}</ul>` : ''}
    ${body}
    <p class="small muted">${t('connectSafe')}</p></div>`;
}

function header() {
  return `<header class="top">
    <a class="brand" href="./" aria-label="RescueSOL home"><img src="${import.meta.env.BASE_URL}logo.svg" alt="" width="34" height="34"><span>Rescue<b>SOL</b></span></a>
    <div class="top-actions">
      <button class="chip connect ${Object.values(S.keys).some(Boolean) ? 'connected' : ''}" data-act="walletPanel">${headerWalletLabel()}</button>
      <button class="chip" data-act="lang">${getLang() === 'en' ? 'বাংলা' : 'English'}</button>
      <button class="chip" data-act="settings" aria-label="Settings">⚙︎ RPC</button>
    </div></header>
    <div class="shield"><strong>🔒 ${t('shield.title')}</strong> ${t('shield.body')}</div>`;
}

function stepper() {
  const steps = [t('step.scan'), t('step.receiver'), t('step.funding'), t('step.approve'), t('step.result')];
  return `<ol class="stepper">${steps.map((s, i) => `<li class="${i + 1 === S.step ? 'on' : i + 1 < S.step ? 'done' : ''}"><span>${i + 1 < S.step ? '✓' : i + 1}</span>${s}</li>`).join('')}</ol>`;
}

function settings() {
  if (!S.showSettings) return '';
  return `<div class="card settings"><h3>${t('rpc.title')}</h3><p class="muted">${t('rpc.body')}</p>
  <input id="rpc" value="${esc(S.rpc)}" spellcheck="false" autocomplete="off"><div class="row"><button class="btn" data-act="saveRpc">${t('save')}</button><button class="btn ghost" data-act="defRpc">${t('rpc.default')}</button></div></div>`;
}

function walletBadge(w) {
  const map = {
    normal: ['ok', t('w.normal'), t('w.normal.d')],
    reassigned: ['bad', t('w.reassigned'), t('w.reassigned.d', { owner: w.owner })],
    nonce: w.nonceRecoverable ? ['ok', t('w.nonceOk'), t('w.nonceOk.d')] : ['bad', t('w.nonce'), t('w.nonce.d', { auth: w.nonceAuthority || '?' })],
    'system-data': ['bad', t('w.sysdata'), t('w.sysdata.d')],
    empty: ['muted', t('w.empty'), t('w.empty.d')],
  };
  const [cls, title, desc] = map[w.kind];
  return `<div class="status ${cls}"><div><b>${title}</b><p>${esc(desc)}</p>
  <dl><dt>${t('owner')}</dt><dd class="mono">${esc(w.owner)}</dd><dt>SOL</dt><dd>${sol(w.lamports)} SOL ${w.kind === 'normal' || w.nonceRecoverable ? '' : `<span class="tag bad">${t('notRecoverable')}</span>`}</dd></dl></div></div>`;
}

function itemRow(i) {
  const movable = i.canTransfer || i.canClose;
  const tags = [];
  if (i.isNft) tags.push(`<span class="tag">NFT</span>`);
  if (i.is2022) tags.push(`<span class="tag">Token-2022</span>`);
  if (i.isPnft) tags.push(`<span class="tag">${t('tag.pnft')}</span>`);
  if (i.warnings.includes('rule-set')) tags.push(`<span class="tag warn" title="${esc(i.pnft?.ruleSet || '')}">${t('tag.ruleset')}</span>`);
  if (i.blockers.includes('pnft-locked') || i.blockers.includes('pnft-no-record')) tags.push(`<span class="tag bad">${t('tag.pnftlocked')}</span>`);
  if (i.isNative) tags.push(`<span class="tag">wSOL → SOL</span>`);
  if (i.blockers.includes('frozen')) tags.push(`<span class="tag bad">${t('tag.frozen')}</span>`);
  if (i.blockers.includes('non-transferable')) tags.push(`<span class="tag bad">${t('tag.nontransferable')}</span>`);
  if (i.warnings.includes('delegate')) tags.push(`<span class="tag warn" title="${esc(i.delegate)}">${t('tag.delegate')}</span>`);
  if (i.warnings.includes('permanent-delegate')) tags.push(`<span class="tag warn">${t('tag.permdelegate')}</span>`);
  if (i.warnings.includes('transfer-fee')) tags.push(`<span class="tag warn">${t('tag.fee', { pct: (i.feeBps / 100).toFixed(2) })}</span>`);
  if (i.warnings.includes('transfer-hook')) tags.push(`<span class="tag">Transfer hook</span>`);
  if (i.warnings.includes('close-authority')) tags.push(`<span class="tag warn">${t('tag.closeauth')}</span>`);
  const pos = S.scan?.defi?.positions?.find(p => p.mint === i.mint); if (pos) tags.push(`<span class="tag ok">${esc(t('df.posTag', { name: pos.name }))}</span>`);
  const what = i.canTransfer ? (i.canClose && S.closeAccounts ? t('act.moveClose') : t('act.move')) : i.canClose ? (i.isNative ? t('act.unwrap') : t('act.close')) : t('act.none');
  return `<label class="item ${movable ? '' : 'disabled'}">
    <input type="checkbox" data-sel="${esc(i.address)}" ${movable ? '' : 'disabled'} ${S.select.has(i.address) && movable ? 'checked' : ''}>
    ${i.isNft ? `<div class="thumb">${i.image ? `<img src="${esc(i.image)}" alt="" loading="lazy" referrerpolicy="no-referrer" width="56" height="56">` : '🖼️'}</div>` : ''}
    <div class="grow"><div class="iname">${esc(i.isNft ? i.name : (i.symbol || i.name))} <span class="muted mono">${short(i.mint)}</span></div>
    <div class="tags">${tags.join('')}</div><div class="muted small">${esc(what)}</div></div>
    <div class="amt">${i.isNft ? '1' : esc(i.uiAmount)}</div></label>`;
}

function cnftRow(x) {
  const ok = x.canTransfer;
  return `<label class="item ${ok ? '' : 'disabled'}"><input type="checkbox" data-sel="${esc(x.address)}" ${ok ? '' : 'disabled'} ${S.select.has(x.address) && ok ? 'checked' : ''}>
    <div class="thumb">${x.image ? `<img src="${esc(x.image)}" alt="" loading="lazy" referrerpolicy="no-referrer" width="56" height="56">` : '🖼️'}</div>
    <div class="grow"><div class="iname">${esc(x.name)} <span class="muted mono">${short(x.address)}</span></div>
    <div class="tags"><span class="tag">cNFT${x.version === 'v2' ? ' v2' : ''}</span>${ok ? '' : `<span class="tag bad">${t('ov.r.' + x.blocker)}</span>`}</div>
    <div class="muted small">${ok ? t('sm.cnft') : ''}</div></div><div class="amt">1</div></label>`;
}

function jupRow(e) {
  const amt = (Number(e.amount) / 1e6).toLocaleString('en-US', { maximumFractionDigits: 6 });
  const row = (address, ok, title, sub, tagHtml) => `<label class="item ${ok ? '' : 'disabled'}"><input type="checkbox" data-sel="${esc(address)}" ${ok ? '' : 'disabled'} ${S.select.has(address) && ok ? 'checked' : ''}>
    <div class="grow"><div class="iname">${t('jupWord')} <span class="muted mono">${short(address)}</span></div><div class="tags">${tagHtml}</div><div class="muted small">${sub}</div></div><div class="amt">${title}</div></label>`;
  const lockTag = e.canWithdraw ? '' : `<span class="tag bad">${e.isMaxLock ? t('df.jupMax') : t('df.jupLocked', { date: new Date(e.endsAt * 1000).toLocaleDateString() })}</span>`;
  return row(e.address, e.canWithdraw, `${amt} JUP`, e.canWithdraw ? t('sm.jup') : '', `<span class="tag">JUP</span>${lockTag}`) +
    e.partials.map(p => row(p.address, p.canWithdraw, `${(Number(p.amount) / 1e6).toLocaleString('en-US', { maximumFractionDigits: 6 })} JUP`, p.canWithdraw ? t('sm.jupPartial') : '', `<span class="tag">JUP unstake</span>`)).join('');
}

function nonceRow(n) {
  const ok = n.canTransfer, mode = S.nonceModes?.[n.address] || 'withdraw';
  return `<div class="item ${ok ? '' : 'disabled'}"><input type="checkbox" data-sel="${esc(n.address)}" ${ok ? '' : 'disabled'} ${S.select.has(n.address) && ok ? 'checked' : ''}>
    <div class="grow"><div class="iname">${t('nonceWord')} <span class="muted mono">${short(n.address)}</span></div>
    <div class="tags">${n.isSelf ? `<span class="tag">${t('nc.self')}</span>` : ''}${ok ? '' : `<span class="tag bad">${t('nc.attacker')}</span>`}</div>
    ${ok ? `<select data-nmode="${esc(n.address)}" aria-label="${t('st.action')}">${['withdraw', 'authorize'].map(m => `<option value="${m}" ${m === mode ? 'selected' : ''}>${t('sm.nonce' + (m === 'authorize' ? 'Authorize' : 'Withdraw'))}</option>`).join('')}</select>` : `<div class="muted small mono">${short(n.authority)}</div>`}</div>
    <div class="amt">${sol(n.lamports)} SOL</div></div>`;
}

function domainRow(d) {
  const ok = d.canTransfer;
  return `<label class="item ${ok ? '' : 'disabled'}"><input type="checkbox" data-sel="${esc(d.address)}" ${ok ? '' : 'disabled'} ${S.select.has(d.address) && ok ? 'checked' : ''}>
    <div class="grow"><div class="iname">${esc(d.name || short(d.address))} <span class="muted mono">${short(d.address)}</span></div>
    <div class="tags"><span class="tag">.sol</span>${ok ? '' : `<span class="tag bad">${t('dm.class')}</span>`}</div>
    <div class="muted small">${ok ? t('sm.domain') : t('dm.classNote')}</div></div></label>`;
}

const SM = ['withdraw', 'authorize', 'deactivate'];
function stakeRow(x) {
  const modes = SM.filter(m => x.can[m]);
  const mode = S.stakeModes[x.address] && x.can[S.stakeModes[x.address]] ? S.stakeModes[x.address] : x.defaultMode;
  const tags = [`<span class="tag ${x.state === 'inactive' ? '' : 'ok'}">${t('st.' + x.state)}</span>`];
  if (x.stakerMe && x.withdrawerMe) tags.push(`<span class="tag">${t('st.both')}</span>`);
  else tags.push(`<span class="tag warn">${x.stakerMe ? t('st.stakerOnly') : t('st.withdrawerOnly')}</span>`);
  if (x.locked) tags.push(`<span class="tag warn">${t('st.locked')}</span>`);
  const hint = !modes.length ? t('st.none') : x.state === 'inactive' ? '' : x.state === 'deactivating' ? t('st.hintDeactivating') : t('st.hintActive');
  return `<div class="item stake ${modes.length ? '' : 'disabled'}">
    <input type="checkbox" data-sel="${esc(x.address)}" ${modes.length ? '' : 'disabled'} ${S.select.has(x.address) && modes.length ? 'checked' : ''}>
    <div class="grow"><div class="iname">${t('stakeWord')} <span class="muted mono">${short(x.address)}</span></div>
    <div class="tags">${tags.join('')}</div>
    ${modes.length ? `<select data-smode="${esc(x.address)}" aria-label="${t('st.action')}">${modes.map(m => `<option value="${m}" ${m === mode ? 'selected' : ''}>${t('sm.' + m)}</option>`).join('')}</select>` : ''}
    ${hint ? `<div class="muted small">${hint}</div>` : ''}</div>
    <div class="amt">${sol(x.lamports)} SOL</div></div>`;
}

const reasonLabel = (r) => t('ov.r.' + r);
function overviewHtml(sc) {
  const o = buildOverview(sc), c = o.counts;
  const tile = (n, label, sub = '', cls = '') => `<div class="tile ${cls}"><div class="tn">${n}</div><div class="tl">${label}</div>${sub ? `<div class="ts">${sub}</div>` : ''}</div>`;
  const tiles = [
    tile(c.tokens, t('assets'), c.tokens ? t('ov.movable', { n: c.tokensMovable }) : ''),
    tile(c.nfts, t('collectibles'), c.nfts ? t('ov.movable', { n: c.nftsMovable }) + (c.pnfts ? ` · ${c.pnfts} pNFT` : '') : ''),
    tile(c.stakes, t('stakes'), c.stakes ? `${sol(o.stakeLamports)} SOL` : ''),
    tile(c.domains, t('domains'), c.domains ? t('ov.movable', { n: c.domainsMovable }) : ''),
    tile(c.cnfts, t('cnfts'), c.cnfts ? t('ov.movable', { n: c.cnftsMovable }) : ''),
    ...(c.jupStakes || c.positionNfts || c.defiExplain ? [tile(c.jupStakes + c.positionNfts + c.defiExplain, t('defi'), c.jupMovable ? t('ov.movable', { n: c.jupMovable }) : '')] : []),
    ...(c.nonces ? [tile(c.nonces, t('nonces'), t('ov.movable', { n: c.noncesMovable }))] : []),
    tile(`${sol(o.stuckLamports)}`, t('ov.stuck'), o.stuckLamports ? t('notRecoverable') : '—', o.stuckLamports ? 'bad' : ''),
    tile(`${sol(o.rentBack)}`, t('ov.rent'), 'SOL', o.rentBack ? 'ok' : ''),
  ].join('');
  const icon = { urgent: '🔴', todo: '🟡', info: '🔹' };
  const fmt = (a) => t('ov.a.' + a.id, { ...a.params, sol: a.params.lamports != null ? sol(a.params.lamports) : '', kindName: a.params.kind ? t('ov.k.' + a.params.kind) : '', fee: FEE ? `$${FEE_USD.toFixed(2)}` : '' });
  const blocked = o.blocked.length ? `<details class="blocked"><summary>${t('ov.blockedTitle', { n: o.blocked.length })}</summary><ul>${o.blocked.map(b => `<li><b>${esc(b.name)}</b> <span class="muted mono">${short(b.address)}</span> — ${b.reasons.map(reasonLabel).join(', ') || t('ov.r.unknown')}</li>`).join('')}</ul></details>` : '';
  return `${walletBadge(o.wallet)}
  <div class="tiles">${tiles}</div>
  <h3>${t('ov.nextTitle')}</h3>
  <ol class="actions">${o.actions.map(a => `<li class="act ${a.level}"><span class="ai">${icon[a.level]}</span><span>${fmt(a)}</span></li>`).join('')}</ol>
  ${blocked}`;
}

function step1() {
  const sc = S.scan;
  let res = '';
  if (sc) {
    const movable = [...sc.items.filter(i => i.canTransfer || i.canClose), ...(sc.stakes || []).filter(x => x.defaultMode), ...(sc.domains || []).filter(d => d.canTransfer), ...(sc.cnfts || []).filter(x => x.canTransfer), ...(sc.nonces || []).filter(n => n.canTransfer), ...jupKeys(sc).map(address => ({ address }))];
    const details = `${walletBadge(sc.wallet)}
    ${sc.wallet.kind !== 'normal' && !sc.wallet.nonceRecoverable && sc.wallet.lamports > 0 ? `<div class="note warn">${t('solLost', { sol: sol(sc.wallet.lamports) })}</div>` : ''}
    ${sc.wallet.kind === 'normal' ? `<div class="note">${t('normalHint')}</div>` : ''}
    ${sc.partial ? `<div class="note warn">${t('partialScan')}${sc.partialWhy ? `<div class="small muted mono">${esc(sc.partialWhy)}</div>` : ''}</div>` : ''}
    ${(() => {
      const nfts = sc.items.filter(i => i.isNft), toks = sc.items.filter(i => !i.isNft);
      const stk = sc.stakes?.length ? `<h3>${t('stakes')} (${sc.stakes.length})</h3><div class="items">${sc.stakes.map(stakeRow).join('')}</div><p class="small muted">${t('stakeNote')}</p>${sc.stakePartial ? `<div class="note warn small">${t('stakePartial')}</div>` : ''}` : (sc.stakePartial ? `<div class="note small">${t('stakePartial')}</div>` : '');
      const dom = sc.domains?.length ? `<h3>${t('domains')} (${sc.domains.length})</h3><div class="items">${sc.domains.map(domainRow).join('')}</div>` : '';
      const cn = sc.cnfts?.length ? `<h3>${t('cnfts')} (${sc.cnfts.length})</h3>
        ${sc.cnfts.filter(x => x.canTransfer).length > CNFT_DEFAULT_MAX ? `<div class="note small">${t('cn.many')}</div>` : ''}
        <div class="row"><button class="linkbtn" data-act="cnftAll">${t('cn.selAll')}</button> · <button class="linkbtn" data-act="cnftNone">${t('cn.selNone')}</button></div>
        <div class="items">${sc.cnfts.map(cnftRow).join('')}</div><p class="small muted">${t('cn.note')}</p>${sc.cnftsTruncated ? `<div class="note small">${t('cn.truncated')}</div>` : ''}` : '';
      const nc = sc.nonces?.length ? `<h3>${t('nonces')} (${sc.nonces.length})</h3><div class="items">${sc.nonces.map(nonceRow).join('')}</div><p class="small muted">${t('nc.note')}</p>` : '';
      const ncNote = sc.noncesUnavailable ? `<div class="note small">${t('nc.unavailable')}</div>` : '';
      const df = sc.defi; const jupRows = (df?.jup || []).map(jupRow).join('');
      const exRows = (df?.explain || []).map(x => `<div class="item disabled"><div class="grow"><div class="iname">${esc(x.name)} <span class="muted mono">${short(x.address)}</span></div><div class="tags"><span class="tag bad">${t('df.manual')}</span></div></div></div>`).join('');
      const dfSec = (jupRows || exRows || df?.positions?.length) ? `<h3>${t('defi')}</h3><div class="items">${jupRows}${exRows}</div>${jupRows ? `<p class="small muted">${t('df.jupNote')}</p>` : ''}${df.positions?.length ? `<p class="small muted">${df.positions.map(p => esc(t('df.posTag', { name: p.name }) + ' ' + short(p.mint))).join(' · ')}<br>${t('df.posNote')}</p>` : ''}` : '';
      const dfNote = df?.unavailable ? `<div class="note small">${t('df.unavailable')}</div>` : '';
      const cnNote = sc.cnftsUnavailable ? `<div class="note warn small">${t('cn.unavailable')}${sc.cnftsWhy ? `<div class="muted mono">${esc(sc.cnftsWhy)}</div>` : ''}</div>` : '';
      const domNote = sc.domainsPartial ? `<div class="note warn small">${t('domainsPartial')}</div>` : '';
      if (!sc.items.length) return `<h3>${t('assets')} (0)</h3><p class="muted">${t('noTokens')}</p>${stk}${dom}${cn}${nc}${dfSec}${domNote}${cnNote}${ncNote}${dfNote}`;
      return `${toks.length ? `<h3>${t('assets')} (${toks.length})</h3><div class="items">${toks.map(itemRow).join('')}</div>` : ''}
      ${nfts.length ? `<h3>${t('collectibles')} (${nfts.length})</h3><div class="items">${nfts.map(itemRow).join('')}</div><p class="small muted">${t('nftNote')}</p>` : ''}${stk}${dom}${cn}${nc}${domNote}${cnNote}${ncNote}`;
    })()}
    <details class="addmint" ${sc.partial || !sc.items.length ? 'open' : ''}><summary>${t('addMintTitle')}</summary>
      <p class="small muted">${t('addMintBody')}</p>
      <input id="mintAddr" placeholder="${t('addMintPh')}" spellcheck="false" autocomplete="off" autocapitalize="off">
      <button class="btn" data-act="addMint">${t('addMintBtn')}</button>
      <p class="small muted">${t('addDomainBody')}</p>
      <input id="domainName" placeholder="${t('addDomainPh')}" spellcheck="false" autocomplete="off" autocapitalize="off">
      <button class="btn" data-act="addDomain">${t('addDomainBtn')}</button>
      <p class="small muted">${t('nc.addBody')}</p>
      <input id="nonceAddr" placeholder="${t('nc.addPh')}" spellcheck="false" autocomplete="off" autocapitalize="off">
      <button class="btn" data-act="addNonce">${t('nc.addBtn')}</button></details>
    <label class="toggle"><input type="checkbox" data-act="closeToggle" ${S.closeAccounts ? 'checked' : ''}> ${t('closeOpt', { sol: sol(sc.rentInTokenAccounts) })}</label>`;
    const tab = S.tab || 'overview';
    res = `<div class="tabs" role="tablist">${['overview', 'details'].map(k => `<button class="tab ${tab === k ? 'on' : ''}" role="tab" aria-selected="${tab === k}" data-act="tab" data-tab="${k}">${t('tab.' + k)}</button>`).join('')}</div>
    ${tab === 'overview' ? overviewHtml(sc) : details}
    <button class="btn primary" data-act="to2" ${movable.length && S.select.size ? '' : 'disabled'}>${t('continue')}</button>`;
  }
  return `<section class="card"><h2>${t('s1.title')}</h2><p class="muted">${t('s1.body')}</p>
    <input id="addr" placeholder="${t('s1.ph')}" value="${esc(S.addrDraft ?? S.compromised)}" spellcheck="false" autocomplete="off" autocapitalize="off">
    <button class="btn primary" data-act="scan">${t('scan')}</button>
    ${S.rpc === DEFAULT_RPC ? `<p class="small muted">${t('rpcTip')} <button class="linkbtn" data-act="settings">⚙︎ RPC</button></p>` : ''}${res}</section>`;
}

function receiverChecks(r) {
  if (!r) return '';
  if (!isValidAddress(r)) return `<div class="note bad">${t('err.badaddr')}</div>`;
  if (r === S.compromised) return `<div class="note bad">${t('err.recvSame')}</div>`;
  if (!isOnCurve(r)) return `<div class="note warn">${t('warn.offcurve')}</div>`;
  return `<div class="note ok">✓ ${t('recvOk')}</div>`;
}
const receiverValid = (r) => isValidAddress(r) && r !== S.compromised;

function step2() {
  return `<section class="card"><h2>${t('s2.title')}</h2><p class="muted">${t('s2.body')}</p>
  <input id="recv" placeholder="${t('s2.ph')}" value="${esc(S.receiver)}" spellcheck="false" autocomplete="off" autocapitalize="off">
  <div id="recvcheck">${receiverChecks(S.receiver)}</div>
  <div class="row"><button class="btn ghost" data-act="back">${t('back')}</button><button class="btn primary" data-act="to3" ${receiverValid(S.receiver) ? '' : 'disabled'}>${t('continue')}</button></div></section>`;
}

function walletButtons(role) {
  const found = W.detected();
  const url = location.href;
  if (!found.length) {
    return `<div class="connect-box"><div class="cb-title">🔌 ${t('connectWallet')}</div>
    <div class="note">${W.isMobile() ? t('mobileNoWallet') : t('desktopNoWallet')}</div>
    <div class="wallets">${W.WALLETS.filter(w => w.deeplink).map(w => `<a class="btn wallet-btn primary" href="${esc(w.deeplink(url))}"><span class="wname">${t('openIn', { w: w.name })}</span></a>`).join('')}</div></div>`;
  }
  return `<div class="connect-box"><div class="cb-title">🔌 ${t('connectWallet')}</div>
  <div class="wallets">${found.map(w => `<button class="btn wallet-btn" data-act="connect" data-w="${w.id}" data-role="${role}"><span class="wname">${w.name}</span><span class="small muted">${S.keys[w.id] ? '✓ ' + short(S.keys[w.id]) : t('tapConnect')}</span></button>`).join('')}</div></div>`;
}

function costs() {
  if (!S.plan) return '';
  const T = S.plan.totals;
  const nonceDep = S.useNonce ? (S.nonceRent || 1_447_680) * T.txCount + 5000 * 2 : 0;
  const need = T.baseFees + T.priority + T.ataRent + T.serviceFee + nonceDep;
  const enough = (S.feeBalance ?? 0) >= need + 5000;
  return `<table class="costs">
   <tr><td>${t('c.network')} (${T.txCount} tx)</td><td>${sol(T.baseFees + T.priority)} SOL</td></tr>
   <tr><td>${t('c.ata')}</td><td>${sol(T.ataRent)} SOL</td></tr>
   ${S.useNonce ? `<tr><td>${t('c.nonce')}</td><td>${sol(nonceDep)} SOL</td></tr>` : ''}
   <tr class="${feeNow() ? 'fee' : ''}"><td>${t('c.service')}</td><td>${feeNow() ? `${feeText(feeNow())}${feeNote(feeNow())}` : t('c.noService')}</td></tr>
   <tr class="total"><td>${t('c.total')}</td><td>${sol(need)} SOL</td></tr>
   <tr><td>${t('c.balance')}</td><td class="${enough ? 'okc' : 'badc'}">${sol(S.feeBalance ?? 0)} SOL</td></tr>
   <tr><td>${t('c.back')}</td><td class="okc">+${sol(T.rentBack)} SOL</td></tr>
   ${T.stakeOut ? `<tr><td>${t('c.stakeOut')}</td><td class="okc">+${sol(T.stakeOut)} SOL</td></tr>` : ''}</table>
   ${enough ? '' : `<div class="note bad">${t('err.lowBalance')}</div>`}`;
}

function step3() {
  return `<section class="card"><h2>${t('s3.title')}</h2><p class="muted">${t('s3.body')}</p>
  ${S.feePayer ? `<div class="note ok">${t('feeConnected')} <b class="mono">${short(S.feePayer)}</b> · ${sol(S.feeBalance ?? 0)} SOL</div>` : ''}
  ${walletButtons('fee')}
  <div class="note">${t('mobileHint')}</div>
  <label class="toggle"><input type="checkbox" data-act="nonceToggle" ${S.useNonce ? 'checked' : ''}> <span><b>${t('nonce.title')}</b><br><span class="muted small">${t('nonce.body')}</span></span></label>
  <div class="row"><button class="btn ghost" data-act="back">${t('back')}</button><button class="btn primary" data-act="build" ${S.feePayer ? '' : 'disabled'}>${t('buildSim')}</button></div></section>`;
}

function signerRow(role, pk, signed) {
  const id = walletFor(pk);
  const blocked = role === 'auth' && S.useNonce && !S.session; // nonce accounts must be prepared by the safe wallet first
  const title = role === 'fee' ? t('sig.fee') : t('sig.auth');
  return `<div class="signer ${signed ? 'signed' : ''}"><div class="grow"><b>${title}</b><div class="mono small">${esc(pk)}</div>
   <div class="small ${id ? 'okc' : 'muted'}">${signed ? '✓ ' + t('sig.done') : id ? t('sig.ready', { w: W.WALLETS.find(w => w.id === id).name }) : t('sig.switch', { pk: short(pk) })}</div></div>
   ${signed ? '' : `<button class="btn ${id ? 'primary' : ''}" data-act="sign" data-role="${role}" ${id && !blocked ? '' : 'disabled'}>${t('sig.btn')}</button>`}</div>
   ${blocked && !signed ? `<div class="note small">${t('sig.feeFirst')}</div>` : ''}
   ${signed || id || blocked ? '' : walletButtons(role === 'fee' ? 'fee' : 'auth')}
   ${role === 'auth' && !signed ? `<details class="localkey" ${S.lkOpen ? 'open' : ''}><summary>${t('lk.title')}</summary><p class="small muted">${t('lk.body')}</p>
     <input id="localKey" type="password" placeholder="${t('lk.ph')}" spellcheck="false" autocomplete="off" autocapitalize="off" autocorrect="off">
     <button class="btn" data-act="signLocal">${t('lk.btn')}</button></details>` : ''}`;
}

function step4() {
  const sess = S.session;
  const meta = sess?.meta || (S.plan ? txMeta() : []);
  const sims = sess?.sims || S.plan?.batches.map(b => b.sim) || [];
  const txs = sess ? sess.txs.map(B.deserializeTx) : null;
  const feeSigned = txs ? txs.every(x => B.hasSigned(x, sess.feePayer)) : false;
  const authSigned = txs ? txs.every(x => B.hasSigned(x, sess.authority)) : false;
  const ready = S.feeAck || !feeNow();
  return `<section class="card"><h2>${t('s4.title')}</h2>
  <p class="muted">${t('s4.body', { r: short(S.receiver) })}</p>
  ${S.skippedCnfts?.length && !sess ? `<div class="note warn small">${t('cn.skipped', { n: S.skippedCnfts.length })}</div>` : ''}
  ${meta.map((m, i) => `<div class="tx"><div class="txh"><b>${t('tx')} ${m.n}/${meta.length}</b>
     <span class="tag ${sims[i]?.ok ? 'ok' : 'bad'}">${sims[i]?.ok ? t('simOk', { cu: (sims[i].units || 0).toLocaleString() }) : t('simFail')}</span></div>
     <ul>${m.items.map(it => `<li>${esc(it.label)} — ${it.jup ? t(it.jup === 'partial' ? 'sm.jupPartial' : 'sm.jup') : it.nonce ? t('sm.nonce' + (it.nonce === 'authorize' ? 'Authorize' : 'Withdraw')) : it.cnft ? t('sm.cnft') : it.domain ? t('sm.domain') : it.stake ? t('sm.' + it.stake) : `${it.transfers ? t('act.move') : ''}${it.transfers && it.closes ? ' + ' : ''}${it.closes ? t('act.closeShort') : ''}`}</li>`).join('')}
     ${m.fee && feeNow() ? `<li class="fee">${t('feeLine', { fee: feeText(feeNow()), to: short(feeNow().to) })}</li>` : ''}</ul>
     ${!sims[i]?.ok && sims[i]?.logs ? `${sims[i].logs.some(l => /Stake1111.*failed: custom program error: 0x10/.test(l)) ? `<div class="note warn small">${t('stakeEpochBusy')}</div>` : ''}<pre>${esc(sims[i].logs.slice(-8).join('\n'))}</pre>` : ''}</div>`).join('')}
  ${costs()}
  ${feeNow() ? `<label class="toggle"><input type="checkbox" data-act="feeAck" ${S.feeAck ? 'checked' : ''}> ${t('feeAck', { fee: feeText(feeNow()) })}</label>${feeNote(feeNow())}` : ''}
  <h3>${t('sigs')}</h3><p class="muted small">${t('sigs.body')}</p>
  ${S.error ? `<div class="note bad err err-inline"><pre>${esc(S.error)}</pre></div>` : ''}${S.busy ? `<div class="busy"><span class="spin"></span>${esc(S.busy)}</div>` : ''}
  ${ready ? `${signerRow('fee', sess?.feePayer || S.feePayer, feeSigned)}${signerRow('auth', sess?.authority || S.compromised, authSigned)}` : `<div class="note">${t('ackFirst')}</div>`}
  ${S.signInfo ? `<div class="note ok small">${esc(S.signInfo)}</div>` : ''}
  ${sess?.setupSig ? `<p class="small muted">${t('nonceReady')} <a href="${txLink(sess.setupSig)}" target="_blank" rel="noopener">Solscan ↗</a></p>` : ''}
  <div class="note warn small">${t('phantomWarn')}</div>
  <div class="row"><button class="btn ghost" data-act="back">${t('back')}</button><button class="btn ghost" data-act="reset">${t('startOver')}</button></div></section>`;
}

function step5() {
  const sess = S.session; if (!sess) return '';
  const allOk = sess.results.every(r => r.ok);
  return `<section class="card"><h2>${allOk ? '🎉 ' + t('s5.ok') : t('s5.partial')}</h2>
  <p class="muted">${t('s5.body', { r: esc(sess.receiver) })}</p>
  ${sess.results.map((r, i) => `<div class="tx"><b>${t('tx')} ${i + 1}</b> <span class="tag ${r.ok ? 'ok' : 'bad'}">${r.ok ? t('confirmed') : t('failed')}</span>
   ${r.sig ? `<div><a class="mono small" href="${txLink(r.sig)}" target="_blank" rel="noopener">${short(r.sig)} · Solscan ↗</a></div>` : ''}${r.err ? `<pre>${esc(r.err)}</pre>` : ''}</div>`).join('')}
  <p><a href="${accLink(sess.receiver)}" target="_blank" rel="noopener">${t('viewReceiver')} ↗</a></p>
  ${sess.nonces?.length ? (sess.cleanupSig ? `<div class="note ok">${t('refunded')} <a href="${txLink(sess.cleanupSig)}" target="_blank" rel="noopener">Solscan ↗</a></div>`
     : `<div class="note">${t('refundHint')}</div>${walletFor(sess.feePayer) ? `<button class="btn" data-act="refund">${t('refundBtn')}</button>` : `<p class="small muted">${t('sig.switch', { pk: short(sess.feePayer) })}</p>${walletButtons('fee')}`}`) : ''}
  ${sess.meta?.some(m => m.items.some(it => it.stake === 'deactivate')) ? `<div class="note">${t('afterDeactivate')}</div>` : ''}
  ${sess.meta?.some(m => m.items.some(it => it.stake === 'authorize')) ? `<div class="note">${t('afterAuthorize')}</div>` : ''}
  <div class="note">${t('after')}</div>
  <button class="btn ghost" data-act="reset">${t('newRecovery')}</button></section>`;
}

function debugPanel() {
  if (S.step < 4 && !DBG.length) return '';
  return `<details class="dbg" ${S.step >= 4 ? 'open' : ''}><summary>${t('dbg.title')} · build ${esc(BUILD)}</summary><pre id="dbglog">${esc(dbgText())}</pre>
   <div class="row"><button class="btn ghost" data-act="copyDbg">${t('dbg.copy')}</button><button class="btn ghost" data-act="clearDbg">${t('dbg.clear')}</button></div></details>`;
}

function howItWorks() {
  return `<section class="card how"><h2>${t('how.title')}</h2><ol>${[1, 2, 3, 4].map(n => `<li>${t('how.' + n)}</li>`).join('')}</ol>
  <h3>${t('faq.title')}</h3>${[1, 2, 3, 4, 5].map(n => `<details><summary>${t('faq.q' + n)}</summary><p>${t('faq.a' + n)}</p></details>`).join('')}</section>`;
}

let dropLocalKey = false; // set after the pasted key was used: the field must not be restored by the next render
function render() {
  const steps = { 1: step1, 2: step2, 3: step3, 4: step4, 5: step5 };
  // keep what the user typed (a wallet event or a background update re-renders the page)
  const typed = {}; document.querySelectorAll('#app input[id]:not([type=checkbox])').forEach(el => { if (el.value && !(el.id === 'localKey' && dropLocalKey)) typed[el.id] = el.value; });
  dropLocalKey = false;
  $('#app').innerHTML = `${header()}<main>${walletPanel()}${settings()}${stepper()}
   ${S.stale ? `<div class="note warn">${t('staleBuild')} <button class="btn" data-act="reload">${t('reloadNow')}</button></div>` : ''}
   ${S.notice ? `<div class="note">${esc(S.notice)}</div>` : ''}
   ${S.error && S.step !== 4 ? `<div class="note bad err"><pre>${esc(S.error)}</pre></div>` : ''}
   ${S.busy && S.step !== 4 ? `<div class="busy"><span class="spin"></span>${esc(S.busy)}</div>` : ''}
   ${steps[S.step]()}${S.step >= 4 ? debugPanel() : ''}${howItWorks()}</main>
   <footer><p>${t('footer.safe')}</p><p><a href="${REPO_URL}" target="_blank" rel="noopener">${t('footer.src')}</a> · ${t('footer.notrack')} · RPC: <span class="mono">${esc(new URL(S.rpc).host)}</span> · build <span class="mono">${typeof __BUILD__ === 'undefined' ? 'dev' : __BUILD__}</span></p><p class="by">by Sazid</p></footer>`;
  for (const [id, v] of Object.entries(typed)) { const el = document.getElementById(id); if (el && !el.value) el.value = v; }
  const dl = document.getElementById('dbglog'); if (dl) dl.scrollTop = dl.scrollHeight;
}

// ---------------------------------------------------------------- events
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]'); if (!el) return;
  const a = el.dataset.act;
  if (a === 'unstick') { RUN++; S.busy = ''; S.error = t('err.stopped'); dlog('you tapped Stop waiting', 'err'); render(); return; }
  if (a === 'copyDbg') { const txt = `RescueSOL build ${BUILD}\n${dbgText()}`; (navigator.clipboard?.writeText(txt) || Promise.reject()).then(() => { el.textContent = '✓'; }, () => { const r = document.createRange(); r.selectNodeContents(document.getElementById('dbglog')); getSelection().removeAllRanges(); getSelection().addRange(r); }); return; }
  if (a === 'clearDbg') { DBG.length = 0; try { sessionStorage.removeItem(DBG_KEY); } catch {} render(); return; }
  if (S.busy) return;
  if (el.tagName === 'INPUT') return; // handled by change
  if (a === 'lang') { setLang(getLang() === 'en' ? 'bn' : 'en'); render(); }
  if (a === 'settings') { S.showSettings = !S.showSettings; render(); }
  if (a === 'walletPanel') {
    const found = W.detected();
    // In a wallet's in-app browser (one injected wallet, not connected yet) connect it straight away.
    if (!S.showWalletPanel && !connectedList().length && found.length === 1) { connectWallet(found[0].id, S.step === 3 ? 'fee' : 'any'); return; }
    S.showWalletPanel = !S.showWalletPanel; render();
  }
  if (a === 'saveRpc' || a === 'defRpc') {
    const v = a === 'defRpc' ? DEFAULT_RPC : $('#rpc').value.trim();
    try { const u = new URL(v); if (!/^https?:$/.test(u.protocol)) throw 0; S.rpc = v; (a === 'defRpc' ? localStorage.removeItem(RPC_KEY) : localStorage.setItem(RPC_KEY, v)); S.conn = connFor(v); S.showSettings = false; S.notice = ''; S.error = ''; render(); }
    catch { S.error = t('err.rpc'); render(); }
  }
  if (a === 'scan') doScan();
  if (a === 'addMint') {
    const m = ($('#mintAddr')?.value || '').trim();
    if (!isValidAddress(m)) { S.error = t('err.badaddr'); return render(); }
    S.extraMints = [...new Set([...(S.extraMints || []), m])]; S.mintsFor = S.compromised;
    $('#addr').value = S.compromised; doScan();
  }
  if (a === 'addDomain') {
    const n = ($('#domainName')?.value || '').trim().toLowerCase().replace(/^\./, '');
    if (!/^[a-z0-9_-]{1,63}(\.sol)?$/.test(n)) { S.error = t('dm.badname'); return render(); }
    S.extraDomains = [...new Set([...(S.extraDomains || []), n.replace(/\.sol$/, '')])]; S.domainsFor = S.compromised;
    $('#addr').value = S.compromised; doScan();
  }
  if (a === 'cnftAll') { (S.scan?.cnfts || []).filter(x => x.canTransfer).forEach(x => S.select.add(x.address)); render(); }
  if (a === 'cnftNone') { (S.scan?.cnfts || []).forEach(x => S.select.delete(x.address)); render(); }
  if (a === 'addNonce') {
    const m = ($('#nonceAddr')?.value || '').trim();
    if (!isValidAddress(m)) { S.error = t('err.badaddr'); return render(); }
    S.extraNonces = [...new Set([...(S.extraNonces || []), m])]; S.domainsFor = S.compromised;
    $('#addr').value = S.compromised; doScan();
  }
  if (a === 'tab') { S.tab = el.dataset.tab; render(); }
  if (a === 'reload') { location.replace(`${location.pathname}?v=${Date.now()}`); }
  if (a === 'to2') { S.step = 2; saveSession(); render(); }
  if (a === 'to3') {
    S.receiver = $('#recv').value.trim(); S.step = 3;
    // A safe wallet already connected from the header becomes the fee payer.
    const k = connectedList().find(([, pk]) => pk && pk !== S.compromised);
    if (!S.feePayer && k) { S.feePayer = k[1]; S.feeWallet = k[0]; S.plan = null; }
    saveSession(); refreshFeeBalance().then(render).catch(() => {}); render(); }
  if (a === 'back') { if (S.step === 4 && S.session) { if (!confirm(t('confirmBack'))) return; } S.step = Math.max(1, S.step - 1); S.error = ''; render(); }
  if (a === 'connect') { S.showWalletPanel = false; connectWallet(el.dataset.w, el.dataset.role); }
  if (a === 'build') buildPlan();
  if (a === 'sign') signAs(el.dataset.role);
  if (a === 'signLocal') signLocal();
  if (a === 'refund') cleanupNonces();
  if (a === 'reset') { if (confirm(t('confirmReset'))) resetAll(); }
});
document.addEventListener('change', (e) => {
  const el = e.target;
  if (el.dataset.nmode) { (S.nonceModes ||= {})[el.dataset.nmode] = el.value; S.plan = null; render(); }
  if (el.dataset.smode) { S.stakeModes[el.dataset.smode] = el.value; S.plan = null; render(); }
  if (el.dataset.sel) { el.checked ? S.select.add(el.dataset.sel) : S.select.delete(el.dataset.sel); render(); }
  if (el.dataset.act === 'closeToggle') { S.closeAccounts = el.checked; render(); }
  if (el.dataset.act === 'nonceToggle') { S.useNonce = el.checked; S.plan = null; saveSession(); render(); }
  if (el.dataset.act === 'feeAck') { S.feeAck = el.checked; saveSession(); render(); }
});
document.addEventListener('input', (e) => {
  if (e.target.id === 'addr') S.addrDraft = e.target.value;
  if (e.target.id === 'recv') {
    S.receiver = e.target.value.trim();
    $('#recvcheck').innerHTML = receiverChecks(S.receiver);
    const b = document.querySelector('[data-act="to3"]'); if (b) b.disabled = !receiverValid(S.receiver);
  }
});
document.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.id === 'addr') doScan(); });

// ---------------------------------------------------------------- boot
const phantomPhoneDefault = () => { try { if (W.isMobile() && W.WALLETS[0].get() && !sessionStorage.getItem(SKEY)) S.useNonce = false; } catch {} };
loadSession();
phantomPhoneDefault();
render();
let watching = false;
function startWatch() {
  if (watching) return; watching = true;
  phantomPhoneDefault();
  W.eagerConnect().catch(() => {});
  W.watch((id, pk) => { S.keys[id] = pk; if (!S.busy) render(); });
}
window.addEventListener('load', () => setTimeout(startWatch, 300));
setTimeout(startWatch, 1200);
// a scan that triggered the reload to the new build continues by itself
try { const as = sessionStorage.getItem('rescuesol.autoscan'); sessionStorage.removeItem('rescuesol.autoscan'); if (as && S.step === 1 && $('#addr')) { $('#addr').value = as; dlog(`reloaded to build ${BUILD}; scanning again`); setTimeout(doScan, 400); } } catch {}
if (S.step === 4 && S.session && !S.plan) { /* restored mid-signing: everything needed is in S.session */ }
