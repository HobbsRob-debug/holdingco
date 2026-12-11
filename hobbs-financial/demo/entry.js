// Offline demo runtime: runs the real Hobbs Financial app (Hono + SQLite) inside the browser.
// Pages are rendered by the same server code; this file only carries requests between the page and the app.
import './shims/globals.js';
import initSqlJs from 'sql.js/dist/sql-wasm-browser.js';
import { configure, current } from './shims/sqlite.js';

const ORIGIN = 'https://demo.hobbs.local';
/* global __HF_DATA_ID__ */
// Saves are tied to the data this file was built with, so a newer file never loads an older file's save.
const STORE_KEY = 'hobbs-demo-db-' + __HF_DATA_ID__;
const PASSWORD = 'Sandbox-Hobbs-2026';
/* global __HF_LOGINS__ */
const DEMO_USERS = __HF_LOGINS__; // [email, label] for every login in the demo database

// ---------------------------------------------------------------- Request/Response that may carry cookies
// Browsers strip Cookie/Set-Cookie from scripted Request/Response objects; the app runs in-page, so keep them.
const NativeResponse = globalThis.Response;
const NativeRequest = globalThis.Request;
class AppResponse extends NativeResponse {
  constructor(body, init) {
    super(body, init);
    const h = new Headers();
    const src = init?.headers;
    if (src instanceof Headers) src.forEach((v, k) => { if (k !== 'set-cookie') h.append(k, v); });
    else if (src) for (const [k, v] of Array.isArray(src) ? src : Object.entries(src)) h.append(k, v);
    if (src instanceof Headers && typeof src.getSetCookie === 'function') for (const c of src.getSetCookie()) h.append('set-cookie', c);
    this._h = h;
  }
  get headers() { return this._h; }
}
class AppRequest extends NativeRequest {
  constructor(input, init) {
    super(input, init);
    const h = new Headers(input instanceof NativeRequest ? input.headers : undefined);
    if (init?.headers) for (const [k, v] of Object.entries(init.headers)) h.set(k, v);
    this._h = h;
  }
  get headers() { return this._h; }
}
globalThis.Response = AppResponse;

// ---------------------------------------------------------------- Persistence (IndexedDB)
function idb() {
  return new Promise((res, rej) => { const r = indexedDB.open('hobbs-demo', 1); r.onupgradeneeded = () => r.result.createObjectStore('kv'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
}
async function loadSaved() {
  try { const d = await idb(); return await new Promise((res) => { const t = d.transaction('kv').objectStore('kv').get(STORE_KEY); t.onsuccess = () => res(t.result ?? null); t.onerror = () => res(null); }); } catch { return null; }
}
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try { const bytes = current.export(); const d = await idb(); d.transaction('kv', 'readwrite').objectStore('kv').put(bytes, STORE_KEY); } catch (e) { console.warn('save failed', e); }
  }, 150);
}
async function resetDemo() {
  try { const d = await idb(); await new Promise((r) => { const t = d.transaction('kv', 'readwrite'); t.objectStore('kv').delete(STORE_KEY); t.oncomplete = r; t.onerror = r; }); } catch { /* ignore */ }
  try { sessionStorage.removeItem('hobbs-demo-jar-' + __HF_DATA_ID__); } catch { /* ignore */ }
  location.hash = '';
  location.reload();
}

async function gunzip(b64) {
  const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const stream = new Blob([bin]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new NativeResponse(stream).arrayBuffer());
}

// ---------------------------------------------------------------- Boot
let app, mods, jar = new Map(), currentPath = '/';

async function boot() {

  const SQL = await initSqlJs({ wasmBinary: await gunzip(document.getElementById('hf-wasm').textContent.trim()) });
  const saved = await loadSaved();
  configure(SQL, saved ?? await gunzip(document.getElementById('hf-db').textContent.trim()));
  try { jar = new Map(JSON.parse(sessionStorage.getItem('hobbs-demo-jar-' + __HF_DATA_ID__) || '[]')); } catch { /* ignore */ }
  mods = await import('./app-modules.js');
  mods.initDb('offline-demo');
  app = mods.createApp();
  try { await mods.dailyJobs(); } catch (e) { console.warn(e); }
  save();
  window.addEventListener('hashchange', () => { const p = pathFromHash(); if (p !== currentPath) go('GET', p); });
  document.addEventListener('click', onClick);
  document.addEventListener('submit', onSubmit);
  await go('GET', pathFromHash() || '/');
  setInterval(refreshCodes, 1000);
}

