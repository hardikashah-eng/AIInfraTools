// Vertex AI (Gemini platform) Provisioned Throughput from Cloud Monitoring. A hybrid fleet that buys GSUs for the
// Gemini (or partner) models it serves on Google Cloud wants three answers the console shows one model at a time:
// how full the GSUs run, how much traffic overflowed to pay-as-you-go, and how many GSUs the traffic actually needs.
//
// Google's "Use Provisioned Throughput" page (last updated 2026-12-23) lists the Cloud Monitoring metrics, under
// aiplatform.googleapis.com/publisher/online_serving/:
//   dedicated_gsu_limit          "Dedicated limit in GSUs"
//   dedicated_token_limit        "Dedicated limit in tokens per second" (token-based models)
//   dedicated_character_limit    "Dedicated limit in characters per second" (character-based models)
//   consumed_token_throughput    "Throughput usage, which accounts for the burndown rate in tokens and incorporates quota
//                                reconciliation"
//   consumed_throughput          the same in characters ("for token-based models … the throughput consumed in tokens
//                                multiplied by 4")
//   token_count, character_count "Accumulated input and output token [character] count"
//   model_invocation_count       "Number of model invocations (prediction requests)"
//   first_token_latencies        "Duration from request received to first token returned"
// Dashboards "show dedicated and spillover traffic as two separate lines": traffic is labelled by type (request_type:
// dedicated, spillover, shared). "Over a period of one second, if a burst of traffic exceeds your Provisioned
// Throughput quota … the entire request is processed as spillover traffic", and "the monitoring dashboards report usage
// metrics after quota reconciliation takes place".
//
// This reads Cloud Monitoring timeSeries (projects.timeSeries.list JSON, one or many pages) or rows exported from any
// tool, and reports per model: GSUs bought, tokens per second per GSU (from the two limits), utilization (consumed /
// limit: peak, p95, mean, intervals at or over the limit), the GSUs the measured peak and p95 need, traffic by type
// (invocations and tokens: dedicated, spillover, shared) and time to first token by type. Read-only, offline.

export const SOURCES = {
  pt: 'https://docs.cloud.google.com/vertex-ai/generative-ai/docs/provisioned-throughput/use-provisioned-throughput',
};
export const PREFIX = 'aiplatform.googleapis.com/publisher/online_serving/';
export const METRICS = ['dedicated_gsu_limit', 'dedicated_token_limit', 'dedicated_character_limit', 'consumed_token_throughput', 'consumed_throughput',
  'token_count', 'character_count', 'model_invocation_count', 'first_token_latencies'];
export const TRAFFIC = ['dedicated', 'spillover', 'shared'];
export const DEFAULTS = { nearPct: 90, spillErrorPct: 10, headroomPct: 80 };

const num = v => (v === null || v === undefined || v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : null);
const secs = v => { if (v === null || v === undefined || v === '') return null; if (typeof v === 'number') return v > 1e12 ? Math.floor(v / 1000) : v; const n = Number(v); if (Number.isFinite(n)) return n > 1e12 ? Math.floor(n / 1000) : n; const t = Date.parse(v); return Number.isFinite(t) ? Math.floor(t / 1000) : null; };
const metricName = type => { const s = String(type || ''); const i = s.lastIndexOf('/online_serving/'); return i >= 0 ? s.slice(i + '/online_serving/'.length) : s.includes('/') ? null : s; };

// the model a series is about: --model-label, else the resource labels whose name says model (and the location, since
// GSUs are bought per model and region), else every resource label
function modelOf(resource, metric, modelLabel) {
  if (modelLabel) { const v = (resource || {})[modelLabel] ?? (metric || {})[modelLabel]; return v === undefined || v === '' ? null : String(v); }
  const r = resource || {}, keys = Object.keys(r).sort();
  const m = keys.filter(k => /model/i.test(k) && r[k] !== '');
  const parts = (m.length ? m : keys.filter(k => r[k] !== '' && k !== 'location')).map(k => String(r[k]));
  if (!parts.length) return null;
  return r.location ? `${parts.join(' ')} @ ${r.location}` : parts.join(' ');
}
// dedicated / spillover / shared: request_type, else whichever label carries one of those values
function trafficOf(labels) {
  const l = labels || {};
  if (l.request_type) return String(l.request_type).toLowerCase();
  for (const v of Object.values(l)) if (TRAFFIC.includes(String(v).toLowerCase())) return String(v).toLowerCase();
  return null;
}

