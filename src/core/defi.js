// DeFi positions held by the compromised key.
//  * Jupiter Stake (vote escrow): withdraw unlocked stake / finished unstakes straight to the receiver (the safe wallet pays fees).
//  * Position NFTs (Raydium CLMM, Orca Whirlpools, Meteora DAMM v2): the NFT *is* the position; moving it (already part of the collectibles
//    flow) hands the whole position, fees and rewards to the receiver. Detected and labelled here.
//  * Meteora DLMM and Kamino lending: found and explained, not moved (the owner key must be used inside those programs' own flows).
import { PublicKey, TransactionInstruction } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { sha256 } from '@noble/hashes/sha256';

export const JUP_VOTER_ID = new PublicKey('voTpe3tHQ7AjQHMapgSue2HJFAh2cGsdokqN3XqmVSj');
const ESCROW_SIZE = 322;
const NFT_PROTOCOLS = [
  { id: 'raydium-clmm', name: 'Raydium CLMM', program: new PublicKey('CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK') },
  { id: 'orca-whirlpool', name: 'Orca Whirlpool', program: new PublicKey('whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc') },
  { id: 'meteora-damm2', name: 'Meteora DAMM v2', program: new PublicKey('cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG') },
];
const EXPLAIN_ONLY = [
  { id: 'meteora-dlmm', name: 'Meteora DLMM', program: new PublicKey('LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo'), ownerOffset: 40 },
  { id: 'kamino-lend', name: 'Kamino Lend', program: new PublicKey('KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD'), ownerOffset: 64, dataSize: 3344 },
];
const disc = (name) => Buffer.from(sha256(Buffer.from('global:' + name))).subarray(0, 8);

export function parseEscrow(address, data, nowSec) {
  if (data.length !== ESCROW_SIZE) return null;
  const amount = data.readBigUInt64LE(105), ends = data.readBigInt64LE(121), partial = data.readBigUInt64LE(162), isMax = data[161] === 1;
  const unlocked = !isMax && ends > 0n && ends < BigInt(nowSec);
  return { address, locker: new PublicKey(data.subarray(8, 40)).toBase58(), owner: new PublicKey(data.subarray(40, 72)).toBase58(), tokens: new PublicKey(data.subarray(73, 105)).toBase58(),
    amount, endsAt: Number(ends), isMaxLock: isMax, partialAmount: partial, unlocked, canWithdraw: unlocked && partial === 0n && amount > 0n };
}
export function parsePartialUnstake(address, data, nowSec) {
  if (data.length < 56) return null;
  const expiration = data.readBigInt64LE(48);
  return { address, escrow: new PublicKey(data.subarray(8, 40)).toBase58(), amount: data.readBigUInt64LE(40), expiration: Number(expiration), canWithdraw: expiration > 0n && expiration < BigInt(nowSec) };
}

