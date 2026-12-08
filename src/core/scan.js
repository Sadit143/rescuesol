// Read-only inspection of a (possibly compromised) wallet.
import { PublicKey, SystemProgram, NonceAccount, LAMPORTS_PER_SOL } from '@solana/web3.js';
import {
  TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, NATIVE_MINT,
  unpackAccount, unpackMint, getTransferFeeConfig, getTransferFeeAmount,
  getTransferHook, getExtensionTypes, ExtensionType, getPermanentDelegate,
  getExtensionData, getAccountLenForMint,
} from '@solana/spl-token';
import { unpack as unpackTokenMetadata } from '@solana/spl-token-metadata';

export const METADATA_PROGRAM_ID = new PublicKey('metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s');
export const NONCE_ACCOUNT_LENGTH = 80;

const KNOWN = {
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: { symbol: 'USDC', name: 'USD Coin' },
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: { symbol: 'USDT', name: 'Tether USD' },
  So11111111111111111111111111111111111111112: { symbol: 'wSOL', name: 'Wrapped SOL' },
  '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo': { symbol: 'PYUSD', name: 'PayPal USD' },
};

export function isValidAddress(s) {
  try { new PublicKey(String(s).trim()); return String(s).trim().length >= 32; } catch { return false; }
}
export function isOnCurve(s) {
  try { return PublicKey.isOnCurve(new PublicKey(String(s).trim()).toBytes()); } catch { return false; }
}

function chunk(arr, n) { const out = []; for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n)); return out; }

// chunks of 10: some free public RPCs reject larger getMultipleAccounts requests
export async function getMultiple(connection, keys) {
  const res = [];
  for (const c of chunk(keys, 10)) res.push(...(await connection.getMultipleAccountsInfo(c, 'confirmed')));
  return res;
}

function readBorshString(buf, off) {
  const len = buf.readUInt32LE(off);
  const s = buf.slice(off + 4, off + 4 + len).toString('utf8').replace(/\0/g, '').trim();
  return [s, off + 4 + len];
}

// Token Metadata TokenStandard enum
export const TS = { NonFungible: 0, FungibleAsset: 1, Fungible: 2, NonFungibleEdition: 3, ProgrammableNonFungible: 4, ProgrammableNonFungibleEdition: 5 };
export const TOKEN_RECORD_SIZE = 80;

/** Parse the Metaplex Metadata account (defensively: older/truncated accounts just yield fewer fields). */
function parseMetaplex(data) {
  try {
    let off = 1 + 32 + 32;
    let name, symbol, uri;
    [name, off] = readBorshString(data, off);
    [symbol, off] = readBorshString(data, off);
    [uri, off] = readBorshString(data, off);
    const out = { name, symbol, uri, tokenStandard: null, collection: null, ruleSet: null };
    try {
      off += 2; // seller_fee_basis_points
      if (data[off++] === 1) { const n = data.readUInt32LE(off); off += 4 + n * (32 + 1 + 1); } // creators
      off += 2; // primary_sale_happened, is_mutable
      if (data[off++] === 1) off += 1; // edition_nonce
      if (data[off++] === 1) out.tokenStandard = data[off++]; // token_standard
      if (data[off++] === 1) { off += 1; out.collection = new PublicKey(data.slice(off, off + 32)).toBase58(); off += 32; } // collection
      if (data[off++] === 1) off += 1 + 8 + 8; // uses
      if (data[off++] === 1) { data[off++]; off += 8; } // collection_details (V1 u64 / V2 padding[8])
      if (data[off++] === 1) { // programmable_config
        const v = data[off++];
        if (v === 0 && data[off++] === 1) out.ruleSet = new PublicKey(data.slice(off, off + 32)).toBase58();
      }
    } catch { /* keep what we have */ }
    return out;
  } catch { return null; }
}

