// Transaction builder for RescueSOL.
// The SAFE wallet is always the fee payer (and pays ATA rent + optional service fee).
// The COMPROMISED wallet only signs as the token-account authority.
import {
  PublicKey, SystemProgram, ComputeBudgetProgram, TransactionMessage, VersionedTransaction,
  NONCE_ACCOUNT_LENGTH, NonceAccount, Keypair, TransactionInstruction, StakeProgram, StakeAuthorizationLayout,
} from '@solana/web3.js';
import { buildDomainGroups } from './domains.js';
import { buildCnftGroups } from './cnft.js';
import { buildNonceGroups } from './nonce.js';
import { buildDefiGroups } from './defi.js';
import {
  createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync,
  createTransferCheckedInstruction, createCloseAccountInstruction,
  createTransferCheckedWithTransferHookInstruction,
} from '@solana/spl-token';
import { ed25519 } from '@noble/curves/ed25519';
import { getMultiple, METADATA_PROGRAM_ID, metadataPda, editionPda, tokenRecordPda, TOKEN_RECORD_SIZE } from './scan.js';

// 1232 is the network limit. Some wallets (Phantom's Lighthouse guard) append their own instructions when signing, so keep headroom.
export const MAX_TX_HARD = 1232;
export const MAX_TX_BYTES = MAX_TX_HARD - 160; // used when several items share a transaction; a single large item may use the full limit
export const MAX_CU = 1_400_000;
const DUMMY_BLOCKHASH = '11111111111111111111111111111111';

const pk = (s) => (s instanceof PublicKey ? s : new PublicKey(s));


const SYSVAR_IX = new PublicKey('Sysvar1nstructions1111111111111111111111111');
const ATA_PROGRAM = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
const AUTH_RULES_PROGRAM = new PublicKey('auth9SigNpDKz4sJJ1DfCTuZrZNSAgh9sFD3rboVmgg');
const TOKEN_PROGRAM = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');

/**
 * Token Metadata TransferV1 for a programmable NFT (instruction 49 / TransferArgs::V1, no authorization payload).
 * authority = the token owner (compromised wallet, signs locally); payer = safe wallet (pays rent for the new token record).
 */
export function createPnftTransferInstruction({ token, owner, destToken, destOwner, mint, payer, ruleSet = null, amount = 1n }) {
  const data = Buffer.alloc(11); data[0] = 49; data[1] = 0; data.writeBigUInt64LE(BigInt(amount), 2); data[10] = 0; // authorization_data: None
  const m = (pubkey, isWritable = false, isSigner = false) => ({ pubkey: pk(pubkey), isWritable, isSigner });
  const MPL = METADATA_PROGRAM_ID;
  return new TransactionInstruction({ programId: MPL, data, keys: [
    m(token, true), m(owner), m(destToken, true), m(destOwner), m(mint), m(metadataPda(pk(mint)), true), m(editionPda(pk(mint))),
    m(tokenRecordPda(pk(mint), pk(token)), true), m(tokenRecordPda(pk(mint), pk(destToken)), true),
    m(owner, false, true), m(payer, true, true), m(SystemProgram.programId), m(SYSVAR_IX), m(TOKEN_PROGRAM), m(ATA_PROGRAM),
    m(ruleSet ? AUTH_RULES_PROGRAM : MPL), m(ruleSet || MPL),
  ] });
}

/**
 * Create the per-token instruction groups.
 * opts: { scan, receiver, feePayer, closeAccounts (bool), select (Set of token-account addresses | null) }
 */
