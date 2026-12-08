// End-to-end test of the RescueSOL transaction builder against a real cluster
// (local solana-test-validator by default; set RPC=https://api.devnet.solana.com for devnet).
// It simulates a compromised wallet whose system account was reassigned to another program,
// proves that wallet can no longer pay fees, then recovers its tokens using a separate fee payer,
// exactly as the website does (two-pass partial signing + durable nonce).
import {
  Connection, Keypair, LAMPORTS_PER_SOL, SystemProgram, Transaction, PublicKey, sendAndConfirmTransaction, VersionedTransaction,
} from '@solana/web3.js';
import {
  TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, NATIVE_MINT, createMint, getOrCreateAssociatedTokenAccount, mintTo,
  approve, createAccount, freezeAccount, ExtensionType, getMintLen, createInitializeTransferFeeConfigInstruction,
  createInitializeMintInstruction, createSyncNativeInstruction, getAssociatedTokenAddressSync,
  createAssociatedTokenAccountInstruction, getAccount, setAuthority, AuthorityType,
} from '@solana/spl-token';
import { scanWallet } from '../src/core/scan.js';
import { FEE_ADDRESS, FEE_LAMPORTS } from '../src/config.js';
import * as B from '../src/core/build.js';

const RPC = process.env.RPC || 'http://127.0.0.1:8899';
const MEMO = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
const c = new Connection(RPC, 'confirmed');
const log = (...a) => console.log(...a);
const results = { rpc: RPC, txs: {} };
const rec = (k, s) => { results.txs[k] = s; log(`  ${k}: ${s}`); };

async function fund(kp, sol) { const s = await c.requestAirdrop(kp.publicKey, sol * LAMPORTS_PER_SOL); await c.confirmTransaction(s, 'confirmed'); }

const safe = Keypair.generate(), victim = Keypair.generate(), victim2 = Keypair.generate(), attacker = Keypair.generate();
const receiver = Keypair.generate(), feeWallet = Keypair.generate(), issuer = Keypair.generate();
// fee config exactly as the website uses it
const FEE = { to: new PublicKey(FEE_ADDRESS).toBase58(), lamports: FEE_LAMPORTS };
console.log('FEE config', FEE);

async function token2022WithFee(decimals) {
  const mint = Keypair.generate();
  const len = getMintLen([ExtensionType.TransferFeeConfig]);
  const tx = new Transaction().add(
    SystemProgram.createAccount({ fromPubkey: issuer.publicKey, newAccountPubkey: mint.publicKey, space: len, lamports: await c.getMinimumBalanceForRentExemption(len), programId: TOKEN_2022_PROGRAM_ID }),
    createInitializeTransferFeeConfigInstruction(mint.publicKey, issuer.publicKey, issuer.publicKey, 100, 1_000_000_000n, TOKEN_2022_PROGRAM_ID),
    createInitializeMintInstruction(mint.publicKey, decimals, issuer.publicKey, null, TOKEN_2022_PROGRAM_ID));
  await sendAndConfirmTransaction(c, tx, [issuer, mint]);
  return mint.publicKey;
}

