// TensorRT-LLM upgrade preflight. TensorRT-LLM's release notes tag each breaking change and deprecation inline: 1.3
// removed the TensorRT backend, `/perf_metrics`, `--fail_fast_on_attention_window_too_large` and Eagle `choices`, and
// deprecated several trtllm-serve options; 1.4 (a release candidate today, its deprecations dated 2026-11) renames
// the local-media environment variables, removes four others, rejects `format` and `device` in `--media_io_kwargs` and
// DoRA adapters at load, deprecates KV cache manager V1 and the C++ cache transceiver (UCX, MPI and MOONCAKE
// deployments must move to NIXL), and moves the disaggregated transfer protocol to version 6. A server that still uses
// one of these fails at startup, refuses requests, or quietly ignores a setting.
//
// This reads what a fleet already has (Kubernetes workloads whose containers run trtllm-serve, the YAML they pass as
// --config or --extra_llm_api_options, as a file or a ConfigMap, disaggregated configs, Prometheus scrape objects, LoRA
// adapter configs, and plain command lines) and reports, per server, the release-note entries between the version it
// runs today (--from, else its tensorrt-llm image tag) and the target. Read-only; nothing is started.
import path from 'node:path';
import { parseYaml, UsageError } from './cli.mjs';
import { words } from './drift.mjs';

export const NOTES = 'https://nvidia.github.io/TensorRT-LLM/latest/release-notes.html';
export const RELEASES = ['1.3.0', '1.4.0'];
// 1.4 is published as a release candidate (the notes build is 1.4.0rc8.dev202612210007; its deprecations say 2026-11)
export const CANDIDATE = ['1.4.0'];
export const SCOPE = 'Known TensorRT-LLM changes from the 1.3 and 1.4 release notes (1.4 is a release candidate and may still change): only what a command line, environment, config, probe or scrape shows; not a startup, engine or cluster check. Stage the upgrade before rollout.';
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);