export async function buildGroups(connection, { scan, receiver, feePayer, closeAccounts = true, select = null, stakeModes = {}, nonceModes = {}, das = null }) {
  const owner = pk(scan.address), recv = pk(receiver), payer = pk(feePayer);
  const chosen = scan.items.filter(i => (select ? select.has(i.address) : true) && (i.canTransfer || (closeAccounts && i.canClose)));
  const atas = chosen.map(i => getAssociatedTokenAddressSync(pk(i.mint), recv, true, pk(i.programId)));
  const ataInfos = atas.length ? await getMultiple(connection, atas) : [];
  const rentCache = new Map();
  const rentFor = async (len) => { if (!rentCache.has(len)) rentCache.set(len, await connection.getMinimumBalanceForRentExemption(len)); return rentCache.get(len); };

  const groups = [];
  for (let k = 0; k < chosen.length; k++) {
    const it = chosen[k];
    const programId = pk(it.programId), mint = pk(it.mint), source = pk(it.address), ata = atas[k];
    const ixs = [];
    let ataRent = 0, recordRent = 0;
    const transfers = it.canTransfer;
    if (transfers) {
      if (!ataInfos[k]) ataRent = await rentFor(it.accountLenForReceiver);
      ixs.push(createAssociatedTokenAccountIdempotentInstruction(payer, ata, recv, mint, programId));
      if (it.isPnft) {
        // programmable NFT: must go through Token Metadata (also creates the receiver's token record, rent paid by the safe wallet)
        recordRent = await rentFor(TOKEN_RECORD_SIZE);
        ixs.push(createPnftTransferInstruction({ token: source, owner, destToken: ata, destOwner: recv, mint, payer, ruleSet: it.pnft?.ruleSet || null, amount: BigInt(it.amount) }));
      } else if (it.hasHook) {
        ixs.push(await createTransferCheckedWithTransferHookInstruction(connection, source, mint, ata, owner, BigInt(it.amount), it.decimals, [], 'confirmed', programId));
      } else {
        ixs.push(createTransferCheckedInstruction(source, mint, ata, owner, BigInt(it.amount), it.decimals, [], programId));
      }
    }
    const closes = closeAccounts && it.canClose;
    if (closes) ixs.push(createCloseAccountInstruction(source, recv, owner, [], programId));
    if (!ixs.length) continue;
    groups.push({ item: it, ixs, transfers, closes, moves: transfers || closes, ataExists: !!ataInfos[k], ataRent, recordRent, rentBack: closes ? it.lamports : 0, receiverAta: ata.toBase58() });
  }
  groups.push(...buildStakeGroups({ scan, receiver: recv, owner, select, stakeModes }));
  groups.push(...buildDomainGroups({ scan, receiver: recv, owner, select }));
  groups.push(...buildNonceGroups({ scan, receiver: recv, owner, select, nonceModes }));
  groups.push(...await buildDefiGroups(connection, { scan, receiver: recv.toBase58(), owner: owner.toBase58(), payer: payer.toBase58(), select }));
  // compressed NFTs: each needs a Merkle proof; a transaction too large for its proof (deep tree without canopy) is skipped and reported
  const skipped = [];
  for (const g of await buildCnftGroups(connection, { scan, receiver: recv.toBase58(), owner: owner.toBase58(), payer: payer.toBase58(), select, das })) {
    try {
      const ixs = [...headerIxs({ nonce: { pubkey: Keypair.generate().publicKey, authority: payer.toBase58() }, cuLimit: MAX_CU, cuPrice: 1, fee: { to: payer.toBase58(), lamports: 1 }, feePayer: payer.toBase58() }), ...g.ixs];
      if (txSize(compileTx({ feePayer: payer.toBase58(), blockhash: DUMMY_BLOCKHASH, instructions: ixs })) > MAX_TX_HARD) throw new Error('too big');
      groups.push(g);
    } catch { skipped.push(g.item.address); }
  }
  groups.skipped = skipped;
  return groups;
}

/**
 * Staked SOL. Only the authority key (compromised wallet) signs; the safe wallet pays fees.
 *  - authorize:  hand the staker and/or withdrawer authority to the receiver (stake keeps earning, nothing waits)
 *  - deactivate: start unstaking; SOL becomes withdrawable after the epoch ends, run RescueSOL again then
 *  - withdraw:   move all SOL of an inactive stake account to the receiver
 */
export function stakeActionOf(s, stakeModes = {}) {
  const m = stakeModes[s.address] || s.defaultMode;
  return m && s.can?.[m] ? m : null;
}

/** The service fee is charged once per session, and only when something is actually moved or handed over
 *  (a deactivate-only run moves nothing yet, so it is free). */
export function effectiveFee(groups, fee) { return fee && groups.some(g => g.moves) ? fee : null; }

