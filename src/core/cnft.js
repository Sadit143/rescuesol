// Compressed NFTs (Metaplex Bubblegum V1 and V2). Ownership lives in a Merkle tree, not in an account, so:
//  - detection needs a DAS (Digital Asset Standard) indexer: getAssetsByOwner / getAssetProof
//  - a transfer needs a Merkle proof for the leaf (fetched from the same indexer, trimmed by the tree's canopy)
//  - the compromised key signs as leaf owner; the safe wallet pays fees.
import { PublicKey, TransactionInstruction } from '@solana/web3.js';

export const BUBBLEGUM_ID = new PublicKey('BGUMAp9Gq7iTEuizy4pqaxsTyUCBK68MDfK752saRPUY');
const V1_PROGRAMS = { noop: new PublicKey('noopb9bkMVfRPU8AsbpTUg8AQkHtKwMYZiFUjNRtMmV'), compression: new PublicKey('cmtDvXumGCrqC1Age74AVPhSRVXJMd8PJS91L8KbNCK') };
const V2_PROGRAMS = { noop: new PublicKey('mnoopTCrg4p8ry25e4bcWA9XZjbNjMTfgYVGGEdRsf3'), compression: new PublicKey('mcmt6YrQEMKw8Mw43FmpRLmf7BqRnFMKmAcbxE3xkAW') };
const SYSTEM = new PublicKey('11111111111111111111111111111111');
const DISC_TRANSFER = Buffer.from([163, 52, 200, 231, 140, 3, 69, 186]);
const DISC_TRANSFER_V2 = Buffer.from([119, 40, 6, 235, 234, 221, 248, 49]);
const b58 = (s) => new PublicKey(s).toBytes();
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(Number(n)); return b; };
const treeConfigPda = (tree) => PublicKey.findProgramAddressSync([tree.toBuffer()], BUBBLEGUM_ID)[0];

// ---------------------------------------------------------------- DAS client
const TIMEOUT_MS = 45_000; // the free indexer is slow on wallets with many (spam) assets: ~12 s per 50
async function rpc(url, method, params) {
  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: ctl.signal, referrerPolicy: 'no-referrer' });
    const j = await r.json();
    if (j.error) throw Object.assign(new Error(j.error.message || 'DAS error'), { code: j.error.code });
    return j.result;
  } finally { clearTimeout(timer); }
}

/** DAS over one or more JSON-RPC endpoints. Helius-style endpoints take named params; the free Trust Wallet
 *  (twnodes) one takes positional params, so both shapes are tried per endpoint. */
export function makeDas(urls) {
  const list = [...new Set((Array.isArray(urls) ? urls : [urls]).filter(Boolean))];
  return {
    urls: list,
    async call(method, positional, named) {
      let last = null;
      for (let attempt = 0; attempt < 2; attempt++) { // one retry: the free endpoint sometimes drops a request under load
        if (attempt) await new Promise(r => setTimeout(r, 1200));
        for (const url of list) {
          const positionalFirst = /twnodes/.test(url);
          for (const params of positionalFirst ? [positional, named] : [named, positional]) {
            try { return await rpc(url, method, params); } catch (e) { last = e; if (e?.name === 'AbortError') break; }
          }
        }
      }
      throw last || new Error('No DAS endpoint available');
    },
  };
}

const PAGE = 100, MAX_PAGES = 10;
const imageOf = (a) => a?.content?.links?.image || a?.content?.files?.find(f => /image/.test(f.mime || ''))?.uri || a?.content?.files?.[0]?.uri || '';

export function parseCnft(a, owner) {
  const c = a.compression || {};
  if (!c.compressed || a.burnt) return null;
  const v2 = a.interface === 'MplBubblegumV2';
  const o = a.ownership || {};
  const blocked = o.frozen ? 'frozen' : o.non_transferable ? 'non-transferable' : (o.owner && o.owner !== owner) ? 'not-owner' : null;
  const col = (a.grouping || []).find(g => g.group_key === 'collection')?.group_value || null;
  return {
    kind: 'cnft', address: a.id, name: a.content?.metadata?.name || 'Compressed NFT', symbol: a.content?.metadata?.symbol || '', image: imageOf(a),
    version: v2 ? 'v2' : 'v1', tree: c.tree, leafId: c.leaf_id, dataHash: c.data_hash, creatorHash: c.creator_hash,
    assetDataHash: c.asset_data_hash || null, flags: c.flags ?? null, collection: col, delegate: o.delegate || null,
    canTransfer: !blocked, blocker: blocked,
  };
}

/** -> { cnfts, unavailable, truncated, why } */
export async function scanCnfts(das, owner) {
  const out = []; let truncated = false, why = '';
  for (let page = 1; page <= MAX_PAGES; page++) {
    let res;
    try { res = await das.call('getAssetsByOwner', [owner, null, PAGE, page, null, null], { ownerAddress: owner, page, limit: PAGE }); }
    catch (e) {
      why = String(e?.message || e).slice(0, 120);
      if (page === 1) return { cnfts: [], unavailable: true, truncated: false, why };
      truncated = true; break; // keep what was found so far and say the list is incomplete
    }
    const items = res?.items || [];
    for (const a of items) { const c = parseCnft(a, owner); if (c) out.push(c); }
    if (items.length < PAGE) break;
    if (page === MAX_PAGES) truncated = true;
  }
  return { cnfts: out, unavailable: false, truncated, why };
}

