#!/usr/bin/env node
// aiinfra kube-preflight: before a GPU cluster moves to Kubernetes v1.38, read the files it already has (control-plane
// static pod manifests, kubeadm ClusterConfiguration, KubeletConfiguration, and the serving and batch manifests) and
// report what v1.38 breaks or silently changes:
//
//   - feature gates v1.38 removes (DynamicResourceAllocation among them: DRA stays on, the switch is gone), and
//     PodGroupPreemptionPolicy, merged into GenericWorkload: a component started with one of them will not start;
//   - the metrics.k8s.io/v1alpha1 and apidiscovery.k8s.io/v2beta1 APIs, removed;
//   - strict IP and CIDR validation (StrictIPCIDRValidation, stable): leading zeros, IPv4-mapped IPv6 addresses and
//     CIDRs with host bits set in dnsConfig.nameservers, hostAliases, a Service's clusterIPs and
//     loadBalancerSourceRanges are rejected;
//   - LimitedSwap: a Pod whose pod-level memory request equals its limit gets no swap;
//   - workload-aware (gang) scheduling, beta and opt-in: a Job's spec.scheduling is dropped without a word when the
//     control plane lacks the gates or the scheduling.k8s.io/v1beta1 API, so its pods schedule one by one; and a gang
//     that can never form (minCount above what the Job runs at once, a topology key no node carries).
//
// Read-only and offline: no kubectl, no API server, nothing is changed. Every rule names its source.
//
//   aiinfra kube-preflight --file FILE [--file FILE…] --target 1.38 [--nodes nodes.json] [--fail] [--json]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseYaml } from '../inference-ops/src/cli.mjs';
import { words } from '../inference-ops/src/drift.mjs';

export const SOURCES = {
  release: 'https://kubernetes.io/blog/2026/12/16/kubernetes-v1-38-release/',
  was: 'https://kubernetes.io/blog/2026/12/17/kubernetes-v1-38-workload-aware-scheduling/',
};
export const TARGETS = ['1.38'];
// "the features remain, only the switches are gone": remove them from --feature-gates before upgrading
export const REMOVED_GATES = ['DynamicResourceAllocation', 'NodeSwap', 'SeparateTaintEvictionController', 'PodSchedulingReadiness', 'MatchLabelKeysInPodAffinity',
  'RelaxedEnvironmentVariableValidation', 'CustomResourceFieldSelectors', 'CRDValidationRatcheting', 'ExecProbeTimeout', 'SystemdWatchdog', 'KubeletTracing',
  'SupplementalGroupsPolicy', 'AggregatedDiscoveryRemoveBetaType'];
export const MERGED_GATES = { PodGroupPreemptionPolicy: 'GenericWorkload' };
export const REMOVED_APIS = ['metrics.k8s.io/v1alpha1', 'apidiscovery.k8s.io/v2beta1'];
export const SCOPE = 'Kubernetes v1.38 changes from the v1.38 release post and the workload-aware scheduling post, checked against the files given: not a cluster check, and not every v1.38 change. Upgrade a staging cluster first.';
const CONTROL = ['kube-apiserver', 'kube-controller-manager', 'kube-scheduler'];
const BINARIES = [...CONTROL, 'kubelet'];
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const str = x => (typeof x === 'string' ? x : null);

const USAGE = `aiinfra kube-preflight --file FILE [--file FILE…] --target 1.38 [--nodes FILE] [--fail] [--json]: what Kubernetes v1.38 breaks or silently changes in this cluster's files

  --file    repeatable; - reads stdin once. Static pod manifests of kube-apiserver, kube-controller-manager and
            kube-scheduler (/etc/kubernetes/manifests), kubeadm ClusterConfiguration, InitConfiguration or
            JoinConfiguration, KubeletConfiguration, a kubelet or control-plane command line, and workload manifests
            (Jobs, Pods, Deployments, Services, APIServices, CronJobs…, or a kubectl List of them), as YAML or JSON
  --target  the Kubernetes version to upgrade to: 1.38
  --nodes   kubectl get nodes -o json (or YAML): checks that gang topology keys are labels some node carries
  --fail    exit 3 when a finding blocks the upgrade
  Read-only and offline: nothing is sent to a cluster.
`;