export function buildStakeGroups({ scan, receiver, owner, select = null, stakeModes = {} }) {
  const recv = pk(receiver), me = pk(owner);
  const groups = [];
  for (const s of scan.stakes || []) {
    if (select && !select.has(s.address)) continue;
    const mode = stakeActionOf(s, stakeModes);
    if (!mode) continue;
    const stakePubkey = pk(s.address);
    const ixs = [];
    if (mode === 'deactivate') {
      ixs.push(...StakeProgram.deactivate({ stakePubkey, authorizedPubkey: me }).instructions);
    } else if (mode === 'withdraw') {
      ixs.push(...StakeProgram.withdraw({ stakePubkey, authorizedPubkey: me, toPubkey: recv, lamports: s.lamports }).instructions);
    } else if (mode === 'authorize') {
      if (s.stakerMe) ixs.push(...StakeProgram.authorize({ stakePubkey, authorizedPubkey: me, newAuthorizedPubkey: recv, stakeAuthorizationType: StakeAuthorizationLayout.Staker }).instructions);
      if (s.withdrawerMe && !s.locked) ixs.push(...StakeProgram.authorize({ stakePubkey, authorizedPubkey: me, newAuthorizedPubkey: recv, stakeAuthorizationType: StakeAuthorizationLayout.Withdrawer }).instructions);
    }
    if (!ixs.length) continue;
    groups.push({
      item: { kind: 'stake', address: s.address, mint: '', isNft: false, name: 'Stake', symbol: '', uiAmount: String(Number(s.lamports) / 1e9) },
      ixs, transfers: false, closes: false, stakeAction: mode, moves: mode !== 'deactivate',
      ataExists: true, ataRent: 0, recordRent: 0, rentBack: 0, stakeOut: mode === 'withdraw' ? s.lamports : 0, receiverAta: null,
    });
  }
  return groups;
}

function headerIxs({ nonce, cuLimit, cuPrice, fee, feePayer }) {
  const ixs = [];
  if (nonce) ixs.push(SystemProgram.nonceAdvance({ noncePubkey: pk(nonce.pubkey), authorizedPubkey: pk(nonce.authority) }));
  ixs.push(ComputeBudgetProgram.setComputeUnitLimit({ units: cuLimit }));
  if (cuPrice > 0) ixs.push(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: cuPrice }));
  if (fee) ixs.push(SystemProgram.transfer({ fromPubkey: pk(feePayer), toPubkey: pk(fee.to), lamports: fee.lamports }));
  return ixs;
}

export function compileTx({ feePayer, blockhash, instructions }) {
  const msg = new TransactionMessage({ payerKey: pk(feePayer), recentBlockhash: blockhash, instructions }).compileToV0Message();
  return new VersionedTransaction(msg);
}

export function txSize(vtx) { return vtx.serialize().length; }

/**
 * Greedy packing of groups into transactions that fit the 1232-byte limit.
 * Returns an array of batches: [{ groupIdx: [..], fee: bool }]. The service fee goes into batch 0.
 */
export function packBatches({ groups, feePayer, authority, fee, useNonce }) {
  const fakeNonce = useNonce ? { pubkey: Keypair.generate().publicKey, authority: feePayer } : null;
  const batches = [];
  let cur = [];
  const fits = (idxs, withFee) => {
    const ixs = [...headerIxs({ nonce: fakeNonce, cuLimit: MAX_CU, cuPrice: 1, fee: withFee ? fee : null, feePayer }), ...idxs.flatMap(i => groups[i].ixs)];
    try { return txSize(compileTx({ feePayer, blockhash: DUMMY_BLOCKHASH, instructions: ixs })) <= (idxs.length > 1 ? MAX_TX_BYTES : MAX_TX_HARD); } catch { return false; }
  };
  for (let i = 0; i < groups.length; i++) {
    const withFee = batches.length === 0 && !!fee;
    if (fits([...cur, i], withFee)) { cur.push(i); continue; }
    if (cur.length === 0) throw new Error(`Item ${groups[i].item.mint || groups[i].item.address} needs too many accounts for one transaction`);
    batches.push({ groupIdx: cur, fee: withFee });
    cur = [i];
    if (!fits(cur, false)) throw new Error(`Item ${groups[i].item.mint || groups[i].item.address} needs too many accounts for one transaction`);
  }
  if (cur.length || (batches.length === 0 && fee)) batches.push({ groupIdx: cur, fee: batches.length === 0 && !!fee });
  return batches;
}

export function batchInstructions({ batch, groups, feePayer, fee, nonce, cuLimit, cuPrice }) {
  return [...headerIxs({ nonce, cuLimit, cuPrice, fee: batch.fee ? fee : null, feePayer }), ...batch.groupIdx.flatMap(i => groups[i].ixs)];
}

