// Requires: solana-test-validator running, and `npm run build && npx vite preview --port 4173 --host 127.0.0.1`.
// Headless UI test: mock Phantom (single app, two accounts, account switching) against a local validator.
import { chromium } from 'playwright-core';
import bs58 from 'bs58';
import { TransactionMessage, TransactionInstruction } from '@solana/web3.js';
import { Connection, Keypair, LAMPORTS_PER_SOL, SystemProgram, Transaction, PublicKey, sendAndConfirmTransaction, VersionedTransaction, StakeProgram, Authorized, Lockup } from '@solana/web3.js';
import { makeUmi, createNft } from './helpers/mpl.mjs';
import { createRegistry } from './helpers/sns.mjs';
import { parseNameHeader, domainKey } from '../src/core/domains.js';
import { cnftEnv } from './helpers/cnftdas.mjs';
import { createMint, getOrCreateAssociatedTokenAccount, mintTo, TOKEN_PROGRAM_ID } from '@solana/spl-token';

const RPC = process.env.RPC || 'http://127.0.0.1:8999'; // validator with Token Metadata loaded (see test/nft-e2e.mjs)
const c = new Connection(RPC, 'confirmed');
const MEMO = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
const safe = Keypair.generate(), victim = Keypair.generate(), issuer = Keypair.generate(), receiver = Keypair.generate();
for (const k of [safe, victim, issuer]) { const s = await c.requestAirdrop(k.publicKey, (k === victim ? 5 : 2) * LAMPORTS_PER_SOL); await c.confirmTransaction(s); }
const usdc = await createMint(c, issuer, issuer.publicKey, null, 6);
const a = await getOrCreateAssociatedTokenAccount(c, issuer, usdc, victim.publicKey);
await mintTo(c, issuer, usdc, a.address, issuer, 102_630_000n);
const { umi } = makeUmi(RPC, issuer);
const nft = await createNft(umi, { owner: victim.publicKey, name: 'Sunrise #1', uri: 'https://nft.test/nft.json', standard: 'nft' });
const pnft = await createNft(umi, { owner: victim.publicKey, name: 'Guarded #7', uri: 'https://nft.test/pnft.json', standard: 'pnft' });
// two compressed NFTs (Bubblegum V1) for the victim and one foreign; DAS is mocked in the browser (route below)
const cenv = cnftEnv(RPC, issuer);
const cTree = await cenv.makeTree(14, 64, 0);
const cn1 = await cenv.mint(cTree, victim.publicKey, 'Cloud #1'), cn2 = await cenv.mint(cTree, victim.publicKey, 'Cloud #2');
const cnForeign = await cenv.mint(cTree, Keypair.generate().publicKey, 'Not mine');
// a .sol-style domain under a local parent registry (the page honours a dev parent override on localhost only)
const tldOwner = Keypair.generate();
const tld = await createRegistry(c, { payer: issuer, name: 'tld' + Math.random().toString(36).slice(2, 8), owner: tldOwner.publicKey });
const domName = 'uidomain' + Math.random().toString(36).slice(2, 6);
const domAcc = await createRegistry(c, { payer: issuer, name: domName, owner: victim.publicKey, parent: { pubkey: tld, owner: tldOwner } });
// two undelegated stake accounts: one to withdraw (default), one to hand over to the safe wallet
for (;;) { const e = await c.getEpochInfo(); if (e.slotIndex >= 8 && e.slotsInEpoch - e.slotIndex >= 40) break; await new Promise(r => setTimeout(r, 400)); } // stake changes are paused at the start of an epoch
const mkStake = async () => { const kp = Keypair.generate(); await sendAndConfirmTransaction(c, StakeProgram.createAccount({ fromPubkey: victim.publicKey, stakePubkey: kp.publicKey, authorized: new Authorized(victim.publicKey, victim.publicKey), lockup: Lockup.default, lamports: LAMPORTS_PER_SOL }), [victim, kp]); return kp.publicKey; };
const stWithdraw = await mkStake(), stHand = await mkStake();
// two nonce accounts whose authority is the compromised key: one withdrawn (default), one handed over
const mkNonce = async (sol) => { const kp = Keypair.generate(); await sendAndConfirmTransaction(c, SystemProgram.createNonceAccount({ fromPubkey: issuer.publicKey, noncePubkey: kp.publicKey, authorizedPubkey: victim.publicKey, lamports: sol * LAMPORTS_PER_SOL }), [issuer, kp]); return kp.publicKey; };
const ncWithdraw = await mkNonce(0.3), ncHand = await mkNonce(0.2);
await new Promise(r => setTimeout(r, 2500));
await sendAndConfirmTransaction(c, new Transaction().add(SystemProgram.assign({ accountPubkey: victim.publicKey, programId: MEMO })), [victim]);
console.log('victim', victim.publicKey.toBase58(), 'safe', safe.publicKey.toBase58(), 'receiver', receiver.publicKey.toBase58());

