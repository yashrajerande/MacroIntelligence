#!/usr/bin/env node
/**
 * MacroIntelligence Corp — Pre-flight Test Suite
 *
 * Runs before every pipeline execution. Zero LLM cost.
 * Catches schema inconsistencies, normalizer bugs, and render issues
 * before they burn API credits.
 *
 * Usage: node test.js
 * Exit code 0 = all pass, 1 = failures found
 */

import { INDICATOR_SCHEMA, SLUG_MAP, HISTORICAL_RANGES, INDICATOR_FRESHNESS, INVERSE_INDICATORS, VALID_SLUGS } from './src/utils/indicator-schema.js';
import { normalizeValue, normalizeAllIndicators } from './src/utils/unit-normalizer.js';
import { classifyAll } from './agents/Analysis/RegimeClassifier/skills/regime-logic.js';
import { row, fillId, fillTbody, fillTickerData } from './agents/Production/DashboardRenderer/skills/template-filler.js';
import { trendSuffix } from './src/utils/trend-context.js';
import { computeImpulse, classifyQuadrant, QUADRANT_LABELS } from './src/utils/credit-impulse.js';
import { MARKET_SLUGS, RE_SLUGS, LEVERAGE_SLUGS, NON_TRADING_MAX_AGE_DAYS, readCache, getCachedIndicators, migrateCacheStamps, backfillFromCache, healFutureVintages } from './src/utils/data-cache.js';
import { isVintageInFuture } from './src/utils/vintage.js';
import { scanBannedNames, scrubBannedNames, scrubReaderSurfaces } from './src/utils/banned-names.js';
import { classifyModelError, isTerminalModelError, retryDelaysFor, preflightModelCheck, alreadyPublished, formatFailureAlert, formatBudgetAlertEmail } from './src/utils/resilience.js';
import { writeFileSync as writeTmp, mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { LeverageAnalyzer } from './agents/Analysis/LeverageAnalyzer/analyze.js';
import { CreditCycleAnalyzer } from './agents/Analysis/CreditCycleAnalyzer/analyze.js';
import { SECTOR_BOOK, T as LENS_T } from './agents/Analysis/CreditCycleAnalyzer/skills/lending-rules.js';
import { rankRiskSignals, getStreak, classifyRiskSeverity } from './src/utils/risk-tracker.js';
import { classifyGlobalRegime } from './src/utils/global-regime.js';
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));

let pass = 0;
let fail = 0;
let section = '';

function describe(name) {
  section = name;
  console.log(`\n── ${name} ──`);
}

function assert(condition, msg) {
  if (condition) {
    pass++;
  } else {
    fail++;
    console.error(`  ✗ FAIL: ${msg}`);
  }
}

// ═══════════════════════════════════════════════════════════════════
// 1. SCHEMA INTEGRITY
// ═══════════════════════════════════════════════════════════════════
describe('Schema Integrity');

const schemaKeys = Object.keys(INDICATOR_SCHEMA);
assert(schemaKeys.length === 125, `Expected 125 indicators, got ${schemaKeys.length}`);