/** Simulate without signatures. replace=true swaps in a fresh blockhash (only for non-nonce txs). */
export async function simulate(connection, vtx, { replace = true } = {}) {
  const r = await connection.simulateTransaction(vtx, { sigVerify: false, replaceRecentBlockhash: replace, commitment: 'confirmed' });
  return { ok: !r.value.err, err: r.value.err, logs: r.value.logs || [], units: r.value.unitsConsumed || 0 };
}

export async function suggestPriorityFee(connection, accounts = []) {
  try {
    const fees = await connection.getRecentPrioritizationFees({ lockedWritableAccounts: accounts.slice(0, 10).map(pk) });
    const vals = fees.map(f => f.prioritizationFee).filter(v => v > 0).sort((a, b) => a - b);
    const p75 = vals.length ? vals[Math.floor(vals.length * 0.75)] : 0;
    return Math.min(Math.max(p75, 20_000), 1_000_000);
  } catch { return 50_000; }
}

/**
 * Full plan: groups -> batches -> simulate each with MAX_CU, then tighten compute limit.
 * Returns { batches: [{ instructions, cuLimit, sim }], totals }
 */
export async function planTransactions(connection, { groups, feePayer, authority, fee, useNonce, cuPrice }) {
  const batches = packBatches({ groups, feePayer, authority, fee, useNonce });
  const { blockhash } = await connection.getLatestBlockhash('confirmed');
  const out = [];
  for (const b of batches) {
    const ixs = batchInstructions({ batch: b, groups, feePayer, fee, nonce: null, cuLimit: MAX_CU, cuPrice });
    const sim = await simulate(connection, compileTx({ feePayer, blockhash, instructions: ixs }));
    // nonceAdvance costs ~150-300 CU; add generous headroom
    const cuLimit = sim.ok ? Math.min(MAX_CU, Math.ceil(sim.units * 1.25) + 3_000 + (useNonce ? 1_000 : 0)) : MAX_CU;
    out.push({ ...b, cuLimit, sim });
  }
  const signatures = 2;
  const baseFees = out.length * 5000 * signatures;
  const priority = out.reduce((s, b) => s + Math.ceil((b.cuLimit * cuPrice) / 1e6), 0);
  const ataRent = groups.reduce((s, g) => s + (g.transfers && !g.ataExists ? g.ataRent : 0) + (g.recordRent || 0), 0);
  const rentBack = groups.reduce((s, g) => s + g.rentBack, 0);
  const stakeOut = groups.reduce((s, g) => s + (g.stakeOut || 0), 0);
  const serviceFee = fee ? fee.lamports : 0;
  return { batches: out, totals: { baseFees, priority, ataRent, rentBack, stakeOut, serviceFee, txCount: out.length } };
}

export function finalTx({ batch, groups, feePayer, fee, nonce, blockhash, cuPrice }) {
  const instructions = batchInstructions({ batch, groups, feePayer, fee, nonce, cuLimit: batch.cuLimit, cuPrice });
  return compileTx({ feePayer, blockhash: nonce ? nonce.value : blockhash, instructions });
}

// ---------- durable nonce helpers (long signing window, e.g. mobile account switching) ----------

export async function nonceRent(connection) { return connection.getMinimumBalanceForRentExemption(NONCE_ACCOUNT_LENGTH); }

/** Returns { vtx, nonceKeypairs }. Ephemeral nonce keypairs only sign account creation; authority = feePayer. */
export function buildNonceSetupTx({ feePayer, count, rent, blockhash, cuPrice = 0 }) {
  const nonceKeypairs = Array.from({ length: count }, () => Keypair.generate());
  const ixs = [ComputeBudgetProgram.setComputeUnitLimit({ units: 10_000 * count + 5_000 })];
  if (cuPrice) ixs.push(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: cuPrice }));
  for (const kp of nonceKeypairs) {
    ixs.push(SystemProgram.createAccount({ fromPubkey: pk(feePayer), newAccountPubkey: kp.publicKey, lamports: rent, space: NONCE_ACCOUNT_LENGTH, programId: SystemProgram.programId }));
    ixs.push(SystemProgram.nonceInitialize({ noncePubkey: kp.publicKey, authorizedPubkey: pk(feePayer) }));
  }
  const vtx = compileTx({ feePayer, blockhash, instructions: ixs });
  vtx.sign(nonceKeypairs);
  return { vtx, nonceKeypairs };
}