export function metadataPda(mint) {
  return PublicKey.findProgramAddressSync([Buffer.from('metadata'), METADATA_PROGRAM_ID.toBuffer(), mint.toBuffer()], METADATA_PROGRAM_ID)[0];
}
export function editionPda(mint) {
  return PublicKey.findProgramAddressSync([Buffer.from('metadata'), METADATA_PROGRAM_ID.toBuffer(), mint.toBuffer(), Buffer.from('edition')], METADATA_PROGRAM_ID)[0];
}
export function tokenRecordPda(mint, token) {
  return PublicKey.findProgramAddressSync([Buffer.from('metadata'), METADATA_PROGRAM_ID.toBuffer(), mint.toBuffer(), Buffer.from('token_record'), token.toBuffer()], METADATA_PROGRAM_ID)[0];
}

/** Classify the wallet's own system account. */
export function classifyWallet(info) {
  if (!info) return { kind: 'empty', lamports: 0, owner: SystemProgram.programId.toBase58(), dataLen: 0 };
  const owner = info.owner.toBase58();
  const base = { lamports: info.lamports, owner, dataLen: info.data.length, executable: info.executable };
  if (info.owner.equals(SystemProgram.programId)) {
    if (info.data.length === 0) return { kind: 'normal', ...base };
    if (info.data.length === NONCE_ACCOUNT_LENGTH) {
      let nonceAuthority = null;
      try { nonceAuthority = NonceAccount.fromAccountData(info.data).authorizedPubkey.toBase58(); } catch {}
      return { kind: 'nonce', nonceAuthority, ...base };
    }
    return { kind: 'system-data', ...base };
  }
  return { kind: 'reassigned', ...base };
}

/**
 * Scan a wallet. Returns { address, wallet, items, solRecoverable }
 * items: one per token account with a `status` and `actions` the builder can do.
 */