// ---- addresses ----------------------------------------------------------------------------------------------------
// IPv4 as four decimal octets; returns { bytes, leadingZero } or null
export function parseV4(s) {
  const p = String(s).split('.');
  if (p.length !== 4 || !p.every(x => /^\d{1,3}$/.test(x))) return null;
  const bytes = p.map(Number);
  if (bytes.some(b => b > 255)) return null;
  return { bytes, leadingZero: p.some(x => x.length > 1 && x[0] === '0') };
}
// IPv6 with :: and an optional dotted IPv4 tail; returns { bytes (16), leadingZero (in the IPv4 tail) } or null
export function parseV6(s) {
  s = String(s);
  if (!s.includes(':') || s.includes('%') || /:::/.test(s) || s.split('::').length > 2) return null;
  let tail = null, body = s;
  const last = s.lastIndexOf(':');
  if (s.slice(last + 1).includes('.')) { tail = parseV4(s.slice(last + 1)); if (!tail) return null; body = s.slice(0, last + 1); if (body.endsWith(':') && !body.endsWith('::')) body = body.slice(0, -1); }
  const groupsOf = t => (t === '' ? [] : t.split(':'));
  const [head, rest] = body.includes('::') ? body.split('::') : [body, null];
  const hg = groupsOf(head), rg = rest === null ? [] : groupsOf(rest);
  if (![...hg, ...rg].every(g => /^[0-9a-fA-F]{1,4}$/.test(g))) return null;
  const need = 8 - (tail ? 2 : 0);
  const have = hg.length + rg.length;
  if (rest === null ? have !== need : have >= need) return null;
  const groups = [...hg, ...Array(need - have).fill('0'), ...rg].map(g => parseInt(g, 16));
  const bytes = groups.flatMap(g => [g >> 8, g & 255]).concat(tail ? tail.bytes : []);
  return { bytes, leadingZero: !!(tail && tail.leadingZero) };
}
const mapped = b => b.length === 16 && b.slice(0, 10).every(x => x === 0) && b[10] === 255 && b[11] === 255;
// what strict validation rejects in one IP: [] when it's fine or not an IP at all (that was rejected already)
export function ipProblems(s) {
  const t = String(s).trim();
  const v4 = parseV4(t);
  if (v4) return v4.leadingZero ? ['leading-zero'] : [];
  const v6 = parseV6(t);
  if (!v6) return [];
  const out = [];
  if (mapped(v6.bytes)) out.push('ipv4-mapped');
  if (v6.leadingZero) out.push('leading-zero');
  return out;
}
// …and in one CIDR: the address's problems, plus host bits set past the prefix ("ambiguous")
export function cidrProblems(s) {
  const t = String(s).trim(), i = t.indexOf('/');
  if (i < 0) return [];
  const addr = t.slice(0, i), pre = t.slice(i + 1);
  if (!/^\d{1,3}$/.test(pre)) return [];
  const v4 = parseV4(addr), v6 = v4 ? null : parseV6(addr), bytes = v4 ? v4.bytes : v6 ? v6.bytes : null;
  if (!bytes || +pre > bytes.length * 8) return [];
  const out = ipProblems(addr);
  for (let bit = +pre; bit < bytes.length * 8; bit++) if (bytes[bit >> 3] & (0x80 >> (bit & 7))) { out.push('host-bits'); break; }
  return out;
}
// the canonical network for a CIDR with host bits set (10.1.2.3/16 → 10.1.0.0/16)
export function canonicalCidr(s) {
  const [addr, pre] = String(s).trim().split('/'), v4 = parseV4(addr);
  const bytes = (v4 ? v4.bytes : parseV6(addr).bytes).map((b, k) => { const keep = Math.max(0, Math.min(8, +pre - k * 8)); return b & (0xff << (8 - keep)) & 0xff; });
  if (v4) return `${bytes.join('.')}/${pre}`;
  const g = []; for (let k = 0; k < 16; k += 2) g.push(((bytes[k] << 8) | bytes[k + 1]).toString(16));
  let best = [-1, 0];
  for (let k = 0; k < 8;) { if (g[k] !== '0') { k++; continue; } let e = k; while (e < 8 && g[e] === '0') e++; if (e - k > best[1] && e - k > 1) best = [k, e - k]; k = e; }
  const text = best[0] < 0 ? g.join(':') : `${g.slice(0, best[0]).join(':')}::${g.slice(best[0] + best[1]).join(':')}`;
  return `${text}/${pre}`;
}
const WHY = { 'leading-zero': 'an IPv4 octet with a leading zero', 'ipv4-mapped': 'an IPv4-mapped IPv6 address (::ffff:…)', 'host-bits': 'host bits set past the prefix (an ambiguous CIDR)' };

