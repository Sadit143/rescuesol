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

async function getMultiple(connection, keys) {
  const res = [];
  for (const c of chunk(keys, 100)) res.push(...(await connection.getMultipleAccountsInfo(c, 'confirmed')));
  return res;
}

function readBorshString(buf, off) {
  const len = buf.readUInt32LE(off);
  const s = buf.slice(off + 4, off + 4 + len).toString('utf8').replace(/\0/g, '').trim();
  return [s, off + 4 + len];
}

function parseMetaplex(data) {
  try {
    let off = 1 + 32 + 32;
    let name, symbol, uri;
    [name, off] = readBorshString(data, off);
    [symbol, off] = readBorshString(data, off);
    [uri, off] = readBorshString(data, off);
    return { name, symbol, uri };
  } catch { return null; }
}

export function metadataPda(mint) {
  return PublicKey.findProgramAddressSync([Buffer.from('metadata'), METADATA_PROGRAM_ID.toBuffer(), mint.toBuffer()], METADATA_PROGRAM_ID)[0];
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
export async function scanWallet(connection, address) {
  const owner = new PublicKey(address);
  const info = await connection.getAccountInfo(owner, 'confirmed');
  const wallet = classifyWallet(info);
  const solDirectlyRecoverable = wallet.kind === 'normal'; // only then can the owner key move SOL

  const tokenAccounts = [];
  for (const programId of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
    const res = await connection.getTokenAccountsByOwner(owner, { programId }, 'confirmed');
    for (const { pubkey, account } of res.value) {
      try { tokenAccounts.push({ programId, acc: unpackAccount(pubkey, account, programId), lamports: account.lamports }); }
      catch (e) { /* not a token account */ }
    }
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
    const isNft = !!mint && decimals === 0 && mint.supply === 1n;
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
    if (acc.isFrozen) blockers.push('frozen');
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
    // closing needs zero balance after transfer, no withheld fees, close authority = owner, not frozen
    const canClose = !acc.isFrozen && closeAuthOk && withheld === 0n && (isNative || acc.amount === 0n || canTransfer);

    return {
      address: acc.address.toBase58(), mint: mintStr, programId: programId.toBase58(), is2022,
      amount: acc.amount, decimals, uiAmount: formatUnits(acc.amount, decimals),
      symbol, name, isNft, isNative, frozen: acc.isFrozen,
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
  return { address: owner.toBase58(), wallet, solDirectlyRecoverable, items, rentInTokenAccounts, scannedAt: Date.now() };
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