export async function scanWallet(connection, address, { onProgress = () => {}, maxHistory = 200, extraMints = [] } = {}) {
  const owner = new PublicKey(address);
  const info = await connection.getAccountInfo(owner, 'confirmed');
  const wallet = classifyWallet(info);
  const solDirectlyRecoverable = wallet.kind === 'normal'; // only then can the owner key move SOL

  const tokenAccounts = [];
  let partial = false, partialWhy = '';
  try {
    const failed = [];
    for (const programId of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
      try {
        let res;
        for (let attempt = 0; ; attempt++) { // one retry: mobile networks drop requests now and then
          try { res = await connection.getTokenAccountsByOwner(owner, { programId }, 'confirmed'); break; }
          catch (e) { if (attempt >= 1) throw e; await new Promise(r => setTimeout(r, 700)); }
        }
        for (const { pubkey, account } of res.value) {
          try { tokenAccounts.push({ programId, acc: unpackAccount(pubkey, account, programId), lamports: account.lamports }); }
          catch (e) { /* not a token account */ }
        }
      } catch (e) { failed.push(e); }
    }
    if (failed.length) throw failed[0];
  } catch (e) {
    // Keyless public RPCs often block this indexed query. Fall back to discovery via history + known mints.
    if (!/blocked|forbidden|403|429|personal token|too many|api key|excluded|All RPC|fetch|network|timeout|abort|load failed|Internal|502|503|504/i.test(String(e?.message || e))) throw e;
    partial = true; partialWhy = connection.rescueDiag?.() || String(e?.message || e).slice(0, 120);
    const seen = new Set(tokenAccounts.map(t => t.acc.address.toBase58()));
    for (const t of await discoverTokenAccounts(connection, owner, onProgress, maxHistory)) if (!seen.has(t.acc.address.toBase58())) tokenAccounts.push(t);
  }

  // Tokens the user named by mint address (works on every RPC: only plain account reads are needed)
  if (extraMints.length) {
    const seen = new Set(tokenAccounts.map(t => t.acc.address.toBase58()));
    for (const t of await accountsForMints(connection, owner, extraMints)) if (!seen.has(t.acc.address.toBase58())) tokenAccounts.push(t);
  }

  const mintKeys = [...new Map(tokenAccounts.map(t => [t.acc.mint.toBase58(), t.acc.mint])).values()];
  const mintInfos = await getMultiple(connection, mintKeys);
  const mints = new Map();
  mintKeys.forEach((k, i) => {
    const mi = mintInfos[i];
    if (!mi) return;
    try { mints.set(k.toBase58(), { info: mi, mint: unpackMint(k, mi, mi.owner) }); } catch {}
  });

  const metaKeys = mintKeys.map(metadataPda);
  const metaInfos = await getMultiple(connection, metaKeys);
  const metas = new Map();
  mintKeys.forEach((k, i) => { if (metaInfos[i]) { const m = parseMetaplex(metaInfos[i].data); if (m) metas.set(k.toBase58(), m); } });

  // Programmable NFTs: read each token record (state: 0 unlocked, 1 locked, 2 listed)
  const pnftAccs = tokenAccounts.filter(({ acc }) => { const m = metas.get(acc.mint.toBase58()); return m && (m.tokenStandard === TS.ProgrammableNonFungible || m.tokenStandard === TS.ProgrammableNonFungibleEdition); });
  const recKeys = pnftAccs.map(({ acc }) => tokenRecordPda(acc.mint, acc.address));
  const recInfos = recKeys.length ? await getMultiple(connection, recKeys) : [];
  const records = new Map();
  pnftAccs.forEach(({ acc }, i) => { const info = recInfos[i]; records.set(acc.address.toBase58(), info ? { pda: recKeys[i], state: info.data[2] } : { pda: recKeys[i], state: null }); });

  const epochInfo = await connection.getEpochInfo('confirmed').catch(() => ({ epoch: 0 }));

  const items = tokenAccounts.map(({ programId, acc, lamports }) => {
    const mintStr = acc.mint.toBase58();
    const m = mints.get(mintStr);
    const mint = m?.mint;
    const decimals = mint?.decimals ?? 0;
    const is2022 = programId.equals(TOKEN_2022_PROGRAM_ID);
    const exts = (is2022 && mint) ? getExtensionTypes(mint.tlvData) : [];
    let meta = metas.get(mintStr) || null;
    if (!meta && is2022 && mint) { try { const tm = unpackTokenMetadataSafe(mint); if (tm) meta = tm; } catch {} }
    const known = KNOWN[mintStr];
    const ts = meta?.tokenStandard ?? null;
    const isPnft = ts === TS.ProgrammableNonFungible || ts === TS.ProgrammableNonFungibleEdition;
    const isNft = isPnft || (!!mint && decimals === 0 && mint.supply === 1n) || ts === TS.NonFungible || ts === TS.NonFungibleEdition;
    const rec = isPnft ? records.get(acc.address.toBase58()) : null;
    const symbol = known?.symbol || meta?.symbol || '';
    const name = known?.name || meta?.name || (isNft ? 'NFT' : 'Unknown token');

    const transferFee = mint ? getTransferFeeConfig(mint) : null;
    let feeBps = 0, maxFee = 0n;
    if (transferFee) {
      const f = BigInt(epochInfo.epoch) >= transferFee.newerTransferFee.epoch ? transferFee.newerTransferFee : transferFee.olderTransferFee;
      feeBps = f.transferFeeBasisPoints; maxFee = f.maximumFee;
    }
    const withheld = is2022 ? (getTransferFeeAmount(acc)?.withheldAmount ?? 0n) : 0n;
    const hook = mint ? getTransferHook(mint) : null;
    const hasHook = !!hook && !hook.programId.equals(PublicKey.default);
    const nonTransferable = exts.includes(ExtensionType.NonTransferable);
    const permanentDelegate = mint ? getPermanentDelegate(mint)?.delegate?.toBase58() : null;

    const warnings = [];
    const blockers = [];
    if (!mint) blockers.push('mint-missing');
    // pNFT token accounts are always frozen by the Metadata program: moved with the Metadata Transfer instruction instead
    if (acc.isFrozen && !isPnft) blockers.push('frozen');
    if (isPnft && rec && rec.state !== 0) blockers.push(rec.state == null ? 'pnft-no-record' : 'pnft-locked');
    if (isPnft && meta?.ruleSet) warnings.push('rule-set');
    if (nonTransferable && acc.amount > 0n) blockers.push('non-transferable');
    if (acc.delegate && acc.delegatedAmount > 0n) warnings.push('delegate');
    if (permanentDelegate) warnings.push('permanent-delegate');
    if (hasHook) warnings.push('transfer-hook');
    if (feeBps > 0) warnings.push('transfer-fee');

    const closeAuthOk = !acc.closeAuthority || acc.closeAuthority.equals(owner);
    if (!closeAuthOk) warnings.push('close-authority');
    const isNative = acc.isNative || acc.mint.equals(NATIVE_MINT);

    let estFee = 0n;
    if (feeBps > 0 && acc.amount > 0n) { estFee = (acc.amount * BigInt(feeBps) + 9999n) / 10000n; if (estFee > maxFee) estFee = maxFee; }

    const canTransfer = blockers.length === 0 && acc.amount > 0n && !isNative;
    const canTransferEarly = canTransfer;
    // closing needs zero balance after transfer, no withheld fees, close authority = owner, not frozen
    const canClose = (!acc.isFrozen || (isPnft && canTransferEarly)) && closeAuthOk && withheld === 0n && (isNative || acc.amount === 0n || canTransfer);

    return {
      address: acc.address.toBase58(), mint: mintStr, programId: programId.toBase58(), is2022,
      amount: acc.amount, decimals, uiAmount: formatUnits(acc.amount, decimals),
      symbol, name, isNft, isPnft, isNative, frozen: acc.isFrozen, uri: meta?.uri || '', collection: meta?.collection || null, image: null,
      pnft: isPnft ? { ruleSet: meta?.ruleSet || null, tokenRecord: rec?.pda.toBase58() || null, tokenRecordState: rec?.state ?? null } : null,
      delegate: acc.delegate?.toBase58() || null, delegatedAmount: acc.delegatedAmount,
      closeAuthority: acc.closeAuthority?.toBase58() || null,
      lamports, withheld, feeBps, estFee, hasHook, nonTransferable, permanentDelegate,
      extensions: exts.map(e => ExtensionType[e]),
      accountLenForReceiver: mint ? getAccountLenForMint(mint) : 165,
      canTransfer, canClose, warnings, blockers,
    };
  });

  items.sort((a, b) => Number(b.canTransfer) - Number(a.canTransfer) || (b.amount > a.amount ? 1 : -1));
  const rentInTokenAccounts = items.filter(i => i.canClose).reduce((s, i) => s + i.lamports, 0);
  return { address: owner.toBase58(), wallet, solDirectlyRecoverable, items, rentInTokenAccounts, partial, scannedAt: Date.now(), partialWhy, extraMints };
}

