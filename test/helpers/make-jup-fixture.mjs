// Generates validator genesis accounts for the Jupiter Stake test (run once; start-validator.sh loads them).
// Needs the real voter program + cloned locker/mint in /workspace/rescuesol-testprograms (see start-validator.sh).
import fs from 'fs';
import { Keypair, PublicKey } from '@solana/web3.js';
import { sha256 } from '@noble/hashes/sha256';
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from '@solana/spl-token';
const DIR = '/workspace/rescuesol-testprograms/jup';
const VOTER = new PublicKey('voTpe3tHQ7AjQHMapgSue2HJFAh2cGsdokqN3XqmVSj');
const lockerJson = JSON.parse(fs.readFileSync(DIR + '/locker.json')); const locker = new PublicKey(lockerJson.pubkey);
const mint = new PublicKey('JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN');
const adisc = (n) => Buffer.from(sha256(Buffer.from('account:' + n))).subarray(0, 8);
const acct = (pubkey, owner, data, lamports = 5_000_000) => ({ pubkey: pubkey.toBase58(), account: { lamports, data: [Buffer.from(data).toString('base64'), 'base64'], owner: owner.toBase58(), executable: false, rentEpoch: 0, space: data.length } });
const put = (n, j) => fs.writeFileSync(`${DIR}/${n}.json`, JSON.stringify(j));
const tokenAcct = (owner, amount) => { const d = Buffer.alloc(165); mint.toBuffer().copy(d, 0); owner.toBuffer().copy(d, 32); d.writeBigUInt64LE(BigInt(amount), 64); d[108] = 1; return d; };
const keys = {};
function escrowFor(name, { amount, ends, isMax, partial }) {
  const owner = Keypair.generate(); keys[name] = Array.from(owner.secretKey);
  const [escrow, bump] = PublicKey.findProgramAddressSync([Buffer.from('Escrow'), locker.toBuffer(), owner.publicKey.toBuffer()], VOTER);
  const tokens = getAssociatedTokenAddressSync(mint, escrow, true);
  const d = Buffer.alloc(322); adisc('Escrow').copy(d, 0); locker.toBuffer().copy(d, 8); owner.publicKey.toBuffer().copy(d, 40); d[72] = bump; tokens.toBuffer().copy(d, 73);
  d.writeBigUInt64LE(BigInt(amount), 105); d.writeBigInt64LE(0n, 113); d.writeBigInt64LE(BigInt(ends), 121); owner.publicKey.toBuffer().copy(d, 129); d[161] = isMax ? 1 : 0; d.writeBigUInt64LE(BigInt(partial), 162);
  put(name + '-escrow', acct(escrow, VOTER, d)); put(name + '-tokens', acct(tokens, TOKEN_PROGRAM_ID, tokenAcct(escrow, amount)));
  return { owner, escrow };
}
escrowFor('full', { amount: 5_000_000, ends: 1, isMax: false, partial: 0 });          // unlocked: full withdraw
const b = escrowFor('partial', { amount: 5_000_000, ends: 0, isMax: true, partial: 2_000_000 }); // max-locked with a finished partial unstake
const pu = Keypair.generate(); const memo = Buffer.from('unstake');
const pd = Buffer.alloc(152 + 4 + memo.length); adisc('PartialUnstaking').copy(pd, 0); b.escrow.toBuffer().copy(pd, 8); pd.writeBigUInt64LE(2_000_000n, 40); pd.writeBigInt64LE(1n, 48); pd.writeUInt32LE(memo.length, 152); memo.copy(pd, 156);
put('partial-unstake', acct(pu.publicKey, VOTER, pd));
escrowFor('locked', { amount: 3_000_000, ends: 0, isMax: true, partial: 0 });         // max-locked, nothing to do yet
keys.locker = locker.toBase58();
fs.writeFileSync(DIR + '/keys.json', JSON.stringify(keys));
console.log('fixture written');
