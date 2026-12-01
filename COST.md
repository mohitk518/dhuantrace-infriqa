# Cost model and cost controls

All numbers here are **Estimated** unless marked Measured. The live, measured counts for a running instance are on `/ops.html` and `GET /api/cost`.

## What DhuanTrace pays for today

| Item | Plan | Bill |
|---|---|---|
| Hosting | Vercel Hobby (serverless function + static files) | 0 |
| NASA FIRMS fire data | free MAP_KEY | 0 |
| CPCB AQI via data.gov.in | free API key | 0 |
| Open-Meteo wind and CAMS air-quality forecast | free, no key | 0 |
| NASA GIBS satellite imagery | free, no key | 0 |
| Google Gemini | free tier (AI Studio key) | 0 |

So the bill for the hackathon deployment is **0**. The controls below exist so that it stays near 0 if usage grows or someone abuses the open endpoints.

## Controls built in

1. **Gemini daily budget cap** (`lib/cost.js`). Every Gemini call first asks `allowGemini()`. Past `GEMINI_DAILY_CAP` calls in an IST day (default 400), Gemini is not called; the page gets the built-in template alert or answer and says why ("Gemini daily budget reached"). Tested in `test/ops.test.js`.
2. **Token metering.** Every Gemini reply's `usageMetadata` (prompt, output and thinking tokens) is counted per day and per purpose (photo, alert, copilot, plume), so the cost of each feature is visible.
3. **Caching of outside data** (`lib/sources.js`). Fires, stations, wind and forecasts are cached with a TTL per source, and simultaneous requests share one outside call. The hit rate is measured and shown; each hit is an outside call saved.
4. **Rate limits on every write** (`lib/guard.js`): photo reports 10/min, alerts and questions 12/min per address. This caps how fast one address can spend Gemini calls.
5. **Facts, not documents, in prompts.** Prompts carry a small JSON of computed facts instead of long context, which keeps input tokens low.
6. **Cheapest capable model first.** Flash models only, with the last model that worked tried first, so failed calls are not repeated across models.

## If we moved to paid tiers (Estimated)

Price assumptions are set by environment variables so they can be updated without a code change: `GEMINI_PRICE_IN_PER_M` (default 0.30 USD per million input tokens) and `GEMINI_PRICE_OUT_PER_M` (default 2.50 USD per million output tokens). **These defaults are assumptions for planning, not a quote; check the current Gemini price list before relying on them.** Set `GEMINI_PAID=1` to show the estimate as the bill.

| Scenario | Assumption | Gemini per month (Estimated) |
|---|---|---|
| Pilot district | 50 calls/day, ~1,500 input + ~400 output tokens each | about 50 × 30 × (1,500 × 0.30 + 400 × 2.50) / 1e6 ≈ **$2.2** |
| Worst case at the cap | 400 calls/day, same sizes | ≈ **$17.4** (shown live as `worst_case_month_usd_at_cap`) |

The worst case is bounded by the cap, which is the point of the cap.

## Scaling costs (Estimated)

- One region pack per state node (see SCALING.md). Each node is independent, so cost grows linearly with states, not with users.
- Most traffic is reads that hit the cache. At the measured load-test numbers in README.md, one small instance serves a state.
- If saved data must survive restarts at scale, use Cloud Run + Cloud Storage (documented in README.md) or a managed database; at the current data size (a few MB of JSON) storage cost is negligible.

## What we do not claim

- No measured monthly bill from paid tiers exists yet; everything has run on free tiers.
- Per-instance counters reset when a serverless instance is recycled, so `/api/cost` shows that instance's view, not a global total.
