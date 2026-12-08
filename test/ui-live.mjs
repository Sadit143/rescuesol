// Mobile-emulated scan of a real mainnet wallet against a deployed (or local preview) build.
// URL=https://sadit143.github.io/rescuesol/ node test/ui-live.mjs
import { chromium, devices } from 'playwright-core';
const URL_ = process.env.URL || 'http://127.0.0.1:4173/rescuesol/';
const WALLET = process.env.WALLET || 'unpFqH5d8Pijj2Rctqrax1w741eJ2t156FoY93YfSZH';
const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const results = {};
async function scenario(name, { storage = {}, setup, expectRows = 3, extra } = {}) {
  const ctx = await browser.newContext({ ...devices['Pixel 7'], locale: 'en-US' });
  const page = await ctx.newPage();
  await page.addInitScript((st) => { if (!sessionStorage.getItem('__seeded')) { sessionStorage.setItem('__seeded', '1'); for (const [k, v] of Object.entries(st)) localStorage.setItem(k, v); } }, storage);
  if (setup) await setup(page);
  await page.goto(URL_, { waitUntil: 'networkidle' });
  await page.fill('#addr', WALLET);
  await page.click('[data-act=scan]');
  await page.waitForFunction(() => document.querySelector('.tiles') || document.querySelector('.items') || document.querySelector('p.muted')?.textContent.includes('No token accounts'), null, { timeout: 120000 });
  const rows = await page.locator('.items .item, .items > *').count();
  const text = await page.innerText('main');
  let ok = rows >= expectRows;
  if (extra) ok = (await extra(page, text)) && ok;
  results[name] = { ok, rows, build: (await page.innerText('footer')).match(/build (\S+)/)?.[1], partial: /Free RPC mode/.test(text) };
  await page.screenshot({ path: `test/screens/live-${name}.png`, fullPage: true });
  await ctx.close();
}
await scenario('fresh');
await scenario('old-saved-publicnode', { storage: { 'rescuesol.rpc': 'https://solana-rpc.publicnode.com' } });
await scenario('old-saved-mainnet-beta', { storage: { 'rescuesol.rpc': 'https://api.mainnet-beta.solana.com/' } });
await scenario('twnodes-down-add-mint', {
  expectRows: 1,
  setup: (page) => page.route('https://solana.twnodes.com/**', r => r.abort('failed')),
  extra: async (page, text) => {
    const warn = /Free RPC mode/.test(text);
    await page.fill('#mintAddr', '4e2DhohUAJ9EbrLey3rVVgFQzLCAeeBirSbdhqrh9snX');
    await page.click('[data-act=addMint]');
    await page.waitForFunction(() => document.querySelectorAll('.items > *').length >= 2, null, { timeout: 120000 });
    return warn;
  },
});
await browser.close();
console.log(JSON.stringify(results, null, 1));
process.exit(Object.values(results).every(r => r.ok) ? 0 : 1);
