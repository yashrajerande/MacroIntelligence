/**
 * MegaTrendCurator — Picks today's Mega Trend (pure code, see
 * src/utils/megatrend-selector.js) and writes a one-sentence bridge
 * connecting it to today's actual headline (one cheap Haiku call).
 *
 * Uses the existing ANTHROPIC_API_KEY — no new secret, no new budget
 * line. Runs as part of the daily pipeline alongside everything else.
 */

import Anthropic from '@anthropic-ai/sdk';
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { loadMegaTrends, loadMegaTrendHistory, pickTodaysMegaTrend, recordMegaTrendPick } from '../../src/utils/megatrend-selector.js';
import { scrubBannedNames } from '../../src/utils/banned-names.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const persona = readFileSync(join(__dirname, 'Persona.md'), 'utf-8');
const client = new Anthropic();

export class MegaTrendCurator {
  /**
   * @param {object} params
   * @param {string} params.verdictLine
   * @param {object} params.macroDataObj — the full __MACRO_DATA__ object
   * @param {string} params.isoDate
   * @returns {{ trend, bridgeSentence, meta }}
   */
  async curate({ verdictLine, macroDataObj, isoDate }) {
    const start = Date.now();

    const trends = loadMegaTrends();
    const history = loadMegaTrendHistory();

    // "Everything else happening today" — the same context surface the
    // Hook Writer Skill uses for the daily verdict line, reused here so
    // the Mega Trend pick reflects the same day's news the reader just saw.
    const signals = (macroDataObj.signals || []).slice(0, 3)
      .map(s => `${s.title}: ${s.data_text}`).join(' ');
    const regime = (macroDataObj.regime || [])
      .map(r => `${r.dimension}: ${r.badge_label}`).join(' ');
    const newsContextText = [verdictLine, signals, regime].filter(Boolean).join(' ');

    const picked = pickTodaysMegaTrend(trends, newsContextText, history);

    const prompt = `TODAY'S VERDICT LINE: ${verdictLine}

TOP SIGNALS: ${signals || '(none)'}
REGIME: ${regime || '(none)'}

TODAY'S PICKED MEGA TREND (already selected, already sourced — do not rewrite it):
Name: ${picked.name}
Category: ${picked.category}
Description: ${picked.description}
Why it matters now: ${picked.why_it_matters_now}

Write your one bridge sentence per your Persona's rules.`;

    const stream = client.messages.stream({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 150,
      temperature: 0.5,
      system: [{ type: 'text', text: persona, cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: prompt }],
    });
    const response = await stream.finalMessage();

    const tokens = {
      input: response.usage?.input_tokens || 0,
      output: response.usage?.output_tokens || 0,
    };

    // Defense in depth, same as every other LLM-written reader-facing
    // surface in this org: the persona tells the model never to name its
    // private analytical anchors, but this standalone page sits outside
    // the main dashboard's centralized scrubReaderSurfaces() pass, so it
    // needs its own scrub rather than relying on prompt discipline alone.
    const bridgeSentence = scrubBannedNames(response.content
      .filter(b => b.type === 'text')
      .map(b => b.text)
      .join('')
      .trim());

    recordMegaTrendPick(isoDate, picked.slug, bridgeSentence);

    const latency = Date.now() - start;
    const cost = Math.round(((tokens.input / 1000) * 0.0008 + (tokens.output / 1000) * 0.001) * 10000) / 10000;
    console.log(`[MegaTrendCurator] Picked "${picked.name}" (overlap ${picked.overlap}) in ${latency}ms. Cost: $${cost}`);

    return {
      trend: {
        slug: picked.slug,
        name: picked.name,
        category: picked.category,
        description: picked.description,
        why_it_matters_now: picked.why_it_matters_now,
        source: picked.source,
        india_relevance: picked.india_relevance,
      },
      bridgeSentence,
      meta: {
        agent: 'MegaTrendCurator',
        model: 'claude-haiku-4-5-20251001',
        latency_ms: latency,
        tokens,
        cost_usd: cost,
      },
    };
  }
}
