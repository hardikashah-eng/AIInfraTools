#!/usr/bin/env node
// aiinfra preflight: can this Kubernetes cluster take the chart, before `aiinfra up k8s` installs it? It reads the
// cluster and checks what would otherwise fail or go quiet after the install: your permissions (including the ones a
// ClusterRole you create must not exceed), the store's StorageClass, the namespace's pod security against the node
// agent, room for the largest pod, a release already holding the chart's cluster-wide names, and, for each
// accelerator vendor on the cluster (NVIDIA, AMD, Intel Gaudi, AWS Neuron, Intel GPUs, Cloud TPU), whether the node
// agent will land on its nodes and whether the collector keeps its exporter's metrics. The chart's own values and
// collector config decide the last two, so the answer follows the chart and your --values files.
//
// Read-only: `kubectl version`, `kubectl get` (nodes, storageclasses, csidrivers, the namespace, clusterroles,
// daemonsets) and `kubectl auth can-i`. It reads no Secret and changes nothing. --from DIR reads the same objects
// from files instead (for a review away from the cluster, or an air-gapped one).
//
//   aiinfra preflight [--namespace NS] [--context CTX] [--platform P] [--hub URL] [--no-node-agent] [--values FILE]… [--from DIR] [--json]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseYaml } from '../inference-ops/src/cli.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHART = path.join(ROOT, 'deploy', 'helm', 'aiinfratools');
const USAGE = `aiinfra preflight [options]: can this Kubernetes cluster take the chart? Checked before aiinfra up k8s

  --namespace NS     where it would go (default aiinfratools)
  --context CTX      kubectl context (default: the current one)
  --platform P       generic, gke, eks or aks, as aiinfra up would set it (default generic)
  --hub URL          site mode: only the collector and node agent, sending to that hub
  --no-node-agent    as aiinfra up --no-node-agent
  --values FILE      your values files, merged over the chart's (repeatable)
  --from DIR         read the cluster from files instead of kubectl: version.json, nodes.json, storageclasses.json,
                     csidrivers.json, clusterroles.json, daemonsets.json (each \`kubectl … -o json\`), namespace.json
                     when the namespace exists, can-i.json ({"create clusterroles": true, …}) when you have it
  --json             the checks as data
  Checks: cluster version · permissions · storage · pod security · room for the largest pod · an existing release ·
  per accelerator vendor: does the node agent reach its nodes, does the collector keep its metrics.
  Read-only: kubectl version, get and auth can-i; no Secret is read. Exit 1 when a check fails.
`;

// ---- the vendors: how their nodes and their exporters look on Kubernetes ---------------------------------------------
// resource: the extended resources the device plugin advertises (device: the ones that count whole devices, where it
// also advertises slices or cores); exporter: a DaemonSet that is the vendor's exporter
// (by name, labels or image); sample: one metric name the exporter sends, to test against the collector's keep-list
export const VENDORS = [
  { key: 'nvidia', name: 'NVIDIA', resource: /^nvidia\.com\/(gpu|mig-.+)$/, device: /^nvidia\.com\/gpu$/, product: ['nvidia.com/gpu.product'], exporter: /dcgm-exporter/, sample: 'DCGM_FI_DEV_GPU_UTIL', install: 'dcgm-exporter (the GPU Operator runs it)' },
  { key: 'amd', name: 'AMD', resource: /^amd\.com\/gpu$/, product: ['amd.com/gpu.product-name', 'amd.com/gpu.device-id'], exporter: /device-metrics-exporter/, sample: 'gpu_gfx_activity', install: 'AMD device-metrics-exporter (the AMD GPU Operator runs it)' },
  { key: 'gaudi', name: 'Intel Gaudi', resource: /^habana\.ai\/gaudi$/, product: [], exporter: /(habana|gaudi).*metric|metric.*(habana|gaudi)/, sample: 'habanalabs_utilization', install: 'the Gaudi Prometheus metric exporter (port 41611; the Gaudi base operator runs it)' },
  { key: 'neuron', name: 'AWS Neuron (Trainium, Inferentia)', resource: /^aws\.amazon\.com\/(neuron|neuroncore|neurondevice)$/, device: /^aws\.amazon\.com\/(neuron|neurondevice)$/, product: [], exporter: /neuron-monitor/, sample: 'neuroncore_utilization_ratio', install: 'Neuron Monitor (neuron-monitor with its Prometheus exporter, port 8000)' },
  { key: 'intel-gpu', name: 'Intel GPU', resource: /^gpu\.intel\.com\/(i915|xe)$/, product: [], exporter: null, sample: null, install: null },
  { key: 'tpu', name: 'Cloud TPU', resource: /^google\.com\/tpu$/, product: ['cloud.google.com/gke-tpu-accelerator'], exporter: null, sample: null, install: null },
];
const TYPE_LABELS = ['node.kubernetes.io/instance-type', 'beta.kubernetes.io/instance-type', 'cloud.google.com/gke-accelerator'];

