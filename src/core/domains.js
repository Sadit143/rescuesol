// Bonfida SNS (.sol) domains. A domain is an account of the Name Service program whose header is
//   parent_name (32) | owner (32) | class (32) | data...
// .sol domains have parent = the .sol TLD and class = default (zeros). Moving one is a single Transfer
// instruction (tag 2 + new owner) signed by the current owner key; nothing else is needed.
import { PublicKey, TransactionInstruction } from '@solana/web3.js';
import { sha256 } from '@noble/hashes/sha256';
import { getMultiple } from './scan.js';

export const NAME_PROGRAM_ID = new PublicKey('namesLPneVptA9Z5rqUDD9tMTWEJwofgaYwp8cawRkX');
export const SOL_TLD = new PublicKey('58PwtjSDuFHuUkYjH9BYnnQKHfwo9reZhC2zMJv9JPkx');
export const REVERSE_CLASS = new PublicKey('33m47vH6Eav6jr5Ry86XjhRft2jRBLDnDgPSHoquXi2Z');
const ZERO = new PublicKey(new Uint8Array(32));
const HEADER = 96;
const hashed = (s) => Buffer.from(sha256(Buffer.from('SPL Name Service' + s, 'utf8')));

export function nameKey(hash, cls, parent) {
  return PublicKey.findProgramAddressSync([hash, (cls || ZERO).toBuffer(), (parent || ZERO).toBuffer()], NAME_PROGRAM_ID)[0];
}
export const domainKey = (name, parent = SOL_TLD) => nameKey(hashed(name.replace(/\.sol$/i, '').toLowerCase()), null, parent);
export const reverseKey = (domainAddr) => nameKey(hashed(domainAddr.toBase58()), REVERSE_CLASS, null);

/** Decode a name registry header. */
export function parseNameHeader(data) {
  if (!data || data.length < HEADER) return null;
  return { parent: new PublicKey(data.subarray(0, 32)), owner: new PublicKey(data.subarray(32, 64)), classZero: data.subarray(64, 96).every(b => b === 0) };
}

async function names(connection, keys) {
  if (!keys.length) return [];
  const infos = await getMultiple(connection, keys.map(reverseKey));
  return infos.map(i => {
    try { const n = i.data.readUInt32LE(HEADER); return i.data.subarray(HEADER + 4, HEADER + 4 + n).toString('utf8') + '.sol'; } catch { return null; }
  });
}

/**
 * Domains owned by `owner`. Uses getProgramAccounts (twnodes allows it); on RPCs that block it the caller
 * falls back to names typed in by the user (`extraNames`). Returns { domains, partial }.
 */
export async function scanDomains(connection, owner, { extraNames = [], parent = SOL_TLD } = {}) {
  const found = new Map(); let partial = false;
  try {
    const res = await connection.getProgramAccounts(NAME_PROGRAM_ID, {
      commitment: 'confirmed', dataSlice: { offset: 0, length: HEADER },
      filters: [{ memcmp: { offset: 0, bytes: parent.toBase58() } }, { memcmp: { offset: 32, bytes: owner.toBase58() } }],
    });
    for (const { pubkey, account } of res) found.set(pubkey.toBase58(), { pubkey, data: account.data });
  } catch (e) {
    if (!/blocked|forbidden|403|429|personal token|too many|api key|excluded|not available|All RPC|upgrade|fetch|network|timeout|abort|Internal|50\d/i.test(String(e?.message || e))) throw e;
    partial = true;
  }
  const typed = extraNames.map(n => { try { return { name: n, key: domainKey(n, parent) }; } catch { return null; } }).filter(Boolean).filter(x => !found.has(x.key.toBase58()));
  if (typed.length) {
    const infos = await getMultiple(connection, typed.map(x => x.key));
    infos.forEach((i, k) => { if (i && i.owner.equals(NAME_PROGRAM_ID)) found.set(typed[k].key.toBase58(), { pubkey: typed[k].key, data: i.data }); });
  }
  const list = [...found.values()].map(({ pubkey, data }) => ({ pubkey, h: parseNameHeader(data) })).filter(x => x.h && x.h.owner.equals(owner) && x.h.parent.equals(parent));
  const resolved = await names(connection, list.map(x => x.pubkey)).catch(() => list.map(() => null));
  const domains = list.map((x, k) => ({
    kind: 'domain', address: x.pubkey.toBase58(), name: resolved[k], canTransfer: x.h.classZero,
    blocker: x.h.classZero ? null : 'class',
  })).sort((a, b) => String(a.name || a.address).localeCompare(String(b.name || b.address)));
  return { domains, partial };
}

export function transferDomainInstruction({ account, owner, newOwner }) {
  return new TransactionInstruction({
    programId: NAME_PROGRAM_ID,
    keys: [{ pubkey: account, isSigner: false, isWritable: true }, { pubkey: owner, isSigner: true, isWritable: false }],
    data: Buffer.concat([Buffer.from([2]), newOwner.toBuffer()]),
  });
}

export function buildDomainGroups({ scan, receiver, owner, select = null }) {
  const recv = new PublicKey(receiver), me = new PublicKey(owner);
  const groups = [];
  for (const d of scan.domains || []) {
    if (!d.canTransfer || (select && !select.has(d.address))) continue;
    groups.push({
      item: { kind: 'domain', address: d.address, mint: '', isNft: false, name: d.name || 'Domain', symbol: '', uiAmount: '1' },
      ixs: [transferDomainInstruction({ account: new PublicKey(d.address), owner: me, newOwner: recv })],
      transfers: false, closes: false, domainTransfer: true, moves: true, ataExists: true, ataRent: 0, recordRent: 0, rentBack: 0, receiverAta: null,
    });
  }
  return groups;
}
