// Config drift: the same model served at several sites (on-prem, a neocloud, a cloud region) with different engine
// settings. A gateway treats them as one model group, so a request's answer, its context limit, or whether a tool call
// parses at all depends on where it happened to land. Agents notice first: a different tool-call parser or a missing
// --enable-auto-tool-choice breaks tool calls only when traffic spills to the other site.
//
// Settings come from each site's engine arguments (the `vllm serve` command line, or a Kubernetes manifest's container
// args and image) and from vLLM's own report of its cache config (the vllm:cache_config_info labels in /metrics).
// They are compared per model; each differing setting is classed by what it changes:
//   behavior  the outputs can differ, or requests fail on one site only (precision, quantization, KV cache dtype,
//             context length, tokenizer or chat template, tool-call and reasoning parsers, structured output backend)
//   capacity  how much a replica carries and how fast (memory utilization, batch limits, chunked prefill, prefix
//             caching, speculative decoding, parallelism, block size)
//   other     anything else (logging, ports, names of things)
// Values a site derives from its hardware (number of KV blocks) are not drift and are left out.
import { parseYaml, parseProm } from './cli.mjs';

const ALIAS = { cache_dtype: 'kv_cache_dtype', model_name: 'model', served_model_name: 'served_model_name', quantization_method: 'quantization', tp: 'tensor_parallel_size', pp: 'pipeline_parallel_size' };
const BEHAVIOR = new Set(['model', 'image', 'revision', 'tokenizer', 'tokenizer_revision', 'tokenizer_mode', 'dtype', 'quantization', 'kv_cache_dtype', 'max_model_len', 'chat_template', 'chat_template_content_format',
  'tool_call_parser', 'enable_auto_tool_choice', 'reasoning_parser', 'guided_decoding_backend', 'structured_outputs_config', 'generation_config', 'override_generation_config', 'rope_scaling', 'rope_theta', 'hf_overrides',
  'trust_remote_code', 'calculate_kv_scales', 'served_model_name', 'max_logprobs', 'seed']);
const CAPACITY = new Set(['gpu_memory_utilization', 'max_num_seqs', 'max_num_batched_tokens', 'enable_chunked_prefill', 'enable_prefix_caching', 'prefix_caching_hash_algo', 'speculative_config', 'num_speculative_tokens',
  'tensor_parallel_size', 'pipeline_parallel_size', 'data_parallel_size', 'enable_expert_parallel', 'block_size', 'swap_space', 'cpu_offload_gb', 'kv_offloading_size', 'kv_offloading_backend', 'kv_transfer_config',
  'enforce_eager', 'compilation_config', 'cuda_graph_sizes', 'max_seq_len_to_capture', 'async_scheduling', 'scheduling_policy', 'enable_lora', 'max_loras', 'max_lora_rank', 'max_cpu_loras', 'long_prefill_token_threshold']);
const DERIVED = new Set(['num_gpu_blocks', 'num_cpu_blocks', 'num_gpu_blocks_override', 'engine', 'host', 'port', 'api_key', 'uvicorn_log_level', 'disable_log_requests', 'disable_log_stats', 'enable_log_requests']);

export const canon = k => { const s = String(k).replace(/^-+/, '').replace(/-/g, '_').toLowerCase(); return ALIAS[s] || s; };
export const classOf = k => (BEHAVIOR.has(k) ? 'behavior' : CAPACITY.has(k) ? 'capacity' : 'other');
const norm = v => {
  if (v === true || v === false || v == null) return v ?? null;
  const s = String(v).trim();
  if (/^(true|false)$/i.test(s)) return s.toLowerCase() === 'true';
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  return s;
};