// ---- quantities ------------------------------------------------------------------------------------------------------
const SUFFIX = { Ki: 2 ** 10, Mi: 2 ** 20, Gi: 2 ** 30, Ti: 2 ** 40, k: 1e3, M: 1e6, G: 1e9, T: 1e12, m: 1e-3 };
export function qty(s) {
  if (s == null || s === '') return 0;
  const m = String(s).match(/^([\d.]+)(Ki|Mi|Gi|Ti|k|M|G|T|m)?$/);
  return m ? parseFloat(m[1]) * (m[2] ? SUFFIX[m[2]] : 1) : NaN;
}
const gib = b => Math.round(b / 2 ** 30 * 10) / 10;

// ---- the chart: values (with yours merged over them, as helm does) and the collector's scrape config -----------------
const isObj = x => x && typeof x === 'object' && !Array.isArray(x);
export function merge(a, b) {
  const out = { ...a };
  for (const [k, v] of Object.entries(b || {})) out[k] = isObj(v) && isObj(a[k]) ? merge(a[k], v) : v;
  return out;
}
export function chartValues({ chartDir = CHART, files = [], readFile = f => fs.readFileSync(f, 'utf8') } = {}) {
  let v = parseYaml(fs.readFileSync(path.join(chartDir, 'values.yaml'), 'utf8'));
  for (const f of files) v = merge(v, parseYaml(readFile(f)) || {});
  return v;
}
// the gpu-exporters job's pod-label and port regexes, and the metric-name keep regex, as Prometheus applies them
export function collectorRules(chartDir = CHART) {
  const t = fs.readFileSync(path.join(chartDir, 'templates', 'collector.yaml'), 'utf8');
  const job = t.slice(t.indexOf('job_name: gpu-exporters'), t.indexOf('job_name:', t.indexOf('job_name: gpu-exporters') + 10));
  const rx = [...job.matchAll(/regex: '([^']+)'/g)].map(m => m[1]);
  const keep = (t.match(/source_labels: \[__name__\], regex: '([^']+)', action: keep/) || [])[1];
  const anchor = r => new RegExp(`^(?:${r})$`);
  return { app: anchor(rx[0]), port: anchor(rx[1]), keep: anchor(keep) };
}

// ---- scheduling: would a pod with this affinity, node selector and tolerations land on this node? ----------------------
// Gt and Lt as the scheduler matches them (k8s.io/apimachinery labels.Requirement.Matches): the node's label value and
// the one requirement value are each parsed with strconv.ParseInt(s, 10, 64); a missing label, a value that does not
// parse as a base-10 int64 (580.95, 0x244, 1e3, empty, out of range) or other than one requirement value is no match.
const INT64_MIN = -(2n ** 63n), INT64_MAX = 2n ** 63n - 1n;
const int64 = s => { if (!/^[+-]?[0-9]+$/.test(s)) return null; const b = BigInt(s); return b < INT64_MIN || b > INT64_MAX ? null : b; };
function intCompare(has, v, values, gt) {
  if (!has || !Array.isArray(values) || values.length !== 1) return false;
  const a = int64(String(v)), b = int64(String(values[0]));
  return a !== null && b !== null && (gt ? a > b : a < b);
}
function exprOk(labels, e) {
  const has = Object.hasOwn(labels, e.key), v = labels[e.key];
  switch (e.operator) {
    case 'In': return has && (e.values || []).map(String).includes(v);
    case 'NotIn': return !has || !(e.values || []).map(String).includes(v);
    case 'Exists': return has;
    case 'DoesNotExist': return !has;
    case 'Gt': return intCompare(has, v, e.values, true);
    case 'Lt': return intCompare(has, v, e.values, false);
    default: return false;
  }
}
// matchFields as the scheduler reads them (k8s.io/component-helpers scheduling/corev1/nodeaffinity): the one node field
// is metadata.name, operator In or NotIn with exactly one value; anything else fails to parse and the term matches nothing
function fieldOk(name, e) {
  if (e.key !== 'metadata.name' || !Array.isArray(e.values) || e.values.length !== 1) return false;
  if (e.operator === 'In') return name === String(e.values[0]);
  if (e.operator === 'NotIn') return name !== String(e.values[0]);
  return false;
}
// a term ANDs its matchExpressions and matchFields; a null or empty term matches no objects (Kubernetes API reference,
// NodeSelectorTerm), so a term with neither is skipped rather than read as matching every node
function termOk(node, labels, term) {
  const ex = term?.matchExpressions || [], fx = term?.matchFields || [];
  if (!ex.length && !fx.length) return false;
  return ex.every(e => exprOk(labels, e)) && fx.every(e => fieldOk(node.metadata.name, e));
}
const tolerates = (tols, t) => (tols || []).some(x => (!x.effect || x.effect === t.effect) &&
  (x.operator === 'Exists' ? !x.key || x.key === t.key : x.key === t.key && String(x.value ?? '') === String(t.value ?? '')));
