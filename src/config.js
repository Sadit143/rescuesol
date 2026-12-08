// ============================================================================
//  RescueSOL — site configuration
//  Edit these values, then rebuild (npm run build) / push to redeploy.
// ============================================================================

// Wallet that receives the optional service fee (one transfer per recovery,
// paid by the SAFE fee-payer wallet, never by the compromised wallet).
// While this is an empty string the service fee is DISABLED: no fee
// instruction is added to any transaction and the UI shows "No service fee".
export const FEE_ADDRESS = '';

// Service fee in lamports (1 SOL = 1_000_000_000 lamports). 5_000_000 = 0.005 SOL.
export const FEE_LAMPORTS = 5_000_000;

// Default RPC endpoint. Users can paste their own (e.g. Helius, Triton, QuickNode)
// in Settings; the public endpoint is heavily rate-limited.
export const DEFAULT_RPC = 'https://api.mainnet-beta.solana.com';

// Explorer used for result links. `cluster` query is appended automatically
// when the RPC looks like devnet/testnet.
export const EXPLORER_TX = 'https://solscan.io/tx/';
export const EXPLORER_ACCOUNT = 'https://solscan.io/account/';

// Source code link shown in the footer.
export const REPO_URL = 'https://github.com/Sadit143/rescuesol';
