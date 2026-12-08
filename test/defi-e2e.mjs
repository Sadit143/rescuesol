// Needs the validator from /workspace/rescuesol-testprograms/start-validator.sh (real Jupiter voter program + generated fixture accounts).
// Run: RPC=http://127.0.0.1:8999 npm run test:defi
import fs from 'fs';
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram } from '@solana/web3.js';
import { getAssociatedTokenAddressSync, unpackAccount } from '@solana/spl-token';
import { recoverAll } from './helpers/recover.mjs';
import { scanWallet } from '../src/core/scan.js';
import * as B from '../src/core/build.js';
import { FEE_ADDRESS, FEE_LAMPORTS } from '../src/config.js';

const RPC = process.env.RPC || 'http://127.0.0.1:8999';
const c = new Connection(RPC, 'confirmed');
const K = JSON.parse(fs.readFileSync('/workspace/rescuesol-testprograms/jup/keys.json'));
const kp = (n) => Keypair.fromSecretKey(Uint8Array.from(K[n]));
const FEE = { to: new PublicKey(FEE_ADDRESS).toBase58(), lamports: FEE_LAMPORTS };
const JUP = new PublicKey('JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN');
const checks = {};
const safe = Keypair.generate(); await c.confirmTransaction(await c.requestAirdrop(safe.publicKey, 10 * LAMPORTS_PER_SOL));
const bal = async (owner) => { const a = getAssociatedTokenAddressSync(JUP, owner, true); const i = await c.getAccountInfo(a); return i ? unpackAccount(a, i).amount : 0n; };
const feeBefore = await c.getBalance(new PublicKey(FEE_ADDRESS));

// A: unlocked stake, full withdraw
const full = kp('full'), recvA = Keypair.generate();
const scanA = await scanWallet(c, full.publicKey.toBase58());
console.log('A:', scanA.defi.jup.map(e => `amount=${e.amount} unlocked=${e.unlocked} canWithdraw=${e.canWithdraw} mint=${e.mint.slice(0, 5)}`));
checks.scan_finds_unlocked_stake = scanA.defi.jup.length === 1 && scanA.defi.jup[0].canWithdraw && scanA.defi.jup[0].mint === JUP.toBase58() && scanA.defi.jup[0].amount === 5_000_000n;
const escrowA = new PublicKey(scanA.defi.jup[0].address);
await recoverAll(c, { victim: full, safe, receiver: recvA, fee: FEE, log: console.log });
checks.full_withdraw_to_receiver = (await bal(recvA.publicKey)) === 5_000_000n && (await c.getAccountInfo(escrowA)) === null;

// B: max-locked escrow with a finished partial unstake
const part = kp('partial'), recvB = Keypair.generate();
const scanB = await scanWallet(c, part.publicKey.toBase58());
checks.scan_partial = scanB.defi.jup.length === 1 && !scanB.defi.jup[0].canWithdraw && scanB.defi.jup[0].isMaxLock && scanB.defi.jup[0].partials.length === 1 && scanB.defi.jup[0].partials[0].canWithdraw;
const puAddr = scanB.defi.jup[0].partials[0].address;
await recoverAll(c, { victim: part, safe, receiver: recvB, fee: FEE, log: console.log });
const escB = await c.getAccountInfo(new PublicKey(scanB.defi.jup[0].address));
console.log('B after:', { recv: await bal(recvB.publicKey), puClosed: (await c.getAccountInfo(new PublicKey(puAddr))) === null, escrowAmount: escB?.data.readBigUInt64LE(105), escrowPartial: escB?.data.readBigUInt64LE(162) });
checks.partial_withdraw_to_receiver = (await bal(recvB.publicKey)) === 2_000_000n && (await c.getAccountInfo(new PublicKey(puAddr))) === null && escB && escB.data.readBigUInt64LE(162) === 0n;

// C: max-locked, nothing to do: found, listed, nothing built, no fee
const locked = kp('locked');
const scanC = await scanWallet(c, locked.publicKey.toBase58());
const gC = await B.buildGroups(c, { scan: scanC, receiver: Keypair.generate().publicKey.toBase58(), feePayer: safe.publicKey.toBase58(), closeAccounts: true });
checks.locked_listed_not_moved = scanC.defi.jup.length === 1 && !scanC.defi.jup[0].canWithdraw && gC.length === 0 && B.effectiveFee(gC, FEE) === null;
checks.fee_once_per_session = (await c.getBalance(new PublicKey(FEE_ADDRESS))) - feeBefore === 2 * FEE_LAMPORTS; // two separate sessions above
checks.unavailable_flag_false = scanA.defi.unavailable === false;

// D: gPA blocked -> flagged, not a crash
const blocked = new Proxy(c, { get: (t, k) => (k === 'getProgramAccounts' ? async () => { throw new Error('Indexed requests require a personal token'); } : typeof t[k] === 'function' ? t[k].bind(t) : t[k]) });
const scanD = await scanWallet(blocked, full.publicKey.toBase58());
checks.blocked_gpa_flagged = scanD.defi.unavailable === true;
// E: position NFTs and explain-only protocols (stub connection; PDA derivations were checked against mainnet accounts for all three programs)
{
  const { scanDefi } = await import('../src/core/defi.js');
  const CLMM = new PublicKey('CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK'), ORCA = new PublicKey('whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc'), DAMM = new PublicKey('cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG');
  const m = [Keypair.generate().publicKey, Keypair.generate().publicKey, Keypair.generate().publicKey, Keypair.generate().publicKey];
  const pda = (mint, prog) => PublicKey.findProgramAddressSync([Buffer.from('position'), mint.toBuffer()], prog)[0].toBase58();
  const live = new Map([[pda(m[0], CLMM), CLMM], [pda(m[1], ORCA), ORCA], [pda(m[2], DAMM), DAMM], [pda(m[3], ORCA), SystemProgram.programId]]); // m[3]: account exists but is not owned by the program
  const stub = { getProgramAccounts: async (prog, o) => (prog.toBase58() === 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo' ? [{ pubkey: Keypair.generate().publicKey }] : []),
    getMultipleAccountsInfo: async (keys) => keys.map(k => (live.has(k.toBase58()) ? { owner: live.get(k.toBase58()), data: Buffer.alloc(10), lamports: 1 } : null)), getAccountInfo: async () => null };
  const d = await scanDefi(stub, Keypair.generate().publicKey, { nftItems: [...m, Keypair.generate().publicKey].map((k, i) => ({ mint: k.toBase58(), name: 'N' + i, canTransfer: true })) });
  checks.position_nfts_detected = d.positions.map(p => p.protocol).sort().join() === 'meteora-damm2,orca-whirlpool,raydium-clmm' && !d.positions.some(p => p.mint === m[3].toBase58());
  checks.dlmm_explained = d.explain.length === 1 && d.explain[0].protocol === 'meteora-dlmm' && d.unavailable === false;
}
console.log(checks);
const bad = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k);
if (bad.length) { console.error('FAILED:', bad.join(', ')); process.exit(1); }
console.log('ALL DEFI CHECKS PASSED');
