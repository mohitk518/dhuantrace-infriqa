// Upstream telemetry: every call to an outside service (NASA FIRMS, CPCB, Open-Meteo, NASA GIBS, Gemini)
// goes through tfetch(), which records calls, failures and latency per host. The ops dashboard, the
// Prometheus endpoint and the ops agent read these numbers. Added for the Infriqa Phase 2 (Operate).
const MAX_SAMPLES = 200;
const hosts = new Map();
const recent = []; // last 50 failures, newest first

const NAMES = {
  'firms.modaps.eosdis.nasa.gov': 'NASA FIRMS',
  'api.data.gov.in': 'CPCB (data.gov.in)',
  'api.open-meteo.com': 'Open-Meteo wind',
  'air-quality-api.open-meteo.com': 'CAMS forecast (Open-Meteo)',
  'gibs.earthdata.nasa.gov': 'NASA GIBS imagery',
  'generativelanguage.googleapis.com': 'Google Gemini',
  'api.waqi.info': 'WAQI backup',
};

function entry(host) {
  let h = hosts.get(host);
  if (!h) { h = { host, name: NAMES[host] || host, calls: 0, ok: 0, failed: 0, ms: [], last_ok: null, last_error: null, last_error_at: null, consecutive_failures: 0 }; hosts.set(host, h); }
  return h;
}

function hostOf(url) { try { return new URL(String(url)).host; } catch { return 'unknown'; } }

// Strips keys and tokens from a URL or message before it is stored or shown
function redact(s) {
  return String(s || '').replace(/([?&](?:key|api[-_]?key|token|map_key|MAP_KEY)=)[^&\s]+/gi, '$1***').replace(/\/api\/area\/csv\/[^/]+/i, '/api/area/csv/***');
}

function record(host, ok, ms, err) {
  const h = entry(host);
  h.calls++; h.ms.push(ms); if (h.ms.length > MAX_SAMPLES) h.ms.shift();
  if (ok) { h.ok++; h.last_ok = Date.now(); h.consecutive_failures = 0; }
  else {
    h.failed++; h.consecutive_failures++; h.last_error_at = Date.now(); h.last_error = redact(err).slice(0, 200);
    recent.unshift({ at: h.last_error_at, host, name: h.name, error: h.last_error }); if (recent.length > 50) recent.pop();
  }
}

// Same signature as fetch. Uses global fetch at call time, so tests can replace it.
async function tfetch(url, opts) {
  const host = hostOf(url), t0 = Date.now();
  try {
    const res = await fetch(url, opts);
    record(host, res.ok, Date.now() - t0, res.ok ? null : `HTTP ${res.status}`);
    return res;
  } catch (e) {
    record(host, false, Date.now() - t0, `${e.name}: ${e.message}`);
    throw e;
  }
}

const pct = (a, p) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))]); };

function snapshot() {
  return [...hosts.values()].map((h) => ({
    host: h.host, name: h.name, calls: h.calls, ok: h.ok, failed: h.failed,
    error_rate: h.calls ? +(h.failed / h.calls).toFixed(3) : 0,
    p50_ms: pct(h.ms, 0.5), p95_ms: pct(h.ms, 0.95),
    last_ok: h.last_ok, last_error: h.last_error, last_error_at: h.last_error_at, consecutive_failures: h.consecutive_failures,
  })).sort((a, b) => b.calls - a.calls);
}

function recentFailures(n = 20) { return recent.slice(0, n); }
function reset() { hosts.clear(); recent.length = 0; }

module.exports = { tfetch, snapshot, recentFailures, record, redact, reset, NAMES };