export async function fetchNonces(connection, pubkeys) {
  const infos = await getMultiple(connection, pubkeys.map(pk));
  return infos.map((info, i) => {
    if (!info) throw new Error(`Nonce account ${pubkeys[i]} not found`);
    const n = NonceAccount.fromAccountData(info.data);
    return { pubkey: pk(pubkeys[i]).toBase58(), authority: n.authorizedPubkey.toBase58(), value: n.nonce, lamports: info.lamports };
  });
}

export function buildNonceCleanupTx({ feePayer, nonces, blockhash }) {
  const ixs = nonces.map(n => SystemProgram.nonceWithdraw({ noncePubkey: pk(n.pubkey), authorizedPubkey: pk(feePayer), toPubkey: pk(feePayer), lamports: n.lamports }));
  return compileTx({ feePayer, blockhash, instructions: ixs });
}

// ---------- signatures ----------

export function signerIndex(vtx, pubkey) {
  const keys = vtx.message.staticAccountKeys;
  const n = vtx.message.header.numRequiredSignatures;
  for (let i = 0; i < n; i++) if (keys[i].equals(pk(pubkey))) return i;
  return -1;
}
export function hasSigned(vtx, pubkey) {
  const i = signerIndex(vtx, pubkey);
  return i >= 0 && vtx.signatures[i].some(b => b !== 0);
}
export function requiredSigners(vtx) {
  return vtx.message.staticAccountKeys.slice(0, vtx.message.header.numRequiredSignatures).map(k => k.toBase58());
}
export function missingSigners(vtx) { return requiredSigners(vtx).filter(k => !hasSigned(vtx, k)); }

/**
 * Take the signature for `pubkey` from a wallet-returned transaction and put it into `target`.
 * Refuses if the wallet changed the message (any change would invalidate the other signer).
 */
export function mergeSignature(target, returned, pubkey) {
  const ret = returned instanceof VersionedTransaction ? returned : VersionedTransaction.deserialize(returned instanceof Uint8Array ? returned : returned.serialize());
  const a = target.message.serialize(), b = ret.message.serialize();
  if (a.length !== b.length || a.some((v, i) => v !== b[i])) throw new Error('The wallet modified the transaction while signing. Refusing to continue: the other signature would become invalid.');
  const i = signerIndex(ret, pubkey);
  if (i < 0) throw new Error('This wallet is not a signer of the transaction');
  const sig = ret.signatures[i];
  if (!ed25519.verify(sig, a, pk(pubkey).toBytes())) throw new Error('Wallet returned an invalid signature');
  target.addSignature(pk(pubkey), sig);
  return target;
}

// Instructions a wallet is allowed to ADD to the transaction while signing (anti-drainer guards). Phantom appends Lighthouse ones.
export const GUARD_PROGRAMS = new Set(['L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95']);
const sameBytes = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

/** Turn whatever a wallet returned into a VersionedTransaction (object, bytes, base64, {signedTransaction}...). */
export function toVtx(x) {
  if (x == null) throw new Error('The wallet returned nothing for the signature request.');
  if (x instanceof VersionedTransaction) return x;
  if (typeof x === 'string') { const b = /^[A-Za-z0-9+/=]+$/.test(x) && x.length > 100 ? Buffer.from(x, 'base64') : null; if (b) return VersionedTransaction.deserialize(b); throw new Error('The wallet returned an unexpected text answer.'); }
  if (x instanceof Uint8Array || Array.isArray(x)) return VersionedTransaction.deserialize(Uint8Array.from(x));
  if (x.signedTransaction) return toVtx(x.signedTransaction);
  if (x.transaction) return toVtx(x.transaction);
  if (typeof x.serialize === 'function') return VersionedTransaction.deserialize(x.serialize({ requireAllSignatures: false, verifySignatures: false }));
  throw new Error('The wallet returned an unknown answer type: ' + Object.prototype.toString.call(x));
}

const CB_ID = ComputeBudgetProgram.programId.toBase58();
const PROGRAM_NAMES = { L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95: 'Lighthouse guard', [CB_ID]: 'ComputeBudget' };
export const programName = (id) => PROGRAM_NAMES[id] || id.slice(0, 6) + '…';
const sameIx = (ix, o) => ix.programId.equals(o.programId) && sameBytes(ix.data, o.data) && ix.keys.length === o.keys.length &&
  ix.keys.every((k, j) => k.pubkey.equals(o.keys[j].pubkey) && k.isSigner === o.keys[j].isSigner && k.isWritable === o.keys[j].isWritable);

