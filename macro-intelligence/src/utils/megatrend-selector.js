/**
 * Mega Trend Selector — pure-code daily pick from the curated Mega Trends
 * bank (src/data/mega-trends.json, seeded from real BCG/Bain/McKinsey/
 * Goldman Sachs/Blackstone/WEF/IMF research — see that file's entries for
 * sourcing). No LLM call in this file: every trend already carries
 * hand-researched description/why-it-matters/source/india-relevance text,
 * so picking "today's most relevant trend" is a scoring problem, not a
 * writing problem. MegaTrendCurator's one Haiku call (in curate.js) only
 * writes a short bridge sentence connecting the picked trend to today's
 * actual headline — it never re-derives the trend content itself.
 *
 * Mirrors hook-writer.js's history/lockout pattern (same org convention),
 * and takes the same injectable path overrides as cost-ledger.js /
 * alreadyPublished() so this is fully testable without touching
 * production state.
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..', '..');
const SEED_PATH = join(ROOT, 'src', 'data', 'mega-trends.json');
const HISTORY_PATH = join(ROOT, 'output', 'megatrends-history.json');

export const VALID_CATEGORIES = ['consumer', 'technology', 'policy', 'climate', 'other'];

/** Load the curated seed bank. Filters out any entry marked inactive. */
export function loadMegaTrends(seedPath = SEED_PATH) {
  const raw = JSON.parse(readFileSync(seedPath, 'utf-8'));
  return raw.filter(t => t.active !== false);
}

export function loadMegaTrendHistory(historyPath = HISTORY_PATH) {
  if (!existsSync(historyPath)) return { entries: [] };
  try {
    const parsed = JSON.parse(readFileSync(historyPath, 'utf-8'));
    if (!parsed.entries || !Array.isArray(parsed.entries)) return { entries: [] };
    return parsed;
  } catch {
    return { entries: [] };
  }
}

/**
 * Record today's pick. Idempotent per date; keeps chronological order on
 * write (see Best Practices #27/#30 — a backfill must never silently
 * corrupt the append order other reads rely on).
 */
export function recordMegaTrendPick(date, slug, bridgeSentence, historyPath = HISTORY_PATH) {
  const history = loadMegaTrendHistory(historyPath);
  history.entries = history.entries.filter(e => e.date !== date);
  history.entries.push({ date, slug, bridge_sentence: bridgeSentence || '' });
  history.entries.sort((a, b) => a.date.localeCompare(b.date));
  history.entries = history.entries.slice(-120); // ~4 months
  const dir = dirname(historyPath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(historyPath, JSON.stringify(history, null, 2));
  return history;
}

const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'of', 'in', 'on', 'to', 'for', 'is', 'are', 'as', 'by', 'with',
  'its', 'this', 'that', 'at', 'from', 'into', 'across', 'amid', 'amidst', 'not', 'but', 'be',
  'has', 'have', 'will', 'would', 'could', 'than', 'these', 'those', 'their', 'it', 'which',
  'who', 'what', 'more', 'most', 'less', 'least', 'over', 'under', 'per', 'via', 'about',
]);

export function tokenize(text) {
  return ((text || '').toLowerCase().match(/[a-z0-9]+/g) || []).filter(
    w => w.length > 2 && !STOPWORDS.has(w)
  );
}

function trendKeywords(trend) {
  return [...new Set([...tokenize(trend.name), ...tokenize(trend.description)])];
}

/**
 * Score every active trend against today's news context text (verdict
 * line + top signal/regime language — whatever text best represents
 * "everything else happening today"). Pure keyword overlap, no LLM.
 *
 * Ranking, in priority order:
 *   1. Recently-featured trends (within lockoutDays) are heavily
 *      penalized but never hard-excluded — on a day with no other
 *      relevant trend, repeating is still better than nothing.
 *   2. Higher keyword overlap with today's context wins.
 *   3. Among equal overlap, a trend never featured before (or featured
 *      longest ago) wins, so coverage rotates through the whole bank
 *      over time instead of always returning the same tie-break winner.
 */
export function scoreMegaTrends(trends, newsContextText, history, opts = {}) {
  const { lockoutDays = 14 } = opts;
  const contextSet = new Set(tokenize(newsContextText));
  const entries = history.entries || [];
  const recentSlugs = new Set(entries.slice(-lockoutDays).map(e => e.slug));

  // Index of each slug's most recent appearance (-1 = never featured) —
  // used only as a tie-breaker, not a primary score component.
  const lastSeenIndex = {};
  entries.forEach((e, i) => { lastSeenIndex[e.slug] = i; });

  return trends
    .map(trend => {
      const overlap = trendKeywords(trend).filter(w => contextSet.has(w)).length;
      const recencyPenalty = recentSlugs.has(trend.slug) ? -1000 : 0;
      const neverFeaturedBonus = lastSeenIndex[trend.slug] === undefined ? 0.5 : 0;
      return {
        ...trend,
        score: overlap + recencyPenalty + neverFeaturedBonus,
        overlap,
        last_seen_index: lastSeenIndex[trend.slug] ?? -1,
      };
    })
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.last_seen_index - b.last_seen_index; // older/never-seen first on ties
    });
}

/** Pick today's single Mega Trend. Returns the top-ranked trend object. */
export function pickTodaysMegaTrend(trends, newsContextText, history, opts = {}) {
  const ranked = scoreMegaTrends(trends, newsContextText, history, opts);
  if (!ranked.length) throw new Error('[MegaTrendSelector] No active trends to pick from');
  return ranked[0];
}
