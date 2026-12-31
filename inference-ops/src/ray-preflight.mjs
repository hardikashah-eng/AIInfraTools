// Ray upgrade preflight for Ray Serve and KubeRay fleets. Two releases change what a running Serve fleet needs:
//
// - Ray 2.59.0: Ray Serve removes deploy_mode / ServeDeployMode, use_new_handle_api on DeploymentHandle.options and
//   the RAY_AGENT_ADDRESS deprecation path, and a '#' in a deployment name becomes a hard ValueError (it is the
//   replica ID delimiter) (PR #65215). A per-deployment BackpressureConfig can answer 429 with Retry-After instead of
//   503 when max_queued_requests is exceeded, defaults unchanged (PR #65193). Ray Serve LLM is GA, on vLLM 0.27.0.
// - Ray 2.61.0: every cluster runs with token authentication unless RAY_AUTH_MODE=disabled is set, `ray start --head`
//   no longer starts without a token, RAY_AUTH_MODE accepts only "token" and "disabled", and the metrics endpoints
//   need the token unless RAY_AUTH_SKIP_METRICS=1. Serve rejects target_ongoing_requests=None in AutoscalingConfig
//   (PR #67675) and moves the HAProxy stats page to port 9101 (PR #67418). Ray LLM moves to vLLM 0.34.0.
//
// This reads what a fleet already has (RayCluster, RayService and RayJob resources, workloads that run `ray start`,
// Serve config files, Python Serve applications, ServiceMonitors, PodMonitors and Prometheus scrape configs) and
// reports the changes each will hit between the Ray version it runs and the target. Read-only: nothing is started or
// contacted.
import path from 'node:path';
import { parseYaml, UsageError } from './cli.mjs';
import { words } from './drift.mjs';
import { flagsOf } from './dynamo-preflight.mjs';

export const SOURCES = {
  '2.59.0': 'https://newreleases.io/project/github/ray-project/ray/release/ray-2.59.0',
  '2.61.0': 'https://newreleases.io/project/github/ray-project/ray/release/ray-2.61.0',
};
export const RELEASES = ['2.59.0', '2.61.0'];
export const SCOPE = 'Known Ray Serve and cluster changes from the Ray 2.59.0 and 2.61.0 release notes: not a startup, Serve or cluster check. Python applications are scanned as text, not run. Which scrape reaches which cluster is read from the monitors, Services, pod labels and scrape jobs given; a scrape job named for Ray is assumed to reach every cluster. Stage the upgrade before rollout.';
export const COVERAGE = [
  { version: '2.60.0', status: 'not read', detail: 'the 2.60.0 notes were not read; 2.60.1 is security fixes only (the auth token file is now 0600 and ~/.ray 0700).' },
];
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);