// split a command line into words as a shell would: quotes anywhere in a word, backslash escapes and line ends
export function words(cmd) {
  const out = [], t = String(cmd);
  let w = null, q = null;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q === "'") { if (c === "'") q = null; else w += c; continue; }
    if (q === '"') { if (c === '"') q = null; else if (c === '\\' && i + 1 < t.length && '"\\$`'.includes(t[i + 1])) w += t[++i]; else w += c; continue; }
    if (c === '\\') { if (t[i + 1] === '\n') { i++; continue; } if (t[i + 1] === '\r' && t[i + 2] === '\n') { i += 2; continue; } w = (w ?? '') + (t[++i] ?? ''); continue; }
    if (c === "'" || c === '"') { q = c; w = w ?? ''; continue; }
    if (/\s/.test(c)) { if (w !== null) { out.push(w); w = null; } continue; }
    w = (w ?? '') + c;
  }
  if (w !== null) out.push(w);
  return out;
}

// engine arguments → settings. `vllm serve MODEL --flag v --bool --no-bool --k=v`, or the python -m entrypoint
export function fromArgs(list, image) {
  const s = {};
  const a = list.slice();
  const i = a.findIndex(w => w === 'serve');
  if (i >= 0 && a[i + 1] && !a[i + 1].startsWith('-')) s.model = a[i + 1];
  for (let k = 0; k < a.length; k++) {
    const w = a[k];
    if (!w.startsWith('--')) continue;
    let key = w.slice(2), v;
    const eq = key.indexOf('=');
    if (eq >= 0) { v = key.slice(eq + 1); key = key.slice(0, eq); }
    else if (k + 1 < a.length && !a[k + 1].startsWith('--')) v = a[++k];
    else if (key.startsWith('no-')) { key = key.slice(3); v = false; }
    else v = true;
    s[canon(key)] = norm(v);
  }
  if (image) s.image = image;
  return s;
}

// a Kubernetes manifest (Deployment, StatefulSet, LeaderWorkerSet, Pod, KServe/llm-d resources): the first container
// whose image or command mentions vllm, or the first container
export function fromManifest(doc) {
  const found = [];
  const walk = x => {
    if (!x || typeof x !== 'object') return;
    if (Array.isArray(x.containers)) found.push(...x.containers);
    for (const v of Object.values(x)) walk(v);
  };
  walk(doc);
  const c = found.find(k => /vllm/i.test(String(k.image || '') + ' ' + [].concat(k.command || [], k.args || []).join(' '))) || found[0];
  if (!c) throw new Error('no container in the manifest');
  return fromArgs([].concat(c.command || [], c.args || []).flatMap(w => (/\s/.test(String(w).trim()) && String(w).trim().startsWith('--') ? words(w) : [String(w)])), c.image || null);
}

// vllm:cache_config_info labels from a /metrics scrape, per model
export function fromMetrics(text) {
  const out = {};
  for (const x of parseProm(text)) {
    if (x.name !== 'vllm:cache_config_info') continue;
    const model = x.labels.model_name || 'model';
    out[model] = Object.assign(out[model] || {}, Object.fromEntries(Object.entries(x.labels).filter(([k]) => k !== 'model_name').map(([k, v]) => [canon(k), norm(v === 'None' ? null : v)])));
  }
  return out;
}

