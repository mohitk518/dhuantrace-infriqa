# DhuanTrace architecture

Written for the **Infriqa Challenge, Phase 2 (Design · Build · Operate)**. It covers the application, the AI and agent workflows, the data design, the cloud setup, cost, security and how the system is operated. Each claim points at the file that implements it.

## 1. System at a glance

```mermaid
flowchart LR
  subgraph Users
    C[Citizen phone<br/>PWA, Hindi + 7 languages]
    O[District official]
    OPS[Operator]
  end
  subgraph App["DhuanTrace node (Node.js 22, zero dependencies)"]
    G[guard.js<br/>headers, rate limits, metrics]
    API[app.js<br/>JSON API, 39 operations]
    ENG[engine.js<br/>trajectories + attribution]
    AI[gemini.js<br/>photo, alert, copilot, plume]
    TR[trust.js + exif.js<br/>fake-photo checks]
    FED[federated.js / fednet.js<br/>shared bias model]
    TEL[telemetry.js<br/>outside-call tracing]
    COST[cost.js<br/>budget cap + meter]
    AG[opsagent.js<br/>observe → diagnose → act]
  end
  subgraph Outside["Outside services (all free tier)"]
    F[NASA FIRMS]
    P[CPCB via data.gov.in<br/>WAQI backup]
    W[Open-Meteo wind + CAMS]
    GI[NASA GIBS imagery]
    GM[Google Gemini]
  end
  ST[(Data folder<br/>JSON files · /tmp on Vercel<br/>Cloud Storage on Cloud Run)]
  C --> G --> API
  O --> G
  OPS -->|/ops.html, /api/ops, /api/metrics| G
  API --> ENG --> W
  API --> AI --> GM
  API --> TR
  API --> FED
  ENG --> F & P
  AI -. guarded by .-> COST
  F & P & W & GI & GM -. traced by .-> TEL
  AG --> TEL & COST & G
  API --> ST
```

| Layer | What | Where |
|---|---|---|
| Edge | Security headers (CSP, HSTS, nosniff, frame), CORS for open data, token-bucket rate limits per address and route, request metrics | `lib/guard.js` |
| API | 39 JSON operations, documented in OpenAPI 3.1 and checked by a test | `app.js`, `lib/openapi.js`, `test/openapi.test.js` |
| Science | Fire clustering, 36 h back-trajectories on the hourly wind grid (RK2), district attribution, corrected AQI forecast with range | `lib/engine.js`, `lib/hotspots.js`, `lib/corridors.js` |
| AI | Gemini reads citizen photos, drafts alerts in 8 languages from computed facts only, answers questions, checks smoke direction on satellite images | `lib/gemini.js`, `lib/satevidence.js` |
| Learning | Federated bias-correction model: cities share weights, never rows; HMAC-signed protocol between node processes | `lib/federated.js`, `lib/fednet.js` |
| Data | Cached outside sources with live → last-good → labelled-sample fallback; JSON files for reports, alerts, ledger | `lib/sources.js`, `lib/datastore.js`, `lib/gcs.js` |
| Operate | Upstream telemetry, cost meter and budget cap, ops agent with SLOs and safe self-healing, Prometheus metrics, ops dashboard | `lib/telemetry.js`, `lib/cost.js`, `lib/opsagent.js`, `static/ops.html` |

## 2. AI and agent workflows

DhuanTrace uses Gemini where judgement on unstructured input is needed, and plain code where a number must be exact. Gemini never produces a number the app shows as fact.

```mermaid
sequenceDiagram
  participant U as Citizen
  participant A as API
  participant T as Trust checks
  participant G as Gemini
  participant E as Engine
  U->>A: smoke photo + location
  A->>T: EXIF time/GPS, SHA-256 + perceptual-hash duplicates
  A->>G: photo + nearby satellite fires (budget-guarded)
  G-->>A: JSON {source_type, smoke_density, authenticity...}
  A->>A: validate every field, drop anything unexpected
  A->>T: trust score (EXIF, duplicates, Gemini authenticity, satellite support)
  alt trust ≥ 0.25
    A->>E: add as an evening fire the satellite missed
  else
    A-->>U: kept out of the forecast, reason shown
  end
```

