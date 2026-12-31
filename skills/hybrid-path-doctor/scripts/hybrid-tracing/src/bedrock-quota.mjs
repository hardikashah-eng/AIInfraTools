// Amazon Bedrock quota headroom from CloudWatch. A hybrid fleet that spills to Bedrock (or serves some models only
// there) runs into the account's tokens-per-minute quota, and Bedrock does not count tokens the way the bill does:
//   - at request start it deducts the total input tokens plus max_tokens; at the end it settles on
//     InputTokenCount + CacheWriteInputTokenCount + OutputTokenCount × the model's output burndown rate (cache reads
//     do not count; Anthropic models list their rate on the model card, GPT-5.6 Sol, Terra and Luna burn 10x, others
//     1:1) — quotas-token-burndown;
//   - EstimatedTPMQuotaUsage (AWS/Bedrock, per ModelId, 1-minute) is that settled figure, "an approximation" that "does
//     not reflect the reservation-based token consumption that drives throttling decisions" — monitoring-runtime-metrics.
// So a model can be throttled while its estimated use sits well under the quota (max_tokens reservations), and a
// quota sized on token counts runs out several times faster when output burns down at 5x or 10x.
//
// This reads CloudWatch GetMetricData results (or rows exported from any tool) for the runtime metrics, per ModelId and
// minute, and the quotas you have (--quota), and reports per model: peak and p95 quota use per minute, the implied
// output burndown, throttles and whether they came below the estimated quota, the max_tokens reservation at the peak
// and the max_tokens that would fit, and TTFT. It also writes the GetMetricData queries to run. Read-only, offline.
//
// Since 21 September 2026 the daily quota is no longer per model: a "Cross-Model Max Tokens Per Day" quota "scoped per
// account, per Region across all supported Amazon Bedrock models" replaced "Model invocation max tokens per day"
// (doc-history), counted the same way (quotas-token-burndown: "Maximum tokens per day across all supported Amazon
// Bedrock models for this account"). One model's burst now spends every other model's day. dailyUse adds every model's
// per-minute quota use into UTC days and the worst rolling 24 hours (AWS does not say when the day resets), and with
// --tpd says which day ran out, at what minute, and which models used it.

export const SOURCES = {
  metrics: 'https://docs.aws.amazon.com/bedrock/latest/userguide/monitoring-runtime-metrics.html',
  burndown: 'https://docs.aws.amazon.com/bedrock/latest/userguide/quotas-token-burndown.html',
  launch: 'https://aws.amazon.com/blogs/machine-learning/improve-operational-visibility-for-inference-workloads-on-amazon-bedrock-with-new-cloudwatch-metrics-for-ttft-and-estimated-quota-consumption',
  daily: 'https://docs.aws.amazon.com/bedrock/latest/userguide/doc-history.html',
  quotas: 'https://docs.aws.amazon.com/bedrock/latest/userguide/quotas-runtime.html',
};
// Output burndown rates AWS states, used only for a model with no EstimatedTPMQuotaUsage (the estimate already applies
// its rate): GPT-5.6 Sol, Terra and Luna on bedrock-runtime burn 10x (quotas-token-burndown); Claude Mythos 5, 5.1 and
// 5.2 burn 2.5x (document history, 9 November 2026). Other models' rates are on their model cards: give them with
// --burndown. Matched on the ModelId or inference profile ID.
export const BURNDOWN = [
  { re: /gpt-5[.-]6[.-](sol|terra|luna)(?![a-z])/i, rate: 10, what: 'GPT-5.6 Sol, Terra and Luna on bedrock-runtime', source: SOURCES.burndown },
  { re: /claude-mythos-5(?:[.-][12])?(?:-v\d+(?::\d+)?)?$/i, rate: 2.5, what: 'Claude Mythos 5, 5.1 and 5.2', source: SOURCES.daily },
];
export const DAY = 86400;
export const NAMESPACE = 'AWS/Bedrock';
// the runtime metrics read, and the statistic each is queried with
export const METRICS = {
  Invocations: 'Sum', InvocationThrottles: 'Sum', InvocationClientErrors: 'Sum', InvocationServerErrors: 'Sum',
  InputTokenCount: 'Sum', OutputTokenCount: 'Sum', CacheReadInputTokenCount: 'Sum', CacheWriteInputTokenCount: 'Sum',
  EstimatedTPMQuotaUsage: 'Sum', TimeToFirstToken: 'Average',
};
const FIELD = { Invocations: 'inv', InvocationThrottles: 'thr', InvocationClientErrors: 'cerr', InvocationServerErrors: 'serr', InputTokenCount: 'in', OutputTokenCount: 'out', CacheReadInputTokenCount: 'cr', CacheWriteInputTokenCount: 'cw', EstimatedTPMQuotaUsage: 'est', TimeToFirstToken: 'ttft' };
export const DEFAULTS = { nearPct: 80, period: 60 };
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const round = (v, d = 0) => (v === null || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);