function unpackTokenMetadataSafe(mint) {
  const data = getExtensionData(ExtensionType.TokenMetadata, mint.tlvData);
  if (!data || !data.length) return null;
  const tm = unpackTokenMetadata(data);
  return { name: (tm.name || '').trim(), symbol: (tm.symbol || '').trim(), uri: tm.uri };
}

export function formatUnits(amount, decimals) {
  const a = BigInt(amount);
  if (decimals === 0) return a.toString();
  const base = 10n ** BigInt(decimals);
  const whole = a / base; let frac = (a % base).toString().padStart(decimals, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole.toString();
}
export const sol = (lamports) => (Number(lamports) / LAMPORTS_PER_SOL).toLocaleString('en-US', { maximumFractionDigits: 9 });

// ---- keyless fallback discovery -------------------------------------------------------------
// Every token account a wallet owns was (almost always) created in a transaction that references
// the wallet (ATA creation lists the owner). We read recent history and collect token accounts whose
// owner is this wallet, plus the ATAs of well-known mints, then load their current state.
const POPULAR_MINTS = Object.keys(KNOWN).concat([
  'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', // BONK
  'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', // JUP
  'mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So', // mSOL
  'J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn', // jitoSOL
  '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs', // ETH (Wormhole)
  'PAWSxhjTyNJELywYiYTxCN857utnYmWXu7Q59Vgn6ZQ', // PAWS
  'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm', // WIF
  'HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3', // PYTH
  '4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R', // RAY
]);

/** Token accounts of `owner` for the given mint addresses (associated token accounts, Token and Token-2022). */
export async function accountsForMints(connection, owner, mints) {
  const { getAssociatedTokenAddressSync } = await import('@solana/spl-token');
  const keys = []; for (const m of mints) { try { keys.push(new PublicKey(m)); } catch {} }
  if (!keys.length) return [];
  const minfo = await getMultiple(connection, keys);
  const cand = [];
  keys.forEach((k, i) => {
    const pid = minfo[i]?.owner;
    if (!pid || !(pid.equals(TOKEN_PROGRAM_ID) || pid.equals(TOKEN_2022_PROGRAM_ID))) return;
    cand.push({ pid, addr: getAssociatedTokenAddressSync(k, owner, true, pid) });
  });
  const infos = await getMultiple(connection, cand.map(c => c.addr));
  const out = [];
  infos.forEach((info, i) => {
    if (!info) return;
    try { const acc = unpackAccount(cand[i].addr, info, cand[i].pid); if (acc.owner.equals(owner)) out.push({ programId: cand[i].pid, acc, lamports: info.lamports }); } catch {}
  });
  return out;
}

async function discoverTokenAccounts(connection, owner, onProgress, maxHistory) {
  const { getAssociatedTokenAddressSync } = await import('@solana/spl-token');
  const cand = new Map(); // address -> programId (or null)
  for (const m of POPULAR_MINTS) for (const pid of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
    try { cand.set(getAssociatedTokenAddressSync(new PublicKey(m), owner, true, pid).toBase58(), null); } catch {}
  }
  let before; const sigs = [];
  while (sigs.length < maxHistory) {
    const page = await connection.getSignaturesForAddress(owner, { before, limit: Math.min(1000, maxHistory - sigs.length) }, 'confirmed');
    if (!page.length) break;
    sigs.push(...page.map(p => p.signature)); before = page[page.length - 1].signature;
    if (page.length < 1000) break;
  }
  const me = owner.toBase58();
  let done = 0;
  const worker = async (list) => {
    for (const sig of list) {
      try {
        const tx = await connection.getParsedTransaction(sig, { maxSupportedTransactionVersion: 0, commitment: 'confirmed' });
        const keys = tx?.transaction?.message?.accountKeys?.map(k => (k.pubkey || k).toString()) || [];
        for (const b of [...(tx?.meta?.preTokenBalances || []), ...(tx?.meta?.postTokenBalances || [])]) {
          if (b.owner === me && keys[b.accountIndex]) cand.set(keys[b.accountIndex], b.programId || null);
        }
      } catch {}
      onProgress(++done, sigs.length);
    }
  };
  const lanes = 4; const parts = Array.from({ length: lanes }, (_, i) => sigs.filter((_, k) => k % lanes === i));
  await Promise.all(parts.map(worker));
  const addrs = [...cand.keys()].map(a => new PublicKey(a));
  const infos = await getMultiple(connection, addrs);
  const out = [];
  infos.forEach((info, i) => {
    if (!info) return;
    const pid = info.owner;
    if (!pid.equals(TOKEN_PROGRAM_ID) && !pid.equals(TOKEN_2022_PROGRAM_ID)) return;
    try { const acc = unpackAccount(addrs[i], info, pid); if (acc.owner.equals(owner)) out.push({ programId: pid, acc, lamports: info.lamports }); } catch {}
  });
  return out;
}
