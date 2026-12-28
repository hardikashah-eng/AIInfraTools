// vLLM upgrade preflight across a fleet's engine configs. Reads what a fleet already has (a `vllm serve` command
// line, Kubernetes manifests including LeaderWorkerSet and llm-d's DisaggregatedSet, or a JSON/YAML profile) and checks
// each engine for the known 0.34 changes (removed runner, removed quantization and models, new defaults for block size
// and GPU memory), 0.35 changes (removed flags, models and the lm-format-enforcer backend, opt-in vocabulary LoRA,
// entrypoints and TorchAO deprecated for 0.37, new image defaults) and 0.36 changes (EPLB with LoRA refused, GPTQ
// kernels replaced, nixl-cu12 dropped, Mamba prefix retention, ROCm 10.1 image; see vllm-036.mjs), then checks across them: prefill and decode roles
// of one model, and plain replicas of one model, whose effective KV block size will no longer match after the upgrade.
//
// A rule applies to an engine when its release is after the version the engine runs today (--from, else the vLLM
// image tag, else unknown: every rule) and at or before --target. Every rule comes from the vLLM release notes; each
// finding names its upstream pull request and the release that made the change (since).
import path from 'node:path';
import { parseYaml, UsageError } from './cli.mjs';
import { words, fromArgs, canon } from './drift.mjs';
import { check036, fleet036, NOTES_036 } from './vllm-036.mjs';

export const NOTES = 'https://newreleases.io/project/github/vllm-project/vllm/release/v0.34.0';
export const NOTES_035 = 'https://newreleases.io/project/github/vllm-project/vllm/release/v0.35.0';
export { NOTES_036 };
const PR = n => `https://github.com/vllm-project/vllm/pull/${n}`;
export const CHECKED = ['0.34.0', '0.35.0', '0.36.0'];
const LAST = CHECKED[CHECKED.length - 1];
const scopeOf = through => `Known vLLM changes through ${through} only, from the release notes: not startup, model, kernel or hardware validation. Run a staged startup before rollout.`;
export const SCOPE = scopeOf('0.34.0');
export const PLATFORMS = ['cuda', 'rocm'];
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const DEPRECATED = ['enable_layerwise_nvtx_tracing', 'capture_torch_profiler'];

