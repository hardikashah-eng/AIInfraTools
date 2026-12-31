// Azure OpenAI in Microsoft Foundry: provisioned (PTU) deployments, their 429s and their spillover, from the Azure
// Monitor metrics you already have. A hybrid fleet that buys PTUs on Azure for a steady share of its traffic runs into
// three things the portal does not put side by side:
//   - utilization: "PTU deployment utilization = (PTUs consumed in the time period) / (PTUs deployed in the time
//     period)"; at 100% "the service returns HTTP 429 immediately" with retry-after and retry-after-ms
//     (provisioned-get-started). The metric is AzureOpenAIProvisionedManagedUtilizationV2; the V1 metric is deprecated
//     and "no longer recommended" (monitor-openai-reference);
//   - spillover: a provisioned deployment with spilloverDeploymentName (or a request with x-ms-spillover-deployment)
//     sends its non-200 answers (429 when PTUs are used up, 400 on long context, 500, 503) to a standard deployment of
//     the same model and version, billed at that deployment's token rates. The spilled requests show up only on the
//     standard deployment, as AzureOpenAIRequests with IsSpillover = True; the provisioned deployment's own count holds
//     only the requests it served (spillover-traffic-management). An alert on the PTU deployment's 429s stays quiet
//     while the overflow is paid at pay-as-you-go rates;
//   - idle PTUs: the hourly charge is for every PTU deployed, used or not.
//
// This reads Azure Monitor metric responses (`az monitor metrics list … -o json`, the Metrics REST API) split by
// ModelDeploymentName (and StatusCode, IsSpillover for requests), or rows from any export, plus optionally the
// deployment list (`az cognitiveservices account deployment list -o json`) for SKU, PTUs, model and spillover target.
// Per deployment: utilization peak, p95 and the time at 100%, requests by status, spilled requests received, and the
// spillover configuration checked against the prerequisites. Read-only, offline.

export const SOURCES = {
  metrics: 'https://learn.microsoft.com/azure/foundry/openai/monitor-openai-reference',
  spillover: 'https://learn.microsoft.com/en-us/azure/ai-services/openai/how-to/spillover-traffic-management',
  provisioned: 'https://learn.microsoft.com/azure/foundry/openai/how-to/provisioned-get-started',
};
export const NAMESPACE = 'Microsoft.CognitiveServices/accounts';
export const METRICS = {
  AzureOpenAIProvisionedManagedUtilizationV2: 'util',
  AzureOpenAIProvisionedManagedUtilization: 'utilV1', // deprecated: read only where a deployment has no V2 points
  AzureOpenAIRequests: 'requests',
};
// Cognitive Services HTTP request metrics the reference marks "Do not use for Azure OpenAI service"
export const LEGACY = ['BlockedCalls', 'ClientErrors', 'Latency', 'TotalErrors'];
export const DEFAULTS = { nearPct: 90, idlePct: 25, idleMinutes: 60 };
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const round = (v, d = 0) => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);
const iso = t => new Date(t * 1000).toISOString().replace('.000Z', 'Z');
const toSec = t => { const v = typeof t === 'number' ? (t > 1e12 ? t / 1000 : t) : Date.parse(String(t)) / 1000; return Number.isFinite(v) ? v : null; };
const nameOf = n => (record(n) ? n.value : n);
const bool = v => (v === true || /^true$/i.test(String(v)) ? true : v === false || /^false$/i.test(String(v)) ? false : null);
const pct = (xs, q) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)]; };

// ISO 8601 durations as Azure Monitor writes the interval (PT1M, PT5M, PT1H, P1D)
export function durationSec(d) {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i.exec(String(d || '').trim());
  if (!m || !(m[1] || m[2] || m[3] || m[4])) return null;
  return (Number(m[1] || 0) * 86400) + (Number(m[2] || 0) * 3600) + (Number(m[3] || 0) * 60) + Number(m[4] || 0);
}