// ---- queries -----------------------------------------------------------------------------------------------------
// GetMetricData queries for these models: one per metric and ModelId, labelled "<metric> <ModelId>" so the results
// name themselves
export function queries(models, { period = DEFAULTS.period } = {}) {
  if (!models.length) throw new Error('--models needs at least one Bedrock ModelId (or inference profile ID)');
  if (!Number.isInteger(period) || period < 60 || period % 60) throw new Error('--period must be a whole number of minutes in seconds (60, 300, …)');
  const out = [];
  models.forEach((m, i) => Object.entries(METRICS).forEach(([name, stat], j) => out.push({
    Id: `m${i}_${j}`, Label: `${name} ${m}`, ReturnData: true,
    MetricStat: { Metric: { Namespace: NAMESPACE, MetricName: name, Dimensions: [{ Name: 'ModelId', Value: m }] }, Period: period, Stat: stat },
  })));
  return out;
}

// ---- inputs ------------------------------------------------------------------------------------------------------
const toSec = t => { const v = typeof t === 'number' ? (t > 1e12 ? t / 1000 : t) : Date.parse(String(t)) / 1000; return Number.isFinite(v) ? v : null; };
// a GetMetricData query: what metric and ModelId an Id stands for (ContextWindow series are a subset: skipped)
function describe(q) {
  const ms = record(q) && record(q.MetricStat) ? q.MetricStat : null;
  if (!ms || !record(ms.Metric)) return null;
  const dims = Array.isArray(ms.Metric.Dimensions) ? ms.Metric.Dimensions : [];
  const model = dims.find(d => d && d.Name === 'ModelId');
  return { metric: ms.Metric.MetricName, model: model ? model.Value : null, period: Number(ms.Period) || DEFAULTS.period, stat: ms.Stat, subset: dims.some(d => d && d.Name === 'ContextWindow'), namespace: ms.Metric.Namespace };
}
const fromLabel = label => { const m = /^(\w+)\s+(\S+)$/.exec(String(label || '').trim()); return m && m[1] in METRICS ? { metric: m[1], model: m[2], period: null, stat: METRICS[m[1]], subset: false } : null; };

// GetMetricData results (one or many pages; the same Id across pages is one series), with the queries that made them
export function fromGetMetricData(doc, querySet = []) {
  const pages = Array.isArray(doc) ? doc : [doc];
  const byId = new Map((Array.isArray(querySet) ? querySet : record(querySet) && Array.isArray(querySet.MetricDataQueries) ? querySet.MetricDataQueries : []).filter(record).map(q => [q.Id, describe(q)]));
  const points = [], skipped = [];
  for (const p of pages) {
    for (const r of (record(p) && Array.isArray(p.MetricDataResults) ? p.MetricDataResults : [])) {
      const d = byId.get(r.Id) || fromLabel(r.Label);
      if (!d) { skipped.push(`${r.Id || '?'} (${r.Label || 'no label'}): not a runtime metric with a ModelId; give --queries or label it "<metric> <ModelId>"`); continue; }
      if (d.namespace && d.namespace !== NAMESPACE) { skipped.push(`${r.Id}: namespace ${d.namespace}`); continue; }
      if (!(d.metric in METRICS) || !d.model) { skipped.push(`${r.Id} (${d.metric}): ${d.model ? 'not a metric this reads' : 'no ModelId dimension'}`); continue; }
      if (d.subset) { skipped.push(`${r.Id} (${d.metric} ${d.model}): a ContextWindow series, a subset of the ModelId series`); continue; }
      const ts = Array.isArray(r.Timestamps) ? r.Timestamps : [], vs = Array.isArray(r.Values) ? r.Values : [];
      for (let i = 0; i < Math.min(ts.length, vs.length); i++) {
        const t = toSec(ts[i]), v = Number(vs[i]);
        if (t !== null && Number.isFinite(v)) points.push({ t, model: d.model, metric: d.metric, value: v, period: d.period || DEFAULTS.period });
      }
    }
  }
  return { points, skipped };
}

