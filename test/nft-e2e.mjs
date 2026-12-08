// Requires a local validator WITH the Metaplex Token Metadata and Auth Rules programs loaded, e.g.
//   solana program dump -u mainnet-beta metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s mpl_token_metadata.so
//   (same for auth9SigNpDKz4sJJ1DfCTuZrZNSAgh9sFD3rboVmgg)
//   solana-test-validator --reset --bpf-program metaqbxx... mpl_token_metadata.so --bpf-program auth9Sig... mpl_token_auth_rules.so
// Run:  RPC=http://127.0.0.1:8999 npm run test:nft
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction } from '@solana/web3.js';
import { createMint, getOrCreateAssociatedTokenAccount, mintTo, getAssociatedTokenAddressSync, unpackAccount, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { makeUmi, createNft, createRuleSet, passV2 } from './helpers/mpl.mjs';
import { recoverAll } from './helpers/recover.mjs';
import { FEE_ADDRESS, FEE_LAMPORTS } from '../src/config.js';
import { tokenRecordPda } from '../src/core/scan.js';

const RPC = process.env.RPC || 'http://127.0.0.1:8999';
const c = new Connection(RPC, 'confirmed');
const MEMO = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
const FEE = { to: new PublicKey(FEE_ADDRESS).toBase58(), lamports: FEE_LAMPORTS };
const log = (...a) => console.log(...a);
const checks = {};
const fund = async (kp, sol) => c.confirmTransaction(await c.requestAirdrop(kp.publicKey, sol * LAMPORTS_PER_SOL));
const amountOf = async (mint, owner) => { const a = getAssociatedTokenAddressSync(mint, owner); const i = await c.getAccountInfo(a); return i ? unpackAccount(a, i).amount : null; };

const issuer = Keypair.generate(), safe = Keypair.generate(), receiver = Keypair.generate();
await Promise.all([issuer, safe].map(k => fund(k, 20)));
const { umi } = makeUmi(RPC, issuer);
const feeBefore = await c.getBalance(new PublicKey(FEE_ADDRESS));
const ruleSet = await createRuleSet(umi, 'rsPass' + Math.random().toString(36).slice(2, 7), { 'Transfer:Owner': passV2() });

async function hackedVictimWithNfts() {
  const victim = Keypair.generate(); await fund(victim, 1);
  const nft = await createNft(umi, { owner: victim.publicKey, name: 'Plain NFT', uri: 'https://example.invalid/nft.json', standard: 'nft' });
  const pn1 = await createNft(umi, { owner: victim.publicKey, name: 'Programmable One', uri: 'https://example.invalid/p1.json', standard: 'pnft' });
  const pn2 = await createNft(umi, { owner: victim.publicKey, name: 'Programmable Two', uri: 'https://example.invalid/p2.json', standard: 'pnft' });
  const pn3 = await createNft(umi, { owner: victim.publicKey, name: 'Ruleset pNFT', uri: 'https://example.invalid/p3.json', standard: 'pnft', ruleSet });
  const m = await createMint(c, issuer, issuer.publicKey, null, 6);
  const a = await getOrCreateAssociatedTokenAccount(c, issuer, m, victim.publicKey);
  await mintTo(c, issuer, m, a.address, issuer, 12_500_000n);
  await sendAndConfirmTransaction(c, new Transaction().add(SystemProgram.assign({ accountPubkey: victim.publicKey, programId: MEMO })), [victim]);
  return { victim, nft, pn1, pn2, pn3, m };
}

for (const useNonce of [false, true]) {
  const tag = useNonce ? 'nonce' : 'plain';
  log(`\n== victim (${tag}) ==`);
  const v = await hackedVictimWithNfts();
  const recvBefore = await c.getBalance(receiver.publicKey);
  const r = await recoverAll(c, { victim: v.victim, safe, receiver, fee: FEE, useNonce, log });
  const byMint = Object.fromEntries(r.scan.items.map(i => [i.mint, i]));
  checks[`${tag}_scan_flags`] = !byMint[v.nft.toBase58()].isPnft && byMint[v.nft.toBase58()].isNft && byMint[v.pn1.toBase58()].isPnft && byMint[v.pn2.toBase58()].isPnft
    && byMint[v.pn1.toBase58()].canTransfer && byMint[v.pn1.toBase58()].blockers.length === 0 && byMint[v.nft.toBase58()].name === 'Plain NFT' && byMint[v.pn1.toBase58()].uri.startsWith('https://example.invalid');
  checks[`${tag}_plain_nft_moved`] = (await amountOf(v.nft, receiver.publicKey)) === 1n && (await amountOf(v.nft, v.victim.publicKey)) === null;
  checks[`${tag}_pnft1_moved`] = (await amountOf(v.pn1, receiver.publicKey)) === 1n;
  checks[`${tag}_pnft2_moved`] = (await amountOf(v.pn2, receiver.publicKey)) === 1n;
  checks[`${tag}_pnft_with_ruleset_moved`] = (await amountOf(v.pn3, receiver.publicKey)) === 1n && byMint[v.pn3.toBase58()].warnings.includes('rule-set') && byMint[v.pn3.toBase58()].pnft.ruleSet === ruleSet.toBase58();
  checks[`${tag}_pnft_receiver_record`] = !!(await c.getAccountInfo(tokenRecordPda(v.pn1, getAssociatedTokenAddressSync(v.pn1, receiver.publicKey))));
  checks[`${tag}_pnft_source_account_closed`] = !(await c.getAccountInfo(getAssociatedTokenAddressSync(v.pn1, v.victim.publicKey)));
  checks[`${tag}_token_moved`] = (await amountOf(v.m, receiver.publicKey)) !== null;
  checks[`${tag}_one_fee_per_session`] = r.plan.totals.serviceFee === FEE_LAMPORTS;
  const need = await c.getBalance(receiver.publicKey); // grows with refunded rent
  checks[`${tag}_receiver_got_rent_back`] = need > recvBefore;
}
// 2 sessions, each with ONE fee even though each had 3 NFTs + a token
checks.fee_address_got_exactly_2_fees = (await c.getBalance(new PublicKey(FEE_ADDRESS))) - feeBefore === 2 * FEE_LAMPORTS;

console.log('\nCHECKS', checks);
const ok = Object.values(checks).every(Boolean);
console.log(ok ? 'ALL CHECKS PASSED' : 'SOME CHECKS FAILED');
process.exit(ok ? 0 : 1);
