// Staked-SOL recovery on a local validator with SHORT epochs, e.g.
//   solana-test-validator --reset --slots-per-epoch 32 --rpc-port 8999 ...
// Run: RPC=http://127.0.0.1:8999 npm run test:stake
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction, StakeProgram, Authorized, Lockup, sendAndConfirmTransaction } from '@solana/web3.js';
import { recoverAll } from './helpers/recover.mjs';
import { scanWallet, parseStakeAccount } from '../src/core/scan.js';
import { FEE_ADDRESS, FEE_LAMPORTS } from '../src/config.js';

const RPC = process.env.RPC || 'http://127.0.0.1:8999';
const c = new Connection(RPC, 'confirmed');
const MEMO = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
const FEE = { to: new PublicKey(FEE_ADDRESS).toBase58(), lamports: FEE_LAMPORTS };
const log = (...a) => console.log(...a);
const checks = {};
const fund = async (kp, sol) => c.confirmTransaction(await c.requestAirdrop(kp.publicKey, sol * LAMPORTS_PER_SOL));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const epoch = async () => (await c.getEpochInfo()).epoch;
// Stake instructions are refused for the first slots of an epoch (reward distribution), so act mid-epoch.
const waitEpoch = async (n) => { for (;;) { const e = await c.getEpochInfo(); if (e.epoch >= n && e.slotIndex >= 8 && e.slotsInEpoch - e.slotIndex >= 40) return; await sleep(500); } };
const vote = new PublicKey((await c.getVoteAccounts()).current[0].votePubkey);

async function makeStake(payer, { staker, withdrawer, sol = 2, delegate = true, lockup = Lockup.default }) {
  const kp = Keypair.generate();
  const tx = StakeProgram.createAccount({ fromPubkey: payer.publicKey, stakePubkey: kp.publicKey, authorized: new Authorized(staker, withdrawer), lockup, lamports: sol * LAMPORTS_PER_SOL });
  if (delegate) tx.add(StakeProgram.delegate({ stakePubkey: kp.publicKey, authorizedPubkey: staker, votePubkey: vote }));
  await sendAndConfirmTransaction(c, tx, [payer, kp]);
  return kp.publicKey;
}
const stateOf = async (addr, owner) => { const i = await c.getAccountInfo(addr); return i ? parseStakeAccount(addr, i, owner, await epoch(), Math.floor(Date.now() / 1000)) : null; };
const hijack = (victim) => sendAndConfirmTransaction(c, new Transaction().add(SystemProgram.assign({ accountPubkey: victim.publicKey, programId: MEMO })), [victim]);

const safe = Keypair.generate(), receiver = Keypair.generate(), other = Keypair.generate();
await fund(safe, 20);
const feeBal = async () => c.getBalance(new PublicKey(FEE_ADDRESS));
const recvBal = async () => c.getBalance(receiver.publicKey);

// ---------------- scenario 1: mixed stake accounts
const victim = Keypair.generate(); await fund(victim, 15);
const V = victim.publicKey;
const s1 = await makeStake(victim, { staker: V, withdrawer: V });                         // active -> authorize
const s2 = await makeStake(victim, { staker: V, withdrawer: V });                         // active -> deactivate
const s3 = await makeStake(victim, { staker: V, withdrawer: V, delegate: false, sol: 1 }); // initialized -> withdraw
const s4 = await makeStake(victim, { staker: V, withdrawer: other.publicKey });           // staker only
const s5 = await makeStake(victim, { staker: V, withdrawer: V, delegate: false, sol: 1, lockup: new Lockup(0, 10_000_000, other.publicKey) }); // locked by epoch
const s6 = await makeStake(victim, { staker: other.publicKey, withdrawer: other.publicKey, delegate: false, sol: 1 }); // someone else's: must not appear
await hijack(victim);
const e0 = await epoch(); log('waiting for activation… epoch', e0); await waitEpoch(e0 + 1);