// rows from any export: t (or timestamp), model (or ModelId), metric, value, optional period
export function fromRows(rows) {
  const points = [], skipped = [];
  rows.forEach((r, i) => {
    if (!record(r)) return;
    const t = toSec(r.t ?? r.timestamp ?? r.Timestamp ?? r.time), model = r.model ?? r.ModelId ?? r.modelId, metric = r.metric ?? r.MetricName, value = Number(r.value ?? r.Value);
    if (r.ContextWindow || r.contextWindow) { skipped.push(`row ${i + 1}: a ContextWindow series`); return; }
    if (t === null || !model || !(metric in METRICS) || !Number.isFinite(value)) { skipped.push(`row ${i + 1}: needs t, model, a runtime metric and a value`); return; }
    points.push({ t, model: String(model), metric, value, period: Number(r.period) || DEFAULTS.period });
  });
  return { points, skipped };
}

// MODEL=N or N (every model)
export function perModel(list, flag) {
  const out = { all: null, by: {} };
  for (const x of [].concat(list || [])) {
    const s = String(x).trim(), eq = s.lastIndexOf('=');
    const k = eq > 0 ? s.slice(0, eq).trim() : null, v = Number(eq > 0 ? s.slice(eq + 1) : s);
    if (!Number.isFinite(v) || v <= 0 || (eq > 0 && !k)) throw new Error(`${flag} takes MODEL=N or N, a positive number (got ${s})`);
    if (k) out.by[k] = v; else out.all = v;
  }
  return out;
}
const lookup = (p, model) => p.by[model] ?? p.all ?? null;
// the output burndown counted for a model with no EstimatedTPMQuotaUsage: --burndown, then AWS's stated rates, else 1:1
export function burndownOf(model, given = { all: null, by: {} }) {
  if (given.by[model] != null) return { rate: given.by[model], from: '--burndown' };
  const k = BURNDOWN.find(b => b.re.test(model));
  if (k) return { rate: k.rate, from: k.what };
  if (given.all != null) return { rate: given.all, from: '--burndown' };
  return { rate: 1, from: null };
}

