# MacroIntelligence Corp

A multi-agent AI pipeline that produces a Bloomberg Terminal-grade India & Global
Macro Dashboard every morning. 12 specialized agents, 8 data contracts, 97
indicators, 7 Supabase tables — fully autonomous on GitHub Actions.

## Architecture

```
GitHub Actions (06:00 IST daily)
       │
       ▼
┌──────────────────────────────────────────────────┐
│  CEO Orchestrator (agents/CEO/orchestrate.js)    │
│                                                  │
│  Step 1: DataIntelligence                        │
│    MarketDataAnalyst ─── Yahoo Finance + FRED    │
│    MacroDataAnalyst ──── Haiku + web_search      │
│    RealEstateAnalyst ─── Haiku + web_search      │
│                                                  │
│  Step 2: Analysis                                │
│    RegimeClassifier ──── Haiku (6 dimensions)    │
│    SignalDetector ─────── Sonnet (7 signals)     │
│    ScenarioPlanner ───── Haiku (3 scenarios)     │
│    LeverageAnalyzer ──── Code (Minsky read)      │
│    CreditCycleAnalyzer ─ Code (Lender's Lens)    │
│                                                  │
│  Step 3: Editorial                               │
│    NewsCurator ────────── Haiku + web_search     │
│    ExecSummaryWriter ─── Sonnet (5 paragraphs)   │
│                                                  │
│  Step 4: Production                              │
│    DashboardRenderer ─── Pure code (no LLM)      │
│    Validator ──────────── Pure code (22 checks)  │
│                                                  │
│  Step 5: Infrastructure                          │
│    SupabaseWriter ─────── REST API upserts       │
│    GitPublisher ────────── git commit + push     │
└──────────────────────────────────────────────────┘
       │                         │
       ▼                         ▼
   Supabase                  GitHub repo
   (7 tables)                (output/*.html)
```

## Setup

1. **Clone** the repository
2. **Install**: `cd macro-intelligence && npm ci`
3. **Configure secrets** in GitHub Actions (Settings → Secrets → Actions):

| Variable | Description |
|---|---|
| `ANTHROPIC_API_KEY` | Anthropic API key for Claude Sonnet + Haiku |
| `SUPABASE_URL` | `https://djjnbnhboovacdyytrkz.supabase.co` |
| `SUPABASE_SERVICE_KEY` | Supabase service_role key (server-side only) |
| `FRED_API_KEY` | FRED API key (free, stlouisfed.org) |
| `GH_PAT` | GitHub PAT with repo write scope |
| `RESEND_API_KEY` | Resend API key — optional; without it, budget-cap alerts just skip the email and still go to Telegram |
| `ALERT_EMAIL` | Address budget-cap alerts email to (only used with `RESEND_API_KEY`) |

4. **Add template**: Place `macro-intelligence-light.html` in `template/`
5. **Push** to GitHub. The daily cron runs at 00:30 UTC (06:00 IST).

## Manual Trigger

Go to Actions → "MacroIntelligence Corp — Manual Run" → Run workflow.

Options:
- `run_date`: Override date (YYYY-MM-DD)
- `skip_supabase`: Dry run without writing to database
- `skip_git_push`: Generate output without pushing to GitHub

Local dry run:
```bash
SKIP_SUPABASE=true SKIP_GIT_PUSH=true node agents/CEO/orchestrate.js
```

## Agent Registry

