import type { Context } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { html, raw, type Html } from './html.ts';
import { config } from '../config.ts';
import type { AppEnv } from './auth.ts';
import { unreadCount } from '../modules/notifications/notifications.ts';
import { today, formatDate } from '../lib/dates.ts';

// ---------------------------------------------------------------- Flash messages (httpOnly cookie, never in the URL)

export function flash(c: Context<AppEnv>, kind: 'ok' | 'err', message: string): void {
  setCookie(c, 'hf_flash', Buffer.from(JSON.stringify({ kind, message })).toString('base64url'), { httpOnly: true, sameSite: 'Strict', path: '/', secure: config.cookieSecure, maxAge: 60 });
}

function takeFlash(c: Context<AppEnv>): { kind: string; message: string } | null {
  const v = getCookie(c, 'hf_flash');
  if (!v) return null;
  deleteCookie(c, 'hf_flash', { path: '/', secure: config.cookieSecure });
  try { return JSON.parse(Buffer.from(v, 'base64url').toString('utf8')); } catch { return null; }
}

// ---------------------------------------------------------------- Brand

export const crest = raw(`<svg class="crest" viewBox="0 0 48 48" aria-hidden="true">
  <path d="M24 3 6 10v13c0 11 7.6 18.6 18 22 10.4-3.4 18-11 18-22V10L24 3Z" fill="#0B1F3A" stroke="#C9A24B" stroke-width="1.6"/>
  <path d="M24 7.5 10 13v10c0 8.7 5.8 14.9 14 17.8 8.2-2.9 14-9.1 14-17.8V13L24 7.5Z" fill="none" stroke="#C9A24B" stroke-width="0.6" opacity=".7"/>
  <text x="24" y="29.5" text-anchor="middle" font-family="Cormorant Garamond, Georgia, serif" font-weight="700" font-size="15" fill="#E3C67B" letter-spacing="0.5">HF</text>
</svg>`);

const ICONS: Record<string, string> = {
  home: '<path d="M3 11.5 12 4l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01"/>',
  send: '<path d="M4 12h12M12 6l6 6-6 6"/>',
  doc: '<path d="M7 3h7l5 5v13H7z"/><path d="M14 3v5h5M10 13h6M10 17h6"/>',
  bell: '<path d="M6 16V11a6 6 0 1 1 12 0v5l2 2H4z"/><path d="M10 20a2 2 0 0 0 4 0"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 3.6-7 8-7s8 3 8 7"/>',
  bank: '<path d="M3 10 12 4l9 6M5 10v8M9.5 10v8M14.5 10v8M19 10v8M3 20h18"/>',
  chart: '<path d="M4 20V10M10 20V4M16 20v-7M21 20H3"/>',
  shield: '<path d="M12 3 4 6v6c0 5 3.4 8.4 8 9.8 4.6-1.4 8-4.8 8-9.8V6z"/>',
  card: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 10h18M7 15h4"/>',
  percent: '<path d="M19 5 5 19"/><circle cx="7" cy="7" r="2.5"/><circle cx="17" cy="17" r="2.5"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  grid: '<rect x="4" y="4" width="7" height="7"/><rect x="13" y="4" width="7" height="7"/><rect x="4" y="13" width="7" height="7"/><rect x="13" y="13" width="7" height="7"/>',
  book: '<path d="M4 4h6a3 3 0 0 1 3 3v13a2 2 0 0 0-2-2H4zM20 4h-6a3 3 0 0 0-3 3"/><path d="M20 4v14h-7"/>',
  users: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c0-3.6 2.9-6 6.5-6s6.5 2.4 6.5 6M16 4.5a3.5 3.5 0 0 1 0 7M18 14c2.2.6 3.5 2.6 3.5 6"/>',
};

export function icon(name: string): Html {
  return raw(`<svg class="ic" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name] ?? ''}</svg>`);
}

const MEMBER_NAV = [
  { href: '/app', label: 'Overview', icon: 'home' },
  { href: '/app/transactions', label: 'Activity', icon: 'list' },
  { href: '/app/payments', label: 'Move money', icon: 'send' },
  { href: '/app/statements', label: 'Statements', icon: 'doc' },
  { href: '/app/account', label: 'Account', icon: 'user' },
];

const ADMIN_NAV = [
  { href: '/admin', label: 'Overview', icon: 'home' },
  { href: '/admin/members', label: 'Members', icon: 'users' },
  { href: '/admin/payments', label: 'Payments', icon: 'send' },
  { href: '/admin/treasury', label: 'Treasury', icon: 'bank' },
  { href: '/admin/interest', label: 'Interest', icon: 'percent' },
  { href: '/admin/cards', label: 'Cards', icon: 'card' },
  { href: '/admin/banking', label: 'Banking', icon: 'book' },
  { href: '/admin/risk', label: 'Risk', icon: 'shield' },
  { href: '/admin/reports', label: 'P&L & ledger', icon: 'chart' },
  { href: '/admin/audit', label: 'Audit', icon: 'clock' },
  { href: '/admin/compliance', label: 'Compliance', icon: 'lock' },
  { href: '/admin/modules', label: 'Modules', icon: 'grid' },
];

export function envBanner(): Html {
  if (config.isSandbox) {
    return html`<div class="env-banner sandbox" role="status"><strong>Sandbox</strong> — every balance, account, card and payment here is simulated. No real money moves.</div>`;
  }
  return html``;
}

export interface PageOpts { title: string; body: Html; area?: 'member' | 'admin' | 'public'; active?: string; wide?: boolean }