async function setupVictim1() {
  log('Setting up victim 1 (account will be reassigned to the Memo program)');
  const usdc = await createMint(c, issuer, issuer.publicKey, issuer.publicKey, 6);
  const a = await getOrCreateAssociatedTokenAccount(c, issuer, usdc, victim.publicKey);
  await mintTo(c, issuer, usdc, a.address, issuer, 102_630_000n); // 102.63 "USDC"
  await approve(c, issuer, a.address, attacker.publicKey, victim, 50_000_000n); // attacker delegate (warning case)

  const t22 = await token2022WithFee(9);
  const b = await getOrCreateAssociatedTokenAccount(c, issuer, t22, victim.publicKey, false, 'confirmed', undefined, TOKEN_2022_PROGRAM_ID);
  await mintTo(c, issuer, t22, b.address, issuer, 500n * 10n ** 9n, [], undefined, TOKEN_2022_PROGRAM_ID);

  const nft = await createMint(c, issuer, issuer.publicKey, null, 0);
  const n = await getOrCreateAssociatedTokenAccount(c, issuer, nft, victim.publicKey);
  await mintTo(c, issuer, nft, n.address, issuer, 1n);
  await setAuthority(c, issuer, nft, issuer, AuthorityType.MintTokens, null); // supply fixed at 1

  const empty = await createMint(c, issuer, issuer.publicKey, null, 2);
  await getOrCreateAssociatedTokenAccount(c, issuer, empty, victim.publicKey); // zero balance -> close for rent

  const frozenMint = await createMint(c, issuer, issuer.publicKey, issuer.publicKey, 0);
  const f = await getOrCreateAssociatedTokenAccount(c, issuer, frozenMint, victim.publicKey);
  await mintTo(c, issuer, frozenMint, f.address, issuer, 7n);
  await freezeAccount(c, issuer, f.address, frozenMint, issuer); // must be reported as NOT recoverable

  // extra mints to force batching into several transactions
  const extras = [];
  for (let i = 0; i < 8; i++) {
    const m = await createMint(c, issuer, issuer.publicKey, null, 3);
    const x = await getOrCreateAssociatedTokenAccount(c, issuer, m, victim.publicKey);
    await mintTo(c, issuer, m, x.address, issuer, BigInt(1000 + i));
    extras.push(m);
  }

  // wrapped SOL account (closing it returns the lamports to the receiver)
  const wsol = getAssociatedTokenAddressSync(NATIVE_MINT, victim.publicKey);
  await sendAndConfirmTransaction(c, new Transaction().add(
    createAssociatedTokenAccountInstruction(victim.publicKey, wsol, victim.publicKey, NATIVE_MINT),
    SystemProgram.transfer({ fromPubkey: victim.publicKey, toPubkey: wsol, lamports: 50_000_000 }),
    createSyncNativeInstruction(wsol)), [victim]);

  // THE ATTACK: reassign the wallet's system account to another program
  const s = await sendAndConfirmTransaction(c, new Transaction().add(SystemProgram.assign({ accountPubkey: victim.publicKey, programId: MEMO })), [victim]);
  rec('victim1_assign_to_memo', s);
  return { usdc, t22, nft, empty, frozenMint, extras };
}

async function setupVictim2() {
  log('Setting up victim 2 (wallet turned into an attacker-controlled nonce account)');
  const m = await createMint(c, issuer, issuer.publicKey, null, 6);
  const a = await getOrCreateAssociatedTokenAccount(c, issuer, m, victim2.publicKey);
  await mintTo(c, issuer, m, a.address, issuer, 42_000_000n);
  const s = await sendAndConfirmTransaction(c, new Transaction().add(
    SystemProgram.allocate({ accountPubkey: victim2.publicKey, space: 80 }),
    SystemProgram.nonceInitialize({ noncePubkey: victim2.publicKey, authorizedPubkey: attacker.publicKey })), [victim2]);
  rec('victim2_attacker_nonce', s);
  return { m };
}

async function provesCannotPayFees(kp, label) {
  try {
    await sendAndConfirmTransaction(c, new Transaction().add(SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: safe.publicKey, lamports: 1000 })), [kp]);
    throw new Error(`${label}: fee payment unexpectedly succeeded`);
  } catch (e) {
    if (String(e.message).includes('unexpectedly')) throw e;
    const why = (e.transactionMessage || String(e.message)).split('\n')[0].slice(0, 160);
    log(`  ${label} cannot pay fees / move SOL as expected -> ${why}`);
    results[label + '_fee_payment_error'] = why;
  }
}

// emulate a wallet: it gets a copy of the tx, signs, returns it; we merge only its signature
function walletSign(vtx, kp) {
  const copy = VersionedTransaction.deserialize(vtx.serialize());
  copy.sign([kp]);
  return copy;
}

