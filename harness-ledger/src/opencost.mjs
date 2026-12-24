// What self-hosting costs per token, measured: OpenCost's inference cost tracking (INFERENCE_COST_ENABLED=true) for vLLM
// and llm-d deployments. Two sources, same numbers:
//   REST    GET <opencost>/inferenceCost/total?window=7d&aggregate=model_name,namespace&costBasis=allocation
//           → data.inferenceCosts["<model>:<namespace>"] { inputCostPerMillionTokens, outputCostPerMillionTokens,
//             cacheSavingsFraction, promptTokens, generationTokens, totalCost, allocationMethod, costBasis }
//   Prometheus  llm_cost_per_million_tokens{phase="prompt"|"generation", cost_basis, model_name, namespace} and
//           llm_cache_savings_fraction{model_name, namespace}
// The allocation basis (the default) includes idle and shared infrastructure and reconciles to the bill.
//
// OpenCost's prompt price is per delivered input token (cached ones included), so it already carries that model's own
// cache hit rate. Applied to a workload whose cache hit rate differs, it is turned into a price per prefilled token:
// prompt price / (1 − cacheSavingsFraction), charged on the workload's fresh input only (cache hits cost ~no compute).

export function fromRest(json, { model = null, namespace = null } = {}) {
  const d = (json && json.data) || json || {}, costs = d.inferenceCosts || (Array.isArray(d.inferenceCostSets) && d.inferenceCostSets.at(-1) && d.inferenceCostSets.at(-1).inferenceCosts) || {};
  const rows = Object.entries(costs).map(([key, v]) => {
    const [m, ns] = key.includes(':') ? [key.slice(0, key.lastIndexOf(':')), key.slice(key.lastIndexOf(':') + 1)] : [key, null];
    return { key, model: (v.properties && v.properties.modelName) || m, namespace: (v.properties && v.properties.namespace) || ns, costBasis: v.costBasis || 'allocation', input: v.inputCostPerMillionTokens, output: v.outputCostPerMillionTokens,
      blended: v.costPerMillionTokens, cacheSavings: v.cacheSavingsFraction ?? null, promptTokens: v.promptTokens, generationTokens: v.generationTokens, totalCost: v.totalCost, allocationMethod: v.allocationMethod || '' };
  });
  return pick(rows, { model, namespace });
}

// The model asked for: its exact name first. Only when no row has that name does the last path part match
// ("Llama-3.1-8B-Instruct" for "meta-llama/Llama-3.1-8B-Instruct"), and then it must name one model, because two orgs'
// models with the same last part are different deployments with different costs and are never averaged together.
function candidates(rows, { model, namespace }) {
  const inNs = rows.filter(r => !namespace || r.namespace === namespace);
  if (!model) return inNs;
  const exact = inNs.filter(r => r.model === model);
  if (exact.length) return exact;
  const tail = v => String(v).split('/').pop();
  const loose = inNs.filter(r => tail(r.model) === tail(model));
  const names = [...new Set(loose.map(r => r.model))];
  if (names.length > 1) throw new Error(`OpenCost has several models named like ${model} (${names.join(', ')}): pass the full name to --opencost-model`);
  return loose;
}

function pick(rows, { model, namespace }) {
  const cands = candidates(rows, { model, namespace });
  const ok = cands.filter(r => Number.isFinite(r.input) && Number.isFinite(r.output) && (r.input > 0 || r.output > 0));
  if (!ok.length) {
    const zero = cands;
    throw new Error(zero.length ? `OpenCost has ${zero.map(r => r.key).join(', ')} but no cost on it (allocationMethod "${zero[0].allocationMethod}"): check the pod's model label matches vLLM's model_name` : `no OpenCost inference cost${model ? ` for ${model}` : ''}${namespace ? ` in ${namespace}` : ''}; have: ${rows.map(r => r.key).join(', ') || 'nothing'}`);
  }
  if (ok.length > 1 && !model) throw new Error(`OpenCost has several models (${ok.map(r => r.key).join(', ')}): pass --opencost-model`);
  // several namespaces of one model: each price weighted by the tokens it prices. OpenCost's input price is per prompt
  // token and its output price per generation token (its docs' example: inputCost 28.40 ≈ 2.37 × 12M prompt tokens,
  // outputCost 14.10 = 4.70 × 3M generation tokens), and its cache savings are a share of prompt tokens. Weighting input
  // and cache by prompt tokens makes input / (1 − cacheSavings) the pooled input cost over the pooled prefilled tokens.
  // A row with no cache share counts as 0, as toSelfHostPrice reads one alone. With no token counts (the Prometheus
  // gauges carry none), every namespace weighs the same.
  if (ok.length === 1) return ok[0];
  const avg = (k, tokens) => {
    const w = ok.map(r => (Number(r[tokens]) > 0 ? Number(r[tokens]) : 0)), W = w.reduce((a, x) => a + x, 0);
    return ok.reduce((a, r, i) => a + (r[k] ?? 0) * (W > 0 ? w[i] / W : 1 / ok.length), 0);
  };
  return { key: ok.map(r => r.key).join('+'), model: ok[0].model, namespace: ok.map(r => r.namespace).join(','), costBasis: ok[0].costBasis, input: avg('input', 'promptTokens'), output: avg('output', 'generationTokens'), cacheSavings: avg('cacheSavings', 'promptTokens'), allocationMethod: ok[0].allocationMethod };
}