| # | Agent | Department | Role | Type | Model |
|---|---|---|---|---|---|
| 1 | **CEO** | Executive | Pipeline Orchestrator — coordinates all departments, enforces contracts, handles retries | Code + LLM | — |
| 2 | **MarketDataAnalyst** | DataIntelligence | Fetches real-time market prices from Yahoo Finance & FRED APIs | Code only | — |
| 3 | **MacroDataAnalyst** | DataIntelligence | 12 structured web searches for India & global macro indicators (CPI, GDP, PMI, GST, FII/DII, etc.) | LLM | Haiku |
| 4 | **RealEstateAnalyst** | DataIntelligence | Indian residential & commercial real estate data (Anarock, Knight Frank, JLL, RBI) | LLM | Haiku |
| 4b | **RealEstateSegmentAnalyst** | DataIntelligence | Segmented real estate: ticket-size bands (launch share vs sales share), top-7 cities, NRI vs domestic buyers, office leasing by city/occupier. Weekly fetch, dated history in `output/re-segments-history.json` | LLM | Haiku |
| 4d | **CreditCycleAnalyzer** | Analysis | Pure code: the Lender's Lens (S12) — cycle phase, funding and asset-quality gauges, export-finance tariff read, and a Lend / Selective / Caution stance per sector book with a one-line numeric reason; deterministic narrative + decision rule. Inputs: S5 credit, S11 sectoral growth + FSR quality prints (LeverageAnalyst search #3), LeverageAnalyzer sector reads | Code only | — |
| 4c | **RealEstateSegmentAnalyzer** | Analysis | Pure code: supply/demand balance per band, city ranking, NRI direction (rising/falling/flat) from history, commercial ranking; S8 "Segmented View", Supabase `real_estate_segments`, PDF section, writer context | Code only | — |
| 5 | **RegimeClassifier** | Analysis | Classifies macro regime across 6 dimensions with template-based narratives | Code only | — |
| 6 | **SignalDetector** | Analysis | Produces 7 signal cards with 10-year percentile scoring for capital allocators | LLM | Haiku |
| 7 | **ScenarioPlanner** | Analysis | Builds Base/Bull/Bear probability matrix via deterministic decision tree | Code only | — |
| 8 | **NewsCurator** | Editorial | RSS feeds (Reuters, ET, TechCrunch) + 1 Haiku call to refine headlines | LLM | Haiku |
| 9 | **ExecSummaryWriter** | Editorial | Dense 5-paragraph investment commentary for capital allocators | LLM | Sonnet |
| 10 | **DashboardRenderer** | Production | Assembles all data into the master HTML template via regex slot-filling | Code only | — |
| 11 | **VoiceBroadcaster** | Production | 60-second MP3 audio briefing: Haiku script + OpenAI TTS (onyx voice) | LLM + TTS | Haiku + OpenAI |
| 12 | **Validator** | Production | 22 deterministic checks + 6-layer reliability architecture (quality gate) | Code only | — |
| 13 | **SupabaseWriter** | Infrastructure | Upserts `__MACRO_DATA__` to 7 Supabase tables with merge-duplicates strategy | Code only | — |
| 14 | **GitPublisher** | Infrastructure | Commits & pushes validated dashboard HTML + MP3 to GitHub (with `[skip ci]`) | Code only | — |
| 15 | **ResearchAnalyst** | ConglomeratesTracker | Per-group evidence collection (capex, M&A, financing, leadership, regulatory) for last 30-60 days | LLM + web_search | Haiku |
| 16 | **StrategyAdvisor** | ConglomeratesTracker | Senior-partner synthesis: 7 core scores + 6 overlays + ranking + typology + red flags | LLM | Sonnet |
| 17 | **CriticReviewer** | ConglomeratesTracker | Stress-tests draft, gates publication, runs deterministic + LLM checks | LLM + Code | Sonnet |
| 18 | **Publisher (Conglomerates)** | ConglomeratesTracker | HTML render, root tab shell update, git commit/push | Code only | — |
| 19 | **Voice Assistant** | Interaction (standalone, not a pipeline phase) | Spoken Q&A over the day's published dashboard, driven by a mic button on the page — speech-to-text and text-to-speech run in the browser; a Supabase edge function assembles the full day's data and answers, calling back into Rabbit Hole's own context functions as tools to "go deeper" on a signal or regime by voice | LLM, tool use | Haiku |
| 20 | **MegaTrendCurator** | MegaTrends | Picks today's spotlight from a 46-trend curated bank (BCG/Bain/McKinsey/Goldman Sachs/Blackstone/BlackRock/WEF/IMF/IEA) — pure-code keyword-relevance scoring against today's news, one Haiku call for a one-sentence bridge to today's headline | Code + LLM | Haiku |
| 21 | **ScenarioArchitect** | ScenariosStressTesting | Picks two low-probability/high-impact variables per week (Monday) from a 20-variable curated bank (Eurasia Group, WEF, IMF, BIS/NGFS) — pure-code scoring, one Haiku call to build the resulting 2x2 scenario matrix and flag the week's spotlight quadrant | Code + LLM | Haiku |

