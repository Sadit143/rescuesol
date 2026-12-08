// Requires a local validator with the Bubblegum + account-compression (+ noop) programs loaded (V1 and V2):
//   see /workspace/rescuesol-testprograms/start-validator.sh (programs dumped from mainnet with `solana program dump`).
// Run: RPC=http://127.0.0.1:8999 npm run test:cnft
// A mock DAS indexer (built from the leaves we mint) stands in for the real one; the transfers are real on-chain.
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey } from '@solana/web3.js';
import { createUmi } from '@metaplex-foundation/umi-bundle-defaults';
import { createSignerFromKeypair, generateSigner, signerIdentity, publicKey as umiPk, none } from '@metaplex-foundation/umi';
import { fromWeb3JsKeypair, fromWeb3JsPublicKey, toWeb3JsPublicKey } from '@metaplex-foundation/umi-web3js-adapters';
import { mplBubblegum, createTree, createTreeV2, mintV1, mintV2, transfer, transferV2, parseLeafFromMintV1Transaction, parseLeafFromMintV2Transaction,
  hashLeaf, hashLeafV2, getMerkleProofAtIndex, getMerkleRoot, getAssetWithProof } from '@metaplex-foundation/mpl-bubblegum';
import { recoverAll } from './helpers/recover.mjs';
import { FEE_ADDRESS, FEE_LAMPORTS } from '../src/config.js';
import { canopyDepthOf, transferInstruction, parseCnft } from '../src/core/cnft.js';
import bs58 from 'bs58';

const RPC = process.env.RPC || 'http://127.0.0.1:8999';
const c = new Connection(RPC, 'confirmed');
const FEE = { to: new PublicKey(FEE_ADDRESS).toBase58(), lamports: FEE_LAMPORTS };
const checks = {};
const log = (...a) => console.log(...a);
const fund = async (kp, sol) => c.confirmTransaction(await c.requestAirdrop(kp.publicKey, sol * LAMPORTS_PER_SOL));
const b58 = (u8) => bs58.encode(u8);

const issuer = Keypair.generate(), safe = Keypair.generate(), receiver = Keypair.generate(), victim = Keypair.generate(), stranger = Keypair.generate();
await Promise.all([issuer, safe, victim].map(k => fund(k, 20)));
const umi = createUmi(RPC, { commitment: 'confirmed' }).use(mplBubblegum());
umi.use(signerIdentity(createSignerFromKeypair(umi, fromWeb3JsKeypair(issuer))));
const feeBefore = await c.getBalance(new PublicKey(FEE_ADDRESS));

// ---- mock DAS: per tree we keep the leaf hashes; assets are described like a real DAS response
const trees = new Map(); // tree -> { depth, leaves:[Uint8Array], v2 }
const assets = [];       // DAS asset objects
const ownerOf = new Map();
async function makeTree({ depth, buffer, canopy, v2 }) {
  const tree = generateSigner(umi);
  const b = await (v2 ? createTreeV2 : createTree)(umi, { merkleTree: tree, maxDepth: depth, maxBufferSize: buffer, canopyDepth: canopy, ...(v2 ? {} : {}) });
  await b.sendAndConfirm(umi);
  trees.set(tree.publicKey.toString(), { depth, leaves: [], v2, pk: tree.publicKey });
  return tree.publicKey;
}
async function mint(treePk, owner, name) {
  const t = trees.get(treePk.toString());
  const metadata = { name, uri: 'https://example.invalid/' + name, sellerFeeBasisPoints: 500, collection: none(), creators: [] };
  const index = t.leaves.length;
  const ownerU = fromWeb3JsPublicKey(owner);
  let sig, leaf, hashes;
  if (t.v2) {
    const r = await mintV2(umi, { leafOwner: ownerU, merkleTree: treePk, metadata: { name, uri: metadata.uri, sellerFeeBasisPoints: 500, collection: none(), creators: [] } }).sendAndConfirm(umi);
    leaf = await parseLeafFromMintV2Transaction(umi, r.signature);
    t.leaves.push(hashLeafV2(umi, { merkleTree: treePk, owner: ownerU, leafIndex: index, metadata: { name, uri: metadata.uri, sellerFeeBasisPoints: 500, collection: none(), creators: [] } }));
  } else {
    const r = await mintV1(umi, { leafOwner: ownerU, merkleTree: treePk, metadata }).sendAndConfirm(umi);
    leaf = await parseLeafFromMintV1Transaction(umi, r.signature);
    t.leaves.push(hashLeaf(umi, { merkleTree: treePk, owner: ownerU, leafIndex: index, metadata }));
  }
  const asset = {
    id: leaf.id.toString(), interface: t.v2 ? 'MplBubblegumV2' : 'V1_NFT',
    content: { metadata: { name, symbol: 'T' }, links: { image: 'https://example.invalid/i.png' } },
    compression: { compressed: true, tree: treePk.toString(), leaf_id: index, data_hash: b58(leaf.dataHash), creator_hash: b58(leaf.creatorHash),
      ...(t.v2 ? { asset_data_hash: b58(leaf.assetDataHash), flags: leaf.flags } : {}) },
    ownership: { owner: owner.toBase58(), delegate: null, frozen: false }, grouping: [], burnt: false,
  };
  assets.push(asset); ownerOf.set(asset.id, owner.toBase58());
  return asset;
}
const das = {
  async call(method, positional, named) {
    if (method === 'getAssetsByOwner') {
      const o = positional[0];
      return { items: assets.filter(a => ownerOf.get(a.id) === o), total: 0 };
    }
    if (method === 'getAssetProof') {
      const a = assets.find(x => x.id === positional[0]); const t = trees.get(a.compression.tree);
      const proof = getMerkleProofAtIndex(t.leaves.map(l => umiPk(l)), t.depth, a.compression.leaf_id).map(p => p.toString());
      return { root: getMerkleRoot(t.leaves.map(l => umiPk(l)), t.depth).toString(), proof, node_index: 0, leaf: '', tree_id: a.compression.tree };
    }
    throw new Error('unsupported');
  },
};