// ---- versions ----------------------------------------------------------------------------------------------------
const VERSION = /^v?(\d+)\.(\d+)(?:\.(\d+))?$/;
export const vparse = t => { const m = typeof t === 'string' ? VERSION.exec(t.trim()) : null; return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : null; };
export const vcmp = (a, b) => { const x = vparse(a), y = vparse(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1; return 0; };

export function parseTarget(t) {
  const v = vparse(t);
  if (!v) throw new UsageError(`--target takes a vLLM version such as 0.34 or 0.35.1 (got ${t})`);
  if (v[0] === 0 && v[1] < 34) throw new UsageError(`--target must be 0.34 or later (got ${t}): the checks cover the changes in ${CHECKED.join(' and ')}`);
  const version = t.trim().replace(/^v/, '');
  // the last release whose changes are checked, at or below the target
  const through = CHECKED.filter(c => vcmp(c, version) <= 0).pop();
  return { version, beyond: vcmp(version, `${LAST.split('.').slice(0, 2).join('.')}.99999`) > 0, through };
}

// the version an engine runs today: --from for all, else the tag of a vLLM image (vllm/vllm-openai:v0.34.1)
export function parseFrom(f) {
  if (f === null || f === undefined) return null;
  if (!vparse(f)) throw new UsageError(`--from takes the vLLM version the engines run today, such as 0.33 or 0.34.1 (got ${f})`);
  return String(f).trim().replace(/^v/, '');
}
export function imageVersion(image) {
  if (typeof image !== 'string') return null;
  const at = image.split('@')[0], slash = at.lastIndexOf('/'), colon = at.lastIndexOf(':');
  if (colon <= slash) return null;
  const repo = at.slice(0, colon), tag = at.slice(colon + 1);
  if (!/(^|\/)vllm(-openai(-rocm)?)?$/i.test(repo)) return null;
  const m = /^v?(\d+\.\d+(?:\.\d+)?)(?:$|[-+])/.exec(tag);
  return m ? m[1] : null;
}

// ---- inputs ------------------------------------------------------------------------------------------------------
// the words of a container's command and args: a whole shell string (sh -c "vllm serve …") or an "--a b" item is split
const argvOf = c => [].concat(c.command || [], c.args || []).map(String).flatMap(w => {
  const t = w.trim();
  if (!/\s/.test(t) || /^--[\w.-]+=/.test(t)) return [w];
  return t.startsWith('--') || /\bvllm\b/.test(t) ? words(t) : [w];
});
// everything after a bare -- is not an engine flag
const cut = a => { const i = a.indexOf('--'); return i < 0 ? a : a.slice(0, i); };
const isServe = a => a.some((w, i) => w === 'serve' && i > 0 && /(^|\/)vllm$/.test(a[i - 1])) || a.some(w => /vllm\.entrypoints/.test(w));

const envValue = v => (v === null || v === undefined ? null : String(v));
function envOf(e, where) {
  if (e === undefined || e === null) return {};
  if (Array.isArray(e)) {
    const out = {};
    for (const x of e) {
      if (!record(x) || typeof x.name !== 'string') throw new UsageError(`${where}: env list items need a name`);
      out[x.name] = 'value' in x ? envValue(x.value) : null; // valueFrom: set, value unknown
    }
    return out;
  }
  if (!record(e)) throw new UsageError(`${where}: env must be a mapping or a list of {name, value}`);
  return Object.fromEntries(Object.entries(e).map(([k, v]) => [k, record(v) ? null : envValue(v)]));
}

// a command line: leading NAME=value words (and env/export) are the environment
export function fromCommand(text, name) {
  const all = words(text), env = {};
  let i = 0;
  for (; i < all.length; i++) {
    const w = all[i];
    if (w === 'env' || w === 'export') continue;
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(w);
    if (!m) break;
    env[m[1]] = m[2];
  }
  return [{ name, kind: 'command', args: cut(all.slice(i)), env }];
}

const PROFILE_KEYS = ['name', 'role', 'platform', 'model', 'args', 'env', 'config'];
const isProfile = x => record(x) && ('args' in x || 'env' in x || 'config' in x) && !('kind' in x) && !('apiVersion' in x) && !('spec' in x) && !('containers' in x);

export function fromProfile(p, name) {
  if (!isProfile(p)) throw new UsageError(`${name}: a profile is {name?, role?, platform?, model?, args: [...], env: {...}, config: {...}}`);
  if (p.args !== undefined && (!Array.isArray(p.args) || !p.args.every(a => typeof a === 'string'))) throw new UsageError(`${name}: args must be an array of strings`);
  if (p.config !== undefined && !record(p.config)) throw new UsageError(`${name}: config must be a mapping of vLLM settings`);
  for (const k of ['name', 'role', 'platform', 'model']) if (p[k] !== undefined && p[k] !== null && typeof p[k] !== 'string') throw new UsageError(`${name}: ${k} must be a string`);
  if (p.platform && !PLATFORMS.includes(p.platform)) throw new UsageError(`${name}: platform must be cuda or rocm (got ${p.platform})`);
  const extra = Object.keys(p).filter(k => !PROFILE_KEYS.includes(k));
  if (extra.length) throw new UsageError(`${name}: unknown profile field${extra.length > 1 ? 's' : ''} ${extra.join(', ')}`);
  return { name: p.name || name, kind: 'profile', args: cut(p.args || []), env: envOf(p.env, name), config: p.config || {},
    role: p.role || null, roleFrom: p.role ? 'profile' : null, platform: p.platform || null, platformFrom: p.platform ? 'profile' : null, model: p.model || null };
}

// Kubernetes manifests: every vLLM container, with the nearest metadata labels, the resource it belongs to and, for a
// DisaggregatedSet, the role it is in. LeaderWorkerSet leader and worker templates are told apart.
export function fromManifest(doc, file) {
  const found = [];
  const visit = (x, ctx) => {
    if (!x || typeof x !== 'object') return;
    if (Array.isArray(x)) { for (const v of x) visit(v, ctx); return; }
    let c = ctx;
    if (typeof x.kind === 'string' && x.kind !== 'List' && (record(x.metadata) || record(x.spec))) {
      c = { kind: x.kind, resource: record(x.metadata) && typeof x.metadata.name === 'string' ? x.metadata.name : null, dsRole: null, part: null, labels: {} };
    }
    if (record(x.metadata) && record(x.metadata.labels)) c = { ...c, labels: { ...c.labels, ...x.metadata.labels } };
    if (Array.isArray(x.containers)) for (const k of x.containers) if (record(k)) found.push({ k, ctx: c });
    for (const [key, v] of Object.entries(x)) {
      if (key === 'containers' || key === 'metadata') continue;
      if (key === 'roles' && Array.isArray(v) && c.kind === 'DisaggregatedSet') {
        for (const r of v) visit(r, { ...c, dsRole: record(r) && typeof r.name === 'string' ? r.name : null });
        continue;
      }
      visit(v, key === 'leaderTemplate' ? { ...c, part: 'leader' } : key === 'workerTemplate' && x.leaderTemplate ? { ...c, part: 'worker' } : c);
    }
  };
  visit(doc, { kind: null, resource: null, dsRole: null, part: null, labels: {} });
  // an engine runs vllm serve (or the API server module), or is a vLLM image started by its own entrypoint
  const engines = found.map(f => ({ ...f, argv: argvOf(f.k) }))
    .filter(f => isServe(f.argv) || (!f.k.command && /vllm/i.test(String(f.k.image || ''))));
  if (!engines.length) throw new UsageError(`${file}: no vLLM container (a container running vllm serve, or a vLLM image)`);
  return engines.map(({ k, ctx, argv }) => {
    const res = [k.resources?.limits, k.resources?.requests].filter(record).flatMap(Object.keys);
    const image = typeof k.image === 'string' ? k.image : null;
    const vendor = String(ctx.labels['llm-d.ai/accelerator-vendor'] || '').toLowerCase();
    const [platform, platformFrom] = res.includes('amd.com/gpu') ? ['rocm', 'resources'] : res.includes('nvidia.com/gpu') ? ['cuda', 'resources']
      : /rocm/i.test(image || '') ? ['rocm', 'image'] : vendor === 'amd' ? ['rocm', 'labels'] : vendor === 'nvidia' ? ['cuda', 'labels'] : [null, null];
    const dsRole = roleName(ctx.dsRole), label = roleName(ctx.labels['llm-d.ai/role']);
    return {
      name: [ctx.resource, ctx.dsRole, ctx.part, k.name].filter(Boolean).join('/') || path.basename(file),
      kind: ctx.kind || 'manifest', args: cut(argv), env: envOf(k.env, file), config: {}, image, labels: ctx.labels,
      role: dsRole || label, roleFrom: dsRole ? 'disaggregatedset' : label ? 'label' : null, platform, platformFrom,
      model: typeof ctx.labels['llm-d.ai/model'] === 'string' ? ctx.labels['llm-d.ai/model'] : null,
    };
  });
}

// one --profile file (or stdin) → its engine profiles
export function readProfiles(text, file) {
  const name = file === '-' ? 'stdin' : path.basename(file);
  const t = text.trim();
  if (!t) throw new UsageError(`${file}: empty`);
  let docs;
  if (/\.json$/i.test(file) || t[0] === '{' || t[0] === '[') docs = [JSON.parse(t)];
  else if (/\.ya?ml$/i.test(file) || /^\s*(apiVersion|kind|args|env|config|name|items):/m.test(t)) docs = text.split(/^---\s*$/m).filter(d => d.trim()).map(parseYaml);
  else return fromCommand(text, name);
  const items = docs.flatMap(d => (Array.isArray(d) && d.length && d.every(isProfile) ? d : [d]));
  if (items.some(d => !record(d) && !Array.isArray(d))) throw new UsageError(`${file}: not a profile, a manifest or a command line`);
  // profiles one by one; manifests together (a file may hold Services and ConfigMaps beside the engines)
  const ps = items.filter(isProfile), rest = items.filter(d => !isProfile(d));
  return [...ps.map((d, i) => fromProfile(d, ps.length > 1 ? `${name}#${i + 1}` : name)),
    ...(rest.length ? fromManifest(rest.length === 1 ? rest[0] : rest, file) : [])];
}

// ---- settings ----------------------------------------------------------------------------------------------------
function roleName(v) {
  const s = String(v ?? '').toLowerCase();
  return /prefill|producer/.test(s) ? 'prefill' : /decode|consumer/.test(s) ? 'decode' : null;
}
const parseJson = v => {
  if (record(v)) return v;
  if (typeof v === 'string' && v.trim().startsWith('{')) { try { const j = JSON.parse(v); return record(j) ? j : null; } catch { return null; } }
  return null;
};
// every key at any depth of a JSON-valued setting
const keysDeep = (x, out = []) => { if (record(x)) for (const [k, v] of Object.entries(x)) { out.push(canon(k)); keysDeep(v, out); } return out; };
const findDeep = (x, key) => { if (!record(x)) return undefined; for (const [k, v] of Object.entries(x)) { if (k === key) return v; const d = findDeep(v, key); if (d !== undefined) return d; } return undefined; };

export function settingsOf(p) {
  const s = { ...Object.fromEntries(Object.entries(p.config || {}).map(([k, v]) => [canon(k), v])), ...fromArgs(p.args) };
  const kv = Object.assign({}, parseJson(s.kv_transfer_config) || {});
  for (const [k, v] of Object.entries(s)) if (k.startsWith('kv_transfer_config.')) kv[k.slice('kv_transfer_config.'.length)] = v;
  return { s, kv };
}

const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null);

