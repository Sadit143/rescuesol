// Requires a local validator with the real Name Service program loaded:
//   solana program dump -u mainnet-beta namesLPneVptA9Z5rqUDD9tMTWEJwofgaYwp8cawRkX names.so
//   solana-test-validator --reset --bpf-program namesLPneVptA9Z5rqUDD9tMTWEJwofgaYwp8cawRkX names.so ...
// Run: RPC=http://127.0.0.1:8999 npm run test:domains
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction } from '@solana/web3.js';
import { createRegistry } from './helpers/sns.mjs';
import { recoverAll } from './helpers/recover.mjs';
import { scanWallet } from '../src/core/scan.js';
import { scanDomains, domainKey, parseNameHeader } from '../src/core/domains.js';
import { FEE_ADDRESS, FEE_LAMPORTS } from '../src/config.js';

const RPC = process.env.RPC || 'http://127.0.0.1:8999';
const c = new Connection(RPC, 'confirmed');
const MEMO = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
const FEE = { to: new PublicKey(FEE_ADDRESS).toBase58(), lamports: FEE_LAMPORTS };
const fund = async (kp, sol) => c.confirmTransaction(await c.requestAirdrop(kp.publicKey, sol * LAMPORTS_PER_SOL));
const checks = {};
const rand = () => Math.random().toString(36).slice(2, 9);

const payer = Keypair.generate(), safe = Keypair.generate(), receiver = Keypair.generate(), victim = Keypair.generate(), stranger = Keypair.generate(), tldOwner = Keypair.generate(), classKp = Keypair.generate();
await Promise.all([payer, safe, victim].map(k => fund(k, 5)));
const tld = await createRegistry(c, { payer, name: 'tld' + rand(), owner: tldOwner.publicKey });
const parent = { pubkey: tld, owner: tldOwner };
const mk = (name, owner, extra = {}) => createRegistry(c, { payer, name, owner: owner.publicKey, parent, ...extra });
const names = ['alpha' + rand(), 'beta' + rand()];
const d1 = await mk(names[0], victim), d2 = await mk(names[1], victim);
const d3 = await mk('classy' + rand(), victim, { cls: { pubkey: classKp.publicKey, signer: classKp } }); // class != default: cannot be moved by owner alone
const dForeign = await mk('foreign' + rand(), stranger);
await sendAndConfirmTransaction(c, new Transaction().add(SystemProgram.assign({ accountPubkey: victim.publicKey, programId: MEMO })), [victim]);

const scan = await scanWallet(c, victim.publicKey.toBase58(), { snsParent: tld });
console.log('domains:', scan.domains.map(d => `${d.address.slice(0, 6)}:${d.canTransfer}`).join(' '));
Object.assign(checks, {
  scan_finds_3_not_foreign: scan.domains.length === 3 && !scan.domains.some(d => d.address === dForeign.toBase58()),
  two_transferable_one_blocked: scan.domains.filter(d => d.canTransfer).length === 2 && scan.domains.find(d => d.address === d3.toBase58())?.blocker === 'class',
});

// typed-name fallback when the RPC blocks getProgramAccounts
const blocked = { getProgramAccounts: async () => { throw new Error('Indexed requests require a personal token'); }, getMultipleAccountsInfo: (k, cm) => c.getMultipleAccountsInfo(k, cm) };
const typed = await scanDomains(blocked, victim.publicKey, { extraNames: [names[0] + '.sol'], parent: tld });
checks.blocked_rpc_flags_partial_and_typed_name_works = typed.partial === true && typed.domains.length === 1 && typed.domains[0].address === d1.toBase58() && domainKey(names[0], tld).equals(d1);

const f0 = await c.getBalance(new PublicKey(FEE_ADDRESS));
await recoverAll(c, { victim, safe, receiver, fee: FEE, useNonce: true, select: new Set(scan.domains.filter(d => d.canTransfer).map(d => d.address)), log: console.log, snsParent: tld });
const owner = async (k) => parseNameHeader((await c.getAccountInfo(k)).data).owner.toBase58();
Object.assign(checks, {
  d1_to_receiver: (await owner(d1)) === receiver.publicKey.toBase58(),
  d2_to_receiver: (await owner(d2)) === receiver.publicKey.toBase58(),
  d3_untouched: (await owner(d3)) === victim.publicKey.toBase58(),
  foreign_untouched: (await owner(dForeign)) === stranger.publicKey.toBase58(),
  fee_once: (await c.getBalance(new PublicKey(FEE_ADDRESS))) - f0 === FEE_LAMPORTS,
});
const rescan = await scanWallet(c, victim.publicKey.toBase58(), { snsParent: tld });
checks.rescan_only_blocked_left = rescan.domains.length === 1 && rescan.domains[0].blocker === 'class';

console.log(checks);
const bad = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k);
console.log(bad.length ? 'FAILED: ' + bad.join(', ') : 'ALL DOMAIN CHECKS PASSED');
process.exit(bad.length ? 1 : 0);