// A PromQL string literal: Prometheus parses double-quoted strings with Go's escaping rules (docs: querying/basics,
// "String literals"), so a backslash or quote in a label value is escaped, not dropped. JSON's escapes are a subset of Go's.
const promString = v => JSON.stringify(String(v));
// A PromQL range: Prometheus' duration format, units ms s m h d w y largest first (docs: querying/basics, "Time durations")
const PROM_DURATION = /^(?:\d+y)?(?:\d+w)?(?:\d+d)?(?:\d+h)?(?:\d+m)?(?:\d+s)?(?:\d+ms)?$/;
function promDuration(w) {
  const s = String(w);
  if (!s || !PROM_DURATION.test(s) || !/[1-9]/.test(s)) throw new Error(`--opencost-window "${s}" is not a Prometheus duration (like 24h, 7d or 1h30m)`);
  return s;
}

// Prometheus instant queries (the gauges OpenCost exports every collection interval; averaged over `window`)
export async function fromPrometheus(prom, { model = null, namespace = null, costBasis = 'allocation', window = '24h', fetcher = fetch, headers } = {}) {
  const range = promDuration(window);
  const labels = [model ? `model_name=${promString(model)}` : null, namespace ? `namespace=${promString(namespace)}` : null].filter(Boolean);
  const sel = [`cost_basis=${promString(costBasis)}`, ...labels].join(',');
  const q = async expr => { const r = await fetcher(`${prom.replace(/\/$/, '')}/api/v1/query?query=${encodeURIComponent(expr)}`, { headers }); if (!r.ok) throw new Error(`prometheus: HTTP ${r.status}`); const j = await r.json(); if (j.status !== 'success') throw new Error(`prometheus: ${j.error || j.status}`); return j.data.result; };
  const price = await q(`avg_over_time(llm_cost_per_million_tokens{${sel},phase=~"prompt|generation"}[${range}])`);
  const cache = await q(`avg_over_time(llm_cache_savings_fraction{${labels.join(',')}}[${range}])`);
  const rows = new Map();
  for (const s of price) { const k = `${s.metric.model_name}:${s.metric.namespace}`; if (!rows.has(k)) rows.set(k, { key: k, model: s.metric.model_name, namespace: s.metric.namespace, costBasis, allocationMethod: s.metric.allocation_method || '' }); rows.get(k)[s.metric.phase === 'prompt' ? 'input' : 'output'] = +s.value[1]; }
  for (const s of cache) { const r = rows.get(`${s.metric.model_name}:${s.metric.namespace}`); if (r) r.cacheSavings = +s.value[1]; }
  return pick([...rows.values()], { model, namespace });
}

// → economics' selfHostPrice: $ per million fresh (prefilled) input tokens, cache reads free, output as measured
export function toSelfHostPrice(r) {
  const f = Number.isFinite(r.cacheSavings) ? Math.min(0.99, Math.max(0, r.cacheSavings)) : 0;
  return { input: r.input / (1 - f), cacheRead: 0, output: r.output, source: `OpenCost ${r.costBasis} cost for ${r.model}${r.namespace ? ` in ${r.namespace}` : ''} (${r.allocationMethod || 'split unknown'}; its own cache hit ${(100 * f).toFixed(0)}%)`, opencost: r };
}
