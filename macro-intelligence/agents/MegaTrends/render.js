/**
 * Mega Trends Renderer — builds the standalone output/megatrends/index.html
 * tab. Same design tokens as the Conglomerates tab (Syne + DM Mono, the
 * established palette) — the Charter's "never rebuild the CSS" rule is
 * about the MAIN dashboard template; this is a new standalone tab, same
 * convention Conglomerates already set.
 */

import { writeFileSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..', '..');

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const CATEGORY_LABELS = {
  consumer: 'Consumer', technology: 'Technology', policy: 'Policy',
  climate: 'Climate', other: 'Other',
};
const CATEGORY_COLORS = {
  consumer: '#1a00cc', technology: '#6b1acc', policy: '#b0700f',
  climate: '#0a8a3a', other: '#6b6b78',
};

function trendCard(t, { hero = false } = {}) {
  const color = CATEGORY_COLORS[t.category] || '#6b6b78';
  return `<div class="trend-card${hero ? ' hero' : ''}" data-category="${esc(t.category)}">
    <div class="trend-cat" style="color:${color};border-color:${color}">${esc(CATEGORY_LABELS[t.category] || t.category)}</div>
    <h3>${esc(t.name)}</h3>
    <p class="trend-desc">${esc(t.description)}</p>
    <p class="trend-why"><b>Why now:</b> ${esc(t.why_it_matters_now)}</p>
    ${t.india_relevance ? `<p class="trend-india"><b>India:</b> ${esc(t.india_relevance)}</p>` : ''}
    <p class="trend-source">${esc(t.source)}</p>
  </div>`;
}

/**
 * @param {object} params
 * @param {object[]} params.allTrends — full curated bank (loadMegaTrends())
 * @param {object} params.todaysPick — { trend, bridgeSentence } from MegaTrendCurator
 * @param {string} params.dateStr
 * @returns {string} full HTML document
 */
export function renderMegaTrendsHTML({ allTrends, todaysPick, dateStr }) {
  const trend = todaysPick?.trend;
  const bridge = todaysPick?.bridgeSentence;

  const heroHtml = trend ? `
  <section class="hero-section">
    <div class="eyebrow">Today's Mega Trend — ${esc(dateStr)}</div>
    ${trendCard(trend, { hero: true })}
    ${bridge ? `<p class="bridge">${esc(bridge)}</p>` : ''}
  </section>` : `<section class="hero-section"><p>No pick yet for today.</p></section>`;

  const cardsHtml = allTrends.map(t => trendCard(t)).join('\n');

  const categoriesPresent = [...new Set(allTrends.map(t => t.category))];
  const filterButtons = ['all', ...categoriesPresent]
    .map(c => `<button class="filter-btn${c === 'all' ? ' active' : ''}" data-filter="${esc(c)}">${c === 'all' ? 'All' : esc(CATEGORY_LABELS[c] || c)}</button>`)
    .join('\n');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Mega Trends — MacroIntelligence</title>
<style>
@import url('https://fonts.googleapis.com/css2?family=Syne:wght@500;600;700&family=DM+Mono:wght@400;500&display=swap');
:root{--ink:#0a0a14;--paper:#fafaf7;--muted:#6b6b78;--accent:#1a00cc;--rule:#e6e6e0;}
*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--ink);font-family:'DM Mono',ui-monospace,monospace;font-size:13.5px;line-height:1.55;padding:24px 20px 60px;max-width:900px;margin:0 auto;}
h1{font-family:'Syne',ui-sans-serif,system-ui;font-weight:700;font-size:26px;margin:0 0 4px;letter-spacing:-0.01em;color:var(--accent);}
.subtitle{color:var(--muted);font-size:12px;margin-bottom:24px;}
.eyebrow{font-family:'Syne',ui-sans-serif,system-ui;font-size:11px;letter-spacing:0.08em;text-transform:uppercase;color:var(--muted);margin-bottom:10px;}
.hero-section{margin-bottom:32px;padding-bottom:24px;border-bottom:2px solid var(--rule);}
.bridge{font-style:italic;color:var(--ink);background:#fff;border-left:3px solid var(--accent);padding:10px 14px;margin-top:12px;border-radius:0 8px 8px 0;}
.trend-card{background:#fff;border:1px solid var(--rule);border-radius:12px;padding:16px 18px;margin-bottom:14px;}
.trend-card.hero{border-width:2px;border-color:var(--accent);box-shadow:0 2px 10px rgba(26,0,204,0.08);}
.trend-cat{display:inline-block;font-family:'Syne',ui-sans-serif,system-ui;font-size:10px;font-weight:600;letter-spacing:0.06em;text-transform:uppercase;border:1px solid;border-radius:20px;padding:3px 10px;margin-bottom:8px;}
.trend-card h3{font-family:'Syne',ui-sans-serif,system-ui;font-weight:600;font-size:16px;margin:0 0 8px;}
.trend-desc{margin:0 0 8px;}
.trend-why,.trend-india{margin:0 0 6px;color:#333;}
.trend-source{margin:8px 0 0;color:var(--muted);font-size:11px;}
.filter-bar{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:18px;}
.filter-btn{font-family:'Syne',ui-sans-serif,system-ui;font-size:11px;text-transform:uppercase;letter-spacing:0.04em;background:#fff;border:1px solid var(--rule);border-radius:20px;padding:6px 14px;cursor:pointer;color:var(--muted);}
.filter-btn.active{background:var(--accent);color:#fff;border-color:var(--accent);}
.trend-card.hidden{display:none;}
</style>
</head>
<body>
<h1>Mega Trends</h1>
<div class="subtitle">Curated from BCG, Bain, McKinsey, Goldman Sachs, Blackstone, BlackRock, WEF, IMF and other credible sources — one spotlighted daily.</div>
${heroHtml}
<div class="eyebrow">Browse the full bank (${allTrends.length} trends)</div>
<div class="filter-bar">
${filterButtons}
</div>
<div id="trend-list">
${cardsHtml}
</div>
<script>
document.querySelectorAll('.filter-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.filter-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    const f = btn.dataset.filter;
    document.querySelectorAll('#trend-list .trend-card').forEach(card => {
      card.classList.toggle('hidden', f !== 'all' && card.dataset.category !== f);
    });
  });
});
</script>
</body>
</html>`;
}

/**
 * Render and write output/megatrends/index.html. Same signature as
 * renderMegaTrendsHTML; returns the written path + size like
 * ConglomeratesTracker's Publisher/render.js does.
 */
export function writeMegaTrendsPage(params) {
  const html = renderMegaTrendsHTML(params);
  const outDir = join(ROOT, 'output', 'megatrends');
  mkdirSync(outDir, { recursive: true });
  const outputPath = join(outDir, 'index.html');
  writeFileSync(outputPath, html);
  return { outputPath, sizeBytes: Buffer.byteLength(html) };
}
