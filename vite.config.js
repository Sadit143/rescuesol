import { defineConfig } from 'vite';
import { execSync } from 'node:child_process';

let BUILD = 'dev';
try { BUILD = execSync('git rev-parse --short HEAD').toString().trim(); } catch {}

const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: https:",
  "font-src 'self'",
  "connect-src https: wss: http://127.0.0.1:* http://localhost:*",
  "base-uri 'none'",
  "form-action 'none'",
  "object-src 'none'",
  "manifest-src 'self'",
].join('; ');

export default defineConfig(({ command }) => ({
  base: process.env.BASE_PATH || '/rescuesol/',
  build: { target: 'es2020', sourcemap: true, assetsInlineLimit: 0 },
  define: { 'process.env.NODE_DEBUG': 'false', __BUILD__: JSON.stringify(BUILD) },
  plugins: [{
    name: 'version-json',
    generateBundle() { this.emitFile({ type: 'asset', fileName: 'version.json', source: JSON.stringify({ build: BUILD }) }); },
  }, {
    name: 'csp',
    transformIndexHtml(html) {
      return html.replace('<!--CSP-->', command === 'build' ? `<meta http-equiv="Content-Security-Policy" content="${CSP}">` : '');
    },
  }],
}));