async function recover({ victimKp, label, useNonce, authorityFirst }) {
  log(`\nRecovering ${label}: nonce=${useNonce} order=${authorityFirst ? 'authority->feePayer' : 'feePayer->authority'}`);
  const scan = await scanWallet(c, victimKp.publicKey.toBase58());
  log(`  wallet kind=${scan.wallet.kind} owner=${scan.wallet.owner} SOL=${scan.wallet.lamports / 1e9} directlyRecoverable=${scan.solDirectlyRecoverable}`);
  for (const i of scan.items) log(`   - ${i.is2022 ? 'T22' : 'SPL'} ${i.mint.slice(0, 6)} amt=${i.uiAmount} nft=${i.isNft} native=${i.isNative} transfer=${i.canTransfer} close=${i.canClose} blockers=${i.blockers} warn=${i.warnings}`);
  const groups = await B.buildGroups(c, { scan, receiver: receiver.publicKey.toBase58(), feePayer: safe.publicKey.toBase58(), closeAccounts: true });
  const cuPrice = await B.suggestPriorityFee(c, groups.map(g => g.item.address));
  const plan = await B.planTransactions(c, { groups, feePayer: safe.publicKey.toBase58(), authority: scan.address, fee: FEE, useNonce, cuPrice });
  log(`  ${plan.batches.length} tx(s); sims: ${plan.batches.map(b => (b.sim.ok ? 'ok ' + b.sim.units + 'CU' : 'FAIL ' + JSON.stringify(b.sim.err))).join(', ')}`);
  log(`  totals`, plan.totals);
  if (!plan.batches.every(b => b.sim.ok)) { plan.batches.forEach(b => b.sim.ok || log(b.sim.logs.join('\n'))); throw new Error('simulation failed'); }

  let nonces = null, lastValid = null, blockhash = null;
  if (useNonce) {
    const rent = await B.nonceRent(c);
    const bh = await c.getLatestBlockhash('confirmed');
    const { vtx, nonceKeypairs } = B.buildNonceSetupTx({ feePayer: safe.publicKey, count: plan.batches.length, rent, blockhash: bh.blockhash, cuPrice });
    B.mergeSignature(vtx, walletSign(vtx, safe), safe.publicKey);
    rec(`${label}_nonce_setup`, await B.sendWithRetries(c, vtx, { lastValidBlockHeight: bh.lastValidBlockHeight }));
    nonces = await B.fetchNonces(c, nonceKeypairs.map(k => k.publicKey));
  } else {
    const bh = await c.getLatestBlockhash('confirmed'); blockhash = bh.blockhash; lastValid = bh.lastValidBlockHeight;
  }
  const txs = plan.batches.map((batch, i) => B.finalTx({ batch, groups, feePayer: safe.publicKey, fee: FEE, nonce: nonces?.[i] || null, blockhash, cuPrice }));
  // re-simulate final (unsigned) txs exactly as they will be signed
  for (const t of txs) { const s = await B.simulate(c, t, { replace: !useNonce }); if (!s.ok) { log(s.logs.join('\n')); throw new Error('final sim failed'); } }

  const passes = authorityFirst ? [victimKp, safe] : [safe, victimKp];
  for (const kp of passes) {
    for (const t of txs) B.mergeSignature(t, walletSign(t, kp), kp.publicKey);
    // persist/restore like the site does (sessionStorage) between passes
    const restored = txs.map(t => B.deserializeTx(B.serializeTx(t)));
    txs.splice(0, txs.length, ...restored);
    log(`  pass signed by ${kp === safe ? 'fee payer (safe)' : 'compromised wallet'}; missing: ${txs.map(t => B.missingSigners(t).length).join(',')}`);
  }
  // tamper check: a modified message must be rejected
  try { const bad = walletSign(B.finalTx({ batch: plan.batches[0], groups, feePayer: safe.publicKey, fee: { ...FEE, lamports: 6_000_000 }, nonce: nonces?.[0] || null, blockhash, cuPrice }), safe); B.mergeSignature(B.deserializeTx(B.serializeTx(txs[0])), bad, safe.publicKey); throw new Error('tamper not detected'); }
  catch (e) { if (e.message === 'tamper not detected') throw e; }

  for (let i = 0; i < txs.length; i++) rec(`${label}_recovery_tx${i + 1}`, await B.sendWithRetries(c, txs[i], { lastValidBlockHeight: lastValid }));

  if (useNonce) {
    await new Promise(r => setTimeout(r, 1500));
    const fresh = await B.fetchNonces(c, nonces.map(n => n.pubkey));
    const bh = await c.getLatestBlockhash('confirmed');
    const ct = B.buildNonceCleanupTx({ feePayer: safe.publicKey, nonces: fresh, blockhash: bh.blockhash });
    B.mergeSignature(ct, walletSign(ct, safe), safe.publicKey);
    rec(`${label}_nonce_cleanup`, await B.sendWithRetries(c, ct, { lastValidBlockHeight: bh.lastValidBlockHeight }));
  }
  return { scan, groups, plan };
}