// ---- versions ----------------------------------------------------------------------------------------------------
const VERSION = /^v?(\d+)\.(\d+)(?:\.(\d+))?$/;
export const vparse = t => { const m = typeof t === 'string' ? VERSION.exec(t.trim()) : null; return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : null; };
export const vcmp = (a, b) => { const x = vparse(a), y = vparse(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1; return 0; };
const clean = t => vparse(String(t)).join('.');

export function parseTarget(t) {
  if (t === true || !vparse(String(t))) throw new UsageError(`--target takes a Ray version such as 2.61 or 2.59.0 (got ${t})`);
  const version = clean(t);
  if (vcmp(version, '2.59.0') < 0) throw new UsageError(`--target must be 2.59 or later (got ${t}): the changes checked start there`);
  return { version, through: RELEASES.filter(r => vcmp(r, version) <= 0).pop(), beyond: vcmp(version, '2.62.0') >= 0 };
}
export function parseFrom(f) {
  if (f === null || f === undefined) return null;
  if (f === true || !vparse(String(f))) throw new UsageError(`--from takes the Ray version the fleet runs today, such as 2.58.0 (got ${f})`);
  return clean(f);
}
// rayproject/ray:2.58.0-py311-gpu, rayproject/ray-ml:2.58.0, rayproject/ray-llm:2.58.0 → 2.58.0; nightly, latest, digests → null
export const isRayImage = image => typeof image === 'string' && /(^|\/)(rayproject\/ray(-ml|-llm)?|anyscale\/ray[\w-]*)$/i.test(image.split('@')[0].replace(/:[^/]*$/, ''));
export function imageVersion(image) {
  if (!isRayImage(image)) return null;
  const at = image.split('@')[0], slash = at.lastIndexOf('/'), colon = at.lastIndexOf(':');
  if (colon <= slash) return null;
  const m = /^(\d+\.\d+\.\d+)(?:$|[-.+])/.exec(at.slice(colon + 1));
  return m ? m[1] : null;
}

// ---- inputs ------------------------------------------------------------------------------------------------------
const envOf = e => {
  if (Array.isArray(e)) return Object.fromEntries(e.filter(x => record(x) && typeof x.name === 'string').map(x => [x.name, 'value' in x && !record(x.value) ? String(x.value) : record(x.valueFrom) ? '(from a secret or config)' : null]));
  return {};
};
const argvOf = c => [].concat(c.command || [], c.args || []).map(String).flatMap(w => (/\s/.test(w.trim()) && /\bray\b|\bserve\b/.test(w) ? words(w) : [w]));
// `ray start --head …`, possibly inside `bash -c "…"`
const rayStart = argv => {
  const i = argv.findIndex((w, k) => /(^|\/)ray$/.test(w) && argv[k + 1] === 'start');
  return i < 0 ? null : { head: argv.slice(i + 2).includes('--head'), flags: flagsOf(argv.slice(i + 2)) };
};
const RAY_KINDS = /^(RayCluster|RayService|RayJob)$/;
const isRayApi = d => typeof d.apiVersion === 'string' && /(^|\.)ray\.io\//.test(d.apiVersion);

function containers(template) {
  const t = record(template) ? template : {};
  const spec = record(t.spec) ? t.spec : {};
  const md = record(t.metadata) ? t.metadata : {};
  const pod = { labels: record(md.labels) ? md.labels : {}, annotations: record(md.annotations) ? md.annotations : {} };
  return (Array.isArray(spec.containers) ? spec.containers : []).filter(record).map(c => ({
    name: String(c.name || 'container'), image: typeof c.image === 'string' ? c.image : null, env: envOf(c.env), argv: argvOf(c),
    ports: (Array.isArray(c.ports) ? c.ports : []).filter(record).map(p => ({ name: typeof p.name === 'string' ? p.name : null, port: Number(p.containerPort) })), pod,
  }));
}

// a KubeRay resource → a cluster: its version, head and worker containers, pod labels and Serve configs
function kuberayCluster(d, file) {
  const name = record(d.metadata) && typeof d.metadata.name === 'string' ? d.metadata.name : file;
  const spec = record(d.spec) ? d.spec : {};
  const cs = d.kind === 'RayService' ? spec.rayClusterConfig : d.kind === 'RayJob' ? spec.rayClusterSpec : spec;
  const c = record(cs) ? cs : {};
  const head = record(c.headGroupSpec) ? c.headGroupSpec : null;
  const workers = (Array.isArray(c.workerGroupSpecs) ? c.workerGroupSpecs : []).filter(record);
  const nodes = [
    ...(head ? containers(head.template).map(x => ({ ...x, role: 'head', group: 'head', pod: { ...x.pod, labels: { ...x.pod.labels, 'ray.io/cluster': name, 'ray.io/node-type': 'head' } } })) : []),
    ...workers.flatMap(w => containers(w.template).map(x => ({ ...x, role: 'worker', group: String(w.groupName || 'workers'), pod: { ...x.pod, labels: { ...x.pod.labels, 'ray.io/cluster': name, 'ray.io/node-type': 'worker' } } }))),
  ];
  const serve = [];
  if (d.kind === 'RayService' && typeof spec.serveConfigV2 === 'string' && spec.serveConfigV2.trim()) {
    let doc;
    try { doc = parseYaml(spec.serveConfigV2); } catch (e) { throw new UsageError(`${file}: RayService ${name} spec.serveConfigV2 is not YAML this reads (${e.message})`); }
    if (record(doc)) serve.push({ name: `RayService ${name} serveConfigV2`, doc });
  }
  return {
    name: `${d.kind} ${name}`, cluster: name, kind: d.kind, kuberay: true, rayVersion: typeof c.rayVersion === 'string' || typeof c.rayVersion === 'number' ? String(c.rayVersion) : null,
    nodes, serve, file,
  };
}

// a workload that runs `ray start` (not KubeRay): each pod template is one cluster's head or workers
function workloadNodes(d, file) {
  const owner = record(d.metadata) && typeof d.metadata.name === 'string' ? d.metadata.name : file;
  const out = [];
  const visit = x => {
    if (Array.isArray(x)) { x.forEach(visit); return; }
    if (!record(x)) return;
    if (record(x.template) && record(x.template.spec)) {
      for (const c of containers(x.template)) {
        const s = rayStart(c.argv);
        if (s || isRayImage(c.image)) out.push({ ...c, role: s ? (s.head ? 'head' : 'worker') : 'image', group: owner });
      }
      return;
    }
    for (const v of Object.values(x)) visit(v);
  };
  if (d.kind === 'Pod') {
    for (const c of containers({ metadata: d.metadata, spec: d.spec })) {
      const s = rayStart(c.argv);
      if (s || isRayImage(c.image)) out.push({ ...c, role: s ? (s.head ? 'head' : 'worker') : 'image', group: owner });
    }
  } else visit(d.spec);
  return out.length ? { name: `${d.kind} ${owner}`, cluster: owner, kind: d.kind, kuberay: false, rayVersion: null, nodes: out, serve: [], file } : null;
}

const isServeConfig = d => record(d) && Array.isArray(d.applications);
const isPromConfig = d => record(d) && Array.isArray(d.scrape_configs);

export function readInputs(text, file) {
  const name = file === '-' ? 'stdin' : path.basename(file);
  const t = text.trim();
  if (!t) throw new UsageError(`${file}: empty`);
  const out = { clusters: [], serve: [], python: [], documents: [], scrapeJobs: [] };
  if (/\.py$/i.test(file) || (/^\s*(import|from)\s+[\w.]+/m.test(t) && !/^\s*[\w.-]+:\s/m.test(t) && t[0] !== '{' && t[0] !== '[')) {
    if (!/\bray\b|\bserve\b/.test(t)) throw new UsageError(`${file}: a Python file that does not use Ray`);
    out.python.push({ name, text: t });
    return out;
  }
  if (/^\s*([A-Z_][A-Z0-9_]*=\S*\s+)*(ray|serve)\s+\w/.test(t) && !/^\s*[\w.-]+:\s/m.test(t)) {
    const all = words(t), env = {};
    let i = 0;
    for (; i < all.length; i++) { const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(all[i]); if (all[i] === 'env' || all[i] === 'export') continue; if (!m) break; env[m[1]] = m[2]; }
    const argv = all.slice(i), s = rayStart(argv);
    if (!s) throw new UsageError(`${file}: a command line must run ray start`);
    out.clusters.push({ name: `command ${name}`, cluster: name, kind: 'command', kuberay: false, rayVersion: null, nodes: [{ name: 'ray', image: null, env, argv, ports: [], pod: { labels: {}, annotations: {} }, role: s.head ? 'head' : 'worker', group: name }], serve: [], file: name });
    return out;
  }
  let docs;
  if (t[0] === '{' || t[0] === '[') { try { docs = [JSON.parse(t)]; } catch (e) { throw new UsageError(`${file}: not valid JSON (${e.message})`); } }
  else docs = text.split(/^---\s*$/m).filter(d => d.trim()).map(parseYaml);
  const items = docs.flatMap(d => (record(d) && d.kind === 'List' && Array.isArray(d.items) ? d.items : Array.isArray(d) ? d : [d])).filter(record);
  for (const d of items) {
    const kind = typeof d.kind === 'string' ? d.kind : null;
    const dname = record(d.metadata) && typeof d.metadata.name === 'string' ? d.metadata.name : name;
    if (kind && RAY_KINDS.test(kind) && isRayApi(d)) { out.clusters.push(kuberayCluster(d, name)); continue; }
    if (isServeConfig(d)) { out.serve.push({ name: `Serve config ${name}`, doc: d }); continue; }
    if (isPromConfig(d)) { out.scrapeJobs.push(...d.scrape_configs.filter(record).map(j => ({ file: name, job: j }))); continue; }
    if (kind === 'ConfigMap' && record(d.data)) {
      for (const [k, v] of Object.entries(d.data)) {
        if (typeof v !== 'string' || !/^\s*(applications|scrape_configs|global)\s*:/m.test(v)) continue;
        let x;
        try { x = parseYaml(v); } catch { continue; }
        if (isServeConfig(x)) out.serve.push({ name: `ConfigMap ${dname} ${k}`, doc: x });
        else if (isPromConfig(x)) out.scrapeJobs.push(...x.scrape_configs.filter(record).map(j => ({ file: `ConfigMap ${dname} ${k}`, job: j })));
      }
      continue;
    }
    if (kind && /^(ServiceMonitor|PodMonitor|Service)$/.test(kind)) { out.documents.push({ file: name, kind, name: dname, doc: d }); continue; }
    if (kind && record(d.spec)) { const w = workloadNodes(d, name); if (w) out.clusters.push(w); }
  }
  if (!out.clusters.length && !out.serve.length && !out.documents.length && !out.scrapeJobs.length)
    throw new UsageError(`${file}: no RayCluster, RayService, RayJob, ray start workload, Serve config, Service, monitor or Prometheus scrape config`);
  return out;
}

// ---- the preflight -----------------------------------------------------------------------------------------------
const RANK = { error: 0, warning: 1, info: 2 };
const AUTH = ep => record(ep) && (record(ep.authorization) || record(ep.bearerTokenSecret) || typeof ep.bearerTokenFile === 'string' || record(ep.basicAuth) || record(ep.oauth2));
const JOB_AUTH = j => record(j.authorization) || typeof j.bearer_token === 'string' || typeof j.bearer_token_file === 'string' || record(j.basic_auth) || record(j.oauth2);
const subset = (sel, labels) => record(sel) && Object.keys(sel).length > 0 && Object.entries(sel).every(([k, v]) => labels && String(labels[k]) === String(v));
const deploymentsOf = doc => (Array.isArray(doc.applications) ? doc.applications : []).filter(record).flatMap(a => (Array.isArray(a.deployments) ? a.deployments : []).filter(record).map(dep => ({ app: String(a.name ?? 'default'), dep })));
const usesLlm = doc => (Array.isArray(doc.applications) ? doc.applications : []).filter(record).some(a => typeof a.import_path === 'string' && /^ray\.(serve\.)?llm\b/.test(a.import_path));
const lines = (text, re) => text.split('\n').map((l, i) => ({ l, n: i + 1 })).filter(x => re.test(x.l) && !/^\s*#/.test(x.l));

export function preflight({ clusters = [], serve = [], python = [], documents = [], scrapeJobs = [] }, { target, from = null } = {}) {
  const t = parseTarget(target);
  const f = parseFrom(from);
  if (f !== null && vcmp(f, t.version) >= 0) throw new UsageError(`--from ${f} is not older than --target ${t.version}`);
  if (!clusters.length && !serve.length && !python.length && !documents.length && !scrapeJobs.length) throw new UsageError('nothing to check');

  const versionOf = (rayVersion, images) => {
    if (f !== null) return { current: f, source: 'flag' };
    if (rayVersion && vparse(rayVersion)) return { current: clean(rayVersion), source: 'rayVersion' };
    const v = images.map(imageVersion).find(Boolean);
    return v ? { current: v, source: 'image' } : { current: null, source: null };
  };
  const all = clusters.map(c => ({ ...c, version: versionOf(c.rayVersion, c.nodes.map(n => n.image)) }));
  const configs = [
    ...all.flatMap(c => c.serve.map(s => ({ ...s, cluster: c, version: c.version }))),
    ...serve.map(s => ({ ...s, cluster: null, version: f !== null ? { current: f, source: 'flag' } : { current: null, source: null } })),
  ];
  const apps = python.map(p => ({ ...p, version: f !== null ? { current: f, source: 'flag' } : { current: null, source: null } }));
  const crosses = (x, release) => vcmp(t.version, release) >= 0 && (x.version.current === null || vcmp(x.version.current, release) < 0);
  const findings = [];
  const add = (since, kind, severity, id, where, setting, message, advice) => findings.push({ id, component: where, severity, setting, message, advice, source: SOURCES[since], since, kind });

  // ---- 2.59.0: Serve API removals and deployment names
  for (const s of configs.filter(x => crosses(x, '2.59.0'))) {
    for (const { app, dep } of deploymentsOf(s.doc)) {
      if (typeof dep.name === 'string' && dep.name.includes('#')) add('2.59.0', 'changed', 'error', 'serve-name-hash', s.name, `applications[${app}].deployments[${dep.name}].name`,
        'From Ray 2.59 a "#" in a Serve deployment name is a hard ValueError: it is the replica ID delimiter. The application no longer deploys.',
        `Rename the deployment without "#" (for example ${dep.name.replace(/#/g, '-')}) here and in the @serve.deployment or .options(name=…) that defines it.`);
      if (dep.max_queued_requests !== undefined && dep.max_queued_requests !== null && Number(dep.max_queued_requests) >= 0) add('2.59.0', 'added', 'info', 'serve-backpressure', s.name, `applications[${app}].deployments[${dep.name ?? '?'}].max_queued_requests ${dep.max_queued_requests}`,
        'Ray 2.59 adds a per-deployment BackpressureConfig: a request rejected for exceeding max_queued_requests can get 429, optionally with a Retry-After header, instead of 503. Defaults are unchanged, so this deployment still answers 503.',
        'If a gateway or client in front retries 503s at once (a retry storm on a full queue), consider BackpressureConfig so they see 429 and Retry-After and back off; check what your gateway does with each code first.');
    }
    if ('deploy_mode' in s.doc) add('2.59.0', 'removed', 'warning', 'serve-deploy-mode', s.name, `deploy_mode: ${s.doc.deploy_mode}`,
      'Ray 2.59 removes deploy_mode and ServeDeployMode (PR #65215). This config still sets it; the field no longer means anything to Serve.',
      'Drop deploy_mode from the config.');
  }
  for (const p of apps.filter(x => crosses(x, '2.59.0'))) {
    for (const { l, n } of lines(p.text, /\buse_new_handle_api\b/)) add('2.59.0', 'removed', 'error', 'serve-handle-api', `${p.name}:${n}`, l.trim(),
      'Ray 2.59 removes use_new_handle_api from DeploymentHandle.options (PR #65215); a call that still passes it fails.', 'Drop the argument: the new handle API has been the only one for several releases.');
    for (const { l, n } of lines(p.text, /\bServeDeployMode\b|\bdeploy_mode\s*=/)) add('2.59.0', 'removed', 'error', 'serve-deploy-mode', `${p.name}:${n}`, l.trim(),
      'Ray 2.59 removes deploy_mode and ServeDeployMode (PR #65215); code that imports or passes them fails.', 'Remove the import and the argument.');
    for (const { l, n } of lines(p.text, /(serve\.deployment|\.options)\s*\(.*\bname\s*=\s*["'][^"']*#[^"']*["']/)) add('2.59.0', 'changed', 'error', 'serve-name-hash', `${p.name}:${n}`, l.trim(),
      'From Ray 2.59 a "#" in a Serve deployment name is a hard ValueError: it is the replica ID delimiter.', 'Rename the deployment without "#", and in any Serve config that overrides it.');
    for (const { l, n } of lines(p.text, /\bRAY_AGENT_ADDRESS\b/)) add('2.59.0', 'removed', 'warning', 'ray-agent-address', `${p.name}:${n}`, l.trim(),
      'Ray 2.59 removes the RAY_AGENT_ADDRESS deprecation path (PR #65215); the variable is no longer read.', 'Stop setting or reading it.');
  }
  for (const c of all.filter(x => crosses(x, '2.59.0'))) {
    for (const node of c.nodes.filter(n => 'RAY_AGENT_ADDRESS' in n.env)) add('2.59.0', 'removed', 'warning', 'ray-agent-address', `${c.name}/${node.group}/${node.name}`, 'env RAY_AGENT_ADDRESS',
      'Ray 2.59 removes the RAY_AGENT_ADDRESS deprecation path (PR #65215); the variable is no longer read.', 'Drop the variable.');
  }

  // ---- 2.61.0: AutoscalingConfig and Serve LLM
  for (const s of configs.filter(x => crosses(x, '2.61.0'))) {
    for (const { app, dep } of deploymentsOf(s.doc)) {
      const a = record(dep.autoscaling_config) ? dep.autoscaling_config : null;
      if (a && 'target_ongoing_requests' in a && a.target_ongoing_requests === null) add('2.61.0', 'changed', 'error', 'serve-target-ongoing-null', s.name, `applications[${app}].deployments[${dep.name ?? '?'}].autoscaling_config.target_ongoing_requests: null`,
        'Ray 2.61 rejects target_ongoing_requests=None in AutoscalingConfig (PR #67675). This deployment sets it to null explicitly, so the config no longer validates.',
        'Remove the key to take the default, or set a number.');
    }
  }
  for (const p of apps.filter(x => crosses(x, '2.61.0'))) {
    for (const { l, n } of lines(p.text, /\btarget_ongoing_requests["']?\s*[=:]\s*None\b/)) add('2.61.0', 'changed', 'error', 'serve-target-ongoing-null', `${p.name}:${n}`, l.trim(),
      'Ray 2.61 rejects target_ongoing_requests=None in AutoscalingConfig (PR #67675).', 'Remove the argument to take the default, or pass a number.');
  }
  const llm = [...configs.filter(s => usesLlm(s.doc)), ...apps.filter(p => /\bray\.(serve\.)?llm\b/.test(p.text))].filter(x => crosses(x, '2.59.0'));
  for (const x of llm) {
    const v = vcmp(t.version, '2.61.0') >= 0 && crosses(x, '2.61.0') ? { since: '2.61.0', vllm: '0.34.0' } : { since: '2.59.0', vllm: '0.27.0' };
    add(v.since, 'changed', 'info', 'serve-llm-vllm', x.name, 'ray.serve.llm',
      `Ray Serve LLM is GA from Ray 2.59 (on vLLM 0.27.0); Ray ${v.since === '2.61.0' ? '2.61 moves it to vLLM 0.34.0' : '2.59 ships vLLM 0.27.0'}. The engine inside these applications changes version with Ray, with vLLM's own removals and renames.`,
      `Check the engine arguments these applications pass against vLLM ${v.vllm}: aiinfra inference vllm-preflight covers vLLM's changes.`);
  }

  // ---- 2.61.0: token authentication on every cluster, and the metrics endpoints behind it
  const authOf = c => {
    const head = c.nodes.filter(n => n.role === 'head');
    const pick = k => [...head, ...c.nodes].map(n => n.env[k]).find(v => v !== undefined && v !== null);
    return { mode: pick('RAY_AUTH_MODE') ?? null, skipMetrics: pick('RAY_AUTH_SKIP_METRICS') ?? null, head };
  };
  const tokened = [];
  for (const c of all.filter(x => crosses(x, '2.61.0'))) {
    const a = authOf(c);
    if (a.mode !== null && !/^(token|disabled)$/.test(a.mode)) {
      add('2.61.0', 'changed', 'error', 'auth-mode-value', c.name, `RAY_AUTH_MODE=${a.mode}`,
        'From Ray 2.61 RAY_AUTH_MODE accepts only "token" and "disabled".', 'Set RAY_AUTH_MODE=token (the default) or disabled.');
      continue;
    }
    if (a.mode === 'disabled') {
      add('2.61.0', 'changed', 'info', 'auth-disabled', c.name, 'RAY_AUTH_MODE=disabled',
        'From Ray 2.61 every cluster runs with token authentication unless RAY_AUTH_MODE=disabled is set. This cluster opts out, so its dashboard, job and metrics endpoints stay open to anything that reaches them.',
        'Keep the opt-out only where the network already fences the cluster; plan the move to tokens.');
      continue;
    }
    tokened.push({ c, a });
    if (a.mode === null && a.head.length) {
      if (c.kuberay) add('2.61.0', 'changed', 'warning', 'token-auth-default', c.name, 'RAY_AUTH_MODE unset',
        'From Ray 2.61 every cluster runs with token authentication unless RAY_AUTH_MODE=disabled, and `ray start --head` no longer starts without a token. KubeRay starts this head; whether your KubeRay version provisions the token is outside the Ray notes (they point to kuberay#5496). Clients that submit jobs, call the dashboard or Serve\'s REST API, or connect with ray.init must now send the token.',
        'Upgrade KubeRay to a release that provisions the Ray token before moving the cluster to 2.61, and give job submitters and dashboards the token; or set RAY_AUTH_MODE=disabled on purpose.');
      else add('2.61.0', 'changed', 'error', 'token-auth-default', c.name, `${a.head.map(n => n.argv.join(' ')).join(' | ') || 'ray start --head'}`,
        'From Ray 2.61 `ray start --head` no longer starts without a token: every cluster runs with token authentication unless RAY_AUTH_MODE=disabled is set. This head is started by hand and is given neither, so it does not come up.',
        'Provision the Ray auth token for the head (and give it to workers, job submitters and dashboards), or set RAY_AUTH_MODE=disabled on purpose.');
    }
  }
  // which scrapes reach which tokened cluster
  const services = documents.filter(d => d.kind === 'Service' && record(d.doc.spec));
  const monitors = documents.filter(d => d.kind === 'ServiceMonitor' || d.kind === 'PodMonitor');
  const podLabels = c => c.nodes.map(n => n.pod.labels);
  const selects = (m, c) => {
    const sel = record(m.doc.spec) && record(m.doc.spec.selector) ? m.doc.spec.selector.matchLabels : null;
    if (m.kind === 'PodMonitor') return podLabels(c).some(l => subset(sel, l));
    return services.some(v => podLabels(c).some(l => subset(v.doc.spec.selector, l)) && subset(sel, record(v.doc.metadata) ? v.doc.metadata.labels : null));
  };
  const rayMonitors = monitors.filter(m => all.some(c => selects(m, c)) || Object.keys((record(m.doc.spec) && record(m.doc.spec.selector) && m.doc.spec.selector.matchLabels) || {}).some(k => k.startsWith('ray.io/')));
  const rayJobs = scrapeJobs.filter(j => typeof j.job.job_name === 'string' && /\bray\b|^ray[-_]|[-_]ray$/i.test(j.job.job_name));
  if (vcmp(t.version, '2.61.0') >= 0) {
    for (const { c, a } of tokened) {
      if (a.skipMetrics === '1') continue;
      const open = [];
      for (const m of rayMonitors.filter(x => selects(x, c) || (!all.some(y => selects(x, y))))) {
        const eps = [].concat(m.doc.spec.endpoints || m.doc.spec.podMetricsEndpoints || []).filter(record);
        if (eps.some(ep => !AUTH(ep))) open.push(`${m.kind} ${m.name}`);
      }
      for (const j of rayJobs) if (!JOB_AUTH(j.job)) open.push(`scrape job ${j.job.job_name} (${j.file})`);
      const annotated = c.nodes.filter(n => /^true$/i.test(String(n.pod.annotations['prometheus.io/scrape'] ?? '')));
      if (annotated.length) open.push('prometheus.io/scrape annotation');
      if (open.length) add('2.61.0', 'changed', 'error', 'metrics-auth', c.name, [...new Set(open)].join(', '),
        'From Ray 2.61 the metrics endpoints need the cluster\'s token unless RAY_AUTH_SKIP_METRICS=1 is set. These scrapes send no credentials, so after the upgrade they are refused and every Ray and Ray Serve panel and alert on them goes blank (an absent-series alert fires, a rate alert goes quiet).',
          'Give the scrape the token (authorization with credentials from a Secret, or bearerTokenSecret), or set RAY_AUTH_SKIP_METRICS=1 on the cluster\'s pods if the metrics port is already fenced.');
      else if (!rayMonitors.length && !rayJobs.length) add('2.61.0', 'changed', 'warning', 'metrics-auth', c.name, 'RAY_AUTH_SKIP_METRICS unset',
        'From Ray 2.61 the metrics endpoints need the cluster\'s token unless RAY_AUTH_SKIP_METRICS=1 is set. No ServiceMonitor, PodMonitor or Ray scrape job was given, so whatever scrapes this cluster is unchecked.',
        'Make sure the Prometheus job sends the token, or set RAY_AUTH_SKIP_METRICS=1 on the cluster\'s pods.');
    }
    // HAProxy stats moves to port 9101
    const haproxy = [];
    for (const c of all.filter(x => crosses(x, '2.61.0'))) for (const n of c.nodes) for (const p of n.ports.filter(p => p.name && /haproxy/i.test(p.name) && p.port !== 9101)) haproxy.push({ where: `${c.name}/${n.group}/${n.name}`, what: `containerPort ${p.name}: ${p.port}` });
    for (const m of rayMonitors) for (const ep of [].concat(m.doc.spec.endpoints || m.doc.spec.podMetricsEndpoints || []).filter(record)) {
      const port = ep.port ?? ep.targetPort;
      if ((typeof port === 'string' && /haproxy/i.test(port)) || (typeof ep.path === 'string' && /haproxy/i.test(ep.path))) haproxy.push({ where: `${m.kind} ${m.name}`, what: `endpoint ${port ?? ep.path}` });
    }
    for (const h of haproxy) add('2.61.0', 'changed', 'warning', 'haproxy-stats-port', h.where, h.what,
      'Ray 2.61 moves Serve\'s HAProxy stats page to port 9101 (PR #67418). A port, probe or scrape pinned to the old stats port finds nothing there after the upgrade.',
      'Point the port, probe or scrape at 9101.');
  }

  findings.sort((a, b) => RANK[a.severity] - RANK[b.severity] || vcmp(a.since, b.since));
  const counts = { error: 0, warning: 0, info: 0 };
  for (const x of findings) counts[x.severity]++;
  const done = all.filter(c => c.version.current !== null && vcmp(c.version.current, t.version) >= 0).map(c => c.name);
  return {
    kind: 'aiinfra.inference.ray-preflight', version: 1, target: t.version, from: f, checksThrough: t.through,
    verdict: counts.error ? 'blocked' : counts.warning ? 'warnings' : 'no_known_incompatibilities', blocking: counts.error, counts,
    components: [
      ...all.map(c => ({ name: c.name, kind: c.kind, role: 'cluster', version: c.version, heads: c.nodes.filter(n => n.role === 'head').length, workers: c.nodes.filter(n => n.role === 'worker').length, serveConfigs: c.serve.length })),
      ...serve.map(s => ({ name: s.name, kind: 'ServeConfig', role: 'serve-config', version: f !== null ? { current: f, source: 'flag' } : { current: null, source: null }, deployments: deploymentsOf(s.doc).length })),
      ...apps.map(p => ({ name: p.name, kind: 'Python', role: 'application', version: p.version })),
    ],
    documents: [...documents.map(d => ({ file: d.file, kind: d.kind, name: d.name })), ...scrapeJobs.map(j => ({ file: j.file, kind: 'scrape job', name: String(j.job.job_name ?? '?') }))],
    findings,
    releaseCoverage: vcmp(t.version, '2.60.0') >= 0 ? COVERAGE : [],
    scope: SCOPE + (t.beyond ? ` Changes after Ray 2.61 are not checked (target ${t.version}).` : '') + (done.length ? ` Already at or past ${t.version}: ${done.join(', ')}.` : ''),
  };
}
