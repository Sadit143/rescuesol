// Render check for the DeFi section against the local validator fixture (restart it first: start-validator.sh). Scan only.
import fs from 'fs';
import { chromium } from 'playwright-core';
import { Keypair } from '@solana/web3.js';
const K = JSON.parse(fs.readFileSync('/workspace/rescuesol-testprograms/jup/keys.json'));
const owner = (n) => Keypair.fromSecretKey(Uint8Array.from(K[n])).publicKey.toBase58();
const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
await page.addInitScript((rpc) => localStorage.setItem('rescuesol.rpc.v2', rpc), 'http://127.0.0.1:8999');
const out = {};
for (const [name, label] of [['full', 'unlocked'], ['partial', 'partial'], ['locked', 'locked']]) {
  await page.goto('http://127.0.0.1:4173/rescuesol/'); await page.fill('#addr', owner(name)); await page.click('[data-act=scan]');
  await page.waitForSelector('.tiles', { timeout: 40000 });
  const tiles = await page.$$eval('.tile', e => e.map(x => x.textContent.replace(/\s+/g, ' ').trim()));
  const acts = await page.$$eval('.act', e => e.map(x => x.textContent.replace(/\s+/g, ' ').trim()));
  await page.click('[data-tab=details]');
  const rows = await page.$$eval('.item', els => els.filter(e => /Jupiter Stake/.test(e.textContent)).map(e => ({ text: e.textContent.replace(/\s+/g, ' ').trim().slice(0, 110), checked: !!e.querySelector('input:checked'), disabled: e.classList.contains('disabled') })));
  out[label] = { defiTile: tiles.find(t => /DeFi/.test(t)), jupAction: acts.find(a => /Jupiter/.test(a))?.slice(0, 90), rows };
}
console.log(JSON.stringify(out, null, 1));
const ok = /^1DeFi.*1 can be moved/.test(out.unlocked.defiTile) && out.unlocked.rows[0]?.checked && /5 JUP/.test(out.unlocked.rows[0].text)
  && out.partial.rows.length === 2 && out.partial.rows.some(r => r.checked && /unstake/.test(r.text)) && out.partial.rows.some(r => r.disabled)
  && out.locked.rows[0]?.disabled && !out.locked.rows[0].checked && /still locked/.test(out.locked.jupAction || '');
await browser.close(); console.log(ok ? 'UI DEFI SCAN OK' : 'UI DEFI SCAN FAILED'); process.exit(ok ? 0 : 1);
