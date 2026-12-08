// Test helper: V1 compressed-NFT trees on a local validator plus a mock DAS built from the leaves we mint.
import { Connection, PublicKey } from '@solana/web3.js';
import { createUmi } from '@metaplex-foundation/umi-bundle-defaults';
import { createSignerFromKeypair, generateSigner, signerIdentity, publicKey as umiPk, none } from '@metaplex-foundation/umi';
import { fromWeb3JsKeypair, fromWeb3JsPublicKey, toWeb3JsPublicKey } from '@metaplex-foundation/umi-web3js-adapters';
import { mplBubblegum, createTree, mintV1, parseLeafFromMintV1Transaction, hashLeaf, getMerkleProofAtIndex, getMerkleRoot } from '@metaplex-foundation/mpl-bubblegum';
import bs58 from 'bs58';

export function cnftEnv(rpc, payerKp) {
  const c = new Connection(rpc, 'confirmed');
  const umi = createUmi(rpc, { commitment: 'confirmed' }).use(mplBubblegum());
  umi.use(signerIdentity(createSignerFromKeypair(umi, fromWeb3JsKeypair(payerKp))));
  const trees = new Map(), assets = [], ownerOf = new Map();
  const mdOf = (name) => ({ name, uri: 'https://example.invalid/' + name, sellerFeeBasisPoints: 500, collection: none(), creators: [] });
  const env = {
    trees, assets, ownerOf,
    async makeTree(depth = 14, buffer = 64, canopy = 0) {
      const tree = generateSigner(umi);
      await (await createTree(umi, { merkleTree: tree, maxDepth: depth, maxBufferSize: buffer, canopyDepth: canopy })).sendAndConfirm(umi);
      trees.set(tree.publicKey.toString(), { depth, leaves: [], pk: tree.publicKey });
      return tree.publicKey;
    },
    async mint(treePk, owner, name) {
      const t = trees.get(treePk.toString()); const index = t.leaves.length; const metadata = mdOf(name);
      const r = await mintV1(umi, { leafOwner: fromWeb3JsPublicKey(owner), merkleTree: treePk, metadata }).sendAndConfirm(umi);
      const leaf = await parseLeafFromMintV1Transaction(umi, r.signature);
      t.leaves.push(hashLeaf(umi, { merkleTree: treePk, owner: fromWeb3JsPublicKey(owner), leafIndex: index, metadata }));
      const asset = { id: leaf.id.toString(), interface: 'V1_NFT', content: { metadata: { name, symbol: 'T' }, links: { image: 'https://nft.test/c.svg' } },
        compression: { compressed: true, tree: treePk.toString(), leaf_id: index, data_hash: bs58.encode(leaf.dataHash), creator_hash: bs58.encode(leaf.creatorHash) },
        ownership: { owner: owner.toBase58(), delegate: null, frozen: false }, grouping: [], burnt: false };
      assets.push(asset); ownerOf.set(asset.id, owner.toBase58());
      return asset;
    },
    handle(method, params) {
      const pos = Array.isArray(params) ? params : null;
      if (method === 'getAssetsByOwner') { const o = pos ? pos[0] : params.ownerAddress; return { items: assets.filter(a => ownerOf.get(a.id) === o) }; }
      if (method === 'getAssetProof') {
        const id = pos ? pos[0] : params.id; const a = assets.find(x => x.id === id); const t = trees.get(a.compression.tree); const lv = t.leaves.map(l => umiPk(l));
        return { root: getMerkleRoot(lv, t.depth).toString(), proof: getMerkleProofAtIndex(lv, t.depth, a.compression.leaf_id).map(p => p.toString()), tree_id: a.compression.tree };
      }
      throw new Error('Method not found');
    },
    /** Merkle root we expect on-chain once `movedIds` belong to `newOwner` (web3.js PublicKey). */
    expectedRoot(treePk, movedIds, newOwner) {
      const t = trees.get(treePk.toString());
      const leaves = t.leaves.map((l, i) => {
        const a = assets.find(x => x.compression.tree === treePk.toString() && x.compression.leaf_id === i);
        return movedIds.has(a.id) ? hashLeaf(umi, { merkleTree: treePk, owner: fromWeb3JsPublicKey(newOwner), leafIndex: i, metadata: mdOf(a.content.metadata.name) }) : l;
      });
      return getMerkleRoot(leaves.map(l => umiPk(l)), t.depth).toString();
    },
    async rootOn(treePk) {
      const d = (await c.getAccountInfo(toWeb3JsPublicKey(treePk), 'confirmed')).data; const depth = d.readUInt32LE(6);
      const active = Number(d.readBigUInt64LE(56 + 8)); const off = 56 + 24 + active * (32 + 32 * depth + 8);
      return bs58.encode(d.subarray(off, off + 32));
    },
  };
  return env;
}
