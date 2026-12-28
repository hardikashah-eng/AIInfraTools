// vllm-ascend upgrade preflight. vLLM runs on Huawei Ascend NPUs through the vllm-ascend plugin
// (quay.io/ascend/vllm-ascend), which has its own release line and its own deprecation and configuration changes on
// top of vLLM's: AscendStore keys, Mooncake connectors and their P/D lease, Ascend-only additional_config fields and
// environment variables. `vllm-preflight` checks vLLM's changes; this checks vllm-ascend's, from its release notes:
//
// - v0.32.0rc1 (2026.11.10): Model Runner V2 is the default when VLLM_USE_V2_MODEL_RUNNER is unset.
// - v0.34.0rc1 (2026.12.03): Model Runner V1 removed (VLLM_USE_V2_MODEL_RUNNER=0, enable_block_verify,
//   draft_window_size and the V1-only speculative methods fail at startup); dynamic chunk size CPP
//   (profiling_chunk_config), DCP for GQA/MQA, SimpleCPUOffloadConnector and disable_padded_drafter_batch removed;
//   AscendStore's consumer_is_to_load / consumer_is_to_put replaced by enable_lookup / save_decode_cache (old keys
//   error); MooncakeConnectorV1 rejects kv_role="kv_both"; Mooncake V2 pull renews a lease (kv_lease_duration,
//   default 120, must match on Prefill and Decode) instead of the fixed 480 s timeout; new defaults for
//   pull_transfer_mode and quantized_all_reduce_config.min_numel; MiniMax-M2 no longer sets HCCL_OP_EXPANSION_MODE=AIV;
//   --prefix-cache-retention-interval now applies to Ascend hybrid caches and AscendStore.
// - v0.30.0.post1 (2026.12.04): "has a known issue and must not be used"; v0.30.0.post2 (2026.12.08) replaces it and
//   makes KV transfer QoS opt-in (no qos_priority leaves transport QoS untouched instead of forcing priority 1).
// - v0.35.0rc1 (2026.12.22): VLLM_ASCEND_LW_DEFER_LAST_SAVE removed from deployments (now the default);
//   MooncakeLayerwiseConnector and MooncakeHybridConnector deprecated for MooncakeConnectorV2 with use_layerwise;
//   additional_config.mix_placement deprecated (the transition release rejects mix_placement=true);
//   detector.token_repeat.consecutive_hits now counts steps, not tokens; "suffix" is listed as a speculative method.
//
// This reads what a fleet already has (Kubernetes workloads, profiles, command lines) and reports the changes each
// vllm-ascend engine will hit between the version it runs and the target, and the one that fails between two pods:
// prefill and decode with different Mooncake leases. Read-only: nothing is started or contacted.
import path from 'node:path';
import { parseYaml, UsageError } from './cli.mjs';
import { words, fromArgs, canon } from './drift.mjs';

export const SOURCE = 'https://docs.vllm.ai/projects/ascend/en/latest/user_guide/release_notes.html';
// the releases whose changes are checked, with their dates as the release notes give them. rc: a release candidate.
export const RELEASES = [
  { version: '0.30.0.post1', date: '2026-12-04', rc: false },
  { version: '0.30.0.post2', date: '2026-12-08', rc: false },
  { version: '0.32.0rc1', date: '2026-11-10', rc: true },
  { version: '0.34.0rc1', date: '2026-12-03', rc: true },
  { version: '0.35.0rc1', date: '2026-12-22', rc: true },
];
export const SCOPE = 'Static configuration check against the vllm-ascend release notes (v0.30.0.post1, v0.30.0.post2, v0.32.0rc1, v0.34.0rc1, v0.35.0rc1; the rc findings are marked candidate): what a manifest, flag, JSON setting or environment variable shows. Not a startup, NPU, driver or CANN check, and not vLLM\'s own changes (run vllm-preflight for those). Stage the upgrade before rollout.';
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);

