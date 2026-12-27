// SGLang 1.0 across a fleet. SGLang v1.0.0 (4 December 2026) turned several soft edges into hard ones: removed flags
// and environment variables stop startup, the legacy SGL_ prefix stops startup, some speculative-decoding, pipeline
// and EPLB combinations are rejected, sgl-model-gateway is gone (sgl-router replaces it), and the administrative
// routes (weight updates, memory release, pause and continue, LoRA load, profiling, internal state, PD role switch…)
// answer HTTP 403 unless the server has its own admin key: --api-key alone no longer unlocks them. An RL trainer that
// pushed weights with the inference key, or a preStop hook that pauses generation, fails only after the upgrade.
//
// This reads what a fleet already has (Kubernetes manifests: Deployments, StatefulSets, Jobs, CronJobs,
// LeaderWorkerSets, any workload with a pod template, ConfigMaps holding trainer scripts, a kubectl List) and reports,
// per SGLang server, what 1.0 changes for it, and who in the same namespace calls its admin routes. Read-only.
//
// Sources: https://www.lmsys.org/blog/2026-12-04-sglang-v1/ (release, router, CUDA 13 note, rejected settings),
// https://github.com/sgl-project/sglang/releases/tag/v1.0.0 ("Upgrading from 0.5"),
// https://docs.sglang.io/docs/advanced_features/sglang_for_rl.md (admin routes, Authorization: Bearer, 403) and
// https://docs.sglang.io/docs/basic_usage/native_api.md (admin endpoints, /flush_cache once an admin key is set).
import path from 'node:path';
import { parseYaml, UsageError } from './cli.mjs';
import { words } from './drift.mjs';
import { flagsOf } from './dynamo-preflight.mjs';

export const BLOG = 'https://www.lmsys.org/blog/2026-12-04-sglang-v1/';
export const NOTES = 'https://github.com/sgl-project/sglang/releases/tag/v1.0.0';
export const RL_DOC = 'https://docs.sglang.io/docs/advanced_features/sglang_for_rl.md';
export const API_DOC = 'https://docs.sglang.io/docs/basic_usage/native_api.md';

const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const PROBES = ['livenessProbe', 'readinessProbe', 'startupProbe'];

// the routes SGLang 1.0 locks behind --admin-api-key (release notes, RL and native API docs)
export const ADMIN_ROUTE = /\/(update_weights_from_[a-z_]+|begin_weight_update|end_weight_update|init_weights_update_group|destroy_weights_update_group|update_weight_version|release_memory_occupation|resume_memory_occupation|pause_generation|continue_generation|load_lora_adapter|unload_lora_adapter|start_profile|stop_profile|set_internal_state|configure_logging|pd_role_switch|(?:start|stop|dump)_expert_distribution_record)\b/;
const FLUSH = /\/flush_cache\b/;
const AUTH = /authorization/i;

// ---- inputs ------------------------------------------------------------------------------------------------------
export function readManifests(text, file) {
  const name = file === '-' ? 'stdin' : path.basename(file);
  const t = text.trim();
  if (!t) throw new UsageError(`${file}: empty`);
  let docs;
  if (t[0] === '{' || t[0] === '[') { try { docs = [JSON.parse(t)]; } catch (e) { throw new UsageError(`${file}: not valid JSON (${e.message})`); } }
  else { try { docs = text.split(/^---\s*$/m).filter(d => d.trim()).map(parseYaml); } catch (e) { throw new UsageError(`${file}: not valid YAML (${e.message})`); } }
  const items = docs.flatMap(d => (record(d) && d.kind === 'List' && Array.isArray(d.items) ? d.items : Array.isArray(d) ? d : [d])).filter(record);
  if (!items.some(d => typeof d.kind === 'string')) throw new UsageError(`${file}: no Kubernetes object (kind) found`);
  return { file: name, docs: items };
}

// the words of a container's command and args: a whole shell string (sh -c "python3 -m sglang.launch_server …") is split
const argvOf = c => [].concat(c.command || [], c.args || []).map(String).flatMap(w => {
  const t = w.trim();
  if (!/\s/.test(t) || /^--[\w.-]+=/.test(t)) return [w];
  return words(t);
});
// env: name → { value (literal or null), ref ('secret:name/key', 'configmap:name/key' or null) }
const envOf = e => Object.fromEntries((Array.isArray(e) ? e : []).filter(x => record(x) && typeof x.name === 'string').map(x => {
  const vf = record(x.valueFrom) ? x.valueFrom : null;
  const sk = vf && record(vf.secretKeyRef) ? vf.secretKeyRef : null, ck = vf && record(vf.configMapKeyRef) ? vf.configMapKeyRef : null;
  return [x.name, { value: 'value' in x && !record(x.value) && x.value !== null ? String(x.value) : null,
    ref: sk ? `secret:${sk.name}/${sk.key}` : ck ? `configmap:${ck.name}/${ck.key}` : vf ? 'valueFrom' : null }];
}));