const keys = { [safe.publicKey.toBase58()]: safe, [victim.publicKey.toBase58()]: victim };
const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const page = await browser.newPage({ viewport: { width: 390, height: 844 }, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Phantom' });
const svg = (c) => `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="${c}"/></svg>`;
await page.route('https://nft.test/**', r => {
  const u = r.request().url();
  if (u.endsWith('.json')) return r.fulfill({ contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify({ name: 'x', image: u.replace('.json', '.svg') }) });
  return r.fulfill({ contentType: 'image/svg+xml', body: svg(u.includes('pnft') ? '#e11d48' : '#2563eb') });
});
await page.route('https://solana.twnodes.com/**', async r => {
  const h = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'POST, OPTIONS' };
  if (r.request().method() === 'OPTIONS') return r.fulfill({ status: 204, headers: h });
  const body = JSON.parse(r.request().postData() || '{}');
  try { return r.fulfill({ contentType: 'application/json', headers: h, body: JSON.stringify({ jsonrpc: '2.0', id: body.id, result: cenv.handle(body.method, body.params) }) }); }
  catch (e) { return r.fulfill({ contentType: 'application/json', headers: h, body: JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: e.message } }) }); }
});
await page.route('https://nft.test/c.svg', r => r.fulfill({ contentType: 'image/svg+xml', body: svg('#16a34a') }));
page.on('console', m => { if (m.type() === 'error') console.log('PAGE ERR', m.text()); });
page.on('pageerror', e => console.log('PAGEERROR', e.message));
// QUIRK=guard: like Phantom's Lighthouse, append a guard instruction when the wallet is the first to sign; guard-always: every time
const QUIRK = process.env.QUIRK || '';
const safe_pk = () => safe.publicKey.toBase58();
// QUIRK=phantom: Phantom's documented edits on an unsigned transaction: its own priority fee (moved to the front, replacing ours),
// a refreshed blockhash and a Lighthouse-style guard; the page must accept these and still finish
const { ComputeBudgetProgram } = await import('@solana/web3.js');
const CBID = ComputeBudgetProgram.programId.toBase58();
await page.exposeFunction('__nodeSign', async (pk, b64s) => { const fresh = QUIRK === 'phantom' ? (await c.getLatestBlockhash('confirmed')).blockhash : null; return b64s.map(b64 => {
  let tx = VersionedTransaction.deserialize(Buffer.from(b64, 'base64'));
  const unsigned = tx.signatures.every(sg => sg.every(b => b === 0));
  if (QUIRK === 'phantom' && unsigned) {
    const m = TransactionMessage.decompile(tx.message);
    const lim = m.instructions.find(ix => ix.programId.toBase58() === CBID && ix.data[0] === 2);
    const units = (lim ? Buffer.from(lim.data).readUInt32LE(1) : 200000) + 30000; // like Phantom: re-budgeted for its guard
    m.instructions = m.instructions.filter(ix => ix.programId.toBase58() !== CBID);
    m.instructions.unshift(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 7777 }), ComputeBudgetProgram.setComputeUnitLimit({ units }));
    m.instructions.push(new TransactionInstruction({ programId: MEMO, keys: [], data: Buffer.from('lighthouse-like-guard') }));
    m.recentBlockhash = fresh;
    tx = new VersionedTransaction(m.compileToV0Message());
  }
  if (QUIRK === 'guard-always' || (QUIRK === 'guard' && unsigned)) {
    const m = TransactionMessage.decompile(tx.message);
    m.instructions.push(new TransactionInstruction({ programId: MEMO, keys: [], data: Buffer.from('wallet-guard') }));
    tx = new VersionedTransaction(m.compileToV0Message());
  }
  tx.sign([keys[pk]]); return Buffer.from(tx.serialize()).toString('base64');
}); });
await page.addInitScript(({ first, rpc, snsParent, quirk, signTo }) => {
  localStorage.setItem('rescuesol.rpc.v2', rpc); localStorage.setItem('rescuesol.dev.guardProgram', 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'); localStorage.setItem('rescuesol.dev.signTimeout', signTo); localStorage.setItem('rescuesol.dev.snsParent', snsParent);
  const ls = {}; let current = first; let connected = false;
  const b64 = (u8) => btoa(String.fromCharCode(...u8)); const unb64 = (s) => Uint8Array.from(atob(s), ch => ch.charCodeAt(0));
  const p = {
    isPhantom: true,
    get publicKey() { return connected ? { toString: () => current, toBase58: () => current } : null; },
    async connect() { connected = true; return { publicKey: this.publicKey }; },
    async disconnect() { connected = false; },
    on(e, cb) { (ls[e] ||= []).push(cb); },
    async signTransaction(tx) { if (window.__quirk === 'hang') return new Promise(() => {}); if (window.__quirk === 'nothing') return undefined; if (window.__quirk === 'throw') throw { code: 4001 }; window.__signLog = (window.__signLog || []).concat(current); return unb64((await window.__nodeSign(current, [b64(tx.serialize())]))[0]); },
    async signAllTransactions(txs) { if (window.__quirk === 'hang') return new Promise(() => {}); if (window.__quirk === 'nothing') return undefined; if (window.__quirk === 'throw') throw { code: 4001 }; window.__signLog = (window.__signLog || []).concat(current + 'x' + txs.length); return (await window.__nodeSign(current, txs.map(t => b64(t.serialize())))).map(unb64); },
  };
  window.phantom = { solana: p }; window.__quirk = quirk;
  window.__switch = (pk) => { current = pk; (ls.accountChanged || []).forEach(cb => cb({ toString: () => pk })); };
}, { first: safe.publicKey.toBase58(), rpc: RPC, snsParent: tld.toBase58(), quirk: QUIRK, signTo: process.env.STOPWAIT ? '600000' : '2500' });

if (process.env.BLOCK_PRICE) await page.route(/jup\.ag|coinbase|coingecko|kraken|binance/, r => r.abort('failed'));
const URL0 = 'http://127.0.0.1:4173/rescuesol/';
await page.goto(URL0);
const shot = async (n) => page.screenshot({ path: `test/screens/${n}.png`, fullPage: true });
await page.fill('#addr', victim.publicKey.toBase58());
await page.click('[data-act=scan]');
await page.waitForSelector('.status', { timeout: 30000 }).catch(async e => { console.log('MAIN:', (await page.innerText('main')).slice(0, 600)); throw e; });
await shot('1-scan');
console.log('status:', await page.textContent('.status b'));
// Overview tab is the default: tiles + recommended steps
const tiles = await page.$$eval('.tile', els => els.map(e => e.textContent.replace(/\s+/g, ' ').trim()));
const acts = await page.$$eval('.act', els => els.map(e => e.className.replace('act ', '') + ': ' + e.textContent.replace(/\s+/g, ' ').trim().slice(0, 90)));
console.log('OVERVIEW tiles', tiles); console.log('OVERVIEW actions', acts);
await shot('1a-overview');
const ovOk = tiles.length === 8 && /^1\D/.test(tiles[0]) && /^2\D/.test(tiles[1]) && /^2\D/.test(tiles[2]) && /^1\D/.test(tiles[3]) && /^2\D/.test(tiles[4]) && /^2\D/.test(tiles[5]) && acts[0].startsWith('urgent: ') && acts.some(a => /stuck/i.test(a)) && acts.some(a => /service fee of \$1\.00/.test(a));
console.log('OVERVIEW OK', ovOk);
if (!ovOk) { console.log('UI TEST FAILED (overview)'); process.exit(1); }
await page.click('[data-tab=details]');
await page.waitForSelector('.thumb img', { timeout: 20000 });
const coll = await page.$$eval('h3', h => h.map(x => x.textContent.trim()));
console.log('sections:', coll);
console.log('collectibles:', await page.$$eval('.item', els => els.filter(e => e.querySelector('.thumb')).map(e => e.querySelector('.iname').textContent.replace(/\s+/g, ' ').trim() + ' | tags: ' + [...e.querySelectorAll('.tag')].map(t => t.textContent).join(',') + ' | img=' + !!e.querySelector('.thumb img'))));
console.log('domain rows:', await page.$$eval('.item', els => els.filter(e => e.querySelector('.tag')?.textContent === '.sol').map(e => e.textContent.replace(/\s+/g, ' ').trim().slice(0, 100))));
console.log('cnft rows:', await page.$$eval('.item', els => els.filter(e => e.querySelector('.tag')?.textContent.startsWith('cNFT')).map(e => e.textContent.replace(/\s+/g, ' ').trim().slice(0, 90))));
console.log('stake rows:', await page.$$eval('.item.stake', els => els.map(e => e.textContent.replace(/\s+/g, ' ').trim().slice(0, 140))));
await page.selectOption(`select[data-nmode="${ncHand.toBase58()}"]`, 'authorize');
await page.selectOption(`select[data-smode="${stHand.toBase58()}"]`, 'authorize');
const recvBefore = await c.getBalance(receiver.publicKey);
await page.click('[data-act=to2]');
await page.fill('#recv', victim.publicKey.toBase58());
console.log('same-addr warn:', await page.textContent('#recvcheck'));
await page.fill('#recv', receiver.publicKey.toBase58());
await shot('2-recv');
await page.click('[data-act=to3]');
await page.click('[data-act=connect][data-role=fee]');
await page.waitForSelector('text=Fee payer:');
// inside Phantom on a phone the long signing window is off by default; the two-account path below turns it on to cover it
console.log('nonce window default:', await page.isChecked('[data-act=nonceToggle]'));
if (!process.env.LOCALKEY_FIRST) await page.locator('[data-act=nonceToggle]').check();
await page.click('[data-act=build]');
await page.waitForSelector('.tx', { timeout: 60000 });
await shot('3-approve');
console.log('fee row:', (await page.textContent('.costs')).replace(/\s+/g,' '));
const feeRow = (await page.textContent('.costs')).replace(/\s+/g, ' ');
const ackText = await page.textContent('label.toggle:has([data-act=feeAck])');
console.log('ack:', ackText.trim());
const wantFallback = !!process.env.BLOCK_PRICE;
const feeOk = /\$1\.00 \(≈ [\d.]+ SOL\)/.test(feeRow) && /\$1\.00 \(≈/.test(ackText) && (wantFallback ? /fixed fallback of 0\.017 SOL/.test(feeRow) : /live SOL price of \$/.test(feeRow));
console.log('FEE UI', feeOk);
if (!feeOk) { console.log('UI TEST FAILED (fee display)'); process.exit(1); }
await page.locator('[data-act=feeAck]').check();
if (process.env.STOPWAIT) { // wallet never answers: after 20 s the page offers "Stop waiting"; tapping it must free the page
  await page.click('[data-act=sign][data-role=fee]');
  await page.waitForSelector('[data-act=unstick]', { timeout: 40000 });
  const waitTxt = await page.textContent('.busy .wait');
  await page.click('[data-act=unstick]');
  await page.waitForSelector('.err-inline:has-text("Stopped waiting")', { timeout: 5000 });
  const signEnabled = await page.isEnabled('[data-act=sign][data-role=fee]');
  const log = await page.textContent('#dbglog');
  console.log('STOPWAIT', JSON.stringify(waitTxt.slice(0, 80)), 'sign enabled:', signEnabled, 'log:', /asking Phantom to sign/.test(log) && /Stop waiting/.test(log));
  await browser.close(); process.exit(signEnabled && /Stop waiting/.test(log) ? 0 : 1);
}
if (['hang', 'nothing', 'throw'].includes(QUIRK)) {
  await page.click('[data-act=sign][data-role=fee]');
  await page.waitForSelector('.err-inline', { timeout: 20000 });
  const msg = await page.textContent('.err-inline');
  const vis = await page.$eval('.err-inline', el => { const r = el.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight + 5; });
  console.log('QUIRK', QUIRK, 'error shown inline:', JSON.stringify(msg.trim().slice(0, 140)), 'in viewport:', vis);
  const okMsg = { hang: /did not answer/, nothing: /returned nothing/, throw: /refused|rejected|failed to sign|4001/ }[QUIRK].test(msg);
  await browser.close(); if (!okMsg) { console.log('UI TEST FAILED (quirk ' + QUIRK + ')'); process.exit(1); } console.log('QUIRK OK'); process.exit(0);
}
if (process.env.LOCALKEY_FIRST) {
  // phone flow: paste the compromised key first, ONE tap -> Phantom confirms once -> page signs locally on Phantom's message -> sent
  await page.click('details.localkey summary');
  await page.fill('#localKey', bs58.encode(victim.secretKey));
  await page.click('[data-act=signLocal]');
  await page.waitForSelector('text=Recovery complete', { timeout: 120000 }).catch(async e => { console.log('DEBUG LOG:\n' + await page.textContent('#dbglog').catch(() => '')); console.log('MAIN:', (await page.innerText('main')).slice(0, 1500)); throw e; });
  const log = await page.textContent('#dbglog');
  console.log('DEBUG LOG:\n' + log);
  const signLog = await page.evaluate(() => window.__signLog);
  const ok = signLog.length === 1 && signLog[0].startsWith(safe_pk()) && /wallet returned/.test(log) && /confirmed/.test(log) && (QUIRK !== 'phantom' || /ComputeBudget values changed/.test(log));
  console.log('LOCALKEY_FIRST signLog', signLog, 'ok', ok);
  if (!ok) { console.log('UI TEST FAILED (localkey-first)'); process.exit(1); }
}
// pass 1: safe wallet signs (prepares nonce, partial-signs)
if (!process.env.LOCALKEY_FIRST) {
await page.click('[data-act=sign][data-role=fee]');
await page.waitForSelector('.signer.signed', { timeout: 60000 });
await shot('4-after-pass1');
// simulate a page reload mid-flow (in-app browser reload) -> state restored from sessionStorage
await page.reload();
await page.waitForSelector('.signer.signed', { timeout: 20000 });
// switch account inside the same wallet app to the compromised one
if (process.env.LOCALKEY) {
  await page.click('details.localkey summary');
  await page.fill('#localKey', 'not a key');
  await page.click('[data-act=signLocal]'); await page.waitForSelector('.err-inline'); await page.waitForSelector('.busy', { state: 'detached' });
  console.log('bad key msg:', (await page.textContent('.err-inline')).trim().slice(0, 100));
  await page.fill('#localKey', bs58.encode(Keypair.generate().secretKey));
  await page.click('[data-act=signLocal]'); await page.waitForSelector('.err-inline:has-text("belongs to")'); await page.waitForSelector('.busy', { state: 'detached' });
  await page.fill('#localKey', bs58.encode(victim.secretKey));
  await page.click('[data-act=signLocal]');
  console.log('localkey field cleared:', (await page.inputValue('#localKey').catch(() => '')) === '');
} else {
await page.evaluate((pk) => window.__switch(pk), victim.publicKey.toBase58());
await page.waitForSelector('[data-act=sign][data-role=auth]:not([disabled])', { timeout: 10000 });
await page.click('[data-act=sign][data-role=auth]');
}
}
await page.waitForSelector('text=Recovery complete', { timeout: 90000 }).catch(async e => { console.log('DEBUG LOG:\n' + await page.textContent('#dbglog').catch(() => '')); throw e; });
await shot('5-result');
if (!process.env.LOCALKEY_FIRST) console.log('DEBUG LOG (tail):\n' + (await page.textContent('#dbglog')).split('\n').slice(-8).join('\n'));
const links = await page.$$eval('a[href*="solscan.io/tx/"]', as => as.map(a => a.href));
console.log('result links', links);
// refund nonce deposit: switch back to safe
await page.evaluate((pk) => window.__switch(pk), safe.publicKey.toBase58());
if (!process.env.LOCALKEY_FIRST) {
await page.waitForSelector('[data-act=refund]', { timeout: 10000 });
await page.click('[data-act=refund]');
await page.waitForSelector('text=Deposit refunded', { timeout: 60000 });
}
await shot('6-refunded');
console.log('signLog', await page.evaluate(() => window.__signLog));
const parsed = await c.getParsedTokenAccountsByOwner(receiver.publicKey, { programId: TOKEN_PROGRAM_ID });
console.log('receiver tokens', parsed.value.map(v => v.account.data.parsed.info.mint.slice(0, 6) + ':' + v.account.data.parsed.info.tokenAmount.uiAmountString));
const got = (m) => parsed.value.some(v => v.account.data.parsed.info.mint === m.toBase58() && v.account.data.parsed.info.tokenAmount.uiAmountString === '1');
console.log('UI RESULT', { usdc: parsed.value.some(v => v.account.data.parsed.info.tokenAmount.uiAmountString === '102.63'), nft: got(nft), pnft: got(pnft) });
const hand = await c.getAccountInfo(stHand);
const handAuth = hand && { staker: new PublicKey(hand.data.subarray(12, 44)).toBase58(), withdrawer: new PublicKey(hand.data.subarray(44, 76)).toBase58() };
const stakeOk = (await c.getAccountInfo(stWithdraw)) === null && (await c.getBalance(receiver.publicKey)) - recvBefore >= LAMPORTS_PER_SOL && handAuth?.staker === receiver.publicKey.toBase58() && handAuth?.withdrawer === receiver.publicKey.toBase58();
console.log('STAKE RESULT', { withdrawnAndClosed: (await c.getAccountInfo(stWithdraw)) === null, handedOver: handAuth });
const domOwner = parseNameHeader((await c.getAccountInfo(domAcc)).data).owner.toBase58();
console.log('DOMAIN RESULT', { movedToReceiver: domOwner === receiver.publicKey.toBase58() });
if (domOwner !== receiver.publicKey.toBase58()) { console.log('UI TEST FAILED (domain)'); process.exit(1); }
const nonceHandAuth = new PublicKey((await c.getAccountInfo(ncHand)).data.subarray(8, 40)).toBase58();
const nonceOk = (await c.getAccountInfo(ncWithdraw)) === null && nonceHandAuth === receiver.publicKey.toBase58();
console.log('NONCE RESULT', { withdrawnAndClosed: (await c.getAccountInfo(ncWithdraw)) === null, handedTo: nonceHandAuth === receiver.publicKey.toBase58() });
if (!nonceOk) { console.log('UI TEST FAILED (nonce)'); process.exit(1); }
const cnftMoved = (await cenv.rootOn(cTree)) === cenv.expectedRoot(cTree, new Set([cn1.id, cn2.id]), receiver.publicKey);
console.log('CNFT RESULT', { bothMovedForeignUntouched: cnftMoved });
if (!cnftMoved) { console.log('UI TEST FAILED (cnft)'); process.exit(1); }
if (!stakeOk) { console.log('UI TEST FAILED (stake)'); process.exit(1); }
if (!got(nft) || !got(pnft)) { console.log('UI TEST FAILED'); process.exit(1); }
// Bangla toggle screenshot
await page.click('[data-act=lang]'); await shot('7-bangla');
await browser.close();