// ---- checks ------------------------------------------------------------------------------------------------------
// one engine profile → its facts and findings
export function checkOne(p, { platform: forced = null, target = LAST, from = null } = {}) {
  const { s, kv } = settingsOf(p);
  const imageFrom = imageVersion(p.image);
  const current = from ?? imageFrom;
  const version = { current, source: from !== null ? 'flag' : imageFrom !== null ? 'image' : null };
  // a release's changes apply when the engine runs an older version (or an unknown one) and the target reaches it
  const applies = since => vcmp(target, since) >= 0 && (current === null || vcmp(current, since) < 0);
  const platform = forced || p.platform || 'cuda';
  const platformFrom = forced ? 'flag' : p.platform ? p.platformFrom : 'default';
  const kvRole = roleName(kv.kv_role);
  const role = p.role ? roleName(p.role) : kvRole;
  const roleFrom = p.role ? (roleName(p.role) ? p.roleFrom : null) : kvRole ? 'kv_role' : null;
  const model = typeof s.model === 'string' ? s.model : p.model || null;
  const explicit = num(s.block_size);
  const def034 = platform === 'rocm' ? 16 : 64;
  const blockSize = { explicit, before: explicit ?? (applies('0.34.0') ? 16 : def034), after: explicit ?? def034 };
  const gmu = num(s.gpu_memory_utilization);
  const findings = [];
  let since = '0.34.0';
  const add = (severity, id, setting, message, advice, source) => findings.push({ id, profile: p.name, severity, setting, message, advice, source, since });
  if (applies('0.34.0')) check034();
  since = '0.35.0';
  if (applies('0.35.0')) check035({ s, p, model, add });
  since = '0.36.0';
  const takes036 = applies('0.36.0');
  if (takes036) check036({ s, p, model, platform, add });

  return {
    profile: { name: p.name, kind: p.kind, model, role, roleFrom, platform, platformFrom, version, blockSize, gpuMemoryUtilization: gmu, headless: s.headless === true,
      pushMode: String(findDeep(kv, 'transfer_mode') ?? '').toLowerCase() === 'push' },
    findings, takes036,
  };

  function check034() {
    const runner = p.env.VLLM_USE_V2_MODEL_RUNNER;
    if (runner !== undefined) {
      if (runner === null) add('warning', 'v1-runner', 'env VLLM_USE_V2_MODEL_RUNNER', 'VLLM_USE_V2_MODEL_RUNNER is set from a reference whose value is not in the manifest. 0.34 removes Model Runner V1: a value of 0 fails at startup.', 'Check the referenced value; remove the variable. Port any V1 logits processors to vllm.v1.worker.gpu.sample.logits_processor.', PR(63373));
      else if (/^(0|false|no|off)$/i.test(runner.trim())) add('error', 'v1-runner', `env VLLM_USE_V2_MODEL_RUNNER=${runner}`, 'This engine asks for Model Runner V1, which 0.34 removes; VLLM_USE_V2_MODEL_RUNNER=0 now fails at startup.', 'Remove the variable before upgrading, and port any V1 logits processors to vllm.v1.worker.gpu.sample.logits_processor.', PR(63373));
      else add('info', 'v1-runner', `env VLLM_USE_V2_MODEL_RUNNER=${runner}`, 'Model Runner V2 is the only runner in 0.34; the variable no longer selects anything.', 'Drop the variable.', PR(63373));
    }
    if (/^fp[_-]?quant$/i.test(String(s.quantization ?? ''))) add('error', 'fp-quant', `--quantization ${s.quantization}`, 'fp_quant checkpoints no longer load in 0.34.', 'Keep this model on its current vLLM version, or move it to a checkpoint in a quantization format 0.34 still loads, before upgrading.', PR(65230));
    if (model && /keye-vl/i.test(model)) add('error', 'removed-model', `model ${model}`, '0.34 removes the Keye-VL and Keye-VL-1.5 model implementations; this model no longer loads.', 'Keep this model on its current vLLM version, or plan a replacement model, before upgrading.', PR(64287));
    if ('VLLM_MARLIN_INPUT_DTYPE' in p.env) add('warning', 'marlin-input-dtype', `env VLLM_MARLIN_INPUT_DTYPE${p.env.VLLM_MARLIN_INPUT_DTYPE !== null ? '=' + p.env.VLLM_MARLIN_INPUT_DTYPE : ''}`, '0.34 removes VLLM_MARLIN_INPUT_DTYPE. The release notes do not say whether a leftover setting fails or is ignored; either way it no longer selects the Marlin input type.', 'Use --quantization humming with VLLM_HUMMING_INPUT_QUANT_CONFIG for input quantization, then drop the variable.', PR(65542));

    if (explicit === null) {
      if (platform === 'rocm') add('info', 'block-size-default', '--block-size (default)', 'The default block size becomes 64 in 0.34, but ROCm paged attention still uses 16: this engine keeps 16-token blocks.', 'Nothing to do on ROCm; if CUDA replicas serve the same model, see the fleet checks.', PR(63231));
      else {
        const events = 'kv_events_config' in s ? ' This engine publishes KV events (--kv-events-config): their consumers will see 64-token blocks.' : '';
        add('warning', 'block-size-default', '--block-size (default)', 'The default KV block size goes from 16 to 64 tokens. Prefix caching shares only full blocks, so the shortest shareable prefix grows to 64 tokens and hit rates on short shared prompts can drop. Anything keyed on block hashes or block counts (KV event consumers, external KV indexes, offload tiers) sees a different layout.' + events, 'Pin --block-size 16 to keep today\'s behavior, or adopt 64 on every replica and every prefill/decode role of this model together.', PR(63231));
      }
    }
    const extensibleOff = s.enable_extensible_kv_cache === false;
    if (gmu === null && !extensibleOff) {
      add('warning', 'gpu-memory-default', '--gpu-memory-utilization (default)', 'The extensible KV cache is on by default in 0.34 and gpu_memory_utilization defaults to 1.0: the cache is sized from all GPU memory free after CUDA graph capture and warmup. Anything else on the GPU (a second engine through time-slicing or MPS, a sidecar) loses its headroom. The release notes also report TPOT up 6-18% on some H200 models at concurrency 128.', 'To opt out, set --gpu-memory-utilization 0.9 or pass --no-enable-extensible-kv-cache; to adopt it, check what else shares the GPU and stage a latency check at production concurrency.', PR(56492));
    } else if (gmu !== null && gmu < 1 && !extensibleOff) {
      add('info', 'gpu-memory-explicit', `--gpu-memory-utilization ${gmu}`, 'An explicit gpu_memory_utilization below 1 keeps its cap in 0.34, and the engine warns at startup that it withholds memory from the extensible KV cache.', 'Expect the startup warning; keep the value if the GPU is shared, otherwise consider the new default.', PR(66704));
    }
    const used = new Set([...Object.keys(s).map(k => k.split('.').pop()), ...Object.values(s).flatMap(v => keysDeep(parseJson(v)))]);
    for (const k of DEPRECATED) if (used.has(k)) add('info', 'deprecated', k, `${k} is deprecated in 0.34.`, `Plan to drop ${k}; it still works in 0.34.`, NOTES);
  }
}