**Execution order:** DataIntelligence → Analysis → Editorial → Production → Infrastructure

## ConglomeratesTracker (Monthly)
A separate department running once a month on the 1st. Produces a
strategic-power report on the top 21 Indian conglomerates. Output
publishes to GitHub Pages as a tab on the MacroIntelligence root. See
`agents/ConglomeratesTracker/README.md` for details.

## MegaTrends (Daily)
A standalone department, one agent (MegaTrendCurator), running as part
of the daily pipeline. Tracks a curated bank of global mega trends
(`src/data/mega-trends.json`, 46 entries across consumer/technology/
policy/climate/other, each hand-sourced from a real report) and spotlights
one per day via pure-code relevance scoring against that day's news — no
new secret, reuses the existing `ANTHROPIC_API_KEY` and budget ledger.
Publishes to `output/megatrends/index.html`, its own root tab.

## Scenarios & Stress Testing (Weekly)
A standalone department, one agent (ScenarioArchitect), running as part
of the daily pipeline but only producing (and spending) on Mondays.
Tracks a curated bank of low-probability/high-severe-impact global
variables (`src/data/scenario-variables.json`, 20 entries, each with two
poles and real sourcing from Eurasia Group Top Risks/WEF Global Risks
Report/IMF Article IV/BIS-NGFS climate stress-testing), picks two per
week by relevance to that week's news, and builds a 2x2 combined-outcome
matrix with one quadrant flagged as the week's spotlight. Publishes to
`output/scenarios/index.html`, its own root tab.

```bash
npm run conglomerates:test    # zero-cost pre-flight (14 assertions)
npm run conglomerates:dry-run # full cycle without git push
```

## Cost Estimate

| Agent | Model | Cost/Run |
|---|---|---|
| MarketDataAnalyst | No LLM (Yahoo/FRED APIs) | $0.00 |
| MacroDataAnalyst | Haiku + web_search | ~$0.02-0.04 |
| RealEstateAnalyst | Haiku + web_search | ~$0.01-0.02 |
| RegimeClassifier | No LLM (pure code) | $0.00 |
| SignalDetector | Haiku | ~$0.01-0.02 |
| ScenarioPlanner | No LLM (decision tree) | $0.00 |
| ExecutiveSummaryWriter | Sonnet | ~$0.03-0.05 |
| NewsCurator | RSS feeds + 1 Haiku call | ~$0.001 |
| **Total per run** | | **~$0.07-0.13** |
| **Monthly (30 runs)** | | **~$2.10-$3.90** |
| **Weekend/holiday runs** | Cached data, no fetch | **~$0.03-0.05** |

## Supabase Schema

**Version:** v1.0.0 (2026-03-24)

Tables: `dashboard_runs`, `macro_indicators`, `regime_classification`,
`signal_cards`, `news_feed`, `executive_summary`, `real_estate_summary`

All writes use upsert with `Prefer: resolution=merge-duplicates`.
Re-runs on the same date are idempotent.

## Troubleshooting

| Symptom | Check |
|---|---|
| Pipeline fails at DataIntelligence | Yahoo Finance may be blocking. Check `logs/*.json` for fetch errors. |
| Validation fails | Read the specific rule number in the error log. Most common: missing indicator slugs. |
| Supabase write fails | Verify `SUPABASE_SERVICE_KEY` is the service_role key (not anon). Check RLS policies. |
| Git push fails | Verify `GH_PAT` has repo write scope. Check if branch is protected. |
| LLM returns no JSON | Check Anthropic API status. The `<<<JSON>>>` extraction may need the raw response logged. |
| Cost higher than expected | Check `logs/*.json` for token counts per agent. Sonnet agents are the main cost. |
| "💰 budget cap reached" alert | Not a bug — the monthly cost cap tripped (also emailed if `RESEND_API_KEY`/`ALERT_EMAIL` are set). Raise `MONTHLY_BUDGET_USD` in `src/utils/cost-ledger.js` or wait for next month's reset. A "🚨 run FAILED" alert means something else actually broke. |

Failure logs are uploaded as GitHub Actions artifacts (7-day retention).