export const isServer = (argv, image) => {
  const s = argv.join(' ');
  if (/sgl-?model-?gateway|sgl_model_gateway|sglang_router|sgl-router/.test(s + ' ' + image)) return false;
  return /\bsglang\.launch_server\b/.test(s) || /(^|\s|\/)sglang\s+serve\b/.test(s) || /(^|\/)lmsysorg\/sglang(:|@|$)/.test(image);
};
const isGateway = (argv, image) => /sgl-model-gateway|sgl_model_gateway/.test(argv.join(' ') + ' ' + image);
// lmsysorg/sglang:v1.0.1-cu130 → 1.0.1
export const imageVersion = image => { const m = /(?:^|\/)lmsysorg\/sglang:v?(\d+\.\d+(?:\.\d+)?)/.exec(image || ''); return m ? m[1] : null; };

// every container (and init container) of every pod template in a document, with where it lives
export function containersOf(doc, file) {
  const out = [];
  const owner = `${doc.kind}/${record(doc.metadata) && typeof doc.metadata.name === 'string' ? doc.metadata.name : file}`;
  const namespace = record(doc.metadata) && typeof doc.metadata.namespace === 'string' ? doc.metadata.namespace : 'default';
  // replicas of the workload (Deployment, StatefulSet, LeaderWorkerSet); null where the kind has none or it is unset
  const replicas = record(doc.spec) && Number.isFinite(Number(doc.spec.replicas)) && doc.spec.replicas !== null ? Number(doc.spec.replicas) : null;
  const visit = x => {
    if (Array.isArray(x)) { for (const v of x) visit(v); return; }
    if (!record(x)) return;
    for (const key of ['containers', 'initContainers']) if (Array.isArray(x[key])) {
      for (const c of x[key].filter(record)) {
        const argv = argvOf(c), image = typeof c.image === 'string' ? c.image : '';
        out.push({ component: `${file}: ${owner}/${c.name || 'container'}`, owner, namespace, replicas, name: c.name || 'container', argv, image,
          env: envOf(c.env), envFrom: Array.isArray(c.envFrom) && c.envFrom.length > 0,
          probes: Object.fromEntries(PROBES.filter(k => record(c[k])).map(k => [k, c[k]])), lifecycle: record(c.lifecycle) ? c.lifecycle : {} });
      }
    }
    for (const [k, v] of Object.entries(x)) if (k !== 'containers' && k !== 'initContainers' && k !== 'metadata') visit(v);
  };
  visit(doc.spec);
  return out;
}

// every string in a document, with its dotted path
export const strings = (x, at = '', out = []) => {
  if (typeof x === 'string') out.push([at, x]);
  else if (Array.isArray(x)) x.forEach((v, i) => strings(v, `${at}[${i}]`, out));
  else if (record(x)) for (const [k, v] of Object.entries(x)) strings(v, at ? `${at}.${k}` : k, out);
  return out;
};

// ---- a key's source ----------------------------------------------------------------------------------------------
// --admin-api-key VALUE, --admin-api-key $(VAR) or env SGLANG_ADMIN_API_KEY → { state: set|absent|unknown, how, literal, ref }
function keySource(c, f, flag, envName) {
  const fromEnv = (name, how) => {
    const e = c.env[name];
    if (!e) return null;
    return { state: 'set', how, literal: e.ref === null && e.value !== null, configMap: (e.ref || '').startsWith('configmap:'), ref: e.ref && e.ref.startsWith('secret:') ? e.ref : null };
  };
  if (flag in f && f[flag] !== true) {
    const m = /^\$\(([A-Za-z_][A-Za-z0-9_]*)\)$/.exec(String(f[flag]));
    if (m) return fromEnv(m[1], `--${flag} $(${m[1]})`) ?? { state: c.envFrom ? 'unknown' : 'set', how: `--${flag} $(${m[1]})`, literal: false, configMap: false, ref: null };
    return { state: 'set', how: `--${flag}`, literal: true, configMap: false, ref: null };
  }
  if (envName) { const e = fromEnv(envName, `env ${envName}`); if (e) return e; }
  return { state: c.envFrom ? 'unknown' : 'absent', how: null, literal: false, configMap: false, ref: null };
}