export function page(c: Context<AppEnv>, opts: PageOpts): string {
  const user = c.get('user');
  const session = c.get('session');
  const f = takeFlash(c);
  const area = opts.area ?? 'public';
  const nav = area === 'admin' ? ADMIN_NAV : area === 'member' ? MEMBER_NAV : [];
  const unread = user && session?.stage === 'active' ? unreadCount(user.id) : 0;
  const isActive = (href: string) => opts.active === href || (href !== '/app' && href !== '/admin' && (opts.active ?? '').startsWith(href));
  return html`<!DOCTYPE html>
<html lang="en-GB">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#0B1F3A">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="apple-mobile-web-app-title" content="Hobbs">
<meta name="robots" content="noindex, nofollow">
${session ? html`<meta name="csrf-token" content="${session.csrf_token}">` : ''}
<title>${opts.title} · Hobbs Financial</title>
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" href="/icons/icon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/icons/apple-touch-icon.png">
<link rel="stylesheet" href="/css/app.css">
<script src="/js/app.js" defer></script>
</head>
<body class="area-${area}">
${envBanner()}
<header class="topbar">
  <a class="brand" href="${area === 'admin' ? '/admin' : user ? '/app' : '/'}">${crest}<span><b>Hobbs</b> Financial</span></a>
  ${user && session?.stage === 'active' ? html`
  <div class="topbar-right">
    ${area === 'admin' ? html`<span class="role-tag">Administrator</span>` : ''}
    <a class="bell" href="${area === 'admin' ? '/admin/notifications' : '/app/notifications'}" aria-label="Notifications (${unread} unread)">${icon('bell')}${unread ? html`<span class="dot">${unread > 9 ? '9+' : unread}</span>` : ''}</a>
    <form method="post" action="/logout"><input type="hidden" name="_csrf" value="${session.csrf_token}"><button class="link-btn" type="submit">Sign out</button></form>
  </div>` : ''}
</header>
<div class="shell ${nav.length ? 'has-nav' : ''} ${area}">
  ${nav.length ? html`<nav class="sidenav ${area}" aria-label="Main">${nav.map((n) => html`<a href="${n.href}" class="${isActive(n.href) ? 'active' : ''}" ${isActive(n.href) ? raw('aria-current="page"') : ''}>${icon(n.icon)}<span>${n.label}</span></a>`)}</nav>` : ''}
  <main class="main ${opts.wide ? 'wide' : ''}" id="main">
    ${f ? html`<div class="flash ${f.kind}" role="${f.kind === 'err' ? 'alert' : 'status'}">${f.message}</div>` : ''}
    ${opts.body}
    <footer class="foot">
      <span>Hobbs Financial · Private family treasury</span>
      <span>Business date ${formatDate(today())} · ${config.isSandbox ? 'Sandbox environment' : 'Production'}</span>
    </footer>
  </main>
</div>
</body>
</html>`.value;
}

// ---------------------------------------------------------------- Components

export function pageHead(title: string, sub?: string | Html, actions?: Html): Html {
  return html`<div class="page-head"><div><h1>${title}</h1>${sub ? html`<p class="sub">${sub}</p>` : ''}</div>${actions ? html`<div class="actions">${actions}</div>` : ''}</div>`;
}

export function kpi(label: string, value: string | Html, sub?: string | Html, tone: 'default' | 'good' | 'warn' | 'bad' | 'gold' = 'default'): Html {
  return html`<div class="kpi ${tone}"><div class="kpi-label">${label}</div><div class="kpi-value">${value}</div>${sub ? html`<div class="kpi-sub">${sub}</div>` : ''}</div>`;
}

export function card(title: string | Html, body: Html, opts: { actions?: Html; cls?: string; id?: string } = {}): Html {
  return html`<section class="card ${opts.cls ?? ''}" ${opts.id ? raw(`id="${opts.id}"`) : ''}><div class="card-head"><h2>${title}</h2>${opts.actions ?? ''}</div><div class="card-body">${body}</div></section>`;
}

const STATUS_TONE: Record<string, string> = {
  pending_approval: 'warn', approved: 'info', submitted: 'info', completed: 'good', rejected: 'bad', failed: 'bad', cancelled: 'muted',
  posted: 'good', matched: 'good', unmatched: 'warn', ignored: 'muted', pending: 'warn', settled: 'good', reversed: 'muted',
  active: 'good', closed: 'muted', critical: 'bad', warning: 'warn', ok: 'good', low: 'good', medium: 'warn', high: 'bad',
  instant: 'good', notice: 'warn', locked: 'bad', fixed: 'info', variable: 'muted', simulated: 'sim', sandbox_api: 'sim', live: 'good',
};

export function badge(status: string, label?: string): Html {
  return html`<span class="badge ${STATUS_TONE[status] ?? 'muted'}">${label ?? status.replace(/_/g, ' ')}</span>`;
}

/** Marks figures that are not real money. */
export function simTag(isSimulated: boolean | number | string | null | undefined): Html {
  if (!isSimulated || isSimulated === 'live') return html``;
  return html`<span class="badge sim" title="Simulated data — not a real balance">${isSimulated === 'sandbox_api' ? 'Bank sandbox' : 'Simulated'}</span>`;
}

export function csrf(c: Context<AppEnv>): Html {
  return html`<input type="hidden" name="_csrf" value="${c.get('session')?.csrf_token ?? ''}">`;
}

export function totpField(label = 'Authenticator code'): Html {
  return html`<label class="field totp"><span>${label}</span><input name="totp" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required placeholder="123456"></label>`;
}

export function empty(text: string): Html {
  return html`<p class="empty">${text}</p>`;
}

export function moneyCell(pence: number, fmt: (p: number) => string): Html {
  return html`<td class="num ${pence < 0 ? 'neg' : ''}">${fmt(pence)}</td>`;
}
