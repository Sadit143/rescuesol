// Pure summary of a scan: what was found, what is stuck and why, and what to do next (no DOM, no network).
const movableItem = (i) => i.canTransfer || i.canClose;

export function buildOverview(scan) {
  const w = scan.wallet, items = scan.items || [], stakes = scan.stakes || [], domains = scan.domains || [], cnfts = scan.cnfts || [], nonces = scan.nonces || [], defi = scan.defi || { jup: [], positions: [], explain: [] };
  const jupOk = defi.jup.flatMap(e => [...(e.canWithdraw ? [{ address: e.address, amount: e.amount }] : []), ...e.partials.filter(p => p.canWithdraw).map(p => ({ address: p.address, amount: p.amount }))]);
  const toks = items.filter(i => !i.isNft), nfts = items.filter(i => i.isNft);
  const counts = {
    tokens: toks.length, tokensMovable: toks.filter(movableItem).length,
    nfts: nfts.length, pnfts: nfts.filter(i => i.isPnft).length, nftsMovable: nfts.filter(movableItem).length,
    stakes: stakes.length, stakesActionable: stakes.filter(s => s.defaultMode).length,
    domains: domains.length, domainsMovable: domains.filter(d => d.canTransfer).length,
    cnfts: cnfts.length, cnftsMovable: cnfts.filter(c => c.canTransfer).length,
    jupMovable: jupOk.length, jupStakes: defi.jup.length, positionNfts: defi.positions.length, defiExplain: defi.explain.length,
    nonces: nonces.length, noncesMovable: nonces.filter(n => n.canTransfer).length,
  };
  counts.movable = counts.tokensMovable + counts.nftsMovable + counts.stakesActionable + counts.domainsMovable + counts.cnftsMovable + counts.noncesMovable + counts.jupMovable;
  counts.found = counts.tokens + counts.nfts + counts.stakes + counts.domains + counts.cnfts + counts.nonces + counts.jupStakes + counts.defiExplain;
  const stakeLamports = stakes.reduce((s, x) => s + Number(x.lamports), 0);
  const stakeWithdrawable = stakes.filter(x => x.can.withdraw).reduce((s, x) => s + Number(x.lamports), 0);
  const stuckLamports = w.kind !== 'normal' && w.kind !== 'empty' && !w.nonceRecoverable ? w.lamports : 0;
  const nonceLamports = nonces.filter(n => n.canTransfer).reduce((s, n) => s + n.lamports, 0);

  // things that cannot be moved, with the reason
  const blocked = [];
  for (const i of items) if (!movableItem(i)) blocked.push({ type: i.isNft ? 'nft' : 'token', address: i.address, name: i.isNft ? i.name : (i.symbol || i.name), reasons: i.blockers || [] });
  for (const s of stakes) if (!s.defaultMode) blocked.push({ type: 'stake', address: s.address, name: 'Stake', reasons: [s.locked ? 'locked' : s.state === 'deactivating' ? 'cooling' : 'no-authority'] });
  for (const d of domains) if (!d.canTransfer) blocked.push({ type: 'domain', address: d.address, name: d.name || 'Domain', reasons: [d.blocker || 'class'] });

  for (const c of cnfts) if (!c.canTransfer) blocked.push({ type: 'cnft', address: c.address, name: c.name || 'cNFT', reasons: [c.blocker || 'unknown'] });

  for (const n of nonces) if (!n.canTransfer) blocked.push({ type: 'nonce', address: n.address, name: 'Nonce account', reasons: [n.blocker || 'unknown'] });

  for (const e of defi.jup) if (!e.canWithdraw && !e.partials.some(p => p.canWithdraw)) blocked.push({ type: 'jup', address: e.address, name: 'Jupiter Stake', reasons: [e.isMaxLock ? 'jup-maxlock' : 'jup-locked'] });
  for (const x of defi.explain) blocked.push({ type: 'defi', address: x.address, name: x.name, reasons: ['defi-manual'] });

  const warnings = {
    permanentDelegate: items.filter(i => (i.warnings || []).includes('permanent-delegate')).length,
    transferFee: items.filter(i => (i.warnings || []).includes('transfer-fee')).length,
    ruleSet: items.filter(i => (i.warnings || []).includes('rule-set')).length,
    delegate: items.filter(i => (i.warnings || []).includes('delegate')).length,
  };

  const a = []; // actions, in order. level: urgent | todo | info
  const act = (id, level, params = {}) => a.push({ id, level, params });
  if (counts.movable > 0) act('moveNow', w.kind === 'normal' ? 'todo' : 'urgent', { n: counts.movable });
  const stActive = stakes.filter(s => s.defaultMode && (s.state === 'active' || s.state === 'activating'));
  if (stActive.length) act('stakeActive', 'todo', { n: stActive.length });
  if (stakes.some(s => s.state === 'deactivating')) act('stakeCooling', 'info', { n: stakes.filter(s => s.state === 'deactivating').length });
  if (stakeWithdrawable > 0) act('stakeWithdraw', 'todo', { lamports: stakeWithdrawable });
  if (scan.rentInTokenAccounts > 0) act('rentBack', 'info', { lamports: scan.rentInTokenAccounts });
  if (blocked.length) act('blocked', 'todo', { n: blocked.length });
  if (warnings.permanentDelegate) act('permDelegate', 'todo', { n: warnings.permanentDelegate });
  if (warnings.transferFee) act('transferFee', 'info', { n: warnings.transferFee });
  if (stuckLamports > 0) act('stuckSol', 'urgent', { lamports: stuckLamports, kind: w.kind });
  else if (w.kind === 'normal' && w.lamports > 0) act('normalSol', 'info', { lamports: w.lamports });
  if (jupOk.length) act('jupMove', 'todo', { n: jupOk.length, amount: jupOk.reduce((s, x) => s + Number(x.amount), 0) / 1e6 });
  if (defi.jup.some(e => !e.canWithdraw && !e.partials.some(p => p.canWithdraw))) act('jupLocked', 'info', { n: defi.jup.filter(e => !e.canWithdraw && !e.partials.some(p => p.canWithdraw)).length });
  if (defi.positions.length) act('defiNft', 'todo', { n: defi.positions.length });
  if (defi.explain.length) act('defiExplain', 'urgent', { n: defi.explain.length, names: [...new Set(defi.explain.map(x => x.name))].join(', ') });
  if (defi.unavailable) act('defiUnavailable', 'info');
  if (nonceLamports > 0) act('nonceMove', 'todo', { lamports: nonceLamports, n: counts.noncesMovable });
  if (w.kind === 'nonce' && !w.nonceRecoverable) act('nonceAttacker', 'urgent', { auth: w.nonceAuthority || '?' });
  if (scan.noncesUnavailable) act('nonceUnavailable', 'info');
  if (scan.cnftsUnavailable) act('cnftUnavailable', 'todo');
  if (counts.cnftsMovable > 20) act('cnftMany', 'info', { n: counts.cnftsMovable });
  if (scan.cnftsTruncated) act('cnftTruncated', 'info');
  if (scan.partial) act('scanPartial', 'todo');
  if (scan.stakePartial) act('stakePartial', 'info');
  if (scan.domainsPartial) act('domainsPartial', 'info');
  if (counts.found === 0) act('nothingFound', 'info');
  if (counts.movable > 0) act('fee', 'info');
  act('afterwards', 'info');
  act('notCovered', 'info');

  return { wallet: w, nonceLamports, counts, stakeLamports, stakeWithdrawable, stuckLamports, rentBack: scan.rentInTokenAccounts || 0, blocked, warnings, actions: a };
}