// ---- the checks --------------------------------------------------------------------------------------------------
// removedFlags: (argv) → [{flag, advice}] from the profile table (shared with --profile)
export function checkFleet(inputs, { target, removedFlags }) {
  const major = target.startsWith('1.');
  const findings = [];
  const add = (sev, id, component, setting, message, advice, source, extra = {}) =>
    findings.push({ id, component, severity: major || sev === 'info' ? sev : 'warning', setting, message, advice, source, ...extra });

  const containers = inputs.flatMap(i => i.docs.flatMap(d => containersOf(d, i.file)));
  const servers = [], callers = [];
  const hooksOf = c => [...PROBES.filter(k => c.probes[k]).map(k => [k, c.probes[k]]), ...['postStart', 'preStop'].filter(k => record(c.lifecycle[k])).map(k => [`lifecycle.${k}`, c.lifecycle[k]])];
  const hookTarget = h => {
    const http = record(h.httpGet) ? h.httpGet : null, exec = record(h.exec) && Array.isArray(h.exec.command) ? h.exec.command.map(String).join(' ') : null;
    return { http, target: http ? String(http.path ?? '') : exec ?? '',
      authed: http ? (Array.isArray(http.httpHeaders) && http.httpHeaders.some(x => record(x) && AUTH.test(String(x.name)))) : AUTH.test(exec ?? '') };
  };
  for (const c of containers) {
    if (isGateway(c.argv, c.image)) {
      add('error', 'sgl-model-gateway-removed', c.component, c.image || 'sgl-model-gateway', 'SGLang 1.0 removes sgl-model-gateway from the repository; sgl-router v0.1.0 replaces it, and some gateway features (TLS termination and rate limiting among them) are not in sgl-router yet.',
        'Move to sgl-router (PyPI sgl-router, image lmsysorg/sgl-router; the SGLang 1.0 images ship it). Terminate TLS and rate-limit in front of it (your gateway or ingress) until sgl-router has them.', `${BLOG} ${NOTES}`);
      continue;
    }
    if (!isServer(c.argv, c.image)) {
      // another container's probes and hooks that call admin routes are callers like any other
      for (const [where, h] of hooksOf(c)) { const m = ADMIN_ROUTE.exec(hookTarget(h).target); if (m) callers.push({ where: `${c.component} ${where}`, namespace: c.namespace, route: '/' + m[1] }); }
      continue;
    }
    const f = flagsOf(c.argv);
    const admin = keySource(c, f, 'admin-api-key', 'SGLANG_ADMIN_API_KEY');
    const api = keySource(c, f, 'api-key', null);
    const s = { ...c, flags: f, admin, api, version: imageVersion(c.image) };
    servers.push(s);

    // 1. removed flags and choice values
    for (const r of removedFlags(c.argv)) add('error', 'removed-flag', c.component, `--${r.flag}`, `SGLang 1.0 rejects --${r.flag}${r.value !== undefined ? ` ${r.value}` : ''} at startup.`, r.advice, NOTES, { flag: r.flag });

    // 3. environment variables
    const sgl = Object.keys(c.env).filter(k => k.startsWith('SGL_'));
    if (sgl.length) add('error', 'sgl-env-prefix', c.component, `env ${sgl.join(', ')}`, 'SGLang 1.0 stops at startup on the legacy SGL_ environment variable prefix.', `Rename to the SGLANG_ prefix (${sgl.map(k => 'SGLANG_' + k.slice(4)).join(', ')}) after checking each name in the release notes; drop variables 1.0 no longer reads.`, NOTES);
    const q35 = Object.keys(c.env).filter(k => k.startsWith('SGLANG_Q35MF_'));
    if (q35.length) add('error', 'renamed-env', c.component, `env ${q35.join(', ')}`, 'SGLang 1.0 renames SGLANG_Q35MF_* to SGLANG_OPT_*; old names of renamed variables stop startup.', `Rename to ${q35.map(k => k.replace('SGLANG_Q35MF_', 'SGLANG_OPT_')).join(', ')}.`, NOTES);

    // 4. settings 1.0 rejects at startup
    const algo = String(f['speculative-algorithm'] ?? '').toUpperCase();
    if (['DFLASH', 'DSPARK'].includes(algo) && 'speculative-num-steps' in f && Number(f['speculative-num-steps']) !== 1)
      add('error', 'speculative-num-steps', c.component, `--speculative-algorithm ${f['speculative-algorithm']} --speculative-num-steps ${f['speculative-num-steps']}`, `SGLang 0.5 reduced --speculative-num-steps to 1 with ${algo}; 1.0 rejects it at startup.`, 'Set --speculative-num-steps 1 (or drop it).', `${BLOG} ${NOTES}`);
    if (Number(f['pp-size']) > 1 && Number(f['scheduler-recv-interval']) > 1)
      add('error', 'pp-recv-interval', c.component, `--pp-size ${f['pp-size']} --scheduler-recv-interval ${f['scheduler-recv-interval']}`, 'SGLang 1.0 rejects --scheduler-recv-interval above 1 with pipeline parallelism.', 'Drop --scheduler-recv-interval (or set it to 1) on pipeline-parallel servers.', NOTES);
    if ('enable-eplb' in f && ['per_pass', 'per_token'].includes(String(f['expert-distribution-recorder-mode'])))
      add('error', 'eplb-recorder-mode', c.component, `--enable-eplb --expert-distribution-recorder-mode ${f['expert-distribution-recorder-mode']}`, `SGLang 1.0 rejects --enable-eplb with the ${f['expert-distribution-recorder-mode']} recorder mode.`, 'Use another --expert-distribution-recorder-mode with EPLB, or record without --enable-eplb.', NOTES);

    // 2b–d. the admin key
    if (admin.state === 'set' && (admin.literal || admin.configMap))
      add('warning', 'admin-key-literal', c.component, admin.how, `The admin key is ${admin.configMap ? 'read from a ConfigMap' : 'written in the manifest'}, not a Secret: anyone who can read the ${admin.configMap ? 'ConfigMap' : 'manifest'} can push weights or pause generation.`,
        'Put it in a Secret and set SGLANG_ADMIN_API_KEY with valueFrom.secretKeyRef.', RL_DOC);
    if (admin.state === 'set' && admin.ref && api.ref && admin.ref === api.ref)
      add('warning', 'admin-key-same-as-api-key', c.component, `${admin.how} and ${api.how} (${admin.ref})`, 'The admin key and the API key come from the same Secret key, so every inference client also holds the admin key: the separation 1.0 adds is lost.',
        'Give the admin key its own Secret (or key), mounted only on this server and its admin callers.', NOTES);

    // 2e. probes and lifecycle hooks on admin routes (or /flush_cache)
    for (const [where, h] of hooksOf(c)) {
      const { http, target, authed } = hookTarget(h);
      const m = ADMIN_ROUTE.exec(target);
      if (m && !authed) add('error', 'hook-admin-route', c.component, `${where} /${m[1]}`, `The ${where} calls /${m[1]} without an Authorization header; in 1.0 it answers 403${where.includes('Probe') ? ', so the probe fails' : ', so the hook does nothing'}.`,
        `Send Authorization: Bearer <admin key>${http ? ' (httpGet cannot read a Secret: use an exec probe that reads SGLANG_ADMIN_API_KEY)' : ''}, and set the admin key on the server.`, `${RL_DOC} ${NOTES}`);
      else if (FLUSH.test(target) && !authed) add('info', 'flush-cache-auth', c.component, `${where} /flush_cache`, 'The 1.0 release notes say /flush_cache is unchanged, but the native API docs say that once an admin key is set /flush_cache needs it too.', 'If this server sets an admin key, send it on /flush_cache; check against your 1.0 build before rollout.', `${NOTES} ${API_DOC}`);
    }
  }

  // 2a. who calls admin routes: any string in the same namespace (a trainer Job, a CronJob, a ConfigMap script, a hook)
  for (const i of inputs) for (const d of i.docs) {
    const ns = record(d.metadata) && typeof d.metadata.namespace === 'string' ? d.metadata.namespace : 'default';
    const where = `${i.file}: ${d.kind}/${record(d.metadata) && d.metadata.name ? d.metadata.name : '?'}`;
    for (const [p, v] of strings(d)) {
      const m = ADMIN_ROUTE.exec(v);
      // probes and hooks are checked per container above
      if (m && !/(^|\.)(livenessProbe|readinessProbe|startupProbe|lifecycle)\./.test(p)) callers.push({ where, namespace: ns, route: '/' + m[1] });
      if (/\bdata_parallel_rank\b/.test(v)) add('warning', 'data-parallel-rank', where, p, 'SGLang 1.0 removes the request field data_parallel_rank.', 'Send routed_dp_rank instead.', NOTES);
    }
  }
  for (const s of servers) {
    // a caller is matched to the servers in its namespace; one in a namespace with no server may call any of them
    const calls = callers.filter(x => x.namespace === s.namespace || !servers.some(o => o.namespace === x.namespace));
    if (!calls.length) continue;
    const list = [...new Set(calls.map(x => `${x.where} (${x.route})`))];
    s.adminCallers = list;
    if (s.admin.state === 'absent') add('error', 'admin-route-no-key', s.component, list.join('; '), `${list.length === 1 ? 'Something' : `${list.length} places`} in the manifests call SGLang admin routes (${[...new Set(calls.map(x => x.route))].join(', ')}), and this server has no admin key: from 1.0 they get HTTP 403${s.api.state === 'set' ? ', even with the --api-key' : ''}.`,
      'Set SGLANG_ADMIN_API_KEY on the server from a Secret, and have each caller send Authorization: Bearer <admin key> (see the RL guide).', `${NOTES} ${RL_DOC}`);
    else if (s.admin.state === 'unknown') add('warning', 'admin-route-key-unknown', s.component, list.join('; '), 'Admin routes are called in these manifests and the server imports environment with envFrom, so whether SGLANG_ADMIN_API_KEY is set cannot be read here.',
      'Check that the envFrom source sets SGLANG_ADMIN_API_KEY and that the callers send it as Authorization: Bearer.', RL_DOC);
  }

  // 2b. an API key and no admin key, where no caller in the manifests already makes it an error
  for (const s of servers) if (s.api.state === 'set' && s.admin.state === 'absent' && !(s.adminCallers || []).length) {
    add('warning', 'api-key-no-admin-key', s.component, s.api.how, 'This server sets --api-key but no admin key. In 1.0 --api-key alone no longer unlocks the admin routes (weight updates, LoRA load, profiling, pause and continue): they answer 403.',
      'If anything calls the admin routes, set SGLANG_ADMIN_API_KEY from its own Secret (or --admin-api-key $(VAR)) and have the caller send Authorization: Bearer <admin key>.', `${NOTES} ${RL_DOC}`);
  }

  // 7. the session radix cache (0.5.17+, opt-in): requests carry a stable session_id and the server holds the session's
  // cache references until /close_session releases them. The notes name no timeout, and the reuse is per server.
  const SESSION_NOTES = 'https://github.com/sgl-project/sglang/releases/tag/v0.5.17 (#29173)';
  const closers = [], routers = new Set();
  for (const i of inputs) for (const d of i.docs) {
    const ns = record(d.metadata) && typeof d.metadata.namespace === 'string' ? d.metadata.namespace : 'default';
    for (const [, v] of strings(d)) if (/\/close_session\b/.test(v)) closers.push(ns);
  }
  for (const c of containers) if (/sgl-router|sglang_router/.test(c.argv.join(' ') + ' ' + c.image)) routers.add(c.namespace);
  for (const s of servers) {
    if (!('enable-session-radix-cache' in s.flags) || s.flags['enable-session-radix-cache'] === 'false') continue;
    if (!closers.includes(s.namespace))
      add('info', 'session-cache-close', s.component, '--enable-session-radix-cache', 'This server keeps a session\'s cache references until the client calls /close_session, and nothing in these manifests calls it. The release notes name no timeout, so sessions that are never closed may keep their prefixes pinned.',
        'Check that the agent or RL client calls /close_session when a session ends (application code is not read here), and watch the cache hit rate and KV usage after enabling it.', SESSION_NOTES);
    if (s.replicas !== null && s.replicas > 1 && !routers.has(s.namespace))
      add('info', 'session-cache-replicas', s.component, `replicas ${s.replicas}, --enable-session-radix-cache`, `The session cache lives in each server, and this workload runs ${s.replicas} replicas with no sgl-router in the namespace. Unless the gateway in front sends every request of a session_id to the same replica, a session's later turns land on replicas that hold none of its cache.`,
        'Route by session_id (consistent hashing or sticky sessions in your gateway), or put sgl-router in front with a cache-aware policy, before counting on session reuse.', SESSION_NOTES);
  }

  // 6. CUDA 13 for the PyPI package
  if (servers.length && major) add('info', 'cuda13-driver', servers.map(s => s.component).join(', '), 'CUDA driver', 'On NVIDIA, the SGLang 1.0 PyPI package needs a CUDA 13 driver and CUDA toolkit 13.0 or newer; the lmsysorg/sglang:v1.0.0 image needs only the driver.',
    'Run aiinfra inference cuda-preflight with these manifests and kubectl get nodes to see which nodes can start the 1.0 image.', BLOG);

  return {
    servers: servers.map(s => ({ component: s.component, namespace: s.namespace, image: s.image || null, version: s.version, adminKey: s.admin.state, adminKeyFrom: s.admin.how, apiKey: s.api.state, adminCallers: s.adminCallers || [] })),
    findings,
  };
}
