/**
 * Scenarios & Stress Testing Renderer — builds the standalone
 * output/scenarios/index.html tab: a clickable 2x2 matrix built from
 * this week's two variables. Same design tokens as the Conglomerates/
 * Mega Trends tabs.
 */

import { writeFileSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..', '..');

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * @param {object} params
 * @param {object} params.variableA — { name, pole_a:{label}, pole_b:{label} }
 * @param {object} params.variableB — same shape
 * @param {object} params.matrix — { quadrants:[{pole_a,pole_b,narrative}x4], most_relevant_quadrant_index, rationale }
 * @param {string} params.dateStr — the Monday this matrix was built
 * @param {boolean} [params.isStale] — true if today isn't the week this matrix was built for (shown, not hidden — still this week's live matrix until the next Monday)
 * @returns {string} full HTML document
 */
export function renderScenariosHTML({ variableA, variableB, matrix, dateStr }) {
  if (!variableA || !variableB || !matrix) {
    return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Scenarios — MacroIntelligence</title>
<style>body{font-family:ui-monospace,monospace;background:#fafaf7;color:#0a0a14;padding:40px 20px;max-width:700px;margin:0 auto;}</style>
</head><body><h1>Scenarios & Stress Testing</h1><p>This week's matrix hasn't been built yet — check back Monday.</p></body></html>`;
  }

  const quadrantsHtml = matrix.quadrants.map((q, i) => {
    const relevant = i === matrix.most_relevant_quadrant_index;
    return `<div class="quad${relevant ? ' relevant' : ''}" data-index="${i}">
      <div class="quad-poles">${esc(q.pole_a)} <span class="plus">+</span> ${esc(q.pole_b)}</div>
      ${relevant ? '<div class="quad-badge">This week’s spotlight</div>' : ''}
      <div class="quad-narrative">${esc(q.narrative)}</div>
    </div>`;
  }).join('\n');

  const rationale = matrix.rationale ? `<p class="rationale"><b>Why this quadrant, this week:</b> ${esc(matrix.rationale)}</p>` : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Scenarios — MacroIntelligence</title>
<style>
@import url('https://fonts.googleapis.com/css2?family=Syne:wght@500;600;700&family=DM+Mono:wght@400;500&display=swap');
:root{--ink:#0a0a14;--paper:#fafaf7;--muted:#6b6b78;--accent:#1a00cc;--rule:#e6e6e0;}
*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--ink);font-family:'DM Mono',ui-monospace,monospace;font-size:13.5px;line-height:1.55;padding:24px 20px 60px;max-width:900px;margin:0 auto;}
h1{font-family:'Syne',ui-sans-serif,system-ui;font-weight:700;font-size:26px;margin:0 0 4px;letter-spacing:-0.01em;color:var(--accent);}
.subtitle{color:var(--muted);font-size:12px;margin-bottom:8px;}
.eyebrow{font-family:'Syne',ui-sans-serif,system-ui;font-size:11px;letter-spacing:0.08em;text-transform:uppercase;color:var(--muted);margin:20px 0 10px;}
.axis-label{font-family:'Syne',ui-sans-serif,system-ui;font-weight:600;font-size:13px;color:var(--ink);}
.rationale{background:#fff;border-left:3px solid var(--accent);padding:10px 14px;margin:16px 0;border-radius:0 8px 8px 0;}
.matrix-wrap{display:grid;grid-template-columns:1fr 1fr;gap:14px;margin:18px 0;}
@media (max-width:560px){.matrix-wrap{grid-template-columns:1fr;}}
.quad{background:#fff;border:1px solid var(--rule);border-radius:12px;padding:16px;cursor:pointer;transition:box-shadow 0.15s;}
.quad:hover{box-shadow:0 2px 10px rgba(0,0,0,0.06);}
.quad.relevant{border:2px solid var(--accent);box-shadow:0 2px 12px rgba(26,0,204,0.1);}
.quad-poles{font-family:'Syne',ui-sans-serif,system-ui;font-weight:600;font-size:13px;margin-bottom:8px;}
.quad .plus{color:var(--accent);}
.quad-badge{display:inline-block;font-family:'Syne',ui-sans-serif,system-ui;font-size:10px;font-weight:600;letter-spacing:0.05em;text-transform:uppercase;background:var(--accent);color:#fff;border-radius:20px;padding:3px 10px;margin-bottom:8px;}
.quad-narrative{display:none;color:#333;}
.quad.open .quad-narrative,.quad.relevant .quad-narrative{display:block;}
</style>
</head>
<body>
<h1>Scenarios &amp; Stress Testing</h1>
<div class="subtitle">Low-probability, high-impact variables — a 2&times;2 matrix for this week (built ${esc(dateStr)}). Tap any quadrant to read it.</div>

<div class="eyebrow">This week's variables</div>
<div><span class="axis-label">${esc(variableA.name)}</span> &times; <span class="axis-label">${esc(variableB.name)}</span></div>

${rationale}

<div class="matrix-wrap">
${quadrantsHtml}
</div>

<script>
document.querySelectorAll('.quad').forEach(q => {
  q.addEventListener('click', () => q.classList.toggle('open'));
});
</script>
</body>
</html>`;
}

/**
 * Render and write output/scenarios/index.html. When called on a
 * non-Monday with no pick (ScenarioArchitect skipped), this leaves the
 * PREVIOUSLY committed file untouched — only call this when there's a
 * fresh matrix (i.e. the architect didn't skip) to avoid overwriting a
 * good week's matrix with a "come back Monday" placeholder mid-week.
 */
export function writeScenariosPage(params) {
  const html = renderScenariosHTML(params);
  const outDir = join(ROOT, 'output', 'scenarios');
  mkdirSync(outDir, { recursive: true });
  const outputPath = join(outDir, 'index.html');
  writeFileSync(outputPath, html);
  return { outputPath, sizeBytes: Buffer.byteLength(html) };
}