/** -> { jup:[{escrow, mint, partials:[...], ...}], positions:[{protocol,name,mint,movable}], explain:[{protocol,name,address}], unavailable } */
export async function scanDefi(connection, owner, { nftItems = [] } = {}) {
  const me = new PublicKey(owner).toBase58(); const nowSec = Math.floor(Date.now() / 1000);
  const out = { jup: [], positions: [], explain: [], unavailable: false };
  // Jupiter Stake
  try {
    const res = await connection.getProgramAccounts(JUP_VOTER_ID, { commitment: 'confirmed', filters: [{ dataSize: ESCROW_SIZE }, { memcmp: { offset: 40, bytes: me } }] });
    for (const { pubkey, account } of res) {
      const e = parseEscrow(pubkey.toBase58(), account.data, nowSec); if (!e) continue;
      const lk = await connection.getAccountInfo(new PublicKey(e.locker), 'confirmed'); if (!lk || !lk.owner.equals(JUP_VOTER_ID)) continue;
      const mint = new PublicKey(lk.data.subarray(41, 73)).toBase58();
      const pr = await connection.getProgramAccounts(JUP_VOTER_ID, { commitment: 'confirmed', filters: [{ memcmp: { offset: 8, bytes: e.address } }] }).catch(() => []);
      const partials = pr.map(p => parsePartialUnstake(p.pubkey.toBase58(), p.account.data, nowSec)).filter(Boolean);
      out.jup.push({ ...e, kind: 'jup-stake', mint, partials });
    }
  } catch { out.unavailable = true; }
  // position NFTs
  if (nftItems.length) {
    const keys = [], meta = [];
    for (const it of nftItems) for (const p of NFT_PROTOCOLS) { keys.push(PublicKey.findProgramAddressSync([Buffer.from('position'), new PublicKey(it.mint).toBuffer()], p.program)[0]); meta.push({ it, p }); }
    for (let i = 0; i < keys.length; i += 99) {
      const infos = await connection.getMultipleAccountsInfo(keys.slice(i, i + 99), 'confirmed').catch(() => []);
      infos.forEach((info, k) => { const { it, p } = meta[i + k]; if (info && info.owner.equals(p.program)) out.positions.push({ protocol: p.id, name: p.name, mint: it.mint, label: it.name, movable: !!it.canTransfer }); });
    }
  }
  // detect-and-explain
  for (const p of EXPLAIN_ONLY) {
    try {
      const filters = [{ memcmp: { offset: p.ownerOffset, bytes: me } }]; if (p.dataSize) filters.unshift({ dataSize: p.dataSize });
      const res = await connection.getProgramAccounts(p.program, { commitment: 'confirmed', dataSlice: { offset: 0, length: 0 }, filters });
      for (const { pubkey } of res) out.explain.push({ protocol: p.id, name: p.name, address: pubkey.toBase58() });
    } catch { out.unavailable = true; }
  }
  return out;
}

/** Groups that move Jupiter Stake JUP to the receiver. */
export async function buildDefiGroups(connection, { scan, receiver, owner, payer, select = null }) {
  const recv = new PublicKey(receiver), me = new PublicKey(owner), pay = new PublicKey(payer);
  const groups = [];
  for (const e of scan.defi?.jup || []) {
    const mint = new PublicKey(e.mint);
    const mintInfo = await connection.getAccountInfo(mint, 'confirmed'); const tokenProgram = mintInfo?.owner || TOKEN_PROGRAM_ID;
    const ata = getAssociatedTokenAddressSync(mint, recv, true, tokenProgram);
    const ataInfo = await connection.getAccountInfo(ata, 'confirmed');
    const ataRent = ataInfo ? 0 : await connection.getMinimumBalanceForRentExemption(165);
    let first = true;
    const mk = (kind, address, amount, ix) => {
      groups.push({ item: { kind: 'jup', address, mint: e.mint, isNft: false, name: 'Jupiter Stake', symbol: 'JUP', uiAmount: (Number(amount) / 1e6).toLocaleString('en-US', { maximumFractionDigits: 6 }) },
        ixs: [createAssociatedTokenAccountIdempotentInstruction(pay, ata, recv, mint, tokenProgram), ix], transfers: false, closes: false, jupAction: kind, moves: true,
        ataExists: !!ataInfo || !first, ataRent: first ? ataRent : 0, recordRent: 0, rentBack: 0, receiverAta: ata.toBase58() });
      first = false;
    };
    const keysBase = { locker: new PublicKey(e.locker), escrow: new PublicKey(e.address), tokens: new PublicKey(e.tokens) };
    const meta = (pubkey, isSigner = false, isWritable = false) => ({ pubkey, isSigner, isWritable });
    for (const p of e.partials) {
      if (!p.canWithdraw || (select && !select.has(p.address))) continue;
      mk('partial', p.address, p.amount, new TransactionInstruction({ programId: JUP_VOTER_ID, data: disc('withdraw_partial_unstaking'),
        keys: [meta(keysBase.locker, false, true), meta(keysBase.escrow, false, true), meta(new PublicKey(p.address), false, true), meta(me, true, false), meta(keysBase.tokens, false, true), meta(ata, false, true), meta(pay, true, true), meta(tokenProgram)] }));
    }
    if (e.canWithdraw && (!select || select.has(e.address))) {
      mk('withdraw', e.address, e.amount, new TransactionInstruction({ programId: JUP_VOTER_ID, data: disc('withdraw'),
        keys: [meta(keysBase.locker, false, true), meta(keysBase.escrow, false, true), meta(me, true, false), meta(keysBase.tokens, false, true), meta(ata, false, true), meta(pay, true, true), meta(tokenProgram)] }));
    }
  }
  return groups;
}