/** What a wallet changed: added/removed instructions by program, blockhash, compute budget. For the on-page debug log. */
export function describeChange(target, returned) {
  const ret = toVtx(returned);
  if (sameBytes(target.message.serialize(), ret.message.serialize())) return { same: true, text: 'message unchanged' };
  const A = TransactionMessage.decompile(target.message, { addressLookupTableAccounts: [] }), R = (() => { try { return TransactionMessage.decompile(ret.message, { addressLookupTableAccounts: [] }); } catch { return null; } })();
  if (!R) return { same: false, text: 'message changed (uses address lookup tables, cannot compare)' };
  const count = (l) => l.reduce((m, ix) => { const k = ix.programId.toBase58(); m[k] = (m[k] || 0) + 1; return m; }, {});
  const a = count(A.instructions), r = count(R.instructions), parts = [];
  for (const k of new Set([...Object.keys(a), ...Object.keys(r)])) { const d = (r[k] || 0) - (a[k] || 0); if (d) parts.push(`${d > 0 ? '+' : ''}${d} ${programName(k)}`); }
  const cbA = A.instructions.filter(ix => ix.programId.toBase58() === CB_ID), cbR = R.instructions.filter(ix => ix.programId.toBase58() === CB_ID);
  const cbChanged = cbA.length !== cbR.length || cbA.some((ix, i) => !sameIx(ix, cbR[i]));
  if (cbChanged && !parts.some(x => /ComputeBudget/.test(x))) parts.push('ComputeBudget values changed');
  if (A.recentBlockhash !== R.recentBlockhash) parts.push('blockhash replaced');
  if (!A.payerKey.equals(R.payerKey)) parts.push('FEE PAYER CHANGED');
  return { same: false, text: `wallet changed the message: ${parts.join(', ') || 'byte layout only'} (${A.instructions.length}→${R.instructions.length} instructions)` };
}

/**
 * Take the signature for `pubkey` from the wallet's answer. If the wallet only ADDED guard instructions (Phantom does this to a
 * transaction nobody has signed yet), the returned transaction becomes the new base: signatures made earlier by
 * OTHER keys are then invalid. `resign` (local keypairs, memory only) are used to refresh those.
 * flexible: every other signer can be re-signed locally (pasted compromised key), so we also accept the other edits Phantom
 * documents (priority fee / compute budget, refreshed blockhash) as long as all of OUR instructions are unchanged and in order,
 * the fee payer is the same and anything added comes from the Lighthouse guard or ComputeBudget programs.
 * Returns { tx, guarded }. Throws if anything else was changed.
 */
export function adoptSigned(target, returned, pubkey, { resign = [], flexible = false } = {}) {
  const ret = toVtx(returned);
  const a = target.message.serialize(), b = ret.message.serialize();
  let base = target, guarded = false;
  if (!sameBytes(a, b)) {
    if (target.message.addressTableLookups?.length || ret.message.addressTableLookups?.length) throw new Error('The wallet modified the transaction while signing (it added address lookup tables). Refusing to continue.');
    const A = TransactionMessage.decompile(target.message), R = TransactionMessage.decompile(ret.message);
    const extra = (id) => GUARD_PROGRAMS.has(id) || (flexible && id === CB_ID);
    const mine = A.instructions.filter(ix => !(flexible && ix.programId.toBase58() === CB_ID));
    const strip = R.instructions.filter(ix => !extra(ix.programId.toBase58()));
    const eq = A.payerKey.equals(R.payerKey) && (flexible || A.recentBlockhash === R.recentBlockhash) && strip.length === mine.length && strip.every((ix, i) => sameIx(ix, mine[i]));
    if (!eq) throw new Error(`The wallet modified the transaction while signing (${describeChange(target, ret).text}). Refusing to continue: the other signature would become invalid.`);
    // a durable-nonce transaction stays valid only while AdvanceNonce is the first instruction and the blockhash is the nonce
    const advIsFirst = (m) => m.instructions[0]?.programId.equals(SystemProgram.programId) && m.instructions[0].data.length >= 4 && new DataView(m.instructions[0].data.buffer, m.instructions[0].data.byteOffset).getUint32(0, true) === 4;
    if (advIsFirst(A) && A.recentBlockhash === R.recentBlockhash && !advIsFirst(R)) throw new Error('The wallet moved the durable-nonce instruction, which makes the transaction invalid. Use the private-key option (it signs with a fresh blockhash instead).');
    guarded = true;
    base = new VersionedTransaction(ret.message);
    // keep signatures that are still valid for the new message (none, unless identical), then re-apply the ones we can recreate
    for (const kp of resign) { try { base.sign([kp]); } catch {} }
    // an already-collected signature from a key we cannot recreate is now void
    const keys = target.message.staticAccountKeys.slice(0, target.message.header.numRequiredSignatures);
    const voided = keys.filter(k => !k.equals(pk(pubkey)) && hasSigned(target, k) && !resign.some(kp => kp.publicKey.equals(k)));
    if (voided.length) throw Object.assign(new Error('The wallet added its own safety instructions after another signature was made, which voids that signature. Use the private-key option for the compromised wallet (this page then signs right after Phantom, on exactly what Phantom returned).'), { voided: voided.map(k => k.toBase58()) });
  }
  const i = signerIndex(ret, pubkey);
  if (i < 0) throw new Error('This wallet is not a signer of the transaction');
  const sig = ret.signatures[i];
  if (!sig || !sig.some(x => x) || !ed25519.verify(sig, b, pk(pubkey).toBytes())) throw new Error('The wallet did not return a valid signature for this account.');
  base.addSignature(pk(pubkey), sig);
  return { tx: base, guarded };
}