// Cloud Monitoring timeSeries.list responses (an object with timeSeries, or a list of them, or a bare list of series)
export function fromTimeSeries(docs, { modelLabel } = {}) {
  const points = [], skipped = [];
  const list = [].concat(docs).flatMap(d => (d && Array.isArray(d.timeSeries) ? d.timeSeries : Array.isArray(d) ? d : d && d.metric ? [d] : []));
  for (const ts of list) {
    const metric = metricName((ts.metric || {}).type);
    if (!metric || !METRICS.includes(metric)) { skipped.push(`${(ts.metric || {}).type || 'a series with no metric type'}: not a Provisioned Throughput metric read here`); continue; }
    const model = modelOf((ts.resource || {}).labels, (ts.metric || {}).labels, modelLabel);
    if (!model) { skipped.push(`${metric}: no model label on the series`); continue; }
    const traffic = trafficOf((ts.metric || {}).labels);
    for (const p of ts.points || []) {
      const t = secs((p.interval || {}).endTime), v = p.value || {};
      if (t === null) continue;
      if (v.distributionValue) { const c = num(v.distributionValue.count), m = num(v.distributionValue.mean); if (c && m !== null) points.push({ t, model, metric, traffic, value: m, count: c }); continue; }
      const x = num(v.doubleValue ?? v.int64Value);
      if (x !== null) points.push({ t, model, metric, traffic, value: x });
    }
  }
  return { points, skipped };
}

// rows from any tool: time, metric (short or full type), model, request_type (or traffic), value; count for latencies
export function fromRows(rows) {
  const points = [], skipped = [];
  rows.forEach((r, i) => {
    const metric = metricName(r.metric ?? r.metric_type ?? r.type), t = secs(r.time ?? r.timestamp ?? r.t ?? r.end_time), value = num(r.value);
    const model = r.model ?? r.model_user_id ?? r.model_id;
    if (!metric || !METRICS.includes(metric)) return skipped.push(`row ${i + 1}: metric ${r.metric ?? r.type ?? '(none)'} is not read here`);
    if (t === null || value === null || !model) return skipped.push(`row ${i + 1}: needs time, model and a numeric value`);
    const tr = r.request_type ?? r.traffic;
    points.push({ t, model: String(model), metric, traffic: tr ? String(tr).toLowerCase() : null, value, ...(num(r.count) ? { count: num(r.count) } : {}) });
  });
  return { points, skipped };
}

const quantile = (xs, q) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)]; };
const round = (x, d = 1) => (x === null ? null : Math.round(x * 10 ** d) / 10 ** d);
const pct = x => (x === null ? null : round(100 * x, 1));

// value at t of a sorted [t, v] list: the point at t, else the latest before it, else the first after it
function at(list, t) {
  if (!list.length) return null;
  let best = null;
  for (const [pt, v] of list) { if (pt <= t) best = v; else break; }
  return best === null ? list[0][1] : best;
}

