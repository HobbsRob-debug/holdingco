import { html, raw, escapeHtml, type Html } from './html.ts';
import { formatGBP } from '../lib/money.ts';

/**
 * Server-rendered SVG charts: no client library, CSP-safe, print-friendly.
 * Hover tooltips come from data-tip attributes (public/js/app.js) with <title> fallback.
 * Series colours were checked with the colour validator (blue #2A5AA8, gold #B8862B).
 */
export const SERIES = ['#2A5AA8', '#B8862B'];
const GRID = '#E6E9EF';
const AXIS_TEXT = '#5B6478';
const NEG = '#B4232A';

function niceMax(v: number): number {
  if (v <= 0) return 1;
  const exp = Math.pow(10, Math.floor(Math.log10(v)));
  const f = v / exp;
  const nice = f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10;
  return nice * exp;
}

function axisMoney(pence: number): string {
  const p = Math.abs(pence / 100);
  const s = pence < 0 ? '−' : '';
  if (p >= 1_000_000) return `${s}£${(p / 1_000_000).toFixed(p % 1_000_000 ? 1 : 0)}m`;
  if (p >= 10_000) return `${s}£${Math.round(p / 1000)}k`;
  if (p >= 1000) return `${s}£${(p / 1000).toFixed(1)}k`;
  return `${s}£${Math.round(p)}`;
}

export interface LineSeries { name: string; points: { x: string; y: number; label?: string }[] }

/** Line chart over time (values in pence unless `format` is given). */
export function lineChart(series: LineSeries[], opts: { height?: number; title: string; format?: (v: number) => string; area?: boolean; xLabel?: (x: string) => string } = { title: '' }): Html {
  const W = 640, H = opts.height ?? 220, L = 56, R = 16, T = 14, B = 28;
  const fmt = opts.format ?? formatGBP;
  const all = series.flatMap((s) => s.points.map((p) => p.y));
  if (!all.length || all.every((v) => v === 0)) return html`<div class="chart-empty">No data yet</div>`;
  const min = Math.min(0, ...all);
  const max = niceMax(Math.max(...all) * 1.05);
  const n = Math.max(...series.map((s) => s.points.length));
  const x = (i: number) => L + (n <= 1 ? 0 : (i * (W - L - R)) / (n - 1));
  const y = (v: number) => T + (H - T - B) * (1 - (v - min) / (max - min || 1));
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => min + (max - min) * f);
  const pts0 = series[0].points;
  const step = Math.max(1, Math.ceil(n / 6));
  const xl = opts.xLabel ?? ((s: string) => s);

  let svg = `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${escapeHtml(opts.title)}" preserveAspectRatio="xMidYMid meet">`;
  for (const t of ticks) {
    svg += `<line x1="${L}" x2="${W - R}" y1="${y(t)}" y2="${y(t)}" stroke="${GRID}" stroke-width="1"/>`;
    svg += `<text x="${L - 8}" y="${y(t) + 4}" text-anchor="end" class="ax">${escapeHtml(opts.format ? fmt(t) : axisMoney(t))}</text>`;
  }
  pts0.forEach((p, i) => {
    if (i % step === 0 || i === n - 1) svg += `<text x="${x(i)}" y="${H - 8}" text-anchor="middle" class="ax">${escapeHtml(xl(p.x))}</text>`;
  });
  series.forEach((s, si) => {
    const c = SERIES[si % SERIES.length];
    const d = s.points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.y).toFixed(1)}`).join('');
    if (opts.area && si === 0) {
      svg += `<path d="${d}L${x(s.points.length - 1)},${y(min)}L${x(0)},${y(min)}Z" fill="${c}" fill-opacity="0.08"/>`;
    }
    svg += `<path d="${d}" fill="none" stroke="${c}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
    const last = s.points[s.points.length - 1];
    if (last) svg += `<circle cx="${x(s.points.length - 1)}" cy="${y(last.y)}" r="4" fill="${c}" stroke="#fff" stroke-width="2"/>`;
  });
  // Hover targets: one column per x, listing every series.
  const colW = (W - L - R) / Math.max(n - 1, 1);
  for (let i = 0; i < n; i++) {
    const tip = `${xl(pts0[i]?.x ?? '')}${series.map((s) => `\n${s.name}: ${s.points[i] ? fmt(s.points[i].y) : '—'}`).join('')}`;
    svg += `<rect class="hit" x="${x(i) - colW / 2}" y="${T}" width="${colW}" height="${H - T - B}" fill="transparent" data-tip="${escapeHtml(tip)}"><title>${escapeHtml(tip)}</title></rect>`;
  }
  svg += '</svg>';
  const legend = series.length > 1
    ? `<div class="legend">${series.map((s, i) => `<span><i class="sw" data-c="${i}"></i>${escapeHtml(s.name)}</span>`).join('')}</div>` : '';
  return raw(`<figure class="chart-wrap">${legend}${svg}</figure>`);
}

