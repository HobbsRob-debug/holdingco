// Renders PNG app icons from public/icons/icon.svg (run once; output is committed).
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)(process.env.PW_PATH || 'playwright');
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
const svg = readFileSync('public/icons/icon.svg', 'utf8');
const font = resolve('public/fonts/cormorant-garamond-latin-700-normal.woff2');
const browser = await chromium.launch();
for (const [name, size, pad] of [['icon-192.png', 192, 0], ['icon-512.png', 512, 0], ['apple-touch-icon.png', 180, 0], ['icon-512-maskable.png', 512, 0.1]]) {
  const page = await browser.newPage({ viewport: { width: size, height: size }, deviceScaleFactor: 1 });
  const inner = name.includes('maskable') ? svg.replace('rx="112"', 'rx="0"') : svg.replace('rx="112"', name.startsWith('apple') ? 'rx="0"' : 'rx="112"');
  await page.setContent(`<html><head><style>@font-face{font-family:'Cormorant Garamond';src:url(file://${font});font-weight:700}html,body{margin:0;background:transparent}svg{width:${size}px;height:${size}px;display:block}</style></head><body>${inner}</body></html>`);
  await page.waitForTimeout(300);
  await page.screenshot({ path: `public/icons/${name}`, omitBackground: true });
  await page.close();
}
await browser.close();
console.log('icons rendered');