// ---- 0.35 ----------------------------------------------------------------------------------------------------------
// Flags 0.35 removes: an engine that still passes one does not start (vLLM's argument parser rejects unknown flags).
const REMOVED_035 = [
  { key: 'mamba_cache_mode', flag: '--mamba-cache-mode', pr: 63830, advice: 'Drop the flag (deprecated since 0.33).' },
  { key: 'log_config_file', flag: '--log-config-file', pr: 67679, advice: 'Drop the flag and configure logging through the environment (VLLM_LOGGING_CONFIG_PATH) instead.' },
  { key: 'disable_cascade_attn', flag: '--disable-cascade-attn', pr: 68789, advice: 'Drop the flag.' },
];
// Model implementations 0.35 removes, matched on the served model name (a Hugging Face repository id). Mamba1 is
// matched on the original state-spaces checkpoints (mamba-130m … mamba-2.8b); Mamba2 and Codestral Mamba stay.
const MODELS_035 = [
  { re: /(^|\/)mamba-\d/i, what: 'Mamba1 models', pr: 68177, severity: 'error' },
  { re: /falcon-?mamba/i, what: 'Mamba1 models (FalconMamba is built on Mamba1 layers)', pr: 68177, severity: 'warning' },
  { re: /(^|\/)(ai21-)?jamba/i, what: 'Mamba1 kernels (Jamba\'s state-space layers are Mamba1)', pr: 68177, severity: 'warning' },
  { re: /dbrx/i, what: 'DBRX', pr: 70133, severity: 'error' },
  { re: /telechat[23]/i, what: 'TeleChat2 and TeleChat3', pr: 67035, severity: 'error' },
  { re: /tele-?flm/i, what: 'TeleFLM', pr: 69929, severity: 'error' },
  { re: /openpangu.*vl/i, what: 'OpenPangu-VL', pr: 67632, severity: 'error' },
  { re: /jina-embeddings-v5/i, what: 'JinaEmbeddingsV5Model', pr: 70800, severity: 'error' },
];
const LFE = /^lm[-_]?format[-_]?enforcer$/i;
// every (where, value) of a setting, inside JSON-valued settings too
const leaves = (x, at, out = []) => {
  if (record(x)) { for (const [k, v] of Object.entries(x)) leaves(v, `${at}.${k}`, out); return out; }
  const j = parseJson(x);
  if (j) return leaves(j, at, out);
  out.push([at, x]); return out;
};
const VLLM_IMAGE = /(^|\/)vllm(-openai(-rocm)?)?(:|@|$)/i;

