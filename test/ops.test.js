// Infriqa Phase 2 (Operate): telemetry, cost guard, ops agent and the ops endpoints.
// Unit checks run in this process; endpoint checks start the real server on sample data.
const { spawn } = require('child_process');
const os = require('os'), path = require('path');
const assert = (c, m) => { if (!c) { console.error('FAIL:', m); process.exitCode = 1; } else console.log('ok  ', m); };

(async () => {
  // ---------- telemetry ----------
  const telemetry = require('../lib/telemetry');
  const realFetch = global.fetch;
  global.fetch = async (url) => {
    if (String(url).includes('bad.example')) throw Object.assign(new Error('connect refused'), { name: 'TypeError' });
    if (String(url).includes('500.example')) return { ok: false, status: 500 };
    return { ok: true, status: 200 };
  };
  await telemetry.tfetch('https://good.example/a');
  await telemetry.tfetch('https://500.example/a');
  for (let i = 0; i < 3; i++) await telemetry.tfetch('https://bad.example/x?api_key=SECRET123&key=SECRET456').catch(() => {});
  const snap = telemetry.snapshot();
  const bad = snap.find((h) => h.host === 'bad.example'), five = snap.find((h) => h.host === '500.example');
  assert(bad && bad.calls === 3 && bad.failed === 3 && bad.consecutive_failures === 3, 'telemetry counts failures and consecutive failures per host');
  assert(five && five.failed === 1 && /HTTP 500/.test(five.last_error), 'telemetry counts HTTP errors');
  assert(!JSON.stringify(telemetry.recentFailures()).includes('SECRET'), 'keys are never stored in telemetry');
  assert(telemetry.redact('https://x/api/area/csv/MYKEY/VIIRS') === 'https://x/api/area/csv/***/VIIRS', 'FIRMS map key in the path is redacted');
  global.fetch = realFetch;

  // ---------- cost guard ----------
  process.env.GEMINI_DAILY_CAP = '3';
  const cost = require('../lib/cost');
  cost._reset();
  let allowed = 0;
  for (let i = 0; i < 5; i++) if (cost.allowGemini('alert')) { allowed++; cost.recordGemini('alert', { promptTokenCount: 1000, candidatesTokenCount: 200 }); }
  const cs = cost.summary();
  assert(allowed === 3 && cs.gemini.today.blocked === 2, 'daily cap lets 3 calls through and blocks the rest');
  assert(cs.gemini.today.tokens_in === 3000 && cs.gemini.today.tokens_out === 600, 'tokens counted from usageMetadata');
  assert(cs.gemini.est_month_usd_billed === 0 && cs.gemini.est_month_usd_if_paid > 0, 'free tier bills 0; paid-tier estimate shown');
  assert(/Estimated/.test(cs.label), 'cost numbers are labelled Estimated');
  cost.cacheHit(); cost.cacheHit(); cost.cacheMiss();
  assert(cost.summary().data_cache.hit_rate === 0.667, 'data cache hit rate computed');
  delete process.env.GEMINI_DAILY_CAP; cost._reset();

  // Gemini refuses politely once the cap is hit, so callers fall back to templates
  process.env.GEMINI_DAILY_CAP = '1'; process.env.GEMINI_API_KEY = 'test';
  const gem = require('../lib/gemini');
  cost.recordGemini('alert', {});
  let err = null;
  try { await gem.askCopilot({}, 'q', 'en'); } catch (e) { err = e; }
  assert(err && /budget cap/.test(err.message) && /budget/.test(gem.geminiReason(err).en), 'Gemini call refused past the cap, with a clear reason');
  delete process.env.GEMINI_DAILY_CAP; delete process.env.GEMINI_API_KEY; cost._reset();

  // ---------- ops agent ----------
  const agent = require('../lib/opsagent');
  const base = { at: Date.now(), requests: {}, upstreams: [], sources: {}, cost: cost.summary(), jobs: null, memory_mb: 100, data_dir_writable: true, demo_mode: false, security: { ops_token_set: true, job_token_ok: true, keys: {} } };
  assert(agent.diagnose(base).overall === 'healthy', 'clean signals diagnose as healthy');
  const sick = { ...base,
    requests: { 'GET /api/analyze': { count: 100, errors_5xx: 5, p95_ms: 4200, errors_4xx: 0, rate_limited: 0 }, 'GET /api/health': { count: 50, errors_5xx: 50, p95_ms: 5, errors_4xx: 0, rate_limited: 0 } },
    upstreams: [{ host: 'api.data.gov.in', name: 'CPCB', calls: 6, failed: 6, error_rate: 1, consecutive_failures: 6, p95_ms: 900, last_error: 'HTTP 502' }],
    sources: { stations: { mode: 'sample', note: 'CPCB API failed: HTTP 502' } } };
  const d = agent.diagnose(sick);
  assert(d.overall === 'critical', '5% API errors diagnose as critical');
  const up = d.findings.find((f) => f.id === 'upstream-down:api.data.gov.in');
  assert(up && up.severity === 'warning', 'a failing upstream with fallback is a warning, not critical');
  const few = agent.diagnose({ ...base, requests: { 'GET /api/x': { count: 5, errors_5xx: 1, p95_ms: 10, errors_4xx: 0, rate_limited: 0 } } });
  assert(!few.findings.some((f) => f.id === 'slo-availability'), 'availability not judged on fewer than 20 requests');
  assert(d.slo.availability.met === false && d.slo.availability.measured === 0.95, 'availability SLO measured at 95% (health probe excluded)');
  assert(d.findings.some((f) => f.id === 'upstream-down:api.data.gov.in' && f.action === 'refresh_sources'), 'down upstream gets the refresh action');
  assert(d.findings.some((f) => f.id.startsWith('slo-latency')), 'slow route found against the p95 SLO');
  assert(d.findings.every((f) => /^RUNBOOK\.md#/.test(f.runbook) && f.evidence), 'every finding has evidence and a runbook link');
  const keyless = agent.diagnose({ ...base, sources: { fires: { mode: 'sample', note: 'Add FIRMS_MAP_KEY for live NASA fire data' } } });
  assert(keyless.overall === 'healthy' && keyless.findings[0].severity === 'info', 'missing key is info, not an outage');
  let calls = [];
  const acts = await agent.heal({ dropSampleCaches: () => { calls.push('drop'); return 2; }, clearHeavy: () => calls.push('clear'), runJobs: async () => ({ errors: [] }) }, d.findings);
  assert(calls.includes('drop') && calls.includes('clear') && acts.every((a) => a.ok), 'heal runs only the safe actions and reports them');
  assert(agent.incidents[0].kind === 'heal', 'heal is written to the incident log');

  // ---------- endpoints on the real server ----------
  const PORT = 19000 + Math.floor(Math.random() * 1000);
  const OPS = 'ops-token-abcdefghijklmnop';
  const env = { ...process.env, PORT: String(PORT), DEMO_MODE: '1', DATA_DIR: path.join(os.tmpdir(), `dt-ops-${Date.now()}`), GEMINI_API_KEY: '', FIRMS_MAP_KEY: '', DATA_GOV_API_KEY: '', WAQI_TOKEN: '', GCS_BUCKET: '', OPS_TOKEN: OPS };
  const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const url = `http://127.0.0.1:${PORT}`;
  try {
    for (let i = 0; i < 50; i++) { try { await fetch(url + '/api/health'); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
    const ops = await (await fetch(url + '/api/ops')).json();
    assert(['healthy', 'degraded', 'critical'].includes(ops.overall) && ops.slo && ops.cost && Array.isArray(ops.upstreams), '/api/ops returns status, SLOs, cost and upstreams');
    const deep = await fetch(url + '/api/health?deep=1');
    assert(deep.status === 200 && (await deep.json()).status, 'deep health answers on sample data (sample data is not an outage)');
    await fetch(url + '/api/status');
    const m = await (await fetch(url + '/api/metrics')).text();
    assert(/# TYPE dhuantrace_http_requests_total counter/.test(m) && /dhuantrace_source_live\{source="fires"\} 0/.test(m), 'Prometheus metrics exposed');
    const no = await fetch(url + '/api/ops/heal', { method: 'POST' });
    assert(no.status === 403, 'heal without token is refused');
    const wrong = await fetch(url + '/api/ops/heal', { method: 'POST', headers: { 'x-ops-token': 'x'.repeat(OPS.length) } });
    assert(wrong.status === 403, 'heal with a wrong token is refused');
    const yes = await fetch(url + '/api/ops/heal', { method: 'POST', headers: { 'x-ops-token': OPS } });
    const yb = await yes.json();
    assert(yes.status === 200 && yb.before && yb.after && Array.isArray(yb.actions), 'heal with the token runs');
    const c = await (await fetch(url + '/api/cost')).json();
    assert(c.gemini && c.gemini.daily_cap > 0, '/api/cost answers');
    const page = await fetch(url + '/ops.html');
    assert(page.status === 200 && /Operations/.test(await page.text()) && /max-age=31536000/.test(page.headers.get('strict-transport-security') || ''), 'ops dashboard served with HSTS');
  } catch (e) { assert(false, 'endpoint checks threw: ' + e.message); }
  finally { srv.kill(); }
})();
