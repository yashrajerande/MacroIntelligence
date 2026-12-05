/**
 * Scenario Variable Selector — pure-code weekly pick of TWO variables
 * from the curated Scenario Variables bank (src/data/scenario-variables.json,
 * seeded from real low-probability/high-impact risk frameworks — Eurasia
 * Group Top Risks, WEF Global Risks Report, IMF Article IV, BIS/NGFS
 * climate stress-testing — see that file's entries for sourcing).
 *
 * Mirrors megatrend-selector.js's scoring approach (keyword overlap +
 * recency lockout, no LLM) for the SAME reason: picking which two
 * variables are proximate to this week's news is a scoring problem.
 * ScenarioArchitect's one weekly Haiku call (in architect.js) is reserved
 * for what genuinely needs synthesis — writing the four combined
 * quadrant narratives from the two variables' poles, and judging which
 * quadrant is most relevant this week.
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { tokenize } from './megatrend-selector.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..', '..');
const SEED_PATH = join(ROOT, 'src', 'data', 'scenario-variables.json');
const HISTORY_PATH = join(ROOT, 'output', 'scenarios-history.json');

export const VALID_CATEGORIES = ['geopolitical', 'economic', 'technological', 'climate', 'social'];

/**
 * Is this ISO date a Monday? Parsed as UTC midnight and read with UTC
 * accessors throughout — the exact fix pattern from the vintage.js
 * timezone incident (Best Practice #27-area lessons): a local-timezone
 * `.getDay()` on a UTC-parsed date drifts a day on any runner west of
 * UTC, which here would silently skip or double-run the weekly cadence.
 * @param {string} isoDate — "YYYY-MM-DD"
 */
export function isMonday(isoDate) {
  return new Date(isoDate + 'T00:00:00Z').getUTCDay() === 1;
}

/** Load the curated variable bank. Filters out any entry marked inactive. */
export function loadScenarioVariables(seedPath = SEED_PATH) {
  const raw = JSON.parse(readFileSync(seedPath, 'utf-8'));
  return raw.filter(v => v.active !== false);
}

export function loadScenarioHistory(historyPath = HISTORY_PATH) {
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
 * Record this week's pick. One entry per ISO week-start date, carrying
 * BOTH chosen variable slugs plus which combined quadrant was judged
 * most relevant. Idempotent per week-start date; sorted chronologically
 * on every write (same backfill-safety discipline as hook-writer.js /
 * megatrend-selector.js).
 */
export function recordScenarioPick(weekStartDate, slugA, slugB, mostRelevantQuadrant, historyPath = HISTORY_PATH) {
  const history = loadScenarioHistory(historyPath);
  history.entries = history.entries.filter(e => e.date !== weekStartDate);
  history.entries.push({ date: weekStartDate, slug_a: slugA, slug_b: slugB, most_relevant_quadrant: mostRelevantQuadrant || '' });
  history.entries.sort((a, b) => a.date.localeCompare(b.date));
  history.entries = history.entries.slice(-52); // ~1 year of weekly entries
  const dir = dirname(historyPath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(historyPath, JSON.stringify(history, null, 2));
  return history;
}

function variableKeywords(variable) {
  return [...new Set([
    ...tokenize(variable.name),
    ...tokenize(variable.pole_a?.label),
    ...tokenize(variable.pole_b?.label),
  ])];
}

/**
 * Score every active variable against this week's news context text.
 * Same ranking priority as megatrend-selector.js: recency lockout
 * (penalty, not hard exclusion) > keyword overlap > never-featured
 * tie-break, so the bank rotates through all 20 variables over time
 * rather than a handful dominating.
 */
export function scoreScenarioVariables(variables, newsContextText, history, opts = {}) {
  const { lockoutWeeks = 8 } = opts;
  const contextSet = new Set(tokenize(newsContextText));
  const entries = history.entries || [];
  const recentSlugs = new Set(
    entries.slice(-lockoutWeeks).flatMap(e => [e.slug_a, e.slug_b])
  );

  const lastSeenIndex = {};
  entries.forEach((e, i) => {
    lastSeenIndex[e.slug_a] = i;
    lastSeenIndex[e.slug_b] = i;
  });

  return variables
    .map(variable => {
      const overlap = variableKeywords(variable).filter(w => contextSet.has(w)).length;
      const recencyPenalty = recentSlugs.has(variable.slug) ? -1000 : 0;
      const neverFeaturedBonus = lastSeenIndex[variable.slug] === undefined ? 0.5 : 0;
      return {
        ...variable,
        score: overlap + recencyPenalty + neverFeaturedBonus,
        overlap,
        last_seen_index: lastSeenIndex[variable.slug] ?? -1,
      };
    })
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.last_seen_index - b.last_seen_index;
    });
}

/**
 * Pick this week's TWO scenario variables — the top two distinct
 * variables by score. Throws if fewer than 2 active variables exist
 * (a config error, not a runtime condition the pipeline should paper
 * over).
 */
export function pickWeeksVariablePair(variables, newsContextText, history, opts = {}) {
  const ranked = scoreScenarioVariables(variables, newsContextText, history, opts);
  if (ranked.length < 2) {
    throw new Error(`[ScenarioSelector] Need at least 2 active variables to pick a pair, got ${ranked.length}`);
  }
  return [ranked[0], ranked[1]];
}