/** Check every required signature of a transaction: [{ key, state: 'valid'|'missing'|'INVALID' }]. */
export function checkSignatures(vtx) {
  const msg = vtx.message.serialize();
  return requiredSigners(vtx).map((k, i) => {
    const s = vtx.signatures[i];
    if (!s || !s.some(x => x)) return { key: k, state: 'missing' };
    let ok = false; try { ok = ed25519.verify(s, msg, new PublicKey(k).toBytes()); } catch {}
    return { key: k, state: ok ? 'valid' : 'INVALID' };
  });
}

export const recentBlockhashOf = (vtx) => vtx.message.recentBlockhash;

export function signatureOf(vtx) {
  return encodeBase58(vtx.signatures[0]);
}

// tiny base58 (avoid extra deps)
const ALPH = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function encodeBase58(bytes) {
  let n = 0n; for (const b of bytes) n = n * 256n + BigInt(b);
  let s = ''; while (n > 0n) { s = ALPH[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b === 0) s = '1' + s; else break; }
  return s;
}

// ---------- sending ----------

/** Send a fully-signed tx, rebroadcast until confirmed / expired. */
export async function sendWithRetries(connection, vtx, { lastValidBlockHeight = null, timeoutMs = 90_000, onStatus = () => {} } = {}) {
  const raw = vtx.serialize();
  const sig = signatureOf(vtx);
  const start = Date.now();
  let preflightDone = false;
  while (Date.now() - start < timeoutMs) {
    try {
      await connection.sendRawTransaction(raw, { skipPreflight: preflightDone, maxRetries: 0, preflightCommitment: 'confirmed' });
      preflightDone = true;
    } catch (e) {
      const msg = String(e?.message || e);
      if (/already been processed/i.test(msg)) preflightDone = true;
      else if (!preflightDone) throw Object.assign(new Error(msg), { logs: e?.logs });
    }
    onStatus('sent', sig);
    for (let k = 0; k < 4; k++) {
      await new Promise(r => setTimeout(r, 1000));
      const st = (await connection.getSignatureStatuses([sig], { searchTransactionHistory: false })).value[0];
      if (st?.err) throw Object.assign(new Error('Transaction failed on-chain: ' + JSON.stringify(st.err)), { signature: sig });
      if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) { onStatus('confirmed', sig); return sig; }
    }
    if (lastValidBlockHeight) {
      const h = await connection.getBlockHeight('confirmed');
      if (h > lastValidBlockHeight) throw Object.assign(new Error('Blockhash expired before confirmation'), { signature: sig, expired: true });
    }
  }
  throw Object.assign(new Error('Timed out waiting for confirmation'), { signature: sig });
}

export function serializeTx(vtx) { return Buffer.from(vtx.serialize()).toString('base64'); }
export function deserializeTx(b64) { return VersionedTransaction.deserialize(Buffer.from(b64, 'base64')); }