function check035({ s, p, model, add }) {
  for (const r of REMOVED_035) if (r.key in s) add('error', 'removed-flag', `${r.flag}${s[r.key] === true ? '' : ' ' + s[r.key]}`, `0.35 removes ${r.flag}: an engine that still passes it does not start.`, r.advice, PR(r.pr));
  for (const [at, v] of Object.entries(s).flatMap(([k, v]) => leaves(v, `--${k.replace(/_/g, '-')}`))) {
    if (typeof v === 'string' && LFE.test(v.trim())) {
      add('error', 'structured-outputs-backend', `${at} ${v}`, '0.35 removes the lm-format-enforcer structured-outputs backend: an engine configured for it can no longer use it (expect an error at startup or on the first guided request).',
        'Switch the backend to xgrammar or guidance (or leave it on auto), and re-check the JSON-schema and regex requests that depended on lm-format-enforcer\'s behavior.', PR(69564));
      break;
    }
  }
  if (model) {
    const m = MODELS_035.find(x => x.re.test(model));
    if (m) add(m.severity, 'removed-model', `model ${model}`, m.severity === 'error' ? `0.35 removes ${m.what}; this model no longer loads.` : `0.35 removes ${m.what}; check this model against the release notes' removed-architectures list before upgrading.`,
      'Keep this model on its current vLLM version, or plan a replacement model, before upgrading.', PR(m.pr));
  }
  if (s.enable_lora === true && s.lora_enable_vocab_modules !== true) {
    const mods = s.lora_modules !== undefined && s.lora_modules !== true ? ` (adapters: ${s.lora_modules})` : '';
    add('warning', 'lora-vocab-modules', '--enable-lora', `0.35 makes embedding and lm_head LoRA opt-in${mods}: an adapter that trains the embeddings or the output head (common when it adds tokens) no longer applies those modules unless the engine passes --lora-enable-vocab-modules. The release notes do not say whether such an adapter then fails to load or loads without them.`,
      'Check which adapters target embed_tokens or lm_head (their adapter_config.json); for those, add --lora-enable-vocab-modules, and compare their outputs on a staged engine.', PR(69354));
  }
  if (/^torch[-_]?ao$/i.test(String(s.quantization ?? ''))) add('info', 'torchao', `--quantization ${s.quantization}`, 'The TorchAO quantization backend is deprecated in 0.35 and scheduled for removal in 0.37.0.', 'Plan a move to another quantization method before 0.37; it still works in 0.35.', PR(69066));
  const entry = p.args.find(w => /^vllm\.entrypoints\.(?:[\w]+\.)*(api_server|run_batch|grpc_server)$/.test(w));
  if (entry) {
    const name = entry.split('.').pop(), cmd = name === 'run_batch' ? '`vllm run_batch`' : '`vllm serve`';
    add('info', 'legacy-entrypoint', `python -m ${entry}`, `0.35 deprecates the legacy ${name} entrypoint for removal in 0.37.0. The notes name the entrypoint, not this module path: check whether this start command is the one they retire.`,
      `Start the engine with ${cmd} before 0.37; the engine flags carry over.`, PR(66688));
  }
  if (p.image && VLLM_IMAGE.test(p.image)) add('info', 'image-defaults', `image ${p.image}`, '0.35\'s release images move to Python 3.14 (from 3.12) and the default CUDA build to 13.2.1: anything built against the image\'s Python (extensions installed or mounted into the container, a derived image) must be rebuilt, and nodes need a driver that runs CUDA 13.2.',
    'Rebuild derived images and mounted extensions on the 0.35 image; check the nodes with `aiinfra inference cuda-preflight`.', `${PR(68457)} ${PR(55387)}`);
}

