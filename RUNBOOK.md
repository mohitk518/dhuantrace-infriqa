# Operations runbook

Who uses this: whoever is on call for a DhuanTrace node. The ops agent (`lib/opsagent.js`) links every finding to a section here.

## Signals

| Signal | Use | Healthy |
|---|---|---|
| `GET /api/health` | liveness, for load balancers | `200 {"ok":true}` |
| `GET /api/health?deep=1` | readiness, for uptime monitors | `200`; `503` means a critical finding is open |
| `GET /api/ops` | full ops-agent report: SLOs, findings, upstreams, cost, incidents | `overall: "healthy"` |
| `/ops.html` | the same, as a dashboard, refreshes every 15 s | green pill |
| `GET /api/metrics` | Prometheus text format for Grafana Cloud, Prometheus or a Datadog agent | — |
| `GET /api/system` | data-source modes, per-route request metrics, storage, scheduled jobs | `degraded: []` with keys set |
| Structured logs | one JSON object per line (`severity`, `time`, `ref`), Cloud Logging / Vercel logs | no `ERROR` lines |
| `.github/workflows/uptime.yml` | outside check of the live URL every 30 min | green runs |

## Service level objectives

| SLO | Target | Measured from |
|---|---|---|
| API availability | 99.5% of API requests without a 5xx (health probes excluded; judged from 20 requests up) | request metrics per route |
| Read latency | p95 under 3,000 ms on GET routes with at least 5 requests (serverless cold starts included) | last 200 requests per route |
| Outside services | error rate under 20%; fewer than 3 failures in a row (a breach is a warning: every source has a fallback) | `lib/telemetry.js` |
| Gemini budget | warn at 80% of the daily cap | `lib/cost.js` |
| Hourly jobs | ran within the last 2 h, no errors | last job result |

## Self-healing

`POST /api/ops/heal` with header `x-ops-token: $OPS_TOKEN` (16+ characters, set as an environment variable) runs the safe action for each open finding and writes it to the incident log:

| Action | What it does | Safe because |
|---|---|---|
| `refresh_sources` | forgets cached sample fallbacks, so the next request tries the live source | only drops cache; data is fetched again |
| `clear_heavy_cache` | clears statewide computation caches | recomputed on next request |
| `run_jobs` | runs the hourly ledger and federated jobs now | jobs are keyed by hour, so repeats do nothing |

```bash
curl -s https://<host>/api/ops | jq '.overall, .findings[] | {severity, title, evidence}'
curl -s -X POST -H "x-ops-token: $OPS_TOKEN" https://<host>/api/ops/heal | jq
```

## Playbooks

### api-5xx-errors
1. `/api/ops` → which route; Vercel or Cloud Logging → search the `ref` from the error reply.
2. If an outside service is also failing, go to [upstream-down](#upstream-down) first: most 5xx come from there.
3. Run heal (`clear_heavy_cache`). If errors continue, roll back to the previous deployment (Vercel: Deployments → Promote previous; Cloud Run: route traffic to the previous revision).

### slow-responses
1. Check whether it is cold starts (first request after idle) or steady. `/api/metrics` → `dhuantrace_http_p95_ms` by route.
2. Statewide routes (`/api/hotspots`, `/api/corridors`, `/api/priorities`) are cached 10 min; heal clears and recomputes them.
3. If an outside service is slow (`upstream-slow:*`), the app already retries with back-off and falls back; nothing to do but watch.

### upstream-down
1. `/api/ops` → `upstreams` and `recent_upstream_failures` show which service and the error (keys are redacted).
2. The app keeps serving: the last live result is kept for 6 h, then labelled sample data. Users see "sample" on the page.
3. CPCB down: set `WAQI_TOKEN` for the automatic backup. FIRMS down: nothing to do; NASA usually recovers within hours.
4. After the service recovers, heal (`refresh_sources`) to stop waiting for the 2-minute fallback cache.

### missing-keys
A source is on sample data because its key is not set. Add `FIRMS_MAP_KEY`, `DATA_GOV_API_KEY` or `GEMINI_API_KEY` as environment variables (never in git), then redeploy. This is not an outage.

### cost-cap
1. `/api/cost` → `by_purpose` shows which feature spent the calls.
2. If it is a spike from one address, the rate limits already slow it; if it is real use, raise `GEMINI_DAILY_CAP` after checking COST.md.
3. Past the cap users still get template alerts and answers, so the service stays up.

### memory
Heal (`clear_heavy_cache`). If memory keeps growing across hours, restart the instance and open an issue with `/api/ops` output.

### storage
The data folder is not writable. On Vercel this means `/tmp` is unavailable; on Cloud Run check `GCS_BUCKET` and the service account. Reads keep working; new reports are not saved.

### hourly-jobs
Run heal (`run_jobs`) and read the returned errors. On Cloud Run, check that Cloud Scheduler sends `x-job-token`. On Vercel, jobs run when an instance is warm; for a strict schedule use Cloud Run + Scheduler.

### security-config
`OPS_TOKEN` and `JOB_TOKEN` must be 16+ random characters (`openssl rand -hex 24`). Set them as environment variables, never in code. Rotate by changing the variable and redeploying.

## Incident checklist

1. Note the time (IST) and `/api/ops` output.
2. Follow the playbook above.
3. If users saw wrong data, say so on the page and in the alert log; never delete saved alerts.
4. Afterwards: add a test that would have caught it.
