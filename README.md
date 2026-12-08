# RescueSOL

**Move tokens and NFTs out of a compromised Solana wallet, with fees paid by a separate safe wallet.**

Live site: https://sadit143.github.io/rescuesol/

> 🔒 RescueSOL **never** asks for a seed phrase or private key. Anyone who does is a scammer.

## The problem

A common Solana drainer makes you sign a hidden `SystemProgram::Assign` instruction, which changes the
owner of your wallet's system account from the System Program to the attacker's program. Another
variant turns the wallet into a durable-nonce account controlled by the attacker. After that:

* the wallet **cannot pay transaction fees** (fee payers must be System-owned accounts without data), so
  you "can't send anything";
* the **SOL held directly in the wallet is lost**: only the new owner program can debit it. No tool,
  including this one, can get it back;
* but your **SPL / Token-2022 token accounts are separate accounts** whose authority is still your key.

## How RescueSOL works

1. **Scan** (read-only): reads the wallet's account owner (System Program / reassigned / 80-byte nonce),
   SOL balance and every SPL Token and Token-2022 account, including NFTs, delegate, close authority,
   frozen state and Token-2022 extensions (transfer fee, transfer hook, non-transferable, permanent
   delegate).
2. **Receiver**: a safe address (validated, must differ from the compromised wallet).
3. **Funding**: you connect a **safe** wallet (Phantom, Solflare or Backpack). It is the fee payer and
   pays the network fees, the rent for the receiver's token accounts and the optional service fee.
   No custodial "funding wallet" is generated.