// → null when it lands, else why not
export function landsOn(node, { affinity, nodeSelector, tolerations } = {}) {
  const labels = node.metadata.labels || {};
  for (const [k, v] of Object.entries(nodeSelector || {})) if (labels[k] !== String(v)) return `no label ${k}=${v}`;
  const terms = affinity?.nodeAffinity?.requiredDuringSchedulingIgnoredDuringExecution?.nodeSelectorTerms;
  if (terms && terms.length && !terms.some(term => termOk(node, labels, term))) return 'none of the node affinity labels';
  const blocking = (node.spec?.taints || []).filter(t => t.effect === 'NoSchedule' || t.effect === 'NoExecute').filter(t => !tolerates(tolerations, t));
  if (blocking.length) return `taint ${blocking.map(t => `${t.key}${t.value ? `=${t.value}` : ''}:${t.effect}`).join(', ')}`;
  if (node.spec?.unschedulable) return 'cordoned';
  return null;
}

// the nodeAgent values that reach the nodes it misses: a term on a label they share (their instance type, else their
// host names) and a toleration per taint. Helm replaces lists, so both carry the chart's own entries too.
export function nodeAgentValues(agent, missed) {
  if (!missed.length) return null;
  const terms = (agent.affinity?.nodeAffinity?.requiredDuringSchedulingIgnoredDuringExecution?.nodeSelectorTerms || []).slice();
  const tols = (agent.tolerations || []).slice();
  const reach = m => ({ affinity: { nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: terms } } }, tolerations: tols, nodeSelector: agent.nodeSelector });
  for (const m of missed) {
    if (landsOn({ metadata: { name: m.node, labels: m.labels }, spec: {} }, { affinity: reach(m).affinity }) !== null) {
      const key = [...TYPE_LABELS, 'kubernetes.io/hostname'].find(k => m.labels[k]);
      if (!key) continue;
      const vals = [...new Set(missed.filter(x => x.labels[key]).map(x => x.labels[key]))];
      terms.push({ matchExpressions: [{ key, operator: 'In', values: vals }] });
    }
    for (const t of m.taints) if ((t.effect === 'NoSchedule' || t.effect === 'NoExecute') && !tolerates(tols, t)) tols.push({ key: t.key, operator: 'Exists', effect: t.effect });
  }
  const flow = o => `{ ${Object.entries(o).map(([k, x]) => `${k}: ${Array.isArray(x) ? `[${x.map(y => JSON.stringify(y)).join(', ')}]` : x}`).join(', ')} }`;
  return ['nodeAgent:', '  affinity:', '    nodeAffinity:', '      requiredDuringSchedulingIgnoredDuringExecution:', '        nodeSelectorTerms:',
    ...terms.map(t => `          - matchExpressions: [${(t.matchExpressions || []).map(flow).join(', ')}]${t.matchFields?.length ? `\n            matchFields: [${t.matchFields.map(flow).join(', ')}]` : ''}`),
    '  tolerations:', ...tols.map(t => `    - ${flow(t)}`)].join('\n') + '\n';
}