const sizes = list => [...new Set(list.map(x => x.blockSize.after))];
const show = x => `${x.name} (${x.platform}, ${x.blockSize.before} → ${x.blockSize.after}${x.blockSize.explicit !== null ? ', pinned' : ', default'})`;

// across profiles: the P/D roles of a model, and the plain replicas of a model
export function fleetChecks(profiles) {
  const out = [];
  const byModel = new Map();
  for (const p of profiles) {
    if (!p.model || p.headless) continue;
    if (!byModel.has(p.model)) byModel.set(p.model, []);
    byModel.get(p.model).push(p);
  }
  for (const [model, list] of byModel) {
    const pd = list.filter(p => p.role), pre = pd.filter(p => p.role === 'prefill'), dec = pd.filter(p => p.role === 'decode');
    if (pre.length && dec.length && sizes(pd).length > 1) {
      const matched = new Set(pd.map(p => p.blockSize.before)).size === 1;
      const push = pd.some(p => p.pushMode) ? ' This group uses NIXL push mode (transfer_mode: push), where 0.34 rejects a handshake between mismatched block sizes.' : '';
      out.push({ id: 'pd-block-size', since: '0.34.0', profile: pd.map(p => p.name).join(', '), model, severity: 'warning', setting: '--block-size',
        message: `${model}: after the upgrade the prefill and decode roles run different KV block sizes (prefill: ${pre.map(show).join('; ')}; decode: ${dec.map(show).join('; ')}). ${matched ? 'They match today: the new default splits them.' : 'They already differ today.'} 0.34's KV connectors pair blocks across different P/D block sizes and reject mismatched push handshakes, so the transfer path changes with the layout.${push}`,
        advice: 'Pin the same --block-size on every prefill and decode role of this model (16 keeps today\'s layout; 64 is the new CUDA default), and roll the roles out together.',
        source: `${PR(59746)} ${PR(59747)}` });
    }
    const reps = list.filter(p => !p.role);
    if (reps.length > 1 && sizes(reps).length > 1 && new Set(reps.map(p => p.blockSize.before)).size === 1) {
      out.push({ id: 'replica-block-size', since: '0.34.0', profile: reps.map(p => p.name).join(', '), model, severity: 'warning', setting: '--block-size',
        message: `${model}: replicas that share a ${reps[0].blockSize.before}-token block layout today will differ after the upgrade (${reps.map(show).join('; ')}). A prefix-aware router or KV index that compares block hashes across replicas may see them as different caches; how much that matters depends on the router.`,
        advice: 'Pin the same --block-size on every replica of this model (16 keeps today\'s layout), or confirm the router and any KV index handle mixed block sizes.',
        source: PR(63231) });
    }
  }
  return out;
}