// ---- trees: no canopy (proof = 5 nodes), with canopy 3 (depth 6 -> proof 3 nodes), V2 tree
const t1 = await makeTree({ depth: 14, buffer: 64, canopy: 0, v2: false });
const t2 = await makeTree({ depth: 14, buffer: 64, canopy: 8, v2: false });
let t3 = null;
try { t3 = await makeTree({ depth: 14, buffer: 64, canopy: 0, v2: true }); } catch (e) { log('V2 tree creation failed:', e.message?.slice(0, 200)); }

const info2 = await c.getAccountInfo(toWeb3JsPublicKey(t2));
checks.canopy_depth_parsed = canopyDepthOf(info2.data) === 8 && canopyDepthOf((await c.getAccountInfo(toWeb3JsPublicKey(t1))).data) === 0;

const a1 = await mint(t1, victim.publicKey, 'V1 plain');
const a2 = await mint(t1, victim.publicKey, 'V1 second');
const a3 = await mint(t2, victim.publicKey, 'V1 canopy');
const aForeign = await mint(t1, stranger.publicKey, 'Foreign');
const a4 = await mint(t2, victim.publicKey, 'V1 canopy two');
let v2a = null;
if (t3) { v2a = await mint(t3, victim.publicKey, 'V2 one'); }
log('minted', assets.length, 'cNFTs; V2:', !!v2a);

// ---- byte-compare my V1 transfer instruction vs the SDK
{
  const cn = parseCnft(a1, victim.publicKey.toBase58());
  const t = trees.get(t1.toString());
  const proof = { root: getMerkleRoot(t.leaves.map(l => umiPk(l)), 14).toString(), proof: getMerkleProofAtIndex(t.leaves.map(l => umiPk(l)), 14, 0).map(p => p.toString()) };
  const mine = transferInstruction({ cnft: cn, proof, owner: victim.publicKey.toBase58(), newOwner: receiver.publicKey.toBase58(), payer: safe.publicKey.toBase58() });
  const sdk = transfer(umi, {
    leafOwner: createSignerFromKeypair(umi, fromWeb3JsKeypair(victim)), leafDelegate: umiPk(victim.publicKey.toBase58()), newLeafOwner: umiPk(receiver.publicKey.toBase58()), merkleTree: t1, root: new PublicKey(proof.root).toBytes(),
    dataHash: new PublicKey(cn.dataHash).toBytes(), creatorHash: new PublicKey(cn.creatorHash).toBytes(), nonce: 0, index: 0,
    proof: proof.proof.map(p => umiPk(p)),
  }).getInstructions()[0];
  checks.v1_instruction_matches_sdk = Buffer.from(sdk.data).equals(mine.data) && sdk.keys.length === mine.keys.length &&
    sdk.keys.every((k, i) => k.pubkey.toString() === mine.keys[i].pubkey.toBase58() && k.isSigner === mine.keys[i].isSigner && k.isWritable === mine.keys[i].isWritable);
}