export function analyze(input, opts = {}) {
  const o = Object.assign({}, DEFAULTS, Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== undefined)));
  if (!(o.nearPct > 0 && o.nearPct <= 100)) throw new Error(`--near takes a percent above 0 and at most 100 (got ${o.nearPct})`);
  if (!(o.spillErrorPct >= 0 && o.spillErrorPct <= 100)) throw new Error(`--spill-error takes a percent from 0 to 100 (got ${o.spillErrorPct})`);
  if (!(o.headroomPct > 0 && o.headroomPct <= 100)) throw new Error(`--headroom takes a percent above 0 and at most 100 (got ${o.headroomPct})`);
  const byModel = new Map();
  for (const p of input.points) { if (!byModel.has(p.model)) byModel.set(p.model, []); byModel.get(p.model).push(p); }
  const models = [], findings = [];
  const add = (severity, id, model, message, advice) => findings.push({ severity, id, model, message, advice });
  for (const [model, ps] of [...byModel].sort(([a], [b]) => a.localeCompare(b))) {
    const of = m => ps.filter(p => p.metric === m);
    const series = m => { const by = new Map(); for (const p of of(m)) by.set(p.t, Math.max(by.get(p.t) ?? -Infinity, p.value)); return [...by].sort((a, b) => a[0] - b[0]); };
    // tokens first; a character-based model (or one exported only in characters) falls back to characters
    const tokenLimit = series('dedicated_token_limit'), charLimit = series('dedicated_character_limit');
    const unit = !tokenLimit.length && !of('consumed_token_throughput').length && !of('token_count').length && (charLimit.length || of('consumed_throughput').length || of('character_count').length) ? 'characters' : 'tokens';
    const limit = unit === 'tokens' ? tokenLimit : charLimit;
    const consumedPts = of(unit === 'tokens' ? 'consumed_token_throughput' : 'consumed_throughput');
    // consumption against PT: the dedicated line when the series carry a traffic type, all of it when they don't
    const typed = consumedPts.some(p => p.traffic);
    const consumed = new Map();
    for (const p of consumedPts) if (!typed || p.traffic === 'dedicated') consumed.set(p.t, (consumed.get(p.t) || 0) + p.value);
    const gsu = series('dedicated_gsu_limit');
    const gsus = gsu.length ? gsu[gsu.length - 1][1] : null;
    const limitNow = limit.length ? limit[limit.length - 1][1] : null;
    const perGsu = gsus && limitNow ? limitNow / gsus : null;
    const util = [], used = [];
    let over = 0, near = 0;
    for (const [t, c] of [...consumed].sort((a, b) => a[0] - b[0])) {
      used.push(c);
      const l = at(limit, t);
      if (!l) continue;
      const u = c / l; util.push(u);
      if (u >= 1) over++;
      if (u * 100 >= o.nearPct) near++;
    }
    // traffic by type: invocations, and tokens (input + output) or characters
    const sumBy = m => { const s = {}; for (const p of of(m)) { const k = p.traffic || 'unlabelled'; s[k] = (s[k] || 0) + p.value; } return s; };
    const invocations = sumBy('model_invocation_count'), volume = sumBy(unit === 'tokens' ? 'token_count' : 'character_count');
    const ttft = {};
    for (const p of of('first_token_latencies')) { const k = p.traffic || 'unlabelled'; const a = ttft[k] || (ttft[k] = { n: 0, sum: 0 }); const c = p.count || 1; a.n += c; a.sum += p.value * c; }
    const share = (s, k) => { const tot = Object.values(s).reduce((a, b) => a + b, 0); return tot > 0 && s[k] !== undefined ? s[k] / tot : tot > 0 ? 0 : null; };
    const spillTok = share(volume, 'spillover'), spillInv = share(invocations, 'spillover');
    const spill = spillTok ?? spillInv;
    const peak = used.length ? Math.max(...used) : null, p95 = quantile(used, 0.95);
    // GSUs so that x runs at `pct` of their limit (pct 100: the GSUs the traffic needs with no headroom)
    const need = (x, pct = 100) => (x === null || !perGsu ? null : Math.max(1, Math.ceil(x / (perGsu * pct / 100) - 1e-9)));
    const m = {
      model, unit, gsus, limitPerSecond: limitNow, perGsu: round(perGsu, 1),
      intervals: used.length,
      utilization: util.length ? { peak: pct(Math.max(...util)), p95: pct(quantile(util, 0.95)), mean: pct(util.reduce((a, b) => a + b, 0) / util.length), atLimit: over, nearLimit: near } : null,
      consumed: { peak: round(peak), p95: round(p95) },
      gsusNeeded: { peak: need(peak), p95: need(p95) },
      headroomPct: o.headroomPct,
      gsusRecommended: { peak: need(peak, o.headroomPct), p95: need(p95, o.headroomPct) },
      invocations, [unit === 'tokens' ? 'tokensByType' : 'charactersByType']: volume,
      spilloverShare: pct(spill), sharedShare: pct(share(volume, 'shared') ?? share(invocations, 'shared')),
      ttftMsByType: Object.fromEntries(Object.entries(ttft).map(([k, a]) => [k, round(a.sum / a.n, 0)])),
    };
    models.push(m);
    const name = unit === 'tokens' ? 'tokens' : 'characters';
    if (!limit.length) {
      if (Object.keys(invocations).length || Object.keys(volume).length || consumedPts.length)
        add('info', 'no-dedicated-limit', model, `traffic but no dedicated_${unit === 'tokens' ? 'token' : 'character'}_limit series: no Provisioned Throughput for this model in the data, or the limit was not exported`, 'Export the dedicated limit with the other metrics if the model has an order; otherwise it runs on pay-as-you-go only.');
      continue;
    }
    const dedicatedUsed = used.some(x => x > 0) || (invocations.dedicated || 0) > 0;
    if (!dedicatedUsed && ((invocations.shared || 0) + (invocations.spillover || 0) > 0 || (volume.shared || 0) + (volume.spillover || 0) > 0))
      add('warning', 'pt-unused', model, `${gsus ?? '?'} GSU${gsus === 1 ? '' : 's'} bought, but no traffic ran on them: every request was shared or spillover`, 'Requests with the shared request-type header bypass the order. Check the header your clients or gateway send, or the order\'s model and region.');
    if (spill !== null && spill > 0) {
      const sev = spill * 100 >= o.spillErrorPct ? 'error' : 'warning';
      const burst = m.utilization && m.utilization.p95 < 100;
      const slower = m.ttftMsByType.spillover && m.ttftMsByType.dedicated ? `; spilled requests waited ${m.ttftMsByType.spillover} ms for the first token against ${m.ttftMsByType.dedicated} ms on the order` : '';
      add(sev, 'spillover', model, `${pct(spill)}% of ${spillTok !== null ? name : 'invocations'} spilled to pay-as-you-go${spillTok !== null && spillInv !== null ? ` (${pct(spillInv)}% of invocations)` : ''}${m.gsusNeeded.peak && gsus ? `; the measured peak needs ${m.gsusNeeded.peak} GSU${m.gsusNeeded.peak === 1 ? '' : 's'} against ${gsus} bought` : ''}${slower}`,
        burst ? 'Most intervals sit under the limit, so the overflow comes from bursts shorter than the metric\'s interval: a burst over the quota within a second spills whole requests. Smooth the bursts (queue or rate-limit at the gateway) before buying GSUs for them.'
          : 'Add GSUs to cover the peak, or move the overflow somewhere you choose (another model, region or site) instead of paying the pay-as-you-go rate by default.');
    }
    if (m.utilization && m.utilization.p95 >= o.nearPct)
      add('warning', 'saturated', model, `p95 utilization ${m.utilization.p95}% of the dedicated limit (peak ${m.utilization.peak}%, ${over} interval${over === 1 ? '' : 's'} at or over it)`, `A traffic rise spills from here. ${m.gsusNeeded.peak ? `The measured peak already needs ${m.gsusNeeded.peak} GSUs.` : ''}`.trim());
    if (!(spill > 0) && gsus && m.gsusNeeded.peak !== null && gsus >= m.gsusNeeded.peak && gsus < m.gsusRecommended.peak && dedicatedUsed && !(m.utilization && m.utilization.p95 >= o.nearPct))
      add('info', 'headroom-thin', model, `${gsus} GSU${gsus === 1 ? '' : 's'} carry the measured peak (${m.gsusNeeded.peak} needed), but at ${o.headroomPct}% headroom the peak needs ${m.gsusRecommended.peak}: a rise of about ${round((m.gsusRecommended.peak / gsus - 1) * 100, 0)}% spills`, `Add GSUs to ${m.gsusRecommended.peak} at the next order change if the traffic can grow, or lower --headroom if the business accepts running the peak closer to the limit.`);
    if (!(spill > 0) && gsus && m.gsusNeeded.peak !== null && m.gsusNeeded.peak < gsus && dedicatedUsed)
      add('info', 'idle-gsus', model, `${gsus - m.gsusNeeded.peak} of ${gsus} GSUs above the measured peak (p95 needs ${m.gsusNeeded.p95})`, 'At the next order change, size to the peak you want to absorb, keeping the headroom the business needs: GSUs above the peak carry nothing in this window.');
    if ((invocations.shared || 0) > 0 && dedicatedUsed)
      add('info', 'shared-traffic', model, `${m.sharedShare}% of ${spillTok !== null ? name : 'invocations'} ran as shared (pay-as-you-go by request header) while the order was active`, 'If these requests should use the order, drop the shared request-type header; if they are deliberately kept off it (batch, tests), nothing to do.');
  }
  const counts = { error: 0, warning: 0, info: 0 };
  for (const f of findings) counts[f.severity]++;
  const ids = new Set(findings.map(f => f.id));
  const rank = { error: 0, warning: 1, info: 2 };
  findings.sort((a, b) => rank[a.severity] - rank[b.severity] || a.model.localeCompare(b.model) || a.id.localeCompare(b.id));
  return {
    verdict: ids.has('spillover') ? 'spilling' : ids.has('saturated') ? 'saturated' : ids.has('pt-unused') ? 'unused' : ids.has('idle-gsus') ? 'headroom' : 'ok',
    counts, models, findings,
    scope: 'Cloud Monitoring Provisioned Throughput metrics (aiplatform.googleapis.com/publisher/online_serving/*) per model as given. Utilization is consumed over the dedicated limit per exported interval. PT checks each request against a rolling enforcement period, and a burst over the quota within a second spills whole requests, so an interval under the limit can still spill. Usage is reported after quota reconciliation. For Anthropic models the Provisioned Throughput filter covers only tokens and token_count.',
    sources: SOURCES,
  };
}