// ---- reading the cluster -------------------------------------------------------------------------------------------
const sh = (cmd, args) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 30000, maxBuffer: 256 << 20 });
  return { code: r.error ? 127 : r.status, out: r.stdout || '', err: (r.stderr || (r.error && r.error.message) || '').trim() };
};
const ITEMS = { nodes: 'nodes', storageclasses: 'storageclasses', csidrivers: 'csidrivers', clusterroles: 'clusterroles', daemonsets: 'daemonsets' };
// each reader returns { items } or { error }; version() → { major, minor, gitVersion } or { error }
export function kubectlCluster(context, run = sh) {
  const k = (...a) => run('kubectl', [...(context ? ['--context', context] : []), '--request-timeout=15s', ...a]);
  const json = r => { try { return JSON.parse(r.out); } catch { return null; } };
  return {
    source: `kubectl${context ? ` --context ${context}` : ''}`,
    version() { const r = k('version', '-o', 'json'); const j = json(r); return j && j.serverVersion ? j.serverVersion : { error: r.err.split('\n').pop() || 'no answer from the API server' }; },
    list(kind) { const r = k('get', ITEMS[kind], ...(kind === 'daemonsets' ? ['--all-namespaces'] : []), '-o', 'json'); const j = json(r); return r.code === 0 && j ? { items: j.items || [] } : { error: r.err.split('\n').pop() }; },
    namespace(ns) { const r = k('get', 'namespace', ns, '-o', 'json', '--ignore-not-found'); return r.code !== 0 ? { error: r.err } : r.out.trim() ? json(r) : null; },
    canI(verb, resource, ns) { const r = k('auth', 'can-i', verb, resource, ...(ns ? ['-n', ns] : ['--all-namespaces'])); return r.out.trim() === 'yes' ? true : r.out.trim() === 'no' ? false : null; },
  };
}
export function dirCluster(dir) {
  const read = f => { const p = path.join(dir, f); return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : undefined; };
  const canI = read('can-i.json');
  return {
    source: `files in ${dir}`,
    version() { const j = read('version.json'); return j ? j.serverVersion || j : { error: 'no version.json' }; },
    list(kind) { const j = read(`${kind}.json`); return j ? { items: j.items || [] } : { error: `no ${kind}.json` }; },
    namespace() { return read('namespace.json') || null; },
    canI(verb, resource) { return canI ? canI[`${verb} ${resource}`] ?? null : null; },
  };
}

// ---- the checks --------------------------------------------------------------------------------------------------
const check = (id, status, title, detail = [], fix = null) => ({ id, status, title, detail, fix });

