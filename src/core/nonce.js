// Durable-nonce accounts (System program, 80 bytes). The nonce authority is the only key that can withdraw or re-assign one.
//  - the compromised address can itself BE a nonce account (an attacker "converted" it); if the compromised key is still its authority we can withdraw
//  - the compromised key can be the authority of other nonce accounts holding rent SOL
//  - if another key (the attacker) is the authority, nothing can be done: it is explained, not attempted
import { PublicKey, SystemProgram, NONCE_ACCOUNT_LENGTH } from '@solana/web3.js';

const pk = (x) => (typeof x === 'string' ? new PublicKey(x) : x);

/** -> { initialized, authority } or null when the account is not a nonce account */
export function parseNonce(info) {
  if (!info || !info.owner.equals(SystemProgram.programId) || info.data.length !== NONCE_ACCOUNT_LENGTH) return null;
  const state = info.data.readUInt32LE(4);
  if (state === 0) return { initialized: false, authority: null }; // uninitialized: only the account's own key can sign for it
  if (state !== 1) return null;
  return { initialized: true, authority: new PublicKey(info.data.subarray(8, 40)).toBase58() };
}

function describe(address, info, owner) {
  const n = parseNonce(info); if (!n) return null;
  const authority = n.authority || address; // an uninitialized account is controlled by its own key
  const canAct = authority === owner;
  return { kind: 'nonce', address, lamports: info.lamports, authority, isSelf: address === owner, initialized: n.initialized, canTransfer: canAct, blocker: canAct ? null : 'nonce-attacker' };
}

/** -> { nonces, unavailable } . Own account + accounts that name the compromised key as authority (indexed query, may be blocked on free RPCs) + any the user typed in. */
export async function scanNonces(connection, owner, { selfInfo = null, extra = [] } = {}) {
  const me = pk(owner).toBase58(); const out = new Map(); let unavailable = false;
  const self = describe(me, selfInfo, me); if (self) out.set(me, self);
  try {
    const res = await connection.getProgramAccounts(SystemProgram.programId, { commitment: 'confirmed', filters: [{ dataSize: NONCE_ACCOUNT_LENGTH }, { memcmp: { offset: 8, bytes: me } }] });
    for (const { pubkey, account } of res) { const d = describe(pubkey.toBase58(), account, me); if (d) out.set(d.address, d); }
  } catch { unavailable = true; }
  const typed = [...new Set(extra)].filter(a => !out.has(a));
  if (typed.length) {
    const infos = await connection.getMultipleAccountsInfo(typed.map(pk), 'confirmed').catch(() => []);
    typed.forEach((a, i) => { const d = describe(a, infos[i], me); if (d) out.set(a, d); });
  }
  return { nonces: [...out.values()], unavailable };
}

/** modes: withdraw (all SOL to the receiver, closes the account) | authorize (hand the authority to the receiver) */
export function buildNonceGroups({ scan, receiver, owner, select = null, nonceModes = {} }) {
  const recv = pk(receiver), me = pk(owner); const groups = [];
  for (const n of scan.nonces || []) {
    if (!n.canTransfer || (select && !select.has(n.address))) continue;
    const mode = nonceModes[n.address] || 'withdraw';
    const noncePubkey = pk(n.address);
    const ix = mode === 'authorize'
      ? SystemProgram.nonceAuthorize({ noncePubkey, authorizedPubkey: me, newAuthorizedPubkey: recv })
      : SystemProgram.nonceWithdraw({ noncePubkey, authorizedPubkey: me, toPubkey: recv, lamports: n.lamports });
    groups.push({ item: { kind: 'nonce', address: n.address, mint: '', isNft: false, name: 'Nonce account', symbol: '', uiAmount: String(n.lamports) },
      ixs: [ix], transfers: false, closes: false, nonceAction: mode, moves: true, ataExists: true, ataRent: 0, recordRent: 0, rentBack: 0, receiverAta: null });
  }
  return groups;
}