export function fromFile(text, name) {
  if (/\.(prom|metrics|txt)$/i.test(name) || /^# (HELP|TYPE) /m.test(text) || /^vllm:/m.test(text)) return { kind: 'metrics', perModel: fromMetrics(text) };
  if (/\.(ya?ml|json)$/i.test(name)) {
    const docs = /\.json$/i.test(name) ? [JSON.parse(text)] : text.split(/^---\s*$/m).filter(d => d.trim()).map(parseYaml);
    return { kind: 'manifest', settings: fromManifest(docs.length === 1 ? docs[0] : docs) };
  }
  return { kind: 'args', settings: fromArgs(words(text)) };
}

// one site's files merged: engine args and/or manifests, and metrics; the model is the served name when known
export function siteSettings(site, parsed, pick = null) {
  const s = {}, reported = new Set();
  let model = null;
  for (const p of parsed) {
    if (p.kind === 'metrics') {
      const ms = Object.keys(p.perModel);
      const m = pick ? ms.find(x => x === pick || x.endsWith('/' + pick)) : ms.length === 1 ? ms[0] : null;
      if (!m && ms.length > 1) throw new Error(`${site}: the scrape serves ${ms.join(', ')}; pick one with --model`);
      if (m) {
        for (const [k, v] of Object.entries(p.perModel[m])) if (!(k in s)) { s[k] = v; reported.add(k); }
        model = model || m;
        if (!('served_model_name' in s)) { s.served_model_name = m; reported.add('served_model_name'); }
      }
    } else for (const [k, v] of Object.entries(p.settings)) { s[k] = v; reported.delete(k); }
  }
  // the image is known or not; it has no default
  if ('image' in s) reported.add('image');
  return { site, model: s.served_model_name || model || s.model || pick || 'model', settings: s, reported };
}

// compare sites model by model (with --model, every site is that model)
export function compare(sites, { model: only = null, includeOther = false } = {}) {
  const byModel = new Map();
  for (const x of sites) {
    const m = only || x.model;
    if (!byModel.has(m)) byModel.set(m, []);
    byModel.get(m).push(x);
  }
  const result = [];
  for (const [model, list] of byModel) {
    const names = list.map(x => x.site);
    const keys = [...new Set(list.flatMap(x => Object.keys(x.settings)))].filter(k => !DERIVED.has(k)).sort();
    const diffs = [];
    for (const k of keys) {
      const vals = list.map(x => (k in x.settings ? x.settings[k] : undefined));
      const known = new Set(vals.filter(v => v !== undefined).map(v => JSON.stringify(v)));
      // a setting set on the command line at one site and left to the default at another is drift; a value only
      // reported by an engine (metrics) or an image tag says nothing about the sites that don't report it
      const setSomewhere = list.some(x => k in x.settings && !(x.reported && x.reported.has(k)));
      if (!(known.size > 1 || (setSomewhere && vals.includes(undefined)))) continue;
      const cls = classOf(k);
      if (cls === 'other' && !includeOther) continue;
      diffs.push({ key: k, class: cls, values: Object.fromEntries(names.map((n, i) => [n, vals[i] === undefined ? null : vals[i]])), why: cls === 'behavior' ? why(k) : null });
    }
    const order = ['behavior', 'capacity', 'other'];
    diffs.sort((a, b) => order.indexOf(a.class) - order.indexOf(b.class) || a.key.localeCompare(b.key));
    result.push({ model, sites: names, compared: keys.length, diffs, behavior: diffs.filter(d => d.class === 'behavior').length, capacity: diffs.filter(d => d.class === 'capacity').length });
  }
  return result;
}

// why a behavior difference matters, for the common ones
export function why(k) {
  return {
    kv_cache_dtype: 'an fp8 KV cache changes numerics: answers can differ between sites',
    dtype: 'different weight precision: answers can differ',
    quantization: 'a different quantization serves a different model in effect',
    max_model_len: 'a prompt that fits one site fails or is truncated on the other',
    tool_call_parser: 'tool calls parse on one site and come back as text on the other',
    enable_auto_tool_choice: 'tool_choice "auto" is refused where it is off: agents break only when routed there',
    reasoning_parser: 'reasoning content is split out on one site and inline on the other',
    chat_template: 'a different prompt format: answers differ, tools may not be offered the same way',
    guided_decoding_backend: 'structured output is enforced differently: JSON that validates on one site may not on the other',
    structured_outputs_config: 'structured output is enforced differently: JSON that validates on one site may not on the other',
    generation_config: 'different default sampling parameters',
    override_generation_config: 'different default sampling parameters',
    image: 'a different engine version: defaults, kernels and parsers change between releases',
    model: 'a different model or revision',
    revision: 'a different model revision',
    tokenizer: 'a different tokenizer',
    served_model_name: 'the gateway may route by this name',
    rope_scaling: 'a different context extension: long prompts behave differently',
  }[k] || null;
}