// ---- byte-compare my V2 transfer instruction vs the SDK
if (v2a) {
  const cn = parseCnft(v2a, victim.publicKey.toBase58());
  const t = trees.get(t3.toString()); const lv = t.leaves.map(l => umiPk(l));
  const proof = { root: getMerkleRoot(lv, 14).toString(), proof: getMerkleProofAtIndex(lv, 14, 0).map(p => p.toString()) };
  const mine = transferInstruction({ cnft: cn, proof, owner: victim.publicKey.toBase58(), newOwner: receiver.publicKey.toBase58(), payer: safe.publicKey.toBase58() });
  const sdk = transferV2(umi, {
    authority: createSignerFromKeypair(umi, fromWeb3JsKeypair(victim)), payer: createSignerFromKeypair(umi, fromWeb3JsKeypair(safe)),
    leafOwner: umiPk(victim.publicKey.toBase58()), leafDelegate: umiPk(victim.publicKey.toBase58()), newLeafOwner: umiPk(receiver.publicKey.toBase58()), merkleTree: t3, root: new PublicKey(proof.root).toBytes(),
    dataHash: new PublicKey(cn.dataHash).toBytes(), creatorHash: new PublicKey(cn.creatorHash).toBytes(), assetDataHash: cn.assetDataHash ? new PublicKey(cn.assetDataHash).toBytes() : undefined,
    flags: cn.flags ?? undefined, nonce: 0, index: 0, proof: proof.proof.map(p => umiPk(p)),
  }).getInstructions()[0];
  const same = Buffer.from(sdk.data).equals(mine.data) && sdk.keys.length === mine.keys.length &&
    sdk.keys.every((k, i) => k.pubkey.toString() === mine.keys[i].pubkey.toBase58() && k.isSigner === mine.keys[i].isSigner && k.isWritable === mine.keys[i].isWritable);
  if (!same) { log('SDK keys', sdk.keys.map(k => k.pubkey.toString().slice(0, 6) + (k.isSigner ? 's' : '') + (k.isWritable ? 'w' : ''))); log('MINE keys', mine.keys.map(k => k.pubkey.toBase58().slice(0, 6) + (k.isSigner ? 's' : '') + (k.isWritable ? 'w' : ''))); log(Buffer.from(sdk.data).toString('hex').slice(0, 120)); log(mine.data.toString('hex').slice(0, 120)); }
  checks.v2_instruction_matches_sdk = same;
}

// ---- full recovery
const sizeBefore = trees.get(t1.toString()).leaves.length;
const r = await recoverAll(c, { victim, safe, receiver, fee: FEE, das, log });
log('scan cnfts:', r.scan.cnfts.map(x => `${x.name}:${x.version}`).join(', '));
checks.scan_finds_only_victim_cnfts = r.scan.cnfts.length === (v2a ? 5 : 4) && !r.scan.cnfts.some(x => x.address === aForeign.id) && !r.scan.cnftsUnavailable;
checks.canopy_trims_proof = (() => {
  const g = r.groups.find(g => g.item.address === a3.id); const g1 = r.groups.find(g => g.item.address === a1.id);
  return g && g1 && g.ixs[0].keys.length === 8 + 6 && g1.ixs[0].keys.length === 8 + 14;
})();

// verify the on-chain trees: expected leaves are the old ones with the victim's replaced by receiver-owned ones
async function expectedRoot(treePk, depth, moved) {
  const t = trees.get(treePk.toString());
  const leaves = t.leaves.map((l, i) => {
    const a = assets.find(x => x.compression.tree === treePk.toString() && x.compression.leaf_id === i);
    if (!moved.has(a.id)) return l;
    const newOwner = fromWeb3JsPublicKey(receiver.publicKey);
    const md = { name: a.content.metadata.name, uri: 'https://example.invalid/' + a.content.metadata.name, sellerFeeBasisPoints: 500, collection: none(), creators: [] };
    return t.v2 ? hashLeafV2(umi, { merkleTree: treePk, owner: newOwner, leafIndex: i, metadata: md }) : hashLeaf(umi, { merkleTree: treePk, owner: newOwner, leafIndex: i, metadata: md });
  });
  return getMerkleRoot(leaves.map(l => umiPk(l)), depth).toString();
}
const rootOn = async (tp) => { // current root = change_logs[active_index].root (header 56, then seq u64, active u64, buffer u64)
  const d = (await c.getAccountInfo(toWeb3JsPublicKey(tp), 'confirmed')).data; const depth = d.readUInt32LE(6);
  const active = Number(d.readBigUInt64LE(56 + 8)); const off = 56 + 24 + active * (32 + 32 * depth + 8);
  return d.subarray(off, off + 32);
};
const movedV = new Set(r.scan.cnfts.map(x => x.address));
checks.tree1_victim_leaves_now_receiver_foreign_untouched = b58(await rootOn(t1)) === await expectedRoot(t1, 14, new Set([a1.id, a2.id]));
checks.tree2_with_canopy_moved = b58(await rootOn(t2)) === await expectedRoot(t2, 14, new Set([a3.id, a4.id]));
if (t3) checks.v2_tree_moved = b58(await rootOn(t3)) === await expectedRoot(t3, 14, new Set([v2a.id]));
const feeAfter = await c.getBalance(new PublicKey(FEE_ADDRESS));
checks.fee_charged_once = feeAfter - feeBefore === FEE_LAMPORTS;

// a second run: nothing to move for cNFTs of this victim once DAS reflects new owners
for (const a of assets) if (movedV.has(a.id)) ownerOf.set(a.id, receiver.publicKey.toBase58());
const again = await (await import('../src/core/scan.js')).scanWallet(c, victim.publicKey.toBase58(), { das });
checks.rescan_no_cnfts = again.cnfts.length === 0;

// DAS unavailable -> flagged, not crash
const bad = { async call() { throw new Error('Method not found'); } };
const sc = await (await import('../src/core/scan.js')).scanWallet(c, victim.publicKey.toBase58(), { das: bad });
checks.das_unavailable_flagged = sc.cnftsUnavailable === true && sc.cnfts.length === 0;

console.log(checks);
const bad2 = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k);
if (bad2.length) { console.error('FAILED:', bad2.join(', ')); process.exit(1); }
console.log('ALL CNFT CHECKS PASSED');