async function main() {
  const feeBefore = await c.getBalance(new PublicKey(FEE_ADDRESS));
  log('RPC', RPC);
  for (const k of [safe, victim, victim2, issuer]) await fund(k, k === issuer ? 10 : 2);
  results.keys = { safe: safe.publicKey.toBase58(), victim1: victim.publicKey.toBase58(), victim2: victim2.publicKey.toBase58(), receiver: receiver.publicKey.toBase58(), feeWallet: feeWallet.publicKey.toBase58() };
  log(results.keys);
  const v1 = await setupVictim1();
  const v2 = await setupVictim2();
  await provesCannotPayFees(victim, 'victim1');
  await provesCannotPayFees(victim2, 'victim2');

  const victimSolBefore = await c.getBalance(victim.publicKey);
  await recover({ victimKp: victim, label: 'victim1', useNonce: true, authorityFirst: false });
  await recover({ victimKp: victim2, label: 'victim2', useNonce: false, authorityFirst: true });

  // ---- verify ----
  const recvT = await c.getParsedTokenAccountsByOwner(receiver.publicKey, { programId: TOKEN_PROGRAM_ID });
  const recvT22 = await c.getParsedTokenAccountsByOwner(receiver.publicKey, { programId: TOKEN_2022_PROGRAM_ID });
  const bal = (list, mint) => list.value.find(v => v.account.data.parsed.info.mint === mint.toBase58())?.account.data.parsed.info.tokenAmount.amount;
  const checks = {
    usdc_102_63: bal(recvT, v1.usdc) === '102630000',
    token2022_after_capped_transfer_fee: bal(recvT22, v1.t22) === String(499n * 10n ** 9n),
    nft_moved: bal(recvT, v1.nft) === '1',
    extras_moved: v1.extras.every((m, i) => bal(recvT, m) === String(1000 + i)),
    victim2_token: bal(recvT, v2.m) === '42000000',
    frozen_left_in_victim: (await getAccount(c, getAssociatedTokenAddressSync(v1.frozenMint, victim.publicKey))).amount === 7n,
    fee_address_got_2x_fee: (await c.getBalance(new PublicKey(FEE_ADDRESS))) - feeBefore === 2 * FEE_LAMPORTS,
    victim_sol_untouched: (await c.getBalance(victim.publicKey)) === victimSolBefore,
    receiver_sol_from_closed_accounts_and_wsol: await c.getBalance(receiver.publicKey),
    safe_sol_left: await c.getBalance(safe.publicKey),
  };
  results.checks = checks;
  log('\nCHECKS', checks);
  const ok = Object.entries(checks).every(([k, v]) => typeof v !== 'boolean' || v);
  results.ok = ok;
  (await import('fs')).writeFileSync('test/last-run.json', JSON.stringify(results, (k, v) => typeof v === 'bigint' ? v.toString() : v, 2));
  log(ok ? '\nALL CHECKS PASSED' : '\nSOME CHECKS FAILED');
  process.exit(ok ? 0 : 1);
}
main().catch(e => { console.error(e); process.exit(1); });
