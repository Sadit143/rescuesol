// Shared test helper: full recovery flow exactly as the website does it (scan -> groups -> plan -> sign by both -> send).
import { PublicKey, VersionedTransaction } from '@solana/web3.js';
import { scanWallet } from '../../src/core/scan.js';
import * as B from '../../src/core/build.js';

const walletSign = (vtx, kp) => { const copy = VersionedTransaction.deserialize(vtx.serialize()); copy.sign([kp]); return copy; };

export async function recoverAll(c, { victim, safe, receiver, fee, useNonce = false, select = null, stakeModes = {}, nonceModes = {}, extraNonces = [], snsParent, das = null, log = () => {} }) {
  const scan = await scanWallet(c, victim.publicKey.toBase58(), { snsParent, das, extraNonces });
  const groups = await B.buildGroups(c, { scan, receiver: receiver.publicKey.toBase58(), feePayer: safe.publicKey.toBase58(), closeAccounts: true, select, stakeModes, nonceModes, das });
  fee = B.effectiveFee(groups, fee);
  const cuPrice = 0;
  const plan = await B.planTransactions(c, { groups, feePayer: safe.publicKey.toBase58(), authority: scan.address, fee, useNonce, cuPrice });
  log(`  ${plan.batches.length} tx(s); sims: ${plan.batches.map(b => (b.sim.ok ? 'ok ' + b.sim.units + 'CU' : 'FAIL ' + JSON.stringify(b.sim.err))).join(', ')}`);
  if (!plan.batches.every(b => b.sim.ok)) { plan.batches.forEach(b => b.sim.ok || log(b.sim.logs.join('\n'))); throw new Error('simulation failed'); }
  let nonces = null, blockhash = null, lastValid = null;
  if (useNonce) {
    const rent = await B.nonceRent(c); const bh = await c.getLatestBlockhash('confirmed');
    const { vtx, nonceKeypairs } = B.buildNonceSetupTx({ feePayer: safe.publicKey, count: plan.batches.length, rent, blockhash: bh.blockhash, cuPrice });
    B.mergeSignature(vtx, walletSign(vtx, safe), safe.publicKey);
    await B.sendWithRetries(c, vtx, { lastValidBlockHeight: bh.lastValidBlockHeight });
    nonces = await B.fetchNonces(c, nonceKeypairs.map(k => k.publicKey));
  } else { const bh = await c.getLatestBlockhash('confirmed'); blockhash = bh.blockhash; lastValid = bh.lastValidBlockHeight; }
  const txs = plan.batches.map((batch, i) => B.finalTx({ batch, groups, feePayer: safe.publicKey, fee, nonce: nonces?.[i] || null, blockhash, cuPrice }));
  for (const kp of [safe, victim]) for (const t of txs) B.mergeSignature(t, walletSign(t, kp), kp.publicKey);
  const sigs = [];
  for (const t of txs) sigs.push(await B.sendWithRetries(c, t, { lastValidBlockHeight: lastValid }));
  return { scan, groups, plan, sigs };
}