// ---- inputs ------------------------------------------------------------------------------------------------------
// One or more Azure Monitor Metrics responses: { interval, value: [{ name: { value }, timeseries: [{ metadatavalues,
// data: [{ timeStamp, total, average, maximum, … }] }] }] }. Dimension names are matched without case: the service
// can return them lowercased.
export function fromAzureMonitor(doc) {
  const pages = Array.isArray(doc) ? doc : [doc];
  const points = [], skipped = [], legacy = new Set(), seriesCount = {};
  for (const page of pages) {
    if (!record(page) || !Array.isArray(page.value)) continue;
    const interval = durationSec(page.interval) || 60;
    for (const m of page.value) {
      if (!record(m)) continue;
      const name = nameOf(m.name);
      if (LEGACY.includes(name)) { legacy.add(name); continue; }
      const kind = METRICS[name];
      if (!kind) { skipped.push(`${name || 'a metric with no name'}: not a metric this reads`); continue; }
      const series = Array.isArray(m.timeseries) ? m.timeseries : [];
      seriesCount[name] = (seriesCount[name] || 0) + series.length;
      for (const ts of series) {
        const dims = {};
        for (const mv of Array.isArray(ts && ts.metadatavalues) ? ts.metadatavalues : []) if (record(mv)) dims[String(nameOf(mv.name) || '').toLowerCase()] = mv.value;
        const deployment = dims.modeldeploymentname;
        if (!deployment) { skipped.push(`${name}: a series not split by ModelDeploymentName (one figure for the whole resource)`); continue; }
        if (kind === 'requests' && dims.statuscode === undefined) skipped.push(`${name} ${deployment}: not split by StatusCode, so 429s and errors are not told apart`);
        for (const d of Array.isArray(ts.data) ? ts.data : []) {
          if (!record(d)) continue;
          const t = toSec(d.timeStamp);
          const v = kind === 'requests' ? d.total : d.maximum ?? d.average;
          if (t === null || v === null || v === undefined || !Number.isFinite(Number(v))) continue;
          points.push({ t, kind, deployment: String(deployment), status: dims.statuscode === undefined ? null : String(dims.statuscode), spill: bool(dims.isspillover), value: Number(v), interval, stat: kind === 'requests' ? 'Total' : d.maximum !== undefined && d.maximum !== null ? 'Maximum' : 'Average' });
        }
      }
    }
  }
  return { points, skipped, legacy: [...legacy], seriesCount };
}

// rows from any export: t (or timestamp), deployment (or ModelDeploymentName), metric, value, statusCode, isSpillover
export function fromRows(rows) {
  const points = [], skipped = [], legacy = new Set();
  rows.forEach((r, i) => {
    if (!record(r)) return;
    const metric = r.metric ?? r.MetricName ?? r.name;
    if (LEGACY.includes(metric)) { legacy.add(metric); return; }
    const t = toSec(r.t ?? r.timestamp ?? r.timeStamp ?? r.TimeGenerated), deployment = r.deployment ?? r.ModelDeploymentName ?? r.modelDeploymentName, value = Number(r.value ?? r.Value ?? r.total ?? r.Total ?? r.maximum ?? r.Maximum);
    if (t === null || !deployment || !(metric in METRICS) || !Number.isFinite(value)) { skipped.push(`row ${i + 1}: needs t, deployment, a metric this reads and a value`); return; }
    const status = r.statusCode ?? r.StatusCode ?? null, spill = r.isSpillover ?? r.IsSpillover;
    points.push({ t, kind: METRICS[metric], deployment: String(deployment), status: status === null ? null : String(status), spill: spill === undefined ? null : bool(spill), value, interval: Number(r.interval) || 60, stat: 'row' });
  });
  return { points, skipped, legacy: [...legacy], seriesCount: {} };
}