// ---- quantities ---------------------------------------------------------------------------------------------------
const SUFFIX = { '': 1, m: 1e-3, k: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15, E: 1e18, Ki: 2 ** 10, Mi: 2 ** 20, Gi: 2 ** 30, Ti: 2 ** 40, Pi: 2 ** 50, Ei: 2 ** 60 };
export function quantity(q) {
  if (typeof q === 'number') return q;
  const m = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*(Ki|Mi|Gi|Ti|Pi|Ei|m|k|M|G|T|P|E)?\s*$/.exec(String(q ?? ''));
  return m ? Number(m[1]) * SUFFIX[m[2] || ''] : null;
}

// ---- inputs -------------------------------------------------------------------------------------------------------
// --a=b, --a b, bare --a; a repeated map flag (--feature-gates) is merged
function flagsOf(argv) {
  const f = {};
  for (let k = 0; k < argv.length; k++) {
    const w = argv[k];
    if (!w.startsWith('--')) continue;
    let key = w.slice(2), v;
    const eq = key.indexOf('=');
    if (eq >= 0) { v = key.slice(eq + 1); key = key.slice(0, eq); } else if (k + 1 < argv.length && !argv[k + 1].startsWith('-')) v = argv[++k]; else v = '';
    (f[key] = f[key] || []).push(String(v));
  }
  return f;
}
// "A=true,B=false" (or a map) → { A: 'true', B: 'false' }
export function gateMap(v) {
  if (record(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, String(x)]));
  const out = {};
  for (const part of [].concat(v ?? []).flatMap(x => String(x).split(','))) {
    const t = part.trim(); if (!t) continue;
    const i = t.indexOf('=');
    out[i < 0 ? t : t.slice(0, i).trim()] = i < 0 ? 'true' : t.slice(i + 1).trim();
  }
  return out;
}
const binaryOf = w => { const b = path.basename(String(w)); return BINARIES.includes(b) ? b : null; };
// one component's settings: its feature gates and runtime-config, where they came from
const component = (binary, file, object, from, flags) => ({ binary, file, object, from, gates: gateMap(flags['feature-gates']), runtime: gateMap(flags['runtime-config']), swap: null });

// kubeadm extraArgs: v1beta3 a map, v1beta4 a list of { name, value }
const extraArgs = x => {
  if (Array.isArray(x)) { const f = {}; for (const a of x.filter(record)) if (typeof a.name === 'string') (f[a.name] = f[a.name] || []).push(String(a.value ?? '')); return f; }
  return record(x) ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, [String(v)]])) : {};
};
const nameOf = d => (record(d.metadata) ? [str(d.metadata.namespace), str(d.metadata.name)].filter(Boolean).join('/') : '') || '-';
const objectOf = d => `${str(d.kind) || 'document'} ${nameOf(d)}`;