let scan = await scanWallet(c, V.toBase58());
const by = Object.fromEntries(scan.stakes.map(s => [s.address, s]));
log('stakes:', scan.stakes.map(s => `${s.address.slice(0, 6)}:${s.state}:${s.defaultMode}`).join(' '));
Object.assign(checks, {
  scan_finds_5_not_foreign: scan.stakes.length === 5 && !by[s6.toBase58()],
  s1_active_authorize: by[s1.toBase58()]?.state === 'active' && by[s1.toBase58()].defaultMode === 'authorize',
  s3_inactive_withdraw: by[s3.toBase58()]?.state === 'inactive' && by[s3.toBase58()].defaultMode === 'withdraw',
  s4_staker_only: by[s4.toBase58()]?.stakerMe && !by[s4.toBase58()].withdrawerMe && by[s4.toBase58()].can.authorize && !by[s4.toBase58()].can.withdraw,
  s5_locked_only_staker_authority: by[s5.toBase58()]?.locked && !by[s5.toBase58()].can.withdraw && by[s5.toBase58()].can.authorize,
});
const selected = new Set([s1, s2, s3, s4, s5].map(a => a.toBase58()));
const f0 = await feeBal(), r0 = await recvBal();
const r = await recoverAll(c, { victim, safe, receiver, fee: FEE, useNonce: true, select: selected, stakeModes: { [s2.toBase58()]: 'deactivate' }, log });
const f1 = await feeBal(), r1 = await recvBal();
const r5 = null; const r1s = await stateOf(s1, receiver.publicKey), r2s = await stateOf(s2, V), r4 = await stateOf(s4, receiver.publicKey);
Object.assign(checks, {
  s1_now_controlled_by_receiver: !!r1s && r1s.stakerMe && r1s.withdrawerMe,
  s2_deactivating: r2s?.state === 'deactivating',
  s3_withdrawn_account_closed: (await c.getAccountInfo(s3)) === null,
  receiver_got_s3_lamports: r1 - r0 === 1 * LAMPORTS_PER_SOL,
  s4_staker_moved_withdrawer_not: !!r4 && r4.stakerMe && r4.withdrawer === other.publicKey.toBase58(),
  s5_staker_moved_withdrawer_stays: (await stateOf(s5, receiver.publicKey))?.stakerMe === true && (await stateOf(s5, V))?.withdrawerMe === true,
  fee_charged_once: f1 - f0 === FEE_LAMPORTS,
});

// ---------------- scenario 2: after the epoch ends, the deactivated stake can be withdrawn
const e1 = await epoch(); log('waiting for deactivation… epoch', e1); await waitEpoch(e1 + 1);
scan = await scanWallet(c, V.toBase58());
const d = scan.stakes.find(s => s.address === s2.toBase58());
log('after deactivation:', d?.state, d?.defaultMode);
checks.s2_now_inactive_withdraw = d?.state === 'inactive' && d.defaultMode === 'withdraw';
const stakeLamports = (await c.getAccountInfo(s2)).lamports;
const f2 = await feeBal(), r2 = await recvBal();
await recoverAll(c, { victim, safe, receiver, fee: FEE, useNonce: false, select: new Set([s2.toBase58()]), log });
checks.s2_withdrawn = (await c.getAccountInfo(s2)) === null && (await recvBal()) - r2 === stakeLamports;
checks.fee_charged_again_for_withdraw = (await feeBal()) - f2 === FEE_LAMPORTS;

// ---------------- scenario 3: deactivate-only run is free of the service fee
const v2 = Keypair.generate(); await fund(v2, 5);
const t1 = await makeStake(v2, { staker: v2.publicKey, withdrawer: v2.publicKey });
await hijack(v2);
const e2 = await epoch(); await waitEpoch(e2 + 1);
const f3 = await feeBal();
await recoverAll(c, { victim: v2, safe, receiver, fee: FEE, useNonce: false, select: new Set([t1.toBase58()]), stakeModes: { [t1.toBase58()]: 'deactivate' }, log });
checks.deactivate_only_no_fee = (await feeBal()) === f3 && (await stateOf(t1, v2.publicKey))?.state === 'deactivating';

console.log(checks);
const bad = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k);
console.log(bad.length ? 'FAILED: ' + bad.join(', ') : 'ALL STAKE CHECKS PASSED');
process.exit(bad.length ? 1 : 0);
