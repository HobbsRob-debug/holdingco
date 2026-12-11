// Builds hobbs-financial-demo.html: the real app compiled for the browser, plus a demo database.
//   cd hobbs-financial/demo && npm install && node build.mjs [--out path] [--skip-db]
// With STARLING_SANDBOX_TOKEN set (or a proxy that injects it), transactions are captured live
// from the Starling developer sandbox into the demo database.
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync, copyFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const appDir = resolve(here, '..');
const outArg = process.argv.indexOf('--out');
const OUT = outArg > 0 ? resolve(process.argv[outArg + 1]) : resolve(appDir, '..', 'hobbs-financial-demo.html');
const BUILD = join(here, 'build');
// Demo-only key: the demo's data is fictional and the key ships inside the file by design.
const DEMO_KEY = 'Gr0Hc1vIX3Y8b6kq0pP9cF2xvJ8eQ4mZtW1nL5sR7uA=';

mkdirSync(BUILD, { recursive: true });
const dbPath = join(BUILD, 'seed.db');
const demoDb = join(BUILD, 'demo.db');

if (!process.argv.includes('--skip-db') || !existsSync(demoDb)) {
  for (const f of [dbPath, dbPath + '-wal', dbPath + '-shm']) rmSync(f, { force: true });
  // --add-starling: keep the customers already captured and add the one the current token belongs to.
  if (process.argv.includes('--add-starling') && existsSync(demoDb)) copyFileSync(demoDb, dbPath);
  rmSync(demoDb, { force: true });
  const env = { ...process.env, APP_ENV: 'sandbox', DATABASE_PATH: dbPath, DATA_ENCRYPTION_KEY: DEMO_KEY, DEMO_OUT: demoDb };
  const node = (args) => execFileSync(process.execPath, ['--no-warnings=ExperimentalWarning', ...args], { cwd: appDir, env, stdio: 'inherit' });
  // Default: Starling sandbox data only. --with-demo-family adds the fictional demo family and history.
  if (process.argv.includes('--with-demo-family') && !process.argv.includes('--add-starling')) node(['scripts/seed-sandbox.ts', '--reset']);
  node([join(here, 'build-db.ts')]);
}

const { DatabaseSync } = await import('node:sqlite');
const ddb = new DatabaseSync(demoDb, { readOnly: true });
const logins = ddb.prepare("SELECT email, full_name, role FROM users WHERE status = 'active' ORDER BY role = 'member', id").all()
  .map((u) => [u.email, u.role === 'admin' ? `Admin (${u.full_name.split(' ')[0]})` : u.role === 'auditor' ? 'Auditor' : `${u.full_name} (member)`]);
ddb.close();
const dataId = createHash('sha256').update(readFileSync(demoDb)).digest('hex').slice(0, 16);
const result = await build({
  entryPoints: [join(here, 'entry.js')],
  bundle: true,
  write: false,
  format: 'iife',
  platform: 'browser',
  target: ['safari16', 'chrome110', 'firefox115'],
  minify: true,
  legalComments: 'none',
  alias: {
    'node:sqlite': join(here, 'shims/sqlite.js'),
    'node:crypto': join(here, 'shims/crypto.js'),
    'node:fs': join(here, 'shims/fs.js'),
    'node:path': join(here, 'shims/path.js'),
    '@hono/node-server/serve-static': join(here, 'shims/serve-static.js'),
  },
  define: {
    __HF_DATA_ID__: JSON.stringify(dataId),
    __HF_LOGINS__: JSON.stringify(logins),
    __HF_ENV__: JSON.stringify({ APP_ENV: 'sandbox', DATA_ENCRYPTION_KEY: DEMO_KEY, DATABASE_PATH: 'offline-demo', HF_OFFLINE_DEMO: '1', COOKIE_SECURE: 'false', REQUIRE_MFA: 'true' }),
  },
  nodePaths: [join(here, 'node_modules'), join(appDir, 'node_modules')],
  logLevel: 'warning',
});
const js = result.outputFiles[0].text;