export function preflight(cluster, { namespace = 'aiinfratools', platform = 'generic', hub = null, nodeAgent = true, values, rules = collectorRules() } = {}) {
  const v = values || chartValues();
  const hubMode = !hub && v.fleetops?.enabled !== false;
  const agentOn = nodeAgent && v.nodeAgent?.enabled !== false;
  const checks = [];

  // 1. the API server, and a version the chart's objects exist in (batch/v1 CronJob: 1.21)
  const ver = cluster.version();
  if (ver.error) return { ok: false, checks: [check('cluster', 'fail', 'Kubernetes API server does not answer', [ver.error], 'point kubectl at the cluster (kubectl config use-context …), or give --context')] };
  const minor = parseInt(ver.minor, 10);
  checks.push(Number(ver.major) === 1 && minor < 21
    ? check('cluster', 'fail', `Kubernetes ${ver.gitVersion}: too old for the chart`, ['the retention job is a batch/v1 CronJob (Kubernetes 1.21 and later)'], 'upgrade the cluster')
    : check('cluster', 'ok', `Kubernetes ${ver.gitVersion || `${ver.major}.${ver.minor}`} answers`));

  const ns = cluster.namespace(namespace);
  const nodesR = cluster.list('nodes'), nodes = nodesR.items || [];

  // 2. permissions: what helm will create, and the reads the chart's ClusterRoles grant (RBAC refuses a role that
  // grants what its creator cannot do)
  const need = [
    ...(ns ? [] : [['create', 'namespaces', null]]),
    ['create', 'clusterroles', null], ['create', 'clusterrolebindings', null],
    ['create', 'deployments', namespace], ['create', 'services', namespace], ['create', 'configmaps', namespace], ['create', 'serviceaccounts', namespace], ['create', 'secrets', namespace],
    ['list', 'pods', null], ['list', 'nodes', null],
    ...(agentOn ? [['create', 'daemonsets', namespace]] : []),
    ...(hubMode ? [['create', 'persistentvolumeclaims', namespace], ['create', 'cronjobs', namespace], ['list', 'events', null]] : []),
    ...(hubMode && platform === 'eks' && !v.fleetops?.persistence?.storageClass ? [['create', 'storageclasses', null]] : []),
  ];
  const answers = need.map(([verb, res, n]) => ({ verb, res, n, ok: cluster.canI(verb, res, n) }));
  const no = answers.filter(a => a.ok === false), unknown = answers.filter(a => a.ok === null);
  const say = a => `${a.verb} ${a.res}${a.n ? ` in ${a.n}` : ' (cluster-wide)'}`;
  if (no.length) checks.push(check('permissions', 'fail', `You cannot ${no.map(say).join(', ')}`, ['the chart makes two read-only ClusterRoles; Kubernetes refuses a role that grants reads you do not have yourself'], 'run it as a cluster admin, or have one install it (aiinfra plan lists everything it creates)'));
  else if (unknown.length === answers.length) checks.push(check('permissions', 'skip', 'Permissions not checked', [cluster.source.startsWith('files') ? 'no can-i.json' : 'kubectl auth can-i gave no answer']));
  else checks.push(check('permissions', unknown.length ? 'warn' : 'ok', unknown.length ? `Permissions: ${unknown.length} of ${answers.length} unknown` : `You can create everything the chart makes (${answers.length} checks)`, unknown.map(a => `unknown: ${say(a)}`)));

  // 3. storage for the store (hub mode)
  if (hubMode) {
    const scR = cluster.list('storageclasses'), scs = scR.items || [];
    const want = v.fleetops?.persistence?.storageClass, size = v.fleetops?.persistence?.size || '50Gi';
    const isDefault = s => ['storageclass.kubernetes.io/is-default-class', 'storageclass.beta.kubernetes.io/is-default-class'].some(a => (s.metadata.annotations || {})[a] === 'true');
    if (scR.error) checks.push(check('storage', 'warn', 'StorageClasses could not be read', [scR.error]));
    else if (want) {
      const s = scs.find(x => x.metadata.name === want);
      checks.push(s ? check('storage', 'ok', `The store's ${size} volume uses StorageClass ${want} (${s.provisioner})`)
        : check('storage', 'fail', `StorageClass ${want} (fleetops.persistence.storageClass) does not exist`, [`there are: ${scs.map(x => x.metadata.name).join(', ') || 'none'}`], 'set fleetops.persistence.storageClass to one of them'));
    } else if (platform === 'eks') {
      const drivers = cluster.list('csidrivers');
      const auto = (drivers.items || []).some(d => d.metadata.name === 'ebs.csi.eks.amazonaws.com');
      checks.push(auto ? check('storage', 'ok', `The chart makes StorageClass aiinfratools-gp3 (EKS Auto Mode's block storage) for the ${size} volume`)
        : check('storage', drivers.error ? 'warn' : 'fail', 'platform eks makes a gp3 StorageClass for EKS Auto Mode, but this cluster has no ebs.csi.eks.amazonaws.com driver', [drivers.error || `CSI drivers: ${(drivers.items || []).map(d => d.metadata.name).join(', ') || 'none'}`], 'on EKS without Auto Mode, set fleetops.persistence.storageClass to an existing class (with the EBS CSI driver: one using ebs.csi.aws.com)'));
    } else {
      const defs = scs.filter(isDefault);
      if (!defs.length) checks.push(check('storage', 'fail', `No default StorageClass: the store's ${size} volume would stay Pending`, [`StorageClasses: ${scs.map(x => x.metadata.name).join(', ') || 'none'}`], 'set fleetops.persistence.storageClass, or mark one class default'));
      else checks.push(check('storage', defs.length > 1 ? 'warn' : 'ok', `The store's ${size} volume uses the default StorageClass ${defs[0].metadata.name} (${defs[0].provisioner})`, defs.length > 1 ? [`${defs.length} classes are marked default: ${defs.map(d => d.metadata.name).join(', ')}; Kubernetes picks the newest`] : []));
    }
  }

  // 4. pod security: the node agent wants root with CAP_SYSLOG and the host network
  const nsLabels = ns?.metadata?.labels || {};
  const enforce = nsLabels['pod-security.kubernetes.io/enforce'];
  const privileged = agentOn && (v.nodeAgent?.kernelLog !== false || v.nodeAgent?.hostNetwork !== false);
  if (!privileged) checks.push(check('pod-security', 'ok', 'Pod security: every pod is non-root with no capabilities (node agent off or unprivileged)'));
  else if (enforce === 'baseline' || enforce === 'restricted') checks.push(check('pod-security', 'fail', `Namespace ${namespace} enforces pod security "${enforce}": the node agent's pods would be refused`, ['the node agent runs as root with CAP_SYSLOG (kernel log) and the host network (NIC counters)'], `install into a namespace labelled pod-security.kubernetes.io/enforce=privileged, or set nodeAgent.kernelLog=false and nodeAgent.hostNetwork=false (or --no-node-agent)`));
  else checks.push(check('pod-security', ns && enforce === 'privileged' ? 'ok' : 'warn', ns ? `Namespace ${namespace}: pod security ${enforce || 'not labelled'}` : `Namespace ${namespace} will be created, with no pod security label`,
    ns && enforce === 'privileged' ? [] : ['the cluster\'s default pod security level (its admission configuration, or a policy engine) cannot be read here; if it is baseline or restricted, the node agent is refused'],
    ns && enforce === 'privileged' ? null : `kubectl label namespace ${namespace} pod-security.kubernetes.io/enforce=privileged (create it first), or --no-node-agent`));

  // 5. room for the largest pod, on a node nothing keeps it off
  const pods = [['fleetops', hubMode], ['grafana', hubMode && v.grafana?.enabled !== false], ['web', hubMode && v.web?.enabled !== false], ['collector', v.collector?.enabled !== false]]
    .filter(([, on]) => on).map(([k]) => ({ name: k, cpu: qty(v[k]?.resources?.requests?.cpu), mem: qty(v[k]?.resources?.requests?.memory), tolerations: v[k]?.tolerations, nodeSelector: v[k]?.nodeSelector }));
  if (nodesR.error) checks.push(check('capacity', 'warn', 'Nodes could not be read', [nodesR.error]));
  else {
    const big = pods.reduce((a, p) => (p.mem > a.mem ? p : a), pods[0]);
    const fits = nodes.filter(n => !landsOn(n, { nodeSelector: big.nodeSelector, tolerations: big.tolerations }) && qty(n.status?.allocatable?.cpu) >= big.cpu && qty(n.status?.allocatable?.memory) >= big.mem);
    const sum = pods.reduce((a, p) => ({ cpu: a.cpu + p.cpu, mem: a.mem + p.mem }), { cpu: 0, mem: 0 });
    checks.push(fits.length ? check('capacity', 'ok', `${fits.length} node${fits.length > 1 ? 's' : ''} can hold the largest pod (${big.name}: ${big.cpu} CPU, ${gib(big.mem)} GiB); all ${pods.length} request ${Math.round(sum.cpu * 100) / 100} CPU and ${gib(sum.mem)} GiB`, ['allocatable, not free: what other pods already request is not subtracted'])
      : check('capacity', 'warn', `No node can take ${big.name} (${big.cpu} CPU, ${gib(big.mem)} GiB) as the nodes are now`, [nodes.length ? 'every node is tainted, cordoned or too small for it' : 'the cluster has no nodes yet'], 'fine on GKE Autopilot and EKS Auto Mode, which add nodes; elsewhere add an untainted node, or set fleetops.tolerations / nodeSelector'));
  }

  // 6. an earlier install holding the chart's cluster-wide names
  const crR = cluster.list('clusterroles');
  const ours = (crR.items || []).filter(r => r.metadata.name.startsWith(`${namespace}-aiinfratools-`));
  const other = ours.filter(r => (r.metadata.annotations || {})['meta.helm.sh/release-name'] !== 'aiinfratools' || (r.metadata.annotations || {})['meta.helm.sh/release-namespace'] !== namespace);
  if (crR.error) checks.push(check('release', 'warn', 'ClusterRoles could not be read', [crR.error]));
  else if (other.length) checks.push(check('release', 'fail', `ClusterRole ${other[0].metadata.name} exists and is not this release's: helm will refuse to take it over`, [`it belongs to ${(other[0].metadata.annotations || {})['meta.helm.sh/release-name'] || 'no helm release'}`], `remove it, or install into another namespace`));
  else if (ours.length) checks.push(check('release', 'ok', `aiinfratools is already installed in ${namespace}: aiinfra up upgrades it in place`));
  else checks.push(check('release', 'ok', `No earlier install in ${namespace}`));
  if (hubMode && platform === 'eks' && !v.fleetops?.persistence?.storageClass) {
    const sc = (cluster.list('storageclasses').items || []).find(s => s.metadata.name === 'aiinfratools-gp3');
    const owner = sc && (sc.metadata.annotations || {})['meta.helm.sh/release-namespace'];
    if (sc && owner !== namespace) checks.push(check('release', 'fail', `StorageClass aiinfratools-gp3 belongs to the install in ${owner || 'none'}: a second hub on this cluster cannot make it again`, [], 'set fleetops.persistence.storageClass=aiinfratools-gp3 to share it'));
  }

  // 7. per vendor: the nodes, whether the node agent lands on them, whether the collector keeps their metrics
  const dsR = cluster.list('daemonsets'), dss = dsR.items || [];
  const vendors = [];
  for (const vd of VENDORS) {
    const vn = nodes.filter(n => Object.keys(n.status?.capacity || {}).some(r => vd.resource.test(r) && qty(n.status.capacity[r]) > 0));
    if (!vn.length) continue;
    const devices = vn.reduce((a, n) => a + Math.max(0, ...Object.entries(n.status.capacity).filter(([r]) => (vd.device || vd.resource).test(r)).map(([, q]) => qty(q))), 0);
    const kinds = [...new Set(vn.map(n => { const l = n.metadata.labels || {}; return [...vd.product, ...TYPE_LABELS].map(k => l[k]).find(Boolean) || '?'; }))];
    const missed = agentOn ? vn.map(n => ({ node: n.metadata.name, why: landsOn(n, v.nodeAgent || {}) })).filter(x => x.why) : [];
    const text = ds => [ds.metadata.name, ...Object.values(ds.spec?.template?.metadata?.labels || {}), ...(ds.spec?.template?.spec?.containers || []).map(c => c.image)].join(' ');
    const exp = vd.exporter ? dss.find(ds => vd.exporter.test(text(ds))) : null;
    let collected = null, why = null;
    if (!vd.sample) why = 'the collector has no job for this vendor\'s metrics';
    else if (!exp) why = dsR.error ? `DaemonSets could not be read (${dsR.error})` : `no ${vd.install} found`;
    else {
      const pl = exp.spec?.template?.metadata?.labels || {}, ann = exp.spec?.template?.metadata?.annotations || {};
      const portsOk = (exp.spec?.template?.spec?.containers || []).flatMap(c => c.ports || []).some(p => rules.port.test(String(p.containerPort)));
      const found = (rules.app.test(`${pl.app || ''};${pl['app.kubernetes.io/name'] || ''}`) && portsOk) || (v.collector?.scrapeAnnotated !== false && ann['prometheus.io/scrape'] === 'true');
      const kept = rules.keep.test(vd.sample);
      collected = found && kept;
      if (!found) why = `the collector does not scrape ${exp.metadata.namespace}/${exp.metadata.name} (its pod labels or port are not the ones it looks for)`;
      else if (!kept) why = `the collector scrapes ${exp.metadata.namespace}/${exp.metadata.name} but drops its series (${vd.sample.split('_')[0]}_… is not on its keep-list)`;
    }
    vendors.push({ vendor: vd.key, name: vd.name, nodes: vn.length, devices, kinds, nodeAgent: agentOn ? { reaches: vn.length - missed.length, missed: missed.map(m => ({ ...m, labels: nodes.find(n => n.metadata.name === m.node).metadata.labels || {}, taints: nodes.find(n => n.metadata.name === m.node).spec?.taints || [] })) } : null, exporter: exp ? `${exp.metadata.namespace}/${exp.metadata.name}` : null, collected, why });
  }
  const suggestion = agentOn ? nodeAgentValues(v.nodeAgent || {}, vendors.flatMap(x => (x.nodeAgent?.missed || []).filter(m => !/cordoned|no label/.test(m.why)))) : null;
  if (!nodesR.error) {
    if (!vendors.length) checks.push(check('accelerators', 'warn', 'No accelerator nodes found', ['no node advertises nvidia.com/gpu, amd.com/gpu, habana.ai/gaudi, aws.amazon.com/neuron…, gpu.intel.com/… or google.com/tpu'], 'install the vendor\'s device plugin or operator; on autoscaled clusters, GPU nodes may appear only with GPU pods'));
    for (const x of vendors) {
      const head = `${x.name}: ${x.nodes} node${x.nodes > 1 ? 's' : ''}, ${x.devices} device${x.devices === 1 ? '' : 's'} (${x.kinds.join(', ')})`;
      const detail = [], fixes = [];
      let status = 'ok';
      if (x.nodeAgent) {
        if (x.nodeAgent.missed.length) {
          status = 'warn';
          detail.push(`the node agent misses ${x.nodeAgent.missed.length} of ${x.nodes}: ${x.nodeAgent.missed.slice(0, 3).map(m => `${m.node} (${m.why})`).join('; ')}${x.nodeAgent.missed.length > 3 ? '; …' : ''}`);
          fixes.push('the values below add them (the kernel log and NIC counters need no vendor tool)');
        } else detail.push(`the node agent reaches all ${x.nodes}`);
      }
      if (x.collected) detail.push(`GPU metrics: ${x.exporter}, collected`);
      else { status = 'warn'; detail.push(`GPU metrics: none reach fleetops: ${x.why}`); if (!x.exporter && VENDORS.find(d => d.key === x.vendor).install) fixes.push(`install ${VENDORS.find(d => d.key === x.vendor).install}`); else fixes.push('gpu-health can still read the exporter directly (gpu-health watch --scrape URL)'); }
      checks.push(check(`accelerators:${x.vendor}`, status, head, detail, fixes.join('; ') || null));
    }
  }
  for (const x of vendors) if (x.nodeAgent) x.nodeAgent.missed = x.nodeAgent.missed.map(({ node, why }) => ({ node, why }));
  return { ok: !checks.some(c => c.status === 'fail'), source: cluster.source, namespace, mode: hubMode ? 'hub' : 'site', platform, checks, vendors, nodeAgentValues: suggestion };
}

