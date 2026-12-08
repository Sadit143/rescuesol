// Run: RPC=http://127.0.0.1:8999 npm run test:nonce  (plain local validator)
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction, NonceAccount, sendAndConfirmTransaction } from '@solana/web3.js';
import { recoverAll } from './helpers/recover.mjs';
import { scanWallet } from '../src/core/scan.js';
import { FEE_ADDRESS, FEE_LAMPORTS } from '../src/config.js';

const RPC = process.env.RPC || 'http://127.0.0.1:8999';
const c = new Connection(RPC, 'confirmed');
const FEE = { to: new PublicKey(FEE_ADDRESS).toBase58(), lamports: FEE_LAMPORTS };
const checks = {};
const fund = async (kp, sol) => c.confirmTransaction(await c.requestAirdrop(kp.publicKey, sol * LAMPORTS_PER_SOL));
const payer = Keypair.generate(), safe = Keypair.generate(), receiver = Keypair.generate(), attacker = Keypair.generate();
await Promise.all([payer, safe].map(k => fund(k, 10)));
const mkNonce = async (kp, authority, sol) => { await sendAndConfirmTransaction(c, SystemProgram.createNonceAccount({ fromPubkey: payer.publicKey, noncePubkey: kp.publicKey, authorizedPubkey: authority, lamports: sol * LAMPORTS_PER_SOL }), [payer, kp]); return kp.publicKey; };
const feeBefore = await c.getBalance(new PublicKey(FEE_ADDRESS));
const authOf = async (a) => NonceAccount.fromAccountData((await c.getAccountInfo(a)).data).authorizedPubkey.toBase58();

// Case A: the compromised address IS a nonce account and its own key is still the authority; it also owns two other nonce accounts
const victimA = Keypair.generate();
await mkNonce(victimA, victimA.publicKey, 0.5);
const nW = await mkNonce(Keypair.generate(), victimA.publicKey, 0.2), nH = await mkNonce(Keypair.generate(), victimA.publicKey, 0.1);
const nForeign = await mkNonce(Keypair.generate(), attacker.publicKey, 0.1); // authority = attacker: not ours
await new Promise(r => setTimeout(r, 2500)); // closing a nonce account needs the stored blockhash to have moved on
const scanA = await scanWallet(c, victimA.publicKey.toBase58());
console.log('nonces:', scanA.nonces.map(n => `${n.address.slice(0, 5)}:${n.isSelf ? 'self' : 'owned'}:${n.canTransfer}`).join(' '));
checks.scan_finds_self_and_two_owned = scanA.nonces.length === 3 && scanA.nonces.filter(n => n.canTransfer).length === 3 && !scanA.nonces.some(n => n.address === nForeign.toBase58());
const recvBefore = await c.getBalance(receiver.publicKey);
const rA = await recoverAll(c, { victim: victimA, safe, receiver, fee: FEE, nonceModes: { [nH.toBase58()]: 'authorize' } });
const gained = (await c.getBalance(receiver.publicKey)) - recvBefore;
checks.self_and_withdraw_moved_sol = gained === Math.round((0.5 + 0.2) * LAMPORTS_PER_SOL) && (await c.getAccountInfo(victimA.publicKey)) === null && (await c.getAccountInfo(nW)) === null;
checks.authorize_handed_over = (await authOf(nH)) === receiver.publicKey.toBase58() && (await c.getBalance(nH)) === 0.1 * LAMPORTS_PER_SOL;
checks.foreign_untouched = (await authOf(nForeign)) === attacker.publicKey.toBase58();
checks.fee_once = (await c.getBalance(new PublicKey(FEE_ADDRESS))) - feeBefore === FEE_LAMPORTS;

// Case B: the compromised address is a nonce account but the attacker is the authority -> explained, nothing attempted, no fee
const victimB = Keypair.generate();
await mkNonce(victimB, attacker.publicKey, 0.3);
const scanB = await scanWallet(c, victimB.publicKey.toBase58());
checks.attacker_authority_blocked = scanB.nonces.length === 1 && scanB.nonces[0].blocker === 'nonce-attacker' && !scanB.nonces[0].canTransfer && scanB.wallet.nonceAuthority === attacker.publicKey.toBase58();

// Case C: typed-in nonce account when the indexed query is blocked
const victimC = Keypair.generate(); await fund(victimC, 1);
const nC = await mkNonce(Keypair.generate(), victimC.publicKey, 0.1);
const blocked = new Proxy(c, { get: (t, k) => (k === 'getProgramAccounts' ? async () => { throw new Error('Indexed requests require a personal token'); } : typeof t[k] === 'function' ? t[k].bind(t) : t[k]) });
const scanC = await scanWallet(blocked, victimC.publicKey.toBase58(), { extraNonces: [nC.toBase58()] });
checks.blocked_gpa_flagged_and_typed_works = scanC.noncesUnavailable === true && scanC.nonces.length === 1 && scanC.nonces[0].canTransfer;

console.log(checks);
const bad = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k);
if (bad.length) { console.error('FAILED:', bad.join(', ')); process.exit(1); }
console.log('ALL NONCE CHECKS PASSED');
