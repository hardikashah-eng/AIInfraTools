// NVIDIA Dynamo upgrade preflight. Dynamo publishes a breaking-change ledger per release: v1.6.0 deprecated the
// Router's scoring flags and several environment variables, v1.7.0 removed GlobalPlanner's per-setting flags, the
// power-of-two router mode and KVBM, renamed the KV DC Relay with no aliases and moved the frontend admin API off the
// inference port, and the next releases already list what goes next. A deployment that still uses one of these fails
// at startup, or worse, starts and quietly ignores a setting.
//
// This reads what a fleet already has (DynamoGraphDeployment and DynamoGraphDeploymentRequest manifests, any
// Kubernetes workload that runs `python -m dynamo.<component>`, Helm values for the operator and platform charts,
// Router policy files, and plain command lines) and reports, per component, the ledger entries between the version it
// runs today (--from, else its ai-dynamo image tag) and the target. Read-only; nothing is started.
//
// Every rule comes from the ledger; each finding names its release (since) and, where the ledger gives one, its
// upstream pull request. v1.8.0 went GA on 17 December 2026; entries the ledger marks Upcoming (v1.9.0) are reported as such.
import path from 'node:path';
import { parseYaml, UsageError } from './cli.mjs';
import { words } from './drift.mjs';

export const LEDGER = 'https://docs.nvidia.com/dynamo/dev/reference/releases/deprecations';
const AT = v => `${LEDGER}#v${v.replace(/\./g, '')}`;
const PR = n => `https://github.com/ai-dynamo/dynamo/pull/${n}`;
export const RELEASED = ['1.6.0', '1.7.0', '1.8.0'];
export const UPCOMING = ['1.9.0'];
export const RELEASE_NOTES_180 = 'https://docs.nvidia.com/dynamo/latest/reference/releases/v1-8-0';
export const SCOPE = 'Known Dynamo changes from the release ledger (v1.6.0, v1.7.0 and v1.8.0 released; v1.9.0 upcoming and subject to change): not a startup, engine or cluster check. Stage the upgrade before rollout.';
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);