// ---- versions ----------------------------------------------------------------------------------------------------
const VERSION = /^v?(\d+)\.(\d+)(?:\.(\d+))?(?:rc\d+(?:\.\w+)*)?$/;
export const vparse = t => { const m = typeof t === 'string' ? VERSION.exec(t.trim()) : null; return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : null; };
export const vcmp = (a, b) => { const x = vparse(a), y = vparse(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1; return 0; };

export function parseTarget(t) {
  const v = vparse(t);
  if (!v || /rc/.test(String(t))) throw new UsageError(`--target takes a TensorRT-LLM version such as 1.4 or 1.3.1 (got ${t})`);
  if (v[0] < 1 || (v[0] === 1 && v[1] < 3)) throw new UsageError(`--target must be 1.3 or later (got ${t}): the release notes checked start at 1.3`);
  const version = t.trim().replace(/^v/, '');
  return { version, through: RELEASES.filter(c => vcmp(c, version) <= 0).pop(), candidate: CANDIDATE.some(c => vcmp(c, version) <= 0), beyond: vcmp(version, '1.4.99999') > 0 };
}
export function parseFrom(f) {
  if (f === null || f === undefined) return null;
  if (!vparse(f)) throw new UsageError(`--from takes the TensorRT-LLM version the servers run today, such as 1.2 or 1.3.0 (got ${f})`);
  return String(f).trim().replace(/^v/, '');
}
// nvcr.io/nvidia/tensorrt-llm/release:1.3.0 → 1.3.0, :1.4.0rc5 → 1.4.0 (a candidate carries its release's changes);
// other images (Dynamo's tensorrtllm-runtime carries Dynamo's version), latest and digests only → null
export function imageVersion(image) {
  if (typeof image !== 'string') return null;
  const at = image.split('@')[0], slash = at.lastIndexOf('/'), colon = at.lastIndexOf(':');
  if (colon <= slash || !/(^|\/)tensorrt-llm\//i.test(at.slice(0, colon))) return null;
  const m = /^v?(\d+\.\d+(?:\.\d+)?)(?:rc\d+)?(?:$|[-+.])/.exec(at.slice(colon + 1));
  return m ? m[1] : null;
}

// ---- inputs ------------------------------------------------------------------------------------------------------
const SERVE = w => /(^|\/)trtllm-serve$/.test(w), BUILD = w => /(^|\/)trtllm-build$/.test(w);
// the words of a container's command and args: a whole shell string (sh -c "trtllm-serve …") is split
const argvOf = c => [].concat(c.command || [], c.args || []).map(String).flatMap(w => {
  const t = w.trim();
  if (!/\s/.test(t) || /^--[\w.-]+=/.test(t)) return [w];
  return t.startsWith('-') || /trtllm-(serve|build)\b/.test(t) ? words(t) : [w];
});
const envOf = e => {
  if (Array.isArray(e)) return Object.fromEntries(e.filter(x => record(x) && typeof x.name === 'string').map(x => [x.name, 'value' in x && !record(x.value) ? String(x.value) : null]));
  if (record(e)) return Object.fromEntries(Object.entries(e).map(([k, v]) => [k, record(v) || v === null || v === undefined ? null : String(v)]));
  return {};
};
const PROBES = ['livenessProbe', 'readinessProbe', 'startupProbe'];

// trtllm-serve's options: --a b, --a=b, bare --a (true), -c FILE; the subcommand (serve, disaggregated) and positionals
const norm = k => k.replace(/-/g, '_');
export function flagsOf(argv) {
  const i = argv.findIndex(w => SERVE(w) || BUILD(w));
  const rest = i >= 0 ? argv.slice(i + 1) : argv;
  const flags = {}, pos = [];
  for (let k = 0; k < rest.length; k++) {
    const w = rest[k];
    if (w === '--' || !w.startsWith('-') || /^-\d/.test(w)) { if (w !== '--') pos.push(w); continue; }
    let key = w.replace(/^--?/, ''), v;
    const eq = key.indexOf('=');
    if (eq >= 0) { v = key.slice(eq + 1); key = key.slice(0, eq); } else if (k + 1 < rest.length && !rest[k + 1].startsWith('-')) v = rest[++k]; else v = true;
    flags[norm(key)] = v;
  }
  const sub = ['serve', 'disaggregated', 'mm_embedding_serve', 'visual_gen'].includes(pos[0]) ? pos[0] : 'serve';
  return { flags, sub, positional: pos };
}

const server = (name, from, { argv = [], env = {}, image = null, probes = {}, namespace = '' } = {}) => {
  const { flags, sub } = flagsOf(argv);
  const config = typeof flags.config === 'string' ? flags.config : typeof flags.extra_llm_api_options === 'string' ? flags.extra_llm_api_options : sub === 'disaggregated' && typeof flags.c === 'string' ? flags.c : null;
  return { name, from, argv, flags, sub, build: argv.some(BUILD) && !argv.some(SERVE), env, image, probes, namespace, config };
};

// any workload: every container that runs trtllm-serve (or trtllm-build) or uses a tensorrt-llm image
function fromWorkload(doc, file) {
  const out = [];
  const meta = record(doc.metadata) ? doc.metadata : {};
  const owner = typeof meta.name === 'string' ? meta.name : path.basename(file);
  const namespace = typeof meta.namespace === 'string' ? meta.namespace : '';
  const visit = x => {
    if (Array.isArray(x)) { for (const v of x) visit(v); return; }
    if (!record(x)) return;
    if (Array.isArray(x.containers)) {
      for (const c of x.containers.filter(record)) {
        const argv = argvOf(c);
        if (!argv.some(w => SERVE(w) || BUILD(w)) && imageVersion(c.image) === null && !/(^|\/)tensorrt-llm\//i.test(String(c.image || ''))) continue;
        const probes = Object.fromEntries(PROBES.filter(k => record(c[k])).map(k => [k, c[k]]));
        out.push(server(`${owner}/${c.name || 'container'}`, doc.kind, { argv, env: envOf(c.env), image: typeof c.image === 'string' ? c.image : null, probes, namespace }));
      }
    }
    for (const [k, v] of Object.entries(x)) if (k !== 'containers' && k !== 'metadata') visit(v);
  };
  visit(doc.spec);
  return out;
}

// a ConfigMap value that holds a config: YAML or JSON text; anything else is not a config
const parseConfigText = text => {
  const t = String(text).trim();
  if (!t) return null;
  try { const v = t[0] === '{' ? JSON.parse(t) : parseYaml(t); return record(v) ? v : null; } catch { return null; }
};

// one file (or stdin) → servers, configs (LLM API YAML, disaggregated configs, adapter configs) and other documents
export function readInputs(text, file) {
  const name = file === '-' ? 'stdin' : path.basename(file);
  const t = text.trim();
  if (!t) throw new UsageError(`${file}: empty`);
  let docs;
  if (t[0] === '{' || t[0] === '[') { try { docs = [JSON.parse(t)]; } catch (e) { throw new UsageError(`${file}: not valid JSON (${e.message})`); } }
  else if (/^\s*([A-Za-z_][A-Za-z0-9_]*=|(env|export|mpirun|trtllm-llmapi-launch)\s|\S*trtllm-(serve|build)(\s|$))/.test(t) && !/^\s*[\w.-]+:\s/m.test(t)) docs = null;
  else docs = text.split(/^---\s*$/m).filter(d => d.trim()).map(parseYaml);
  if (!docs) {
    // a command line: leading NAME=value words are the environment
    const all = words(t), env = {};
    let i = 0;
    for (; i < all.length; i++) { const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(all[i]); if (all[i] === 'env' || all[i] === 'export') continue; if (!m) break; env[m[1]] = m[2]; }
    const argv = all.slice(i);
    if (!argv.some(w => SERVE(w) || BUILD(w))) throw new UsageError(`${file}: a command line must run trtllm-serve`);
    return { servers: [server(name, 'command', { argv, env })], configs: [], documents: [] };
  }
  const items = docs.flatMap(d => (record(d) && d.kind === 'List' && Array.isArray(d.items) ? d.items : Array.isArray(d) ? d : [d])).filter(record);
  const servers = [], configs = [], documents = [];
  for (const d of items) {
    const kind = typeof d.kind === 'string' ? d.kind : null;
    const dname = record(d.metadata) && typeof d.metadata.name === 'string' ? d.metadata.name : name;
    if (kind === 'ConfigMap') {
      for (const [k, v] of Object.entries(record(d.data) ? d.data : {})) {
        const c = /\.(ya?ml|json)$/i.test(k) && typeof v === 'string' ? parseConfigText(v) : null;
        if (c) configs.push({ file: `${dname}/${k}`, key: k, doc: c });
      }
      documents.push({ file: name, kind, name: dname, doc: d });
    } else if (kind && record(d.spec)) {
      servers.push(...fromWorkload(d, file));
      documents.push({ file: name, kind, name: dname, doc: d });
    } else if (!kind && !d.apiVersion && !('scrape_configs' in d)) configs.push({ file: name, key: name, doc: d });
    else documents.push({ file: name, kind: kind || 'values', name: dname, doc: d });
  }
  if (!servers.length && !configs.length && !documents.length) throw new UsageError(`${file}: no trtllm-serve server, config or manifest`);
  return { servers, configs, documents };
}

// ---- helpers -----------------------------------------------------------------------------------------------------
const flatten = (x, at = '', out = []) => {
  if (record(x)) { for (const [k, v] of Object.entries(x)) flatten(v, at ? `${at}.${k}` : k, out); return out; }
  if (Array.isArray(x)) { x.forEach((v, i) => flatten(v, `${at}[${i}]`, out)); return out; }
  out.push([at, x]); return out;
};
const get = (o, p) => p.split('.').reduce((x, k) => (record(x) ? x[k] : undefined), o);
const has = (o, p) => { const parts = p.split('.'), last = parts.pop(); const x = parts.length ? get(o, parts.join('.')) : o; return record(x) && last in x; };
const falsy = v => v === false || /^(false|0|no|off)$/i.test(String(v));
const truthy = v => v === true || /^(true|1|yes|on)$/i.test(String(v));
const isDisaggConfig = c => record(c) && (record(c.context_servers) || record(c.generation_servers));
const ROLE_CTX = /(^|[^a-z])(ctx|context|prefill)([^a-z]|$)/i, ROLE_GEN = /(^|[^a-z])(gen|generation|decode)([^a-z]|$)/i;
export const roleOf = s => (ROLE_CTX.test(s.name) ? 'context' : ROLE_GEN.test(s.name) ? 'generation' : null);
const DEFAULT_PROBE = { initialDelaySeconds: 0, periodSeconds: 10, failureThreshold: 3 };
// how long a probe lets a starting container run before it restarts it (startup, else liveness)
export function probeBudget(probes) {
  const p = probes.startupProbe || probes.livenessProbe;
  if (!p) return null;
  const n = (k) => (Number.isFinite(Number(p[k])) ? Number(p[k]) : DEFAULT_PROBE[k]);
  return { probe: probes.startupProbe ? 'startupProbe' : 'livenessProbe', seconds: n('initialDelaySeconds') + n('periodSeconds') * n('failureThreshold') };
}
const COLD_WARMUP_S = 195; // the 1.4 notes' example: four B200s, DeepSeek-V4-Flash TP4/EP4 eager, first warmup on a cold cache

// ---- rules -------------------------------------------------------------------------------------------------------
// kind: removed and changed apply when the server runs an older (or unknown) version and the target reaches the
// release; deprecated applies whenever the target reaches it (the setting is still on its way out).
const RENAMED_ENV = {
  TRTLLM_MEDIA_ALLOWED_LOCAL_PATH: 'TRTLLM_MEDIA_ALLOWED_INPUT_DIR',
  TRTLLM_DISALLOW_LOCAL_MEDIA_PATH: 'TRTLLM_MEDIA_DISABLE_PATH_RESPONSE',
};
const REMOVED_ENV = ['TLLM_VISUALGEN_MODELING2_H3', 'TRTLLM_GEN_FUSED_MOE_USE_FLASHINFER', 'TRTLLM_PRIMS_TS_SCOPED_WORKTILE', 'TLLM_EXECUTOR_PERIODICAL_RESP_IN_AWAIT'];

function serverRules(s) {
  const f = s.flags, env = s.env, out = [];
  const add = (since, kind, severity, id, setting, message, advice) => out.push({ since, kind, severity, id, setting, message, advice, source: NOTES });
  const envSet = k => k in env;

  // 1.3
  if (s.build || (typeof f.backend === 'string' && f.backend.toLowerCase() === 'tensorrt')) {
    add('1.3.0', 'removed', 'error', 'tensorrt-backend', s.build ? 'trtllm-build' : '--backend tensorrt', 'The 1.2 and 1.3 notes remove the TensorRT backend: trtllm-build and --backend tensorrt are gone, and TensorRT engines no longer load.', 'Serve the checkpoint with the PyTorch backend (the default); drop the engine build step.');
  } else if ('backend' in f) add('1.3.0', 'deprecated', 'warning', 'serve-deprecated-options', `--backend ${f.backend === true ? '' : f.backend}`.trim(), '1.3 deprecates trtllm-serve --backend.', 'Drop --backend (the PyTorch backend is the default).');
  for (const k of ['moe_cluster_parallel_size', 'metrics_log_interval']) if (k in f) add('1.3.0', 'deprecated', 'warning', 'serve-deprecated-options', k === 'metrics_log_interval' ? '--metrics-log-interval' : '--' + k, `1.3 deprecates trtllm-serve ${k === 'metrics_log_interval' ? '--metrics-log-interval' : '--' + k}.`, k === 'metrics_log_interval' ? 'Read the Prometheus metrics instead, and drop the option.' : 'Drop the option.');
  if ('fail_fast_on_attention_window_too_large' in f) add('1.3.0', 'removed', 'error', 'fail-fast-attention-window', '--fail_fast_on_attention_window_too_large', '1.3 removes trtllm-serve --fail_fast_on_attention_window_too_large as obsolete; a command line that still passes it may not start.', 'Drop the option.');
  const optedOut = truthy(env.TRTLLM_NO_USAGE_STATS) || truthy(env.DO_NOT_TRACK) || 'no_telemetry' in f;
  if (!optedOut && !s.build) add('1.3.0', 'changed', 'info', 'usage-telemetry', 'usage telemetry (default on)', 'From 1.3 TensorRT-LLM\'s usage telemetry is on by default; this server does not opt out (no TRTLLM_NO_USAGE_STATS=1, DO_NOT_TRACK=1 or --no-telemetry).', 'If the fleet must not send usage statistics (air-gapped or regulated sites), set TRTLLM_NO_USAGE_STATS=1 or pass --no-telemetry.');
  for (const [k, p] of Object.entries(s.probes)) {
    const g = record(p.httpGet) ? p.httpGet : null;
    if (g && String(g.path || '').split('?')[0] === '/perf_metrics') add('1.3.0', 'removed', 'error', 'perf-metrics-endpoint', `${k} GET /perf_metrics`, `1.3 removes /perf_metrics: this ${k} gets 404 and ${k === 'readinessProbe' ? 'the server never turns ready' : 'the pod restarts'}.`, 'Probe /health; for per-request metrics send the X-TRTLLM-return-metrics: 1 header.');
  }

  // 1.4 (release candidate)
  for (const [old, now] of Object.entries(RENAMED_ENV)) {
    if (!envSet(old)) continue;
    const v = env[old], both = envSet(now);
    if (old === 'TRTLLM_MEDIA_ALLOWED_LOCAL_PATH') {
      add('1.4.0', 'changed', both ? 'warning' : 'error', 'media-env-renamed', `env ${old}`, `1.4 renames ${old} to ${now}; the old name is no longer read, so local media paths are refused${both ? '' : ' until the new one is set'}.`, both ? `Drop ${old}; ${now} is already set.` : `Set ${now} to the same directory and drop ${old}.`);
    } else {
      const blocks = v === null || !(v === '' || v === '0');
      add('1.4.0', 'changed', blocks ? 'error' : 'warning', 'media-env-renamed', `env ${old}${v !== null ? '=' + v : ''}`, `1.4 renames ${old} to ${now}${blocks ? `; a VisualGen server refuses to start while ${old} is set to anything other than 0 or empty${v === null ? ' (its value comes from elsewhere and is not checked here)' : ''}` : '; at 0 or empty it is harmless but no longer read'}.`, `Set ${now} (1, 0 or empty) instead and drop ${old}.`);
    }
  }
  if (envSet('TRTLLM_MEDIA_DISABLE_PATH_RESPONSE') && env.TRTLLM_MEDIA_DISABLE_PATH_RESPONSE !== null && !['', '0', '1'].includes(env.TRTLLM_MEDIA_DISABLE_PATH_RESPONSE)) {
    add('1.4.0', 'changed', 'error', 'media-env-value', `env TRTLLM_MEDIA_DISABLE_PATH_RESPONSE=${env.TRTLLM_MEDIA_DISABLE_PATH_RESPONSE}`, '1.4\'s TRTLLM_MEDIA_DISABLE_PATH_RESPONSE accepts only 1, 0 or empty.', 'Set it to 1 or 0.');
  }
  const gone = REMOVED_ENV.filter(envSet);
  if (gone.length) add('1.4.0', 'removed', 'warning', 'removed-env', `env ${gone.join(', ')}`, `1.4 removes ${gone.join(', ')}: ${gone.length === 1 ? 'it has' : 'they have'} no effect${gone.some(k => k !== 'TLLM_EXECUTOR_PERIODICAL_RESP_IN_AWAIT' && k !== 'TRTLLM_PRIMS_TS_SCOPED_WORKTILE') ? ' and logs a one-time warning' : ''}${gone.includes('TLLM_VISUALGEN_MODELING2_H3') ? ' (MiniMax-H3 and FastH3 run only on Modeling V2)' : ''}${gone.includes('TRTLLM_GEN_FUSED_MOE_USE_FLASHINFER') ? ' (quantized TRTLLM-Gen MoE always uses native TRT-LLM kernels)' : ''}.`, `Drop ${gone.length === 1 ? 'it' : 'them'} from the deployment.`);
  if (typeof f.media_io_kwargs === 'string') {
    let kw = null; try { kw = JSON.parse(f.media_io_kwargs); } catch { kw = null; }
    const bad = record(kw) ? ['format', 'device'].filter(k => k in kw) : /["']?(format|device)["']?\s*:/.test(f.media_io_kwargs) ? ['format or device'] : [];
    if (bad.length) add('1.4.0', 'changed', 'error', 'media-io-kwargs', `--media_io_kwargs ${bad.join(', ')}`, '1.4 media loaders decode images as RGB PIL images and video as RGB uint8 arrays; format or device in the server\'s --media_io_kwargs prevents startup.', `Remove ${bad.join(' and ')} from --media_io_kwargs (and from request media_io_kwargs).`);
  }
  if (truthy(env.TRTLLM_DISAGG_ENABLE_INFLIGHT_CANCEL)) add('1.4.0', 'deprecated', 'warning', 'inflight-cancel-cpp-transceiver', 'env TRTLLM_DISAGG_ENABLE_INFLIGHT_CANCEL=1', '1.4 deprecates the C++ cache transceiver for the Python one, but in-flight cancellation (TRTLLM_DISAGG_ENABLE_INFLIGHT_CANCEL=1) still needs a supported C++ transceiver during the migration: moving this server to the Python transceiver loses it.', 'Keep the C++ transceiver while you rely on in-flight cancellation, and plan the move before it is removed.');
  const budget = probeBudget(s.probes);
  if (budget && budget.seconds < COLD_WARMUP_S && !s.build) add('1.4.0', 'changed', 'warning', 'cold-cache-warmup', `${budget.probe} (${budget.seconds} s)`,
    `On a cold cache 1.4's decoder warmup compiles kernels; the notes' example (four B200s, DeepSeek-V4-Flash TP4/EP4 eager) took ${COLD_WARMUP_S} s for the first warmup, and TLLM_PRIMTS_WARM_TIMEOUT lets the compile workers run up to 1800 s by default. This ${budget.probe} restarts the container after ${budget.seconds} s, which may be too short for a first start on a new node; how long depends on the model and kernels.`,
    'Give the first start more time (a startupProbe with a larger failureThreshold), or keep the kernel cache on a volume that survives restarts.');
  return out;
}

// configs: the LLM API YAML (--config / --extra_llm_api_options), disaggregated configs, LoRA adapter configs
function configRules(doc, { linkedFlags = null } = {}) {
  const out = [];
  const add = (since, kind, severity, id, setting, message, advice) => out.push({ since, kind, severity, id, setting, message, advice, source: NOTES });
  const spec = record(doc.speculative_config) ? doc.speculative_config : null;

  // 1.3
  if (spec) {
    for (const k of ['choices', 'eagle_choices']) if (k in spec) add('1.3.0', 'removed', 'error', 'eagle-choices', `speculative_config.${k}`, '1.3 removes the Eagle choices option.', `Remove speculative_config.${k}.`);
    for (const k of ['eagle3_one_model', 'mtp_eagle_one_model']) if (k in spec) add('1.3.0', 'removed', 'error', 'two-model-spec-decoding', `speculative_config.${k}`, `The 1.2 and 1.3 notes remove two-model speculative decoding and the ${k} field.`, `Remove speculative_config.${k} (one-model speculative decoding is what remains).`);
    if ('num_nextn_predict_layers' in spec) add('1.3.0', 'deprecated', 'warning', 'config-deprecated-fields', 'speculative_config.num_nextn_predict_layers', '1.3 deprecates MTPDecodingConfig.num_nextn_predict_layers.', 'Plan to remove it; see the 1.3 notes for its replacement.');
    const th = spec.acceptance_rate_threshold;
    if (th !== undefined && th !== null && Number(th) > 1) add('1.3.0', 'changed', 'error', 'acceptance-rate-threshold', `speculative_config.acceptance_rate_threshold: ${th}`, 'From 1.3 acceptance_rate_threshold is a fraction in [0, 1].', `Write it as a fraction (${Number(th) <= 100 ? Number(th) / 100 : 'between 0 and 1'}).`);
  }
  if ('disable_flashinfer_sampling' in doc) add('1.3.0', 'removed', 'error', 'trtllm-sampler', 'disable_flashinfer_sampling', '1.3 removes TRTLLMSampler and the disable_flashinfer_sampling option.', 'Remove disable_flashinfer_sampling.');
  if ('sampler_type' in doc) add('1.3.0', 'removed', 'warning', 'trtllm-sampler', `sampler_type: ${doc.sampler_type}`, '1.3 removes TRTLLMSampler: sampler_type is ignored with a warning.', 'Remove sampler_type.');
  if (String(get(doc, 'moe_config.backend') ?? '').toUpperCase() === 'TRITON') add('1.3.0', 'deprecated', 'warning', 'moe-triton-backend', 'moe_config.backend: TRITON', '1.3 deprecates the TRITON MoE backend.', 'Use moe_config.backend: CUTLASS on Hopper.');
  for (const p of ['torch_compile_config.enable_piecewise_cuda_graph', 'torch_compile_config.capture_num_tokens', 'perf_metrics_max_requests']) if (has(doc, p)) add('1.3.0', 'deprecated', 'warning', 'config-deprecated-fields', p, `1.3 deprecates ${p.split('.').pop()}.`, 'Plan to remove it; see the 1.3 notes.');
  if (String(doc.backend ?? '').toLowerCase() === 'tensorrt') add('1.3.0', 'removed', 'error', 'tensorrt-backend', 'backend: tensorrt', 'The 1.2 and 1.3 notes remove the TensorRT backend.', 'Use the PyTorch backend (the default).');
  if (record(doc.cache_transceiver_config) && !('kv_transfer_timeout_ms' in doc.cache_transceiver_config)) add('1.3.0', 'changed', 'info', 'kv-transfer-timeout', 'cache_transceiver_config.kv_transfer_timeout_ms (unset)', 'From 1.3 a KV cache transfer times out after 60 seconds by default.', 'Set cache_transceiver_config.kv_transfer_timeout_ms if transfers on this fabric can take longer.');
  if (isDisaggConfig(doc) && !flatten(doc).some(([p]) => p.split('.').pop() === 'internal_request_auth_key')) add('1.3.0', 'deprecated', 'warning', 'disagg-auth-key', 'internal_request_auth_key (unset)', '1.3 deprecates disaggregated serving without internal_request_auth_key.', 'Set internal_request_auth_key (from a Secret) for the disaggregated servers.');
  if (linkedFlags) {
    const clash = Object.entries(doc).filter(([k, v]) => !record(v) && !Array.isArray(v) && k in linkedFlags && linkedFlags[k] !== true && String(linkedFlags[k]) !== String(v));
    if (clash.length) add('1.3.0', 'changed', 'info', 'cli-overrides-yaml', clash.map(([k]) => '--' + k).join(', '), `From 1.3 trtllm-serve's command-line flags override the YAML config: ${clash.map(([k, v]) => `--${k} ${linkedFlags[k]} wins over ${k}: ${v}`).join('; ')}.`, 'Keep each setting in one place.');
  }

  // 1.4 (release candidate)
  if (doc.use_dora === true) add('1.4.0', 'changed', 'error', 'dora-adapter', 'use_dora: true', '1.4\'s PyTorch backend rejects DoRA adapters at load time.', 'Merge the adapter into the base weights, or use plain LoRA.');
  if (falsy(get(doc, 'kv_cache_config.use_kv_cache_manager_v2'))) add('1.4.0', 'deprecated', 'warning', 'kv-cache-manager-v1', 'kv_cache_config.use_kv_cache_manager_v2: false', '1.4 deprecates KV cache manager V1 (V2 is the default; V1 logs a one-time warning); removal comes after a 3-month migration.', 'Move to KV cache manager V2 (drop use_kv_cache_manager_v2: false) and test it before the removal.');
  const ct = record(doc.cache_transceiver_config) ? doc.cache_transceiver_config : null;
  if (ct) {
    if ('transceiver_runtime' in ct && (ct.transceiver_runtime === null || String(ct.transceiver_runtime).toUpperCase() === 'CPP')) add('1.4.0', 'deprecated', 'warning', 'cpp-cache-transceiver', `cache_transceiver_config.transceiver_runtime: ${ct.transceiver_runtime === null ? 'null' : ct.transceiver_runtime}`, '1.4 deprecates the C++ cache transceiver; the Python transceiver (transceiver_runtime: PYTHON) is the default.', 'Move to transceiver_runtime: PYTHON, which runs on NIXL with KV cache manager V2.');
    const legacy = flatten(ct).filter(([, v]) => typeof v === 'string' && ['UCX', 'MPI', 'MOONCAKE'].includes(v.toUpperCase()));
    for (const [p, v] of legacy) add('1.4.0', 'deprecated', 'warning', 'transceiver-to-nixl', `cache_transceiver_config.${p}: ${v}`, `1.4's default Python transceiver runs on the NIXL backend with KV cache manager V2, so UCX, MPI and MOONCAKE deployments must move to NIXL.`, 'Move this KV transfer to NIXL and test it on the fabric before the C++ transceiver is removed.');
  }
  return out;
}

// documents: probes and scrapes that still read /perf_metrics (ServiceMonitors, PodMonitors, scrape configs)
function documentRules(d) {
  const out = [];
  for (const [p, v] of flatten(d.doc)) {
    if (typeof v !== 'string' || !/(^|\/)perf_metrics(\?|$)/.test(v) || /\.(command|args)\[/.test(p) || /Probe\./.test(p)) continue;
    out.push({ since: '1.3.0', kind: 'removed', severity: 'warning', id: 'perf-metrics-endpoint', setting: `${p}: ${v}`, message: '1.3 removes /perf_metrics: whatever reads it here gets 404.', advice: 'Scrape /prometheus/metrics, or ask for per-request metrics with the X-TRTLLM-return-metrics: 1 header.', source: NOTES });
  }
  return out;
}

// ---- the preflight -----------------------------------------------------------------------------------------------
const RANK = { error: 0, warning: 1, info: 2 };
export function preflight({ servers = [], configs = [], documents = [] }, { target, from = null } = {}) {
  const t = parseTarget(target);
  const f = parseFrom(from);
  if (f !== null && vcmp(f, t.version) >= 0) throw new UsageError(`--from ${f} is not older than --target ${t.version}`);
  if (!servers.length && !configs.length && !documents.length) throw new UsageError('nothing to check');
  const applies = (r, current) => vcmp(t.version, r.since) >= 0 && (r.kind === 'deprecated' || current === null || vcmp(current, r.since) < 0);
  const seen = new Map();
  const srv = servers.map(s => {
    const n = (seen.get(s.name) || 0) + 1; seen.set(s.name, n);
    const image = imageVersion(s.image);
    const current = f ?? image;
    return { ...s, name: n > 1 ? `${s.name}#${n}` : s.name, role: roleOf(s), version: { current, source: f !== null ? 'flag' : image !== null ? 'image' : null } };
  });
  const findings = [];
  const keep = (rules, where, current) => {
    for (const r of rules.filter(x => applies(x, current))) {
      findings.push({ id: r.id, component: where, severity: r.severity, setting: r.setting, message: r.message, advice: r.advice, source: r.source, since: r.since, kind: r.kind, candidate: CANDIDATE.includes(r.since) });
    }
  };
  // a config named by a server's --config is checked at that server's version, with its flags; others at --from
  const base = p => path.basename(String(p));
  const linked = new Set();
  for (const s of srv) {
    keep(serverRules(s), s.name, s.version.current);
    if (!s.config) continue;
    const c = configs.find(x => x.key === base(s.config) || base(x.file) === base(s.config));
    if (!c) { s.configFound = false; continue; }
    s.configFound = true; linked.add(c);
    keep(configRules(c.doc, { linkedFlags: s.flags }), `${s.name} (${c.file})`, s.version.current);
  }
  for (const c of configs.filter(x => !linked.has(x))) keep(configRules(c.doc), c.file, f);
  for (const d of documents) keep(documentRules(d), `${d.file}${d.kind !== 'values' ? ` (${d.kind} ${d.name})` : ''}`, f);

  // across the fleet: context and generation servers of one namespace must run the same release from 1.4
  if (vcmp(t.version, '1.4.0') >= 0) {
    const groups = new Map();
    for (const s of srv.filter(x => x.role && !x.build)) { if (!groups.has(s.namespace)) groups.set(s.namespace, []); groups.get(s.namespace).push(s); }
    for (const [ns, g] of groups) {
      const roles = new Set(g.map(s => s.role));
      if (roles.size < 2) continue;
      const known = g.filter(s => s.version.current !== null), names = g.map(s => s.name).join(', ');
      const split = known.some(s => vcmp(s.version.current, '1.4.0') >= 0) && known.some(s => vcmp(s.version.current, '1.4.0') < 0);
      const before = g.some(s => s.version.current === null || vcmp(s.version.current, '1.4.0') < 0);
      if (split) findings.push({ id: 'disagg-protocol-skew', component: names, severity: 'error', setting: g.map(s => `${s.name}: ${s.version.current ?? 'unknown'}`).join(', '), message: `1.4 moves the disaggregated native transfer protocol to version 6, and these context and generation servers${ns ? ` in ${ns}` : ''} run releases on both sides of 1.4.`, advice: 'Use the same release on both roles.', source: NOTES, since: '1.4.0', kind: 'changed', candidate: true });
      else if (before) findings.push({ id: 'disagg-same-release', component: names, severity: 'warning', setting: 'context and generation roles', message: `1.4 moves the disaggregated native transfer protocol to version 6: a rolling upgrade that moves the context servers before the generation servers (or the other way round)${ns ? ` in ${ns}` : ''} leaves the two roles on different protocols.`, advice: 'Upgrade both roles together (use the same release on both roles), for example as one rollout of a new deployment.', source: NOTES, since: '1.4.0', kind: 'changed', candidate: true });
    }
  }
  findings.sort((a, b) => RANK[a.severity] - RANK[b.severity] || vcmp(a.since, b.since));
  const counts = { error: 0, warning: 0, info: 0 };
  for (const x of findings) counts[x.severity]++;
  const released = findings.filter(x => !x.candidate && x.severity === 'error').length;
  const done = srv.filter(s => s.version.current !== null && vcmp(s.version.current, t.version) >= 0).map(s => s.name);
  const missing = srv.filter(s => s.configFound === false).map(s => `${s.name} (${s.config})`);
  return {
    kind: 'aiinfra.inference.trtllm-preflight', version: 1, target: t.version, from: f, checksThrough: t.through, candidate: t.candidate,
    verdict: counts.error ? 'blocked' : counts.warning ? 'warnings' : 'no_known_incompatibilities', blocking: counts.error, blockingReleased: released, counts,
    servers: srv.map(s => ({ name: s.name, from: s.from, subcommand: s.build ? 'trtllm-build' : s.sub, role: s.role, image: s.image, config: s.config, version: s.version })),
    configs: configs.map(c => ({ file: c.file, linked: linked.has(c), disaggregated: isDisaggConfig(c.doc) })),
    documents: documents.map(d => ({ file: d.file, kind: d.kind, name: d.name })),
    findings,
    scope: SCOPE + (t.beyond ? ` Changes after 1.4 are not checked (target ${t.version}).` : '') + (done.length ? ` Servers already at or past ${t.version} have nothing to check: ${done.join(', ')}.` : '') +
      (missing.length ? ` Configs named by --config but not given as a --profile (not checked): ${missing.join(', ')}.` : ''),
  };
}