function pathFromHash() { return decodeURIComponent(location.hash.slice(1)) || ''; }

// ---------------------------------------------------------------- Request plumbing
function cookieHeader() { return [...jar].map(([k, v]) => `${k}=${v}`).join('; '); }
function storeCookies(res) {
  for (const sc of res.headers.getSetCookie ? res.headers.getSetCookie() : []) {
    const [kv] = sc.split(';'); const i = kv.indexOf('=');
    const k = kv.slice(0, i).trim(), v = kv.slice(i + 1);
    if (!v || /Max-Age=0/i.test(sc) || /Expires=Thu, 01 Jan 1970/i.test(sc)) jar.delete(k); else jar.set(k, v);
  }
  try { sessionStorage.setItem('hobbs-demo-jar-' + __HF_DATA_ID__, JSON.stringify([...jar].filter(([k]) => k === 'hf_session'))); } catch { /* private mode */ }
}

async function go(method, path, body, isMultipart) {
  showBusy(true);
  try {
    let res;
    for (let hop = 0; hop < 6; hop++) {
      if (method === 'POST') mods.db().run('UPDATE users SET mfa_last_step = 0'); // demo: authenticator codes may be reused
      const headers = { cookie: cookieHeader(), referer: ORIGIN + currentPath };
      if (method === 'POST' && !isMultipart) headers['content-type'] = 'application/x-www-form-urlencoded';
      const req = new AppRequest(ORIGIN + path, { method, headers, body: method === 'POST' ? body : undefined });
      res = await app.fetch(req);
      storeCookies(res);
      if (method === 'POST') save();
      const loc = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
      if (!loc) break;
      const u = new URL(loc, ORIGIN + path);
      if (u.origin !== ORIGIN) { status('That link leaves the offline demo.'); return; }
      method = 'GET'; body = undefined; isMultipart = false; path = u.pathname + u.search;
    }
    const type = res.headers.get('content-type') || '';
    if (!type.includes('text/html')) return download(res, path);
    render(await res.text(), path);
  } catch (e) {
    console.error(e);
    status('Something went wrong in the demo: ' + (e && e.message ? e.message : e));
  } finally {
    showBusy(false);
  }
}

async function download(res, path) {
  const blob = await res.blob();
  const cd = res.headers.get('content-disposition') || '';
  const name = (cd.match(/filename="?([^";]+)"?/) || [])[1] || path.split('/').pop() || 'download';
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove();
}

function render(htmlText, path) {
  const doc = new DOMParser().parseFromString(htmlText, 'text/html');
  const samePage = path.split('?')[0] === currentPath.split('?')[0];
  currentPath = path;
  if (pathFromHash() !== path) history.replaceState(null, '', '#' + path);
  document.title = doc.title + ' · offline demo';
  document.body.className = doc.body.className;
  const root = document.getElementById('hf-root');
  doc.querySelectorAll('script').forEach((s) => s.remove());
  root.innerHTML = doc.body.innerHTML;
  enhance(root);
  if (!samePage) window.scrollTo(0, 0);
}

function onClick(e) {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey) return;
  const a = e.target.closest && e.target.closest('a[href]');
  if (!a) return;
  const href = a.getAttribute('href');
  if (!href || href.startsWith('#') || /^(mailto|tel|blob|data):/.test(href)) return;
  e.preventDefault();
  if (/^https?:/.test(href)) { window.open(href, '_blank', 'noopener'); return; }
  const target = new URL(href, ORIGIN + currentPath);
  history.pushState(null, '', '#' + target.pathname + target.search);
  go('GET', target.pathname + target.search);
}