// `az cognitiveservices account deployment list -o json` (or { value: [...] }): name, sku { name, capacity },
// properties { model { name, version }, spilloverDeploymentName }
export function readDeployments(doc) {
  const list = Array.isArray(doc) ? doc : record(doc) && Array.isArray(doc.value) ? doc.value : null;
  if (!list) throw new Error('--deployments takes the deployment list as JSON: an array (az cognitiveservices account deployment list -o json) or { "value": [...] }');
  const out = new Map();
  for (const d of list) {
    if (!record(d) || !d.name) continue;
    const p = record(d.properties) ? d.properties : {}, sku = record(d.sku) ? d.sku : {}, model = record(p.model) ? p.model : {};
    const spill = p.spilloverDeploymentName ?? d.spilloverDeploymentName ?? null;
    out.set(String(d.name), { name: String(d.name), sku: sku.name ? String(sku.name) : null, capacity: Number.isFinite(Number(sku.capacity)) && sku.capacity !== null ? Number(sku.capacity) : null, model: model.name ?? null, version: model.version ?? null, spillover: spill ? String(spill) : null });
  }
  return out;
}
export const isProvisioned = sku => /provisioned/i.test(String(sku || ''));
export const isStandard = sku => /^(global|datazone)?standard$/i.test(String(sku || ''));
const zonal = sku => /^(global|datazone)provisioned/i.test(String(sku || ''));
const statusClass = s => { const n = Number(String(s ?? '').match(/^\d{3}/)?.[0]); return n === 429 ? '429' : n >= 200 && n < 300 ? '2xx' : n >= 400 && n < 500 ? '4xx' : n >= 500 && n < 600 ? '5xx' : 'other'; };

