// Hobbs Financial — progressive enhancement only. Every page works without JavaScript.
(function () {
  'use strict';

  // Confirm dialogs for consequential forms
  document.addEventListener('submit', function (e) {
    var f = e.target;
    var msg = f.getAttribute && f.getAttribute('data-confirm');
    if (msg && !window.confirm(msg)) { e.preventDefault(); return; }
    // Prevent double submission (server-side idempotency also protects against this)
    var btns = f.querySelectorAll('button[type=submit], button:not([type])');
    setTimeout(function () { btns.forEach(function (b) { b.disabled = true; }); }, 0);
  });

  // Chart tooltips from data-tip attributes
  var tip = null;
  function showTip(el, x, y) {
    if (!tip) { tip = document.createElement('div'); tip.className = 'tip'; tip.setAttribute('role', 'tooltip'); document.body.appendChild(tip); }
    tip.textContent = el.getAttribute('data-tip');
    tip.style.display = 'block';
    var r = tip.getBoundingClientRect();
    var left = Math.min(window.innerWidth - r.width - 8, x + 14);
    var top = y - r.height - 12 < 8 ? y + 16 : y - r.height - 12;
    tip.style.left = left + 'px';
    tip.style.top = top + 'px';
  }
  function hideTip() { if (tip) tip.style.display = 'none'; }
  document.addEventListener('pointermove', function (e) {
    var el = e.target.closest && e.target.closest('[data-tip]');
    if (el) showTip(el, e.clientX, e.clientY); else hideTip();
  });
  document.addEventListener('scroll', hideTip, { passive: true });

  // Strip native <title> tooltips where we draw our own
  document.querySelectorAll('.chart .hit title').forEach(function (t) { t.parentNode.setAttribute('aria-label', t.textContent); t.remove(); });

  // Print buttons (CSP forbids inline handlers)
  document.querySelectorAll('[data-print]').forEach(function (b) { b.addEventListener('click', function () { window.print(); }); });

  // Range outputs
  document.querySelectorAll('input[type=range][data-out]').forEach(function (r) {
    var out = document.getElementById(r.getAttribute('data-out'));
    r.addEventListener('input', function () { if (out) out.textContent = r.value + '%'; });
  });

  // Installable app: register the service worker (static assets only — no financial data is cached)
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    navigator.serviceWorker.register('/sw.js').catch(function () {});
  }
})();
