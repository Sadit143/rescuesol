// Pure unit test of the overview/recommendation logic (no network).
import { buildOverview } from '../src/core/overview.js';
const w = (kind, lamports = 0) => ({ kind, lamports, owner: 'x', nonceAuthority: 'y' });
const tok = (o = {}) => ({ address: 'T' + Math.random(), isNft: false, canTransfer: true, canClose: true, blockers: [], warnings: [], symbol: 'AAA', ...o });
const ids = (o) => o.actions.map(a => a.id);
const checks = {};
let o = buildOverview({ wallet: w('reassigned', 185_000_000), items: [tok(), tok(), tok({ isNft: true, name: 'N' }), tok({ isNft: true, isPnft: true, name: 'P', canTransfer: false, canClose: false, blockers: ['pnft-locked'] })], stakes: [
  { address: 'S1', lamports: 2_000_000_000n, state: 'active', defaultMode: 'authorize', can: { withdraw: false } },
  { address: 'S2', lamports: 1_000_000_000n, state: 'inactive', defaultMode: 'withdraw', can: { withdraw: true } },
  { address: 'S3', lamports: 1_000_000_000n, state: 'deactivating', defaultMode: null, can: { withdraw: false } }],
  domains: [{ address: 'D1', name: 'a.sol', canTransfer: true }, { address: 'D2', name: 'b.sol', canTransfer: false, blocker: 'class' }], rentInTokenAccounts: 6_000_000, partial: true, domainsPartial: true });
checks.counts = o.counts.tokens === 2 && o.counts.nfts === 2 && o.counts.pnfts === 1 && o.counts.stakes === 3 && o.counts.domains === 2 && o.counts.movable === 2 + 1 + 2 + 1;
checks.stake_sums = o.stakeLamports === 4_000_000_000 && o.stakeWithdrawable === 1_000_000_000;
checks.stuck_sol = o.stuckLamports === 185_000_000 && ids(o).includes('stuckSol') && o.actions.find(a => a.id === 'stuckSol').level === 'urgent';
checks.blocked_list = o.blocked.length === 3 && o.blocked.some(b => b.type === 'domain') && o.blocked.some(b => b.reasons.includes('pnft-locked')) && o.blocked.some(b => b.type === 'stake' && b.reasons[0] === 'cooling');
checks.action_order = ids(o).indexOf('moveNow') === 0 && ids(o).includes('stakeActive') && ids(o).includes('stakeCooling') && ids(o).includes('stakeWithdraw') && ids(o).includes('scanPartial') && ids(o).includes('domainsPartial') && ids(o).at(-1) === 'notCovered' && ids(o).includes('fee');
o = buildOverview({ wallet: w('normal', 5_000_000), items: [], stakes: [], domains: [], rentInTokenAccounts: 0 });
checks.empty_normal = o.counts.found === 0 && ids(o).includes('nothingFound') && ids(o).includes('normalSol') && !ids(o).includes('moveNow') && !ids(o).includes('fee') && o.stuckLamports === 0;
o = buildOverview({ wallet: w('nonce', 1_000_000), items: [tok({ warnings: ['permanent-delegate', 'transfer-fee'] })], stakes: [], domains: [], rentInTokenAccounts: 2000 });
checks.nonce_and_warnings = o.stuckLamports === 1_000_000 && ids(o).includes('permDelegate') && ids(o).includes('transferFee') && o.actions.find(a => a.id === 'stuckSol').params.kind === 'nonce';
o = buildOverview({ wallet: w('reassigned', 0), items: [], stakes: [], domains: [], cnfts: Array.from({ length: 25 }, (_, i) => ({ address: 'C' + i, name: 'c', canTransfer: true })).concat([{ address: 'CF', name: 'f', canTransfer: false, blocker: 'frozen' }]), cnftsTruncated: true, cnftsUnavailable: false, rentInTokenAccounts: 0 });
checks.cnfts = o.counts.cnfts === 26 && o.counts.cnftsMovable === 25 && o.counts.movable === 25 && ids(o).includes('cnftMany') && ids(o).includes('cnftTruncated') && o.blocked.some(b => b.type === 'cnft' && b.reasons[0] === 'frozen') && !ids(o).includes('nothingFound');
o = buildOverview({ wallet: w('normal', 0), items: [], stakes: [], domains: [], cnfts: [], cnftsUnavailable: true, rentInTokenAccounts: 0 });
checks.cnft_unavailable = ids(o).includes('cnftUnavailable') && !ids(o).includes('cnftMany');
o = buildOverview({ wallet: { ...w('nonce', 500_000_000), nonceRecoverable: true }, items: [], stakes: [], domains: [], nonces: [{ address: 'N0', lamports: 500_000_000, canTransfer: true, isSelf: true }, { address: 'N1', lamports: 100_000_000, canTransfer: true }, { address: 'N2', lamports: 1, canTransfer: false, blocker: 'nonce-attacker' }], rentInTokenAccounts: 0 });
checks.nonce_own = o.stuckLamports === 0 && !ids(o).includes('stuckSol') && !ids(o).includes('nonceAttacker') && ids(o).includes('nonceMove') && o.nonceLamports === 600_000_000 && o.counts.noncesMovable === 2 && o.counts.movable === 2 && o.blocked.some(b => b.type === 'nonce');
o = buildOverview({ wallet: { ...w('nonce', 300_000_000), nonceRecoverable: false, nonceAuthority: 'ATT' }, items: [tok()], stakes: [], domains: [], nonces: [{ address: 'N0', lamports: 300_000_000, canTransfer: false, isSelf: true, blocker: 'nonce-attacker' }], noncesUnavailable: true, rentInTokenAccounts: 0 });
checks.nonce_attacker = o.stuckLamports === 300_000_000 && ids(o).includes('nonceAttacker') && o.actions.find(a => a.id === 'nonceAttacker').params.auth === 'ATT' && ids(o).includes('nonceUnavailable') && !ids(o).includes('nonceMove');
o = buildOverview({ wallet: w('normal', 0), items: [], stakes: [], domains: [], rentInTokenAccounts: 0, defi: {
  jup: [{ address: 'E1', amount: 5_000_000n, canWithdraw: true, partials: [{ address: 'P1', amount: 1_000_000n, canWithdraw: true }], isMaxLock: false }, { address: 'E2', amount: 1n, canWithdraw: false, partials: [], isMaxLock: true }],
  positions: [{ protocol: 'orca-whirlpool', name: 'Orca Whirlpool', mint: 'M', movable: true }], explain: [{ protocol: 'kamino-lend', name: 'Kamino Lend', address: 'K1' }], unavailable: true } });
checks.defi = o.counts.jupMovable === 2 && o.counts.jupStakes === 2 && o.counts.positionNfts === 1 && o.counts.movable === 2 && ids(o).includes('jupMove') && ids(o).includes('jupLocked') && ids(o).includes('defiNft') && ids(o).includes('defiExplain') && ids(o).includes('defiUnavailable') && o.actions.find(a => a.id === 'jupMove').params.amount === 6 && o.blocked.some(b => b.type === 'jup' && b.reasons[0] === 'jup-maxlock') && o.blocked.some(b => b.type === 'defi');
console.log(checks);
const bad = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k);
console.log(bad.length ? 'FAILED: ' + bad.join(', ') : 'ALL OVERVIEW CHECKS PASSED');
process.exit(bad.length ? 1 : 0);
