// Cost meter and budget guard (Infriqa Phase 2: cost optimisation).
// - Counts every Gemini call and its tokens (from usageMetadata in the reply), per day and per purpose.
// - Enforces a daily Gemini call cap: past the cap the app uses its template answers instead, so a traffic
//   spike or abuse cannot run up a bill. The cap is GEMINI_DAILY_CAP (default 400 calls a day).
// - Counts cache hits and misses for the outside data sources, so the saving from caching is visible.
// - Turns the counts into an ESTIMATED monthly cost. Prices are assumptions set by environment variables
//   (USD per 1 million tokens); on the Gemini free tier the real bill is 0.
const env = (k) => (process.env[k] || '').trim();
const DAY = 86400e3;

const dayKey = (ms = Date.now()) => new Date(ms + 5.5 * 3600e3).toISOString().slice(0, 10); // IST day
let today = dayKey();
const fresh = () => ({ calls: 0, blocked: 0, tokens_in: 0, tokens_out: 0, by_purpose: {} });
let gem = fresh();
const history = []; // previous days, newest first, max 30
const cache = { hits: 0, misses: 0 };

function roll(now = Date.now()) {
  const k = dayKey(now);
  if (k !== today) { history.unshift({ day: today, ...gem }); if (history.length > 30) history.pop(); today = k; gem = fresh(); }
}

const cap = () => { const n = +env('GEMINI_DAILY_CAP'); return Number.isFinite(n) && n > 0 ? n : 400; };

// Called before each Gemini request. Returns false when today's cap is used up.
function allowGemini(purpose = 'other') {
  roll();
  if (gem.calls >= cap()) { gem.blocked++; const p = (gem.by_purpose[purpose] ||= { calls: 0, blocked: 0 }); p.blocked++; return false; }
  return true;
}

function recordGemini(purpose = 'other', usage = {}) {
  roll();
  gem.calls++;
  gem.tokens_in += +usage.promptTokenCount || 0;
  gem.tokens_out += (+usage.candidatesTokenCount || 0) + (+usage.thoughtsTokenCount || 0);
  const p = (gem.by_purpose[purpose] ||= { calls: 0, blocked: 0 }); p.calls++;
}

function cacheHit() { cache.hits++; }
function cacheMiss() { cache.misses++; }

function prices() {
  const num = (k, d) => { const v = parseFloat(env(k)); return Number.isFinite(v) && v >= 0 ? v : d; };
  return { in_per_m_usd: num('GEMINI_PRICE_IN_PER_M', 0.3), out_per_m_usd: num('GEMINI_PRICE_OUT_PER_M', 2.5), free_tier: env('GEMINI_PAID') !== '1' };
}

function summary() {
  roll();
  const pr = prices();
  const days = [{ day: today, ...gem }, ...history];
  const avg = (f) => days.reduce((s, d) => s + f(d), 0) / days.length;
  const usdDay = (avg((d) => d.tokens_in) * pr.in_per_m_usd + avg((d) => d.tokens_out) * pr.out_per_m_usd) / 1e6;
  const lookups = cache.hits + cache.misses;
  return {
    label: 'Estimated (assumed prices, see COST.md)',
    gemini: {
      today: { day: today, ...gem }, daily_cap: cap(), cap_used_pct: Math.round((gem.calls / cap()) * 100),
      history: history.slice(0, 7),
      price_assumption: pr,
      est_month_usd_if_paid: +(usdDay * 30).toFixed(2),
      est_month_usd_billed: pr.free_tier ? 0 : +(usdDay * 30).toFixed(2),
      worst_case_month_usd_at_cap: +((cap() * 30 * (1500 * pr.in_per_m_usd + 400 * pr.out_per_m_usd)) / 1e6).toFixed(2),
    },
    data_cache: { hits: cache.hits, misses: cache.misses, hit_rate: lookups ? +(cache.hits / lookups).toFixed(3) : null, note: 'Each hit is an outside API call saved' },
    hosting: { platform: process.env.VERCEL ? 'Vercel (serverless)' : 'Node server / Cloud Run', note: 'Free tiers: Vercel Hobby, NASA FIRMS, data.gov.in, Open-Meteo, NASA GIBS are free; see COST.md' },
  };
}

function _reset() { gem = fresh(); history.length = 0; cache.hits = 0; cache.misses = 0; today = dayKey(); }

module.exports = { allowGemini, recordGemini, cacheHit, cacheMiss, summary, cap, _reset, _roll: roll, DAY };