/** Column chart with a zero baseline; negative values drawn below it in red with a label. */
export function columnChart(data: { x: string; y: number; tip?: string }[], opts: { title: string; height?: number; width?: number; format?: (v: number) => string }): Html {
  const W = opts.width ?? 640, H = opts.height ?? 220, L = 56, R = 12, T = 14, B = 28;
  if (!data.length || data.every((d) => d.y === 0)) return html`<div class="chart-empty">No data yet</div>`;
  const fmt = opts.format ?? formatGBP;
  const maxV = niceMax(Math.max(0, ...data.map((d) => d.y)) * 1.1 || 1);
  const minV = Math.min(0, ...data.map((d) => d.y));
  const lo = minV < 0 ? -niceMax(-minV * 1.1) : 0;
  const y = (v: number) => T + (H - T - B) * (1 - (v - lo) / (maxV - lo));
  const band = (W - L - R) / data.length;
  const bw = Math.min(24, band * 0.6);
  let svg = `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${escapeHtml(opts.title)}">`;
  for (const f of [0, 0.25, 0.5, 0.75, 1]) {
    const v = lo + (maxV - lo) * f;
    svg += `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" stroke="${GRID}"/><text x="${L - 8}" y="${y(v) + 4}" text-anchor="end" class="ax">${escapeHtml(axisMoney(v))}</text>`;
  }
  svg += `<line x1="${L}" x2="${W - R}" y1="${y(0)}" y2="${y(0)}" stroke="#9AA3B5"/>`;
  data.forEach((d, i) => {
    const cx = L + band * i + band / 2;
    const top = y(Math.max(d.y, 0)), bot = y(Math.min(d.y, 0));
    const h = Math.max(bot - top, d.y === 0 ? 0 : 1);
    const r = Math.min(4, h / 2);
    const col = d.y < 0 ? NEG : SERIES[0];
    // Rounded data-end, square at the baseline.
    const path = d.y >= 0
      ? `M${cx - bw / 2},${bot}V${top + r}Q${cx - bw / 2},${top} ${cx - bw / 2 + r},${top}H${cx + bw / 2 - r}Q${cx + bw / 2},${top} ${cx + bw / 2},${top + r}V${bot}Z`
      : `M${cx - bw / 2},${top}V${bot - r}Q${cx - bw / 2},${bot} ${cx - bw / 2 + r},${bot}H${cx + bw / 2 - r}Q${cx + bw / 2},${bot} ${cx + bw / 2},${bot - r}V${top}Z`;
    const tip = d.tip ?? `${d.x}: ${fmt(d.y)}`;
    if (h > 0) svg += `<path d="${path}" fill="${col}"/>`;
    svg += `<rect class="hit" x="${L + band * i}" y="${T}" width="${band}" height="${H - T - B}" fill="transparent" data-tip="${escapeHtml(tip)}"><title>${escapeHtml(tip)}</title></rect>`;
    svg += `<text x="${cx}" y="${H - 8}" text-anchor="middle" class="ax">${escapeHtml(d.x)}</text>`;
  });
  svg += '</svg>';
  return raw(`<figure class="chart-wrap">${svg}</figure>`);
}

/** Horizontal magnitude bars (e.g. allocation by asset class), one hue, value at the tip. */
export function barList(items: { label: string; value: number; note?: string }[], opts: { format?: (v: number) => string; total?: number } = {}): Html {
  const fmt = opts.format ?? formatGBP;
  const max = Math.max(1, ...items.map((i) => Math.abs(i.value)));
  const total = opts.total ?? items.reduce((s, i) => s + i.value, 0);
  return html`<div class="barlist">${items.map((i) => {
    const w = Math.max(0, Math.round((Math.abs(i.value) / max) * 100));
    const pct = total > 0 ? ` · ${((i.value / total) * 100).toFixed(1)}%` : '';
    return html`<div class="barlist-row" data-tip="${`${i.label}: ${fmt(i.value)}${pct}`}">
      <div class="barlist-label">${i.label}${i.note ? html` <small>${i.note}</small>` : ''}</div>
      <svg class="barlist-bar" viewBox="0 0 100 10" preserveAspectRatio="none" aria-hidden="true"><rect x="0" y="0" width="100" height="10" rx="2" fill="#EEF1F6"/><rect x="0" y="0" width="${w}" height="10" rx="2" fill="${i.value < 0 ? NEG : SERIES[0]}"/></svg>
      <div class="barlist-value">${fmt(i.value)}<small>${pct}</small></div>
    </div>`;
  })}</div>`;
}

/** Meter for a ratio against a target (e.g. liquidity coverage). */
export function meter(value: number, target: number, max: number, label: string): Html {
  const pct = (v: number) => Math.max(0, Math.min(100, (v / max) * 100));
  const ok = value >= target;
  return raw(`<figure class="meter" data-tip="${escapeHtml(`${label}: ${value.toFixed(2)}× (target ${target.toFixed(2)}×)`)}">
    <svg viewBox="0 0 100 12" preserveAspectRatio="none" role="img" aria-label="${escapeHtml(label)}">
      <rect x="0" y="2" width="100" height="8" rx="4" fill="#EEF1F6"/>
      <rect x="0" y="2" width="${pct(value)}" height="8" rx="4" fill="${ok ? SERIES[0] : NEG}"/>
      <line x1="${pct(target)}" x2="${pct(target)}" y1="0" y2="12" stroke="${AXIS_TEXT}" stroke-width="0.6" stroke-dasharray="1.5 1"/>
    </svg>
    <figcaption>${escapeHtml(label)}: <strong>${value.toFixed(2)}×</strong> · target ${target.toFixed(2)}×</figcaption>
  </figure>`);
}
