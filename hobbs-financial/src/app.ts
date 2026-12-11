import { Hono } from 'hono';
import { readFileSync } from 'node:fs';
import { serveStatic } from '@hono/node-server/serve-static';
import { secureHeaders } from 'hono/secure-headers';
import { html } from './web/html.ts';
import { page, flash } from './web/layout.ts';
import { type AppEnv, sessionMiddleware, csrfMiddleware, clientIp } from './web/auth.ts';
import { authRoutes } from './web/routes/auth.ts';
import { memberRoutes } from './web/routes/member.ts';
import { adminRoutes } from './web/routes/admin.ts';
import { financeRoutes } from './web/routes/admin-finance.ts';
import { UserError } from './lib/errors.ts';
import { config } from './config.ts';
import { ensureDefaultRules } from './modules/banking/banking.ts';

export function createApp() {
  ensureDefaultRules();
  const app = new Hono<AppEnv>();

  app.use('*', secureHeaders({
    contentSecurityPolicy: {
      defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'"], imgSrc: ["'self'", 'data:'], fontSrc: ["'self'"],
      connectSrc: ["'self'"], frameAncestors: ["'none'"], formAction: ["'self'", 'https://auth.truelayer-sandbox.com', 'https://auth.truelayer.com'], baseUri: ["'none'"], objectSrc: ["'none'"],
    },
    strictTransportSecurity: config.cookieSecure ? 'max-age=63072000; includeSubDomains' : false,
    referrerPolicy: 'same-origin',
    xFrameOptions: 'DENY',
    permissionsPolicy: { camera: [], microphone: [], geolocation: [], payment: [] },
  }));

  // Static assets (public, cacheable). Financial pages are never cached.
  app.use('/css/*', serveStatic({ root: './public' }));
  app.use('/js/*', serveStatic({ root: './public' }));
  app.use('/fonts/*', serveStatic({ root: './public' }));
  app.use('/icons/*', serveStatic({ root: './public' }));
  const manifest = readFileSync('./public/manifest.webmanifest', 'utf8');
  app.get('/manifest.webmanifest', (c) => c.body(manifest, 200, { 'Content-Type': 'application/manifest+json', 'Cache-Control': 'public, max-age=3600' }));
  app.get('/sw.js', serveStatic({ path: './public/sw.js' }));
  app.get('/healthz', (c) => c.json({ ok: true, env: config.appEnv }));

  // Throttle sign-in endpoints per client address (on top of the per-account lockout).
  const attempts = new Map<string, { n: number; reset: number }>();
  app.use('*', async (c, next) => {
    if (c.req.method === 'POST' && ['/login', '/login/mfa', '/setup'].includes(c.req.path)) {
      const ip = clientIp(c), now = Date.now();
      const a = attempts.get(ip);
      if (!a || a.reset < now) attempts.set(ip, { n: 1, reset: now + 15 * 60_000 });
      else if (++a.n > 30) return c.text('Too many sign-in attempts from your network. Wait 15 minutes and try again.', 429);
      if (attempts.size > 10_000) for (const [k, v] of attempts) if (v.reset < now) attempts.delete(k);
    }
    await next();
  });

  app.use('*', sessionMiddleware);
  app.use('*', async (c, next) => {
    await next();
    if (!c.res.headers.get('cache-control')) c.res.headers.set('Cache-Control', 'no-store');
  });
  app.use('*', csrfMiddleware);

  app.route('/', authRoutes);
  app.route('/app', memberRoutes);
  app.route('/admin', adminRoutes);
  app.route('/admin', financeRoutes);

  app.notFound((c) => c.html(page(c, { title: 'Not found', body: html`<div class="card narrow center"><h1>Page not found</h1><p><a class="link" href="/">Go to your dashboard</a></p></div>` }), 404));

  app.onError((err, c) => {
    if (err instanceof UserError) {
      // Form submissions: show the message on the page the user came from.
      if (c.req.method === 'POST' && err.status < 500 && c.get('session')) {
        flash(c, 'err', err.message);
        const ref = c.req.header('referer');
        try {
          if (ref && new URL(ref).host === new URL(c.req.url).host) return c.redirect(new URL(ref).pathname + new URL(ref).search, 303);
        } catch { /* fall through */ }
      }
      return c.html(page(c, { title: 'Problem', body: html`<div class="card narrow center"><h1>${err.status === 403 ? 'Not allowed' : err.status === 404 ? 'Not found' : 'Something needs attention'}</h1><p>${err.message}</p><p><a class="link" href="/">Back to dashboard</a></p></div>` }), err.status as any);
    }
    console.error(err);
    return c.html(page(c, { title: 'Error', body: html`<div class="card narrow center"><h1>Something went wrong</h1><p>The error has been logged. Nothing was half-done: financial changes are all-or-nothing.</p></div>` }), 500);
  });

  return app;
}
