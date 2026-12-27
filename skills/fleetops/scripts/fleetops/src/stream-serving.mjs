// Serving metrics that arrive by Prometheus remote_write → records, so a collector streams them like GPU exporters:
//   vLLM (and llm-d's vLLM pods)   vllm:* series        → serving records, one per pool per window
//   OpenTelemetry GenAI names      gen_ai_server_* and  → the same serving records (src/genai-metrics.mjs), one per model
//                                  gen_ai_client_*        per window, from targets that send no vllm:* series
//   LiteLLM proxy                  litellm_* series     → gateway records, one per gateway and model per window
//   AIInfraTools' LiteLLM plugin   aiinfra_* series     → the same gateway records (prefix breaks, re-prefilled tokens)
//
// Counters and histograms only mean something as differences, so each stream keeps the last snapshot it saw per
// (site, scrape target, model) and emits a record once a window of at least `windowS` (60 s) has passed. A counter
// that went down (the server restarted) starts a new window. vLLM series go through the same parser as a /metrics file
// import (fleetscope/src/calibrate.js: fromVllmMetrics), and KV in use the same way (adapters/live.mjs: kvUsageOf), so
// streamed and imported records match.
//
// The collector keeps only the series these read, and drops LiteLLM's per-user and per-key labels before sending
// (deploy/cloud/up.sh, the chart's collector): nothing here needs who made a request.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const Cal = require('../../fleetscope/src/calibrate.js');
import * as GenAI from './genai-metrics.mjs';
import { kvUsageOf } from './adapters/live.mjs';

export const VLLM_RE = /^vllm:/, GENAI_RE = /^gen_ai_(server|client)_/, GATEWAY_RE = /^(litellm_|aiinfra_(prefix_breaks|prefix_broken_tokens|dynamic_in_prefix))/;
const esc = v => String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
const lineOf = (name, labels, v) => `${name}{${Object.entries(labels).filter(([k]) => k !== '__name__').map(([k, x]) => `${k}="${esc(x)}"`).join(',')}} ${v}`;
const clean = r => { for (const k of Object.keys(r)) if (r[k] === undefined || (typeof r[k] === 'number' && !Number.isFinite(r[k]))) delete r[k]; return r; };

// series → Map key → Map t → [{ name, labels, v }], keyed by what identifies one stream
function group(series, re, keyOf) {
  const by = new Map();
  for (const s of series) {
    const name = s.labels.__name__;
    if (!name || !re.test(name)) continue;
    const key = keyOf(s.labels);
    for (const x of s.samples) {
      if (!Number.isFinite(x.v) && x.v !== Infinity) continue;
      const t = Math.round(x.t);
      if (!by.has(key)) by.set(key, new Map());
      const at = by.get(key);
      if (!at.has(t)) at.set(t, []);
      at.get(t).push({ name, labels: s.labels, v: x.v });
    }
  }
  return by;
}

// ---------- vLLM → serving ----------
// The pool: llm-d's InferenceService name, else an explicit pool label, else the model; one stream per scrape target.
const poolOf = L => L.llm_isvc_name || L.pool || L.model_name || L.instance || 'vllm';
const scopeLabels = L => ({ region: L.serving_region || L.region || undefined, infrastructureRegion: L.infrastructure_region || undefined, serviceType: L.service_type || undefined });
const vllmKey = (site, L) => JSON.stringify([site || L.site || '', L.instance || '', poolOf(L), L.model_name || '', scopeLabels(L)]);

export function seriesToServing(series, { site, state = new Map(), windowS = 60 } = {}) {
  const out = [];
  for (const [key, at] of group(series, VLLM_RE, L => vllmKey(site, L))) {
    for (const t of [...at.keys()].sort((a, b) => a - b)) {
      const rows = at.get(t), L = rows[0].labels, text = rows.map(r => lineOf(r.name, r.labels, r.v)).join('\n');
      const prev = state.get(key);
      if (!prev || t <= prev.t) { if (!prev) state.set(key, { t, text }); continue; }
      if (t - prev.t < windowS) continue;
      state.set(key, { t, text });
      const total = txt => Cal.parseProm(txt).filter(s => s.name === 'vllm:request_success_total' || s.name === 'vllm:e2e_request_latency_seconds_count').reduce((a, s) => a + s.value, 0);
      if (total(text) < total(prev.text)) continue; // the engine restarted: this snapshot opens the next window
      const base = { t, site: site || L.site, ...scopeLabels(L), pool: poolOf(L), model: L.model_name, node: L.Hostname || L.instance, windowS: t - prev.t, source: 'remote-write:vllm' };
      try {
        const m = Cal.fromVllmMetrics(text, { before: prev.text, windowS: t - prev.t });
        out.push(clean(Object.assign(base, { rate: m.rate, islMean: m.islMean, oslMean: m.oslMean, ttftP50: m.ttftP50, ttftP99: m.ttftP99, tpotP50: m.tpotP50, tpotP99: m.tpotP99, kvUsage: kvUsageOf(Cal.parseProm(text)), running: m.running, cachedShare: m.cachedShare })));
      } catch {
        // no request finished in the window: the pool was idle, which is worth a record too
        const now = Cal.parseProm(text), sum = n => now.filter(s => s.name === n).reduce((a, s) => a + s.value, 0);
        out.push(clean(Object.assign(base, { rate: 0, running: sum('vllm:num_requests_running'), queued: sum('vllm:num_requests_waiting'), kvUsage: kvUsageOf(now) }))); // KV: the engines' mean (adapters/live.mjs)
      }
    }
  }
  // GenAI names (a Collector's prometheusremotewrite exporter): one stream per scrape target; a target that also sends
  // vllm:* series is read from those above, so a pool is not counted twice
  const vllmTargets = new Set(series.filter(s => VLLM_RE.test(s.labels.__name__ || '')).map(s => `${s.labels.instance || ''}|${s.labels.job || ''}`));
  const genai = group(series.filter(s => !vllmTargets.has(`${s.labels.instance || ''}|${s.labels.job || ''}`)), GENAI_RE, L => JSON.stringify(['genai', site || L.site || '', L.instance || '', L.job || '']));
  for (const [key, at] of genai) {
    for (const t of [...at.keys()].sort((a, b) => a - b)) {
      const rows = at.get(t), L = rows[0].labels, text = rows.map(r => lineOf(r.name, r.labels, r.v)).join('\n');
      const prev = state.get(key);
      if (!prev || t <= prev.t) { if (!prev) state.set(key, { t, text }); continue; }
      if (t - prev.t < windowS) continue;
      state.set(key, { t, text });
      if (GenAI.requestsIn(text) < GenAI.requestsIn(prev.text)) continue; // the server restarted
      try {
        for (const r of GenAI.genaiRecords(text, { before: prev.text, windowS: t - prev.t, t })) out.push(clean(Object.assign(r, { site: site || L.site, node: L.Hostname || L.instance, source: `remote-write:${r.source}` })));
      } catch { /* no GenAI serving metric in this window's series */ }
    }
  }
  return out;
}