const RANK = { error: 0, warning: 1, info: 2 };
export function preflight(profiles, { target, platform = null, from = null } = {}) {
  const t = parseTarget(target);
  const f = parseFrom(from);
  if (f !== null && vcmp(f, t.version) >= 0) throw new UsageError(`--from ${f} is not older than --target ${t.version}`);
  if (platform !== null && !PLATFORMS.includes(platform)) throw new UsageError(`--platform must be cuda or rocm (got ${platform})`);
  if (!profiles.length) throw new UsageError('no engine profiles to check');
  // unique names: a repeated name gets its index
  const seen = new Map();
  const checked = profiles.map(p => {
    const n = (seen.get(p.name) || 0) + 1; seen.set(p.name, n);
    return checkOne(n > 1 ? { ...p, name: `${p.name}#${n}` } : p, { platform, target: t.version, from: f });
  });
  const list = checked.map(c => c.profile);
  const findings = [...checked.flatMap(c => c.findings), ...fleetChecks(list), ...fleet036(checked.filter(c => c.takes036).map(c => c.profile.name))];
  findings.sort((a, b) => RANK[a.severity] - RANK[b.severity]);
  const counts = { error: 0, warning: 0, info: 0 };
  for (const f of findings) counts[f.severity]++;
  return {
    kind: 'aiinfra.inference.vllm-preflight', version: 1, target: t.version, from: f, checksThrough: t.through, platform,
    verdict: counts.error ? 'blocked' : counts.warning ? 'warnings' : 'no_known_incompatibilities', blocking: counts.error, counts,
    profiles: list, findings, ungrouped: list.filter(p => !p.model).map(p => p.name),
    scope: scopeOf(t.through) + (t.beyond ? ` Changes after ${t.through} are not checked (target ${t.version}).` : '')
      + (list.some(p => p.version.current !== null && vcmp(p.version.current, t.version) >= 0) ? ` Engines already at or past ${t.version} have nothing to check: ${list.filter(p => p.version.current !== null && vcmp(p.version.current, t.version) >= 0).map(p => p.name).join(', ')}.` : ''),
  };
}
