// SwissAI serving trace (ETH EASL, Hugging Face eth-easl/swissai-serving-trace) → gateway records per model and window.
//
// The trace is one row per request seen at the Swiss AI inference gateway: which model, when it was created and when it
// finished, whether it failed, and the token counts the backend reported. Two layouts are read:
//   - trace.jsonl (2025): id, status (DEFAULT | ERROR), model, created_at, finished_at (ISO times), reported_token_input,
//     reported_token_output (-1 when the backend did not report them), model_parameters (ignored);
//   - data.jsonl (2024): id, model, start_time, end_time (epoch seconds; end_time null when unknown), level (DEFAULT |
//     ERROR), input_tokens, output_tokens (-1 or null when unknown), input/output (redacted, ignored).
// JSON lines as published, or a CSV with the same column names (a DuckDB export of a Parquet copy, for example).
//
// Each (window, model) becomes one `gateway` record: request and failure counts (so availability is exact, not
// reconstructed from a rate), the failure rate, latency of the requests that succeeded (failed requests are mostly
// instant rejections or long timeouts, which would bend a latency percentile either way; their own median is kept
// apart), and mean token counts where the backend reported them. Nothing about prompts is read.

const num = v => (v === null || v === undefined || v === '' ? NaN : Number(v));
const ISO = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(\.\d+)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/i;

// epoch seconds from epoch seconds or milliseconds (number or numeric string) or an ISO-like time; no zone means UTC
export function toSeconds(v) {
  if (v === null || v === undefined || v === '') return NaN;
  if (typeof v === 'number' || /^-?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(String(v).trim())) {
    const x = Number(v);
    return !Number.isFinite(x) ? NaN : x > 1e12 ? x / 1000 : x;
  }
  const m = ISO.exec(String(v).trim());
  if (!m) return NaN;
  const [, y, mo, d, h, mi, s, frac, zone] = m;
  let t = Date.UTC(+y, +mo - 1, +d, +h, +mi, +s) / 1000 + (frac ? Number(frac) : 0);
  if (zone && zone.toUpperCase() !== 'Z') {
    const sign = zone[0] === '-' ? -1 : 1, z = zone.slice(1).replace(':', '');
    t -= sign * (Number(z.slice(0, 2)) * 3600 + Number(z.slice(2, 4) || 0) * 60);
  }
  return t;
}

// one request of either layout → { model, t0, t1, error, tin, tout } (t1, tin, tout NaN when unknown), or null
export function requestOf(r) {
  if (!r || typeof r !== 'object') return null;
  const model = r.model == null ? '' : String(r.model);
  const t0 = toSeconds(r.created_at ?? r.start_time), t1 = toSeconds(r.finished_at ?? r.end_time);
  const status = String(r.status ?? r.level ?? '').toUpperCase();
  if (!model || !Number.isFinite(t0) || !status) return null;
  const tok = v => { const x = num(v); return Number.isFinite(x) && x >= 0 ? x : NaN; };
  return { model, t0, t1: Number.isFinite(t1) && t1 >= t0 ? t1 : NaN, error: status === 'ERROR',
    tin: tok(r.reported_token_input ?? r.input_tokens), tout: tok(r.reported_token_output ?? r.output_tokens) };
}

// a CSV line split on commas outside double quotes
function csvSplit(line) {
  const out = [];
  let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c; }
    else if (c === '"') q = true; else if (c === ',') { out.push(cur); cur = ''; } else cur += c;
  }
  out.push(cur);
  return out;
}

// rows from lines of JSON lines or CSV (the first non-empty line decides: `{` is JSON lines, else a CSV header).
// Lines that don't parse are counted in `stats.bad`, never guessed.
export function* rowsOf(lines, stats = { lines: 0, bad: 0 }) {
  let header = null, json = null;
  for (const raw of lines) {
    const line = String(raw).replace(/\r$/, '');
    if (!line.trim()) continue;
    if (json === null) { json = line.trimStart().startsWith('{'); if (!json) { header = csvSplit(line).map(h => h.trim()); continue; } }
    stats.lines++;
    if (json) { try { yield JSON.parse(line); } catch { stats.bad++; } }
    else { const v = csvSplit(line); if (v.length !== header.length) { stats.bad++; continue; } yield Object.fromEntries(header.map((h, i) => [h, v[i]])); }
  }
}

const quant = (xs, q) => {
  if (!xs.length) return undefined;
  const s = Float64Array.from(xs).sort(), i = (s.length - 1) * q, lo = Math.floor(i), hi = Math.ceil(i);
  return s[lo] + (s[hi] - s[lo]) * (i - lo);
};
const r4 = v => (v === undefined || !Number.isFinite(v) ? undefined : Math.round(v * 1e4) / 1e4);

// Aggregate requests into gateway records. windowS: window length; gateway: the gateway's name in the records.
// Returns { gateway: [records], stats: { lines, bad, requests, skipped, failed, unfinished, models, from, to } }.
export function swissai(lines, { windowS = 300, gateway = 'swissai', source = 'swissai' } = {}) {
  if (!(windowS > 0)) throw new Error('windowS must be a positive number of seconds');
  const stats = { lines: 0, bad: 0, requests: 0, skipped: 0, failed: 0, unfinished: 0 };
  const win = new Map();
  let from = Infinity, to = -Infinity;
  for (const r of rowsOf(lines, stats)) {
    const q = requestOf(r);
    if (!q) { stats.skipped++; continue; }
    stats.requests++;
    if (q.error) stats.failed++;
    from = Math.min(from, q.t0); to = Math.max(to, q.t0);
    // a request belongs to the window it arrived in; the record is stamped at the window's end
    const t = Math.floor(q.t0 / windowS) * windowS + windowS, key = `${t}\u0000${q.model}`;
    let w = win.get(key);
    if (!w) win.set(key, w = { t, model: q.model, n: 0, failed: 0, unfinished: 0, ok: [], err: [], tin: [0, 0], tout: [0, 0] });
    w.n++;
    if (q.error) w.failed++;
    if (!Number.isFinite(q.t1)) { w.unfinished++; stats.unfinished++; }
    else (q.error ? w.err : w.ok).push(q.t1 - q.t0);
    if (Number.isFinite(q.tin)) { w.tin[0] += q.tin; w.tin[1]++; }
    if (Number.isFinite(q.tout)) { w.tout[0] += q.tout; w.tout[1]++; }
  }
  const records = [...win.values()].sort((a, b) => a.t - b.t || (a.model < b.model ? -1 : 1)).map(w => Object.fromEntries(Object.entries({
    t: w.t, gateway, model: w.model, windowS, source, requests: w.n, failed: w.failed, rate: r4(w.n / windowS), failRate: r4(w.failed / w.n),
    latencyP50: r4(quant(w.ok, 0.5)), latencyP99: r4(quant(w.ok, 0.99)), requestsTimed: w.ok.length || undefined,
    failedLatencyP50: r4(quant(w.err, 0.5)), unfinished: w.unfinished || undefined,
    islMean: w.tin[1] ? r4(w.tin[0] / w.tin[1]) : undefined, oslMean: w.tout[1] ? r4(w.tout[0] / w.tout[1]) : undefined,
  }).filter(([, v]) => v !== undefined)));
  stats.models = new Set(records.map(r => r.model)).size;
  stats.from = Number.isFinite(from) ? from : null; stats.to = Number.isFinite(to) ? to : null;
  return { gateway: records, stats };
}