| Workflow | Input → processing → model → validation | Fallback |
|---|---|---|
| Photo reading | photo + context → Gemini vision → JSON schema check → trust score | Report saved, marked unverified |
| Alert drafting | computed facts only → Gemini → JSON check (to, cc, subject, body) | Template alert in English or Hindi |
| Copilot Q&A | facts + question → Gemini (≤ 90 words, "never invent data") | Template answer from the same facts |
| Plume check | NASA GIBS true-colour image + model wind bearing → Gemini vision | "Not checked" with the reason |
| **Ops agent** | request metrics, upstream telemetry, source modes, cost, jobs → rules with thresholds (SLOs) → findings with evidence and runbook link → safe actions | Read-only report if `OPS_TOKEN` is not set |

The ops agent (`lib/opsagent.js`) is deliberately rule-based: an operations decision must be explainable and repeatable, so every finding names the measured number that triggered it. It can only take idempotent actions (drop cached sample fallbacks so the live source is tried again, clear the computation cache, run the hourly jobs). It cannot change configuration, delete data or call outside services on its own.

## 3. Data design

| Data | Store | Retention | Personal data |
|---|---|---|---|
| Satellite fires, station AQI, wind, CAMS | in-memory cache, TTL per source; last live copy kept 6 h | cache only | none |
| Citizen reports (photo, location, trust) | `data/reports.json` | latest 300 | photo + location. The browser re-encodes the photo, so the stored image carries no EXIF; only capture time and GPS are kept as trust fields (see SECURITY.md) |
| Saved alerts and their status | `data/alerts.json` | latest 500 | none |
| Forecast ledger (written before, scored after) | `data/ledger.json` | latest 20,000 entries | none |
| Federated samples and model weights | `data/` (federated store) | rolling | none (aggregates) |

There is no RAG over documents: the "retrieval" step is retrieving live measurements (fires, stations, wind) and passing only those computed facts to Gemini. This is the grounding that keeps the alert text honest.

## 4. Cloud architecture and deployment

| Target | How | State |
|---|---|---|
| **Vercel (this deployment)** | `app.js` exported as one serverless function (`vercel.json`, 60 s max), static files from `static/` | `/tmp` per instance: saved data is temporary; metrics are per instance |
| Google Cloud Run (documented path) | `Dockerfile` (non-root `node` user), Cloud Storage for saved data, Cloud Scheduler calls `POST /api/jobs/hourly` with `JOB_TOKEN` | survives restarts |
| Laptop / venue | `npm start` or `DEMO_MODE=1` for offline demo | local folder |

CI (`.github/workflows/ci.yml`) runs every test on Node 22 and 24, builds the container and checks that it answers, and scans for committed secrets. A scheduled workflow (`.github/workflows/uptime.yml`) checks the live deployment every 30 minutes from outside.

## 5. Cost

See [COST.md](COST.md). In short: every outside service is on a free tier, Gemini calls are capped per day (`GEMINI_DAILY_CAP`) and fall back to templates past the cap, and outside data is cached so most page loads make no outside call. The live numbers are on `/ops.html` and `/api/cost`.

## 6. Security

See [SECURITY.md](SECURITY.md) for the threat model. Phase 2 added: HSTS and COOP headers, constant-time token checks shared by the job and ops endpoints, a rate limit on self-healing, redaction of API keys in every stored error, a cost cap that also limits abuse, and secret scanning in CI.

## 7. Operate

See [RUNBOOK.md](RUNBOOK.md). Signals: `/api/health` (liveness), `/api/health?deep=1` (readiness, 503 on a critical finding), `/api/ops` (agent report), `/api/metrics` (Prometheus), `/ops.html` (dashboard).
