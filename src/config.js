// ============================================================================
//  RescueSOL — site configuration
//  Edit these values, then rebuild (npm run build) / push to redeploy.
// ============================================================================

// Wallet that receives the optional service fee (one transfer per recovery,
// paid by the SAFE fee-payer wallet, never by the compromised wallet).
// While this is an empty string the service fee is DISABLED: no fee
// instruction is added to any transaction and the UI shows "No service fee".
export const FEE_ADDRESS = 'ERGBWwNQy13vWLKoXMngXkS2KEYbHYKiAmX7WRGw8s8K';

// Service fee in lamports (1 SOL = 1_000_000_000 lamports). 5_000_000 = 0.005 SOL.
export const FEE_LAMPORTS = 5_000_000;

// Default RPC for mainnet. Keyless, allows browser (CORS) requests and supports
// getTokenAccountsByOwner for both the SPL Token and Token-2022 programs.
// (Tested Dec 2026 from a browser: api.mainnet-beta.solana.com answers 403 to
// browsers, publicnode blocks getTokenAccountsByOwner, Pocket excludes both token programs.)
export const DEFAULT_RPC = 'https://solana.twnodes.com';

// Automatic fallback chain used while the user has not set a custom RPC.
export const PUBLIC_FALLBACK_RPCS = [
  DEFAULT_RPC,                          // Trust Wallet public RPC (token queries OK)
  'https://solana-rpc.publicnode.com',  // other methods OK; blocks indexed token queries
  'https://solana.api.pocket.network',  // other methods OK; excludes both token programs from its index
];

// Explorer used for result links. `cluster` query is appended automatically
// when the RPC looks like devnet/testnet.
export const EXPLORER_TX = 'https://solscan.io/tx/';
export const EXPLORER_ACCOUNT = 'https://solscan.io/account/';

// Source code link shown in the footer.
export const REPO_URL = 'https://github.com/Sadit143/rescuesol';