// ---- versions ----------------------------------------------------------------------------------------------------
// 0.30.0 < 0.30.0.post1 < 0.30.0.post2 < 0.32.0rc1 < 0.32.0; a tag variant after - or _ (v0.32.0rc1-a3) is ignored
const VERSION = /^v?(\d+)\.(\d+)(?:\.(\d+))?(?:(rc)(\d+)|\.?post(\d+))?(?:$|[-+_])/i;
export const vparse = t => {
  const m = typeof t === 'string' ? VERSION.exec(t.trim()) : null;
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3] ?? 0), m[4] ? 0 : m[6] !== undefined ? 2 : 1, Number(m[5] ?? m[6] ?? 0)];
};
export const vcmp = (a, b) => { const x = vparse(a), y = vparse(b); for (let i = 0; i < 5; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1; return 0; };
const show = t => { const [a, b, c, s, n] = vparse(t); return `${a}.${b}.${c}${s === 0 ? `rc${n}` : s === 2 ? `.post${n}` : ''}`; };

// --target: 0.32, 0.34 or 0.35 (an rc or patch of them), or 0.30.0.post2 for engines staying on the 0.30 line
export function parseTarget(t) {
  if (!vparse(t)) throw new UsageError(`--target takes a vllm-ascend version: 0.30.0.post2, 0.32, 0.34 or 0.35 (an rc such as 0.35.0rc1 is fine; got ${t})`);
  const version = show(t), [maj, min] = vparse(version);
  const line = `${maj}.${min}`;
  if (line === '0.30' ? vcmp(version, '0.30.0.post2') < 0 : !['0.32', '0.34', '0.35'].includes(line))
    throw new UsageError(`--target must be 0.30.0.post2 or a 0.32, 0.34 or 0.35 release (got ${t}): the changes checked are those`);
  // a target like 0.34 (no rc) counts as at or past 0.34.0rc1
  const through = RELEASES.filter(r => vcmp(r.version, version) <= 0 && (line !== '0.30' || r.version.startsWith('0.30.'))).pop().version;
  return { version, line, through };
}
export function parseFrom(f) {
  if (f === null || f === undefined) return null;
  if (!vparse(f)) throw new UsageError(`--from takes the vllm-ascend version the engines run today, such as 0.30.0 or 0.32.0rc1 (got ${f})`);
  return show(f);
}
// quay.io/ascend/vllm-ascend:v0.32.0rc1, …/vllm-ascend:v0.30.0-a3 → the version; latest, digests, other images → null
const repoOf = image => { const at = String(image).split('@')[0], slash = at.lastIndexOf('/'), colon = at.lastIndexOf(':'); return colon > slash ? at.slice(0, colon) : at; };
export const isAscendImage = image => typeof image === 'string' && /(^|\/)vllm-ascend$/i.test(repoOf(image));
export function imageVersion(image) {
  if (!isAscendImage(image)) return null;
  const at = image.split('@')[0], slash = at.lastIndexOf('/'), colon = at.lastIndexOf(':');
  if (colon <= slash) return null;
  const tag = at.slice(colon + 1);
  return vparse(tag) ? show(tag) : null;
}

// ---- inputs ------------------------------------------------------------------------------------------------------
const argvOf = c => [].concat(c.command || [], c.args || []).map(String).flatMap(w => {
  const t = w.trim();
  if (!/\s/.test(t) || /^--[\w.-]+=/.test(t) || /^[[{]/.test(t)) return [w];
  return t.startsWith('--') || /\bvllm\b/.test(t) ? words(t) : [w];
});
const cut = a => { const i = a.indexOf('--'); return i < 0 ? a : a.slice(0, i); };
const runsVllm = a => a.some((w, i) => w === 'serve' && i > 0 && /(^|\/)vllm$/.test(a[i - 1])) || a.some(w => /vllm\.entrypoints/.test(w));
const FROM_SECRET = '(from a secret or config)';
function envOf(e, where) {
  if (e === undefined || e === null) return {};
  if (Array.isArray(e)) {
    const out = {};
    for (const x of e) {
      if (!record(x) || typeof x.name !== 'string') throw new UsageError(`${where}: env list items need a name`);
      out[x.name] = 'value' in x && !record(x.value) ? (x.value === null ? null : String(x.value)) : record(x.valueFrom) ? FROM_SECRET : null;
    }
    return out;
  }
  if (!record(e)) throw new UsageError(`${where}: env must be a mapping or a list of {name, value}`);
  return Object.fromEntries(Object.entries(e).map(([k, v]) => [k, record(v) ? FROM_SECRET : v === null || v === undefined ? null : String(v)]));
}

// a command line: leading NAME=value words (and env/export) are the environment
function fromCommand(text, name) {
  const all = words(text), env = {};
  let i = 0;
  for (; i < all.length; i++) {
    const w = all[i];
    if (w === 'env' || w === 'export') continue;
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(w);
    if (!m) break;
    env[m[1]] = m[2];
  }
  if (!runsVllm(all)) throw new UsageError(`${name}: not a profile, a manifest or a vllm serve command line`);
  return [{ name, workload: name, container: null, namespace: null, kind: 'command', image: null, args: cut(all.slice(i)), env, config: {}, labels: {}, model: null }];
}

const PROFILE_KEYS = ['name', 'namespace', 'image', 'model', 'args', 'env', 'config'];
const isProfile = x => record(x) && ('args' in x || 'env' in x || 'config' in x) && !('kind' in x) && !('apiVersion' in x) && !('spec' in x) && !('containers' in x);
export function fromProfile(p, name) {
  if (p.args !== undefined && (!Array.isArray(p.args) || !p.args.every(a => typeof a === 'string'))) throw new UsageError(`${name}: args must be an array of strings`);
  if (p.config !== undefined && !record(p.config)) throw new UsageError(`${name}: config must be a mapping of vLLM / vllm-ascend settings`);
  for (const k of ['name', 'namespace', 'image', 'model']) if (p[k] !== undefined && p[k] !== null && typeof p[k] !== 'string') throw new UsageError(`${name}: ${k} must be a string`);
  const extra = Object.keys(p).filter(k => !PROFILE_KEYS.includes(k));
  if (extra.length) throw new UsageError(`${name}: unknown profile field${extra.length > 1 ? 's' : ''} ${extra.join(', ')}`);
  return [{ name: p.name || name, workload: p.name || name, container: null, namespace: p.namespace || null, kind: 'profile', image: p.image || null,
    args: cut(p.args || []), env: envOf(p.env, name), config: p.config || {}, labels: {}, model: p.model || null }];
}

// Kubernetes manifests: every vllm-ascend container (a vllm-ascend image, or vllm serve with huawei.com/Ascend* NPUs)
export function fromManifest(doc, file) {
  const found = [];
  const visit = (x, ctx) => {
    if (!x || typeof x !== 'object') return;
    if (Array.isArray(x)) { for (const v of x) visit(v, ctx); return; }
    let c = ctx;
    if (typeof x.kind === 'string' && x.kind !== 'List' && (record(x.metadata) || record(x.spec))) {
      c = { kind: x.kind, resource: record(x.metadata) && typeof x.metadata.name === 'string' ? x.metadata.name : null,
        namespace: record(x.metadata) && typeof x.metadata.namespace === 'string' ? x.metadata.namespace : null, part: null, labels: {} };
    }
    if (record(x.metadata) && record(x.metadata.labels)) c = { ...c, labels: { ...c.labels, ...x.metadata.labels } };
    if (Array.isArray(x.containers)) for (const k of x.containers) if (record(k)) found.push({ k, ctx: c });
    for (const [key, v] of Object.entries(x)) {
      if (key === 'containers' || key === 'metadata') continue;
      visit(v, key === 'leaderTemplate' ? { ...c, part: 'leader' } : key === 'workerTemplate' && x.leaderTemplate ? { ...c, part: 'worker' } : c);
    }
  };
  visit(doc, { kind: null, resource: null, namespace: null, part: null, labels: {} });
  const npus = k => [k.resources?.limits, k.resources?.requests].filter(record).flatMap(Object.keys).some(r => /^huawei\.com\/ascend/i.test(r));
  return found.map(f => ({ ...f, argv: argvOf(f.k) }))
    .filter(({ k, argv }) => isAscendImage(k.image) || (npus(k) && runsVllm(argv)))
    .map(({ k, ctx, argv }) => ({
      name: [ctx.resource, ctx.part, k.name].filter(Boolean).join('/') || path.basename(file),
      workload: ctx.resource || path.basename(file), container: typeof k.name === 'string' ? k.name : null, namespace: ctx.namespace,
      kind: ctx.kind || 'manifest', image: typeof k.image === 'string' ? k.image : null, args: cut(argv), env: envOf(k.env, file), config: {}, labels: ctx.labels,
      model: typeof ctx.labels['llm-d.ai/model'] === 'string' ? ctx.labels['llm-d.ai/model'] : null,
    }));
}

// one --manifest or --profile file (or stdin) → its engines
export function readEngines(text, file) {
  const name = file === '-' ? 'stdin' : path.basename(file);
  const t = text.trim();
  if (!t) throw new UsageError(`${file}: empty`);
  let docs;
  if (/\.json$/i.test(file) || t[0] === '{' || t[0] === '[') {
    try { docs = [JSON.parse(t)]; } catch (e) { throw new UsageError(`${file}: not valid JSON (${e.message})`); }
  } else if (/\.ya?ml$/i.test(file) || /^\s*(apiVersion|kind|args|env|config|name|items):/m.test(t)) docs = text.split(/^---\s*$/m).filter(d => d.trim()).map(parseYaml);
  else return fromCommand(text, name);
  const items = docs.flatMap(d => (Array.isArray(d) && d.length && d.every(isProfile) ? d : [d]));
  if (items.some(d => !record(d) && !Array.isArray(d))) throw new UsageError(`${file}: not a profile, a manifest or a command line`);
  const ps = items.filter(isProfile), rest = items.filter(d => !isProfile(d));
  return [...ps.flatMap((d, i) => fromProfile(d, ps.length > 1 ? `${name}#${i + 1}` : name)), ...(rest.length ? fromManifest(rest, file) : [])];
}

// ---- settings ----------------------------------------------------------------------------------------------------
const parseJson = v => {
  if (record(v)) return v;
  if (typeof v === 'string' && v.trim().startsWith('{')) { try { const j = JSON.parse(v); return record(j) ? j : null; } catch { return null; } }
  return null;
};
// the first value of a key at any depth (lists too: MultiConnector's connectors), with its dotted path
const findDeep = (x, key, at = []) => {
  if (Array.isArray(x)) {
    for (let i = 0; i < x.length; i++) { const d = findDeep(x[i], key, [...at, String(i)]); if (d !== undefined) return d; }
    return undefined;
  }
  if (!record(x)) return undefined;
  for (const [k, v] of Object.entries(x)) {
    if (k === key) return { value: v, path: [...at, k].join('.') };
    const d = findDeep(v, key, [...at, k]);
    if (d !== undefined) return d;
  }
  return undefined;
};
const JSON_SETTINGS = ['kv_transfer_config', 'additional_config', 'speculative_config', 'scheduler_config', 'compilation_config'];
export function settingsOf(e) {
  const s = { ...Object.fromEntries(Object.entries(e.config || {}).map(([k, v]) => [canon(k), v])), ...fromArgs(e.args) };
  const json = {};
  for (const k of JSON_SETTINGS) if (s[k] !== undefined) json[k] = parseJson(s[k]) || {};
  // any other JSON-valued flag (--rejection-sampler-config '{…}') or mapping in a profile's config is searched too
  const rest = Object.fromEntries(Object.entries(s).filter(([k]) => !JSON_SETTINGS.includes(k)).map(([k, v]) => [k, parseJson(v)]).filter(([, v]) => v));
  const kv = json.kv_transfer_config || {};
  const extra = record(kv.kv_connector_extra_config) ? kv.kv_connector_extra_config : {};
  return { s, json, rest, kv, extra, model: e.model || (typeof s.model === 'string' ? s.model : null) || (typeof s.served_model_name === 'string' ? s.served_model_name : null) };
}
// where a key sits in any JSON setting: { value, setting: 'additional_config.x.y' }
const lookup = (st, key) => {
  if (st.s[key] !== undefined && !JSON_SETTINGS.includes(key)) return { value: st.s[key], setting: `--${key.replaceAll('_', '-')}` };
  for (const [k, v] of Object.entries({ ...st.json, ...st.rest })) {
    const d = findDeep(v, key);
    if (d !== undefined) return { value: d.value, setting: `${k}.${d.path}` };
  }
  return null;
};
// every string value of any connector setting (MultiConnector lists several connectors)
const connectorsOf = st => {
  const out = [];
  const walk = x => { if (Array.isArray(x)) x.forEach(walk); else if (record(x)) for (const [k, v] of Object.entries(x)) { if (k === 'kv_connector' && typeof v === 'string') out.push(v); else walk(v); } };
  walk(st.kv);
  return out;
};
const off = v => v === false || v === 0 || (typeof v === 'string' && /^(0|false|no|off)$/i.test(v.trim()));
const truthy = v => v === true || v === 1 || (typeof v === 'string' && /^(1|true|yes|on)$/i.test(v.trim()));
const setEnv = (e, k) => Object.prototype.hasOwnProperty.call(e.env, k);
const unseen = v => v === null || v === FROM_SECRET;

// ---- rules -------------------------------------------------------------------------------------------------------
// each: id, since (the release that brings it), severity, and a check that returns zero or more {setting, message,
// fix, severity?}. `targetLine` is the line the upgrade goes to (0.30, 0.32, 0.34 or 0.35).
const R = [];
const rule = (id, since, severity, check) => R.push({ id, since, severity, check });

rule('post1-do-not-use', '0.30.0.post1', 'error', () => []); // handled per engine version, below

rule('kv-qos-opt-in', '0.30.0.post2', 'info', (e, st, ctx) => {
  if (ctx.targetLine !== '0.30') return []; // whether the 0.32+ release candidates carry this is not stated
  if (!connectorsOf(st).some(c => /mooncake/i.test(c)) || st.extra.qos_priority !== undefined) return [];
  return [{ setting: 'kv_transfer_config.kv_connector_extra_config.qos_priority', message: 'KV transfer QoS is opt-in from 0.30.0.post2: with no qos_priority the transport QoS is left untouched instead of being forced to priority 1.', fix: 'Set qos_priority in kv_connector_extra_config if this transfer relied on priority 1.' }];
});

rule('model-runner-v2-default', '0.32.0rc1', 'info', (e, st, ctx) => {
  if (setEnv(e, 'VLLM_USE_V2_MODEL_RUNNER') || ctx.reaches('0.34.0rc1')) return []; // 0.34 removes V1: reported there
  return [{ setting: 'env VLLM_USE_V2_MODEL_RUNNER', message: 'Model Runner V2 is the default from 0.32.0rc1 when VLLM_USE_V2_MODEL_RUNNER is unset; this engine relies on the default.', fix: 'Set VLLM_USE_V2_MODEL_RUNNER=0 or =1 to choose explicitly while V1 is still there; 0.34 removes V1.' }];
});

rule('v1-runner-removed', '0.34.0rc1', 'error', e => {
  if (!setEnv(e, 'VLLM_USE_V2_MODEL_RUNNER')) return [];
  const v = e.env.VLLM_USE_V2_MODEL_RUNNER;
  if (unseen(v)) return [{ severity: 'warning', setting: 'env VLLM_USE_V2_MODEL_RUNNER', message: 'VLLM_USE_V2_MODEL_RUNNER comes from a reference whose value is not in the manifest. Model Runner V1 is removed in 0.34.0rc1: =0 now fails at startup.', fix: 'Make sure the value is not 0 or false, or drop the variable.' }];
  if (off(v)) return [{ setting: `env VLLM_USE_V2_MODEL_RUNNER=${v}`, message: 'This engine asks for Model Runner V1, which 0.34.0rc1 removes: it fails at startup.', fix: 'Drop the variable (V2 is the only runner) and retest on V2.' }];
  return [];
});
rule('block-verify-removed', '0.34.0rc1', 'error', (e, st) => {
  const f = lookup(st, 'enable_block_verify');
  return f ? [{ setting: f.setting, message: 'rejection_sampler_config.enable_block_verify is a Model Runner V1 setting that fails at startup from 0.34.0rc1.', fix: 'Use rejection_sampler_config.enable_entropy_verify instead.' }] : [];
});
rule('draft-window-size-removed', '0.34.0rc1', 'error', (e, st) => {
  const f = lookup(st, 'draft_window_size');
  return f ? [{ setting: f.setting, message: 'additional_config.draft_window_size is a Model Runner V1 setting that fails at startup from 0.34.0rc1.', fix: 'Remove draft_window_size.' }] : [];
});
rule('v1-spec-method', '0.34.0rc1', 'error', (e, st, ctx) => {
  const spec = st.json.speculative_config || {};
  const out = [];
  const method = typeof spec.method === 'string' ? spec.method : null;
  if (method === 'custom_class') out.push({ setting: 'speculative_config.method=custom_class', message: 'The custom_class speculative method is V1-only and fails at startup from 0.34.0rc1.', fix: 'Move to a speculative method Model Runner V2 supports.' });
  if (method === 'suffix') {
    if (ctx.targetLine === '0.34') out.push({ setting: 'speculative_config.method=suffix', message: 'The V1 suffix speculative method fails at startup on 0.34.0rc1.', fix: 'Turn suffix decoding off for 0.34, or go to 0.35, whose release candidate lists a "suffix" speculative method again (retest it there).' });
    else if (ctx.reaches('0.35.0rc1')) out.push({ severity: 'info', since: '0.35.0rc1', setting: 'speculative_config.method=suffix', message: '0.34.0rc1 removed the V1-only suffix method; 0.35.0rc1 lists a "suffix" speculative method again. The release notes do not say the two take the same settings.', fix: 'Stage suffix decoding on 0.35 and compare acceptance before rollout.' });
  }
  if (truthy(spec.parallel_drafting) && /eagle/i.test(method || '')) out.push({ setting: 'speculative_config.parallel_drafting', message: 'EAGLE parallel_drafting is V1-only and fails at startup from 0.34.0rc1.', fix: 'Remove parallel_drafting.' });
  return out;
});
rule('profiling-chunk-removed', '0.34.0rc1', 'error', (e, st) => {
  const f = lookup(st, 'profiling_chunk_config');
  return f ? [{ setting: f.setting, message: 'Dynamic chunk size chunked pipeline parallelism is removed in 0.34.0rc1, with scheduler_config.profiling_chunk_config and the legacy top-level profiling_chunk_config.', fix: 'Remove profiling_chunk_config.' }] : [];
});
rule('dcp-gqa-removed', '0.34.0rc1', 'warning', (e, st) => {
  const f = lookup(st, 'decode_context_parallel_size');
  const n = f ? Number(f.value) : NaN;
  return Number.isFinite(n) && n > 1 ? [{ setting: `${f.setting}=${f.value}`, message: 'Decode context parallelism for GQA and MQA models is removed in 0.34.0rc1. Whether this model is GQA/MQA cannot be read from the manifest.', fix: 'For a GQA or MQA model, set decode_context_parallel_size=1.' }] : [];
});
rule('simple-cpu-offload-removed', '0.34.0rc1', 'error', (e, st) => {
  const out = [];
  if (connectorsOf(st).includes('SimpleCPUOffloadConnector')) out.push({ setting: 'kv_transfer_config.kv_connector=SimpleCPUOffloadConnector', message: 'SimpleCPUOffloadConnector is removed in 0.34.0rc1.', fix: 'Use OffloadingConnector and unset VLLM_USE_SIMPLE_KV_OFFLOAD.' });
  if (setEnv(e, 'VLLM_USE_SIMPLE_KV_OFFLOAD')) out.push({ severity: 'warning', setting: 'env VLLM_USE_SIMPLE_KV_OFFLOAD', message: 'VLLM_USE_SIMPLE_KV_OFFLOAD selects the simple CPU offload path that 0.34.0rc1 removes.', fix: 'Unset VLLM_USE_SIMPLE_KV_OFFLOAD and use OffloadingConnector.' });
  return out;
});
rule('ascendstore-keys', '0.34.0rc1', 'error', (e, st) => [['consumer_is_to_load', 'enable_lookup'], ['consumer_is_to_put', 'save_decode_cache']].flatMap(([old, now]) => {
  const f = lookup(st, old);
  return f ? [{ setting: f.setting, message: `AscendStore's ${old} is replaced by ${now} in 0.34.0rc1; the legacy key now raises an error.`, fix: `Rename ${old} to ${now}.` }] : [];
}));
rule('padded-drafter-removed', '0.34.0rc1', 'error', (e, st) => (st.json.speculative_config && 'disable_padded_drafter_batch' in st.json.speculative_config
  ? [{ setting: 'speculative_config.disable_padded_drafter_batch', message: 'disable_padded_drafter_batch is removed from --speculative-config in 0.34.0rc1.', fix: 'Remove disable_padded_drafter_batch.' }] : []));
rule('mooncake-v1-kv-both', '0.34.0rc1', 'error', (e, st) => (connectorsOf(st).includes('MooncakeConnectorV1') && st.kv.kv_role === 'kv_both'
  ? [{ setting: 'kv_transfer_config.kv_role=kv_both', message: 'MooncakeConnectorV1 rejects kv_role="kv_both" at startup from 0.34.0rc1.', fix: 'Give prefill kv_producer and decode kv_consumer, or move to MooncakeConnectorV2.' }] : []));
rule('mooncake-abort-timeout', '0.34.0rc1', 'warning', e => (setEnv(e, 'VLLM_MOONCAKE_ABORT_REQUEST_TIMEOUT')
  ? [{ setting: 'env VLLM_MOONCAKE_ABORT_REQUEST_TIMEOUT', message: 'Mooncake V2 pull replaces the fixed 480-second timeout with heartbeat renewal of a lease (kv_lease_duration, default 120) in 0.34.0rc1; this variable is what the notes say to stop using.', fix: 'Set kv_connector_extra_config.kv_lease_duration (the same on prefill and decode) instead.' }] : []));
rule('pull-transfer-mode', '0.34.0rc1', 'info', (e, st) => (connectorsOf(st).includes('MooncakeConnectorV2') && st.extra.pull_transfer_mode === undefined
  ? [{ setting: 'kv_transfer_config.kv_connector_extra_config.pull_transfer_mode', message: 'pull_transfer_mode defaults to "request" from 0.34.0rc1. If this connector pulls, it changes mode.', fix: 'Set pull_transfer_mode: "batch" to keep the old behaviour.' }] : []));
rule('min-numel-default', '0.34.0rc1', 'info', (e, st) => {
  const f = lookup(st, 'quantized_all_reduce_config');
  return f && record(f.value) && f.value.min_numel === undefined ? [{ setting: `${f.setting}.min_numel`, message: 'quantized_all_reduce_config.min_numel defaults to null from 0.34.0rc1 (it was 16777216).', fix: 'Set min_numel: 16777216 to keep the old threshold.' }] : [];
});
rule('minimax-hccl-aiv', '0.34.0rc1', 'warning', (e, st) => (/minimax[-_]?m2/i.test(st.model || '') && !setEnv(e, 'HCCL_OP_EXPANSION_MODE')
  ? [{ setting: 'env HCCL_OP_EXPANSION_MODE', message: 'vllm-ascend no longer sets HCCL_OP_EXPANSION_MODE=AIV automatically for MiniMax-M2 in 0.34.0rc1; this engine does not set it.', fix: 'Set HCCL_OP_EXPANSION_MODE=AIV in the environment if the engine relied on it.' }] : []));
rule('prefix-retention-scope', '0.34.0rc1', 'info', (e, st) => {
  const v = st.s.prefix_cache_retention_interval;
  return v !== undefined && v !== null && !/^none$/i.test(String(v)) ? [{ setting: `--prefix-cache-retention-interval=${v}`, message: '--prefix-cache-retention-interval now also applies to Ascend hybrid caches and AscendStore (0.34.0rc1).', fix: 'Set it to None to keep the old behaviour there.' }] : [];
});

rule('lw-defer-env', '0.35.0rc1', 'warning', e => (setEnv(e, 'VLLM_ASCEND_LW_DEFER_LAST_SAVE')
  ? [{ setting: 'env VLLM_ASCEND_LW_DEFER_LAST_SAVE', message: 'The release notes say to remove VLLM_ASCEND_LW_DEFER_LAST_SAVE from deployments in 0.35.0rc1: the final layerwise save wait is now deferred by default.', fix: 'Remove VLLM_ASCEND_LW_DEFER_LAST_SAVE.' }] : []));
rule('mooncake-layerwise-deprecated', '0.35.0rc1', 'warning', (e, st) => connectorsOf(st).filter(c => c === 'MooncakeLayerwiseConnector' || c === 'MooncakeHybridConnector').map(c => (
  { setting: `kv_transfer_config.kv_connector=${c}`, message: `${c} is deprecated in 0.35.0rc1; removal is planned after one more deprecation cycle.`, fix: 'Migrate to MooncakeConnectorV2 and set kv_connector_extra_config.use_layerwise.' })));
rule('mix-placement', '0.35.0rc1', 'warning', (e, st) => {
  const f = lookup(st, 'mix_placement');
  if (!f) return [];
  return [{ setting: `${f.setting}=${f.value}`, message: truthy(f.value)
    ? 'additional_config.mix_placement is deprecated in 0.35.0rc1, and the transition release will reject mix_placement=true: this engine will then fail at startup.'
    : 'additional_config.mix_placement is deprecated in 0.35.0rc1.', fix: 'Plan to remove mix_placement before the transition release.' }];
});
rule('token-repeat-semantics', '0.35.0rc1', 'info', (e, st) => {
  const f = lookup(st, 'token_repeat');
  return f && record(f.value) && f.value.consecutive_hits !== undefined ? [{ setting: `${f.setting}.consecutive_hits=${f.value.consecutive_hits}`, message: 'detector.token_repeat.consecutive_hits counts over-threshold steps, not tokens, from 0.35.0rc1.', fix: 'Re-tune the anti-jitter settings.' }] : [];
});
export const RULES = R.map(({ id, since, severity }) => ({ id, since, severity }));

// ---- preflight ---------------------------------------------------------------------------------------------------
const RANK = { error: 0, warning: 1, info: 2 };
const isRc = v => vparse(v)[3] === 0;
const DEFAULT_LEASE = 120;

export function preflight(engines, { target, from = null } = {}) {
  const t = parseTarget(target), f = parseFrom(from);
  if (f && vcmp(f, t.version) >= 0) throw new UsageError(`--from (${f}) must be below --target (${t.version})`);
  const findings = [], seen = new Map();
  const list = engines.map(e => {
    const n = (seen.get(e.name) || 0) + 1; seen.set(e.name, n);
    const image = imageVersion(e.image);
    const current = f ?? image;
    return { ...e, name: n > 1 ? `${e.name}#${n}` : e.name, version: { current, source: f !== null ? 'flag' : image !== null ? 'image' : null } };
  });
  const add = (e, r, x) => {
    const since = x.since || r.since;
    findings.push({ id: r.id, severity: x.severity || r.severity, since, candidate: isRc(since) || isRc(t.version),
      ...(e.version.current ? {} : { assumed: true }), engine: e.name, workload: e.workload, container: e.container, setting: x.setting, message: x.message, fix: x.fix, source: SOURCE });
  };
  const out = list.map(e => {
    const st = settingsOf(e);
    const cur = e.version.current;
    const past = cur !== null && vcmp(cur, t.version) >= 0;
    // a release is crossed when it is above what the engine runs (unknown: every one) and at or below the target, on
    // the target's line: a 0.30.0.post2 target crosses only the 0.30 post releases
    const reaches = v => vcmp(v, t.version) <= 0 && (t.line !== '0.30' || v.startsWith('0.30.')) && (cur === null || vcmp(v, cur) > 0);
    if (cur && vparse(cur) && show(cur) === '0.30.0.post1') {
      const r = R.find(x => x.id === 'post1-do-not-use');
      add(e, r, { setting: `image ${e.image ?? `--from ${cur}`}`, message: 'vllm-ascend 0.30.0.post1 "has a known issue and must not be used" (release notes, 2026.12.04).', fix: 'Move to 0.30.0.post2 (2026.12.08) or a later release.' });
    }
    if (!past) for (const r of R) if (r.id !== 'post1-do-not-use' && reaches(r.since)) for (const x of r.check(e, st, { targetLine: t.line, reaches })) add(e, r, x);
    return { e, st, reaches, past };
  });

  // P/D: prefill and decode of one model in one namespace must agree on the Mooncake lease (0.34.0rc1)
  const groups = new Map();
  for (const o of out) {
    if (o.past || !o.reaches('0.34.0rc1') || !connectorsOf(o.st).some(c => /mooncake/i.test(c))) continue;
    const role = o.st.kv.kv_role;
    if (role !== 'kv_producer' && role !== 'kv_consumer') continue;
    const key = `${o.e.namespace ?? ''}|${o.st.model ?? ''}`;
    if (!groups.has(key)) groups.set(key, []);
    const raw = o.st.extra.kv_lease_duration;
    groups.get(key).push({ o, role, lease: raw === undefined || raw === null ? DEFAULT_LEASE : Number(raw), set: raw !== undefined && raw !== null });
  }
  const pairs = [];
  for (const [key, g] of groups) {
    const [ns, model] = key.split('|');
    if (!g.some(x => x.role === 'kv_producer') || !g.some(x => x.role === 'kv_consumer')) continue;
    const leases = [...new Set(g.map(x => x.lease))];
    pairs.push({ namespace: ns || null, model: model || null, prefill: g.filter(x => x.role === 'kv_producer').map(x => x.o.e.name), decode: g.filter(x => x.role === 'kv_consumer').map(x => x.o.e.name), leases });
    if (leases.length < 2) continue;
    const r = { id: 'kv-lease-mismatch', since: '0.34.0rc1', severity: 'error' };
    for (const x of g) add(x.o.e, r, { setting: `kv_transfer_config.kv_connector_extra_config.kv_lease_duration=${x.lease}${x.set ? '' : ' (default)'}`,
      message: `Prefill and decode of ${model || 'this model'}${ns ? ` in ${ns}` : ''} use different Mooncake leases (${g.map(y => `${y.o.e.name}: ${y.lease}${y.set ? '' : ' default'}`).join(', ')}). From 0.34.0rc1 kv_lease_duration must match on Prefill and Decode.`,
      fix: `Set the same kv_lease_duration on every prefill and decode engine of this model (the default is ${DEFAULT_LEASE}).` });
  }

  findings.sort((a, b) => RANK[a.severity] - RANK[b.severity] || a.engine.localeCompare(b.engine) || a.id.localeCompare(b.id));
  const counts = { error: 0, warning: 0, info: 0 };
  for (const x of findings) counts[x.severity]++;
  return {
    kind: 'aiinfra.inference.ascend-preflight', version: 1, target: t.version, from: f, checksThrough: t.through, candidate: isRc(t.through) || isRc(t.version),
    verdict: counts.error ? 'blocked' : counts.warning ? 'warnings' : 'no_known_incompatibilities', blocking: counts.error, counts,
    engines: out.map(({ e, st, past }) => ({ name: e.name, namespace: e.namespace, image: e.image, version: e.version, model: st.model, kvRole: typeof st.kv.kv_role === 'string' ? st.kv.kv_role : null,
      connectors: connectorsOf(st), status: past ? 'at-or-past-target' : 'checked' })),
    pd: pairs, findings, releases: RELEASES.map(r => ({ ...r, url: SOURCE })), scope: SCOPE,
  };
}