const b64gz = (buf) => gzipSync(buf, { level: 9 }).toString('base64');
const wasm = readFileSync(join(here, 'node_modules/sql.js/dist/sql-wasm-browser.wasm'));
const dbBytes = readFileSync(demoDb);

let css = readFileSync(join(appDir, 'public/css/app.css'), 'utf8')
  .replace(/url\('\/fonts\/([^']+)'\)/g, (_, f) => `url(data:font/woff2;base64,${readFileSync(join(appDir, 'public/fonts', f)).toString('base64')})`);
const appJs = readFileSync(join(appDir, 'public/js/app.js'), 'utf8')
  .replace(/\/\/ Strip native <title>[\s\S]*$/, '})();'); // keep confirm + tooltips; per-page bits are re-applied by the runtime
const icon = readFileSync(join(appDir, 'public/icons/icon-192.png')).toString('base64');
const safe = (s) => s.replace(/<\/script/gi, '<\\/script');

const html = `<!DOCTYPE html>
<html lang="en-GB"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#0B1B33">
<meta name="apple-mobile-web-app-capable" content="yes">
<title>Hobbs Financial · offline demo</title>
<link rel="icon" href="data:image/png;base64,${icon}">
<link rel="apple-touch-icon" href="data:image/png;base64,${icon}">
<style>${css}
#hf-demo{position:sticky;top:0;z-index:1000;display:flex;gap:6px 14px;align-items:center;flex-wrap:wrap;padding:7px 14px;background:#B8862B;color:#0B1B33;font:500 13px/1.35 Inter,system-ui,sans-serif}
#hf-demo b.tag{letter-spacing:.06em;font-weight:700}
#hf-demo #hf-code b{font-variant-numeric:tabular-nums;letter-spacing:.04em;font-size:14px}
#hf-demo button{margin-left:auto;font:600 12px Inter,sans-serif;background:rgba(255,255,255,.6);color:#0B1B33;border:0;border-radius:999px;padding:4px 10px;cursor:pointer}
#hf-busy{position:fixed;inset:0;z-index:1500;background:rgba(11,27,51,.08);cursor:progress}
#hf-status{position:fixed;left:50%;bottom:90px;transform:translateX(-50%);z-index:2000;background:#0B1B33;color:#fff;padding:10px 16px;border-radius:10px;font:500 14px Inter,sans-serif;max-width:90vw;box-shadow:0 6px 24px rgba(0,0,0,.25)}
.hf-demo-logins{margin-top:18px;padding-top:14px;border-top:1px solid rgba(11,27,51,.12);display:flex;flex-wrap:wrap;gap:8px}
.hf-demo-logins p{width:100%;margin:0 0 2px;font-size:13px}
.area-public #hf-root{min-height:calc(100vh - 34px)}
@media (max-width:700px){#hf-demo .note{display:none}}
</style></head>
<body class="area-public">
<div id="hf-demo"><b class="tag">OFFLINE DEMO</b><span class="note">Runs entirely in this browser · Starling developer-sandbox data only · no real money</span><span id="hf-code"></span><button type="button" id="hf-reset">Reset demo</button></div>
<div id="hf-root"><div class="auth"><div class="auth-card"><h1>Loading…</h1><p class="muted">Starting Hobbs Financial in your browser.</p></div></div></div>
<div id="hf-busy" hidden></div><div id="hf-status" hidden></div>
<script type="application/octet-stream" id="hf-wasm">${b64gz(wasm)}</script>
<script type="application/octet-stream" id="hf-db">${b64gz(dbBytes)}</script>
<script>${safe(appJs)}</script>
<script>${safe(js)}</script>
</body></html>`;
writeFileSync(OUT, html);
console.log(`Wrote ${OUT} (${(html.length / 1024 / 1024).toFixed(2)} MB)`);