// ---- versions ----------------------------------------------------------------------------------------------------
const VERSION = /^v?(\d+)\.(\d+)(?:\.(\d+))?$/;
export const vparse = t => { const m = typeof t === 'string' ? VERSION.exec(t.trim()) : null; return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : null; };
export const vcmp = (a, b) => { const x = vparse(a), y = vparse(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1; return 0; };

export function parseTarget(t) {
  const v = vparse(t);
  if (!v) throw new UsageError(`--target takes a Dynamo version such as 1.7 or 1.7.1 (got ${t})`);
  if (v[0] < 1 || (v[0] === 1 && v[1] < 6)) throw new UsageError(`--target must be 1.6 or later (got ${t}): the ledger entries checked start at v1.6.0`);
  const version = t.trim().replace(/^v/, '');
  const all = [...RELEASED, ...UPCOMING];
  return { version, through: all.filter(c => vcmp(c, version) <= 0).pop(), upcoming: UPCOMING.some(u => vcmp(u, version) <= 0), beyond: vcmp(version, '1.9.99999') > 0 };
}
export function parseFrom(f) {
  if (f === null || f === undefined) return null;
  if (!vparse(f)) throw new UsageError(`--from takes the Dynamo version the components run today, such as 1.6 or 1.6.2 (got ${f})`);
  return String(f).trim().replace(/^v/, '');
}
// nvcr.io/nvidia/ai-dynamo/vllm-runtime:1.6.2 → 1.6.2; other images, latest and digests only → null
export function imageVersion(image) {
  if (typeof image !== 'string') return null;
  const at = image.split('@')[0], slash = at.lastIndexOf('/'), colon = at.lastIndexOf(':');
  if (colon <= slash || !/(^|\/)ai-dynamo\//i.test(at.slice(0, colon))) return null;
  const m = /^v?(\d+\.\d+(?:\.\d+)?)(?:$|[-+])/.exec(at.slice(colon + 1));
  return m ? m[1] : null;
}

// ---- inputs ------------------------------------------------------------------------------------------------------
// the words of a container's command and args: a whole shell string (sh -c "python3 -m dynamo.vllm …") is split
const argvOf = c => [].concat(c.command || [], c.args || []).map(String).flatMap(w => {
  const t = w.trim();
  if (!/\s/.test(t) || /^--[\w.-]+=/.test(t)) return [w];
  return t.startsWith('--') || /\bdynamo\b/.test(t) ? words(t) : [w];
});
export const moduleOf = argv => { const w = argv.find(x => /^dynamo\.[\w.]+$/.test(x)); return w ? w.slice('dynamo.'.length) : null; };
const envOf = e => {
  if (Array.isArray(e)) return Object.fromEntries(e.filter(x => record(x) && typeof x.name === 'string').map(x => [x.name, 'value' in x && !record(x.value) ? String(x.value) : null]));
  if (record(e)) return Object.fromEntries(Object.entries(e).map(([k, v]) => [k, record(v) || v === null || v === undefined ? null : String(v)]));
  return {};
};
const PROBES = ['livenessProbe', 'readinessProbe', 'startupProbe'];

// one component: where it came from, what it runs, its environment and image
const component = (name, from, { argv = [], env = {}, image = null, componentType = null, subComponentType = null, probes = {}, multinode = false, initContainers = [], roles = null, backendFramework = null } = {}) =>
  ({ name, from, argv, module: moduleOf(argv), env, image, componentType, subComponentType, probes, multinode, initContainers, roles, backendFramework });

// a DynamoGraphDeployment: spec.services.<name> with componentType, envs and extraPodSpec.mainContainer
function fromDgd(doc, file) {
  const dgd = record(doc.metadata) && typeof doc.metadata.name === 'string' ? doc.metadata.name : path.basename(file);
  const services = record(doc.spec) && record(doc.spec.services) ? doc.spec.services : {};
  return Object.entries(services).filter(([, s]) => record(s)).map(([svc, s]) => {
    const ps = record(s.extraPodSpec) ? s.extraPodSpec : {};
    const main = record(ps.mainContainer) ? ps.mainContainer : {};
    const probes = {};
    for (const k of PROBES) { if (record(s[k])) probes[k] = s[k]; if (record(main[k])) probes[k] = main[k]; }
    return component(`${dgd}/${svc}`, 'DynamoGraphDeployment', {
      argv: argvOf(main), env: { ...envOf(s.envs), ...envOf(main.env) }, image: typeof main.image === 'string' ? main.image : null,
      componentType: typeof s.componentType === 'string' ? s.componentType : null, subComponentType: typeof s.subComponentType === 'string' ? s.subComponentType : null,
      probes, multinode: record(s.multinode) || s.multinode === true,
      initContainers: (Array.isArray(ps.initContainers) ? ps.initContainers : []).filter(record).map(c => c.name),
      roles: Array.isArray(s.roles) ? s.roles : null, backendFramework: typeof s.backendFramework === 'string' ? s.backendFramework : null,
    });
  });
}

// any other workload: every container that runs a dynamo.<component> module, or uses an ai-dynamo image
function fromWorkload(doc, file) {
  const out = [];
  const owner = record(doc.metadata) && typeof doc.metadata.name === 'string' ? doc.metadata.name : path.basename(file);
  const visit = x => {
    if (Array.isArray(x)) { for (const v of x) visit(v); return; }
    if (!record(x)) return;
    if (Array.isArray(x.containers)) {
      for (const c of x.containers.filter(record)) {
        const argv = argvOf(c);
        if (!moduleOf(argv) && !/(^|\/)ai-dynamo\//i.test(String(c.image || ''))) continue;
        const probes = Object.fromEntries(PROBES.filter(k => record(c[k])).map(k => [k, c[k]]));
        out.push(component(`${owner}/${c.name || 'container'}`, doc.kind, { argv, env: envOf(c.env), image: typeof c.image === 'string' ? c.image : null, probes }));
      }
    }
    for (const [k, v] of Object.entries(x)) if (k !== 'containers' && k !== 'metadata') visit(v);
  };
  visit(doc.spec);
  return out;
}

// one file (or stdin) → components, and the documents themselves for the value checks (Helm, policy, DGDR)
export function readInputs(text, file) {
  const name = file === '-' ? 'stdin' : path.basename(file);
  const t = text.trim();
  if (!t) throw new UsageError(`${file}: empty`);
  let docs;
  if (t[0] === '{' || t[0] === '[') { try { docs = [JSON.parse(t)]; } catch (e) { throw new UsageError(`${file}: not valid JSON (${e.message})`); } }
  else if (/^\s*(python3?|env|[A-Z_][A-Z0-9_]*=)\b/.test(t) && !/^\s*[\w.-]+:\s/m.test(t)) docs = null;
  else docs = text.split(/^---\s*$/m).filter(d => d.trim()).map(parseYaml);
  if (!docs) {
    // a command line: leading NAME=value words are the environment
    const all = words(t), env = {};
    let i = 0;
    for (; i < all.length; i++) { const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(all[i]); if (all[i] === 'env' || all[i] === 'export') continue; if (!m) break; env[m[1]] = m[2]; }
    const argv = all.slice(i);
    if (!moduleOf(argv)) throw new UsageError(`${file}: a command line must run python -m dynamo.<component>`);
    return { components: [component(name, 'command', { argv, env })], documents: [] };
  }
  const items = docs.flatMap(d => (record(d) && d.kind === 'List' && Array.isArray(d.items) ? d.items : Array.isArray(d) ? d : [d])).filter(record);
  const components = [], documents = [];
  for (const d of items) {
    if (d.kind === 'DynamoGraphDeployment') components.push(...fromDgd(d, file));
    else if (typeof d.kind === 'string' && record(d.spec)) components.push(...fromWorkload(d, file));
    documents.push({ file: name, kind: typeof d.kind === 'string' ? d.kind : 'values', name: record(d.metadata) && typeof d.metadata.name === 'string' ? d.metadata.name : name, doc: d });
  }
  if (!components.length && !documents.length) throw new UsageError(`${file}: no Dynamo component, manifest, Helm values or policy`);
  return { components, documents };
}

// ---- settings ----------------------------------------------------------------------------------------------------
// flags of a component: --a b, --a=b, bare --a (true)
export function flagsOf(argv) {
  const s = {};
  for (let k = 0; k < argv.length; k++) {
    const w = argv[k];
    if (!w.startsWith('--') || w === '--') continue;
    let key = w.slice(2), v;
    const eq = key.indexOf('=');
    if (eq >= 0) { v = key.slice(eq + 1); key = key.slice(0, eq); } else if (k + 1 < argv.length && !argv[k + 1].startsWith('--')) v = argv[++k]; else v = true;
    s[key] = v;
  }
  return s;
}
// every dotted path and value of a document (Helm values, a policy file, a DGDR spec)
const flatten = (x, at = '', out = []) => {
  if (record(x)) { for (const [k, v] of Object.entries(x)) flatten(v, at ? `${at}.${k}` : k, out); return out; }
  if (Array.isArray(x)) { x.forEach((v, i) => flatten(v, `${at}[${i}]`, out)); return out; }
  out.push([at, x]); return out;
};
const lastKey = p => p.replace(/\[\d+\]/g, '').split('.').pop();

// ---- rules -------------------------------------------------------------------------------------------------------
// kind: removed and changed apply when the component runs an older (or unknown) version and the target reaches the
// release; deprecated applies whenever the target reaches it (the setting is still on its way out).
const ROUTER_FLAGS_160 = 'the six scoring flags, --load-aware, the prefill and decode selection and queue-threshold flags, and their environment variables';
const GP_FLAGS = ['max-total-gpus', 'min-total-gpus', 'managed-namespaces', 'no-operation', 'environment', 'intent-cache-ttl-seconds'];
const AIS_OLD = ['ais-perf-config', 'ais-backend', 'ais-system', 'ais-model-path', 'ais-backend-version', 'ais-tp-size', 'ais-moe-tp-size', 'ais-moe-ep-size', 'ais-attention-dp-size', 'ais-nextn'];
const aisOld = f => Object.keys(f).filter(k => AIS_OLD.includes(k) || AIS_OLD.includes(k.replace(/^aic-/, 'ais-')));
const aisEnv = env => Object.keys(env).filter(k => /^DYN_AI[SC]_/.test(k) && k !== 'DYN_AIS_PERF_MODEL');
const FAMILY = ['default_policy_family', 'uncached_isl_buckets', 'policy_family', 'cache_bucket'];
const isFrontend = c => c.module === 'frontend' || c.componentType === 'frontend';
const isWorker = c => ['vllm', 'sglang', 'trtllm'].includes(c.module) || c.componentType === 'worker';
const envSet = (c, k) => k in c.env;
const words2 = argv => argv.join(' ');

function componentRules(c) {
  const f = flagsOf(c.argv), out = [];
  const add = (since, kind, severity, id, setting, message, advice, source) => out.push({ since, kind, severity, id, setting, message, advice, source });

  // v1.6.0
  if (f.backend === '_autodeploy' || /\b_autodeploy\b/.test(words2(c.argv))) add('1.6.0', 'removed', 'error', 'trtllm-autodeploy', 'backend _autodeploy', 'v1.6.0 removes the TensorRT-LLM AutoDeploy backend.', 'Use the TensorRT-LLM PyTorch backend.', AT('1.6.0'));
  if (c.module === 'mocker._worker') add('1.6.0', 'removed', 'error', 'mocker-worker-module', 'python -m dynamo.mocker._worker', 'v1.6.0 removes the dynamo.mocker._worker compatibility module.', 'Start the mocker with python3 -m dynamo.mocker.', AT('1.6.0'));
  if (envSet(c, 'DYN_ENABLE_EXPERIMENTAL_PARSERS_V2')) {
    const v = c.env.DYN_ENABLE_EXPERIMENTAL_PARSERS_V2;
    add('1.6.0', 'deprecated', 'warning', 'parsers-v2-env', `env DYN_ENABLE_EXPERIMENTAL_PARSERS_V2${v !== null ? '=' + v : ''}`,
      `DYN_ENABLE_EXPERIMENTAL_PARSERS_V2 is deprecated in v1.6.0 for DYN_PARSER_VERSION. From v1.7.0 V2 parsers are preferred for several model families when DYN_PARSER_VERSION is unset or auto${/^(false|0|no|off)$/i.test(String(v)) ? ', and =false maps to auto: this frontend no longer stays on V1' : ''}.`,
      'Replace it with DYN_PARSER_VERSION (1 keeps the V1 tool and reasoning parsers).', `${AT('1.6.0')} ${PR(16822)}`);
  }
  const routerFlag = 'load-aware' in f ? '--load-aware' : envSet(c, 'DYN_SHARED_CACHE_MULTIPLIER') ? 'env DYN_SHARED_CACHE_MULTIPLIER' : null;
  if (routerFlag) {
    const both = 'router-policy-config' in f || envSet(c, 'DYN_ROUTER_POLICY_CONFIG');
    add('1.6.0', 'deprecated', 'warning', 'router-scoring-flags', routerFlag,
      `v1.6.0 deprecates the Router's scoring and selection flags (${ROUTER_FLAGS_160}) for --router-policy-config, slated for removal in v1.7.0; the v1.7.0 ledger does not list the removal, so check before relying on them.${both ? ' This component also passes a policy file: its parameters take precedence over the flags, so the flag may already do nothing.' : ''}`,
      'Move these settings into the policy YAML passed to --router-policy-config, then drop the flags and variables.', `${AT('1.6.0')} ${PR(15202)}`);
  }
  if ('publish-events-and-metrics' in f) add('1.6.0', 'deprecated', 'warning', 'trtllm-publish-flag', '--publish-events-and-metrics', 'v1.6.0 deprecates --publish-events-and-metrics for TensorRT-LLM workers.', 'Use --publish-kv-events and --publish-metrics.', AT('1.6.0'));
  const hist = Object.keys(c.env).filter(k => k.startsWith('DYN_HISTOGRAM_DYN_METRICS_'));
  if (hist.length) add('1.6.0', 'deprecated', 'warning', 'histogram-env', `env ${hist.join(', ')}`, 'v1.6.0 deprecates the DYN_HISTOGRAM_DYN_METRICS_* variables.', `Rename them to DYN_METRICS_* (${hist.map(k => k.replace('DYN_HISTOGRAM_DYN_METRICS_', 'DYN_METRICS_')).join(', ')}).`, AT('1.6.0'));

  // v1.7.0 removed
  const gp = GP_FLAGS.filter(k => k in f);
  if (gp.length && /planner/.test(c.module || '')) add('1.7.0', 'removed', 'error', 'global-planner-flags', gp.map(k => '--' + k).join(' '), `v1.7.0 removes GlobalPlanner's per-setting flags; ${gp.map(k => '--' + k).join(', ')} now fail${gp.length === 1 ? 's' : ''} at startup.`, 'Put the settings in one --config (inline JSON, or a JSON or YAML path).', `${AT('1.7.0')} ${PR(14035)}`);
  if (envSet(c, 'DYN_ENABLE_RUST_NVTX')) add('1.7.0', 'removed', 'warning', 'nvtx-env', 'env DYN_ENABLE_RUST_NVTX', 'v1.7.0 replaces DYN_ENABLE_RUST_NVTX with DYN_NVTX; the old variable is ignored, so NVTX ranges silently stop.', 'Set DYN_NVTX instead.', `${AT('1.7.0')} ${PR(17334)}`);
  const p2 = f['router-mode'] === 'power-of-two' ? '--router-mode power-of-two' : c.env.DYN_ROUTER_MODE === 'power-of-two' ? 'env DYN_ROUTER_MODE=power-of-two' : null;
  if (p2) add('1.7.0', 'removed', 'error', 'router-power-of-two', p2, 'v1.7.0 removes the power-of-two router mode; it fails at startup.', 'Choose another --router-mode (kv, round-robin, random, least-loaded…), or another worker-selection type in the policy file.', AT('1.7.0'));
  if (f.connector === 'kvbm' || /--connector[= ]kvbm\b/.test(words2(c.argv))) add('1.7.0', 'removed', 'error', 'kvbm', '--connector kvbm', 'v1.7.0 stops building and shipping KVBM: its wheels and crates are not in the images, so a worker that asks for it cannot load it.', 'For disaggregated LMCache or FlexKV use dynamo.vllm.pd_connector; otherwise build KVBM yourself or stay on v1.6.', `${AT('1.7.0')} ${PR(16324)}`);
  // v1.7.0 deprecated
  if ('active-prefill-tokens-threshold' in f || envSet(c, 'DYN_ACTIVE_PREFILL_TOKENS_THRESHOLD')) {
    add('1.7.0', 'deprecated', 'warning', 'prefill-busy-threshold', 'active-prefill-tokens-threshold' in f ? '--active-prefill-tokens-threshold' : 'env DYN_ACTIVE_PREFILL_TOKENS_THRESHOLD', 'v1.7.0 deprecates the absolute prefill busy thresholds for fractions of capacity; the variable now warns.', 'Use --active-prefill-tokens-threshold-frac (prefill_busy_threshold_frac in the policy YAML).', `${AT('1.7.0')} ${PR(16620)}`);
  }
  // v1.7.0 changed (behavioral)
  if (c.module === 'kv_dc_relay') add('1.7.0', 'changed', 'error', 'pool-relay', 'python -m dynamo.kv_dc_relay', 'v1.7.0 renames the KV DC Relay to Pool Relay with no aliases: dynamo.kv_dc_relay no longer exists.', 'Start python -m dynamo.pool_relay; rename --dc-id to --cluster-id, DYN_DC_ID to DYN_CLUSTER_ID and dc_id to cluster_id, and update dashboards on service="kv_dc_relay" to service="pool_relay".', `${AT('1.7.0')} ${PR(17215)}`);
  if ('dc-id' in f) add('1.7.0', 'changed', 'error', 'pool-relay', '--dc-id', 'v1.7.0 renames --dc-id to --cluster-id with no alias.', 'Use --cluster-id.', `${AT('1.7.0')} ${PR(17215)}`);
  if (envSet(c, 'DYN_DC_ID')) add('1.7.0', 'changed', 'warning', 'pool-relay', 'env DYN_DC_ID', 'v1.7.0 renames DYN_DC_ID to DYN_CLUSTER_ID with no alias; the old variable is no longer read.', 'Set DYN_CLUSTER_ID.', `${AT('1.7.0')} ${PR(17215)}`);
  if (isFrontend(c)) {
    const off = envSet(c, 'DYN_DISABLE_FRONTEND_ADMIN_API'), on = /^(1|true)$/i.test(String(c.env.DYN_ENABLE_FRONTEND_ADMIN_API ?? ''));
    if (!on) add('1.7.0', 'changed', off ? 'warning' : 'info', 'frontend-admin-api', off ? 'env DYN_DISABLE_FRONTEND_ADMIN_API' : 'frontend admin API (default)',
      `v1.7.0 turns the frontend admin API off by default and moves /router_policy, /router_policy/busy_threshold and /busy_threshold off the inference port to port 8002 on 127.0.0.1.${off ? ' DYN_DISABLE_FRONTEND_ADMIN_API is removed and ignored.' : ''} Anything that tunes the router through those routes on the inference port gets nothing.`,
      `Drop DYN_DISABLE_FRONTEND_ADMIN_API${off ? '' : ' if set'}; to keep the routes, set DYN_ENABLE_FRONTEND_ADMIN_API=1 and call DYN_FRONTEND_ADMIN_PORT (8002) from the pod, or set DYN_FRONTEND_ADMIN_HOST.`, `${AT('1.7.0')} ${PR(17165)}`);
  }
  if (isWorker(c) && ['vllm', 'sglang'].includes(c.module) && 'default-chat-template-kwargs' in f) add('1.7.0', 'changed', 'error', 'chat-template-kwargs', '--default-chat-template-kwargs', `v1.7.0 workers refuse --default-chat-template-kwargs: python -m dynamo.${c.module} fails at startup.`, 'Move it to python -m dynamo.frontend.', `${AT('1.7.0')} ${PR(16570)}`);
  if (envSet(c, 'NATS_SERVER') && !envSet(c, 'DYN_EVENT_PLANE') && !('event-plane' in f) && c.env.DYN_REQUEST_PLANE !== 'nats' && f['request-plane'] !== 'nats') {
    add('1.7.0', 'changed', 'warning', 'nats-event-plane', 'env NATS_SERVER', 'From v1.7.0, NATS_SERVER alone no longer opens a NATS connection: KV events that went over NATS stop unless the event plane is set.', 'Set DYN_EVENT_PLANE=nats (or use the NATS request plane) where KV events should go over NATS.', `${AT('1.7.0')} ${PR(17501)}`);
  }
  if (c.module === 'sglang' && 'kv-events-config' in f && !/format/.test(String(f['kv-events-config']))) add('1.7.0', 'changed', 'warning', 'sglang-kv-events-format', '--kv-events-config', 'From v1.7.0, SGLang workers publish KV events in Dynamo\'s format by default; a consumer that reads SGLang\'s own format sees a different shape.', 'Set format in --kv-events-config to keep the old format, or update the consumer.', `${AT('1.7.0')} ${PR(15746)}`);
  for (const [k, p] of Object.entries(c.probes)) {
    const handlers = ['exec', 'httpGet', 'tcpSocket', 'grpc'].filter(h => h in p);
    if (handlers.length !== 1) add('1.7.0', 'changed', 'error', 'probe-handler', k, `From v1.7.0 each supplied ${k} must define exactly one of exec, httpGet, tcpSocket or grpc; this one has ${handlers.length ? handlers.join(' and ') : 'none'}.`, 'Give the probe exactly one handler.', `${AT('1.7.0')} ${PR(15581)}`);
  }
  if (c.multinode && c.initContainers.includes('runtime') && !(c.roles || []).some(r => record(r) && r.name === 'leader') ) {
    add('1.7.0', 'changed', 'error', 'multinode-roles', 'multinode', 'From v1.7.0 a multinode component with a runtime init container needs explicit roles[] templates for leader and worker; automatic placement is gone.', `Add roles[] for leader and worker${c.backendFramework ? '' : ' and set backendFramework explicitly'}.`, `${AT('1.7.0')} ${PR(16685)}`);
  }

  // v1.8.0 (GA 17 December 2026)
  const R18 = n => `${AT('1.8.0')} ${PR(n)}`;
  if (c.module === 'sglang' && 'enable-dp-attention' in f) add('1.8.0', 'removed', 'error', 'sglang-dp-attention', '--enable-dp-attention',
    'v1.8.0 runs SGLang 1.0.0, which removed --enable-dp-attention: the worker fails at startup.', `Replace --enable-dp-attention plus --data-parallel-size with --attention-data-parallel-size (or --attn-dp-size)${f['data-parallel-size'] !== undefined && f['data-parallel-size'] !== true ? ` ${f['data-parallel-size']}` : ''}.`, R18(19471));
  if (f.connector === 'kvbm' || /--connector[= ]kvbm\b/.test(words2(c.argv))) add('1.8.0', 'removed', 'error', 'kvbm', '--connector kvbm', 'v1.8.0 removes the --connector kvbm option and the kvbm.trtllm_integration package.', 'Remove --connector kvbm and the KVBM settings, and use --publish-kv-events for KV-event publishing.', R18(17229));
  if (/\bDynamoConnector\b|kvbm\.vllm_integration/.test(words2(c.argv))) add('1.8.0', 'removed', 'error', 'kvbm-vllm-connector', 'DynamoConnector in --kv-transfer-config', 'v1.8.0 removes KVBM: the DynamoConnector (kvbm.vllm_integration.connector) a vLLM worker names in --kv-transfer-config no longer exists.', 'Remove DynamoConnector from --kv-transfer-config; for offload use LMCacheMPConnector or vLLM\'s OffloadingConnector.', R18(17229));
  const mistral = ['dyn-tool-call-parser', 'dyn-reasoning-parser'].filter(k => f[k] === 'mistral');
  if (mistral.length && !/^1$/.test(String(c.env.DYN_PARSER_VERSION ?? ''))) add('1.8.0', 'changed', 'warning', 'mistral-parser', mistral.map(k => `--${k} mistral`).join(', '),
    'From v1.8.0 the mistral tool-call and reasoning parsers map to the Mistral v11+ (Tekken) mistral_4 family; pre-v11 tokenizers are rejected at registration under DYN_PARSER_VERSION=auto or 2.', 'For a pre-v11 checkpoint (Mistral-7B-Instruct, for example) set DYN_PARSER_VERSION=1, or move to a v11+ checkpoint.', R18(18417));
  if (isFrontend(c)) {
    if ('default-chat-template-kwargs' in f) add('1.8.0', 'changed', 'warning', 'chat-template-kwargs-scope', '--default-chat-template-kwargs',
      'From v1.8.0 the frontend\'s --default-chat-template-kwargs merges into every chat, Responses and Anthropic request for all backends.', 'Review the values (such as {"enable_thinking": false}): they now reach every model this frontend serves.', R18(16570));
    const mode = f['router-mode'] ?? c.env.DYN_ROUTER_MODE ?? ('router-policy-config' in f ? 'kv' : null);
    if (mode === 'kv' && !('router-host-cache-hit-weight' in f) && !envSet(c, 'DYN_ROUTER_HOST_CACHE_HIT_WEIGHT')) add('1.8.0', 'changed', 'info', 'host-cache-hit-weight', 'router host_cache_hit_weight (default 0.75)',
      'From v1.8.0 the KV router ranks workers by device blocks plus 0.75 × host-cached blocks (DYN_ROUTER_HOST_CACHE_HIT_WEIGHT defaults to 0.75); before, it ranked by device blocks only, so routing can shift toward workers with a warm host cache.', 'Set --router-host-cache-hit-weight 0.0 (DYN_ROUTER_HOST_CACHE_HIT_WEIGHT, router.host_cache_hit_weight) to keep device-only ranking.', R18(15689));
    const legacy = ['DYN_REQUEST_CONTROL_TOKENS_AS_TEXT', 'DYN_RESPONSES_LEGACY_REASONING_REPLAY'].filter(k => envSet(c, k));
    if (legacy.length < 2) add('1.8.0', 'changed', 'info', 'frontend-request-encoding', `frontend request encoding${legacy.length ? ` (${legacy[0]} set)` : ' (defaults)'}`,
      `From v1.8.0 the frontend${legacy.includes('DYN_REQUEST_CONTROL_TOKENS_AS_TEXT') ? '' : ' encodes control-token text in prompts as ordinary text,'} answers 400 for NUL bytes in rendered chat prompts and rejects duplicate JSON keys${legacy.includes('DYN_RESPONSES_LEGACY_REASONING_REPLAY') ? '' : ', and emits Responses encrypted_content in a new replay encoding'}.`,
      `Clients that relied on the old behaviour: ${legacy.includes('DYN_REQUEST_CONTROL_TOKENS_AS_TEXT') ? '' : 'DYN_REQUEST_CONTROL_TOKENS_AS_TEXT=0 restores the previous control-token tokenization; '}${legacy.includes('DYN_RESPONSES_LEGACY_REASONING_REPLAY') ? '' : 'DYN_RESPONSES_LEGACY_REASONING_REPLAY=1 restores the legacy reasoning payloads; '}NUL bytes and duplicate keys have no switch.`, `${R18(18159)} ${PR(18307)}`);
  }
  if (/LMCacheConnectorV1\b/.test(words2(c.argv))) add('1.8.0', 'removed', 'error', 'lmcache-in-process', 'LMCacheConnectorV1', 'The ledger lists the legacy in-process LMCache connector (LMCacheConnectorV1 on vLLM CUDA) as removed in v1.8.0.', 'Move to LMCacheMPConnector with an lmcache server, or vLLM\'s OffloadingConnector for single-worker CPU offload.', `${AT('1.8.0')} ${PR(20224)}`);
  const anthropic = ['enable-anthropic-api', 'no-enable-anthropic-api'].filter(k => k in f).map(k => '--' + k).concat(envSet(c, 'DYN_ENABLE_ANTHROPIC_API') ? ['env DYN_ENABLE_ANTHROPIC_API'] : []);
  if (anthropic.length) {
    add('1.8.0', 'deprecated', 'warning', 'anthropic-api-option', anthropic.join(', '), 'The ledger deprecates the Anthropic Messages API enablement options in v1.8.0, scheduled for removal in v1.9.', 'Drop the flags and the variable.', `${AT('1.8.0')} ${PR(20025)}`);
    add('1.9.0', 'removed', 'error', 'anthropic-api-option', anthropic.join(', '), 'The Anthropic Messages API enablement options are scheduled for removal in v1.9.', 'Drop the flags and the variable.', `${AT('1.8.0')} ${PR(20025)}`);
  }
  if ('router-policy-config' in f && f['router-mode'] && f['router-mode'] !== true && f['router-mode'] !== 'kv') add('1.8.0', 'changed', 'error', 'policy-with-router-mode', `--router-mode ${f['router-mode']} --router-policy-config`, 'The ledger says v1.8.0 frontends reject --router-policy-config combined with a --router-mode other than kv.', 'Remove one of the two.', AT('1.8.0'));
  if ('dgdr-v1beta2-enabled' in f) add('1.8.0', 'changed', 'warning', 'dgdr-v1beta2-gate', '--dgdr-v1beta2-enabled', 'DGDR v1beta2 is available without a feature gate in v1.8.0.', 'Remove --dgdr-v1beta2-enabled from custom commands.', AT('1.8.0'));
  const ais = [...aisOld(f).map(k => '--' + k), ...aisEnv(c.env).map(k => 'env ' + k)];
  if (ais.length) {
    const both = 'ais-perf-model' in f || envSet(c, 'DYN_AIS_PERF_MODEL');
    add('1.8.0', 'deprecated', both ? 'error' : 'warning', 'ais-perf-inputs', ais.join(', '), `The ledger deprecates the separate AIS perf model inputs in v1.8.0 for --ais-perf-model, scheduled for removal in v1.9.0${both ? '; old and new together is an error' : ''}.`, 'Use --ais-perf-model (DYN_AIS_PERF_MODEL, ais_perf_model in config).', AT('1.8.0'));
    add('1.9.0', 'removed', 'error', 'ais-perf-inputs', ais.join(', '), 'The separate AIS perf model inputs are scheduled for removal in v1.9.0.', 'Use --ais-perf-model.', AT('1.8.0'));
  }
  if (!('response-plane' in f) && !envSet(c, 'DYN_RESPONSE_PLANE') && (isFrontend(c) || isWorker(c))) add('1.8.0', 'deprecated', 'info', 'response-plane-default', 'response plane (default tcp)', 'The ledger deprecates tcp as the default response plane in v1.8.0; velo becomes the default in v2.0.0.', 'Set DYN_RESPONSE_PLANE=tcp (or --response-plane tcp) to keep tcp, or velo to switch on your schedule.', `${AT('1.8.0')} ${PR(20271)}`);

  // v1.8.0, entries the ledger added after GA
  const log = c.env.DYN_LOG;
  if (log && /dynamo_runtime::metrics|dynamo_llm::http::service::metrics/.test(log) && !/\bdynamo_metrics\b/.test(log)) add('1.8.0', 'changed', 'warning', 'dyn-log-metrics-target', `env DYN_LOG=${log}`,
    'From v1.8.0 metric log events use the dynamo_metrics target; dynamo_runtime::metrics and dynamo_llm::http::service::metrics are not aliased, so this filter no longer selects them (only the OTLP exporter and transport instruments stay under dynamo_runtime::metrics).', 'Add dynamo_metrics=<level> to DYN_LOG.', AT('1.8.0'));
  if ('routing-pool' in f && !('routing-pool-region' in f)) add('1.8.0', 'changed', 'error', 'routing-pool-region', `--routing-pool ${f['routing-pool'] === true ? '' : f['routing-pool']}`.trim(),
    'From v1.8.0 a Pool Relay started with --routing-pool requires --routing-pool-region (it registers with Global Discovery on each lease heartbeat).', 'Add --routing-pool-region with the relay\'s region.', `${AT('1.8.0')} ${PR(17716)} ${PR(18077)}`);
  const types = typeof f['endpoint-types'] === 'string' ? f['endpoint-types'].split(',').map(x => x.trim()) : String(c.env.DYN_ENDPOINT_TYPES ?? '').split(',').map(x => x.trim());
  if (types.includes('chat') && types.includes('realtime')) add('1.8.0', 'changed', 'error', 'realtime-endpoint-types', `endpoint types ${types.join(',')}`, 'From v1.8.0 realtime workers reject --endpoint-types chat,realtime at startup.', 'Run realtime on its own worker with --endpoint-types realtime, and chat on another.', `${AT('1.8.0')} ${PR(20116)} ${PR(17520)}`);
  const rt = ['realtime' in f ? '--realtime' : null, /^(1|true)$/i.test(String(c.env.DYN_OMNI_REALTIME ?? '')) ? `env DYN_OMNI_REALTIME=${c.env.DYN_OMNI_REALTIME}` : null].filter(Boolean);
  if (rt.length) add('1.8.0', 'deprecated', 'warning', 'omni-realtime-selector', rt.join(', '), 'The ledger deprecates the Omni realtime selectors --realtime and DYN_OMNI_REALTIME=true in v1.8.0.', 'Use --endpoint-types realtime (DYN_ENDPOINT_TYPES=realtime).', `${AT('1.8.0')} ${PR(20116)}`);
  const muse = ['dyn-tool-call-parser', 'dyn-reasoning-parser'].filter(k => f[k] === 'muse');
  if (muse.length) add('1.8.0', 'deprecated', 'warning', 'muse-parser', muse.map(k => `--${k} muse`).join(', '), 'The ledger deprecates the muse tool-call and reasoning parser alias in v1.8.0.', 'Use muse_glimmer (or muse_spark_open for Muse Spark Open).', `${AT('1.8.0')} ${PR(18252)}`);
  const kvbmEnv = Object.keys(c.env).filter(k => k.startsWith('DYN_KVBM_'));
  if (kvbmEnv.length) add('1.8.0', 'removed', 'warning', 'kvbm-env', `env ${kvbmEnv.join(', ')}`, 'v1.8.0 removes KVBM (deprecated since v1.5.0) and its DYN_KVBM_* variables: they are ignored.', 'Remove them; for offload use LMCacheMPConnector or vLLM\'s OffloadingConnector.', AT('1.8.0'));
  if (/\baisimulate(_core)?\b/.test(words2(c.argv))) add('1.8.0', 'changed', 'error', 'aisim-rename', 'aisimulate', 'v1.8.0 renames the aisimulate and aisimulate_core packages to aisim and aisim_core, and the aisimulate.* entry-point groups to aisim.*.', 'Use aisim (python -m aisim…, aisim.* entry points).', `${AT('1.8.0')} ${PR(18745)}`);
  if (typeof f['ais-perf-model'] === 'string' && /"(roles|dataset_profiles)"\s*:/.test(f['ais-perf-model'])) add('1.8.0', 'changed', 'error', 'ais-perf-model-roles', '--ais-perf-model {"roles": …}', 'From v1.8.0 the Planner\'s ais_perf_model no longer takes a roles (or dataset_profiles) mapping: it is one perf model config, or a list of configs that each name their worker_type.', 'Flatten the roles entries into one config or a list, each with worker_type.', `${AT('1.8.0')} ${PR(18680)}`);

  // v1.9.0 (upcoming), entries the ledger added after GA
  if (/\bdurable_kv_events\b/.test(words2(c.argv))) add('1.9.0', 'removed', 'error', 'durable-kv-events', 'durable_kv_events', 'The ledger removes the v1.3 Router-config compatibility in v1.9.0: a Router config with durable_kv_events fails with an unknown-field error (false was ignored until now).', 'Remove durable_kv_events from the Router config.', `${AT('1.9.0')} ${PR(20574)}`);
  if (isFrontend(c) && 'grpc-metrics-port' in f) {
    const port = String(f['grpc-metrics-port']);
    const old = Object.entries(c.probes).filter(([, p]) => record(p.httpGet) && /^\/(v1\/models|openapi\.json|docs)\b/.test(String(p.httpGet.path || '')) && String(p.httpGet.port) === port);
    if (old.length) add('1.9.0', 'changed', 'error', 'grpc-metrics-port-routes', old.map(([k, p]) => `${k} ${p.httpGet.path} on ${port}`).join(', '), 'The ledger says the --grpc-metrics-port listener no longer answers /v1/models, /openapi.json or /docs in v1.9.0; it serves /health, /live and /metrics, so this probe fails.', 'Point the probe at /health on that port.', AT('1.9.0'));
  }
  // v1.9.0 (upcoming)
  if (/mocker/.test(c.module || '')) {
    if ('sglang-page-size' in f) add('1.9.0', 'removed', 'error', 'mocker-sglang-aliases', `--sglang-page-size ${f['sglang-page-size']}`, 'The ledger removes the mocker\'s --sglang-page-size alias in v1.9.0.', `Use --block-size ${f['sglang-page-size']}.`, `${AT('1.9.0')} ${PR(20549)}`);
    if (f['sglang-schedule-policy'] === 'fcfs') add('1.9.0', 'removed', 'error', 'mocker-sglang-aliases', '--sglang-schedule-policy fcfs', 'The ledger removes the mocker\'s fcfs alias in v1.9.0 (fifo and lpm remain).', 'Use --sglang-schedule-policy fifo.', `${AT('1.9.0')} ${PR(20549)}`);
  }
  return out;
}

// documents: Helm values, Router policy files and DGDRs, by dotted path
function documentRules(d) {
  const out = [];
  const add = (since, kind, severity, id, setting, message, advice, source) => out.push({ since, kind, severity, id, setting, message, advice, source });
  const flat = flatten(d.doc);
  const has = suffix => flat.filter(([p]) => p === suffix || p.endsWith('.' + suffix));
  for (const [p, v] of flat) {
    if (/(^|\.)hardware\.gpuSku$/.test(p) && v === 'gb200_sxm') add('1.6.0', 'deprecated', 'warning', 'gpu-sku-gb200-sxm', `${p}: gb200_sxm`, 'v1.6.0 deprecates the gb200_sxm GPU SKU in DGDR v1beta1; the admission webhook warns.', 'Use gb200.', AT('1.6.0'));
  }
  for (const [p] of has('planner.powerAwareness.enabled')) add('1.6.0', 'deprecated', 'warning', 'planner-power-awareness', p, 'v1.6.0 deprecates the planner.powerAwareness.enabled Helm value.', 'Move power awareness to the Planner\'s own configuration, as the ledger describes, and drop the value.', AT('1.6.0'));
  for (const [p] of has('grovePreflight.enabled')) add('1.7.0', 'removed', 'warning', 'grove-preflight', p, 'v1.7.0 removes grovePreflight.enabled from the standalone operator chart: the value is ignored and the preflight no longer runs.', 'Deploy through the platform chart (which runs the preflight), or run your own check.', `${AT('1.7.0')} ${PR(16670)}`);
  for (const [p] of has('grove.crdInstaller.enabled')) add('1.7.0', 'changed', 'warning', 'grove-crd-installer', p, 'v1.7.0 requires Grove v0.2.0-beta1 and replaces grove.crdInstaller.enabled with crdInstaller.upgradeCRDs.', 'Set crdInstaller.upgradeCRDs instead.', `${AT('1.7.0')} ${PR(17851)}`);
  const keys = [...new Set(flat.flatMap(([p]) => p.replace(/\[\d+\]/g, '').split('.').filter(k => FAMILY.includes(k))))];
  if (keys.length) {
    add('1.7.0', 'deprecated', 'warning', 'router-policy-family', keys.join(', '), 'v1.7.0 deprecates the Router\'s policy-family and cache-bucket policy format; removal is planned for v1.8.0.', 'Rewrite the policy in the flat policy-class format.', `${AT('1.7.0')} ${PR(18298)}`);
    add('1.8.0', 'removed', 'error', 'router-policy-family', keys.join(', '), 'The policy-family and cache-bucket policy format is planned for removal in v1.8.0.', 'Rewrite the policy in the flat policy-class format.', `${AT('1.7.0')} ${PR(18298)}`);
  }
  if (flat.some(([p]) => lastKey(p) === 'prefill_busy_threshold')) add('1.7.0', 'deprecated', 'warning', 'prefill-busy-threshold', 'prefill_busy_threshold', 'v1.7.0 deprecates the absolute prefill busy threshold in the policy YAML.', 'Use prefill_busy_threshold_frac.', `${AT('1.7.0')} ${PR(16620)}`);
  if (d.kind === 'DynamoGraphDeploymentRequest' && !flat.some(([p]) => /(^|\.)hardware\.gpuSku$/.test(p))) add('1.7.0', 'changed', 'info', 'gpu-sku-default', 'spec.hardware.gpuSku (unset)', 'From v1.7.0 a DGDR without gpuSku picks the node type with the most GPUs, and the v1beta1 defaults for autoApply, enableGpuDiscovery and useMocker come from the admission webhook.', 'Set spec.hardware.gpuSku if the request should land on a particular GPU.', `${AT('1.7.0')} ${PR(17308)}`);
  // v1.8.0, entries the ledger added after GA
  if (d.kind === 'DynamoGraphDeployment' && record(d.doc.spec) && Array.isArray(d.doc.spec.env)) {
    const names = d.doc.spec.env.filter(record).map(e => e.name), dup = [...new Set(names.filter((n, i) => names.indexOf(n) !== i))];
    if (dup.length) add('1.8.0', 'changed', 'error', 'dgd-env-duplicates', `spec.env: ${dup.join(', ')}`, 'From v1.8.0 admission rejects duplicate names in a DynamoGraphDeployment\'s spec.env, even on unchanged updates, and the list is applied in source order.', 'Keep one entry per name.', `${AT('1.8.0')} ${PR(15376)}`);
  }
  if (/^Dynamo(Graph|Component)Deployment$/.test(d.kind)) {
    const walk = (x, at, backend) => {
      if (Array.isArray(x)) { x.forEach((v, i) => walk(v, `${at}[${i}]`, backend)); return; }
      if (!record(x)) return;
      const be = typeof x.backendFramework === 'string' ? x.backendFramework : backend;
      const missing = [];
      if (record(x.compilationCache) && !x.compilationCache.mountPath) missing.push(`${at ? at + '.' : ''}compilationCache.mountPath`);
      if (Array.isArray(x.volumeMounts)) x.volumeMounts.forEach((v, i) => { if (record(v) && v.useAsCompilationCache === true && !v.mountPoint) missing.push(`${at ? at + '.' : ''}volumeMounts[${i}].mountPoint`); });
      if (missing.length && !/^vllm$/i.test(be || '')) add('1.8.0', 'changed', be ? 'error' : 'warning', 'compilation-cache-mount', missing.join(', '),
        `From v1.8.0 admission requires a compilation cache mount path unless the resolved backend is vLLM${be ? ` (this one is ${be})` : ' (no backendFramework here, so it depends on how it resolves)'}.`, 'Set compilationCache.mountPath (volumeMounts[].mountPoint for v1alpha1 useAsCompilationCache).', `${AT('1.8.0')} ${PR(19465)}`);
      for (const [k, v] of Object.entries(x)) if (k !== 'compilationCache' && k !== 'volumeMounts') walk(v, at ? `${at}.${k}` : k, be);
    };
    walk(d.doc.spec, 'spec', null);
  }
  const roles = flat.filter(([p]) => /(^|\.)ais_perf_model\.(roles|dataset_profiles)(\.|\[|$)/.test(p)).map(([p]) => p.replace(/^(.*?ais_perf_model\.(roles|dataset_profiles)).*$/, '$1'));
  if (roles.length) add('1.8.0', 'changed', 'error', 'ais-perf-model-roles', [...new Set(roles)].join(', '), 'From v1.8.0 the Planner\'s ais_perf_model no longer takes a roles (or dataset_profiles) mapping: it is one perf model config, or a list of configs that each name their worker_type.', 'Flatten the roles entries into one config or a list, each with worker_type.', `${AT('1.8.0')} ${PR(18680)}`);
  // v1.9.0 (upcoming), entries the ledger added after GA
  const durable = flat.filter(([p]) => lastKey(p) === 'durable_kv_events').map(([p]) => p);
  if (durable.length) add('1.9.0', 'removed', 'error', 'durable-kv-events', durable.join(', '), 'The ledger removes the v1.3 Router-config compatibility in v1.9.0: a Router config with durable_kv_events fails with an unknown-field error, including through KvRouterConfig.from_json (false was ignored until now).', 'Remove durable_kv_events from the Router config.', `${AT('1.9.0')} ${PR(20574)}`);
  if (!d.doc.kind && 'context_length' in d.doc && (record(d.doc.runtime_config) || /card/i.test(d.file))) {
    const rc = record(d.doc.runtime_config) && d.doc.runtime_config.context_length !== undefined && d.doc.runtime_config.context_length !== null;
    add('1.9.0', 'removed', rc ? 'warning' : 'error', 'model-card-context-length', 'context_length (top level)', `The ledger removes v1.2 model-card compatibility in v1.9.0: the top-level context_length is no longer read or written${rc ? '; runtime_config.context_length is set, so only the top-level copy goes' : ', and without runtime_config.context_length the card\'s context length becomes 0'}.`, 'Move it to runtime_config.context_length.', `${AT('1.9.0')} ${PR(20601)}`);
  }
  const SWEEP = ['scaling_policy', 'fpm_sampling', 'load_sensitivity', 'load_predictor_candidates'];
  const flatPresets = [...new Set(flat.filter(([p]) => SWEEP.includes(lastKey(p))).map(([p]) => p.replace(/\[\d+\]$/, '')))];
  const sweeper = flatPresets.length > 1 || flat.some(([p]) => /(^|\.)(planner|sweep\w*)(\.|\[)/i.test(p)) || /planner|sweep/i.test(d.file);
  if (flatPresets.length && sweeper) add('1.9.0', 'removed', 'error', 'sweeper-flat-presets', flatPresets.join(', '), 'The ledger removes the flat Planner Sweeper presets in v1.9.0 (deprecated since v1.5.0).', 'Nest them: scaling_policy: {preset: [...]}, fpm_sampling: {preset: [...]}, load_sensitivity: {preset: [...]}, and load_predictor: {preset: [...]} in place of load_predictor_candidates.', `${AT('1.9.0')} ${PR(20558)}`);
  for (const k of ['dgdrV1Beta2.enabled', 'dgdrV1Beta2.plannerLiveRetune']) for (const [p] of has(k)) add('1.8.0', 'changed', 'warning', 'dgdr-v1beta2-gate', p, 'DGDR v1beta2 is available without a feature gate in v1.8.0.', 'Remove the value from your overrides (keep retune.executor: dgdr in the Planner config for live retune).', AT('1.8.0'));
  return out;
}

// ---- the preflight -----------------------------------------------------------------------------------------------
const RANK = { error: 0, warning: 1, info: 2 };
export function preflight({ components = [], documents = [] }, { target, from = null } = {}) {
  const t = parseTarget(target);
  const f = parseFrom(from);
  if (f !== null && vcmp(f, t.version) >= 0) throw new UsageError(`--from ${f} is not older than --target ${t.version}`);
  if (!components.length && !documents.length) throw new UsageError('nothing to check');
  const applies = (r, current) => vcmp(t.version, r.since) >= 0 && (r.kind === 'deprecated' || current === null || vcmp(current, r.since) < 0);
  const seen = new Map();
  const comps = components.map(c => {
    const n = (seen.get(c.name) || 0) + 1; seen.set(c.name, n);
    const image = imageVersion(c.image);
    const current = f ?? image;
    return { ...c, name: n > 1 ? `${c.name}#${n}` : c.name, version: { current, source: f !== null ? 'flag' : image !== null ? 'image' : null } };
  });
  const findings = [];
  const keep = (rules, where, current) => {
    // a later release's rule supersedes an earlier one for the same id and setting (deprecated → removed)
    const ok = rules.filter(r => applies(r, current));
    for (const r of ok) {
      if (ok.some(o => o !== r && o.id === r.id && o.setting === r.setting && vcmp(o.since, r.since) > 0)) continue;
      findings.push({ id: r.id, component: where, severity: r.severity, setting: r.setting, message: r.message, advice: r.advice, source: r.source, since: r.since, kind: r.kind, upcoming: UPCOMING.includes(r.since) });
    }
  };
  for (const c of comps) keep(componentRules(c), c.name, c.version.current);
  for (const d of documents) keep(documentRules(d), `${d.file}${d.kind !== 'values' ? ` (${d.kind} ${d.name})` : ''}`, f);
  // across the fleet: frontends whose metric labels change shape (v1.8.0)
  const fronts = comps.filter(isFrontend);
  if (fronts.length && vcmp(t.version, '1.9.0') >= 0) findings.push({ id: 'worker-id-labels', component: fronts.map(c => c.name).join(', '), severity: 'info', setting: 'worker_id, router_worker_id, router_id labels',
    message: 'The ledger changes the Prometheus labels for discovery instance IDs to lowercase hex in v1.9.0 (worker_id="123" becomes worker_id="7b"): dashboards and alerts that select a decimal worker_id stop matching.',
    advice: 'Update dashboard and alert selectors on worker_id, router_worker_id and router_id; gpu-health metrics-lint lists the queries that use them.', source: `${AT('1.9.0')} ${PR(19460)}`, since: '1.9.0', kind: 'changed', upcoming: UPCOMING.includes('1.9.0') });
  // v1.9.0: workers write router_prefill_load_model as "ais"; a v1.5 or older frontend does not recognise the card
  const loadModel = comps.filter(c => 'router-prefill-load-model' in flagsOf(c.argv) || 'DYN_ROUTER_PREFILL_LOAD_MODEL' in c.env);
  const oldFronts = fronts.filter(c => c.version.current !== null && vcmp(c.version.current, '1.6.0') < 0);
  if (vcmp(t.version, '1.9.0') >= 0 && loadModel.length && oldFronts.length) findings.push({ id: 'prefill-load-model-cards', component: oldFronts.map(c => c.name).join(', '), severity: 'warning', setting: 'router_prefill_load_model',
    message: `The ledger says v1.9.0 workers write router_prefill_load_model as "ais" (it was "aic"); frontends from v1.6 read both, but a v1.5 or older frontend does not recognise the card. ${loadModel.map(c => c.name).join(', ')} set${loadModel.length === 1 ? 's' : ''} the prefill load model, and ${oldFronts.map(c => `${c.name} runs ${c.version.current}`).join(', ')}.`,
    advice: 'Upgrade the frontends to v1.6 or later before the workers.', source: `${AT('1.9.0')} ${PR(20621)}`, since: '1.9.0', kind: 'changed', upcoming: UPCOMING.includes('1.9.0') });
  // v1.8.0: a standalone KV indexer refcounts repeated block stores by default; SGLang event sources need idempotent stores
  const reaches18 = vcmp(t.version, '1.8.0') >= 0, older = c => c.version.current === null || vcmp(c.version.current, '1.8.0') < 0;
  const indexers = comps.filter(c => /indexer/.test(c.module || '') && older(c) && !('idempotent-stores' in flagsOf(c.argv)));
  const sglangKv = comps.filter(c => c.module === 'sglang' && ('kv-events-config' in flagsOf(c.argv) || 'publish-kv-events' in flagsOf(c.argv)));
  if (reaches18 && indexers.length && sglangKv.length) findings.push({ id: 'indexer-idempotent-stores', component: indexers.map(c => c.name).join(', '), severity: 'warning', setting: 'idempotent_stores (default false)',
    message: `From v1.8.0 the standalone KV indexer refcounts repeated block store events by default (idempotent_stores=false), so a block stays indexed until its last remove. SGLang event sources (${sglangKv.map(c => c.name).join(', ')}) need idempotent stores, or single removes no longer evict their blocks and routing sees cache that is gone.`,
    advice: 'Register the SGLang event sources with idempotent_stores: true, or start the indexer with --idempotent-stores; leave it false for vLLM.', source: `${AT('1.8.0')} ${PR(18476)}`, since: '1.8.0', kind: 'changed', upcoming: false });
  // v1.8.0: a crash-looping graph is failed, not pending
  const graphs = [...new Set(comps.filter(c => c.from === 'DynamoGraphDeployment' && older(c)).map(c => c.name.split('/')[0]))];
  if (reaches18 && graphs.length) findings.push({ id: 'graph-failed-state', component: graphs.join(', '), severity: 'info', setting: 'DynamoGraphDeployment status',
    message: 'From v1.8.0 a DynamoGraphDeployment whose component crash-loops reports failed with reason component_crash_looping (it stayed pending before), and a DynamoComponentDeployment sets Available=False with reason ContainerCrashLooping.',
    advice: 'Update Argo CD health checks, CI waits and alerts that assumed a crash-looping graph stays pending.', source: `${RELEASE_NOTES_180} ${PR(16426)}`, since: '1.8.0', kind: 'changed', upcoming: false });
  findings.sort((a, b) => RANK[a.severity] - RANK[b.severity] || vcmp(a.since, b.since));
  const counts = { error: 0, warning: 0, info: 0 };
  for (const x of findings) counts[x.severity]++;
  const released = findings.filter(x => !x.upcoming && x.severity === 'error').length;
  const done = comps.filter(c => c.version.current !== null && vcmp(c.version.current, t.version) >= 0).map(c => c.name);
  return {
    kind: 'aiinfra.inference.dynamo-preflight', version: 1, target: t.version, from: f, checksThrough: t.through, upcoming: t.upcoming,
    verdict: counts.error ? 'blocked' : counts.warning ? 'warnings' : 'no_known_incompatibilities', blocking: counts.error, blockingReleased: released, counts,
    components: comps.map(c => ({ name: c.name, from: c.from, module: c.module, componentType: c.componentType, subComponentType: c.subComponentType, image: c.image, version: c.version })),
    documents: documents.map(d => ({ file: d.file, kind: d.kind, name: d.name })),
    findings,
    scope: SCOPE + (t.beyond ? ` Changes after v1.9.0 are not checked (target ${t.version}).` : '') + (done.length ? ` Components already at or past ${t.version} have nothing to check: ${done.join(', ')}.` : ''),
  };
}