function onSubmit(e) {
  const f = e.target;
  if (!(f instanceof HTMLFormElement) || f.id === 'hf-demo-login') return;
  e.preventDefault();
  if (e.defaultPrevented && f.getAttribute('data-confirm') && f.dataset.confirmed !== '1') { /* app.js asked and user cancelled */ }
  const fd = new FormData(f);
  if (e.submitter && e.submitter.name) fd.append(e.submitter.name, e.submitter.value);
  const action = new URL(f.getAttribute('action') || currentPath, ORIGIN + currentPath);
  const method = (f.getAttribute('method') || 'GET').toUpperCase();
  if (method === 'GET') {
    const qs = new URLSearchParams(fd).toString();
    const p = action.pathname + (qs ? '?' + qs : '');
    history.pushState(null, '', '#' + p);
    return go('GET', p);
  }
  const multipart = (f.getAttribute('enctype') || '').includes('multipart');
  go('POST', action.pathname + action.search, multipart ? fd : new URLSearchParams(fd).toString(), multipart);
}

// ---------------------------------------------------------------- Demo helpers
function currentUser() {
  const token = jar.get('hf_session');
  if (!token) return null;
  const s = mods.db().one('SELECT user_id FROM sessions WHERE id = ?', mods.sha256(token));
  return s ? mods.db().one('SELECT id, email, full_name, mfa_secret_enc FROM users WHERE id = ?', s.user_id) : null;
}
function codeFor(user) { return user && user.mfa_secret_enc ? mods.totp(mods.decrypt(user.mfa_secret_enc)) : null; }

function refreshCodes() {
  const u = currentUser();
  const code = codeFor(u);
  const el = document.getElementById('hf-code');
  if (el) el.innerHTML = code ? `Authenticator for ${escapeHtml(u.full_name)}: <b>${code.slice(0, 3)} ${code.slice(3)}</b> <small>(${30 - Math.floor(Date.now() / 1000) % 30}s)</small>` : 'Sign in with any demo account below. Password: <b>' + PASSWORD + '</b>';
  if (code) document.querySelectorAll('#hf-root input[name=totp], #hf-root input[name=code]').forEach((i) => { if (!i.dataset.touched) i.value = code; });
}

function enhance(root) {
  // Same small enhancements app.js applies on page load.
  root.querySelectorAll('.chart .hit title').forEach((t) => { t.parentNode.setAttribute('aria-label', t.textContent); t.remove(); });
  root.querySelectorAll('[data-print]').forEach((b) => b.addEventListener('click', () => window.print()));
  root.querySelectorAll('input[type=range][data-out]').forEach((r) => {
    const out = document.getElementById(r.getAttribute('data-out'));
    r.addEventListener('input', () => { if (out) out.textContent = r.value + '%'; });
  });
  root.querySelectorAll('input[name=totp], input[name=code]').forEach((i) => {
    i.addEventListener('input', () => { i.dataset.touched = '1'; });
    i.title = 'Offline demo: filled in automatically';
  });
  if (root.querySelector('form[action="/login"]')) root.querySelector('.auth-card')?.appendChild(demoLoginPanel());
  refreshCodes();
}

function demoLoginPanel() {
  const wrap = document.createElement('div');
  wrap.className = 'hf-demo-logins';
  wrap.innerHTML = '<p><b>Demo logins</b> · password <code>' + PASSWORD + '</code></p>' +
    DEMO_USERS.map(([email, label]) => `<button type="button" class="btn small" data-demo-login="${email}">${label}</button>`).join('');
  wrap.addEventListener('click', (e) => {
    const b = e.target.closest('[data-demo-login]');
    if (!b) return;
    go('POST', '/login', new URLSearchParams({ email: b.dataset.demoLogin, password: PASSWORD }).toString());
  });
  return wrap;
}

function escapeHtml(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

let busyTimer = null;
function showBusy(on) {
  const el = document.getElementById('hf-busy');
  clearTimeout(busyTimer);
  if (on) busyTimer = setTimeout(() => { el.hidden = false; }, 250); else el.hidden = true;
}
function status(msg) { const el = document.getElementById('hf-status'); el.textContent = msg; el.hidden = !msg; if (msg) setTimeout(() => { el.hidden = true; }, 5000); }

document.getElementById('hf-reset')?.addEventListener('click', () => { if (confirm('Reset the demo to its starting data? Your changes in this browser will be lost.')) resetDemo(); });
boot().catch((e) => { console.error(e); status('Could not start the demo: ' + e.message); });