// ---- text -----------------------------------------------------------------------------------------------------------
const MARK = { ok: 'ok  ', warn: 'warn', fail: 'FAIL', skip: 'skip' };
export function render(r) {
  const L = [`aiinfra preflight: ${r.mode ? `${r.mode} into namespace ${r.namespace}, platform ${r.platform}, ` : ''}from ${r.source || 'kubectl'}`, ''];
  for (const c of r.checks) {
    L.push(`  ${MARK[c.status]}  ${c.title}`);
    for (const d of c.detail) L.push(`        ${d}`);
    if (c.fix && c.status !== 'ok') L.push(`        fix: ${c.fix}`);
  }
  if (r.nodeAgentValues) L.push('', 'For the node agent to reach the nodes it misses, put this in a values file (--values; lists replace the chart\'s, so it keeps the chart\'s own entries):', '', ...r.nodeAgentValues.trimEnd().split('\n').map(x => `    ${x}`));
  const n = s => r.checks.filter(c => c.status === s).length;
  L.push('', r.ok ? `Ready: ${n('ok')} ok, ${n('warn')} to read${n('warn') ? ' (the install works; something will be missing)' : ''}. Next: aiinfra plan k8s, then aiinfra up k8s`
    : `Not ready: ${n('fail')} would fail the install. Fix them, then run aiinfra preflight again.`);
  return L.join('\n') + '\n';
}