// ---- the analysis ------------------------------------------------------------------------------------------------
export function analyze(input, { deployments = null, nearPct = DEFAULTS.nearPct, idlePct = DEFAULTS.idlePct } = {}) {
  const { points = [], legacy = [], seriesCount = {} } = input;
  if (!points.length) throw new Error('no Azure OpenAI metric points split by ModelDeploymentName: give Azure Monitor metric responses (AzureOpenAIProvisionedManagedUtilizationV2, AzureOpenAIRequests) or rows');
  if (!Number.isFinite(nearPct) || nearPct <= 0 || nearPct > 100) throw new Error('--near takes a percent between 0 and 100');
  if (!Number.isFinite(idlePct) || idlePct < 0 || idlePct >= 100) throw new Error('--idle takes a percent from 0 to under 100');
  const by = new Map();
  const get = name => { if (!by.has(name)) by.set(name, { util: new Map(), utilV1: new Map(), interval: 60, req: { total: 0, '2xx': 0, '429': 0, '4xx': 0, '5xx': 0, other: 0, unknown: 0 }, spillIn: { total: 0, failed: 0, codes: {} }, throttledAt: new Set(), stats: new Set() }); return by.get(name); };
  for (const p of points) {
    const d = get(p.deployment);
    if (p.kind === 'util' || p.kind === 'utilV1') {
      const m = d[p.kind];
      m.set(p.t, Math.max(m.get(p.t) ?? -Infinity, p.value)); // several series for one deployment (a StreamType split): the highest
      d.interval = p.interval; d.stats.add(p.stat);
      continue;
    }
    if (p.spill === true) { // overflow another deployment sent here
      d.spillIn.total += p.value;
      if (p.status !== null && statusClass(p.status) !== '2xx') { d.spillIn.failed += p.value; d.spillIn.codes[p.status] = (d.spillIn.codes[p.status] || 0) + p.value; }
    }
    d.req.total += p.value;
    if (p.status === null) d.req.unknown += p.value;
    else { const c = statusClass(p.status); d.req[c] += p.value; if (c === '429' && p.value > 0) d.throttledAt.add(p.t); }
  }
  for (const [name, c] of deployments || []) if (isProvisioned(c.sku) || c.spillover) get(name); // listed PTU deployments with no data still get a row

  const findings = [];
  const add = (severity, deployment, id, message, advice, source) => findings.push({ severity, deployment, id, message, advice, source });
  const cfg = name => (deployments ? deployments.get(name) || null : null);
  // who spills into whom, from the deployment list
  const feeders = new Map();
  for (const c of deployments ? deployments.values() : []) if (c.spillover && isProvisioned(c.sku)) { if (!feeders.has(c.spillover)) feeders.set(c.spillover, []); feeders.get(c.spillover).push(c.name); }

  const rows = [...by].map(([name, d]) => {
    const c = cfg(name);
    const useV1 = !d.util.size && d.utilV1.size;
    const series = [...(useV1 ? d.utilV1 : d.util)].sort(([a], [b]) => a - b);
    const vals = series.map(([, v]) => v);
    const step = d.interval / 60;
    const peakIdx = vals.length ? vals.indexOf(Math.max(...vals)) : -1;
    const at100 = vals.filter(v => v >= 100).length, near = vals.filter(v => v >= nearPct && v < 100).length;
    const r = d.req, served = r.total - d.spillIn.total;
    const provisioned = c ? isProvisioned(c.sku) : vals.length > 0;
    const row = {
      deployment: name, sku: c ? c.sku : null, ptus: c && isProvisioned(c.sku) ? c.capacity : null, model: c ? c.model : null, version: c ? c.version : null,
      provisioned, spilloverTo: c ? c.spillover : null, spilloverFrom: feeders.get(name) || [],
      utilization: vals.length ? {
        metric: useV1 ? 'AzureOpenAIProvisionedManagedUtilization' : 'AzureOpenAIProvisionedManagedUtilizationV2', statistic: [...d.stats].join(', '), intervalMinutes: round(step, 2),
        from: iso(series[0][0]), to: iso(series[series.length - 1][0] + d.interval), samples: vals.length,
        peak: round(vals[peakIdx], 1), peakAt: iso(series[peakIdx][0]), p95: round(pct(vals, 0.95), 1), mean: round(vals.reduce((a, b) => a + b, 0) / vals.length, 1),
        minutesAt100: round(at100 * step), minutesNear: round(near * step),
      } : null,
      requests: r.total || d.spillIn.total ? {
        total: round(r.total), ok: round(r['2xx']), throttled: round(r['429']), clientErrors: round(r['4xx']), serverErrors: round(r['5xx']), unknownStatus: round(r.unknown),
        throttleShare: r.total > 0 ? round(r['429'] / r.total, 4) : null, throttledMinutes: round(d.throttledAt.size * step),
        spilledIn: round(d.spillIn.total), spilledInFailed: round(d.spillIn.failed), spilledInFailedCodes: d.spillIn.codes, servedDirectly: round(served),
      } : null,
    };
    const U = row.utilization, Q = row.requests;

    if (useV1) add('note', name, 'deprecated-utilization-metric', 'Utilization comes from AzureOpenAIProvisionedManagedUtilization, which Microsoft marks deprecated and no longer recommended.', 'Query AzureOpenAIProvisionedManagedUtilizationV2 instead (and move dashboards and alerts to it).', SOURCES.metrics);
    if (U && U.statistic === 'Average' && U.intervalMinutes >= 1) add('note', name, 'average-utilization', 'Utilization was exported as an Average: short bursts to 100% are smoothed away.', 'Query the Maximum aggregation (az monitor metrics list --aggregation Maximum) to see the minutes that throttled.', SOURCES.metrics);
    if (provisioned && !U) add('note', name, 'no-utilization', `${c && c.sku ? `A ${c.sku} deployment` : 'A provisioned deployment'} with no utilization points in the input.`, 'Add AzureOpenAIProvisionedManagedUtilizationV2 split by ModelDeploymentName (it is not exported by diagnostic settings: use the Metrics API or az monitor metrics list).', SOURCES.metrics);
    if (U && U.minutesAt100 > 0) add('warning', name, 'ptu-saturated', `Utilization reached ${U.peak}% (at ${U.peakAt}) and was at 100% or more for ${U.minutesAt100} minute${U.minutesAt100 === 1 ? '' : 's'}${row.ptus ? ` of ${row.ptus} PTUs` : ''}: at 100% the service answers 429 at once, with retry-after and retry-after-ms${row.spilloverTo ? `, and those requests spill over to ${row.spilloverTo}` : ''}.`,
      row.spilloverTo ? `Size the PTUs on the spilled traffic too (see ${row.spilloverTo}): every spilled request is billed at standard token rates.` : 'Add PTUs, set a spillover deployment, or lower max_tokens (utilization counts prompt plus max_tokens when a request is admitted).', SOURCES.provisioned);
    else if (U && U.minutesNear > 0) add('warning', name, 'ptu-near', `Utilization reached ${U.peak}% at ${U.peakAt} (${U.minutesNear} minute${U.minutesNear === 1 ? '' : 's'} at ${nearPct}% or more): the next burst throttles.`, 'Add PTUs or a spillover deployment before the next traffic step.', SOURCES.provisioned);
    if (Q && Q.throttled > 0 && provisioned) {
      if (c && !c.spillover) add('error', name, 'throttled-no-spillover', `${Q.throttled} request${Q.throttled === 1 ? '' : 's'} got 429 (${round(Q.throttleShare * 100, 2)}%, in ${Q.throttledMinutes} minute${Q.throttledMinutes === 1 ? '' : 's'}) and the deployment has no spilloverDeploymentName: they went back to the callers, whose SDKs retry after retry-after.`,
        'Set spilloverDeploymentName to a standard deployment of the same model and version (billed per token), send x-ms-spillover-deployment on the requests that may overflow, or add PTUs.', SOURCES.spillover);
      else add('warning', name, 'throttled', `${Q.throttled} request${Q.throttled === 1 ? '' : 's'} got 429 (${round(Q.throttleShare * 100, 2)}%, in ${Q.throttledMinutes} minute${Q.throttledMinutes === 1 ? '' : 's'})${c && c.spillover ? ` although spilloverDeploymentName is ${c.spillover}` : ''}.`,
        c ? 'Check the spillover target is healthy and matches the model and version; 429s that reach callers are retried by their SDKs.' : 'Give --deployments to see whether spillover is set; without it every 429 goes back to the caller.', c ? SOURCES.spillover : SOURCES.provisioned);
    }
    if (U && provisioned && U.samples * step >= DEFAULTS.idleMinutes && U.p95 !== null && U.p95 < idlePct) add('info', name, 'ptu-idle', `Utilization p95 is ${U.p95}% (peak ${U.peak}%) over ${round(U.samples * step / 60, 1)} hours${row.ptus ? ` on ${row.ptus} PTUs` : ''}: the hourly charge is for every PTU deployed.`,
      'Consider fewer PTUs, or route more steady traffic here from standard deployments.', SOURCES.provisioned);

    // spillover configuration against the prerequisites
    if (c && c.spillover && isProvisioned(c.sku)) {
      const t = deployments.get(c.spillover);
      if (!t) add('error', name, 'spillover-target-missing', `spilloverDeploymentName is ${c.spillover}, which is not in the deployment list: overflow has nowhere to go.`, 'Point it at a standard deployment in the same Foundry resource, or create that deployment.', SOURCES.spillover);
      else {
        if (!isStandard(t.sku)) add('error', name, 'spillover-target-not-standard', `The spillover target ${t.name} is ${t.sku || 'of unknown SKU'}, not a standard (pay-as-you-go) deployment.`, 'Spillover goes to a standard deployment of the same model and version: point it at one.', SOURCES.spillover);
        const mv = x => `${x.model ?? 'an unknown model'}${x.version ? ` ${x.version}` : ''}`;
        if ((c.model && t.model && c.model !== t.model) || (c.version && t.version && c.version !== t.version)) add('error', name, 'spillover-model-mismatch', `The spillover target ${t.name} runs ${mv(t)} and this deployment runs ${mv(c)}: spillover needs a standard deployment of the same model and version.`, 'Deploy that model and version as standard and point spilloverDeploymentName at it.', SOURCES.spillover);
      }
    }
    if (c && isProvisioned(c.sku) && !c.spillover && zonal(c.sku) && !(Q && Q.throttled > 0)) add('info', name, 'spillover-off', `A ${c.sku} deployment with no spilloverDeploymentName; Microsoft recommends spillover for all global and data zone provisioned deployments.`, 'Set spilloverDeploymentName to a standard deployment of the same model and version, unless 429s are what callers should see.', SOURCES.spillover);

    // overflow that arrived here
    if (Q && Q.spilledIn > 0) {
      const from = feeders.get(name) || [];
      const src = from.length === 1 ? from[0] : from.length ? from.join(', ') : null;
      add('warning', name, 'spillover-hidden', `${Q.spilledIn} request${Q.spilledIn === 1 ? '' : 's'} arrived here as spillover (IsSpillover = True)${src ? ` from ${src}${from.length > 1 ? ' (the metric does not say which)' : ''}` : ''}. They are billed at this deployment's token rates, and ${src ? `${src}'s` : 'the provisioned deployment\'s'} own AzureOpenAIRequests does not count them as 429s: an alert on its 429s misses this overflow.`,
        src ? `Alert on AzureOpenAIRequests split by IsSpillover here, and size ${src} on served plus spilled requests.` : 'Give --deployments to name the provisioned deployment that spills here; alert on AzureOpenAIRequests split by IsSpillover.', SOURCES.spillover);
      if (Q.spilledInFailed > 0) add('warning', name, 'spillover-failed', `${Q.spilledInFailed} of the spilled requests failed here too (${Object.entries(Q.spilledInFailedCodes).map(([k, v]) => `${k}: ${round(v)}`).join(', ')}): the caller got this deployment's answer.`,
        'Give this standard deployment enough quota (TPM) for the overflow, or add PTUs upstream.', SOURCES.spillover);
    }
    if (Q && Q.unknownStatus > 0 && provisioned) add('note', name, 'no-status-split', 'Some requests have no StatusCode: 429s cannot be told from successes.', 'Split AzureOpenAIRequests by StatusCode (and IsSpillover).', SOURCES.metrics);
    return row;
  });

  if (legacy.length) add('note', '(input)', 'legacy-metric', `${legacy.join(', ')} in the input: the reference marks these Cognitive Services HTTP metrics "Do not use for Azure OpenAI service". Skipped.`, 'Use AzureOpenAIRequests (by StatusCode) and the AzureOpenAI* latency metrics.', SOURCES.metrics);
  for (const [metric, n] of Object.entries(seriesCount)) if (n === 10) add('note', '(input)', 'maybe-top-10', `${metric} came back with exactly 10 series: Azure Monitor returns the top 10 series of a split by default, so some deployments or status codes may be missing.`, 'Raise the number of series returned (the Metrics API top parameter) and query again.', SOURCES.metrics);

  const RANK = { error: 0, warning: 1, info: 2, note: 3 };
  findings.sort((a, b) => RANK[a.severity] - RANK[b.severity]);
  const counts = { error: 0, warning: 0, info: 0, note: 0 };
  for (const f of findings) counts[f.severity]++;
  const ids = new Set(findings.map(f => f.id));
  const spilled = rows.reduce((s, r) => s + (r.requests ? r.requests.spilledIn : 0), 0);
  const throttled = rows.reduce((s, r) => s + (r.requests && r.provisioned ? r.requests.throttled : 0), 0);
  return {
    kind: 'aiinfra.hybrid.foundry-ptu', version: 1, nearPct, idlePct,
    verdict: ['spillover-target-missing', 'spillover-target-not-standard', 'spillover-model-mismatch'].some(i => ids.has(i)) ? 'misconfigured'
      : ids.has('throttled-no-spillover') || ids.has('throttled') ? 'throttled' : ids.has('ptu-saturated') || ids.has('spillover-hidden') ? 'saturated' : ids.has('ptu-near') ? 'near_capacity' : 'ok',
    counts, totals: { deployments: rows.length, provisioned: rows.filter(r => r.provisioned).length, throttled: round(throttled), spilled: round(spilled) },
    deployments: rows.sort((a, b) => (b.utilization ? b.utilization.peak : -1) - (a.utilization ? a.utilization.peak : -1) || a.deployment.localeCompare(b.deployment)),
    findings,
    scope: `Azure Monitor ${NAMESPACE} metrics per ModelDeploymentName${deployments ? ', with the deployment list' : ' (no --deployments: SKU, PTUs and spillover settings unknown)'}. Utilization is Microsoft's PTUs consumed over PTUs deployed per interval; requests are AzureOpenAIRequests by StatusCode and IsSpillover. Per-request x-ms-spillover-deployment headers are not visible in metrics, and spilled requests cannot be split by source when several provisioned deployments spill to one standard deployment. Run once per Foundry resource.`,
  };
}
