// Test-only helpers: create regular NFTs and Metaplex programmable NFTs (pNFTs) on a local validator
// that has the Token Metadata (and optionally Auth Rules) programs loaded.
import { createUmi } from '@metaplex-foundation/umi-bundle-defaults';
import { createSignerFromKeypair, generateSigner, signerIdentity, percentAmount, some, none } from '@metaplex-foundation/umi';
import { fromWeb3JsKeypair, fromWeb3JsPublicKey, toWeb3JsPublicKey } from '@metaplex-foundation/umi-web3js-adapters';
import { mplTokenMetadata, createV1, mintV1, TokenStandard } from '@metaplex-foundation/mpl-token-metadata';
import { base58 } from '@metaplex-foundation/umi/serializers';

export function makeUmi(rpc, payerKeypair) {
  const umi = createUmi(rpc, { commitment: 'confirmed' }).use(mplTokenMetadata());
  const signer = createSignerFromKeypair(umi, fromWeb3JsKeypair(payerKeypair));
  umi.use(signerIdentity(signer));
  return { umi, signer };
}

/** Create + mint 1 NFT to `owner` (web3.js PublicKey). standard: 'nft' | 'pnft'. Returns web3.js mint PublicKey. */
export async function createNft(umi, { owner, name, uri, standard = 'nft', ruleSet = null }) {
  const mint = generateSigner(umi);
  const ts = standard === 'pnft' ? TokenStandard.ProgrammableNonFungible : TokenStandard.NonFungible;
  await createV1(umi, {
    mint, name, uri, sellerFeeBasisPoints: percentAmount(5), tokenStandard: ts,
    ruleSet: ruleSet ? some(fromWeb3JsPublicKey(ruleSet)) : none(),
  }).sendAndConfirm(umi);
  await mintV1(umi, { mint: mint.publicKey, tokenOwner: fromWeb3JsPublicKey(owner), amount: 1, tokenStandard: ts }).sendAndConfirm(umi);
  return toWeb3JsPublicKey(mint.publicKey);
}

// ---- Auth Rules (needs mpl-token-auth-rules program loaded on the validator) ----
import { createOrUpdateV1 as createRuleSetV1, findRuleSetPda, mplTokenAuthRules, passV2, programOwnedV2 } from '@metaplex-foundation/mpl-token-auth-rules';
export { passV2, programOwnedV2 };
/** Create a rule set owned by the umi identity. operations: { 'Transfer:Owner': rule, ... }. Returns web3.js PublicKey of the PDA. */
export async function createRuleSet(umi, name, operations) {
  umi.use(mplTokenAuthRules());
  const pda = findRuleSetPda(umi, { owner: umi.identity.publicKey, name });
  await createRuleSetV1(umi, { ruleSetRevision: some({ libVersion: 2, name, owner: umi.identity.publicKey, operations }), ruleSetPda: pda }).sendAndConfirm(umi);
  return toWeb3JsPublicKey(pda[0]);
}