const REQUIRED_FIELDS = ['name', 'section', 'sub_section', 'unit', 'unit_desc', 'data_type', 'expected_range', 'p50', 'inverse', 'frequency'];
const VALID_DATA_TYPES = new Set(['percentage', 'index', 'currency', 'count', 'ratio', 'price']);
const VALID_FREQUENCIES = new Set(['daily', 'monthly', 'quarterly']);
const VALID_SECTIONS = new Set(['S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'S8', 'S9', 'S11']);

for (const [slug, def] of Object.entries(INDICATOR_SCHEMA)) {
  for (const field of REQUIRED_FIELDS) {
    assert(def[field] !== undefined && def[field] !== null, `${slug} missing required field: ${field}`);
  }
  assert(VALID_DATA_TYPES.has(def.data_type), `${slug} invalid data_type: ${def.data_type}`);
  assert(VALID_FREQUENCIES.has(def.frequency), `${slug} invalid frequency: ${def.frequency}`);
  assert(VALID_SECTIONS.has(def.section), `${slug} invalid section: ${def.section}`);
  assert(typeof def.inverse === 'boolean', `${slug} inverse must be boolean, got ${typeof def.inverse}`);
  assert(Array.isArray(def.expected_range) && def.expected_range.length === 2, `${slug} expected_range must be [min, max]`);
  assert(def.expected_range[0] < def.expected_range[1], `${slug} range min (${def.expected_range[0]}) must be < max (${def.expected_range[1]})`);
  assert(def.p50 >= def.expected_range[0] && def.p50 <= def.expected_range[1], `${slug} p50 (${def.p50}) must be within expected_range [${def.expected_range}]`);
}

// ═══════════════════════════════════════════════════════════════════
// 2. DERIVED EXPORTS CONSISTENCY
// ═══════════════════════════════════════════════════════════════════
describe('Derived Exports');

assert(Object.keys(SLUG_MAP).length === 125, `SLUG_MAP should have 125 entries, got ${Object.keys(SLUG_MAP).length}`);
assert(Object.keys(HISTORICAL_RANGES).length === 125, `HISTORICAL_RANGES should have 125 entries, got ${Object.keys(HISTORICAL_RANGES).length}`);
assert(Object.keys(INDICATOR_FRESHNESS).length === 125, `INDICATOR_FRESHNESS should have 125 entries, got ${Object.keys(INDICATOR_FRESHNESS).length}`);
assert(VALID_SLUGS.length === 125, `VALID_SLUGS should have 125 entries, got ${VALID_SLUGS.length}`);
assert(INVERSE_INDICATORS.size > 20, `INVERSE_INDICATORS should have 20+ entries, got ${INVERSE_INDICATORS.size}`);

// Every schema slug must appear in all derived exports
for (const slug of schemaKeys) {
  assert(SLUG_MAP[slug] !== undefined, `${slug} missing from SLUG_MAP`);
  assert(HISTORICAL_RANGES[slug] !== undefined, `${slug} missing from HISTORICAL_RANGES`);
  assert(INDICATOR_FRESHNESS[slug] !== undefined, `${slug} missing from INDICATOR_FRESHNESS`);
  assert(VALID_SLUGS.includes(slug), `${slug} missing from VALID_SLUGS`);
}

// SLUG_MAP fields
for (const [slug, meta] of Object.entries(SLUG_MAP)) {
  assert(meta.section, `SLUG_MAP[${slug}] missing section`);
  assert(meta.indicator_name, `SLUG_MAP[${slug}] missing indicator_name`);
  assert(meta.unit, `SLUG_MAP[${slug}] missing unit`);
}

// HISTORICAL_RANGES structure
for (const [slug, range] of Object.entries(HISTORICAL_RANGES)) {
  assert(typeof range.min === 'number', `HISTORICAL_RANGES[${slug}] missing min`);
  assert(typeof range.max === 'number', `HISTORICAL_RANGES[${slug}] missing max`);
  assert(typeof range.p50 === 'number', `HISTORICAL_RANGES[${slug}] missing p50`);
  assert(range.min < range.max, `HISTORICAL_RANGES[${slug}] min >= max`);
  // scorePct10y()'s piecewise interpolation assumes strict monotonicity.
  // This broke for any schema entry whose hand-set p50 wasn't near the
  // middle of its [min,max] range (found live on pmi_composite and 14
  // other indicators — a 0.2-unit value wobble jumped pct_10y by 32
  // points because the old derivation split p10/p25/p75/p90 across the
  // full range independently of p50, rather than anchored on it).
  assert(range.min <= range.p10 && range.p10 <= range.p25 && range.p25 <= range.p50 &&
    range.p50 <= range.p75 && range.p75 <= range.p90 && range.p90 <= range.max,
    `HISTORICAL_RANGES[${slug}] must be monotonic (min≤p10≤p25≤p50≤p75≤p90≤max), got ${JSON.stringify(range)}`);
}

// ═══════════════════════════════════════════════════════════════════
// 3. UNIT NORMALIZER
// ═══════════════════════════════════════════════════════════════════
describe('Unit Normalizer');

// GST monthly: 20064 (hundreds of crore) → should be corrected to 200640
const gstResult = normalizeValue('gst_month', 20064);
assert(gstResult.corrected === true, `gst_month 20064 should be corrected`);
assert(gstResult.value === 200640, `gst_month 20064 should become 200640, got ${gstResult.value}`);

// GST YTD: 222709 → should be corrected
const gstYtdResult = normalizeValue('gst_ytd', 222709);
assert(gstYtdResult.corrected === true, `gst_ytd 222709 should be corrected`);
assert(gstYtdResult.value === 2227090, `gst_ytd 222709 should become 2227090, got ${gstYtdResult.value}`);

// INR/USD inverted: 0.0108 → ~92.59
const inrResult = normalizeValue('inr_usd', 0.0108);
assert(inrResult.corrected === true, `inr_usd 0.0108 should be corrected (inverted)`);
assert(inrResult.value > 90 && inrResult.value < 95, `inr_usd should be ~92.59, got ${inrResult.value}`);

// HPI wrong metric: 5.9 (YoY %) → should be discarded (null)
const hpiResult = normalizeValue('hpi_mumbai', 5.9);
assert(hpiResult.corrected === true, `hpi_mumbai 5.9 should be corrected`);
assert(hpiResult.value === null, `hpi_mumbai 5.9 should be discarded (null), got ${hpiResult.value}`);

// Gold INR/gram: 2 → should be corrected to 20
const goldResult = normalizeValue('gold_inr_gram', 2);
assert(goldResult.corrected === true, `gold_inr_gram 2 should be corrected`);

// Unsold inventory: 601 (in thousands) → should be corrected to 601000
const invResult = normalizeValue('re_unsold_inventory', 601);
assert(invResult.corrected === true, `re_unsold_inventory 601 should be corrected`);
assert(invResult.value === 601000, `re_unsold_inventory should become 601000, got ${invResult.value}`);

// Corp bond: 6051 → 60510 (×10 to the median; the old ×100 fabricated a
// 9× boom — the p50 guard rejects corrections that move AWAY from p50)
const corpResult = normalizeValue('corp_bond_issuance', 6051);
assert(corpResult.corrected === true, `corp_bond_issuance 6051 should be corrected`);
assert(corpResult.value === 60510, `corp_bond_issuance 6051 should become 60510 (median-anchored), got ${corpResult.value}`);
// The p50 guard itself: a hard-rule "fix" that lands FARTHER from the
// median than the original must be rejected (a genuinely weak print must
// not be scaled into a fabricated boom).
const weakGst = normalizeValue('gst_month', 49000); // detect window is 10k-50k; ×10 → 490000 (range max 250000, p50 160000)
assert(weakGst.corrected === false || Math.abs(weakGst.value - 160000) < Math.abs(49000 - 160000),
  `Hard-rule corrections must never move the value farther from p50: ${JSON.stringify(weakGst)}`);

// Normal value should NOT be corrected
const niftyResult = normalizeValue('nifty50', 23000);
assert(niftyResult.corrected === false, `nifty50 23000 should not be corrected`);
assert(niftyResult.value === 23000, `nifty50 should remain 23000`);

// Null input should pass through
const nullResult = normalizeValue('cpi_headline', null);
assert(nullResult.corrected === false, `null value should not be corrected`);

// normalizeAllIndicators batch test
const mockIndicators = {
  gst_month: { value: 20064, value_str: '20064' },
  nifty50: { value: 23000, value_str: '23000' },
  inr_usd: { value: 0.0108, value_str: '0.0108' },
};
const batchResult = normalizeAllIndicators(mockIndicators);
assert(batchResult.corrected === 2, `Batch should correct 2 indicators, got ${batchResult.corrected}`);
assert(mockIndicators.gst_month.value === 200640, `Batch: gst_month should be 200640`);
assert(mockIndicators.nifty50.value === 23000, `Batch: nifty50 should remain 23000`);

// --- API-source guard: Yahoo/FRED values have known units — never rescale
const nikkeiApi = normalizeValue('nikkei225', 68257, 'Yahoo Finance');
assert(nikkeiApi.corrected === false && nikkeiApi.value === 68257,
  `nikkei225 68257 from Yahoo must pass through untouched, got ${nikkeiApi.value}`);
const cpiApi = normalizeValue('us_cpi', 332.4, 'FRED');
assert(cpiApi.corrected === false && cpiApi.value === 332.4,
  `us_cpi from FRED must never be scale-fabricated, got ${cpiApi.value}`);
const goldDerived = normalizeValue('gold_inr_gram', 13816, 'Derived (Yahoo Finance)');
assert(goldDerived.corrected === false,
  `derived gold_inr_gram must not be rescaled, got ${JSON.stringify(goldDerived)}`);

// --- Inversion still applies to API sources (Yahoo INRUSD=X is USD-per-INR)
const inrApi = normalizeValue('inr_usd', 0.0105, 'Yahoo Finance');
assert(inrApi.corrected === true && inrApi.value > 90 && inrApi.value < 100,
  `inr_usd from Yahoo must still invert, got ${inrApi.value}`);

// --- Inversion must also fix previous/direction in batch mode
const invBatch = {
  inr_usd: { value: 0.0105, value_str: '0.0105', previous: 0.0106, direction: 'down', source: 'Yahoo Finance' },
};
normalizeAllIndicators(invBatch);
assert(invBatch.inr_usd.value > 90, `Batch inversion: value must be INR-per-USD scale`);
assert(invBatch.inr_usd.previous > 90,
  `Batch inversion: previous must be inverted to same scale, got ${invBatch.inr_usd.previous}`);
assert(invBatch.inr_usd.direction === 'up',
  `Batch inversion: rupee weakening (0.0106→0.0105 USD/INR) must show direction=up on INR/USD scale, got ${invBatch.inr_usd.direction}`);

// ═══════════════════════════════════════════════════════════════════
// 4. REGIME CLASSIFIER (PURE CODE)
// ═══════════════════════════════════════════════════════════════════
describe('Regime Classifier');

const mockIndicatorsRegime = {
  india_gdp_yoy: { value: 7.8 },
  pmi_composite: { value: 56.2 },
  cpi_headline: { value: 3.2 },
  fuel_inflation: { value: 2.1 },
  bank_credit_growth: { value: 14.3 },
  cd_ratio: { value: 83.04 },
  rbi_repo_rate: { value: 6.0, previous: 6.25 },
  iip_capgoods: { value: 12.3 },
  capacity_utilisation: { value: 76.2 },
  gst_month: { value: 200000 },
  pv_sales: { value: 15 },
};

const regimeResult = classifyAll(mockIndicatorsRegime);
assert(regimeResult.length === 6, `classifyAll should return 6 dimensions, got ${regimeResult.length}`);

const VALID_BADGE_TYPES = new Set(['b-exp', 'b-slow', 'b-risk', 'b-neu']);
for (const r of regimeResult) {
  assert(VALID_BADGE_TYPES.has(r.badge_type), `${r.dimension} invalid badge_type: ${r.badge_type}`);
  assert(r.metric_summary && r.metric_summary.length > 0, `${r.dimension} missing metric_summary`);
  assert(r.dimension, `Regime entry missing dimension`);
}

// CD ratio > 80 should trigger risk
const creditRegime = regimeResult.find(r => r.dimension === 'credit');
assert(creditRegime.badge_type === 'b-risk', `CD ratio 83.04 should be b-risk, got ${creditRegime.badge_type}`);

// Growth with GDP 7.8 + PMI 56.2 should be expansion
const growthRegime = regimeResult.find(r => r.dimension === 'growth');
assert(growthRegime.badge_type === 'b-exp', `GDP 7.8 + PMI 56.2 should be b-exp, got ${growthRegime.badge_type}`);

// Policy with rate cut (6.0 from 6.25) should be easing
const policyRegime = regimeResult.find(r => r.dimension === 'policy');
assert(policyRegime.badge_type === 'b-exp', `Rate cut 6.25→6.0 should be b-exp (easing), got ${policyRegime.badge_type}`);

// ═══════════════════════════════════════════════════════════════════
// 5. TEMPLATE FILLER
// ═══════════════════════════════════════════════════════════════════
describe('Template Filler');

// Normal indicator row
const normalRow = row('Nifty 50', '23000', '22800', 'up', '↑ +0.88%', 72, 'mid', 'nifty50');
assert(normalRow.includes('arr up'), `Normal up arrow should have class "arr up"`);
assert(normalRow.includes('pct-mid'), `Mid tier should have class "pct-mid"`);

// Inverse indicator row (cd_ratio — up is bad)
const inverseRow = row('CD Ratio', '83.04', '82.5', 'up', '↑ +0.65%', 92, 'hi', 'cd_ratio');
assert(inverseRow.includes('arr dn'), `Inverse up arrow should have class "arr dn" (red)`);
assert(inverseRow.includes('pct-lo'), `Inverse hi tier should have class "pct-lo" (red)`);

// Inverse indicator down is good
const inverseDownRow = row('CPI Headline', '4.2', '5.1', 'down', '↓ -17.6%', 30, 'lo', 'cpi_headline');
assert(inverseDownRow.includes('arr up'), `Inverse down arrow should have class "arr up" (green)`);
assert(inverseDownRow.includes('pct-hi'), `Inverse lo tier should have class "pct-hi" (green)`);

// fillId with dollar signs (the old $ backreference bug)
const testHtml = '<span id="test-val">placeholder</span>';
const filled = fillId(testHtml, 'test-val', 'Brent $109.32 | DXY 99.92');
assert(filled.includes('Brent $109.32'), `fillId should preserve dollar amounts`);

// --- fillTickerData: generated objects must match the template's consumer
// shape ({label, value, change, dir}) — omitting `dir` printed a literal
// "undefined" arrow in the live ticker strip (seen in production 4 Sep).
const tickerHtml = fillTickerData(
  'const tickerData = [\n  {label:"X", value:"—", change:"—", dir:"flat"},\n];',
  {
    sensex: { value: 76152.86, value_str: '76152.86', change_pct: -0.55, direction: 'down' },
    nifty50: { value: 23873.45, value_str: '23873.45', change_pct: 0.36, direction: 'up' },
    bdi: { value: 0, value_str: 'Awaited', change_pct: 0, direction: 'flat', fetch_error: 'HTTP 404' },
    no_change: { value: 5.5, value_str: '5.5', direction: 'flat' },
  }
);
assert(tickerHtml.includes('"dir":"down"'), `Ticker items must carry a dir field (template reads am[d.dir])`);
assert(tickerHtml.includes('"dir":"up"'), `Ticker dir must reflect direction`);
assert(!tickerHtml.includes('undefined'), `Ticker output must never contain the string "undefined": ${tickerHtml.slice(0, 200)}`);
assert(!tickerHtml.includes('Awaited'), `Failed fetches must be excluded from the ticker, not shown as "Awaited"`);
assert(tickerHtml.includes('"change":"—"'), `Missing change_pct must render as an em-dash, not "undefined%"`);
// Items are JSON.stringify'd — a quote in a fetched value_str must not
// produce a syntax error that kills the whole inline <script>.
const quoteTicker = fillTickerData(
  'const tickerData = [\n  {label:"X", value:"—", change:"—", dir:"flat"},\n];',
  { weird: { value: 1, value_str: '1" onload="x', change_pct: 0, direction: 'flat' } }
);
assert(quoteTicker.includes('\\"'), `Quotes in value_str must be JSON-escaped, got: ${quoteTicker.slice(0, 160)}`);

// --- Sparklines
const sparkSeries = Array.from({ length: 10 }, (_, i) => ({ d: `2026-07-0${(i % 9) + 1}`, v: 100 + i * 2 }));
const sparkRow = row('Nifty 50', '23000', '22800', 'up', '↑ +0.88%', 72, 'mid', 'nifty50', 23000,
  { mean: 110, stddev: 6, min: 100, max: 118, series: sparkSeries });
assert(sparkRow.includes('class="spark"'), `Row with series must render a sparkline SVG`);
assert(sparkRow.includes('#007a52'), `Rising positive-polarity sparkline must be green`);
const sparkRowInv = row('CPI Headline', '4.2', '5.1', 'down', '', 30, 'lo', 'cpi_headline', 4.2,
  { mean: 4.5, stddev: 0.3, min: 4, max: 5.2, series: sparkSeries });
assert(sparkRowInv.includes('#cc0033'), `Rising inverse-polarity sparkline must be red`);
const noSparkRow = row('Nifty 50', '23000', '22800', 'up', '↑ +0.88%', 72, 'mid', 'nifty50', 23000,
  { mean: 110, stddev: 6, min: 100, max: 118 });
assert(!noSparkRow.includes('class="spark"'), `Row without series must not render a sparkline`);

// --- Trend context
const trendRanges = {
  gst_month: { series: [
    { d: '2026-04-01', v: 158000 }, { d: '2026-04-02', v: 158000 },  // consecutive dup collapses
    { d: '2026-05-01', v: 161000 }, { d: '2026-06-01', v: 164000 }, { d: '2026-07-01', v: 168000 },
  ] },
};
const suffix = trendSuffix('gst_month', trendRanges);
assert(suffix.includes('recent:'), `trendSuffix must emit a recent: sequence, got "${suffix}"`);
assert(suffix.includes('rising 3 in a row'), `4 distinct rising prints = "rising 3 in a row", got "${suffix}"`);
assert(!suffix.includes('158000→158000'), `Consecutive duplicate prints must collapse`);
assert(trendSuffix('gst_month', null) === '', `trendSuffix without ranges must return ''`);
assert(trendSuffix('unknown_slug', trendRanges) === '', `trendSuffix for unknown slug must return ''`);
// The content between > and </ should be the new value, not contain duplicate id=
const filledContent = filled.match(/id="test-val"[^>]*>([\s\S]*?)<\//)?.[1] || '';
assert(!filledContent.includes('id='), `fillId content should not contain leaked id= attribute`);

// fillId with backreference-like patterns
const testHtml2 = '<span id="exec-01">old</span>';
const filled2 = fillId(testHtml2, 'exec-01', 'WTI $14.88/bbl at the 98th percentile');
assert(filled2.includes('$14.88'), `fillId should handle $14 without backreference`);
const filled2Content = filled2.match(/id="exec-01"[^>]*>([\s\S]*?)<\//)?.[1] || '';
assert(!filled2Content.includes('id='), `fillId exec content should not contain leaked id=`);

// ═══════════════════════════════════════════════════════════════════
// 6. TEMPLATE HTML INTEGRITY
// ═══════════════════════════════════════════════════════════════════
describe('Template HTML');

let template;
try {
  template = readFileSync(join(__dirname, 'template', 'macro-intelligence-light.html'), 'utf-8');
  assert(template.length > 50000, `Template should be > 50KB, got ${template.length}`);
} catch {
  assert(false, 'Template file not found at template/macro-intelligence-light.html');
  template = '';
}

if (template) {
  // Key element IDs must exist
  const requiredIds = [
    'snap-verdict', 'snap-india', 'snap-global', 'snap-risk',
    'header-date', 'footer-date', 's1-badge', 's1-summary',
    'sig1-title', 'sig2-title', 'sig3-title', 'sig4-title',
    'sig5-title', 'sig6-title', 'sig7-title',
    'exec-01', 'exec-02', 'exec-03', 'exec-04', 'exec-05',
    'sc-base-name', 'sc-bull-name', 'sc-bear-name',
    'cost-tag',
  ];
  for (const id of requiredIds) {
    assert(template.includes(`id="${id}"`), `Template missing element id="${id}"`);
  }

  // Regime card IDs
  for (const dim of ['growth', 'infl', 'credit', 'policy', 'capex', 'cons']) {
    assert(template.includes(`id="rc-${dim}-m"`), `Template missing regime card rc-${dim}-m`);
  }

  // Tbody IDs for data tables
  for (const tbody of ['s2-body', 's3-body', 's4-body', 's5-body', 's6-body', 's7-body', 's8-growth', 's8-inflation', 's8-liquidity', 's8-markets', 's10-residential', 's10-commercial', 's11-countries', 's11-sectoral', 's12-heatmap', 's12-quality']) {
    assert(template.includes(`id="${tbody}"`), `Template missing tbody id="${tbody}"`);
  }
  assert(template.includes('id="s11-leverage-summary"'), `Template missing leverage summary panel id="s11-leverage-summary"`);
  assert(template.includes('id="s11-panel"'), `Template missing S11 leverage panel id="s11-panel"`);
  for (const id of ['s12-panel', 's12-lens-summary', 's12-lens-tiles', 's12-decision']) {
    assert(template.includes(`id="${id}"`), `Template missing S12 Lender's Lens element id="${id}"`);
  }

  // No Supabase upload button element (JS function may still exist in script)
  assert(!template.includes('onclick="supabaseUpload()"'), `Template should not contain Supabase upload button element`);

  // __MACRO_DATA__ scaffold
  assert(template.includes('__MACRO_DATA__'), `Template should contain __MACRO_DATA__ scaffold`);
}

// ═══════════════════════════════════════════════════════════════════
// 7. INVERSE INDICATOR COVERAGE
// ═══════════════════════════════════════════════════════════════════
describe('Inverse Indicators');

// These must be inverse (higher = worse)
const MUST_BE_INVERSE = [
  'cd_ratio', 'india_vix', 'us_vix', 'cpi_headline', 'cpi_core',
  'rbi_repo_rate', 'fed_funds_rate', 'dxy', 'brent_usd',
  're_unsold_inventory', 'office_vacancy', 'affordability_index',
];
for (const slug of MUST_BE_INVERSE) {
  assert(INVERSE_INDICATORS.has(slug), `${slug} must be in INVERSE_INDICATORS`);
  assert(INDICATOR_SCHEMA[slug]?.inverse === true, `${slug} must have inverse=true in schema`);
}

// These must NOT be inverse (higher = better)
const MUST_NOT_BE_INVERSE = [
  'nifty50', 'sensex', 'india_gdp_yoy', 'pmi_mfg', 'sip_inflows',
  'bank_credit_growth', 'sp500', 'gold_usd',
];
for (const slug of MUST_NOT_BE_INVERSE) {
  assert(!INVERSE_INDICATORS.has(slug), `${slug} must NOT be in INVERSE_INDICATORS`);
  assert(INDICATOR_SCHEMA[slug]?.inverse === false, `${slug} must have inverse=false in schema`);
}

// ═══════════════════════════════════════════════════════════════════
// 8. FREQUENCY CONSISTENCY
// ═══════════════════════════════════════════════════════════════════
describe('Frequency Rules');

// Daily indicators
const MUST_BE_DAILY = ['nifty50', 'sensex', 'inr_usd', 'gold_usd', 'sp500', 'us_vix', 'dxy'];
for (const slug of MUST_BE_DAILY) {
  assert(INDICATOR_FRESHNESS[slug] === 'daily', `${slug} should be daily, got ${INDICATOR_FRESHNESS[slug]}`);
}

// Monthly indicators
const MUST_BE_MONTHLY = ['cpi_headline', 'pmi_mfg', 'gst_month', 'us_cpi', 'fii_equity_net'];
for (const slug of MUST_BE_MONTHLY) {
  assert(INDICATOR_FRESHNESS[slug] === 'monthly', `${slug} should be monthly, got ${INDICATOR_FRESHNESS[slug]}`);
}

// Quarterly indicators
const MUST_BE_QUARTERLY = ['india_gdp_yoy', 'capacity_utilisation', 'hpi_mumbai', 're_sales_units'];
for (const slug of MUST_BE_QUARTERLY) {
  assert(INDICATOR_FRESHNESS[slug] === 'quarterly', `${slug} should be quarterly, got ${INDICATOR_FRESHNESS[slug]}`);
}

// Count by frequency
const dailyCount = Object.values(INDICATOR_FRESHNESS).filter(f => f === 'daily').length;
const monthlyCount = Object.values(INDICATOR_FRESHNESS).filter(f => f === 'monthly').length;
const quarterlyCount = Object.values(INDICATOR_FRESHNESS).filter(f => f === 'quarterly').length;
assert(dailyCount + monthlyCount + quarterlyCount === 125, `Frequency counts should sum to 125, got ${dailyCount + monthlyCount + quarterlyCount}`);

// ═══════════════════════════════════════════════════════════════════
// 9. VOICE BROADCASTER
// ═══════════════════════════════════════════════════════════════════
describe('Voice Broadcaster');

// Persona file exists
import { existsSync } from 'fs';
const voicePersonaPath = join(__dirname, 'agents', 'Production', 'VoiceBroadcaster', 'Persona.md');
assert(existsSync(voicePersonaPath), 'VoiceBroadcaster Persona.md must exist');

const voicePersona = readFileSync(voicePersonaPath, 'utf-8');
assert(voicePersona.includes('60-second'), 'Voice persona must mention 60-second format');
assert(voicePersona.includes('Act 1') && voicePersona.includes('Act 2') && voicePersona.includes('Act 3'), 'Voice persona must define 3 acts');
assert(voicePersona.includes('Good morning from MacroIntelligence'), 'Voice persona must define opening line');
assert(voicePersona.includes('sixty-second macro'), 'Voice persona must define closing line');

// broadcast.js exists and exports VoiceBroadcaster
const broadcastPath = join(__dirname, 'agents', 'Production', 'VoiceBroadcaster', 'broadcast.js');
assert(existsSync(broadcastPath), 'broadcast.js must exist');

// TTS skill exists
const ttsPath = join(__dirname, 'agents', 'Production', 'VoiceBroadcaster', 'skills', 'tts-api.js');
assert(existsSync(ttsPath), 'tts-api.js must exist');

// Template has audio player
if (template) {
  assert(template.includes('id="audio-panel"'), 'Template must have audio panel');
  assert(template.includes('id="macro-audio"'), 'Template must have audio element');
  assert(template.includes('60-SECOND MACRO'), 'Template must have 60-SECOND MACRO button text');
  assert(template.includes('toggleAudio'), 'Template must have toggleAudio function');
  assert(template.includes('daily-broadcast.mp3'), 'Template must reference daily-broadcast.mp3');
}

// ═══════════════════════════════════════════════════════════════════
// 10. TELEGRAM PUBLISHER
// ═══════════════════════════════════════════════════════════════════
describe('Telegram Publisher');

const telegramPersonaPath = join(__dirname, 'agents', 'Infrastructure', 'TelegramPublisher', 'Persona.md');
assert(existsSync(telegramPersonaPath), 'TelegramPublisher Persona.md must exist');

const telegramPublishPath = join(__dirname, 'agents', 'Infrastructure', 'TelegramPublisher', 'publish.js');
assert(existsSync(telegramPublishPath), 'TelegramPublisher publish.js must exist');

const summaryCardPath = join(__dirname, 'agents', 'Infrastructure', 'TelegramPublisher', 'skills', 'summary-card.js');
assert(existsSync(summaryCardPath), 'summary-card.js must exist');

const screenshotPath = join(__dirname, 'agents', 'Infrastructure', 'TelegramPublisher', 'skills', 'screenshot.js');
assert(existsSync(screenshotPath), 'screenshot.js must exist');

const telegramApiPath = join(__dirname, 'agents', 'Infrastructure', 'TelegramPublisher', 'skills', 'telegram-api.js');
assert(existsSync(telegramApiPath), 'telegram-api.js must exist');

// Test summary card HTML generation
import { generateCardHTML } from './agents/Infrastructure/TelegramPublisher/skills/summary-card.js';
const mockCardData = {
  verdictLine: 'Test verdict line for card generation',
  macroDataObj: {
    indicators: [
      { indicator_slug: 'nifty50', indicator_name: 'Nifty 50', latest_value: '23000', latest_numeric: 23000, direction: 'up', pct_10y: 72 },
      { indicator_slug: 'cpi_headline', indicator_name: 'CPI', latest_value: '3.2%', latest_numeric: 3.2, direction: 'down', pct_10y: 25 },
      { indicator_slug: 'cd_ratio', indicator_name: 'CD Ratio', latest_value: '83%', latest_numeric: 83, direction: 'up', pct_10y: 92 },
      { indicator_slug: 'brent_usd', indicator_name: 'Brent', latest_value: '$99', latest_numeric: 99, direction: 'up', pct_10y: 85 },
    ],
    regime: [
      { dimension: 'growth', badge_label: 'Expansion', badge_type: 'b-exp' },
      { dimension: 'inflation', badge_label: 'Within Band', badge_type: 'b-neu' },
    ],
    signals: [],
  },
  dateStr: '09 APR 2026',
  dashboardUrl: 'https://example.com',
};
const cardHTML = generateCardHTML(mockCardData);
assert(cardHTML.includes('Test verdict line'), 'Card HTML must contain verdict line');
assert(cardHTML.includes('SURPRISING RISKS'), 'Card HTML must contain risks section');
assert(cardHTML.includes('SURPRISING STRENGTHS'), 'Card HTML must contain strengths section');

// ── Daily Highlights PDF (HTML builder is pure; no browser needed) ──
import { generateHighlightsHTML, sanitizeRich, esc as hlEsc } from './agents/Infrastructure/TelegramPublisher/skills/highlights-pdf.js';
import { findChrome } from './agents/Infrastructure/TelegramPublisher/skills/screenshot.js';

const highlightsPath = join(__dirname, 'agents', 'Infrastructure', 'TelegramPublisher', 'skills', 'highlights-pdf.js');
assert(existsSync(highlightsPath), 'highlights-pdf.js must exist');
assert(typeof findChrome === 'function', 'screenshot.js must export findChrome for the PDF skill');

const telegramApiSrc = readFileSync(join(__dirname, 'agents', 'Infrastructure', 'TelegramPublisher', 'skills', 'telegram-api.js'), 'utf8');
assert(telegramApiSrc.includes('export async function sendDocument'), 'telegram-api.js must export sendDocument');
const telegramPublishSrc = readFileSync(telegramPublishPath, 'utf8');
assert(telegramPublishSrc.includes('generateHighlightsHTML') && telegramPublishSrc.includes('sendDocument'),
  'publish.js must build the highlights PDF and send it as a document');
assert(/Highlights PDF failed \(non-fatal\)/.test(telegramPublishSrc),
  'PDF failure must be non-fatal so audio still goes out');

const mockHighlightsData = {
  run: {
    run_date: '2026-09-14', ist_time: '05:15 IST',
    snap_verdict: 'Verdict <script>alert(1)</script> line',
    snap_india: 'Nifty 23779 | INR/USD 94.34',
    snap_global: 'Steady global expansion; VIX 15.',
    snap_risk: 'Fuel Inflation Remains Structural Threat',
    india_regime: 'Slowing Pace', global_regime: 'Global Steady-State',
    scenario_base_name: 'Base Case', scenario_base_prob: 55, scenario_base_txt: 'Base text',
    scenario_bull_name: 'Bull Case', scenario_bull_prob: 0, scenario_bull_txt: 'Bull text',
    scenario_bear_name: '', scenario_bear_prob: 0, scenario_bear_txt: '',
  },
  regime: [
    { dimension: 'growth', badge_type: 'b-slow', badge_label: 'Slowing Pace', metric_summary: 'GDP 7.8%; PMI 54.6' },
    { dimension: 'inflation', badge_type: 'b-risk', badge_label: 'Inflation Overshoot', metric_summary: 'CPI 4.45%' },
  ],
  signals: [
    { signal_num: 1, signal_theme: 'OIL / COMMODITY RISK', status: 'risk', title: 'Fuel Inflation Remains Structural Threat',
      data_text: 'Fuel inflation 27.41% YoY', implication: 'Hold repo at 5.25%', pct_10y: 100 },
    { signal_num: 2, signal_theme: 'CAPEX', status: 'positive', title: 'Capex Upcycle', data_text: '', implication: 'Overweight industrials', pct_10y: 74 },
  ],
  news: [
    { category: 'india', headline: 'A & B headline', url: 'https://example.com/a?x=1&amp;y=2', source_name: 'India News' },
  ],
  indicators: mockCardData.macroDataObj.indicators,
  executive_summary: [
    { para_num: 1, para_label: 'India Macro Regime', para_html: '<p>GDP at <strong onclick="x()">7.8%</strong> <img src=x onerror=alert(1)> is high.</p>' },
  ],
  leverage: { narrative: 'No country shows the Minsky pre-shock combination.' },
};
const hl = generateHighlightsHTML(mockHighlightsData, { dateStr: '14 SEP 2026', dashboardUrl: 'https://example.com/dash' });
assert(hl.startsWith('<!DOCTYPE html>'), 'Highlights HTML must be a full document');
assert(hl.includes('14 SEP 2026') && hl.includes('05:15 IST'), 'Highlights must carry date and IST time');
assert(hl.includes('Verdict &lt;script&gt;alert(1)&lt;/script&gt; line') && !hl.includes('<script>'),
  'Verdict must be escaped — no raw script tags in the PDF');
assert(hl.includes('Regime board') && hl.includes('Slowing Pace') && hl.includes('Inflation Overshoot') && hl.includes('GDP 7.8%; PMI 54.6'),
  'Regime board must list every dimension with badge and metrics');
assert(hl.includes('Fuel Inflation Remains Structural Threat') && hl.includes('Fuel inflation 27.41% YoY'),
  'Top risk tile must show the title and the matching signal evidence');
assert(hl.includes('So what:') && hl.includes('Hold repo at 5.25%') && hl.includes('Overweight industrials'),
  'Every signal must carry its implication');
assert(hl.includes('Risk · P100') && hl.includes('Positive · P74'), 'Signal pills must show status and percentile');
assert(hl.includes('<strong>7.8%</strong>') && !hl.includes('onclick') && !hl.includes('<img'),
  'Executive summary must keep <strong> emphasis but strip attributes and foreign tags');
assert(hl.includes('href="https://example.com/a?x=1&amp;y=2"'), 'News URL must be encoded exactly once');
assert(hl.includes('A &amp; B headline'), 'News headline must be escaped');
assert(hl.includes('Base Case') && hl.includes('55%') && hl.includes('Bull Case') && !hl.includes('Bear'),
  'Scenarios: show named ones, show probability only when > 0, skip unnamed');
assert(hl.includes('Private debt') && hl.includes('Minsky pre-shock'), 'Leverage narrative must appear when present');
assert(hl.includes('Surprising moves') && hl.includes('CD Ratio') && hl.includes('Nifty 50'),
  'Surprising moves must use the Polarity Skill picks');
assert(hl.includes('href="https://example.com/dash"'), 'CTA must link to the dashboard');
assert(!hl.includes('undefined') && !/\bNaN\b/.test(hl), 'Highlights must never print undefined/NaN');
assert(hl.includes('@page { size: 148mm 210mm'), 'Highlights page must be A5 so phones render it readably');

// Degrades cleanly on an empty payload
const hlEmpty = generateHighlightsHTML({}, { dateStr: '14 SEP 2026' });
assert(hlEmpty.includes('No regime classification today') && hlEmpty.includes('No signals today') && !hlEmpty.includes('undefined'),
  'Highlights must render placeholders, not crash, on empty data');

assert(sanitizeRich('<p>a <strong class="x">b</strong> <a href="j">c</a> <script>d</script></p>') === '<p>a <strong>b</strong> c d</p>',
  'sanitizeRich keeps allowed tags without attributes and strips the rest');
assert(hlEsc('<a href="x">&</a>') === '&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;', 'esc must encode <>&"');
assert(cardHTML.includes('Explore Full Dashboard'), 'Card HTML must contain CTA');
assert(cardHTML.includes('https://example.com'), 'Card HTML must contain dashboard URL');
assert(cardHTML.includes('1080px'), 'Card HTML must be 1080px wide');
assert(cardHTML.includes('1350px'), 'Card HTML must be 1350px tall');
assert(cardHTML.includes('pctBadge') || cardHTML.includes('percentile') || cardHTML.includes('RISKS') || cardHTML.includes('STRENGTHS'), 'Card HTML must show risks/strengths sections');

// ═══════════════════════════════════════════════════════════════════
// 11. POLARITY SKILL — Single Source of Truth for positive/negative
// ═══════════════════════════════════════════════════════════════════
console.log('\n[11] Polarity Skill...');

import {
  getPolarity,
  isValidSignal,
  scoreIndicator,
  classifyIndicator,
  pickTopSignals,
  isInversePolarity,
  isPositiveSignal,
  isNegativeSignal,
} from './src/utils/polarity.js';

// --- getPolarity: known-positive indicators
for (const slug of ['india_gdp_yoy', 'gst_month', 'gst_ytd', 'bank_credit_growth',
                    'sip_inflows', 'nifty50', 'rbi_fx_reserves', 'sp500', 'nasdaq', 'dii_equity_net']) {
  assert(getPolarity(slug) === 'positive', `${slug} must have polarity 'positive' (got ${getPolarity(slug)})`);
}

// --- getPolarity: known-negative (inverse) indicators
for (const slug of ['cpi_headline', 'cpi_core', 'wpi', 'cd_ratio', 'inr_usd',
                    'india_vix', 'us_vix', 'brent_usd', 'dxy', 're_unsold_inventory',
                    'office_vacancy', 'affordability_index', 'fuel_inflation']) {
  assert(getPolarity(slug) === 'negative', `${slug} must have polarity 'negative' (got ${getPolarity(slug)})`);
}

// --- getPolarity: neutral overrides
for (const slug of ['gold_inr_gram', 'gold_usd', 'embassy_reit']) {
  assert(getPolarity(slug) === 'neutral', `${slug} must have polarity 'neutral' (got ${getPolarity(slug)})`);
}

// --- getPolarity: unknown slug → neutral
assert(getPolarity('nonexistent_slug') === 'neutral', 'Unknown slug must return neutral');
assert(getPolarity(null) === 'neutral', 'Null slug must return neutral');
assert(getPolarity(undefined) === 'neutral', 'Undefined slug must return neutral');

// --- isValidSignal: rejects garbage
assert(!isValidSignal(null), 'null indicator must be invalid');
assert(!isValidSignal({}), 'empty indicator must be invalid');
assert(!isValidSignal({ indicator_slug: 'gst_month' }), 'Missing value must be invalid');
assert(!isValidSignal({ indicator_slug: 'gst_month', latest_numeric: null, pct_10y: 50 }),
  'Null latest_numeric must be invalid');
assert(!isValidSignal({ indicator_slug: 'gst_month', latest_numeric: 'abc', pct_10y: 50 }),
  'NaN latest_numeric must be invalid');
assert(!isValidSignal({ indicator_slug: 'gst_month', latest_numeric: 160000 }),
  'Missing pct_10y must be invalid');

// --- isValidSignal: rejects values wildly below range (parsing bugs)
// RE Launches expected_range is [15000, 140000]; value 126 is 1000x too small
assert(!isValidSignal({ indicator_slug: 're_launches_units', latest_numeric: 126.27, pct_10y: 0, direction: 'flat' }),
  'RE Launches at 126 (1000x below min 15000) must be rejected as parsing error');
assert(!isValidSignal({ indicator_slug: 're_sales_units', latest_numeric: 101.68, pct_10y: 0, direction: 'flat' }),
  'RE Sales at 101 (1000x below min 15000) must be rejected as parsing error');
// Affordability Index expected_range is [2, 10]; value 0.61 is 3x below min
assert(!isValidSignal({ indicator_slug: 'affordability_index', latest_numeric: 0.61, pct_10y: 0, direction: 'flat' }),
  'Affordability at 0.61 (3x below min 2) must be rejected as parsing error');

// But legitimate below-range values should still pass (value close to min)
assert(isValidSignal({ indicator_slug: 'gst_month', latest_numeric: 70000, pct_10y: 0, direction: 'down' }),
  'GST at 70000 (close to min 80000) is a legit below-range value');
// And legitimate above-range values should pass too (modest overshoot)
assert(isValidSignal({ indicator_slug: 'nasdaq', latest_numeric: 36500, pct_10y: 100, direction: 'up' }),
  'Nasdaq at 36500 (just above max 35000) is a legit above-range value');

// --- isValidSignal: accepts good data
assert(isValidSignal({ indicator_slug: 'gst_month', latest_numeric: 200640, pct_10y: 75, direction: 'up' }),
  'Good data must be valid');

// --- scoreIndicator: positive polarity, high percentile → positive score
const gstHigh = { indicator_slug: 'gst_month', latest_numeric: 200640, pct_10y: 80, direction: 'up' };
assert(scoreIndicator(gstHigh) > 0,
  `GST high must score positive (got ${scoreIndicator(gstHigh)})`);
assert(scoreIndicator(gstHigh) === 60,
  `GST at pct=80 should score exactly +60 (got ${scoreIndicator(gstHigh)})`);

// --- scoreIndicator: negative polarity, high percentile → negative score
const inrWeak = { indicator_slug: 'inr_usd', latest_numeric: 93.46, pct_10y: 85, direction: 'up' };
assert(scoreIndicator(inrWeak) < 0,
  `Weak rupee must score negative (got ${scoreIndicator(inrWeak)})`);
assert(scoreIndicator(inrWeak) === -70,
  `INR/USD at pct=85 should score exactly -70 (got ${scoreIndicator(inrWeak)})`);

// --- scoreIndicator: negative polarity at LOW percentile → positive score (inflation tamed)
const cpiLow = { indicator_slug: 'cpi_headline', latest_numeric: 2.5, pct_10y: 15, direction: 'down' };
assert(scoreIndicator(cpiLow) > 0,
  `Low CPI must score positive (got ${scoreIndicator(cpiLow)})`);

// --- scoreIndicator: flat direction halves the score
const gstFlat = { indicator_slug: 'gst_month', latest_numeric: 200640, pct_10y: 80, direction: 'flat' };
assert(scoreIndicator(gstFlat) === 30, `Flat direction should halve score (got ${scoreIndicator(gstFlat)})`);

// --- scoreIndicator: neutral polarity is dampened
const goldHigh = { indicator_slug: 'gold_inr_gram', latest_numeric: 6500, pct_10y: 95, direction: 'up' };
const goldScore = scoreIndicator(goldHigh);
assert(Math.abs(goldScore) <= 30,
  `Neutral polarity max score should be ±30 (got ${goldScore})`);

// --- scoreIndicator: invalid signals always score 0
assert(scoreIndicator({}) === 0, 'Empty indicator must score 0');
assert(scoreIndicator({ indicator_slug: 'gst_month', latest_numeric: 160000, pct_10y: 0, direction: 'up' }) === 0,
  'Rejected garbage must score 0');

// --- classifyIndicator
assert(classifyIndicator(gstHigh) === 'mild-positive', `GST at +60 should be mild-positive`);
const gstStrong = { indicator_slug: 'gst_month', latest_numeric: 240000, pct_10y: 95, direction: 'up' };
assert(classifyIndicator(gstStrong) === 'strong-positive', `GST at pct=95 should be strong-positive`);
assert(classifyIndicator(inrWeak) === 'strong-negative', `INR at -70 should be strong-negative`);
assert(classifyIndicator({}) === 'unknown', 'Invalid must classify as unknown');

// --- The original bug case: GST must NEVER appear as a "surprising risk"
const bugIndicators = [
  { indicator_slug: 'gst_month', indicator_name: 'GST Collections (Month)',
    latest_value: '~2,00,640 ₹ cr', latest_numeric: 200640, pct_10y: 80, direction: 'up' },
  { indicator_slug: 'gst_ytd', indicator_name: 'GST Collections (YTD)',
    latest_value: '~22,27,096 ₹ cr', latest_numeric: 2227096, pct_10y: 85, direction: 'up' },
  { indicator_slug: 'inr_usd', indicator_name: 'INR/USD',
    latest_value: '93.46 ₹', latest_numeric: 93.46, pct_10y: 85, direction: 'up' },
  { indicator_slug: 're_unsold_inventory', indicator_name: 'Unsold Inventory',
    latest_value: '~600,000 units', latest_numeric: 600000, pct_10y: 75, direction: 'up' },
  { indicator_slug: 'nasdaq', indicator_name: 'Nasdaq',
    latest_value: '22,902.9 index', latest_numeric: 22902, pct_10y: 95, direction: 'up' },
  { indicator_slug: 'cpi_headline', indicator_name: 'CPI',
    latest_value: '5.1%', latest_numeric: 5.1, pct_10y: 55, direction: 'up' },
];

const risks = pickTopSignals(bugIndicators, 4, 'negative');
const strengths = pickTopSignals(bugIndicators, 4, 'positive');

const riskSlugs = risks.map(r => r.indicator_slug);
const strengthSlugs = strengths.map(s => s.indicator_slug);

// GST must NOT be a risk (the bug)
assert(!riskSlugs.includes('gst_month'), 'GST month must NOT be classified as a risk');
assert(!riskSlugs.includes('gst_ytd'), 'GST YTD must NOT be classified as a risk');

// GST SHOULD be a strength
assert(strengthSlugs.includes('gst_month') || strengthSlugs.includes('gst_ytd'),
  'GST should appear in strengths when at high percentile');

// INR/USD at high pct must BE a risk (rupee weakening)
assert(riskSlugs.includes('inr_usd'), 'INR/USD at high pct must be classified as a risk');

// INR/USD must NOT be a strength
assert(!strengthSlugs.includes('inr_usd'), 'INR/USD must NOT appear in strengths when weak');

// Unsold inventory rising must BE a risk
assert(riskSlugs.includes('re_unsold_inventory'),
  'Unsold inventory at high pct must be classified as a risk');

// Unsold inventory must NOT be a strength
assert(!strengthSlugs.includes('re_unsold_inventory'),
  'Unsold inventory must NOT appear in strengths');

// Nasdaq at high pct should be a strength
assert(strengthSlugs.includes('nasdaq'), 'Nasdaq at high pct should be a strength');

// --- pickTopSignals ordering: most extreme scores come first
const ranked = pickTopSignals(bugIndicators, 10, 'negative');
for (let i = 1; i < ranked.length; i++) {
  assert(scoreIndicator(ranked[i - 1]) <= scoreIndicator(ranked[i]),
    `Risks must be sorted most-negative-first at index ${i}`);
}

// --- isInversePolarity backward compat
assert(isInversePolarity('cpi_headline') === true, 'cpi_headline must be inverse polarity');
assert(isInversePolarity('gst_month') === false, 'gst_month must NOT be inverse polarity');
assert(isInversePolarity('gold_inr_gram') === false, 'gold (neutral) must not be inverse polarity');

// --- isPositiveSignal / isNegativeSignal
assert(isPositiveSignal(gstHigh) === true, 'Strong GST must be positive signal');
assert(isNegativeSignal(inrWeak) === true, 'Weak INR must be negative signal');
assert(isPositiveSignal({}) === false, 'Invalid must not be positive');
assert(isNegativeSignal({}) === false, 'Invalid must not be negative');

// ═══════════════════════════════════════════════════════════════════
// 12. HOOK WRITER SKILL — freshness + anti-repetition for verdict lines
//
// FLAG FOR FUTURE TESTS: scoreHookCandidates() reads the live, committed
// output/data-cache.json (via getLastChanged()) unless you pass its
// lastChangedOverride param explicitly. Any assertion here that assumes
// a specific indicator is/isn't "recently changed" MUST pass an explicit
// override — never rely on what the real cache happens to contain today.
// This broke in Nov 2026 when a genuine new HPI print flipped a
// hardcoded "always stale" assumption from coincidentally-true to false,
// which failed node test.js and silently blocked the daily pipeline for
// 6 days (pre-flight tests gate every run). Same caution applies to any
// other function here that reads real on-disk state instead of a mock.
// ═══════════════════════════════════════════════════════════════════
console.log('\n[12] Hook Writer Skill...');

import {
  extractThemes,
  extractSlugMentions,
  getRecentThemes,
  getRecentSlugs,
  getBannedThemes,
  scoreHookCandidates,
  buildHookContext,
} from './src/utils/hook-writer.js';

// --- extractThemes: known phrases
const cdRatioHook = "India's 7.8% GDP is funded by a credit-deposit gap that hasn't been this wide since pre-IL&FS.";
const cdThemes = extractThemes(cdRatioHook);
assert(cdThemes.includes('credit_deposit'), `CD ratio hook must extract credit_deposit theme (got ${cdThemes.join(',')})`);

const cpiHook = "Core CPI at 3.6% is the number RBI actually watches — the food spike is noise.";
const cpiThemes = extractThemes(cpiHook);
assert(cpiThemes.includes('inflation'), `CPI hook must extract inflation theme`);

const rupeeHook = "INR at 93.46 is the rupee's weakest print since the 2022 tightening cycle.";
const currencyThemes = extractThemes(rupeeHook);
assert(currencyThemes.includes('currency'), `Rupee hook must extract currency theme`);

const brentHook = "Brent at $92 buys the RBI a week; a $5 print tomorrow buys it a problem.";
const oilThemes = extractThemes(brentHook);
assert(oilThemes.includes('oil'), `Brent hook must extract oil theme`);

const niftyHook = "Nifty at 23,500 with India VIX at 11 is the calm before a Fed-driven repricing.";
const marketThemes = extractThemes(niftyHook);
assert(marketThemes.includes('markets'), `Nifty hook must extract markets theme`);

// --- extractThemes: empty input
assert(extractThemes('').length === 0, 'Empty string must return no themes');
assert(extractThemes(null).length === 0, 'Null must return no themes');

// --- Recency queries on a mock history
const mockHistory = {
  entries: [
    { date: '2026-04-03', verdict_line: cdRatioHook, themes: ['credit_deposit'], slugs: ['cd_ratio'] },
    { date: '2026-04-04', verdict_line: "CD ratio at 83% is still the story.", themes: ['credit_deposit'], slugs: ['cd_ratio'] },
    { date: '2026-04-05', verdict_line: cpiHook, themes: ['inflation'], slugs: ['cpi_core'] },
    { date: '2026-04-06', verdict_line: "Deposit gap widens again.", themes: ['credit_deposit'], slugs: [] },
    { date: '2026-04-07', verdict_line: rupeeHook, themes: ['currency'], slugs: ['inr_usd'] },
    { date: '2026-04-08', verdict_line: brentHook, themes: ['oil'], slugs: ['brent_usd'] },
  ],
};

const recentThemes = getRecentThemes(mockHistory, 7);
assert(recentThemes.includes('credit_deposit'), 'Recent themes must include credit_deposit');
assert(recentThemes.includes('inflation'), 'Recent themes must include inflation');
assert(recentThemes.includes('currency'), 'Recent themes must include currency');

const bannedThemes = getBannedThemes(mockHistory, 7, 2);
assert(bannedThemes.includes('credit_deposit'), 'credit_deposit must be BANNED (used 3x)');
assert(!bannedThemes.includes('oil'), 'oil must NOT be banned (used 1x)');
assert(!bannedThemes.includes('currency'), 'currency must NOT be banned (used 1x)');

// --- scoreHookCandidates: fresh daily metric beats stale quarterly metric
const mixedIndicators = [
  // Stale quarterly metric at an extreme — BANNED theme
  { indicator_slug: 'cd_ratio', indicator_name: 'CD Ratio', latest_numeric: 83, pct_10y: 90, direction: 'up' },
  // Fresh daily market move
  { indicator_slug: 'nifty50', indicator_name: 'Nifty 50', latest_numeric: 23500, pct_10y: 75, direction: 'up' },
  // Fresh daily FX
  { indicator_slug: 'inr_usd', indicator_name: 'INR/USD', latest_numeric: 93.46, pct_10y: 85, direction: 'up' },
  // Fresh daily oil (but theme is not banned)
  { indicator_slug: 'brent_usd', indicator_name: 'Brent', latest_numeric: 92, pct_10y: 70, direction: 'up' },
  // Monthly PMI
  { indicator_slug: 'pmi_mfg', indicator_name: 'PMI Manufacturing', latest_numeric: 58, pct_10y: 80, direction: 'up' },
  // Quarterly HPI (stale)
  { indicator_slug: 'hpi_mumbai', indicator_name: 'HPI Mumbai', latest_numeric: 180, pct_10y: 85, direction: 'up' },
];

// Explicit empty last_changed map — this test is about the hard-filter
// logic itself, not about whatever quarterly print happens to have
// landed recently in the real output/data-cache.json. Without this
// override the assertion below is at the mercy of production data (it
// broke in Nov 2026 when a genuine new HPI print legitimately re-admitted
// hpi_mumbai into its release window — correct pipeline behavior, but it
// made this test non-deterministic).
const candidates = scoreHookCandidates(mixedIndicators, mockHistory, {});

// Banned themes AND quarterly frequency are HARD-filtered
const cdRank = candidates.findIndex(c => c.slug === 'cd_ratio');
const niftyRank = candidates.findIndex(c => c.slug === 'nifty50');
const hpiRank = candidates.findIndex(c => c.slug === 'hpi_mumbai');
assert(cdRank === -1, `Banned cd_ratio must be hard-filtered out (cd=${cdRank})`);
assert(hpiRank === -1, `Quarterly hpi_mumbai must be hard-filtered out (hpi=${hpiRank})`);
assert(niftyRank !== -1, `Fresh daily nifty50 must be a candidate (nifty=${niftyRank})`);

// --- buildHookContext: returns a well-formed context block
const ctx = buildHookContext(mixedIndicators, mockHistory, { topN: 5 });
assert(typeof ctx.text === 'string' && ctx.text.length > 200, 'Context text must be substantial');
assert(ctx.text.includes('BANNED THEMES'), 'Context must include banned themes header');
assert(ctx.text.includes('TOP HOOK CANDIDATES'), 'Context must include candidates header');
assert(ctx.text.includes('credit_deposit'), 'Context must list credit_deposit as banned');
assert(Array.isArray(ctx.candidates) && ctx.candidates.length <= 5, 'topN must cap candidates');
assert(ctx.banned_themes.includes('credit_deposit'), 'ctx.banned_themes must include credit_deposit');

// --- The regression test: the EXACT user complaint
// User said: "the concept of the credit deposit ratio of Indian banks keeps
// coming. Now, frankly, that is not going to change for three months."
// Assert: with 3 recent CD-ratio hooks in history, the scorer MUST NOT
// return cd_ratio as a top candidate, and the context MUST ban credit_deposit.
const realWorldHistory = {
  entries: [
    { date: '2026-04-05', verdict_line: "CD ratio at 83% — widest since pre-IL&FS.", themes: ['credit_deposit'], slugs: ['cd_ratio'] },
    { date: '2026-04-06', verdict_line: "Credit-deposit gap widens to 350 bps.", themes: ['credit_deposit'], slugs: ['cd_ratio'] },
    { date: '2026-04-07', verdict_line: "India's credit engine running on deposit fumes.", themes: ['credit_deposit'], slugs: ['cd_ratio'] },
    { date: '2026-04-08', verdict_line: "Deposit shortfall is the tension of the cycle.", themes: ['credit_deposit'], slugs: [] },
  ],
};
const todayIndicators = [
  { indicator_slug: 'cd_ratio', indicator_name: 'CD Ratio', latest_numeric: 83, pct_10y: 92, direction: 'up' },
  { indicator_slug: 'nifty50', indicator_name: 'Nifty 50', latest_numeric: 23500, pct_10y: 75, direction: 'up' },
  { indicator_slug: 'inr_usd', indicator_name: 'INR/USD', latest_numeric: 93.46, pct_10y: 85, direction: 'up' },
  { indicator_slug: 'brent_usd', indicator_name: 'Brent', latest_numeric: 92, pct_10y: 70, direction: 'up' },
];

const todayCandidates = scoreHookCandidates(todayIndicators, realWorldHistory);
const topCandidate = todayCandidates[0];
assert(topCandidate && topCandidate.slug !== 'cd_ratio',
  `Top candidate must NOT be cd_ratio after 4 days of credit_deposit theme (got ${topCandidate?.slug})`);

const todayCtx = buildHookContext(todayIndicators, realWorldHistory);
assert(todayCtx.banned_themes.includes('credit_deposit'),
  'credit_deposit MUST be banned after 4 uses in 7 days');
assert(todayCtx.text.includes('credit_deposit'),
  'Banned theme must appear in the banned block');

// After the hard-filter fix: banned themes AND quarterly metrics are
// excluded from candidates entirely. cd_ratio is both (banned theme AND
// quarterly frequency), so it must not appear at all.
const cdInCandidates = todayCandidates.find(c => c.slug === 'cd_ratio');
assert(cdInCandidates === undefined,
  `Banned/quarterly cd_ratio must be HARD-FILTERED out of candidates (got ${JSON.stringify(cdInCandidates)})`);

// ═══════════════════════════════════════════════════════════════════
// LEVERAGE / CREDIT IMPULSE (Steve Keen / Minsky framework)
// ═══════════════════════════════════════════════════════════════════
describe('Leverage & Credit Impulse');

// --- Schema/slug-set consistency (single-source-of-truth guard) ---
const s11Slugs = Object.entries(INDICATOR_SCHEMA).filter(([, s]) => s.section === 'S11').map(([slug]) => slug);
assert(s11Slugs.length === 28, `Expected 28 S11 leverage indicators (20 Minsky + 8 Lender's Lens inputs), got ${s11Slugs.length}`);
for (const slug of s11Slugs) {
  assert(LEVERAGE_SLUGS.has(slug), `S11 schema slug "${slug}" missing from LEVERAGE_SLUGS in data-cache.js`);
}
for (const slug of LEVERAGE_SLUGS) {
  assert(INDICATOR_SCHEMA[slug]?.section === 'S11', `LEVERAGE_SLUGS entry "${slug}" must be an S11 schema slug`);
}
// MARKET_SLUGS/RE_SLUGS/LEVERAGE_SLUGS must be mutually exclusive so cache
// routing in orchestrate.js never double-classifies a slug.
for (const slug of LEVERAGE_SLUGS) {
  assert(!MARKET_SLUGS.has(slug) && !RE_SLUGS.has(slug), `"${slug}" must not overlap MARKET_SLUGS/RE_SLUGS`);
}

// --- computeImpulse: maturity gating ---
const noHistory = computeImpulse('quarterly', []);
assert(noHistory.maturity === 'building' && noHistory.yoyGrowth === null,
  `Empty series must report maturity:'building' with no yoyGrowth`);

// 5 distinct quarterly prints → enough for ONE yoy read, not yet impulse
const fivePrints = ['2024-01-01','2024-04-01','2024-07-01','2024-10-01','2025-01-01']
  .map((d, i) => ({ d, v: 40 + i * 2 }));
const fiveResult = computeImpulse('quarterly', fivePrints);
assert(fiveResult.maturity === 'building', `5 prints should still be 'building' (impulse needs 9)`);
assert(fiveResult.yoyGrowth !== null, `5 prints should already yield a yoyGrowth read, got null`);
assert(Math.abs(fiveResult.yoyGrowth - 20) < 0.01, `yoyGrowth should be (48-40)/40=20%, got ${fiveResult.yoyGrowth}`);

// 9 distinct quarterly prints (real quarter dates) → impulse matures
const QSTARTS = ['2024-01-15','2024-04-15','2024-07-15','2024-10-15','2025-01-15','2025-04-15','2025-07-15','2025-10-15','2026-01-15'];
const ninePrints = QSTARTS.map((d, i) => ({ d, v: 40 + i * 2 }));
const nineResult = computeImpulse('quarterly', ninePrints);
assert(nineResult.maturity === 'ready', `9 prints should mature the impulse, got '${nineResult.maturity}'`);
assert(nineResult.impulse !== null, `Mature impulse must be a number, got null`);

// Daily snapshots collapse to one print per CALENDAR PERIOD — including
// wobbling LLM values. Value-based dedup used to (a) count each wobble as
// a fake print (false maturity from days-apart values), and (b) merge two
// genuinely different quarters that happened to print the same value.
const dailyDupSeries = [];
for (let q = 0; q < 9; q++) {
  const [y, m] = QSTARTS[q].split('-');
  const v = 40 + q * 2;
  for (let day = 1; day <= 28; day++) {
    // wobble ±0.1 within the quarter — must NOT create extra prints
    dailyDupSeries.push({ d: `${y}-${m}-${String(day).padStart(2, '0')}`, v: day % 2 ? v : v + 0.1 });
  }
}
const dupResult = computeImpulse('quarterly', dailyDupSeries);
assert(dupResult.printsAvailable === 9, `252 wobbling daily rows across 9 quarters must collapse to 9 prints, got ${dupResult.printsAvailable}`);
assert(dupResult.maturity === 'ready', `Period-deduped series should mature normally`);

// Two consecutive quarters printing the IDENTICAL value must still count
// as two prints (value-dedup wrongly merged them and shifted the YoY index)
const flatQuarters = QSTARTS.map(d => ({ d, v: 42.0 }));
const flatResult = computeImpulse('quarterly', flatQuarters);
assert(flatResult.printsAvailable === 9, `9 identical quarterly prints must stay 9 prints, got ${flatResult.printsAvailable}`);
assert(flatResult.yoyGrowth === 0, `Flat series must read 0% YoY, got ${flatResult.yoyGrowth}`);

// --- classifyQuadrant: the four Minsky reads ---
assert(classifyQuadrant(85, -1.0) === 'danger', `High level + decelerating must be 'danger'`);
assert(classifyQuadrant(85, 1.0) === 'ponzi-drift', `High level + accelerating must be 'ponzi-drift'`);
assert(classifyQuadrant(30, 1.0) === 'expansion', `Low level + accelerating must be 'expansion'`);
assert(classifyQuadrant(30, -1.0) === 'deleveraging', `Low level + decelerating must be 'deleveraging'`);
assert(classifyQuadrant(50, 0) === 'steady', `Mid level + flat impulse must be 'steady'`);
assert(classifyQuadrant(85, null) === 'high-level (impulse building)',
  `High level with no impulse yet must flag as building, not silently 'steady'`);
for (const q of ['danger', 'ponzi-drift', 'expansion', 'deleveraging', 'steady']) {
  assert(QUADRANT_LABELS[q], `QUADRANT_LABELS must define a label for quadrant "${q}"`);
}

// --- row() flagLabel rendering ---
const flaggedRow = row('India Household Debt/GDP', '42', '41', 'up', '', 85, 'hi', 'india_hh_debt_gdp', 42, null, 'Danger — high debt, decelerating');
assert(flaggedRow.includes('row-flag'), `Row with flagLabel must render a .row-flag chip`);
assert(flaggedRow.includes('Danger'), `Row must include the flag text`);
const unflaggedRow = row('Nifty 50', '23000', '22800', 'up', '', 72, 'mid', 'nifty50', 23000, null, undefined);
assert(!unflaggedRow.includes('row-flag'), `Row without flagLabel must not render a chip`);

// --- LeverageAnalyzer: end-to-end with synthetic data ---
const leverageIndicators = {};
for (const slug of s11Slugs) {
  leverageIndicators[slug] = { value: INDICATOR_SCHEMA[slug].p50, pct_10y: 50, direction: 'flat' };
}
leverageIndicators.india_hh_debt_gdp.pct_10y = 90; // force a high level for the danger-path test
const leverageResult = new LeverageAnalyzer().analyze(leverageIndicators, {
  india_hh_debt_gdp: { series: ninePrints.map(p => ({ d: p.d, v: p.v })) },
});
assert(leverageResult.data.countries.length === 6, `LeverageAnalyzer must produce 6 countries, got ${leverageResult.data.countries.length}`);
assert(leverageResult.data.sectors.length === 8, `LeverageAnalyzer must produce 8 sectors, got ${leverageResult.data.sectors.length}`);
assert(typeof leverageResult.data.narrative === 'string' && leverageResult.data.narrative.length > 0,
  `LeverageAnalyzer must always produce a non-empty deterministic narrative`);
const indiaHH = leverageResult.data.countries.find(c => c.country === 'India').household;
assert(indiaHH.levelPct === 90, `India household level percentile must pass through, got ${indiaHH.levelPct}`);
assert(indiaHH.maturity === 'ready', `India household impulse should mature from the 9-print synthetic series`);


// ═══════════════════════════════════════════════════════════════════
// LENDER'S LENS (CreditCycleAnalyzer — pure code)
// ═══════════════════════════════════════════════════════════════════
describe("Lender's Lens / CreditCycleAnalyzer");

// Every sector book must be a real S11 slug so the renderer can look it up.
for (const s of SECTOR_BOOK) {
  assert(INDICATOR_SCHEMA[s.slug]?.section === 'S11', `SECTOR_BOOK slug "${s.slug}" must be an S11 schema slug`);
}
// Template heatmap rows must match the sector book, in order.
{
  const tpl = readFileSync(join(__dirname, 'template', 'macro-intelligence-light.html'), 'utf-8');
  const tbody = tpl.split('id="s12-heatmap"')[1].split('</tbody>')[0];
  const rows = (tbody.match(/<td class="c-ind">([^<]+)<\/td>/g) || []).map(r => r.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&'));
  assert(rows.length === SECTOR_BOOK.length, `S12 heatmap template has ${rows.length} rows, SECTOR_BOOK has ${SECTOR_BOOK.length}`);
  rows.forEach((label, i) => assert(label === SECTOR_BOOK[i].name, `S12 heatmap row ${i + 1} label "${label}" must equal SECTOR_BOOK name "${SECTOR_BOOK[i].name}"`));
}

// --- Synthetic end-to-end: a late-cycle, funding-tight, unsecured-stress day ---
const lensInd = {};
for (const slug of s11Slugs) lensInd[slug] = { value: INDICATOR_SCHEMA[slug].p50, pct_10y: 50, direction: 'flat' };
lensInd.bank_credit_growth = { value: 19.4, pct_10y: 92, direction: 'up' };
lensInd.deposit_growth     = { value: 17.8, pct_10y: 80, direction: 'up' };
lensInd.cd_ratio           = { value: 83.0, pct_10y: 95, direction: 'up' };
lensInd.rbi_repo_rate      = { value: 5.5,  pct_10y: 40, direction: 'up' };
lensInd.india_bank_gnpa            = { value: 1.8, pct_10y: 5,  direction: 'down' };
lensInd.india_retail_unsecured_gnpa= { value: 1.7, pct_10y: 30, direction: 'flat' };
lensInd.india_smallticket_delinquency = { value: 6.4, pct_10y: 85, direction: 'up' };
lensInd.us_tariff_india_pct        = { value: 10,  pct_10y: 60, direction: 'down' };
lensInd.india_credit_personal_yoy  = { value: 16.9, pct_10y: 60, direction: 'up' };
lensInd.india_credit_industry_yoy  = { value: 18.2, pct_10y: 90, direction: 'up' };
lensInd.india_credit_msme_yoy      = { value: 22.6, pct_10y: 70, direction: 'up' };
lensInd.india_credit_infra_yoy     = { value: 3.0,  pct_10y: 15, direction: 'flat' };
lensInd.india_credit_cre_yoy       = { value: null, pct_10y: 50, direction: 'flat' };
const lens = new CreditCycleAnalyzer().analyze(lensInd, { sectors: [{ slug: 'india_credit_creditcard_yoy', impulse: 0.5, flag: 'watch' }] }).data;
assert(lens.funding.label === 'Tight', `CD 83% + 1.6pp gap under a rate hike should read Tight, got ${lens.funding.label}`);
assert(lens.quality.label === 'Unsecured stress', `Small-ticket 90+ DPD 6.4% should read Unsecured stress, got ${lens.quality.label}`);
assert(lens.phase.label === 'Late expansion, funding-constrained', `Decade-high credit growth + tight funding should read late expansion, got ${lens.phase.label}`);
assert(lens.exports.label === 'Parity or better', `10% US tariff is at ASEAN parity, got ${lens.exports.label}`);
const byName = Object.fromEntries(lens.heatmap.map(h => [h.name, h]));
assert(byName['Personal loans (unsecured)'].stance === 'Caution', `Unsecured book under delinquency stress must be Caution, got ${byName['Personal loans (unsecured)'].stance}`);
assert(byName['Credit cards'].stance === 'Caution', `Ponzi-drift flag must force Caution, got ${byName['Credit cards'].stance}`);
assert(byName['Industry (large & medium)'].stance === 'Selective', `Secured book at 90th percentile must be Selective (crowded), got ${byName['Industry (large & medium)'].stance}`);
assert(byName['MSME (micro & small)'].stance === 'Lend', `22.6% at 70th percentile with clean system GNPA must be Lend, got ${byName['MSME (micro & small)'].stance}`);
assert(byName['Infrastructure'].stance === 'Selective', `3% growth at 15th percentile is weak demand → Selective, got ${byName['Infrastructure'].stance}`);
assert(byName['Commercial real estate'].stance === 'No data', `Null growth must be No data, never guessed, got ${byName['Commercial real estate'].stance}`);
assert(lens.counts.no_data === 1, `Exactly one No data book expected, got ${lens.counts.no_data}`);
assert(/MSME/.test(lens.decision_rule) && /Personal loans/.test(lens.decision_rule), `Decision rule must name a Lend book and a Caution book: ${lens.decision_rule}`);
assert(typeof lens.narrative === 'string' && lens.narrative.includes('83') && lens.narrative.includes('6.4'), `Narrative must carry the CD ratio and delinquency numbers`);

// --- Empty-input path never throws and reports No data honestly ---
const emptyLens = new CreditCycleAnalyzer().analyze({}, null).data;
assert(emptyLens.funding.label === 'No data' && emptyLens.quality.label === 'No data', `Empty inputs must read No data on both gauges`);
assert(emptyLens.heatmap.every(h => h.stance === 'No data'), `Empty inputs must leave every sector book as No data`);
assert(/Insufficient data/.test(emptyLens.decision_rule), `Empty inputs must yield the insufficient-data decision rule`);

// ═══════════════════════════════════════════════════════════════════
// TOP RISK SELECTION (severity ranking, not array position)
// ═══════════════════════════════════════════════════════════════════
describe('Top Risk Selection');

// --- Regression guard for the exact bug reported: Sig1 (CREDIT CYCLE)
// always wins under .find()-style "first match" selection even when a
// LATER signal (e.g. Sig4 oil/commodity) is more extreme that day.
const biasedSignals = [
  { signal_num: 1, signal_theme: 'CREDIT CYCLE', status: 'risk', title: "Deposit Gap Forces RBI's Hand", pct_10y: 82, data_text: 'CD ratio 83.4%' },
  { signal_num: 2, signal_theme: 'CAPEX TRIGGER', status: 'watch', title: 'Capex holding steady', pct_10y: 55 },
  { signal_num: 3, signal_theme: 'SIP / RETAIL FLOWS', status: 'positive', title: 'SIP inflows strong', pct_10y: 70 },
  { signal_num: 4, signal_theme: 'OIL / COMMODITY RISK', status: 'risk', title: 'Oil price shock brewing', pct_10y: 97, data_text: 'Brent $95.93' },
  { signal_num: 5, signal_theme: 'GLOBAL LIQUIDITY', status: 'watch', title: 'Fed on hold', pct_10y: 50 },
  { signal_num: 6, signal_theme: 'INR / FX RESERVES', status: 'watch', title: 'Reserves stable', pct_10y: 48 },
  { signal_num: 7, signal_theme: 'UNDER THE RADAR', status: 'surprise', title: 'Something unexpected', pct_10y: 60 },
];
const rankedBiased = rankRiskSignals(biasedSignals);
assert(rankedBiased.top.signal_theme === 'OIL / COMMODITY RISK',
  `Old .find() bug: would always pick Sig1 (CREDIT CYCLE, 82nd %ile) over Sig4 (OIL, 97th %ile — more extreme). Got top=${rankedBiased.top.signal_theme}`);
assert(rankedBiased.runnerUp.signal_theme === 'CREDIT CYCLE',
  `Runner-up must be the next-most-extreme risk signal, got ${rankedBiased.runnerUp?.signal_theme}`);

// --- Stable tie-break: when severity is equal, earlier array position wins
// (deterministic, not random — avoids flapping between equally-extreme risks)
const tiedSignals = [
  { signal_num: 1, signal_theme: 'CREDIT CYCLE', status: 'risk', title: 'A', pct_10y: 90 },
  { signal_num: 4, signal_theme: 'OIL / COMMODITY RISK', status: 'risk', title: 'B', pct_10y: 10 }, // same |90-50|=40 vs |10-50|=40
];
const rankedTied = rankRiskSignals(tiedSignals);
assert(rankedTied.top.title === 'A', `Equal severity must tie-break to earlier array position (stable), got top="${rankedTied.top.title}"`);

// --- No risk-status signal at all → null (caller falls back to 'Monitoring')
const noRisk = rankRiskSignals([
  { signal_num: 1, signal_theme: 'CREDIT CYCLE', status: 'watch', title: 'Fine', pct_10y: 55 },
]);
assert(noRisk === null, `rankRiskSignals must return null when nothing is status:'risk'`);

// --- Single risk signal → no runner-up, no crash
const singleRisk = rankRiskSignals([
  { signal_num: 1, signal_theme: 'CREDIT CYCLE', status: 'risk', title: 'Only one', pct_10y: 90 },
]);
assert(singleRisk.top.title === 'Only one', `Single risk signal must still be selected`);
assert(singleRisk.runnerUp === null, `Single risk signal must have runnerUp:null, not throw`);

// --- Duplicate titles (two cards phrased identically) must not appear as
// their own "runner-up" of themselves
const dupTitleSignals = [
  { signal_num: 1, signal_theme: 'CREDIT CYCLE', status: 'risk', title: 'Same headline', pct_10y: 90 },
  { signal_num: 4, signal_theme: 'OIL / COMMODITY RISK', status: 'risk', title: 'Same headline', pct_10y: 60 },
  { signal_num: 6, signal_theme: 'INR / FX RESERVES', status: 'risk', title: 'Different one', pct_10y: 55 },
];
const rankedDup = rankRiskSignals(dupTitleSignals);
assert(rankedDup.runnerUp.title === 'Different one',
  `Runner-up must differ in TITLE from the top pick even if an intermediate card shares it, got "${rankedDup.runnerUp?.title}"`);

// --- Weekend-skip consistency: the skip decision and the cache reader
// must agree. The first time the skip path ever fired (Sat 2026-09-05)
// the reader dropped every daily slug as stale and the run failed on 24
// missing market indicators. Invariant: a daily entry stamped yesterday is
// served under the non-trading window, and non-daily entries are NOT
// dropped by that window (it is an OR with the normal freshness rule).
{
  const cache = readCache();
  const stamps = Object.values(cache.last_updated).filter(Boolean).sort();
  if (stamps.length > 0) {
    const latest = stamps[stamps.length - 1];
    const nextDay = new Date(new Date(latest + 'T00:00:00Z').getTime() + 86400000).toISOString().slice(0, 10);
    const windowed = getCachedIndicators(nextDay, { maxAgeDays: NON_TRADING_MAX_AGE_DAYS });
    const strict = getCachedIndicators(nextDay);
    const dailyStampedLatest = Object.keys(cache.indicators)
      .filter(s => MARKET_SLUGS.has(s) && cache.last_updated[s] === latest);
    for (const s of dailyStampedLatest) {
      assert(windowed[s] !== undefined, `Non-trading window must serve daily slug "${s}" stamped ${latest} on ${nextDay}`);
    }
    // whatever the strict rule keeps, the windowed read must keep too (OR semantics)
    for (const s of Object.keys(strict)) {
      assert(windowed[s] !== undefined, `Windowed read must be a superset of the strict read (dropped "${s}")`);
    }
  }
}

// --- Cache stamp migration (pure): pre-fix stamps on non-daily slugs are
// reset to an epoch date so the frozen macro data actually refetches;
// daily slugs and post-fix stamps are untouched; idempotent.
{
  const c = {
    indicators: { cpi_headline: { value: 3 }, india_gdp_yoy: { value: 7 }, nifty50: { value: 23000 }, re_launches_units: { value: 100 } },
    last_updated: { cpi_headline: '2026-09-04', india_gdp_yoy: '2026-09-04', nifty50: '2026-09-04', re_launches_units: '2026-09-07' },
    last_changed: {}, supabase_snapshot: {}, schema_v: undefined,
  };
  const reset = migrateCacheStamps(c);
  assert(reset === 2, `Migration must reset exactly the 2 pre-fix non-daily stamps, got ${reset}`);
  assert(c.last_updated.cpi_headline === '2000-01-01', `Monthly pre-fix stamp must be reset to epoch`);
  assert(c.last_updated.india_gdp_yoy === '2000-01-01', `Quarterly pre-fix stamp must be reset to epoch`);
  assert(c.last_updated.nifty50 === '2026-09-04', `Daily stamp must be untouched by the migration`);
  assert(c.last_updated.re_launches_units === '2026-09-07', `Post-fix stamp (genuine fetch) must be untouched`);
  assert(migrateCacheStamps(c) === 0, `Migration must be idempotent (schema_v marks it done)`);
}

// --- Output backfill (pure): a missed fetch takes the cached value for the
// day's output; a real fetch is never overridden; no cache → stays null.
{
  const fresh = {
    a: { value: null, value_str: 'Awaited' },          // missed, cache has it
    b: { value: 5, value_str: '5' },                    // real fetch
    c: { value: 0, fetch_error: 'HTTP 404' },           // failed sentinel, cache has it
    d: { value: null },                                  // missed, no cache
  };
  const cached = { a: { value: 42, value_str: '42' }, b: { value: 999 }, c: { value: 7 } };
  const n = backfillFromCache(fresh, cached);
  assert(n === 2, `Backfill must fill exactly the 2 recoverable misses, got ${n}`);
  assert(fresh.a.value === 42 && fresh.a.served_from_cache === true, `Missed slug must take the cached value and be marked`);
  assert(fresh.b.value === 5, `A real fetch must never be overridden by the cache`);
  assert(fresh.c.value === 7, `A fetch_error sentinel must be backfilled`);
  assert(fresh.d.value === null, `No cached value → stays null (honest Awaited)`);
}

// --- Future-vintage self-heal. Real case from the 14 SEP manual run: the
// extractor returned ecb_deposit_rate with vintage "2026-09-16" (the next
// ECB meeting, two days ahead) and the Validator hard-failed the edition
// after every agent had already run. The orchestrator now swaps in the
// cached print BEFORE updateCache; the Validator only warns.
{
  assert(isVintageInFuture('2026-09-16', '2026-09-14') === true, `ISO vintage two days ahead is in the future`);
  assert(isVintageInFuture('2026-09-14', '2026-09-14') === false, `Same-day vintage is not in the future`);
  assert(isVintageInFuture('Sep 2026', '2026-09-14') === false, `Current month is allowed`);
  assert(isVintageInFuture('Oct 2026', '2026-09-14') === true, `Next month is in the future`);
  assert(isVintageInFuture('Q2 FY27', '2026-09-14') === true, `Q2 FY27 (Jul-Sep 2026) ends after 14 Sep → future`);
  assert(isVintageInFuture('Q1 FY27', '2026-09-14') === false, `Q1 FY27 (Apr-Jun 2026) is past`);
  // Month-name branch is UTC-anchored (Date.UTC), not local-timezone — a
  // "YYYY-MM-DD" runDate parses as UTC midnight, so reading it back with
  // local-timezone Date accessors (getFullYear/getMonth) drifted a day on
  // any runner west of UTC, flipping "current month" to "future" right
  // at a month boundary. These pin the exact boundary dates that exposed
  // it (correct under Date.UTC regardless of the host machine's TZ).
  assert(isVintageInFuture('Oct 2026', '2026-10-01') === false, `The 1st of the vintage's own month is current, not future`);
  assert(isVintageInFuture('Sep 2026', '2026-09-30') === false, `The last day of the vintage's own month is current, not future`);
  assert(isVintageInFuture('Oct 2026', '2026-09-30') === true, `The day before month-end, next month is still future`);
  assert(isVintageInFuture('Awaited', '2026-09-14') === false && isVintageInFuture(null, '2026-09-14') === false,
    `Awaited/null vintages are never "future"`);

  const fresh = {
    ecb_deposit_rate: { value: 2.5, vintage: '2026-09-16', confidence: 'high' }, // future, cache good
    boj_rate:         { value: 1.0, vintage: '2026-09-10', confidence: 'high' }, // sane → untouched
    fao_food_index:   { value: 130, vintage: 'Oct 2026', confidence: 'medium' }, // future, no cache
    us_cpi:           { value: 3.3, vintage: '2026-11-01' },                     // future, cache ALSO future → blank
  };
  const cached = {
    ecb_deposit_rate: { value: 2.25, vintage: '2026-07-24', confidence: 'high' },
    boj_rate: { value: 0.75, vintage: '2026-07-31' },
    us_cpi: { value: 3.1, vintage: '2026-12-01' },
  };
  const healed = healFutureVintages(fresh, cached, '2026-09-14');
  assert(healed.length === 3 && healed.includes('ecb_deposit_rate') && healed.includes('fao_food_index') && healed.includes('us_cpi'),
    `Exactly the 3 future-vintage prints must be healed, got ${JSON.stringify(healed)}`);
  assert(fresh.ecb_deposit_rate.value === 2.25 && fresh.ecb_deposit_rate.vintage === '2026-07-24' && fresh.ecb_deposit_rate.served_from_cache === true,
    `Future-vintage print with a sane cached value must take the cached print and be marked`);
  assert(/future vintage 2026-09-16/.test(fresh.ecb_deposit_rate.heal_reason), `Heal reason must record the bad vintage for the ops log`);
  assert(fresh.boj_rate.value === 1.0 && fresh.boj_rate.vintage === '2026-09-10' && !fresh.boj_rate.served_from_cache,
    `A sane print must never be touched by the heal`);
  assert(fresh.fao_food_index.value === 130 && fresh.fao_food_index.vintage === 'Awaited' && fresh.fao_food_index.confidence === 'low',
    `Future vintage with no cache keeps the value, blanks the vintage, drops confidence`);
  assert(fresh.us_cpi.vintage === 'Awaited', `A cached print that is itself future-dated must not be substituted`);
  assert(healFutureVintages(fresh, cached, '2026-09-14').length === 0, `Heal must be idempotent`);
  assert(healFutureVintages(undefined, cached, '2026-09-14').length === 0, `Heal must tolerate a missing set`);

  const rulesSrc = readFileSync(join(__dirname, 'agents', 'Production', 'Validator', 'skills', 'validation-rules.js'), 'utf8');
  assert(/warnings\.push\(`L2: indicator "\$\{slug\}" vintage/.test(rulesSrc) && !/errors\.push\(`L2: indicator "\$\{slug\}" vintage/.test(rulesSrc),
    `L2 future-vintage must be a warning now that the heal step runs upstream`);
  assert(/import \{ isVintageInFuture \} from '\.\.\/\.\.\/\.\.\/\.\.\/src\/utils\/vintage\.js'/.test(rulesSrc),
    `Validator must share isVintageInFuture with the heal step (one definition)`);
  const orchSrc = readFileSync(join(__dirname, 'agents', 'CEO', 'orchestrate.js'), 'utf8');
  assert(orchSrc.indexOf('healFutureVintages(') < orchSrc.indexOf('updateCache(allFresh'),
    `Heal must run BEFORE updateCache so a future vintage is never persisted`);
}

// --- Persona-anchor scrubber. The other half of the 14 SEP failure: a
// single "Mishra" in the editorial output failed the whole edition (L7).
// Now the orchestrator rewrites the attribution and L7 only warns.
{
  const cases = [
    ['As Neelkanth Mishra notes, the dual economy is widening.', 'The dual economy is widening.'],
    ['Applying the Munger inversion here: what would make this fail?', 'Applying the inversion here: what would make this fail?'],
    ['Mishra would argue that the proxy data contradicts the headline.', 'The proxy data contradicts the headline.'],
    ["This is Munger's inversion in action.", 'This is the inversion in action.'],
    ['<p>GDP at <strong>7.8%</strong> passes the Mishra proxy test.</p>', '<p>GDP at <strong>7.8%</strong> passes the proxy test.</p>'],
    ["In the FT's voice: yields are the story.", 'Yields are the story.'],
    ['A BCG senior partner would say the portfolio is too wide.', 'A senior partner would say the portfolio is too wide.'],
  ];
  for (const [input, expected] of cases) {
    const out = scrubBannedNames(input);
    assert(out === expected, `scrub(${JSON.stringify(input)}) → ${JSON.stringify(out)}, expected ${JSON.stringify(expected)}`);
    assert(scanBannedNames(out).length === 0, `Scrubbed text must pass the scanner: ${JSON.stringify(out)}`);
  }
  const clean = 'Reliance is over-extended on capex; the front foot is soft.';
  assert(scrubBannedNames(clean) === clean, `Clean text must come back byte-identical`);
  assert(scrubBannedNames(null) === null && scrubBannedNames(42) === 42, `Non-strings pass through untouched`);
  assert(scrubBannedNames(scrubBannedNames(cases[0][0])) === cases[0][1], `Scrub must be idempotent`);

  const surfaces = {
    execSummary: {
      verdict_line: 'As Mishra notes, the CD ratio is the tell.',
      regime_narratives: { growth: 'Munger would argue growth is hollow.', credit: 'Deposits lag credit.' },
      data: [{ para_num: 1, para_html: '<p>Apply the Mishra proxy test.</p>' }, { para_num: 2, para_html: '<p>Clean.</p>' }],
    },
    regime: { data: [{ dimension: 'growth', signal_text: "Munger's inversion says no.", metric_summary: 'GDP 7.8%', badge_label: 'Slowing Pace' }] },
    signals: { data: [{ title: 'Deposit Gap', data_text: 'CD 83%', implication: 'Per McKinsey, banks will compete.', pct_note: '' }] },
    leverage: { data: { narrative: 'No Minsky moment yet.' } },
  };
  const n = scrubReaderSurfaces(surfaces);
  assert(n === 5, `Exactly the 5 leaking fields must be rewritten, got ${n}`);
  assert(surfaces.execSummary.verdict_line === 'The CD ratio is the tell.', `verdict_line scrubbed: ${surfaces.execSummary.verdict_line}`);
  assert(surfaces.execSummary.regime_narratives.growth === 'Growth is hollow.', `regime narrative scrubbed: ${surfaces.execSummary.regime_narratives.growth}`);
  assert(surfaces.execSummary.regime_narratives.credit === 'Deposits lag credit.', `clean narrative untouched`);
  assert(surfaces.execSummary.data[0].para_html === '<p>Apply the proxy test.</p>', `para_html scrubbed: ${surfaces.execSummary.data[0].para_html}`);
  assert(surfaces.regime.data[0].signal_text === 'The inversion says no.', `signal_text scrubbed: ${surfaces.regime.data[0].signal_text}`);
  assert(surfaces.signals.data[0].implication === 'Banks will compete.', `implication scrubbed: ${surfaces.signals.data[0].implication}`);
  assert(surfaces.leverage.data.narrative === 'No Minsky moment yet.', `Minsky is a framework name, not a persona anchor — untouched`);
  assert(scrubReaderSurfaces({}) === 0 && scrubReaderSurfaces() === 0, `Scrub must tolerate missing surfaces`);

  const rulesSrc = readFileSync(join(__dirname, 'agents', 'Production', 'Validator', 'skills', 'validation-rules.js'), 'utf8');
  assert(/warnings\.push\(\s*`L7: Persona-anchor/.test(rulesSrc) && !/errors\.push\(\s*`L7: Persona-anchor/.test(rulesSrc),
    `L7 must warn, not fail, now that the scrubber runs upstream`);
  const orchSrc = readFileSync(join(__dirname, 'agents', 'CEO', 'orchestrate.js'), 'utf8');
  assert(orchSrc.indexOf('scrubReaderSurfaces({') > orchSrc.indexOf('Regime narratives upgraded') &&
         orchSrc.indexOf('scrubReaderSurfaces({') < orchSrc.indexOf('new DashboardRenderer().render('),
    `Scrub must run after the editorial phase and before the renderer`);
}

// --- Resilience layer. The 09–14 SEP streak was six silent failures on
// one billing error. These pin the four behaviours that stop a repeat:
// classify → retry by cause → serve cache → alert a human.
{
  // Classification — from the exact strings the SDK / skills produce
  const billing = new Error('400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."}}');
  assert(classifyModelError(billing) === 'billing', `Empty-balance error must classify as billing`);
  assert(classifyModelError(Object.assign(new Error('authentication_error: invalid x-api-key'), { status: 401 })) === 'auth', `401 must classify as auth`);
  assert(classifyModelError(Object.assign(new Error('rate_limit_error'), { status: 429 })) === 'rate_limit', `429 must classify as rate_limit`);
  assert(classifyModelError(Object.assign(new Error('Overloaded'), { status: 529 })) === 'overloaded', `529 must classify as overloaded`);
  assert(classifyModelError(Object.assign(new Error('Internal server error'), { status: 500 })) === 'server', `500 must classify as server`);
  assert(classifyModelError(new Error('fetch failed')) === 'server', `Network drop must classify as server (retryable)`);
  assert(classifyModelError(new Error("Cannot read properties of undefined (reading 'value')")) === null, `A code bug must NOT classify as a model error`);
  assert(classifyModelError(null) === null, `null error → null`);
  assert(isTerminalModelError('billing') && isTerminalModelError('auth') && !isTerminalModelError('server') && !isTerminalModelError(null),
    `Only billing/auth are terminal`);

  // Retry schedule by cause
  assert(retryDelaysFor('billing').length === 0 && retryDelaysFor('auth').length === 0, `Terminal errors get zero retries`);
  assert(retryDelaysFor('rate_limit').length === 3 && retryDelaysFor('overloaded').length === 3 && retryDelaysFor('server').length === 3,
    `Transient errors get three spaced retries`);
  assert(retryDelaysFor(null).length === 1 && retryDelaysFor(null)[0] === 5000, `Unknown errors keep the original single 5s retry`);
  for (const k of ['rate_limit', 'overloaded', 'server']) {
    const d = retryDelaysFor(k);
    assert(d.every((v, i) => i === 0 || v > d[i - 1]), `${k} backoff must be increasing`);
  }

  // Pre-flight: terminal → not ok; transient → ok (agents retry); success → ok
  const fakeClient = (err) => ({ messages: { create: async () => { if (err) throw err; return {}; } } });
  const pfBilling = await preflightModelCheck({ client: fakeClient(billing) });
  assert(pfBilling.ok === false && pfBilling.kind === 'billing', `Pre-flight must fail fast on billing`);
  const pfOverloaded = await preflightModelCheck({ client: fakeClient(Object.assign(new Error('Overloaded'), { status: 529 })) });
  assert(pfOverloaded.ok === true && pfOverloaded.kind === 'overloaded', `Pre-flight must NOT abort on a transient overload`);
  const pfOk = await preflightModelCheck({ client: fakeClient(null) });
  assert(pfOk.ok === true && pfOk.kind === null, `Pre-flight passes on success`);

  // Retry-window idempotence
  const dir = mkdtempSync(join(tmpdir(), 'mi-pub-'));
  const idx = join(dir, 'index.html');
  writeTmp(idx, '<script>window.__MACRO_DATA__ = {"run":{"run_date":"2026-09-15","ist_time":"05:15 IST"}};</script>');
  assert(alreadyPublished('2026-09-15', idx) === true, `Today's date in the committed index → already published`);
  assert(alreadyPublished('2026-09-16', idx) === false, `A different date → not published`);
  assert(alreadyPublished('2026-09-15', join(dir, 'missing.html')) === false, `Missing index → not published (never throws)`);

  // Alert text carries the fix, not just the error
  const alert = formatFailureAlert({ dateStr: '15 SEP 2026', kind: 'billing', reason: billing.message, runUrl: 'https://github.com/x/y/actions/runs/1', phase: 'Pre-flight' });
  assert(alert.includes('FAILED — 15 SEP 2026') && alert.includes('Plans &amp; Billing') && alert.includes('Open run log') && alert.includes('Phase: Pre-flight'),
    `Billing alert must name the date, the fix, the phase and link the run`);
  assert(!/<script/.test(formatFailureAlert({ dateStr: 'x', kind: 'unknown', reason: '<script>alert(1)</script>' })), `Alert must escape the error text`);
  assert(formatFailureAlert({ dateStr: 'x', kind: 'not-a-kind', reason: 'r' }).includes('Open the run log'), `Unknown kinds fall back to the generic fix`);

  // Budget alerts must read as "cost guard, not an outage" — the 12 DEC
  // 2026 incident was a false "FAILED" alarm on a free no-op retry that
  // happened to land after the budget was already exhausted.
  const budgetAlert = formatFailureAlert({ dateStr: '12 DEC 2026', kind: 'budget', reason: 'Monthly spend $4.94 exceeds $5 cap', runUrl: 'https://github.com/x/y/actions/runs/1' });
  assert(budgetAlert.includes('💰') && budgetAlert.includes('budget cap reached (12 DEC 2026)') && !budgetAlert.includes('run FAILED'),
    `Budget alert must use its own calm header, not the generic "run FAILED"`);
  assert(budgetAlert.includes('not a crash') && budgetAlert.includes('MONTHLY_BUDGET_USD'), `Budget alert's fix text must say it isn't a crash and name the real knob`);

  const budgetEmail = formatBudgetAlertEmail({ dateStr: '12 DEC 2026', reason: 'Monthly spend $4.94 exceeds $5 cap', runUrl: 'https://github.com/x/y/actions/runs/1' });
  assert(budgetEmail.subject.includes('not an outage') && budgetEmail.subject.includes('12 DEC 2026'),
    `Budget email subject alone must say it's not an outage (triage from a phone notification)`);
  assert(budgetEmail.html.includes('not an outage') && budgetEmail.html.includes('Monthly spend $4.94 exceeds $5 cap') && budgetEmail.html.includes('MONTHLY_BUDGET_USD'),
    `Budget email body must carry the reason and the fix`);
  assert(!/<script/.test(formatBudgetAlertEmail({ dateStr: 'x', reason: '<script>alert(1)</script>' }).html), `Budget email must escape the error text too`);

  // Wiring: every exit path alerts; Supabase is non-fatal; fetchers fall back to cache
  const orchSrc = readFileSync(join(__dirname, 'agents', 'CEO', 'orchestrate.js'), 'utf8');
  assert((orchSrc.match(/sendFailureAlert\(/g) || []).length >= 5, `Budget, pre-flight, validation, Supabase and the catch-all must each alert`);
  assert(orchSrc.includes('preflightModelCheck()') && orchSrc.indexOf('preflightModelCheck()') < orchSrc.indexOf("logger.phase('DataIntelligence')"),
    `Pre-flight must run before any agent spends`);
  assert(orchSrc.includes("process.env.FORCE_RERUN !== 'true' && alreadyPublished(isoDate)"), `Retry window must be a no-op after a successful 03:00 run unless forced`);
  // The 12 DEC 2026 incident, exactly: a free no-op retry must never be
  // able to reach the budget guard and get reported as a failure.
  assert(orchSrc.indexOf('alreadyPublished(isoDate)') < orchSrc.indexOf('checkBudget(isoDate)'),
    `Retry-window no-op must be checked BEFORE the budget guard, or an exhausted budget turns a free no-op into a false "FAILED" alert`);
  assert(/catch \(err\) \{\s*console\.warn\(`  ⚠ SupabaseWriter failed \(non-fatal/.test(orchSrc), `SupabaseWriter must be non-fatal`);
  assert((orchSrc.match(/fetchOrCached\(/g) || []).length >= 4, `Macro, RE and Leverage fetchers must fall back to cache when the model is down`);

  // Email wiring: budget is the only kind that emails; Telegram is best-effort
  const resSrc = readFileSync(join(__dirname, 'src', 'utils', 'resilience.js'), 'utf8');
  assert(resSrc.includes("kind === 'budget'") && resSrc.includes("await import('./email-alert.js')"),
    `Only the budget kind may trigger the email channel`);
  assert(/let telegramSent = false;[\s\S]{0,1000}return telegramSent;/.test(resSrc),
    `A failed Telegram send must not stop the budget email from being attempted`);

  const wf = readFileSync(join(__dirname, '..', '.github', 'workflows', 'daily-dashboard.yml'), 'utf8');
  assert(wf.includes("cron: '30 21 * * *'") && wf.includes("cron: '30 23 * * *'"), `Workflow must schedule the edition AND a retry window`);
  assert(wf.includes("FORCE_RERUN:          ${{ github.event_name == 'workflow_dispatch' }}"), `Manual runs must force a rerun`);
  assert(wf.includes('name: Alert on failure') && wf.includes('if: failure()') && wf.includes('api.telegram.org'), `Workflow-level failures must alert Telegram`);
  assert(wf.includes('RESEND_API_KEY:      ${{ secrets.RESEND_API_KEY }}') && wf.includes('ALERT_EMAIL:         ${{ secrets.ALERT_EMAIL }}'),
    `Daily workflow must pass the email secrets through to the pipeline`);
  const keepAliveCurl = (wf.match(/curl -sf "\$SUPABASE_URL[^\n]*/) || [''])[0];
  assert(keepAliveCurl.includes('dashboard_runs?select=run_date') && !keepAliveCurl.includes('run_metadata'), `Keep-alive must query a table that exists`);

  const manualWf = readFileSync(join(__dirname, '..', '.github', 'workflows', 'manual-trigger.yml'), 'utf8');
  assert(manualWf.includes('RESEND_API_KEY:      ${{ secrets.RESEND_API_KEY }}') && manualWf.includes('ALERT_EMAIL:         ${{ secrets.ALERT_EMAIL }}'),
    `Manual-trigger workflow must pass the email secrets through too`);

  const congWf = readFileSync(join(__dirname, '..', '.github', 'workflows', 'conglomerates-monthly.yml'), 'utf8');
  assert(congWf.includes('RESEND_API_KEY:          ${{ secrets.RESEND_API_KEY }}') && congWf.includes('ALERT_EMAIL:             ${{ secrets.ALERT_EMAIL }}'),
    `ConglomeratesTracker's monthly run shares the same budget cap, so it must pass the email secrets too`);
}

// --- Cost Ledger: the exact mechanism behind the 31 OCT 2026 "Budget
// exceeded" run — checkBudget()/recordRunCost() read/write the real,
// committed output/cost-ledger.json. Until now this module had NO
// pre-flight coverage at all, so a change to its month-rollover or
// rounding logic could silently break the budget cap with nothing to
// catch it. checkBudget/getMonthSpend/recordRunCost/getCostSummary all
// take an optional ledgerPath override (same convention as
// alreadyPublished()'s indexPath above) so these assertions run against
// a disposable temp file, never the live ledger.
describe('Cost Ledger — budget cap isolation');
{
  const { checkBudget, getMonthSpend, recordRunCost, getCostSummary } =
    await import('./src/utils/cost-ledger.js');

  const ledgerDir = mkdtempSync(join(tmpdir(), 'mi-ledger-'));
  const ledgerPath = join(ledgerDir, 'cost-ledger.json');

  // Missing ledger file → zero spend, never throws
  assert(getMonthSpend('2026-11-01', ledgerPath).cost_usd === 0, `No ledger file yet → $0 spent`);
  const freshBudget = checkBudget('2026-11-01', 0.18, ledgerPath);
  assert(freshBudget.allowed === true && freshBudget.remaining_usd === 5, `A fresh month has the full $5 cap available`);

  recordRunCost('2026-11-01', 4.86, 'run-1', ledgerPath);
  const afterOneRun = getMonthSpend('2026-11-01', ledgerPath);
  assert(afterOneRun.runs === 1 && afterOneRun.cost_usd === 4.86, `Spend persists across calls via the same ledgerPath`);

  const tightBudget = checkBudget('2026-11-01', 0.18, ledgerPath);
  assert(tightBudget.allowed === false, `$4.86 spent + $0.18 estimated > $5 cap → not allowed (the exact 31 OCT 2026 case)`);
  assert(Math.abs(tightBudget.remaining_usd - 0.14) < 0.001, `Remaining must be $0.14, got ${tightBudget.remaining_usd}`);

  // A new calendar month must NOT see the previous month's spend
  const nextMonth = checkBudget('2026-12-01', 0.18, ledgerPath);
  assert(nextMonth.allowed === true && nextMonth.remaining_usd === 5, `Nov's spend must not carry into Dec — the cap resets monthly`);

  // Re-running recordRunCost must accumulate, not overwrite
  recordRunCost('2026-11-02', 0.10, 'run-2', ledgerPath);
  const afterTwoRuns = getMonthSpend('2026-11-01', ledgerPath);
  assert(afterTwoRuns.runs === 2 && Math.abs(afterTwoRuns.cost_usd - 4.96) < 0.001, `A second run in the same month must accumulate onto the first`);

  const summary = getCostSummary('2026-11-02', 0.10, ledgerPath);
  assert(summary.includes('Run: $0.10') && summary.includes('MTD: $5.06/$5.00') && summary.includes('Runs: 3'), `Summary string must show this run, correct MTD (incl. this run), and the next run count: "${summary}"`);

  // A corrupt ledger file must degrade to empty, never crash the budget check
  writeTmp(ledgerPath, 'not valid json{{{');
  assert(getMonthSpend('2026-11-01', ledgerPath).cost_usd === 0, `Corrupt ledger file → treated as empty, never throws`);
}

// --- Model-cost table sync: RunLogger.agentCost() falls back to
// MODEL_COSTS['none'] (zero cost, NO warning) for any model string it
// doesn't recognize. If a model-ID literal is updated at a call site
// without also updating this table, every run's recorded cost silently
// drops to $0 — defeating the budget cap the same way as the 31 OCT
// incident, but with no error to even point at. This asserts every
// claude-* model literal actually used anywhere in agents/ or src/ has a
// matching entry in the exported MODEL_COSTS table.
describe('Model Cost Table — sync with real call sites');
{
  const { MODEL_COSTS } = await import('./agents/CEO/run-log.js');
  const { readdirSync, statSync } = await import('fs');

  function listJsFiles(dir) {
    let out = [];
    for (const entry of readdirSync(dir)) {
      const p = join(dir, entry);
      const st = statSync(p);
      if (st.isDirectory()) out = out.concat(listJsFiles(p));
      else if (entry.endsWith('.js')) out.push(p);
    }
    return out;
  }

  const sourceFiles = [...listJsFiles(join(__dirname, 'agents')), ...listJsFiles(join(__dirname, 'src'))];
  const modelIdsUsed = new Set();
  for (const f of sourceFiles) {
    const src = readFileSync(f, 'utf8');
    for (const m of src.matchAll(/model:\s*['"`](claude-[a-z0-9.-]+)['"`]/g)) {
      modelIdsUsed.add(m[1]);
    }
  }
  assert(modelIdsUsed.size > 0, `Sanity: must find at least one real model: '...' call site`);
  const missing = [...modelIdsUsed].filter(id => !(id in MODEL_COSTS));
  assert(missing.length === 0, `Every model ID actually used in an API call must have a MODEL_COSTS entry (silent $0-cost fallback otherwise) — missing: ${JSON.stringify(missing)}`);
}

// --- Hook history / Risk history: both persist cross-run state keyed by
// date and previously assumed strict append order (array position IS
// chronological order) with NO test coverage, because recordHook() and
// recordTopRisk() read/wrote a fixed path with no override — the same
// "untestable, so untested, so unnoticed" shape as the cost-ledger gap.
// DATE_OVERRIDE is a real, operator-triggered backfill path (confirmed
// by ist-date.js's own comment on a past incident); backfilling a date
// OLDER than the latest entry on file used to append it after today's,
// silently corrupting every getRecentThemes/getRecentSlugs slice(-N) and
// getStreak() backward walk from that point on. Both now sort by date on
// every write and take an injectable path override, same convention as
// alreadyPublished()/cost-ledger.js above.
describe('Hook History & Risk History — chronological order on backfill');
{
  const { loadHookHistory, recordHook } = await import('./src/utils/hook-writer.js');
  const hookDir = mkdtempSync(join(tmpdir(), 'mi-hookhist-'));
  const hookPath = join(hookDir, 'hook-history.json');

  recordHook('2026-11-05', 'Fifth hook.', [], hookPath);
  recordHook('2026-11-07', 'Seventh hook.', [], hookPath);
  // Backfill an OLDER date after two newer ones already exist on file
  recordHook('2026-11-03', 'Third hook (backfilled after the fact).', [], hookPath);

  const dates = loadHookHistory(hookPath).entries.map(e => e.date);
  assert(JSON.stringify(dates) === JSON.stringify(['2026-11-03', '2026-11-05', '2026-11-07']),
    `Entries must stay sorted chronologically regardless of write order, got ${JSON.stringify(dates)}`);

  // Re-recording an existing date (idempotent re-run) must update in
  // place, not duplicate or reorder
  recordHook('2026-11-05', 'Fifth hook, revised.', [], hookPath);
  const after = loadHookHistory(hookPath).entries;
  assert(after.length === 3 && after[1].verdict_line === 'Fifth hook, revised.',
    `Re-running the same date must update in place, not duplicate`);

  const { getStreak, recordTopRisk } = await import('./src/utils/risk-tracker.js');
  const riskDir = mkdtempSync(join(tmpdir(), 'mi-riskhist-'));
  const riskPath = join(riskDir, 'risk-history.json');

  recordTopRisk('2026-11-05', 'CREDIT CYCLE', 'Fifth day', riskPath);
  recordTopRisk('2026-11-06', 'CREDIT CYCLE', 'Sixth day', riskPath);
  recordTopRisk('2026-11-07', 'CREDIT CYCLE', 'Seventh day', riskPath);
  assert(getStreak('CREDIT CYCLE', '2026-11-07', riskPath) === 2,
    `Before the backfill: 2 prior consecutive days (05, 06), excluding today (07)`);

  // Backfill an OLDER date with a DIFFERENT theme, after newer same-theme
  // entries already exist — must not land after them and inflate/break
  // the streak walk from the array's end.
  recordTopRisk('2026-11-04', 'INFLATION', 'Fourth day (backfilled)', riskPath);
  assert(getStreak('CREDIT CYCLE', '2026-11-07', riskPath) === 2,
    `Backfilling an older, different-theme day must not change the streak read from today's end — got a different count, meaning the backfill landed out of order`);
  assert(getStreak('INFLATION', '2026-11-07', riskPath) === 0,
    `The backfilled theme must not appear to be "currently winning" just because it's now in history`);
}

// --- ConglomeratesTracker shares output/cost-ledger.json's $5/month cap
// with the daily CEO pipeline (same checkBudget/recordRunCost, same
// file). CEO's budget guard alerts on exhaustion; ConglomeratesTracker's
// didn't — a console.error on a monthly cron nobody tails is the same
// "silently blocked" shape as the 31 OCT 2026 incident, just monthly
// instead of daily.
describe('ConglomeratesTracker — budget guard alerts');
{
  const congSrc = readFileSync(join(__dirname, 'agents', 'ConglomeratesTracker', 'orchestrate.js'), 'utf8');
  assert(congSrc.includes("import { sendFailureAlert, currentRunUrl } from '../../src/utils/resilience.js'"),
    `ConglomeratesTracker must import the same alert helpers CEO uses`);
  assert(/if \(!budget\.allowed\) \{[\s\S]{0,600}sendFailureAlert\([\s\S]{0,400}process\.exit\(1\)/.test(congSrc),
    `Budget-exceeded path must alert BEFORE exiting, not just console.error + exit`);
}

// --- GitPublisher: a swallowed rebase failure used to fall straight
// through to an unconditional push. If the rebase stopped mid-way, HEAD
// could simply be a commit already on origin/main — making that push a
// silent no-op (this run's dashboard, cost-ledger and cache update never
// reach main, reported as success anyway). All three workflows that
// push to main must also share a concurrency group — the primary way
// two runs could overlap and actually hit this — so both the trigger
// and the swallow itself are covered.
describe('GitPublisher & workflow concurrency — no silent no-op push');
{
  const gitOpsSrc = readFileSync(join(__dirname, 'agents', 'Infrastructure', 'GitPublisher', 'skills', 'git-ops.js'), 'utf8');
  assert(!/git pull --rebase origin main \|\| true/.test(gitOpsSrc), `Rebase failure must not be swallowed — it must throw like every other command in this list`);
  assert(/'git pull --rebase origin main',/.test(gitOpsSrc), `Rebase command must still run, just without the error-swallow`);

  for (const wf of ['daily-dashboard.yml', 'manual-trigger.yml']) {
    const src = readFileSync(join(__dirname, '..', '.github', 'workflows', wf), 'utf8');
    assert(/concurrency:\s*\n\s*group:\s*macrointelligence-publish\s*\n\s*cancel-in-progress:\s*false/.test(src),
      `${wf} must share the macrointelligence-publish concurrency group (queue, don't cancel) — otherwise a manual run can overlap the scheduled one and race on the git push`);
  }
  const congWf = readFileSync(join(__dirname, '..', '.github', 'workflows', 'conglomerates-monthly.yml'), 'utf8');
  assert(/concurrency:\s*\n\s*group:\s*macrointelligence-publish/.test(congWf),
    `conglomerates-monthly.yml must share the same concurrency group — it pushes to main and shares cost-ledger.json too`);
}

// --- Executive summary "So What" format. Sections are title / The facts /
// The tension / Bottom line, assembled deterministically from the fields
// the model returns so the structure can never drift.
describe('Executive Summary — So What format');
{
  const { formatSoWhat, lintSoWhat, inlineOnly, hasSoWhatFields, SO_WHAT_LIMITS } =
    await import('./agents/Editorial/ExecutiveSummaryWriter/skills/so-what-format.js');

  const canonical = {
    title: 'Global Macro Paradox — Acceleration Meets Deceleration',
    facts: [
      'US PMI <strong>56.0</strong> (84th percentile), Euro Stoxx 50 at <strong>6,299</strong> (100th percentile) signal re-acceleration',
      'But US GDP SAAR slowed to <strong>1.5%</strong> from 2.1%; China at <strong>4.3%</strong> from 5.0% with PMI 49.5 (contraction)',
      'US 10Y at <strong>4.96%</strong> (90th percentile) vs Fed funds 3.63% — bond market tightening for the Fed',
      'BOJ at <strong>1.0%</strong> (86th percentile, up from 0.75%) driving yen carry unwind; INR at <strong>96.15</strong> (91st percentile)',
    ],
    tension: 'DM growth appears accelerating on surveys, but nominal GDP growth is already decelerating and real tightening is embedded in 10Y yields. China weak prevents commodity reflation from sustaining.',
    bottom_line: 'Equity valuations pricing growth re-acceleration; macro data pricing slowdown. BOJ is the underappreciated tail risk for India liquidity flows.',
  };
  const html = formatSoWhat(canonical, 'Global Macro Regime');
  assert(html.startsWith('<h4>Global Macro Paradox — Acceleration Meets Deceleration</h4>'), `Title renders as h4: ${html.slice(0, 80)}`);
  assert(html.includes('<p><b>The facts:</b></p><ul><li>US PMI <strong>56.0</strong>'), `Facts render as a labelled list with <strong> figures preserved`);
  assert((html.match(/<li>/g) || []).length === 4, `All four facts render`);
  assert(html.includes('<p><b>The tension:</b> DM growth appears'), `Tension renders with its label inline`);
  assert(html.includes('<p><b>Bottom line:</b> Equity valuations'), `Bottom line renders with its label inline`);
  assert(!/\sclass=|\sstyle=|\sid=/.test(html), `Output must be tags only — no attributes (PDF sanitiser strips them)`);
  assert(lintSoWhat(canonical, 'Global Macro Regime').length === 0, `Canonical example must lint clean: ${JSON.stringify(lintSoWhat(canonical, 'Global Macro Regime'))}`);

  // Sanitisation of model-supplied strings
  assert(inlineOnly('<p>GDP <strong onclick="x()">7.8%</strong> <script>alert(1)</script><a href="j">x</a></p>') === 'GDP <strong>7.8%</strong> x',
    `inlineOnly keeps <strong> without attributes and drops every other tag`);
  const hostile = formatSoWhat({ title: '<img src=x onerror=alert(1)>T', facts: ['<li>1 <em>a</em></li>', '2', '3'], tension: '<h1>t</h1>', bottom_line: '<b>b</b>' });
  assert(!hostile.includes('<img') && !hostile.includes('onerror') && hostile.includes('<h4>T</h4>') && hostile.includes('<li>1 <em>a</em></li>'),
    `Hostile markup in fields is neutralised: ${hostile}`);

  // Degradation: missing fields → labelled gaps, never a crash
  assert(formatSoWhat({}, 'Liquidity Conditions') === '<h4>Liquidity Conditions</h4>', `Empty section falls back to the label as title`);
  assert(formatSoWhat({ facts: Array(8).fill('fact 1') }).split('<li>').length - 1 === SO_WHAT_LIMITS.factsMax, `Facts are capped at ${SO_WHAT_LIMITS.factsMax}`);
  assert(hasSoWhatFields({ facts: [] }) && hasSoWhatFields({ tension: '' }) && !hasSoWhatFields({ para_html: '<p>x</p>' }) && !hasSoWhatFields(null),
    `hasSoWhatFields distinguishes the new shape from legacy prose`);

  // Lint catches the anti-patterns the user rejected
  const bad = lintSoWhat({
    title: 'Liquidity Conditions',
    facts: ['The market is calm', 'Two'],
    tension: Array(50).fill('w').join(' '),
    bottom_line: '',
  }, 'Liquidity Conditions');
  assert(bad.some(p => /just the section label/.test(p)), `Lint: title equal to the label`);
  assert(bad.some(p => /only 2 fact/.test(p)), `Lint: too few facts`);
  assert(bad.some(p => /fact 1 has no number/.test(p)), `Lint: fact without a number`);
  assert(bad.some(p => /fact 1 starts with "The"/.test(p)), `Lint: fact starting with The`);
  assert(bad.some(p => /tension is 50 words/.test(p)), `Lint: tension over the word cap`);
  assert(bad.some(p => /missing bottom line/.test(p)), `Lint: missing bottom line`);

  // Writer wiring: both skills in the system prompt, fields → formatSoWhat, legacy prose still renders
  const writerSrc = readFileSync(join(__dirname, 'agents', 'Editorial', 'ExecutiveSummaryWriter', 'write.js'), 'utf8');
  assert(writerSrc.includes("readFileSync(join(__dirname, 'skills', 'so-what-format.md')") && writerSrc.includes('SKILL: so-what-format.md') && writerSrc.includes('SKILL: summary-style.md'),
    `Writer must load both skills into the system prompt`);
  assert(writerSrc.includes('text: SYSTEM_PROMPT'), `Writer must send the composed system prompt, not the bare persona`);
  assert(writerSrc.includes('"sections": [') && writerSrc.includes('"bottom_line"') && !writerSrc.includes('"para_html": "<p>...</p>"'),
    `Prompt schema must ask for so-what fields, not prose HTML`);
  assert(writerSrc.includes('parsed.sections || parsed.paragraphs') && writerSrc.includes('para_html: formatSoWhat(p, para_label)'),
    `Writer must accept the new shape and assemble HTML deterministically`);
  assert(existsSync(join(__dirname, 'agents', 'Editorial', 'ExecutiveSummaryWriter', 'skills', 'so-what-format.md')), `so-what-format.md skill must exist`);
  const soWhatMd = readFileSync(join(__dirname, 'agents', 'Editorial', 'ExecutiveSummaryWriter', 'skills', 'so-what-format.md'), 'utf8');
  assert(soWhatMd.includes('Acceleration Meets Deceleration') && soWhatMd.includes('Bottom line:'), `Skill must carry the canonical example`);
  const personaMd = readFileSync(join(__dirname, 'agents', 'Editorial', 'ExecutiveSummaryWriter', 'Persona.md'), 'utf8');
  assert(personaMd.includes('So What') && !personaMd.includes('5 paragraphs × 4 sentences'), `Persona must describe the so-what format, not prose paragraphs`);

  // Render surfaces style the structure by tag on both the dashboard and the PDF
  const tpl = readFileSync(join(__dirname, 'template', 'macro-intelligence-light.html'), 'utf8');
  assert(tpl.includes('.ec-txt h4 {') && tpl.includes('.ec-txt li {') && tpl.includes('.ec-txt b {'), `Dashboard CSS must style h4 / li / b inside .ec-txt`);
  const { sanitizeRich: sr } = await import('./agents/Infrastructure/TelegramPublisher/skills/highlights-pdf.js');
  assert(sr(html) === html, `PDF sanitiser must pass the so-what HTML through untouched`);
  const pdfSrc = readFileSync(join(__dirname, 'agents', 'Infrastructure', 'TelegramPublisher', 'skills', 'highlights-pdf.js'), 'utf8');
  assert(pdfSrc.includes('.para-body h4 {') && pdfSrc.includes('.para-body li {'), `PDF CSS must style the structure`);
}

// --- Units are part of the number. "₹ cr" is not a unit; "₹ cr / month"
// is. Flows carry their period, rates their basis, levels neither — and
// every surface (table, prompts, regime chips) uses the same string.
describe('Display units — period and basis');
{
  const { displayUnit, DISPLAY_UNITS, unitGlossary, SLUG_MAP: SM, INDICATOR_SCHEMA: IS } = await import('./src/utils/indicator-schema.js');
  const expect = {
    sip_inflows: '₹ cr / month', gst_month: '₹ cr / month', gst_ytd: '₹ cr FYTD',
    fii_equity_net: '₹ cr net / month', equity_mf_net: '₹ cr net / month', corp_bond_issuance: '₹ cr / month',
    airline_pax: 'mn / month', home_loan_disbursements: '₹ cr / quarter', re_launches_units: 'units / quarter',
    office_absorption: 'mn sq ft / quarter',
    re_unsold_inventory: 'units', mf_aum: '₹ lakh cr', sip_accounts: 'mn', fed_balance_sheet: '$ bn', rbi_fx_reserves: '$ bn',
    cpi_headline: '% YoY', india_gdp_yoy: '% YoY', us_gdp_saar: '% SAAR', rbi_repo_rate: '% p.a.', fed_funds_rate: '% p.a.',
    us_10y_treasury: '% yield', india_hh_debt_gdp: '% of GDP', capacity_utilisation: '% of capacity', office_vacancy: '% vacant',
    cd_ratio: '% credit ÷ deposits', affordability_index: '× price ÷ income',
    nifty50: 'index', pmi_mfg: 'index', brent_usd: '$/bbl', inr_usd: '₹', rent_mumbai: '₹/sqft/mo', gold_usd: '$/oz',
  };
  for (const [slug, want] of Object.entries(expect)) {
    assert(displayUnit(slug) === want, `displayUnit(${slug}) must be "${want}", got "${displayUnit(slug)}"`);
  }
  assert(displayUnit('not_a_slug') === '', `Unknown slug → empty unit, never throws`);
  // Every flow-type currency/count indicator that is a per-period quantity must carry a period
  for (const slug of ['sip_inflows','gst_month','fii_equity_net','dii_equity_net','equity_mf_net','nfo_collections','corp_bond_issuance','home_loan_disbursements','re_launches_units','re_sales_units','office_absorption','airline_pax']) {
    assert(/\/ (month|quarter)|FYTD/.test(displayUnit(slug)), `${slug} is a flow and must carry a period: "${displayUnit(slug)}"`);
  }
  // Every percentage carries a basis
  for (const [slug, s] of Object.entries(IS)) {
    if (s.data_type === 'percentage') assert(/^% \S/.test(displayUnit(slug)), `${slug} is a rate and must carry a basis: "${displayUnit(slug)}"`);
  }
  assert(Object.keys(DISPLAY_UNITS).length === Object.keys(IS).length, `DISPLAY_UNITS covers every slug`);
  assert(SM.sip_inflows.display_unit === '₹ cr / month', `SLUG_MAP must expose display_unit for the renderer`);
  const gl = unitGlossary(['sip_inflows', 'us_gdp_saar']);
  assert(gl.includes('sip_inflows = SIP Inflows: ₹ cr / month (monthly print)') && gl.includes('us_gdp_saar = US GDP SAAR: % SAAR (quarterly print)'),
    `Glossary lines must be prompt-ready: ${gl}`);

  // Renderer stamps the full unit on the value the reader sees (and Supabase stores)
  const renderSrc = readFileSync(join(__dirname, 'agents', 'Production', 'DashboardRenderer', 'render.js'), 'utf8');
  assert(renderSrc.includes('meta.display_unit || meta.unit') && renderSrc.includes('latest_unit:      meta.display_unit || meta.unit'),
    `Renderer must use display_unit for latest_value and latest_unit`);
  // Prompts carry units on every value and the rule that they are mandatory
  const writerSrc2 = readFileSync(join(__dirname, 'agents', 'Editorial', 'ExecutiveSummaryWriter', 'write.js'), 'utf8');
  assert(writerSrc2.includes('UNITS ARE PART OF THE NUMBER') && writerSrc2.includes('unitGlossary(presentSlugs)') && writerSrc2.includes('const unit = displayUnit(slug);'),
    `ExecutiveSummaryWriter must stamp units on every indicator line and carry the glossary`);
  const detectSrc = readFileSync(join(__dirname, 'agents', 'Analysis', 'SignalDetector', 'detect.js'), 'utf8');
  assert(detectSrc.includes('UNITS ARE PART OF THE NUMBER') && detectSrc.includes('const unit = displayUnit(slug);'),
    `SignalDetector must stamp units on every indicator line`);
  const soWhatMd2 = readFileSync(join(__dirname, 'agents', 'Editorial', 'ExecutiveSummaryWriter', 'skills', 'so-what-format.md'), 'utf8');
  assert(soWhatMd2.includes('Units are part of the number'), `So-what skill must carry the units rule`);
  // Regime chips name the basis / period
  const regimeSrc = readFileSync(join(__dirname, 'agents', 'Analysis', 'RegimeClassifier', 'skills', 'regime-logic.js'), 'utf8');
  assert(regimeSrc.includes("% YoY; PMI") && regimeSrc.includes("cr/mo; PV") && regimeSrc.includes("% p.a.`") && regimeSrc.includes('% of capacity'),
    `Regime metric chips must carry basis/period`);
  // Fetch prompts ask for a stated period so the number and its unit agree
  const macroFetch = readFileSync(join(__dirname, 'agents', 'DataIntelligence', 'MacroDataAnalyst', 'fetch.js'), 'utf8');
  assert(/corp_bond_issuance = the latest single MONTH/.test(macroFetch) && /NET flow for the latest single MONTH/.test(macroFetch),
    `Macro fetch prompts must pin flows to a single month`);
  const reFetch = readFileSync(join(__dirname, 'agents', 'DataIntelligence', 'RealEstateAnalyst', 'skills', 're-search.js'), 'utf8');
  assert(/latest single QUARTER/.test(reFetch) && (reFetch.match(/single QUARTER/g) || []).length >= 3,
    `RE fetch prompts must pin launches, disbursements and absorption to a single quarter`);
}

// --- Segmented real estate (founder's work order, 24 SEP 2026): ticket
// size × city × buyer origin, supply vs demand, NRI direction.
describe('Real Estate — Segmented View');
{
  const { RealEstateSegmentAnalyzer, classifyBalance, classifyNriDirection, BALANCE_THRESHOLD_PP } =
    await import('./agents/Analysis/RealEstateSegmentAnalyzer/analyze.js');
  const { needsSegmentRefresh, isUsableEntry, loadSegmentHistory, REFRESH_DAYS } =
    await import('./agents/DataIntelligence/RealEstateSegmentAnalyst/fetch.js');
  const { PRICE_BANDS, CITIES, OFFICE_CITIES } =
    await import('./agents/DataIntelligence/RealEstateSegmentAnalyst/skills/segment-search.js');

  assert(PRICE_BANDS.length === 5 && PRICE_BANDS.map(b => b.id).join(',') === 'affordable,mid,premium,luxury,ultra_luxury', `Five Anarock budget bands in order`);
  assert(CITIES.length === 7 && CITIES.includes('MMR') && CITIES.includes('Kolkata'), `Top-7 residential cities`);
  assert(OFFICE_CITIES.length === 6 && OFFICE_CITIES.includes('Hyderabad'), `Top-6 office cities`);

  // Supply/demand balance per band
  assert(classifyBalance(25, 29).balance === 'undersupplied' && classifyBalance(25, 29).gap_pp === 4, `Demand share 4 pp above supply share → undersupplied`);
  assert(classifyBalance(20, 14).balance === 'oversupplied', `Supply share above demand share → oversupplied`);
  assert(classifyBalance(28, 27).balance === 'balanced', `Within ${BALANCE_THRESHOLD_PP} pp → balanced`);
  assert(classifyBalance(null, 27).balance === 'unknown' && classifyBalance(20, undefined).balance === 'unknown', `Missing share → unknown, never a guess`);

  // NRI direction from dated history
  const mk = (nri, prev, at) => ({ fetched_at: at, buyers: { nri_share_pct: nri, nri_share_prev_pct: prev } });
  const hist = [mk(13, null, '2026-08-01T00:00:00Z'), mk(15.5, null, '2026-09-24T00:00:00Z')];
  const up = classifyNriDirection(hist[1].buyers, hist);
  assert(up.direction === 'rising' && up.delta_pp === 2.5 && up.basis === 'vs earlier fetched print', `Two prints, +2.5 pp → rising: ${JSON.stringify(up)}`);
  const down = classifyNriDirection({ nri_share_pct: 10, nri_share_prev_pct: 12 }, [mk(10, 12, '2026-09-24T00:00:00Z')]);
  assert(down.direction === 'falling' && down.delta_pp === -2 && down.basis === 'vs prior period in source', `Single print falls back to the source's prior period`);
  assert(classifyNriDirection({ nri_share_pct: 12.4, nri_share_prev_pct: 12 }, []).direction === 'flat', `Under 1 pp → flat (noise floor)`);
  assert(classifyNriDirection({ nri_share_pct: null }, hist).direction === 'unknown', `No NRI share → unknown`);
  assert(classifyNriDirection({ nri_share_pct: 15.5 }, [mk(15.5, null, 'a'), mk(15.5, null, 'b')]).direction === 'unknown', `Identical prints carry no direction`);

  // Analyzer end to end on a realistic snapshot
  const snap = (nri, at) => ({ fetched_at: at, run_date: at.slice(0, 10),
    residential: { vintage: 'Q2 2026', source: 'Anarock', bands: [
      { band: 'affordable', launches_share_pct: 20, sales_share_pct: 14, sales_yoy_pct: -8 },
      { band: 'mid', launches_share_pct: 28, sales_share_pct: 27 },
      { band: 'premium', launches_share_pct: 25, sales_share_pct: 29, sales_yoy_pct: 11 },
      { band: 'luxury', launches_share_pct: 17, sales_share_pct: 20, sales_yoy_pct: 24 },
      { band: 'ultra_luxury', launches_share_pct: 10, sales_share_pct: 10 } ],
      cities: [ { city: 'MMR', sales_units: 38000, sales_yoy_pct: 9, price_yoy_pct: 12, unsold_months: 22 },
        { city: 'Bengaluru', sales_units: 16000, sales_yoy_pct: 14, price_yoy_pct: 9 }, { city: 'NCR', sales_yoy_pct: -6 } ] },
    buyers: { vintage: 'H1 2026', source: 'Anarock survey', nri_share_pct: nri, nri_share_premium_luxury_pct: 22, nri_top_cities: ['Mumbai', 'Bengaluru', 'Hyderabad'] },
    commercial: { vintage: 'Q2 2026', source: 'CBRE', cities: [ { city: 'Bengaluru', absorption_mn_sqft: 5.1, absorption_yoy_pct: 8 }, { city: 'Mumbai', absorption_mn_sqft: 2.4, vacancy_pct: 14.7 } ], occupiers: { gcc_share_pct: 41 } } });
  const h2 = [snap(13, '2026-08-01T00:00:00Z'), snap(15.5, '2026-09-24T00:00:00Z')];
  const r = new RealEstateSegmentAnalyzer().analyze({ latest: h2[1], history: h2 }).data;
  assert(r.nri.direction === 'rising' && r.buyers.nri_share_pct === 15.5, `NRI read carried through`);
  assert(r.bands.length === 5 && r.bands.find(b => b.id === 'premium').balance === 'undersupplied' && r.bands.find(b => b.id === 'affordable').balance === 'oversupplied',
    `All five bands present with balance classified`);
  assert(r.cities[0].city === 'Bengaluru' && r.cities[0].rank === 1 && r.cities.find(c => c.city === 'Kolkata').rank === null,
    `Cities ranked by sales YoY; unpublished cities unranked, not dropped`);
  assert(r.commercial.cities[0].city === 'Bengaluru' && r.commercial.cities.find(c => c.city === 'MMR').absorption_mn_sqft === 2.4,
    `Office cities ranked by leasing; "Mumbai" maps onto MMR`);
  assert(r.commercial.occupiers.gcc_share_pct === 41, `Occupier split carried`);
  assert(r.so_what.title === 'NRI Bid Rising — Top End Undersupplied', `Title names the tension: ${r.so_what.title}`);
  assert(r.so_what.facts.some(f => /NRI buying is <strong>RISING<\/strong>: <strong>15.5%<\/strong>/.test(f)), `NRI fact carries direction and number`);
  assert(/Undersupplied: Premium \(\+4 pp\), Luxury \(\+3 pp\)/.test(r.so_what.facts.join('|')), `Undersupplied bands listed with gaps`);
  assert(/NRI money is concentrating in the top-end bands/.test(r.so_what.tension) && /remittance/.test(r.so_what.bottom_line), `Rising NRI + undersupplied top end → the founder's thesis, stated with its risk`);
  assert(r.coverage.present > 0 && r.coverage.total === 33, `Coverage counts fields: ${JSON.stringify(r.coverage)}`);
  assert(/\. [A-Z]/.test(r.narrative) && !/undefined|NaN/.test(r.narrative), `Narrative is sentences, no undefined/NaN`);
  assert(r.history_points.length === 2 && r.history_points[1].v === 15.5, `History points for the NRI sparkline`);
  const empty = new RealEstateSegmentAnalyzer().analyze({ latest: null, history: [] }).data;
  assert(empty.coverage.present === 0 && empty.nri.direction === 'unknown' && empty.bands.length === 5 && /Awaiting/.test(empty.so_what.title) && /thin/.test(empty.so_what.tension),
    `Empty snapshot degrades honestly, never throws`);
  const falling = new RealEstateSegmentAnalyzer().analyze({ latest: { ...snap(11, '2026-09-24T00:00:00Z'), buyers: { nri_share_pct: 11, nri_share_prev_pct: 13 } }, history: [] }).data;
  assert(falling.nri.direction === 'falling' && /Fading/.test(falling.so_what.title) && /unsold inventory/.test(falling.so_what.bottom_line), `Falling NRI → fading title and inventory warning`);

  // Fetch cadence and snapshot protection
  assert(needsSegmentRefresh({ history: [] }, '2026-09-24') === true, `No history → fetch`);
  assert(needsSegmentRefresh({ history: [{ fetched_at: '2026-09-20T01:00:00Z' }] }, '2026-09-24') === false, `4 days old → serve snapshot`);
  assert(needsSegmentRefresh({ history: [{ fetched_at: '2026-09-17T01:00:00Z' }] }, '2026-09-24') === true, `${REFRESH_DAYS} days old → fetch`);
  assert(isUsableEntry({ residential: { bands: [{}] } }) && isUsableEntry({ buyers: { nri_share_pct: 12 } }) && !isUsableEntry({ residential: null, buyers: null, commercial: null }) && !isUsableEntry(null),
    `A fetch with no usable block must not overwrite a good snapshot`);
  assert(loadSegmentHistory('/nonexistent/path.json').history.length === 0, `Missing history file → empty, never throws`);

  // Wiring across the org: orchestrator, renderer, template, Supabase, PDF, writer, publisher, validator
  const orch = readFileSync(join(__dirname, 'agents', 'CEO', 'orchestrate.js'), 'utf8');
  assert(orch.includes('new RealEstateSegmentAnalyst().fetch(isoDate)') && orch.includes('new RealEstateSegmentAnalyzer().analyze(reSegments.data)') && orch.includes('reSegments: reSegmentRead'),
    `Orchestrator fetches, analyzes and passes segments to the renderer and writer`);
  assert(/RealEstateSegmentAnalyst failed \(non-fatal\)/.test(orch), `Segment fetch must be non-fatal`);
  const rend = readFileSync(join(__dirname, 'agents', 'Production', 'DashboardRenderer', 'render.js'), 'utf8');
  const tpl = readFileSync(join(__dirname, 'template', 'macro-intelligence-light.html'), 'utf8');
  for (const id of ['s8-seg-tiles', 's8-seg-summary', 's8-seg-bands', 's8-seg-cities', 's8-seg-commercial', 's8-seg-meta']) {
    assert(rend.includes(`'${id}'`), `Renderer fills ${id}`);
    assert(tpl.includes(`id="${id}"`), `Template has slot ${id}`);
  }
  assert(rend.includes('segments:                reSegments?.data || null'), `real_estate.segments exposed on __MACRO_DATA__`);
  assert(tpl.includes('.seg-tiles {') && tpl.includes('.bal-under') && tpl.includes('.seg-sowhat h4'), `Template CSS for the segmented view`);
  const sync = readFileSync(join(__dirname, 'agents', 'Infrastructure', 'SupabaseWriter', 'sync.js'), 'utf8');
  assert(sync.includes("upsert('real_estate_segments'") && sync.includes('nri_direction:') && sync.includes('nri_share_delta_pp:'), `SupabaseWriter persists real_estate_segments with NRI direction`);
  const pdf = readFileSync(join(__dirname, 'agents', 'Infrastructure', 'TelegramPublisher', 'skills', 'highlights-pdf.js'), 'utf8');
  assert(pdf.includes('Real estate — segmented view') && pdf.includes('NRI buying'), `Highlights PDF carries the segmented view`);
  const wr = readFileSync(join(__dirname, 'agents', 'Editorial', 'ExecutiveSummaryWriter', 'write.js'), 'utf8');
  assert(wr.includes('REAL ESTATE — SEGMENTED VIEW') && wr.includes('allData.reSegments?.data') && wr.includes('NRI buying:'), `Writer receives the segment block for section 04`);
  const gitOps = readFileSync(join(__dirname, 'agents', 'Infrastructure', 'GitPublisher', 'skills', 'git-ops.js'), 'utf8');
  assert(gitOps.includes('re-segments-history.json'), `History file is committed so NRI direction survives between runs`);
  const rules = readFileSync(join(__dirname, 'agents', 'Production', 'Validator', 'skills', 'validation-rules.js'), 'utf8');
  assert(/warnings\.push\('L8: real_estate\.segments missing/.test(rules) && !/errors\.push\(`?'?L8/.test(rules), `L8 segment coverage is warn-only`);
  for (const p of ['agents/DataIntelligence/RealEstateSegmentAnalyst/Persona.md', 'agents/Analysis/RealEstateSegmentAnalyzer/Persona.md']) {
    assert(existsSync(join(__dirname, p)), `${p} must exist (org chart is law)`);
  }

  // Lessons from the first live fetch (run #186): city spellings vary,
  // the sales split lives in a second search, and a supply-only print
  // must still say something true.
  const { normalizeCity } = await import('./agents/Analysis/RealEstateSegmentAnalyzer/analyze.js');
  const { mergeSalesSplit } = await import('./agents/DataIntelligence/RealEstateSegmentAnalyst/skills/segment-search.js');
  for (const [raw, want] of [['MMR (Mumbai)', 'MMR'], ['Mumbai', 'MMR'], ['Delhi-NCR', 'NCR'], ['Gurugram', 'NCR'], ['Bangalore', 'Bengaluru'], ['Hyderabad', 'Hyderabad'], ['Calcutta', 'Kolkata'], ['Ahmedabad', null], ['', null]]) {
    assert(normalizeCity(raw) === want, `normalizeCity(${JSON.stringify(raw)}) → ${want}, got ${normalizeCity(raw)}`);
  }
  const merged = mergeSalesSplit({
    residential: { source: 'Anarock', bands: [{ band: 'luxury', launches_share_pct: 25, sales_share_pct: null }, { band: 'affordable', launches_share_pct: 6 }] },
    residential_sales: { source: 'Knight Frank', bands: [{ band: 'luxury', sales_share_pct: 30, sales_yoy_pct: 12 }, { band: 'premium', sales_share_pct: 28 }] },
  });
  assert(merged.residential.bands.find(b => b.band === 'luxury').sales_share_pct === 30 && merged.residential.bands.find(b => b.band === 'luxury').launches_share_pct === 25,
    `Sales split merges onto the launch split without overwriting supply`);
  assert(merged.residential.bands.find(b => b.band === 'premium').sales_share_pct === 28, `Bands only in the sales search are added`);
  assert(merged.residential.source === 'Anarock / Knight Frank' && !('residential_sales' in merged), `Sources concatenated, temp block removed`);
  assert(mergeSalesSplit({ residential: { bands: [] } }).residential.bands.length === 0 && mergeSalesSplit({}).residential === undefined, `No sales block → no-op`);
  const supplyOnly = new RealEstateSegmentAnalyzer().analyze({ latest: {
    fetched_at: '2026-09-24T00:00:00Z',
    residential: { vintage: 'Q2 2026', bands: [{ band: 'affordable', launches_share_pct: 6 }, { band: 'luxury', launches_share_pct: 25 }, { band: 'ultra_luxury', launches_share_pct: 22 }], cities: [{ city: 'MMR (Mumbai)', sales_yoy_pct: -8 }] },
    buyers: { nri_share_pct: 18, nri_share_prev_pct: 10 },
    commercial: { cities: [{ city: 'Mumbai', absorption_mn_sqft: 2.1 }] },
  }, history: [] }).data;
  assert(supplyOnly.so_what.title === 'NRI Bid Rising — Top-End Supply Building', `Supply-only print names what it knows: ${supplyOnly.so_what.title}`);
  assert(/<strong>47%<\/strong> of new launches priced above ₹1\.5 cr/.test(supplyOnly.so_what.facts[0]) && /affordable just <strong>6%/.test(supplyOnly.so_what.facts[0]), `Launch-mix fact from supply shares: ${supplyOnly.so_what.facts[0]}`);
  assert(/both sides are crowding into the top end/.test(supplyOnly.so_what.tension) && /sales-share split by band next quarter/.test(supplyOnly.so_what.bottom_line), `Supply-only tension and bottom line`);
  assert(supplyOnly.cities.find(c => c.city === 'MMR').sales_yoy_pct === -8 && supplyOnly.commercial.cities.find(c => c.city === 'MMR').absorption_mn_sqft === 2.1, `"MMR (Mumbai)" and "Mumbai" both land on the MMR row`);
  const wf2 = readFileSync(join(__dirname, '..', '.github', 'workflows', 'daily-dashboard.yml'), 'utf8');
  assert(wf2.includes('refetch_segments:') && wf2.includes('FORCE_RE_SEGMENTS:    ${{ inputs.refetch_segments == true }}'), `Workflow exposes a forced segment refetch`);
  const wr2 = readFileSync(join(__dirname, 'agents', 'Editorial', 'ExecutiveSummaryWriter', 'write.js'), 'utf8');
  assert(/MANDATORY when the REAL ESTATE — SEGMENTED VIEW block has an NRI share/.test(wr2), `Section 04 must carry the NRI direction fact`);

  // Lessons from the second live fetch (run #187): a thin fetch (4/33
  // fields) must not erase a good one (22/33) minutes earlier, and two
  // prints minutes apart must not manufacture an NRI "trend".
  const { consolidateSnapshot } = await import('./agents/DataIntelligence/RealEstateSegmentAnalyst/fetch.js');
  const { NRI_HISTORY_MIN_AGE_DAYS } = await import('./agents/Analysis/RealEstateSegmentAnalyzer/analyze.js');
  const rich = { fetched_at: '2026-09-24T02:45:00Z', residential: { vintage: 'Q2 2026', source: 'Anarock', bands: [{ band: 'luxury', launches_share_pct: 25, sales_share_pct: null }], cities: [{ city: 'MMR', sales_units: 28710, sales_yoy_pct: -8 }] }, buyers: { nri_share_pct: 18, nri_share_prev_pct: 10, nri_top_cities: ['Mumbai'] }, commercial: { cities: [{ city: 'Hyderabad', absorption_mn_sqft: 3.8 }], occupiers: { gcc_share_pct: 42 } } };
  const thin = { fetched_at: '2026-09-24T02:53:00Z', residential: { vintage: null, bands: [{ band: 'luxury', launches_share_pct: null, sales_share_pct: 30 }], cities: [] }, buyers: { nri_share_pct: 20, nri_share_prev_pct: null, nri_top_cities: [] }, commercial: { cities: [{ city: 'Bengaluru', absorption_mn_sqft: 5.59 }], occupiers: {} } };
  const cons = consolidateSnapshot([rich, thin], '2026-09-24');
  assert(cons.fetched_at === thin.fetched_at && cons.buyers.nri_share_pct === 20, `Newest fetch stays authoritative for the fields it has`);
  assert(cons.buyers.nri_share_prev_pct === 10 && cons.buyers.nri_top_cities[0] === 'Mumbai', `Null scalars and empty lists are filled from the older fetch`);
  assert(cons.residential.bands[0].launches_share_pct === 25 && cons.residential.bands[0].sales_share_pct === 30, `Band rows merge field by field across fetches`);
  assert(cons.residential.cities.find(c => c.city === 'MMR').sales_units === 28710 && cons.residential.vintage === 'Q2 2026', `City rows and vintage carried`);
  assert(cons.commercial.cities.length === 2 && cons.commercial.occupiers.gcc_share_pct === 42, `Office rows and occupier split carried`);
  assert(cons.carried_fields > 0 && cons.consolidated_from.includes('2026-09-24'), `Carried-field count and provenance reported: ${cons.carried_fields}`);
  const stale = consolidateSnapshot([{ ...rich, fetched_at: '2026-06-01T00:00:00Z' }, thin], '2026-09-24');
  assert(stale.residential.bands[0].launches_share_pct === null && stale.carried_fields === 0, `Fetches older than the window (another vintage) are not carried`);
  assert(consolidateSnapshot([], '2026-09-24') === null && consolidateSnapshot([thin], '2026-09-24').carried_fields === 0, `Empty or single history handled`);

  const minutesApart = classifyNriDirection({ nri_share_pct: 20, nri_share_prev_pct: 10 }, [{ fetched_at: '2026-09-24T02:45:00Z', buyers: { nri_share_pct: 18 } }, { fetched_at: '2026-09-24T02:53:00Z', buyers: { nri_share_pct: 20 } }]);
  assert(minutesApart.basis === 'vs prior period in source' && minutesApart.delta_pp === 10, `Prints minutes apart must not be compared (needs ≥ ${NRI_HISTORY_MIN_AGE_DAYS} days): ${JSON.stringify(minutesApart)}`);
  const monthApart = classifyNriDirection({ nri_share_pct: 20, nri_share_prev_pct: 10 }, [{ fetched_at: '2026-08-20T02:45:00Z', buyers: { nri_share_pct: 18 } }, { fetched_at: '2026-09-24T02:53:00Z', buyers: { nri_share_pct: 20 } }]);
  assert(monthApart.basis === 'vs earlier fetched print' && monthApart.delta_pp === 2, `A print a month older is a valid comparison: ${JSON.stringify(monthApart)}`);
}

// --- Generic scaler must pick the BEST factor, not the first that fits.
// Real case from the 07 SEP run: home loans 4,500,000 with range
// [80000,700000] / p50 230000 was scaled ×0.001 → 4,500 (only "in range"
// via the negative 20% buffer floor) instead of ×0.1 → 450,000.
{
  const r = normalizeValue('home_loan_disbursements', 4500000);
  assert(r.corrected === true, `4,500,000 home loans must be corrected`);
  assert(r.value === 450000, `Must scale ×0.1 → 450000 (inside the strict range, near p50), got ${r.value}`);
}

// --- getStreak on empty/missing history must be 0, never throw
assert(getStreak('THEME_THAT_HAS_NEVER_WON') === 0, `getStreak for an unseen theme must be 0`);

// --- classifyRiskSeverity: regime-style badge tiers by extremity
assert(classifyRiskSeverity(92).badge_label === 'Acute Risk', `pct_10y=92 (severity 42) must be Acute Risk`);
assert(classifyRiskSeverity(8).badge_label === 'Acute Risk', `pct_10y=8 (severity 42, low tail) must be Acute Risk`);
assert(classifyRiskSeverity(78).badge_label === 'Elevated Risk', `pct_10y=78 (severity 28) must be Elevated Risk`);
assert(classifyRiskSeverity(60).badge_label === 'Emerging Risk', `pct_10y=60 (severity 10) must be Emerging Risk`);
assert(classifyRiskSeverity(undefined).badge_label === 'Emerging Risk', `Missing pct_10y must default to Emerging Risk, not throw`);
assert(classifyRiskSeverity(92).badge_type === 'b-risk', `Acute Risk must reuse the b-risk badge color class`);

// ═══════════════════════════════════════════════════════════════════
// GLOBAL REGIME CLASSIFIER
// ═══════════════════════════════════════════════════════════════════
describe('Global Regime Classifier');

// --- Regression guard: "Global Regime" used to show ONLY raw Brent/DXY
// numbers with no classification at all (and separately, macroDataObj's
// run.global_regime field was silently reusing INDIA's policy badge).
// classifyGlobalRegime must always return a badge + a language sentence.
const expansionInds = {
  us_gdp_saar: { value: 3.2, value_str: '3.2' },
  global_pmi_composite: { value: 54, value_str: '54' },
  us_vix: { value: 12, value_str: '12' },
};
const expansionRead = classifyGlobalRegime(expansionInds);
assert(expansionRead.badge_label === 'Global Expansion', `GDP 3.2% + PMI 54 must classify as Global Expansion, got ${expansionRead.badge_label}`);
assert(expansionRead.badge_type === 'b-exp', `Global Expansion must use the b-exp badge color`);
assert(expansionRead.narrative.includes('3.2') && expansionRead.narrative.includes('54'),
  `Narrative must cite the actual numbers, not just the label: "${expansionRead.narrative}"`);
assert(expansionRead.narrative.includes('risk-on'), `VIX 12 must be described as risk-on in the narrative`);

const slowdownInds = {
  us_gdp_saar: { value: 0.4, value_str: '0.4' },
  global_pmi_composite: { value: 49, value_str: '49' },
  us_vix: { value: 28, value_str: '28' },
};
const slowdownRead = classifyGlobalRegime(slowdownInds);
assert(slowdownRead.badge_label === 'Global Slowdown', `GDP 0.4% must classify as Global Slowdown regardless of PMI, got ${slowdownRead.badge_label}`);
assert(slowdownRead.badge_type === 'b-risk', `Global Slowdown must use the b-risk badge color`);
assert(slowdownRead.narrative.includes('risk-off'), `VIX 28 must be described as risk-off stress in the narrative`);

const steadyInds = {
  us_gdp_saar: { value: 1.8, value_str: '1.8' },
  global_pmi_composite: { value: 50, value_str: '50' },
  us_vix: { value: 18, value_str: '18' },
};
const steadyRead = classifyGlobalRegime(steadyInds);
assert(steadyRead.badge_label === 'Global Steady-State', `GDP 1.8% + PMI 50 (neither expansion nor slowdown) must be Steady-State, got ${steadyRead.badge_label}`);
assert(steadyRead.narrative.includes('neutral'), `VIX 18 (mid-range) must be described as neutral risk appetite`);

// --- Missing data must degrade gracefully, never throw or show "undefined"
const missingRead = classifyGlobalRegime({});
assert(missingRead.badge_label === 'Global Steady-State', `Missing GDP/PMI must fall back to Steady-State, not crash`);
assert(!missingRead.narrative.includes('undefined') && !missingRead.narrative.includes('null'),
  `Narrative with missing data must not leak "undefined"/"null" into reader-facing text: "${missingRead.narrative}"`);
assert(!missingRead.narrative.includes('VIX'), `No VIX data means no risk-appetite clause should be appended at all`);

// ═══════════════════════════════════════════════════════════════════
// VOICE ASSISTANT (founder's work order, 05 OCT 2026): a mic button
// that does speech-to-text / text-to-speech over the day's published
// dashboard, with "go deeper" as a tool call and local playback control.
// ═══════════════════════════════════════════════════════════════════
{
  const {
    toSpeechText, parseVoiceCommand, applyRateCommand,
    MAX_COMMAND_WORDS, RATE_DEFAULT, RATE_MIN, RATE_MAX,
  } = await import('./agents/VoiceAssistant/skills/speech-format.js');

  // toSpeechText: units and abbreviations read naturally, nothing bare
  assert(toSpeechText('<p>SIP inflows at <strong>₹32,297 cr / month</strong> (92nd percentile)</p>') ===
    'SIP inflows at rupees 32,297 crore per month (92nd percentile).',
    `Flow with period reads naturally: ${toSpeechText('<p>SIP inflows at <strong>₹32,297 cr / month</strong> (92nd percentile)</p>')}`);
  assert(toSpeechText('CD ratio at 81.4% credit ÷ deposits') === 'CD ratio at 81.4 percent credit ÷ deposits',
    `Bare percent becomes "percent": ${toSpeechText('CD ratio at 81.4% credit ÷ deposits')}`);
  assert(toSpeechText('Repo at 5.25% p.a.') === 'Repo at 5.25 percent per annum', `"% p.a." reads as "percent per annum"`);
  assert(toSpeechText('GDP growth at 7.8% YoY') === 'G D P growth at 7.8 percent year on year', `GDP and YoY both expand`);
  assert(toSpeechText('NRI share within GCC leasing') === 'N R I share within G C C leasing', `Acronyms spelled out letter by letter`);
  assert(toSpeechText('Brent at $103/bbl') === 'Brent at dollars 103/bbl', `Bare $ converts; unmapped unit left intact rather than guessed`);
  assert(toSpeechText('<p>Line one.</p><p>Line two.</p>') === 'Line one. Line two.', `Paragraph boundaries become pauses, not run-ons`);
  assert(toSpeechText('Bold **word** stays') === 'Bold word stays', `Markdown bold stripped (defense in depth)`);
  assert(toSpeechText(null) === '' && toSpeechText(undefined) === '' && toSpeechText('') === '', `Null/undefined/empty never throw`);
  assert(!/<[^>]+>/.test(toSpeechText('<ul><li>A</li><li>B</li></ul>')), `No tag survives, including list markup`);

  // parseVoiceCommand: short standalone phrases are commands
  for (const [phrase, want] of [
    ['stop', 'stop'], ['please stop', 'stop'], ['cancel', 'stop'], ['never mind', 'stop'],
    ['pause', 'pause'],
    ['slow down', 'slower'], ['slower please', 'slower'], ['too fast', 'slower'],
    ['speed up', 'faster'], ['go faster', 'faster'], ['too slow', 'faster'],
    ['repeat that', 'repeat'], ['say that again', 'repeat'], ['what did you say', 'repeat'],
    ['resume', 'resume'], ['keep going', 'resume'],
  ]) {
    assert(parseVoiceCommand(phrase) === want, `parseVoiceCommand(${JSON.stringify(phrase)}) → ${want}, got ${parseVoiceCommand(phrase)}`);
  }
  // Real questions must NEVER be swallowed by a command, even when they
  // contain a command word — this was the precise failure mode flagged
  // during design: "should I continue holding Nifty" is not "resume".
  for (const q of [
    'should I continue holding Nifty given the credit cycle',
    'why did FII flows stop rising last week',
    'give me the highlights for the day',
    'what is going on with NRI demand for premium real estate in Mumbai',
    'is the rupee going to weaken further this quarter',
  ]) {
    assert(parseVoiceCommand(q) === null, `A real question must never be classified as a command: ${JSON.stringify(q)} → ${parseVoiceCommand(q)}`);
  }
  assert(parseVoiceCommand('') === null && parseVoiceCommand(null) === null && parseVoiceCommand(undefined) === null, `Empty/null transcript → null, never throws`);
  assert(MAX_COMMAND_WORDS === 6, `Command word-count guard must stay a short constant, not silently widen`);

  // applyRateCommand: pure step function, clamped
  assert(applyRateCommand(1.0, 'slower') === 0.85 && applyRateCommand(1.0, 'faster') === 1.15, `One step changes rate by the documented factor`);
  assert(applyRateCommand(RATE_MIN, 'slower') === RATE_MIN, `Floor holds at ${RATE_MIN}`);
  assert(applyRateCommand(RATE_MAX, 'faster') === RATE_MAX, `Ceiling holds at ${RATE_MAX}`);
  assert(applyRateCommand(1.0, 'repeat') === 1.0 && applyRateCommand(1.0, 'stop') === 1.0, `Non-rate commands leave the rate untouched`);
  assert(applyRateCommand(-1, 'slower') < 1.0 && applyRateCommand(NaN, 'faster') > 1.0, `A corrupt stored rate falls back to the default before stepping`);
  assert(typeof RATE_DEFAULT === 'number' && RATE_DEFAULT === 1.0, `Default rate is the engine's natural 1.0x`);

  // Org files exist (Charter: the org chart is law)
  assert(existsSync(join(__dirname, 'agents', 'VoiceAssistant', 'Persona.md')), `VoiceAssistant Persona.md must exist`);
  assert(existsSync(join(__dirname, 'agents', 'VoiceAssistant', 'skills', 'speech-format.js')), `speech-format.js skill must exist`);
  const vaPersonaSrc = readFileSync(join(__dirname, 'agents', 'VoiceAssistant', 'Persona.md'), 'utf8');
  assert(vaPersonaSrc.includes('NEVER name Mishra, Munger'), `Persona must carry the banned-names rule`);
  assert(/go down the rabbit hole|get_signal_detail|get_regime_detail/.test(vaPersonaSrc), `Persona must describe the "go deeper" tool-use mechanism`);

  // Shared backend module: Rabbit Hole's exact context functions, reused
  assert(existsSync(join(__dirname, 'supabase', 'functions', '_shared', 'macro-context.ts')), `Shared macro-context.ts must exist`);
  const sharedSrc = readFileSync(join(__dirname, 'supabase', 'functions', '_shared', 'macro-context.ts'), 'utf8');
  assert(sharedSrc.includes('export async function getSignalContext') && sharedSrc.includes('export async function getRegimeContext') && sharedSrc.includes('export async function getFullDayContext'),
    `Shared module must export signal, regime and full-day context builders`);
  assert(sharedSrc.includes('export const BANNED_NAMES_RULE'), `Shared module must export the one banned-names rule text every chat surface appends`);

  // istToday(): both tables' run_date column defaults to Postgres
  // CURRENT_DATE, which resolves in UTC — the rate-limit/budget "today"
  // boundary used plain `new Date().toISOString().slice(0,10)`, also UTC,
  // which happened to agree with the DB default but NOT with every other
  // "is this today's edition" check in this system (all IST-anchored).
  // Usage logged in the ~2.5h window between the 03:00 IST publish and
  // 05:30 IST (UTC midnight) landed under the previous day. Both the
  // read (checkRateLimit) and the write (logUsage) must use the same
  // explicit IST function so they can never disagree with each other.
  assert(sharedSrc.includes('export function istToday()') && /toLocaleString\(.en-US.,\s*\{\s*timeZone:\s*.Asia\/Kolkata./.test(sharedSrc),
    `Shared module must export an IST-anchored "today" helper`);

  const rhSrc = readFileSync(join(__dirname, 'supabase', 'functions', 'rabbit-hole-chat', 'index.ts'), 'utf8');
  assert(rhSrc.includes('from "../_shared/macro-context.ts"') && rhSrc.includes('getSignalContext(supabase, sigNum, run_date)') && rhSrc.includes('getRegimeContext(supabase, entry_id, run_date)'),
    `Rabbit Hole must be refactored onto the shared module, not a parallel reimplementation`);
  assert(!/function getSignalContext|function getRegimeContext/.test(rhSrc), `Rabbit Hole must not keep its own copy of the context builders after the refactor`);
  assert(!/new Date\(\)\.toISOString\(\)\.slice\(0,\s*10\)/.test(rhSrc), `Rabbit Hole's rate limit must not fall back to a plain UTC "today" — use istToday()`);
  assert(/checkRateLimit[\s\S]{0,150}istToday\(\)/.test(rhSrc), `Rabbit Hole's rate-limit check must use istToday()`);
  assert(/rabbit_hole_usage"\)\.insert\(\{\s*\n\s*run_date:\s*istToday\(\)/.test(rhSrc), `Rabbit Hole must explicitly write run_date: istToday() on insert — relying on the column's UTC-anchored DB default would disagree with the IST-anchored read`);
  assert(/fetch\("https:\/\/api\.anthropic\.com\/v1\/messages",[\s\S]{0,400}signal:\s*AbortSignal\.timeout\(/.test(rhSrc),
    `Rabbit Hole's Anthropic call must have a timeout — a hung connection otherwise has no recovery path`);

  const vaSrc = readFileSync(join(__dirname, 'supabase', 'functions', 'voice-assistant-chat', 'index.ts'), 'utf8');
  assert(vaSrc.includes('getFullDayContext(supabase, run_date)'), `Voice Assistant must assemble the WHOLE day, not one card`);
  assert(vaSrc.includes('"get_signal_detail"') && vaSrc.includes('"get_regime_detail"') && vaSrc.includes('stop_reason === "tool_use"'),
    `Voice Assistant must expose "go deeper" as callable tools and handle a tool-use turn`);
  assert(vaSrc.includes('BANNED_NAMES_RULE'), `Voice Assistant persona must carry the same banned-names rule`);
  assert(vaSrc.includes('voice_assistant_usage') && vaSrc.includes('DAILY_BUDGET_USD') && vaSrc.includes('MAX_MESSAGES_PER_IP'),
    `Voice Assistant must have its own budget cap and rate limit, independent of Rabbit Hole's`);
  assert(vaSrc.includes('MAX_TOOL_ROUNDS'), `Tool-use loop must be bounded — an unbounded loop is a runaway-cost bug waiting to happen`);
  assert(!/new Date\(\)\.toISOString\(\)\.slice\(0,\s*10\)/.test(vaSrc), `Voice Assistant's rate limit must not fall back to a plain UTC "today" — use istToday()`);
  assert(/checkRateLimit[\s\S]{0,150}istToday\(\)/.test(vaSrc), `Voice Assistant's rate-limit check must use istToday()`);
  assert(/voice_assistant_usage"\)\.insert\(\{\s*\n\s*run_date:\s*istToday\(\)/.test(vaSrc), `Voice Assistant must explicitly write run_date: istToday() on insert — relying on the column's UTC-anchored DB default would disagree with the IST-anchored read`);
  assert(/fetch\("https:\/\/api\.anthropic\.com\/v1\/messages",[\s\S]{0,400}signal:\s*AbortSignal\.timeout\(/.test(vaSrc),
    `Voice Assistant's per-round Anthropic call must have a timeout — up to MAX_TOOL_ROUNDS independently-unbounded hangs otherwise`);
  assert(/for \(const block of \(data\.content \|\| \[\]\)\)/.test(vaSrc), `Tool-use block iteration must tolerate a missing/null data.content, not just the later text-extraction path`);

  // Wiring: renderer, template, workflow
  const renderSrc = readFileSync(join(__dirname, 'agents', 'Production', 'DashboardRenderer', 'render.js'), 'utf8');
  assert(renderSrc.includes("process.env.VOICE_ASSISTANT_URL") && renderSrc.includes("'%%VOICE_ASSISTANT_URL%%'"),
    `Renderer must inject VOICE_ASSISTANT_URL the same way it injects RABBIT_HOLE_URL`);
  const tplVA = readFileSync(join(__dirname, 'template', 'macro-intelligence-light.html'), 'utf8');
  assert(tplVA.includes('id="voice-panel"') && tplVA.includes('id="va-btn"') && tplVA.includes('onclick="toggleVoiceAssistant()"'),
    `Template must carry the mic button and its panel`);
  assert(tplVA.includes("'%%VOICE_ASSISTANT_URL%%'"), `Template must declare the VA_URL placeholder the renderer fills`);
  assert(tplVA.includes('SpeechRecognition') && tplVA.includes('speechSynthesis'), `Template must feature-detect both halves of the Web Speech API`);
  assert(/if \(!VA_URL \|\| !SRClass \|\| !synth\)/.test(tplVA), `Missing URL or unsupported browser must degrade to a message, not a broken button`);
  assert(!tplVA.includes('MAX_TOOL_ROUNDS'), `(sanity) the tool-use loop is server-side only — the client never sees it`);
  const wfVA = readFileSync(join(__dirname, '..', '.github', 'workflows', 'daily-dashboard.yml'), 'utf8');
  assert(wfVA.includes('VOICE_ASSISTANT_URL: ${{ secrets.VOICE_ASSISTANT_URL }}'), `Workflow must pass the Voice Assistant URL secret through to the pipeline`);

  // Drift guard: every symbol/abbreviation the Node skill converts must
  // have a matching literal in the template's hand-ported copy, so a
  // future edit to one cannot silently diverge from the other.
  const skillSrc = readFileSync(join(__dirname, 'agents', 'VoiceAssistant', 'skills', 'speech-format.js'), 'utf8');
  const literalFragments = [...skillSrc.matchAll(/'([^'\\]{3,40})'/g)].map(m => m[1])
    .filter(s => /^[a-zA-Z .]+$/.test(s)); // the plain-English replacement targets, not regex source
  const missingFragments = literalFragments.filter(s => !tplVA.includes(`'${s}'`));
  assert(missingFragments.length === 0, `Template's hand-ported speech formatting must repeat every replacement string from the Node skill verbatim — missing: ${JSON.stringify(missingFragments)}`);
}

// --- API cost accounting (usage meter, cache/search pricing, failure
// journal durability, Conglomerates ordering). Mocks + a local bare git
// repo only — zero API cost, zero network. Also: node test-accounting.js
{
  const { runAccountingTests } = await import('./test-accounting.js');
  await runAccountingTests({ describe, assert });
}

// --- Output truncation (max_tokens): SignalDetector cap + explicit
// stop_reason handling + no identical re-send. Mock clients only.
// Also: node test-truncation.js
{
  const { runTruncationTests } = await import('./test-truncation.js');
  await runTruncationTests({ describe, assert });
}

// ═══════════════════════════════════════════════════════════════════
// ROOT TAB SHELL — single source of truth for the repo-root index.html.
// Previously inlined inside ConglomeratesTracker's monthly orchestrator
// as its ONLY writer. Extracted to src/utils/root-shell.js so every
// department with its own cadence (daily Mega Trends, weekly Scenarios,
// monthly Conglomerates) writes the SAME bytes instead of each owning a
// divergent copy — see that file's header comment.
// ═══════════════════════════════════════════════════════════════════
describe('Root Tab Shell — single source of truth');
{
  const { buildRootIndex, ROOT_TABS } = await import('./src/utils/root-shell.js');

  assert(Array.isArray(ROOT_TABS) && ROOT_TABS.length >= 2, `ROOT_TABS must list at least the two existing tabs`);
  for (const t of ROOT_TABS) {
    assert(t.id && t.label && t.src && t.query, `Every tab needs id/label/src/query, got ${JSON.stringify(t)}`);
  }

  const html = buildRootIndex({ tabs: ROOT_TABS, statusTag: 'Conglomerates cycle: November 2026' });
  assert(html.startsWith('<!DOCTYPE html>'), `Must be a full HTML document`);
  assert(html.includes('id="tab-macro"') && html.includes('id="tab-cong"'), `Both existing tabs must render`);
  assert(html.includes('class="active"'), `The first tab must be marked active by default`);
  assert(html.includes('Conglomerates cycle: November 2026'), `Status tag must appear when provided`);
  assert((html.match(/class="active"/g) || []).length === 1, `Exactly one tab must be active — never zero, never more than one`);

  // No statusTag → no cycle-tag span at all (not an empty one)
  const htmlNoTag = buildRootIndex({ tabs: ROOT_TABS });
  assert(!htmlNoTag.includes('<span class="cycle-tag">'), `Omitting statusTag must omit the span entirely, not render it empty (the .cycle-tag CSS rule itself is expected to remain)`);

  // Custom tab list: a 4-tab shell (the actual shape once Mega Trends and
  // Scenarios ship) must render all four, each independently clickable,
  // and the initial-tab query-param lookup must resolve generically —
  // not via a hardcoded id check (the old inlined version only special-
  // cased "conglomerates"; a 3rd/4th tab would have silently fallen
  // through to the default on a direct link).
  const fourTabs = [
    { id: 'tab-macro', label: 'Daily Macro', src: 'a.html', query: 'macro' },
    { id: 'tab-cong', label: 'Conglomerates', src: 'b.html', query: 'conglomerates' },
    { id: 'tab-megatrends', label: 'Mega Trends', src: 'c.html', query: 'megatrends' },
    { id: 'tab-scenarios', label: 'Scenarios', src: 'd.html', query: 'scenarios' },
  ];
  const html4 = buildRootIndex({ tabs: fourTabs });
  for (const t of fourTabs) {
    assert(html4.includes(`id="${t.id}"`) && html4.includes(`data-src="${t.src}"`) && html4.includes(`data-query="${t.query}"`),
      `4-tab shell must render ${t.id} with its src and query`);
  }
  assert(/initial === 'megatrends'.*document\.getElementById\('tab-megatrends'\)|getElementById\('tab-megatrends'\)/.test(html4),
    `Deep-link lookup for a 3rd/4th tab must resolve generically from the tab list, not be hardcoded to just "conglomerates"`);

  let threwOnEmpty = false;
  try { buildRootIndex({ tabs: [] }); } catch { threwOnEmpty = true; }
  assert(threwOnEmpty, `buildRootIndex([]) must throw rather than silently render a shell with no tabs`);

  // The refactor must be behavior-preserving: regenerating with the
  // CURRENT 2-tab list must still satisfy ConglomeratesTracker's own
  // integration test, which checks for id="tab-cong" in the live file.
  const congOrchSrc = readFileSync(join(__dirname, 'agents', 'ConglomeratesTracker', 'orchestrate.js'), 'utf8');
  assert(congOrchSrc.includes("from '../../src/utils/root-shell.js'"), `ConglomeratesTracker must use the shared root-shell util, not an inlined copy`);
  assert(!/function buildRootIndex\(cycleLabel/.test(congOrchSrc), `The old inlined buildRootIndex(cycleLabel, isoMonth) must be gone, not left dead alongside the import`);
}

// ═══════════════════════════════════════════════════════════════════
// MEGA TRENDS & SCENARIOS/STRESS TESTING (founder's work order, 05 DEC
// 2026): two new departments, each one deep-persona agent (not a roster
// of per-SME agents — matches ExecutiveSummaryWriter's existing "one
// agent, multiple internalized voices" pattern), each with a pure-code
// (zero-LLM-cost) daily/weekly selector over a real, sourced seed bank,
// and exactly one cheap Haiku call for the synthesis that genuinely
// needs it. Near-zero marginal cost: no new secret, reuses the existing
// ANTHROPIC_API_KEY and budget ledger.
// ═══════════════════════════════════════════════════════════════════
describe('Mega Trends — seed bank integrity');
{
  const megaTrendsSeed = JSON.parse(readFileSync(join(__dirname, 'src', 'data', 'mega-trends.json'), 'utf8'));
  assert(megaTrendsSeed.length >= 40, `Mega Trends seed bank must have 40+ real, sourced trends, got ${megaTrendsSeed.length}`);

  const VALID_TREND_CATEGORIES = new Set(['consumer', 'technology', 'policy', 'climate', 'other']);
  const slugSeen = new Set();
  for (const t of megaTrendsSeed) {
    for (const field of ['slug', 'name', 'category', 'description', 'why_it_matters_now', 'source', 'india_relevance']) {
      assert(t[field] !== undefined && t[field] !== null && t[field] !== '', `Mega Trend "${t.name || t.slug}" missing required field: ${field}`);
    }
    assert(VALID_TREND_CATEGORIES.has(t.category), `Mega Trend "${t.name}" has invalid category: ${t.category}`);
    assert(typeof t.active === 'boolean', `Mega Trend "${t.name}" must have an explicit active boolean`);
    assert(!slugSeen.has(t.slug), `Mega Trend slug must be unique, duplicate: ${t.slug}`);
    slugSeen.add(t.slug);
    // Every entry must trace to a real source, not a fabricated one —
    // the Charter's "never fabricate data" applies here too. This can't
    // verify a source is TRUE, but it can catch an empty/placeholder one.
    assert(t.source.length > 10, `Mega Trend "${t.name}" source looks like a placeholder: "${t.source}"`);
  }

  // Real breadth across categories — the research brief explicitly
  // warned against over-indexing on AI/tech hype at the expense of
  // consumer/policy/climate representation.
  const catCounts = {};
  for (const t of megaTrendsSeed) catCounts[t.category] = (catCounts[t.category] || 0) + 1;
  for (const cat of VALID_TREND_CATEGORIES) {
    assert((catCounts[cat] || 0) >= 2, `Category "${cat}" must have real representation (2+), got ${catCounts[cat] || 0} — a lopsided bank defeats the point of a multi-category tracker`);
  }
}

describe('Scenario Variables — seed bank integrity');
{
  const scenarioSeed = JSON.parse(readFileSync(join(__dirname, 'src', 'data', 'scenario-variables.json'), 'utf8'));
  assert(scenarioSeed.length >= 15, `Scenario Variables seed bank must have a genuinely comprehensive set (15+), got ${scenarioSeed.length}`);

  const VALID_SCENARIO_CATEGORIES = new Set(['geopolitical', 'economic', 'technological', 'climate', 'social']);
  const svSlugSeen = new Set();
  for (const v of scenarioSeed) {
    for (const field of ['slug', 'name', 'category', 'probability_note', 'india_impact_if_pole_a', 'india_impact_if_pole_b', 'source']) {
      assert(v[field] !== undefined && v[field] !== null && v[field] !== '', `Scenario Variable "${v.name || v.slug}" missing required field: ${field}`);
    }
    assert(VALID_SCENARIO_CATEGORIES.has(v.category), `Scenario Variable "${v.name}" has invalid category: ${v.category}`);
    assert(!svSlugSeen.has(v.slug), `Scenario Variable slug must be unique, duplicate: ${v.slug}`);
    svSlugSeen.add(v.slug);
    // Poles must be genuinely two distinct, real outcomes — not a
    // "good version, bad version" restatement of the same thing.
    for (const pole of ['pole_a', 'pole_b']) {
      assert(v[pole]?.label && v[pole]?.description, `Scenario Variable "${v.name}" ${pole} must have both a label and a description`);
    }
    assert(v.pole_a.label !== v.pole_b.label, `Scenario Variable "${v.name}" poles must be distinct outcomes, not duplicated labels`);
  }
}

describe('Mega Trend Selector — pure code, zero LLM cost');
{
  const { loadMegaTrends, loadMegaTrendHistory, recordMegaTrendPick, tokenize, scoreMegaTrends, pickTodaysMegaTrend } =
    await import('./src/utils/megatrend-selector.js');

  const trends = loadMegaTrends();
  assert(trends.length >= 40 && trends.every(t => t.active !== false), `loadMegaTrends must return only active trends`);

  assert(JSON.stringify(tokenize('The AI-Driven Power Demand Surge!')) === JSON.stringify(['driven', 'power', 'demand', 'surge']),
    `tokenize must lowercase, strip punctuation, drop stopwords and short tokens`);
  assert(tokenize(null).length === 0 && tokenize(undefined).length === 0, `tokenize must never throw on null/undefined`);

  // Injectable history path — same convention as cost-ledger.js/
  // alreadyPublished(), so this is fully testable without ever touching
  // output/megatrends-history.json.
  const histDir = mkdtempSync(join(tmpdir(), 'mi-megatrend-hist-'));
  const histPath = join(histDir, 'megatrends-history.json');

  assert(JSON.stringify(loadMegaTrendHistory(histPath)) === JSON.stringify({ entries: [] }), `Missing history file → empty entries, never throws`);

  // Keyword relevance: a trend whose name/description overlaps today's
  // context must outrank one that doesn't.
  const mockTrends = [
    { slug: 'china_pivot', name: "China's Economic Pivot", category: 'policy', description: 'China property downturn demographic decline', active: true },
    { slug: 'quantum', name: 'Quantum Computing', category: 'technology', description: 'cryptography materials science optimization', active: true },
  ];
  const ranked = scoreMegaTrends(mockTrends, 'China property market deflation deepens, Beijing responds', { entries: [] });
  assert(ranked[0].slug === 'china_pivot' && ranked[0].overlap > ranked[1].overlap,
    `Keyword-relevant trend must outrank an unrelated one: ${JSON.stringify(ranked.map(r => ({ slug: r.slug, score: r.score, overlap: r.overlap })))}`);

  // Recency lockout: recording today's pick must heavily penalize (not
  // hard-exclude) it for the next `lockoutDays`, so the SAME trend
  // doesn't repeat every single day even when it's the obvious top match.
  recordMegaTrendPick('2026-12-01', 'china_pivot', 'Test bridge.', histPath);
  const historyAfter = loadMegaTrendHistory(histPath);
  const rankedAfterLockout = scoreMegaTrends(mockTrends, 'China property market deflation deepens, Beijing responds', historyAfter);
  assert(rankedAfterLockout[0].slug !== 'china_pivot' || rankedAfterLockout.find(r => r.slug === 'china_pivot').score < 0,
    `A trend featured yesterday must be penalized today, not freely repeat on the very next run`);

  // Never-hard-excluded: if EVERY trend is in lockout, the selector must
  // still return a pick (degraded, not refuse) rather than throwing.
  const soleTrend = [{ slug: 'only_one', name: 'Only Trend', category: 'other', description: 'x', active: true }];
  recordMegaTrendPick('2026-12-01', 'only_one', '', histPath);
  const pickStillWorks = pickTodaysMegaTrend(soleTrend, 'irrelevant context entirely', loadMegaTrendHistory(histPath));
  assert(pickStillWorks.slug === 'only_one', `Lockout must degrade gracefully, never leave zero candidates when only one trend exists`);

  let threwOnEmpty = false;
  try { pickTodaysMegaTrend([], 'x', { entries: [] }); } catch { threwOnEmpty = true; }
  assert(threwOnEmpty, `pickTodaysMegaTrend([]) must throw — a config error (no active trends), not a silent null pick`);

  // Backfill-order safety: recordMegaTrendPick must sort chronologically
  // on write (same discipline as hook-writer.js/risk-tracker.js — Best
  // Practice #27).
  const histDir2 = mkdtempSync(join(tmpdir(), 'mi-megatrend-hist2-'));
  const histPath2 = join(histDir2, 'h.json');
  recordMegaTrendPick('2026-12-05', 'b', '', histPath2);
  recordMegaTrendPick('2026-12-03', 'a', '', histPath2); // backfill older AFTER a newer entry exists
  const dates = loadMegaTrendHistory(histPath2).entries.map(e => e.date);
  assert(JSON.stringify(dates) === JSON.stringify(['2026-12-03', '2026-12-05']), `History must stay chronologically sorted regardless of write order, got ${JSON.stringify(dates)}`);
}

describe('Scenario Variable Selector — pure code, zero LLM cost');
{
  const { loadScenarioVariables, loadScenarioHistory, recordScenarioPick, scoreScenarioVariables, pickWeeksVariablePair, isMonday } =
    await import('./src/utils/scenario-selector.js');

  const variables = loadScenarioVariables();
  assert(variables.length >= 15 && variables.every(v => v.active !== false), `loadScenarioVariables must return only active variables`);

  // isMonday: UTC-anchored (the exact timezone-safety pattern vintage.js
  // needed fixing) — must give the same answer regardless of host TZ.
  assert(isMonday('2026-12-07') === true, `2026-12-07 is a Monday`); // confirmed UTC weekday
  assert(isMonday('2026-12-08') === false, `2026-12-08 is a Tuesday, not Monday`);
  assert(isMonday('2026-12-06') === false, `2026-12-06 is a Sunday, not Monday`);

  const histDir = mkdtempSync(join(tmpdir(), 'mi-scenario-hist-'));
  const histPath = join(histDir, 'scenarios-history.json');
  assert(JSON.stringify(loadScenarioHistory(histPath)) === JSON.stringify({ entries: [] }), `Missing history file → empty entries, never throws`);

  const mockVars = [
    { slug: 'china', name: 'China Trajectory', category: 'geopolitical', pole_a: { label: 'China strong' }, pole_b: { label: 'China weak' }, active: true },
    { slug: 'climate', name: 'Climate Transition', category: 'climate', pole_a: { label: 'World green' }, pole_b: { label: 'World black' }, active: true },
    { slug: 'quantum', name: 'Quantum Computing', category: 'technological', pole_a: { label: 'Breakthrough' }, pole_b: { label: 'Plateau' }, active: true },
  ];
  const [a, b] = pickWeeksVariablePair(mockVars, 'China export dumping steel solar hard landing', { entries: [] });
  assert(a.slug === 'china' && a.score > b.score, `The keyword-relevant variable must be picked first: ${JSON.stringify({ a: a.slug, b: b.slug })}`);
  assert(a.slug !== b.slug, `The two picked variables must be distinct`);

  let threwOnOne = false;
  try { pickWeeksVariablePair([mockVars[0]], 'x', { entries: [] }); } catch { threwOnOne = true; }
  assert(threwOnOne, `pickWeeksVariablePair must throw with fewer than 2 active variables, not silently return a partial pair`);

  // Recency lockout covers BOTH slugs from a recorded week's pick.
  recordScenarioPick('2026-11-30', 'china', 'climate', 'China strong + World green', histPath);
  const afterPick = loadScenarioHistory(histPath);
  const rankedAfter = scoreScenarioVariables(mockVars, 'China export dumping steel solar hard landing', afterPick);
  assert(rankedAfter.find(v => v.slug === 'china').score < 0 && rankedAfter.find(v => v.slug === 'climate').score < 0,
    `Both variables from last week's pick must be penalized this week, not just the primary match`);

  // Backfill-order safety, same discipline as the Mega Trend history.
  const histDir2 = mkdtempSync(join(tmpdir(), 'mi-scenario-hist2-'));
  const histPath2 = join(histDir2, 'h.json');
  recordScenarioPick('2026-12-07', 'x', 'y', '', histPath2);
  recordScenarioPick('2026-11-30', 'p', 'q', '', histPath2); // backfill older week after a newer one exists
  const weekDates = loadScenarioHistory(histPath2).entries.map(e => e.date);
  assert(JSON.stringify(weekDates) === JSON.stringify(['2026-11-30', '2026-12-07']), `Weekly history must stay chronologically sorted regardless of write order`);
}

describe('Mega Trends & Scenarios — rendering, wiring, and banned-names scrub');
{
  const { renderMegaTrendsHTML } = await import('./agents/MegaTrends/render.js');
  const { loadMegaTrends } = await import('./src/utils/megatrend-selector.js');
  const sampleTrends = loadMegaTrends().slice(0, 5);

  const htmlWithPick = renderMegaTrendsHTML({ allTrends: sampleTrends, todaysPick: { trend: sampleTrends[0], bridgeSentence: 'Bridge test.' }, dateStr: '05 DEC 2026' });
  assert(htmlWithPick.startsWith('<!DOCTYPE html>'), `Mega Trends page must be a full HTML document`);
  assert(htmlWithPick.includes(sampleTrends[0].name) && htmlWithPick.includes('Bridge test.'), `Hero section must show today's pick and bridge sentence`);
  assert(htmlWithPick.includes('filter-btn') && htmlWithPick.includes('data-category='), `Must include client-side category filtering — "play around" per the work order`);
  const htmlEscName = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  for (const t of sampleTrends) assert(htmlWithPick.includes(htmlEscName(t.name)), `Full trend list must include "${t.name}", not just the hero`);

  const htmlNoPick = renderMegaTrendsHTML({ allTrends: sampleTrends, todaysPick: null, dateStr: '05 DEC 2026' });
  assert(!htmlNoPick.includes('Bridge test.'), `No pick → no crash, no leftover hero content`);

  const { renderScenariosHTML } = await import('./agents/ScenariosStressTesting/render.js');
  const { loadScenarioVariables } = await import('./src/utils/scenario-selector.js');
  const [va, vb] = loadScenarioVariables();
  const mockMatrix = {
    quadrants: [
      { pole_a: va.pole_a.label, pole_b: vb.pole_a.label, narrative: 'N1' },
      { pole_a: va.pole_a.label, pole_b: vb.pole_b.label, narrative: 'N2' },
      { pole_a: va.pole_b.label, pole_b: vb.pole_a.label, narrative: 'N3' },
      { pole_a: va.pole_b.label, pole_b: vb.pole_b.label, narrative: 'N4' },
    ],
    most_relevant_quadrant_index: 2,
    rationale: 'Test rationale.',
  };
  const scenarioHtml = renderScenariosHTML({ variableA: va, variableB: vb, matrix: mockMatrix, dateStr: '07 DEC 2026' });
  assert(scenarioHtml.startsWith('<!DOCTYPE html>'), `Scenarios page must be a full HTML document`);
  assert(scenarioHtml.includes('N1') && scenarioHtml.includes('N2') && scenarioHtml.includes('N3') && scenarioHtml.includes('N4'),
    `All four quadrant narratives must render — "play around" means all four are there to tap through, not just the spotlight`);
  assert((scenarioHtml.match(/class="quad(?: relevant)?"/g) || []).length === 4, `Exactly 4 quadrant tiles must render`);
  assert(scenarioHtml.includes('relevant') && scenarioHtml.includes('spotlight'), `The most-relevant quadrant must be visually distinguished`);
  assert(scenarioHtml.includes('Test rationale.'), `Rationale must be shown, not silently dropped`);

  const scenarioHtmlEmpty = renderScenariosHTML({ variableA: null, variableB: null, matrix: null, dateStr: '07 DEC 2026' });
  assert(scenarioHtmlEmpty.startsWith('<!DOCTYPE html>') && !scenarioHtmlEmpty.includes('undefined'), `No matrix yet (pre-first-Monday) must degrade to a clean placeholder, never crash or print "undefined"`);

  // Org files exist (Charter: the org chart is law)
  for (const [dept, file] of [['MegaTrends', 'Persona.md'], ['MegaTrends', 'curate.js'], ['MegaTrends', 'render.js'],
    ['ScenariosStressTesting', 'Persona.md'], ['ScenariosStressTesting', 'architect.js'], ['ScenariosStressTesting', 'render.js']]) {
    assert(existsSync(join(__dirname, 'agents', dept, file)), `${dept}/${file} must exist`);
  }
  const megaTrendPersona = readFileSync(join(__dirname, 'agents', 'MegaTrends', 'Persona.md'), 'utf8');
  assert(megaTrendPersona.includes('never say "Mishra," "Munger," "the Economist," or "the FT"'), `MegaTrendCurator persona must carry the banned-names rule`);
  const scenarioPersona = readFileSync(join(__dirname, 'agents', 'ScenariosStressTesting', 'Persona.md'), 'utf8');
  assert(/never say "Mishra," "Munger," "the Economist," or "the FT/.test(scenarioPersona), `ScenarioArchitect persona must carry the banned-names rule`);

  // Belt-and-suspenders scrub: these standalone pages sit outside the
  // main dashboard's centralized scrubReaderSurfaces() pass, so each
  // agent must scrub its own LLM output rather than relying on prompt
  // discipline alone (same reasoning as every other reader-facing surface).
  const curateSrc = readFileSync(join(__dirname, 'agents', 'MegaTrends', 'curate.js'), 'utf8');
  assert(curateSrc.includes("import { scrubBannedNames }") && /scrubBannedNames\(response\.content/.test(curateSrc),
    `MegaTrendCurator must scrub its own bridge sentence, not rely on the main dashboard's centralized scrub`);
  const architectSrc = readFileSync(join(__dirname, 'agents', 'ScenariosStressTesting', 'architect.js'), 'utf8');
  assert(architectSrc.includes("import { scrubBannedNames }") && architectSrc.includes('scrubBannedNames(q.narrative)'),
    `ScenarioArchitect must scrub every quadrant narrative, not rely on the main dashboard's centralized scrub`);

  // Orchestrator wiring: non-blocking, correct call signatures, root
  // shell kept current, Telegram caption reflects both departments.
  const orchSrc = readFileSync(join(__dirname, 'agents', 'CEO', 'orchestrate.js'), 'utf8');
  assert(orchSrc.includes('new MegaTrendCurator().curate(') && orchSrc.includes('new ScenarioArchitect().architect('),
    `Orchestrator must call both new agents`);
  assert(/try\s*\{\s*\n\s*megaTrendResult = await new MegaTrendCurator/.test(orchSrc), `MegaTrendCurator call must be wrapped non-blocking`);
  assert(/try\s*\{\s*\n\s*scenarioResult = await new ScenarioArchitect/.test(orchSrc), `ScenarioArchitect call must be wrapped non-blocking`);
  assert(orchSrc.includes('buildRootIndex({ tabs: ROOT_TABS })'), `Orchestrator must keep the root tab shell current with the full tab list every run`);
  assert(orchSrc.includes('megaTrendPick: megaTrendResult') && orchSrc.includes('scenarioPick: scenarioResult'),
    `Orchestrator must pass both new agents' results through to TelegramPublisher`);

  const { ROOT_TABS } = await import('./src/utils/root-shell.js');
  assert(ROOT_TABS.some(t => t.query === 'megatrends') && ROOT_TABS.some(t => t.query === 'scenarios'),
    `ROOT_TABS must include both new department tabs now that their pages exist`);
  assert(ROOT_TABS.length === 4, `Expected exactly 4 live tabs (Daily Macro, Conglomerates, Mega Trends, Scenarios), got ${ROOT_TABS.length}`);

  const telegramSrc = readFileSync(join(__dirname, 'agents', 'Infrastructure', 'TelegramPublisher', 'publish.js'), 'utf8');
  assert(telegramSrc.includes('megaTrendPick') && telegramSrc.includes('scenarioPick') && telegramSrc.includes('Mega Trend:') && telegramSrc.includes('Scenario Spotlight:'),
    `Telegram caption must reflect today's Mega Trend and (when published) the Scenario Spotlight`);
  assert(/scenarioPick && !scenarioPick\.skipped && scenarioPick\.matrix/.test(telegramSrc),
    `Scenario line must only appear when the architect actually produced a matrix this run (Mondays), not stale/skipped runs`);

  const gitOpsSrc = readFileSync(join(__dirname, 'agents', 'Infrastructure', 'GitPublisher', 'skills', 'git-ops.js'), 'utf8');
  for (const f of ['megatrends/index.html', 'megatrends-history.json', 'scenarios/index.html', 'scenarios-history.json']) {
    assert(gitOpsSrc.includes(f), `GitPublisher must commit ${f} so it survives between runs`);
  }
}

console.log(`\n═══════════════════════════════════════════════════════════`);
console.log(`  Test Results: ${pass} passed, ${fail} failed`);
console.log(`═══════════════════════════════════════════════════════════\n`);

process.exit(fail > 0 ? 1 : 0);
