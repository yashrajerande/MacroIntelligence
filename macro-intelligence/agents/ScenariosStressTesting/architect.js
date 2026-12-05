/**
 * ScenarioArchitect — Picks this week's two scenario variables (pure
 * code, see src/utils/scenario-selector.js) and writes the combined
 * 2x2 matrix (one cheap Haiku call, Mondays only).
 *
 * Uses the existing ANTHROPIC_API_KEY — no new secret, no new budget
 * line. Runs as part of the daily pipeline, but only actually produces
 * (and spends) on Mondays; every other day it's a no-op that returns
 * the already-published matrix untouched.
 */

import Anthropic from '@anthropic-ai/sdk';
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import {
  loadScenarioVariables,
  loadScenarioHistory,
  pickWeeksVariablePair,
  recordScenarioPick,
  isMonday,
} from '../../src/utils/scenario-selector.js';
import { scrubBannedNames } from '../../src/utils/banned-names.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const persona = readFileSync(join(__dirname, 'Persona.md'), 'utf-8');
const client = new Anthropic();

export class ScenarioArchitect {
  /**
   * @param {object} params
   * @param {string} params.verdictLine
   * @param {object} params.macroDataObj
   * @param {string} params.isoDate
   * @param {boolean} [params.force] — bypass the Monday gate (manual runs)
   * @returns {{ skipped: boolean, variableA, variableB, matrix, meta }}
   */
  async architect({ verdictLine, macroDataObj, isoDate, force = false }) {
    const start = Date.now();

    if (!force && !isMonday(isoDate)) {
      console.log(`[ScenarioArchitect] ${isoDate} is not Monday — skipping (weekly cadence).`);
      return {
        skipped: true,
        variableA: null,
        variableB: null,
        matrix: null,
        meta: { agent: 'ScenarioArchitect', model: 'skipped', latency_ms: 0, tokens: { input: 0, output: 0 }, cost_usd: 0 },
      };
    }

    const variables = loadScenarioVariables();
    const history = loadScenarioHistory();

    const signals = (macroDataObj.signals || []).slice(0, 3)
      .map(s => `${s.title}: ${s.data_text}`).join(' ');
    const regime = (macroDataObj.regime || [])
      .map(r => `${r.dimension}: ${r.badge_label}`).join(' ');
    const newsContextText = [verdictLine, signals, regime].filter(Boolean).join(' ');

    const [variableA, variableB] = pickWeeksVariablePair(variables, newsContextText, history);

    const prompt = `THIS WEEK'S NEWS CONTEXT: ${newsContextText || '(none)'}

VARIABLE A: ${variableA.name}
  Pole A1 — ${variableA.pole_a.label}: ${variableA.pole_a.description}
    India impact: ${variableA.india_impact_if_pole_a}
  Pole A2 — ${variableA.pole_b.label}: ${variableA.pole_b.description}
    India impact: ${variableA.india_impact_if_pole_b}

VARIABLE B: ${variableB.name}
  Pole B1 — ${variableB.pole_a.label}: ${variableB.pole_a.description}
    India impact: ${variableB.india_impact_if_pole_a}
  Pole B2 — ${variableB.pole_b.label}: ${variableB.pole_b.description}
    India impact: ${variableB.india_impact_if_pole_b}

Build the 2x2 matrix per your Persona's rules and output format.`;

    const stream = client.messages.stream({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 2000,
      temperature: 0.5,
      system: [{ type: 'text', text: persona, cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: prompt }],
    });
    const response = await stream.finalMessage();

    const tokens = {
      input: response.usage?.input_tokens || 0,
      output: response.usage?.output_tokens || 0,
    };

    const rawText = response.content
      .filter(b => b.type === 'text')
      .map(b => b.text)
      .join('')
      .trim();

    let matrix;
    const jsonMatch = rawText.match(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/) || rawText.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      throw new Error('[ScenarioArchitect] Failed to extract JSON from response');
    }
    try {
      matrix = JSON.parse(jsonMatch[1] || jsonMatch[0]);
    } catch (err) {
      throw new Error(`[ScenarioArchitect] Model returned malformed JSON: ${err.message} — near: ${(jsonMatch[1] || jsonMatch[0]).slice(0, 200)}`);
    }

    if (!Array.isArray(matrix.quadrants) || matrix.quadrants.length !== 4) {
      throw new Error(`[ScenarioArchitect] Expected exactly 4 quadrants, got ${JSON.stringify(matrix.quadrants?.length)}`);
    }
    if (typeof matrix.most_relevant_quadrant_index !== 'number' || matrix.most_relevant_quadrant_index < 0 || matrix.most_relevant_quadrant_index > 3) {
      throw new Error(`[ScenarioArchitect] most_relevant_quadrant_index must be 0-3, got ${JSON.stringify(matrix.most_relevant_quadrant_index)}`);
    }

    // Defense in depth, same reasoning as MegaTrendCurator — this
    // standalone page sits outside the main dashboard's centralized
    // scrubReaderSurfaces() pass, so it needs its own scrub.
    matrix.quadrants = matrix.quadrants.map(q => ({ ...q, narrative: scrubBannedNames(q.narrative) }));
    if (matrix.rationale) matrix.rationale = scrubBannedNames(matrix.rationale);

    const weekStartDate = isoDate; // only ever called on Monday (or forced)
    recordScenarioPick(weekStartDate, variableA.slug, variableB.slug, matrix.rationale, undefined);

    const latency = Date.now() - start;
    const cost = Math.round(((tokens.input / 1000) * 0.0008 + (tokens.output / 1000) * 0.001) * 10000) / 10000;
    console.log(`[ScenarioArchitect] Built matrix for "${variableA.name}" x "${variableB.name}" in ${latency}ms. Cost: $${cost}`);

    return {
      skipped: false,
      variableA: { slug: variableA.slug, name: variableA.name, category: variableA.category, pole_a: variableA.pole_a, pole_b: variableA.pole_b },
      variableB: { slug: variableB.slug, name: variableB.name, category: variableB.category, pole_a: variableB.pole_a, pole_b: variableB.pole_b },
      matrix,
      meta: {
        agent: 'ScenarioArchitect',
        model: 'claude-haiku-4-5-20251001',
        latency_ms: latency,
        tokens,
        cost_usd: cost,
      },
    };
  }
}