// ---------------------------------------------------------------- tree canopy
/** Canopy depth from a concurrent-merkle-tree account: nodes cached on-chain, so the proof sent in the tx is shorter. */
export function canopyDepthOf(data) {
  if (!data || data.length < 56) return 0;
  const maxBuffer = data.readUInt32LE(2), maxDepth = data.readUInt32LE(6);
  const treeSize = 24 + maxBuffer * (40 + 32 * maxDepth) + 32 * maxDepth + 40;
  const canopyBytes = data.length - 56 - treeSize;
  if (canopyBytes <= 0) return 0;
  return Math.max(0, Math.round(Math.log2(canopyBytes / 32 + 2)) - 1);
}

// ---------------------------------------------------------------- instructions
export function transferInstruction({ cnft, proof, owner, newOwner, payer }) {
  const tree = new PublicKey(cnft.tree), me = new PublicKey(owner), to = new PublicKey(newOwner);
  const delegate = cnft.delegate ? new PublicKey(cnft.delegate) : me;
  const meta = (pubkey, isSigner = false, isWritable = false) => ({ pubkey, isSigner, isWritable });
  const proofKeys = proof.proof.map(p => meta(new PublicKey(p)));
  const root = Buffer.from(b58(proof.root)), dataHash = Buffer.from(b58(cnft.dataHash)), creatorHash = Buffer.from(b58(cnft.creatorHash));
  if (cnft.version === 'v2') {
    const optional = (buf) => (buf ? Buffer.concat([Buffer.from([1]), buf]) : Buffer.from([0]));
    const assetData = cnft.assetDataHash ? Buffer.from(b58(cnft.assetDataHash)) : null;
    const flags = cnft.flags == null ? Buffer.from([0]) : Buffer.from([1, cnft.flags & 0xff]);
    const data = Buffer.concat([DISC_TRANSFER_V2, root, dataHash, creatorHash, optional(assetData), flags, u64(cnft.leafId), u32(cnft.leafId)]);
    const keys = [
      meta(treeConfigPda(tree), false, true), meta(new PublicKey(payer), true, true), meta(me, true, false), meta(me), meta(delegate), meta(to),
      meta(tree, false, true), meta(cnft.collection ? new PublicKey(cnft.collection) : BUBBLEGUM_ID),
      meta(V2_PROGRAMS.noop), meta(V2_PROGRAMS.compression), meta(SYSTEM), ...proofKeys,
    ];
    return new TransactionInstruction({ programId: BUBBLEGUM_ID, keys, data });
  }
  const data = Buffer.concat([DISC_TRANSFER, root, dataHash, creatorHash, u64(cnft.leafId), u32(cnft.leafId)]);
  const keys = [
    meta(treeConfigPda(tree)), meta(me, true, false), meta(delegate), meta(to), meta(tree, false, true),
    meta(V1_PROGRAMS.noop), meta(V1_PROGRAMS.compression), meta(SYSTEM), ...proofKeys,
  ];
  return new TransactionInstruction({ programId: BUBBLEGUM_ID, keys, data });
}

/** One group per selected cNFT. Proofs are fetched now; the tree's change-log tolerates slightly stale roots. */
export async function buildCnftGroups(connection, { scan, receiver, owner, payer, select = null, das }) {
  const sel = (scan.cnfts || []).filter(c => c.canTransfer && (select ? select.has(c.address) : true));
  if (!sel.length) return [];
  if (!das) throw new Error('No DAS endpoint for compressed NFT proofs');
  const canopy = new Map();
  for (const tree of new Set(sel.map(c => c.tree))) {
    const info = await connection.getAccountInfo(new PublicKey(tree), 'confirmed').catch(() => null);
    canopy.set(tree, canopyDepthOf(info?.data));
  }
  const groups = []; let next = 0;
  const worker = async () => {
    while (next < sel.length) {
      const c = sel[next++];
      const p = await das.call('getAssetProof', [c.address], { id: c.address });
      if (!p?.proof || !p.root) throw new Error(`No proof for compressed NFT ${c.address}`);
      const trimmed = { root: p.root, proof: p.proof.slice(0, Math.max(0, p.proof.length - (canopy.get(c.tree) || 0))) };
      const ix = transferInstruction({ cnft: c, proof: trimmed, owner, newOwner: receiver, payer });
      groups.push({ order: sel.indexOf(c), item: { kind: 'cnft', address: c.address, mint: '', isNft: true, name: c.name, symbol: '', uiAmount: '1' },
        ixs: [ix], transfers: false, closes: false, cnftTransfer: true, moves: true, ataExists: true, ataRent: 0, recordRent: 0, rentBack: 0, receiverAta: null });
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, sel.length) }, worker));
  return groups.sort((a, b) => a.order - b.order);
}
