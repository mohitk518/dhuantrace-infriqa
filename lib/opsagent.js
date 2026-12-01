// Ops agent (Infriqa Phase 2: Operate). A small observe -> diagnose -> act -> report loop that runs
// inside the app. It is rule based on purpose: every finding comes from a measured number, names the
// check that fired, and links the runbook section (RUNBOOK.md) that says what a person should do.
//
// observe(): gathers the live signals (request metrics, upstream telemetry, data-source modes, cost meter,
//            scheduled jobs, memory, storage, security settings).
// diagnose(): turns signals into findings with severity (critical / warning / info) and SLO status.
// heal():     runs only SAFE, idempotent actions for findings that have one (drop a stale source cache so
//             it is fetched again, clear the heavy-computation cache, run the hourly jobs now). Protected by
//             OPS_TOKEN. Every action is written to the incident log.
const HOUR = 3600e3;

// Service level objectives (also documented in RUNBOOK.md)
const SLO = {
  availability: 0.995, // share of API requests that do not end in a 5xx
  min_requests_for_availability: 20, // fewer requests than this is too small a sample to judge
  p95_read_ms: 3000, // 95th percentile latency for GET API routes (cold serverless starts included)
  upstream_error_rate: 0.2, // per outside service
  max_consecutive_upstream_failures: 3,
  gemini_cap_warn_pct: 80,
  memory_warn_mb: 450,
  jobs_stale_h: 2,
};

const incidents = []; // newest first, max 100
function logIncident(kind, detail) {
  incidents.unshift({ at: Date.now(), kind, ...detail });
  if (incidents.length > 100) incidents.pop();
}

function observe(ctx) {
  return {
    at: Date.now(),
    requests: ctx.requests(), // guard.metrics()
    upstreams: ctx.upstreams(), // telemetry.snapshot()
    sources: ctx.sources(), // src.status + gemini
    cost: ctx.cost(), // cost.summary()
    jobs: ctx.jobs(), // last hourly job result
    memory_mb: Math.round(process.memoryUsage().rss / 1e6),
    data_dir_writable: ctx.writable(),
    demo_mode: process.env.DEMO_MODE === '1',
    security: {
      ops_token_set: String(process.env.OPS_TOKEN || '').length >= 16,
      job_token_ok: !process.env.JOB_TOKEN || String(process.env.JOB_TOKEN).length >= 16,
      keys: { FIRMS_MAP_KEY: !!process.env.FIRMS_MAP_KEY, DATA_GOV_API_KEY: !!process.env.DATA_GOV_API_KEY, GEMINI_API_KEY: !!process.env.GEMINI_API_KEY },
    },
  };
}

function sloStatus(obs) {
  let total = 0, e5 = 0;
  const slowReads = [];
  for (const [route, r] of Object.entries(obs.requests || {})) {
    if (!route.includes('/api/') || route.includes('/api/health')) continue; // the readiness probe's own 503 is not an outage
    total += r.count; e5 += r.errors_5xx;
    if (route.startsWith('GET ') && r.p95_ms != null && r.p95_ms > SLO.p95_read_ms && r.count >= 5) slowReads.push({ route, p95_ms: r.p95_ms });
  }
  const availability = total ? +(1 - e5 / total).toFixed(4) : null;
  return {
    availability: { target: SLO.availability, measured: availability, requests: total, errors_5xx: e5, met: availability == null ? null : availability >= SLO.availability },
    latency: { target_p95_read_ms: SLO.p95_read_ms, slow_routes: slowReads, met: slowReads.length === 0 },
    freshness: { live_sources: Object.entries(obs.sources || {}).filter(([, v]) => v && v.mode === 'live').map(([k]) => k), sample_sources: Object.entries(obs.sources || {}).filter(([, v]) => v && v.mode && v.mode !== 'live').map(([k]) => k) },
    note: 'Measured since this instance started (in-memory). On serverless each instance keeps its own numbers.',
  };
}

const SOURCE_HOST = { fires: 'firms.modaps.eosdis.nasa.gov', stations: 'api.data.gov.in', wind: 'api.open-meteo.com', forecast: 'air-quality-api.open-meteo.com', gemini: 'generativelanguage.googleapis.com' };