// ---------- LiteLLM → gateway ----------
// LiteLLM labels a model as requested_model (the name the client asked for, on nearly every metric), model_group or
// model / litellm_model_name (the deployment); our plugin labels it model. Counters come with prometheus_client's _total
// suffix.
const modelOf = L => L.requested_model || L.model_group || L.model || L.litellm_model_name || 'all';
const gwKey = (site, L) => [site || '', L.instance || '', modelOf(L)].join('|');

function snapshotOf(rows) {
  const sum = re => rows.filter(r => re.test(r.name)).reduce((a, r) => a + r.v, 0);
  const hist = base => {
    const by = new Map();
    for (const r of rows) if (r.name === `${base}_bucket`) { const le = r.labels.le === '+Inf' ? Infinity : +r.labels.le; by.set(le, (by.get(le) || 0) + r.v); }
    return by;
  };
  return {
    requests: sum(/^litellm_proxy_total_requests_metric_total$/) || sum(/^litellm_requests_metric_total$/),
    failed: sum(/^litellm_proxy_failed_requests_metric_total$/),
    tokensIn: sum(/^litellm_input_tokens_metric_total$/), tokensOut: sum(/^litellm_output_tokens_metric_total$/),
    tokensCached: sum(/^litellm_input_cached_tokens_metric_total$/), spend: sum(/^litellm_spend_metric_total$/),
    prefixBreaks: sum(/^aiinfra_prefix_breaks_total$/), prefixBrokenTokens: sum(/^aiinfra_prefix_broken_tokens_total$/),
    ttft: hist('litellm_llm_api_time_to_first_token_metric'), latency: hist('litellm_request_total_latency_metric'),
    llmLatency: hist('litellm_llm_api_latency_metric'),
  };
}
const histDelta = (cur, prev) => [...cur].map(([le, c]) => ({ le, count: c - (prev.get(le) || 0) }));
const q = (cur, prev) => { const h = Cal.histQuantiles(histDelta(cur, prev), [0.5, 0.99]); return h.count > 0 ? h.q : {}; };

export function seriesToGateway(series, { site, state = new Map(), windowS = 60 } = {}) {
  const out = [];
  for (const [key, at] of group(series, GATEWAY_RE, L => gwKey(site, L))) {
    for (const t of [...at.keys()].sort((a, b) => a - b)) {
      const rows = at.get(t), L = rows[0].labels, cur = snapshotOf(rows), prev = state.get(key);
      if (!prev || t <= prev.t) { if (!prev) state.set(key, { t, snap: cur }); continue; }
      if (t - prev.t < windowS) continue;
      state.set(key, { t, snap: cur });
      const p = prev.snap, d = k => cur[k] - p[k], w = t - prev.t;
      if (d('requests') < 0 || d('tokensIn') < 0 || d('prefixBreaks') < 0) continue; // the proxy restarted
      const n = d('requests'), ttft = q(cur.ttft, p.ttft), lat = q(cur.latency, p.latency), llm = q(cur.llmLatency, p.llmLatency);
      out.push(clean({
        t, site, gateway: L.instance ? `litellm@${L.instance}` : 'litellm', model: modelOf(L), windowS: w, source: 'remote-write:litellm',
        rate: n / w, failRate: n ? d('failed') / n : undefined,
        islMean: n ? d('tokensIn') / n : undefined, oslMean: n ? d('tokensOut') / n : undefined,
        cachedShare: d('tokensIn') ? d('tokensCached') / d('tokensIn') : undefined, spend: d('spend') || undefined,
        ttftP50: ttft[0.5], ttftP99: ttft[0.99], latencyP50: lat[0.5], latencyP99: lat[0.99], llmLatencyP50: llm[0.5],
        prefixBreaks: d('prefixBreaks') || undefined, prefixBrokenTokens: d('prefixBrokenTokens') || undefined,
      }));
    }
  }
  return out;
}