4. **Approve**: RescueSOL builds the transactions:
   * `ComputeBudget` limit (from simulation) and priority fee,
   * `createAssociatedTokenAccountIdempotent` for the receiver,
   * `transferChecked` for every token (Token and Token-2022; transfer hooks resolved; transfer-fee mints
     supported — the receiver gets the amount minus the mint's fee),
   * optional `closeAccount` for emptied token accounts with the rent sent to the receiver
     (wrapped SOL is unwrapped this way),
   * one optional service-fee `SystemProgram::transfer` from the safe wallet (see Configuration),
   * packed into as many transactions as needed (≤ 1232 bytes each).

   Every transaction is **simulated before you sign**, and the results are shown.
   Two signatures are needed: the safe wallet (fee payer) and the compromised wallet (token authority).
   They can be given in either order, from two different wallets on desktop, or **from one wallet app on
   a phone by switching accounts**. The partially-signed transactions are kept in memory and in
   `sessionStorage`, so an account switch or even a page reload in the wallet's in-app browser does not
   lose the first signature. Account switches are detected (`accountChanged` + polling).
   Before a returned signature is accepted, RescueSOL checks the wallet did not modify the message
   and verifies the ed25519 signature.
5. **Result**: Solscan links for each transaction.

### Long signing window (durable nonces)

A normal blockhash expires after ~60–90 seconds, which is often not enough to switch accounts on a phone.
With *Long signing window* enabled (default), the safe wallet first creates one temporary durable-nonce
account per recovery transaction (authority = safe wallet). The recovery transactions use those nonces
instead of a blockhash, so there is no time limit. Afterwards, *Refund deposit* withdraws the nonce
accounts' rent back to the safe wallet. The temporary nonce keypairs only sign their own creation; they
have no authority afterwards and are discarded.

## Configuration

Everything is in [`src/config.js`](src/config.js):

| Constant | Meaning |
|---|---|
| `FEE_ADDRESS` | Wallet that receives the service fee. **Empty string = service fee disabled** (no fee instruction, UI shows "None"). |
| `FEE_USD` | Fee per recovery session in US dollars (default `1`), paid in SOL; converted with a live SOL/USD price (median of Jupiter, Coinbase, CoinGecko, Kraken, Binance) when the plan is built. |
| `FEE_FALLBACK_LAMPORTS` | Fixed fee used (and disclosed in the UI) only when no price feed answers (default `17_000_000` = 0.017 SOL). |
| `DEFAULT_RPC` | Default RPC (`https://api.mainnet-beta.solana.com`). Users can paste their own RPC (e.g. Helius) under ⚙︎ RPC. |
| `PUBLIC_FALLBACK_RPCS` | Keyless endpoints tried in order, per RPC method, while no custom RPC is set. |

### About RPCs

Keyless public RPCs are restrictive from a browser: `api.mainnet-beta.solana.com` answers **403** to
browser requests, and `solana-rpc.publicnode.com` blocks `getTokenAccountsByOwner` and limits
`getMultipleAccounts` to 10 keys. RescueSOL fails over between them automatically and, when the token
index is blocked, runs a **free-RPC discovery mode** (token accounts found from the wallet's last 200
transactions plus ATAs of popular mints), clearly flagged in the UI as possibly incomplete. For a
complete scan, paste your own RPC URL (a free Helius key works) under ⚙︎ RPC.

When enabled, the fee is shown in the cost table and on the first transaction, and the user must tick
a confirmation box before signing.

## Security

* No seed phrase / private key input anywhere.
* Static site, no backend, no analytics, no trackers, no remote scripts: all dependencies are pinned and
  bundled with Vite. A strict Content-Security-Policy is set (`script-src 'self'`).
* All on-chain strings (token names) are HTML-escaped.

## Develop & test

```bash
npm ci
npm run dev          # local dev server
npm run build        # static files in dist/

# end-to-end test of the transaction builder against a real validator
solana-test-validator --reset &      # or RPC=https://api.devnet.solana.com (needs airdrops to work)
npm run test:e2e

# NFT / programmable-NFT test + UI test need a validator with the Metaplex programs loaded:
#   solana program dump -u mainnet-beta metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s mpl_token_metadata.so
#   solana program dump -u mainnet-beta auth9SigNpDKz4sJJ1DfCTuZrZNSAgh9sFD3rboVmgg mpl_token_auth_rules.so
#   solana-test-validator --reset --rpc-port 8999 --bpf-program metaqbxx... mpl_token_metadata.so --bpf-program auth9Sig... mpl_token_auth_rules.so
RPC=http://127.0.0.1:8999 npm run test:nft

# UI test (headless Chrome + mock wallet that switches accounts and reloads mid-flow)
npm run build && npx vite preview --port 4173 --host 127.0.0.1 &
RPC=http://127.0.0.1:8999 npm run test:ui
```

`test/e2e.mjs` creates a wallet with SPL tokens, a Token-2022 token with a transfer fee, an NFT, an empty
token account, a wrapped-SOL account and a frozen account, sets an attacker delegate, then **reassigns
the wallet to the Memo program**, proves it can no longer pay fees, and recovers everything with a
separate fee payer (two-pass signing, durable nonces, 3 batched transactions, nonce refund). A second
wallet is turned into an attacker-controlled nonce account and recovered in the reverse signing order
with a recent blockhash. `test/ui-local.mjs` drives the real UI in headless Chrome with a mock
single-app wallet that switches accounts and reloads mid-flow.

## Limitations

* SOL held directly in a reassigned / attacker-nonce wallet cannot be recovered (by anyone).
* NFTs: regular NFTs move as plain tokens; Metaplex programmable NFTs (pNFTs) move with the Token Metadata
  `Transfer` instruction (tested on a local validator, including a pNFT with an authorization rule set).
  A pNFT that is locked/listed on a marketplace, or whose rule set refuses the transfer (the simulation
  shows this before anything is signed), cannot be moved. Compressed NFTs and Metaplex Core assets are not supported.
* Not supported: other frozen token accounts, staked SOL, DeFi positions, Token-2022 confidential transfers.
* Free-RPC discovery mode can miss token accounts that never appeared in the last 200 transactions
  (e.g. airdropped spam created with `InitializeAccount3`). Use your own RPC for a complete scan.
* If the attacker still has the key or a delegate on a token, they can move it first. Act quickly.
* Wallets may show "Failed to simulate" for the compromised account; this is expected.

## License

MIT · by Sazid