function diagnose(obs) {
  const f = [];
  const add = (severity, id, title, evidence, runbook, action) => f.push({ severity, id, title, evidence, runbook: `RUNBOOK.md#${runbook}`, action: action || null });
  const slo = sloStatus(obs);

  if (slo.availability.met === false && slo.availability.requests >= SLO.min_requests_for_availability) add('critical', 'slo-availability', 'API availability below target', `${(slo.availability.measured * 100).toFixed(2)}% < ${SLO.availability * 100}% (${slo.availability.errors_5xx} of ${slo.availability.requests} requests failed)`, 'api-5xx-errors', 'clear_heavy_cache');
  for (const s of slo.latency.slow_routes) add('warning', `slo-latency:${s.route}`, `Slow route ${s.route}`, `p95 ${s.p95_ms} ms > ${SLO.p95_read_ms} ms`, 'slow-responses', 'clear_heavy_cache');

  for (const u of obs.upstreams || []) {
    // Every outside source has a fallback (last live copy, then labelled sample data), so a failing upstream
    // degrades the data but does not take the app down: warning, not critical.
    if (u.consecutive_failures >= SLO.max_consecutive_upstream_failures) add('warning', `upstream-down:${u.host}`, `${u.name} is failing (app serves fallback data)`, `${u.consecutive_failures} failures in a row; last error: ${u.last_error}`, 'upstream-down', 'refresh_sources');
    else if (u.calls >= 5 && u.error_rate > SLO.upstream_error_rate) add('warning', `upstream-errors:${u.host}`, `${u.name} error rate high`, `${Math.round(u.error_rate * 100)}% of ${u.calls} calls failed`, 'upstream-down');
    if (u.p95_ms != null && u.calls >= 5 && u.p95_ms > 10000) add('warning', `upstream-slow:${u.host}`, `${u.name} is slow`, `p95 ${u.p95_ms} ms`, 'slow-responses');
  }

  for (const [name, s] of Object.entries(obs.sources || {})) {
    if (!s || !s.mode || s.mode === 'live') continue;
    const keyless = /Add |not set|not connected|Demo mode/i.test(s.note || '');
    add(keyless || obs.demo_mode ? 'info' : 'warning', `source-sample:${name}`, `${name} is on sample data`, s.note || s.mode, keyless ? 'missing-keys' : 'upstream-down', keyless ? null : 'refresh_sources');
  }

  const g = obs.cost && obs.cost.gemini;
  if (g) {
    if (g.cap_used_pct >= 100) add('warning', 'cost-cap-reached', 'Gemini daily budget cap reached', `${g.today.calls}/${g.daily_cap} calls today; ${g.today.blocked} requests answered by templates instead`, 'cost-cap');
    else if (g.cap_used_pct >= SLO.gemini_cap_warn_pct) add('warning', 'cost-cap-near', 'Gemini daily budget nearly used', `${g.cap_used_pct}% of ${g.daily_cap} calls`, 'cost-cap');
  }
  const c = obs.cost && obs.cost.data_cache;
  if (c && c.hits + c.misses >= 50 && c.hit_rate < 0.3) add('info', 'cost-cache-low', 'Low data-cache hit rate', `${Math.round(c.hit_rate * 100)}% of ${c.hits + c.misses} lookups`, 'cost-cap');

  if (obs.memory_mb > SLO.memory_warn_mb) add('warning', 'memory-high', 'Memory use high', `${obs.memory_mb} MB RSS`, 'memory', 'clear_heavy_cache');
  if (!obs.data_dir_writable) add('warning', 'storage-readonly', 'Data folder not writable', 'Reports and the forecast ledger cannot be saved', 'storage');

  const j = obs.jobs;
  if (j && j.errors && j.errors.length) add('warning', 'jobs-errors', 'Hourly jobs reported errors', j.errors.join('; ').slice(0, 200), 'hourly-jobs', 'run_jobs');
  if (j && Date.now() - j.at > SLO.jobs_stale_h * HOUR) add('warning', 'jobs-stale', 'Hourly jobs have not run recently', `last run ${Math.round((Date.now() - j.at) / 60e3)} min ago`, 'hourly-jobs', 'run_jobs');

  if (!obs.security.job_token_ok) add('critical', 'sec-job-token', 'JOB_TOKEN is too short', 'Use 16+ random characters', 'security-config');
  if (!obs.security.ops_token_set) add('info', 'sec-ops-token', 'OPS_TOKEN not set', 'Self-healing actions are disabled until OPS_TOKEN (16+ characters) is set', 'security-config');

  const rank = { critical: 0, warning: 1, info: 2 };
  f.sort((a, b) => rank[a.severity] - rank[b.severity]);
  const overall = f.some((x) => x.severity === 'critical') ? 'critical' : f.some((x) => x.severity === 'warning') ? 'degraded' : 'healthy';
  return { overall, findings: f, slo, counts: { critical: f.filter((x) => x.severity === 'critical').length, warning: f.filter((x) => x.severity === 'warning').length, info: f.filter((x) => x.severity === 'info').length } };
}

// Safe actions only. ctx supplies the hooks so the agent never reaches into other modules directly.
async function heal(ctx, findings) {
  const wanted = [...new Set(findings.map((x) => x.action).filter(Boolean))];
  const done = [];
  for (const action of wanted) {
    try {
      if (action === 'refresh_sources') {
        const n = ctx.dropSampleCaches();
        done.push({ action, ok: true, detail: `dropped ${n} cached sample results; next request fetches live data again` });
      } else if (action === 'clear_heavy_cache') {
        ctx.clearHeavy();
        done.push({ action, ok: true, detail: 'cleared statewide computation cache' });
      } else if (action === 'run_jobs') {
        const r = await ctx.runJobs();
        done.push({ action, ok: !(r.errors && r.errors.length), detail: `hourly jobs ran; errors: ${(r.errors || []).length}` });
      }
    } catch (e) { done.push({ action, ok: false, detail: e.message }); }
  }
  logIncident('heal', { actions: done, findings: findings.filter((x) => x.action).map((x) => x.id) });
  return done;
}

function run(ctx) {
  const obs = observe(ctx);
  const d = diagnose(obs);
  if (d.overall !== 'healthy') {
    const last = incidents.find((i) => i.kind === 'diagnosis');
    const sig = d.findings.filter((x) => x.severity !== 'info').map((x) => x.id).join(',');
    if (!last || last.signature !== sig) logIncident('diagnosis', { overall: d.overall, signature: sig, top: d.findings[0] && d.findings[0].title });
  }
  return { ...d, observed_at: obs.at, memory_mb: obs.memory_mb, security: obs.security };
}

module.exports = { observe, diagnose, heal, run, sloStatus, incidents, logIncident, SLO, SOURCE_HOST };