export function readFile(text, file) {
  const t = String(text).trim();
  if (!t) throw new Error(`${file}: empty`);
  const first = words(t.split('\n').find(l => l.trim() && !l.trim().startsWith('#')) || '')[0];
  if (binaryOf(first)) {
    // a command line (a systemd drop-in's ExecStart, a ps listing): the first word is the binary
    const argv = words(t.replace(/\\\r?\n/g, ' '));
    return { docs: [], components: [component(binaryOf(argv[0]), file, 'command line', 'command', flagsOf(argv.slice(1)))] };
  }
  let docs;
  if (t[0] === '{' || t[0] === '[') { try { docs = [JSON.parse(t)]; } catch (e) { throw new Error(`${file}: not valid JSON (${e.message})`); } }
  else docs = String(text).split(/^---[ \t]*$/m).filter(d => d.replace(/^\s*#.*$/gm, '').trim()).map((d, k) => { try { return parseYaml(d); } catch (e) { throw new Error(`${file}: document ${k + 1}: ${e.message}`); } });
  docs = docs.flatMap(d => (Array.isArray(d) ? d : record(d) && d.kind === 'List' && Array.isArray(d.items) ? d.items : [d])).filter(record);
  if (!docs.length) throw new Error(`${file}: no Kubernetes object, kubelet or kubeadm configuration`);
  const components = [];
  for (const d of docs) {
    if (d.kind === 'KubeletConfiguration') {
      const c = component('kubelet', file, objectOf(d), 'KubeletConfiguration', { 'feature-gates': [] });
      c.gates = gateMap(d.featureGates);
      c.swap = record(d.memorySwap) ? str(d.memorySwap.swapBehavior) : null;
      components.push(c);
    } else if (d.kind === 'ClusterConfiguration') {
      const parts = { 'kube-apiserver': d.apiServer, 'kube-controller-manager': d.controllerManager, 'kube-scheduler': d.scheduler };
      for (const [b, p] of Object.entries(parts)) if (record(p) && p.extraArgs !== undefined) components.push(component(b, file, objectOf(d), `ClusterConfiguration ${b === 'kube-apiserver' ? 'apiServer' : b === 'kube-controller-manager' ? 'controllerManager' : 'scheduler'}.extraArgs`, extraArgs(p.extraArgs)));
    } else if ((d.kind === 'InitConfiguration' || d.kind === 'JoinConfiguration') && record(d.nodeRegistration) && d.nodeRegistration.kubeletExtraArgs !== undefined) {
      components.push(component('kubelet', file, objectOf(d), `${d.kind} nodeRegistration.kubeletExtraArgs`, extraArgs(d.nodeRegistration.kubeletExtraArgs)));
    } else {
      // a static pod (or any workload) whose container runs a control-plane binary or the kubelet
      for (const ps of podSpecs(d)) for (const c of (Array.isArray(ps.spec.containers) ? ps.spec.containers : []).filter(record)) {
        const argv = [].concat(c.command || [], c.args || []).map(String).flatMap(w => (/^\S+$/.test(w.trim()) ? [w.trim()] : words(w)));
        const at = argv.findIndex(binaryOf);
        if (at >= 0) components.push(component(binaryOf(argv[at]), file, objectOf(d), `container ${c.name || '?'}`, flagsOf(argv.slice(at + 1))));
      }
    }
  }
  return { docs: docs.map(doc => ({ file, doc })), components };
}

// every pod spec in an object, with its path: Pod.spec, *.spec.template.spec, CronJob spec.jobTemplate.spec.template.spec
export function podSpecs(d) {
  const out = [];
  const visit = (x, at) => {
    if (!record(x)) return;
    if (Array.isArray(x.containers)) { out.push({ spec: x, at }); return; }
    for (const [k, v] of Object.entries(x)) if (k !== 'metadata' && k !== 'status' && record(v)) visit(v, `${at}.${k}`);
  };
  visit(d.spec, 'spec');
  return out;
}

// ---- the check ----------------------------------------------------------------------------------------------------
export function parseTarget(t) {
  const v = String(t ?? '').trim().replace(/^v/, '');
  const m = /^(\d+)\.(\d+)(?:\.\d+)?$/.exec(v);
  if (!m || !TARGETS.includes(`${m[1]}.${m[2]}`)) throw new Error(`--target takes the Kubernetes version to upgrade to; only 1.38 is checked (got ${t})`);
  return `${m[1]}.${m[2]}`;
}
const on = v => /^true$/i.test(String(v));
const enabled = (c, gate) => (gate in c.gates ? on(c.gates[gate]) : on(c.gates.AllBeta));
// runtime-config: scheduling.k8s.io/v1beta1=true, or api/beta=true, api/all=true (a later =false wins)
const servesBeta = c => {
  const r = c.runtime, k = 'scheduling.k8s.io/v1beta1';
  if (k in r) return on(r[k]);
  return on(r['api/beta']) || on(r['api/all']);
};

export function preflight({ files, nodes = null }, { target }) {
  const version = parseTarget(target);
  const findings = [];
  const add = (severity, id, file, object, field, message, advice, source) => findings.push({ severity, id, file, object, field, message, advice, source });
  const components = files.flatMap(f => f.components), docs = files.flatMap(f => f.docs);

  // 1. removed and merged feature gates, wherever they are set
  for (const c of components) for (const [g, v] of Object.entries(c.gates)) {
    const field = c.from === 'KubeletConfiguration' ? `featureGates.${g}` : `--feature-gates ${g}=${v}`;
    if (REMOVED_GATES.includes(g)) {
      add('error', 'gate-removed', c.file, `${c.binary} (${c.object})`, field,
        g === 'DynamicResourceAllocation'
          ? `v1.38 removes the DynamicResourceAllocation gate: DRA itself stays on (GPU DRA drivers keep working), but a ${c.binary} that still names the gate will not start.`
          : `v1.38 removes the ${g} gate (the feature stays; the switch is gone): a ${c.binary} that still names it will not start.`,
        `Remove ${g} from ${c.from === 'KubeletConfiguration' ? 'featureGates' : '--feature-gates'} before upgrading ${c.binary}${on(v) ? '' : `; it is set to ${v}, but a removed gate is refused whatever its value`}.`, SOURCES.release);
    } else if (MERGED_GATES[g]) {
      add('error', 'gate-merged', c.file, `${c.binary} (${c.object})`, field,
        `v1.38 merges the ${g} gate into ${MERGED_GATES[g]}: a ${c.binary} that still names ${g} will not start.`,
        `Remove ${g}; enable ${MERGED_GATES[g]} instead if workload-aware scheduling is wanted.`, SOURCES.was);
    }
  }

  // 2. removed APIs: objects of that version, APIServices for it, runtime-config enabling it
  for (const { file, doc } of docs) {
    if (REMOVED_APIS.includes(doc.apiVersion)) add('error', 'api-removed', file, objectOf(doc), 'apiVersion', `v1.38 removes ${doc.apiVersion}: the API server no longer serves it, so this manifest is refused.`, `Move to a served version of ${doc.apiVersion.split('/')[0]}, or drop the object.`, SOURCES.release);
    if (doc.kind === 'APIService' && record(doc.spec) && REMOVED_APIS.includes(`${doc.spec.group}/${doc.spec.version}`)) add('error', 'api-removed', file, objectOf(doc), 'spec.group/spec.version', `This APIService registers ${doc.spec.group}/${doc.spec.version}, which v1.38 removes.`, 'Register a served version (metrics-server serves metrics.k8s.io/v1beta1), or delete this APIService.', SOURCES.release);
  }
  for (const c of components.filter(x => x.binary === 'kube-apiserver')) for (const api of REMOVED_APIS) if (api in c.runtime && on(c.runtime[api])) add('error', 'api-removed', c.file, `${c.binary} (${c.object})`, `--runtime-config ${api}=${c.runtime[api]}`, `v1.38 removes ${api}: the API server can no longer enable it.`, `Drop ${api} from --runtime-config.`, SOURCES.release);

  // 3. strict IP and CIDR validation
  const ipField = (file, object, field, value, cidr) => {
    const probs = cidr ? cidrProblems(value) : ipProblems(value);
    if (!probs.length) return;
    const fix = probs.includes('host-bits') ? `write the network itself (${canonicalCidr(value)})` : probs.includes('ipv4-mapped') ? 'write the plain IPv4 address' : 'drop the leading zeros';
    add('error', 'ip-strict', file, object, field, `${value}: ${probs.map(p => WHY[p]).join(' and ')}, which v1.38's strict IP and CIDR validation (StrictIPCIDRValidation, stable) rejects.`, `Rewrite it: ${fix}, before upgrading; new or updated objects with it are refused.`, SOURCES.release);
  };
  for (const { file, doc } of docs) {
    for (const { spec, at } of podSpecs(doc)) {
      if (record(spec.dnsConfig) && Array.isArray(spec.dnsConfig.nameservers)) spec.dnsConfig.nameservers.forEach((n, k) => ipField(file, objectOf(doc), `${at}.dnsConfig.nameservers[${k}]`, n, false));
      if (Array.isArray(spec.hostAliases)) spec.hostAliases.forEach((h, k) => { if (record(h) && h.ip != null) ipField(file, objectOf(doc), `${at}.hostAliases[${k}].ip`, h.ip, false); });
    }
    if (doc.kind === 'Service' && record(doc.spec)) {
      const s = doc.spec;
      if (typeof s.clusterIP === 'string' && s.clusterIP !== 'None' && s.clusterIP !== '') ipField(file, objectOf(doc), 'spec.clusterIP', s.clusterIP, false);
      if (Array.isArray(s.clusterIPs)) s.clusterIPs.forEach((x, k) => { if (x !== 'None' && x !== s.clusterIP) ipField(file, objectOf(doc), `spec.clusterIPs[${k}]`, x, false); });
      if (Array.isArray(s.loadBalancerSourceRanges)) s.loadBalancerSourceRanges.forEach((x, k) => ipField(file, objectOf(doc), `spec.loadBalancerSourceRanges[${k}]`, x, true));
    }
  }

  // 4. LimitedSwap and pod-level memory request == limit
  const limited = components.filter(c => c.binary === 'kubelet' && c.swap === 'LimitedSwap');
  if (limited.length) for (const { file, doc } of docs) for (const { spec, at } of podSpecs(doc)) {
    const r = record(spec.resources) ? spec.resources : null;
    const req = r && record(r.requests) ? r.requests.memory : undefined, lim = r && record(r.limits) ? r.limits.memory : undefined;
    if (req == null || lim == null) continue;
    const a = quantity(req), b = quantity(lim);
    if (a !== null && b !== null ? a === b : String(req) === String(lim)) add('warning', 'swap-none', file, objectOf(doc), `${at}.resources.memory`,
      `Pod-level memory request equals its limit (${req}); on v1.38 with LimitedSwap (${limited.map(c => c.file).join(', ')}) such a Pod gets no swap at all on cgroup v2 nodes.`,
      'If this workload relies on swap, set the pod-level memory request below the limit; otherwise nothing to do.', SOURCES.release);
  }

  // 5. gang scheduling on Jobs
  const jobs = docs.filter(({ doc }) => doc.kind === 'Job' && record(doc.spec) && record(doc.spec.scheduling));
  const cp = Object.fromEntries(CONTROL.map(b => [b, components.filter(c => c.binary === b)]));
  const seen = CONTROL.filter(b => cp[b].length);
  const nodeLabels = nodes ? nodes.map(n => (record(n) && record(n.metadata) && record(n.metadata.labels) ? n.metadata.labels : {})) : null;
  let unchecked = false;
  for (const { file, doc } of jobs) {
    const s = doc.spec.scheduling, obj = objectOf(doc);
    const pol = record(s.schedulingPolicy) ? s.schedulingPolicy : {}, gang = record(pol.gang) ? pol.gang : null;
    const topo = record(s.schedulingConstraints) && Array.isArray(s.schedulingConstraints.topology) ? s.schedulingConstraints.topology.filter(record) : [];
    if (gang) {
      const mc = gang.minCount;
      if (!(typeof mc === 'number' && Number.isInteger(mc) && mc > 0)) add('error', 'gang-min-count', file, obj, 'spec.scheduling.schedulingPolicy.gang.minCount', `gang.minCount is ${mc === undefined ? 'missing' : JSON.stringify(mc)}: it must be a positive whole number of pods.`, 'Set minCount to the number of pods that must start together.', SOURCES.was);
      else {
        const par = Number.isInteger(doc.spec.parallelism) ? doc.spec.parallelism : 1;
        const comp = Number.isInteger(doc.spec.completions) ? doc.spec.completions : Infinity;
        const most = Math.min(par, comp);
        if (mc > most) add('warning', 'gang-unreachable', file, obj, 'spec.scheduling.schedulingPolicy.gang.minCount',
          `gang.minCount is ${mc}, but this Job runs at most ${most} pod${most === 1 ? '' : 's'} at once (parallelism ${par}${comp === Infinity ? '' : `, completions ${comp}`}): the gang can never form, so no pod is placed.`,
          `Set parallelism${comp === Infinity ? '' : ' and completions'} to at least ${mc}, or lower minCount.`, SOURCES.was);
      }
    }
    if (nodeLabels && nodeLabels.length) for (const [k, t] of topo.entries()) if (typeof t.key === 'string' && !nodeLabels.some(l => t.key in l))
      add('warning', 'gang-topology-key', file, obj, `spec.scheduling.schedulingConstraints.topology[${k}].key`, `No node in --nodes carries the label ${t.key}, so no topology domain can hold this gang.`, `Label the GPU nodes with ${t.key} (for example by rack), or use a key they carry.`, SOURCES.was);
    if (!seen.length) { unchecked = true; continue; }
    const missing = [];
    const need = { 'kube-apiserver': ['GenericWorkload', 'WorkloadWithJob'], 'kube-controller-manager': ['GenericWorkload', 'WorkloadWithJob'], 'kube-scheduler': ['GenericWorkload'] };
    for (const b of seen) for (const c of cp[b]) {
      const lack = [...need[b], ...(topo.length ? ['TopologyAwareWorkloadScheduling'] : [])].filter(g => !enabled(c, g)).map(g => `${g}=true`);
      if (b === 'kube-apiserver' && !servesBeta(c)) lack.unshift('--runtime-config=scheduling.k8s.io/v1beta1=true');
      if (lack.length) missing.push(`${b} (${c.file}): ${lack.join(', ')}`);
    }
    if (missing.length) add('error', 'gang-dropped', file, obj, 'spec.scheduling',
      `Gang scheduling is silently dropped: workload-aware scheduling is beta and opt-in in v1.38, and with a gate off the API server drops the fields that depend on it, so this Job's pods are placed one by one. Missing: ${missing.join('; ')}.`,
      'Enable the gates (and the scheduling.k8s.io/v1beta1 API) on every control-plane component, or drop spec.scheduling.', SOURCES.was);
    const absent = CONTROL.filter(b => !cp[b].length);
    if (absent.length) add('info', 'gang-partly-checked', file, obj, 'spec.scheduling', `Not given: ${absent.join(', ')}; their gates were not checked.`, `Add their manifests with --file to check them too.`, SOURCES.was);
  }
  if (unchecked) add('info', 'gang-unchecked', '-', `${jobs.length} Job${jobs.length === 1 ? '' : 's'} with spec.scheduling`, 'spec.scheduling',
    'No control-plane manifest was given, so whether the gates and the scheduling.k8s.io/v1beta1 API are on was not checked; with them off the gang fields are dropped without an error.',
    'Add /etc/kubernetes/manifests/kube-{apiserver,controller-manager,scheduler}.yaml or the kubeadm ClusterConfiguration with --file.', SOURCES.was);

  const counts = { error: 0, warning: 0, info: 0 };
  for (const f of findings) counts[f.severity]++;
  const rank = { error: 0, warning: 1, info: 2 };
  findings.sort((a, b) => rank[a.severity] - rank[b.severity]);
  return {
    target: version, verdict: counts.error ? 'blocked' : counts.warning ? 'review' : 'ready', blocking: counts.error, counts,
    inputs: { files: files.map(f => f.name), components: components.map(c => ({ binary: c.binary, file: c.file, object: c.object, from: c.from })), objects: docs.length, jobsWithScheduling: jobs.length, nodes: nodes ? nodes.length : null },
    findings, scope: SCOPE,
  };
}

// ---- CLI ----------------------------------------------------------------------------------------------------------
const BOOL = new Set(['json', 'help', 'fail']), VALUE = new Set(['file', 'target', 'nodes']), MULTI = new Set(['file']);
function args(argv) {
  const o = { file: [] }, bad = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h') { o.help = true; continue; }
    if (!a.startsWith('--')) { bad.push(`unexpected argument ${a}`); continue; }
    const eq = a.indexOf('='), k = eq < 0 ? a.slice(2) : a.slice(2, eq);
    if (BOOL.has(k)) { if (eq >= 0) bad.push(`--${k} takes no value`); else o[k] = true; continue; }
    if (!VALUE.has(k)) { bad.push(`unknown flag --${k}`); continue; }
    const v = eq >= 0 ? a.slice(eq + 1) : argv[i + 1] !== undefined && (argv[i + 1] === '-' || !argv[i + 1].startsWith('-')) ? argv[++i] : '';
    if (v === '') bad.push(`--${k} needs a value`);
    else if (MULTI.has(k)) o[k].push(v);
    else if (k in o) bad.push(`--${k} is given twice`);
    else o[k] = v;
  }
  if (bad.length) o.bad = bad;
  return o;
}

function text(r) {
  const L = [`Kubernetes ${r.target} preflight: ${r.verdict} (${r.counts.error} blocking, ${r.counts.warning} warning${r.counts.warning === 1 ? '' : 's'}, ${r.counts.info} info) across ${r.inputs.files.length} file${r.inputs.files.length === 1 ? '' : 's'}: ${r.inputs.components.length} component setting${r.inputs.components.length === 1 ? '' : 's'}, ${r.inputs.objects} object${r.inputs.objects === 1 ? '' : 's'}${r.inputs.nodes === null ? '' : `, ${r.inputs.nodes} node${r.inputs.nodes === 1 ? '' : 's'}`}`, ''];
  if (r.inputs.components.length) { for (const c of r.inputs.components) L.push(`  ${c.binary.padEnd(23)} ${c.file}  ${c.from}`); L.push(''); }
  for (const f of r.findings) L.push(`${f.severity.padEnd(7)} ${f.id}  ${f.file}  ${f.object}  ${f.field}`, `        ${f.message}`, `        → ${f.advice}`, `        ${f.source}`);
  if (!r.findings.length) L.push('Nothing in these files that v1.38 is known to break.');
  L.push('', r.scope);
  return L.join('\n') + '\n';
}

export function main(argv, log = s => process.stdout.write(s), err = s => process.stderr.write(s), stdin = () => fs.readFileSync(0, 'utf8')) {
  const o = args(argv);
  if (o.help) { log(USAGE); return 0; }
  const usage = m => { err(`aiinfra kube-preflight: ${m}\n\n${USAGE}`); return 2; };
  if (o.bad) return usage(o.bad.join('; '));
  if (!o.file.length) return usage('missing --file');
  if (o.target === undefined) return usage('missing --target');
  if (o.file.filter(f => f === '-').length + (o.nodes === '-' ? 1 : 0) > 1) return usage('stdin (-) can be read only once');
  try { parseTarget(o.target); } catch (e) { return usage(e.message); }
  const read = f => (f === '-' ? stdin() : fs.readFileSync(f, 'utf8'));
  let files, nodes = null;
  try {
    files = o.file.map(f => ({ name: f === '-' ? 'stdin' : path.basename(f), ...readFile(read(f), f === '-' ? 'stdin' : path.basename(f)) }));
    if (o.nodes) {
      const t = read(o.nodes).trim(), v = t[0] === '{' || t[0] === '[' ? JSON.parse(t) : parseYaml(t);
      nodes = Array.isArray(v) ? v : record(v) && Array.isArray(v.items) ? v.items : record(v) && v.kind === 'Node' ? [v] : null;
      if (!nodes) throw new Error(`${o.nodes}: not a node list (kubectl get nodes -o json)`);
    }
  } catch (e) { err(`aiinfra kube-preflight: ${e.message}\n`); return 2; }
  const r = preflight({ files, nodes }, { target: o.target });
  log(o.json ? JSON.stringify(r, null, 2) + '\n' : text(r));
  return o.fail && r.blocking ? 3 : 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