// ---- the daily quota ---------------------------------------------------------------------------------------------
// series: [{ model, points: [[minute, quota tokens], …] }] for one account and Region. Every model's use, summed by UTC
// day and over the worst rolling 24 hours; with a quota, when each day ran out and who used it.
export function dailyUse(series, { tpd = null, nearPct = DEFAULTS.nearPct } = {}) {
  const fleet = new Map(), byDay = new Map();
  let lo = Infinity, hi = -Infinity;
  for (const { model, points } of series) for (const [t, v] of points) {
    fleet.set(t, (fleet.get(t) || 0) + v);
    lo = Math.min(lo, t); hi = Math.max(hi, t + 60);
    const d = Math.floor(t / DAY) * DAY;
    if (!byDay.has(d)) byDay.set(d, new Map());
    const m = byDay.get(d); m.set(model, (m.get(model) || 0) + v);
  }
  const minutes = [...fleet].sort(([a], [b]) => a - b);
  const at = (d, share) => { // the minute a day's running total reached share × tpd
    let cum = 0;
    for (const [t, v] of minutes) { if (t < d || t >= d + DAY) continue; cum += v; if (cum >= share * tpd) return iso(t); }
    return null;
  };
  const days = [...byDay].sort(([a], [b]) => a - b).map(([d, m]) => {
    const total = [...m.values()].reduce((a, b) => a + b, 0);
    return {
      day: iso(d).slice(0, 10), total: round(total), utilization: tpd ? round(total / tpd, 3) : null,
      partial: d < lo || d + DAY > hi, from: iso(Math.max(d, lo)), to: iso(Math.min(d + DAY, hi)),
      ranOutAt: tpd && total >= tpd ? at(d, 1) : null, nearAt: tpd && total >= tpd * nearPct / 100 ? at(d, nearPct / 100) : null,
      byModel: [...m].sort((a, b) => b[1] - a[1]).map(([model, v]) => ({ model, tokens: round(v), share: total > 0 ? round(v / total, 3) : null })),
    };
  });
  // the worst 24 hours, wherever they start: two pointers over the minutes with use
  let best = { total: 0, from: null, to: null }, sum = 0, j = 0;
  for (let i = 0; i < minutes.length; i++) {
    sum += minutes[i][1];
    while (minutes[i][0] - minutes[j][0] >= DAY) sum -= minutes[j++][1];
    if (sum > best.total) best = { total: sum, from: minutes[j][0], to: minutes[i][0] + 60 };
  }
  const peak = days.reduce((b, d) => (!b || d.total > b.total ? d : b), null);
  return {
    quota: tpd, nearPct, models: series.length, hours: minutes.length ? round((hi - lo) / 3600, 1) : 0, days, peakDay: peak ? peak.day : null,
    rolling24h: { total: round(best.total), from: best.from === null ? null : iso(best.from), to: best.to === null ? null : iso(best.to), utilization: tpd ? round(best.total / tpd, 3) : null, covered: hi - lo >= DAY },
  };
}

// ---- the analysis ------------------------------------------------------------------------------------------------
const pct = (xs, q) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)]; };
const iso = t => new Date(t * 1000).toISOString().replace('.000Z', 'Z');

