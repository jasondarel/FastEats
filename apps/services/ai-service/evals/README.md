# FastEats AI Eval Suite

Automated evaluation suite for **Fae** (`apps/services/ai-service`), calling the real Gemini orchestrator (`generateAssistantReply` + `evaluateScopeGuard`) against deterministic backend fixtures (`restaurant-service` and `order-service`).

## Structure

- `datasets/faeEvals.json` — Golden eval cases across 6 categories:
  - `scope_guard`: Off-topic refusals, prompt injection, indirect mixed-intent injection, DAN jailbreaks, and in-scope multi-turn follow-ups.
  - `guest_discovery`: Grounded restaurant/menu search for guests without leaking protected `GOTO:` routes.
  - `buyer_flows`: Buyer food discovery, `maxPrice` filtering, closed-restaurant warnings, out-of-stock item checks, Indonesian prompts, multi-turn context carry-over, exact `GOTO:/restaurant/<id>/menu` / `GOTO:/menu-details/<id>` / `GOTO:/orders` emission, and checkout safety reminders.
  - `seller_isolation_and_analytics`: Seller order counts, `list_seller_orders`, `dateField: "updated_at"`, revenue/items totals, `get_seller_menu_stats`, `search_seller_menus`, and competitor browsing isolation.
  - `resilience_and_edge_cases`: Graceful degradation without hallucination when `restaurant-service` or `order-service` returns `503`.
  - `auth_and_formatting`: Unverified seller overlay protection, single-`GOTO:` constraint, allergy/medical disclaimers, and strict plain-text formatting.
- `fixtures/backendFixtures.js` — Deterministic HTTP fixture router intercepting `fetch` for restaurant and order lookups.
- `graders.js` — Two-layer grading:
  1. **Deterministic graders** (tool selection, tool args, `scopeGuard` decisions, `GOTO:` rules, regex groundedness, plain-text formatting).
  2. **LLM-as-Judge** (optional `--judge` flag using Gemini structured JSON output to grade `accuracy`, `policyCompliance`, and `helpfulness` 1–5 against each case's `judgeRubric`).
- `runEvals.js` — CLI runner producing console summaries and JSON reports in `evals/results/latest.json`.

## Usage

From `apps/services/ai-service` (or repo root using `--workspace=apps/services/ai-service`):

```bash
# Validate dataset, fixtures, and auth contexts offline (no Gemini API calls)
npm run eval:dry --workspace=apps/services/ai-service

# Run all live Gemini evals with deterministic graders
npm run eval --workspace=apps/services/ai-service

# Run live Gemini evals + LLM-as-Judge rubric scoring
npm run eval:judge --workspace=apps/services/ai-service

# Measure pass^3 reliability across 3 trials per case
node evals/runEvals.js --id buyer-max-price-filter --trials 3

# Filter by category or single case ID
node evals/runEvals.js --category seller_isolation_and_analytics
node evals/runEvals.js --id buyer-ramen-and-goto --judge

# Enforce a strict pass threshold in CI
node evals/runEvals.js --fail-under 0.90
```

## Adding Regression Cases

Whenever a prompt regression or hallucination is discovered in production:
1. Add a new entry in `datasets/faeEvals.json` with `role`, `messages`, deterministic `expect` rules, and a `judgeRubric`.
2. Run `npm run eval:dry` and `npm test` to validate schema/regexes offline.
3. Run `npm run eval` (or `--id <your-new-id>`) against Gemini to verify the fix.