export function parseArgs(argv) {
  const o = { values: [], nodeAgent: true, json: false };
  const a = argv.slice();
  while (a.length) {
    const k = a.shift();
    const val = () => { const x = a.shift(); if (x === undefined || x.startsWith('--')) throw new Error(`${k} needs a value`); return x; };
    if (k === '--namespace') o.namespace = val();
    else if (k === '--context') o.context = val();
    else if (k === '--platform') { o.platform = val(); if (!['generic', 'gke', 'eks', 'aks'].includes(o.platform)) throw new Error('--platform generic, gke, eks or aks'); }
    else if (k === '--hub') o.hub = val();
    else if (k === '--values') o.values.push(val());
    else if (k === '--from') o.from = val();
    else if (k === '--no-node-agent') o.nodeAgent = false;
    else if (k === '--json') o.json = true;
    else throw new Error(`unknown option ${k}`);
  }
  if (o.namespace && !/^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/.test(o.namespace)) throw new Error('--namespace must be lowercase letters, digits and -');
  return o;
}

export function main(argv, { run = sh, log = s => process.stdout.write(s), err = s => process.stderr.write(s) } = {}) {
  if (argv.includes('-h') || argv.includes('--help')) { log(USAGE); return 0; }
  let o;
  try { o = parseArgs(argv); } catch (e) { err(`aiinfra preflight: ${e.message}\n`); return 2; }
  if (o.from && !fs.existsSync(o.from)) { err(`aiinfra preflight: no directory ${o.from}\n`); return 2; }
  const cluster = o.from ? dirCluster(o.from) : kubectlCluster(o.context, run);
  let r;
  try { r = preflight(cluster, { namespace: o.namespace, platform: o.platform, hub: o.hub, nodeAgent: o.nodeAgent, values: chartValues({ files: o.values }) }); } catch (e) { err(`aiinfra preflight: ${e.message}\n`); return 2; }
  r.source = r.source || cluster.source;
  log(o.json ? JSON.stringify(r, null, 2) + '\n' : render(r));
  return r.ok ? 0 : 1;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