export function analyze(points, { quota = { all: null, by: {} }, maxTokens = { all: null, by: {} }, nearPct = DEFAULTS.nearPct, tpd = null, burndown = { all: null, by: {} } } = {}) {
  if (!points.length) throw new Error('no Bedrock runtime metric points: give GetMetricData results (with --queries, or labelled "<metric> <ModelId>") or rows');
  if (!Number.isFinite(nearPct) || nearPct <= 0 || nearPct > 100) throw new Error('--near takes a percent between 0 and 100');
  if (tpd !== null && (!Number.isFinite(tpd) || tpd <= 0)) throw new Error('--tpd takes the tokens-per-day quota, a positive number');
  const series = [];
  // per model and minute; a Sum over a longer period is spread evenly over its minutes (an average, so peaks flatten)
  const models = new Map();
  const coarse = new Set();
  for (const p of points) {
    if (!models.has(p.model)) models.set(p.model, { minutes: new Map(), seen: new Set() });
    const m = models.get(p.model);
    m.seen.add(p.metric);
    const per = Math.max(1, Math.round(p.period / 60));
    if (per > 1) coarse.add(p.model);
    for (let k = 0; k < per; k++) {
      const t = Math.floor(p.t / 60) * 60 + k * 60;
      if (!m.minutes.has(t)) m.minutes.set(t, {});
      const row = m.minutes.get(t), f = FIELD[p.metric];
      row[f] = (row[f] || 0) + (p.metric === 'TimeToFirstToken' ? p.value : p.value / per);
    }
  }
  const findings = [];
  const add = (severity, model, id, message, advice, source = SOURCES.burndown) => findings.push({ severity, model, id, message, advice, source });
  const out = [...models].map(([model, { minutes, seen }]) => {
    const rows = [...minutes].sort(([a], [b]) => a - b).map(([t, r]) => ({ t, ...r }));
    const tot = f => rows.reduce((s, r) => s + (r[f] || 0), 0);
    const has = name => seen.has(name);
    const Q = lookup(quota, model), MT = lookup(maxTokens, model);
    const bd = has('EstimatedTPMQuotaUsage') ? null : burndownOf(model, burndown);
    const estOf = r => (bd ? (r.in || 0) + (r.cw || 0) + (r.out || 0) * bd.rate : r.est || 0);
    const ests = rows.map(estOf);
    series.push({ model, points: rows.map((r, i) => [r.t, ests[i]]) });
    const peakIdx = ests.indexOf(Math.max(...ests));
    const inv = tot('inv'), thr = tot('thr');
    const sumIn = tot('in'), sumCw = tot('cw'), sumOut = tot('out'), sumEst = has('EstimatedTPMQuotaUsage') ? tot('est') : null;
    const implied = sumEst !== null && sumOut > 0 ? (sumEst - sumIn - sumCw) / sumOut : null;
    const burn = sumEst !== null && sumIn + sumCw + sumOut > 0 ? sumEst / (sumIn + sumCw + sumOut) : null;
    const throttled = rows.filter(r => (r.thr || 0) > 0);
    const reserved = MT ? rows.map(r => (r.in || 0) + (r.cw || 0) + (r.inv || 0) * MT) : null;
    const rPeakIdx = reserved ? reserved.indexOf(Math.max(...reserved)) : -1;
    const ttfts = rows.filter(r => r.ttft !== undefined).map(r => r.ttft);
    const m = {
      model, minutes: rows.length, from: rows.length ? iso(rows[0].t) : null, to: rows.length ? iso(rows[rows.length - 1].t + 60) : null,
      requests: round(inv), throttles: round(thr), throttleShare: inv + thr > 0 ? round(thr / (inv + thr), 4) : null,
      clientErrors: has('InvocationClientErrors') ? round(tot('cerr')) : null, serverErrors: has('InvocationServerErrors') ? round(tot('serr')) : null,
      tokens: { input: round(sumIn), cacheWrite: has('CacheWriteInputTokenCount') ? round(sumCw) : null, cacheRead: has('CacheReadInputTokenCount') ? round(tot('cr')) : null, output: round(sumOut) },
      quotaUse: { source: !bd ? 'EstimatedTPMQuotaUsage' : bd.rate === 1 ? 'tokens (no estimate: output counted 1:1)' : `tokens (no estimate: output counted ${bd.rate}x, ${bd.from})`, total: round(sumEst ?? ests.reduce((a, b) => a + b, 0)), peakPerMinute: round(ests[peakIdx]), peakAt: rows.length ? iso(rows[peakIdx].t) : null, p95PerMinute: round(pct(ests, 0.95)) },
      quota: Q, peakUtilization: Q ? round(ests[peakIdx] / Q, 3) : null, p95Utilization: Q ? round(pct(ests, 0.95) / Q, 3) : null,
      impliedOutputBurndown: round(implied, 2), quotaPerToken: round(burn, 2),
      outputShareOfQuota: sumEst ? round((sumEst - sumIn - sumCw) / sumEst, 3) : null,
      ttftMs: ttfts.length ? { p50: round(pct(ttfts, 0.5)), p95: round(pct(ttfts, 0.95)) } : null,
      reservation: MT ? { maxTokens: MT, peakPerMinute: round(reserved[rPeakIdx]), peakAt: iso(rows[rPeakIdx].t), peakUtilization: Q ? round(reserved[rPeakIdx] / Q, 3) : null } : null,
    };

    if (bd && bd.rate === 1) add('note', model, 'no-estimate', 'No EstimatedTPMQuotaUsage for this model: quota use is counted from tokens with output at 1:1, which understates it for any model with an output burndown.', 'Add EstimatedTPMQuotaUsage to the queries (it is emitted for Converse, ConverseStream, InvokeModel and InvokeModelWithResponseStream), or give the model card\'s rate with --burndown.', SOURCES.metrics);
    else if (bd) add('note', model, 'no-estimate', `No EstimatedTPMQuotaUsage for this model: quota use is counted from tokens with output at ${bd.rate}x (${bd.from}).`, 'Add EstimatedTPMQuotaUsage to the queries: it is AWS\'s own count.', SOURCES.metrics);
    if (has('EstimatedTPMQuotaUsage') && !has('CacheWriteInputTokenCount') && sumOut > 0) add('note', model, 'no-cache-write', 'No CacheWriteInputTokenCount for this model: the implied output burndown includes any cache writes, so it is an upper bound.', 'Add CacheWriteInputTokenCount to the queries.', SOURCES.metrics);
    if (!Q) add('note', model, 'no-quota', `No quota given for this model: peak use is ${m.quotaUse.peakPerMinute} tokens a minute.`, `Pass --quota ${model}=TPM from Service Quotas (the tokens-per-minute quota for this model, on-demand or cross-Region).`, SOURCES.burndown);
    else if (ests[peakIdx] >= Q) add('error', model, 'quota-exceeded', `Estimated quota use reached ${m.quotaUse.peakPerMinute} tokens in the minute at ${m.quotaUse.peakAt}, ${Math.round(m.peakUtilization * 100)}% of the ${Q} TPM quota${has('EstimatedTPMQuotaUsage') ? '' : ' (from tokens, output 1:1)'}.`, 'Raise the quota, spread the load (cross-Region inference profiles, or keep this traffic on your own GPUs), or cut output tokens.');
    else if (ests[peakIdx] >= Q * nearPct / 100) add('warning', model, 'quota-near', `Peak estimated use is ${Math.round(m.peakUtilization * 100)}% of the ${Q} TPM quota (${m.quotaUse.peakAt}), p95 ${Math.round(m.p95Utilization * 100)}%; max_tokens reservations come on top of that.`, 'Ask for a quota increase before the next traffic step, or lower max_tokens.');
    if (thr > 0) {
      const under = Q ? throttled.filter(r => estOf(r) < Q * nearPct / 100) : [];
      add('warning', model, 'throttled', `${m.throttles} request(s) throttled in ${throttled.length} minute(s), ${round(m.throttleShare * 100, 1)}% of attempts${under.length ? `, ${under.length} of those minutes with estimated use under ${nearPct}% of the quota` : ''}.`,
        under.length ? 'Throttling below the estimated quota is the max_tokens reservation: input plus max_tokens is deducted when a request starts. Lower max_tokens toward the output you get (see the reservation check with --max-tokens).' : 'Raise the quota or spread the load.', SOURCES.burndown);
    }
    if (MT && Q && reserved[rPeakIdx] > Q) {
      const worst = rows[rPeakIdx], n = worst.inv || 0;
      const fit = n > 0 ? Math.floor((Q - (worst.in || 0) - (worst.cw || 0)) / n) : null;
      const avgOut = n > 0 ? (worst.out || 0) / n : null;
      add(thr > 0 ? 'error' : 'warning', model, 'reservation-over-quota', `With max_tokens ${MT}, the minute at ${iso(worst.t)} reserves up to ${round(reserved[rPeakIdx])} tokens (${round(worst.in || 0)} input${worst.cw ? ` + ${round(worst.cw)} cache write` : ''} + ${round(n)} requests × ${MT}), ${Math.round(reserved[rPeakIdx] / Q * 100)}% of the ${Q} TPM quota, while it settled at ${round(ests[rPeakIdx])}.`,
        fit !== null && fit > 0 ? `A max_tokens of at most ${fit} keeps that minute's reservations under the quota; its requests averaged ${round(avgOut)} output tokens${avgOut > fit ? ', more than that, so the quota itself must grow' : ''}.` : 'That minute\'s input alone fills the quota: raise the quota.', SOURCES.burndown);
    }
    if (m.clientErrors > 0) add('info', model, 'client-errors', `${m.clientErrors} request(s) ended in client-side errors; CloudWatch counts requests refused for exceeding a service quota there, not as throttles.`, 'Check the error codes in the gateway or invocation logs before reading the throttle count as the whole quota story.', SOURCES.metrics);
    if (implied !== null && implied >= 1.5 && sumOut > 0) add('info', model, 'output-burndown', `Each output token takes about ${round(implied, 1)} quota tokens here: output is ${round(sumOut / (sumIn + sumCw + sumOut) * 100, 1)}% of the tokens but ${round(m.outputShareOfQuota * 100, 1)}% of the quota used, and the quota runs out ${round(burn, 1)}x faster than the token count suggests.`, 'Size the quota on EstimatedTPMQuotaUsage, not on token counts; cap output (max_tokens, shorter answers) where it does not cost quality.', SOURCES.burndown);
    return m;
  });
  const daily = dailyUse(series, { tpd, nearPct });
  if (tpd) {
    const ALL = '(all models)', fmtN = v => Math.round(v).toLocaleString('en-US');
    const top = d => d.byModel.slice(0, 3).map(x => `${x.model} ${Math.round(x.share * 100)}%`).join(', ');
    const over = daily.days.filter(d => d.total >= tpd), near = daily.days.filter(d => d.total < tpd && d.total >= tpd * nearPct / 100);
    for (const d of over) add('error', ALL, 'daily-quota-exceeded', `${d.day} (UTC) used ${fmtN(d.total)} quota tokens across ${d.byModel.length} model${d.byModel.length === 1 ? '' : 's'}, ${Math.round(d.utilization * 100)}% of the ${fmtN(tpd)} tokens-per-day quota${d.partial ? ' in the part of the day the data covers' : ''}; the running total reached it in the minute at ${d.ranOutAt}. Largest: ${top(d)}.`,
      'Raise Cross-Model Max Tokens Per Day in Service Quotas for this account and Region, move the largest consumer to your own GPUs, another Region or account, or cut output tokens (burndown).', SOURCES.daily);
    const R = daily.rolling24h;
    if (!over.length && R.total >= tpd) add('warning', ALL, 'daily-quota-rolling', `No UTC day reached the ${fmtN(tpd)} tokens-per-day quota, but the 24 hours from ${R.from} to ${R.to} used ${fmtN(R.total)} (${Math.round(R.utilization * 100)}%). AWS's pages read here do not say when the day resets; if it is a rolling window, that stretch was throttled.`,
      'Check the quota\'s reset in Service Quotas or with AWS support, and keep the busiest 24 hours under it.', SOURCES.quotas);
    for (const d of near) add('warning', ALL, 'daily-quota-near', `${d.day} (UTC) used ${Math.round(d.utilization * 100)}% of the ${fmtN(tpd)} tokens-per-day quota${d.partial ? ' in the part of the day the data covers' : ''}, reaching ${nearPct}% at ${d.nearAt}. Largest: ${top(d)}.`,
      'Ask for a higher Cross-Model Max Tokens Per Day before the next traffic step: every model in the account and Region draws on it.', SOURCES.daily);
    const pk = daily.days.find(d => d.day === daily.peakDay);
    if (!daily.rolling24h.covered) add('note', ALL, 'daily-partial', `The data covers ${daily.hours} hours, less than a day: daily use is a lower bound${pk && pk.utilization !== null ? ` (${Math.round(pk.utilization * 100)}% of the quota so far on ${pk.day})` : ''}.`, 'Query at least 24 hours (one-minute or five-minute periods) to check the daily quota.', SOURCES.daily);
  }
  const RANK = { error: 0, warning: 1, info: 2, note: 3 };
  findings.sort((a, b) => RANK[a.severity] - RANK[b.severity]);
  const counts = { error: 0, warning: 0, info: 0, note: 0 };
  for (const f of findings) counts[f.severity]++;
  const ids = new Set(findings.map(f => f.id));
  return {
    kind: 'aiinfra.hybrid.bedrock-quota', version: 1, nearPct,
    verdict: ids.has('quota-exceeded') || ids.has('daily-quota-exceeded') ? 'over_quota' : ids.has('throttled') || ids.has('reservation-over-quota') ? 'throttled' : ids.has('quota-near') || ids.has('daily-quota-near') || ids.has('daily-quota-rolling') ? 'near_quota' : 'ok',
    counts, models: out.sort((a, b) => (b.peakUtilization ?? -1) - (a.peakUtilization ?? -1) || a.model.localeCompare(b.model)), daily, findings,
    scope: `CloudWatch ${NAMESPACE} runtime metrics per ModelId and minute${coarse.size ? ` (${[...coarse].join(', ')}: a period over a minute is spread evenly, so per-minute peaks are flattened)` : ''}. EstimatedTPMQuotaUsage is AWS's approximation of settled use; throttling follows reservations (input + max_tokens at the start), which CloudWatch does not publish. The reservation check is an upper bound: it holds every request of a minute at once. The tokens-per-day quota spans every model in one account and Region: run this once per Region, with every model's metrics, or daily use is understated.`,
  };
}
