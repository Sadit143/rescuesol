// Test helper: create Name Service registries on a local validator that has the real program loaded.
import { PublicKey, SystemProgram, Transaction, TransactionInstruction, sendAndConfirmTransaction } from '@solana/web3.js';
import { sha256 } from '@noble/hashes/sha256';
import { NAME_PROGRAM_ID, nameKey } from '../../src/core/domains.js';

export const hashedName = (s) => Buffer.from(sha256(Buffer.from('SPL Name Service' + s, 'utf8')));
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };

/** Create a registry. parent/cls are { pubkey, signer(Keypair) } or null. Returns the account address. */
export async function createRegistry(c, { payer, name, owner, space = 0, parent = null, cls = null }) {
  const hash = hashedName(name);
  const key = nameKey(hash, cls?.pubkey, parent?.pubkey);
  const lamports = await c.getMinimumBalanceForRentExemption(96 + space);
  const keys = [
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    { pubkey: payer.publicKey, isSigner: true, isWritable: true },
    { pubkey: key, isSigner: false, isWritable: true },
    { pubkey: owner, isSigner: false, isWritable: false },
    cls ? { pubkey: cls.pubkey, isSigner: true, isWritable: false } : { pubkey: PublicKey.default, isSigner: false, isWritable: false },
    parent ? { pubkey: parent.pubkey, isSigner: false, isWritable: false } : { pubkey: PublicKey.default, isSigner: false, isWritable: false },
  ];
  const signers = [payer];
  if (cls) signers.push(cls.signer);
  if (parent) { keys.push({ pubkey: parent.owner.publicKey, isSigner: true, isWritable: false }); signers.push(parent.owner); }
  const ix = new TransactionInstruction({ programId: NAME_PROGRAM_ID, keys, data: Buffer.concat([Buffer.from([0]), u32(hash.length), hash, u64(lamports), u32(space)]) });
  await sendAndConfirmTransaction(c, new Transaction().add(ix), signers);
  return key;
}
