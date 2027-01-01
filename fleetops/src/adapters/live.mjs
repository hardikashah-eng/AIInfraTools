// Production sources: exporter scrapes, vLLM metrics, Kubernetes and Slurm inventory, job accounting, change feeds,
// and gpu-health's own history. Each turns what a system already emits into data-layer records.
import { createRequire } from 'node:module';
import { samplesFromExporter, samplesFromCloudMonitoring } from '../../../gpu-health/src/ingest.mjs';
import { cloudIdentity } from '../../../gpu-health/src/platforms.mjs';
import { toEpoch } from './time.mjs';

const require = createRequire(import.meta.url);
const Cal = require('../../../fleetscope/src/calibrate.js');
const REG = require('../../../inference-sizer/src/accelerators.js');

// DCGM, AMD or SambaNova exporter text → device samples (gpu-health's parser; the vendor is detected from metric names).
export const exporterScrape = (text, opts = {}) => samplesFromExporter(text, opts).map(s => Object.assign(s, { source: opts.source || `exporter:${s.vendor}` }));
// Google Cloud Monitoring accelerator metrics (GKE nodes, TPU VMs) → device samples (gpu-health's parser)
export const cloudMonitoring = (json, opts = {}) => samplesFromCloudMonitoring(json, opts).map(s => Object.assign(s, { source: 'cloud-monitoring' }));

// KV cache in use on one vLLM /metrics scrape (parsed). vLLM's gauge (vllm:gpu_cache_usage_perc, renamed
// vllm:kv_cache_usage_perc in v1) is the fraction of one engine's KV blocks in use, 0 to 1. A data-parallel server
// exposes one series per engine (an `engine` label) on the same /metrics, so a sum runs past 1 (two engines at 70% and
// 60% read 130%). Each engine holds an equal-size block pool (same model and config), so the scrape's share in use is
// the mean of its engines, which is also how fleetops pull reads the gauge from Prometheus (src/pull.mjs,
// SERVING_QUERIES.kvUsage: avg by pool). `model` keeps one model's series, as fromVllmMetrics does.
export function kvUsageOf(parsed, model) {
  const mean = n => { const v = parsed.filter(s => s.name === n && Number.isFinite(s.value) && (!model || !s.labels.model_name || s.labels.model_name === model)).map(s => s.value); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0; };
  return mean('vllm:gpu_cache_usage_perc') || mean('vllm:kv_cache_usage_perc');
}

// Two vLLM /metrics snapshots (or one with the window it covers) → one serving record for the pool.
export function vllmSnapshot(text, { before, windowS, t, pool, model, gpu, site, region, infrastructureRegion, serviceType } = {}) {
  const m = Cal.fromVllmMetrics(text, { before, windowS, model });
  return { t: t ?? Math.floor(Date.now() / 1000), pool, model, gpu, ...(site ? { site } : {}), ...(region ? { region } : {}), ...(infrastructureRegion ? { infrastructureRegion } : {}), ...(serviceType ? { serviceType } : {}), windowS: m.windowS, rate: m.rate, islMean: m.islMean, oslMean: m.oslMean,
    ttftP50: m.ttftP50, ttftP99: m.ttftP99, tpotP50: m.tpotP50, tpotP99: m.tpotP99, kvUsage: kvUsageOf(Cal.parseProm(text), model), running: m.running, cachedShare: m.cachedShare, source: 'vllm-metrics' };
}

// A Prometheus query_range answer (JSON) for one serving metric → serving records, one per point.
//   field: the serving field the query computes, e.g. ttftP99 for histogram_quantile(0.99, rate(vllm:time_to_first_token_seconds_bucket[5m]))
export function promRange(json, { field, pool, label = 'model_name', site, region, infrastructureRegion, serviceType } = {}) {
  const j = typeof json === 'string' ? JSON.parse(json) : json;
  const out = [];
  for (const s of ((j.data || {}).result || [])) for (const [t, v] of s.values || []) {
    const x = +v;
    if (!Number.isFinite(x)) continue;
    out.push({ t: +t, pool: pool || s.metric.pool || s.metric[label] || s.metric.instance || 'default', ...Object.fromEntries(Object.entries({site: site || s.metric.site, region: region || s.metric.serving_region || s.metric.region, infrastructureRegion: infrastructureRegion || s.metric.infrastructure_region, serviceType: serviceType || s.metric.service_type}).filter(([,v]) => v)), [field]: x, windowS: 300, source: 'prometheus' });
  }
  return out;
}

// accelerator resources and product labels from the shared registry's vendor adapters
const GPU_RESOURCES = Object.assign({ 'google.com/tpu': ['tpu', 'tpu'] }, ...Object.entries(REG.VENDORS).filter(([, v]) => v.k8sResource).map(([k, v]) => ({ [v.k8sResource]: [k, v.kind] })));
const SKU_LABELS = [...new Set(Object.values(REG.VENDORS).flatMap(v => v.productLabels).concat(['cloud.google.com/gke-tpu-accelerator', 'node.kubernetes.io/instance-type']))];
// spec.providerID → the cloud's own identity for the node (aws:///zone/i-…, gce://project/zone/name): see gpu-health/src/platforms.mjs
export { cloudIdentity };
// `kubectl get nodes -o json` → inventory;  `kubectl get pods -A -o json` → placements for pods that request accelerators.
export function k8sNodes(json, { t = Math.floor(Date.now() / 1000) } = {}) {
  const j = typeof json === 'string' ? JSON.parse(json) : json;
  return (j.items || []).flatMap(n => {
    const cap = (n.status || {}).capacity || {}, labels = (n.metadata || {}).labels || {};
    const res = Object.keys(GPU_RESOURCES).find(r => +cap[r] > 0);
    if (!res) return [];
    const [vendor, kind] = GPU_RESOURCES[res];
    const info = (n.status || {}).nodeInfo || {}, lab = (...ks) => ks.map(k => labels[k]).find(Boolean);
    // GPU feature discovery publishes the driver and CUDA versions as labels (full string, or major/minor/rev)
    const ver = (full, base) => lab(full) || (labels[`${base}.major`] ? [labels[`${base}.major`], labels[`${base}.minor`], labels[`${base}.rev`]].filter(x => x != null && x !== '').join('.') : undefined);
    const versions = { driver: ver('nvidia.com/cuda.driver-version.full', 'nvidia.com/cuda.driver'), cuda: ver('nvidia.com/cuda.runtime-version.full', 'nvidia.com/cuda.runtime'),
      firmware: lab('amd.com/gpu.firmware', 'nvidia.com/gpu.firmware'), kernel: info.kernelVersion, os: info.osImage, runtime: info.containerRuntimeVersion, kubelet: info.kubeletVersion };
    for (const k of Object.keys(versions)) if (!versions[k]) delete versions[k];
    const itype = labels['node.kubernetes.io/instance-type'] || labels['beta.kubernetes.io/instance-type'], inst = REG.instanceOf(itype), cloud = cloudIdentity((n.spec || {}).providerID);
    const sku = SKU_LABELS.filter(k => k !== 'node.kubernetes.io/instance-type').map(k => labels[k]).find(Boolean) || (inst && inst.chip) || itype || '';
    return [{ t, node: n.metadata.name, vendor, kind, sku, devices: +cap[res],
      ...(labels['topology.kubernetes.io/region'] ? { region: labels['topology.kubernetes.io/region'] } : {}),
      site: labels['topology.kubernetes.io/region'] || labels['topology.kubernetes.io/zone'] || '', rack: lab(...RACK_LABELS) || undefined,
      ...(itype ? { instanceType: itype } : {}), ...(cloud ? { cloud } : {}),
      ...(Object.keys(versions).length ? { versions } : {}), source: 'kubernetes' }];
  });
}
// Node conditions that report hardware trouble, as log records: the EKS node monitoring agent's AcceleratedHardwareReady,
// NetworkingReady, StorageReady and KernelReady (bad when False; the reason names the fault, e.g. NvidiaXID79Error),
// and node-problem-detector's conditions on any cloud (KernelDeadlock, ReadonlyFilesystem, … bad when True).
const STD_CONDITIONS = new Set(['Ready', 'MemoryPressure', 'DiskPressure', 'PIDPressure', 'NetworkUnavailable']);
const COND_CLASS = { AcceleratedHardwareReady: 'hardware', NetworkingReady: 'network', StorageReady: 'storage', KernelReady: 'node' };
export function k8sNodeConditions(json, { t: t0 = Math.floor(Date.now() / 1000) } = {}) {
  const j = typeof json === 'string' ? JSON.parse(json) : json, out = [];
  for (const n of j.items || []) for (const c of (n.status || {}).conditions || []) {
    if (STD_CONDITIONS.has(c.type)) continue;
    const bad = /Ready$/.test(c.type) ? c.status === 'False' : c.status === 'True';
    if (!bad) continue;
    const reason = String(c.reason || c.type), xid = reason.match(/NvidiaXID(\d+)Error/);
    const cls = xid ? 'gpu' : /DoubleBit|ECC|PageRetire|RowRemap/i.test(reason) ? 'ecc' : /Neuron/.test(reason) ? 'hardware' : COND_CLASS[c.type] || 'node';
    out.push({ t: toEpoch(c.lastTransitionTime || c.lastHeartbeatTime) ?? t0, node: n.metadata.name, code: xid ? `xid${xid[1]}` : `k8s_${c.type}`, class: cls, severity: 'hard',
      reason, condition: c.type, msg: String(c.message || '').slice(0, 300), source: 'k8s-condition' });
  }
  // GKE: host maintenance scheduled for a GPU or TPU node (they don't live-migrate): planned, not a fault
  for (const n of j.items || []) {
    const at = +(((n.metadata || {}).labels || {})['cloud.google.com/scheduled-maintenance-time']);
    if (at > 0) out.push({ t: t0, node: n.metadata.name, code: 'scheduled_maintenance', class: 'maintenance', severity: 'info', at, msg: `host maintenance scheduled for ${new Date(at * 1000).toISOString()}`, source: 'k8s-label' });
  }
  return out;
}
// GPU nodes that offer no GPUs to the scheduler, as log records: nothing can be placed there, though the GPUs are in the
// node. The kubelet keeps a device plugin's resource in the node's capacity at 0 after the plugin is gone, so the key
// being there tells a node whose plugin stopped (or registered nothing) from one that never had it. Left out, because
// they are not that fault: cordoned and NotReady nodes, a GPU Operator driver upgrade or a plugin switched off by label,
// and nodes that offer the same vendor's GPUs under another name (MIG partitions, shared GPUs).
export function k8sGpusNotOffered(json, { t = Math.floor(Date.now() / 1000) } = {}) {
  const j = typeof json === 'string' ? JSON.parse(json) : json;
  return (j.items || []).flatMap(n => {
    const st = n.status || {}, cap = st.capacity || {}, alloc = st.allocatable || {}, labels = (n.metadata || {}).labels || {};
    const res = Object.keys(GPU_RESOURCES).find(r => cap[r] != null);
    if (!res || !st.allocatable || +alloc[res] > 0) return [];
    const ready = (st.conditions || []).find(c => c.type === 'Ready'), upgrade = labels['nvidia.com/gpu-driver-upgrade-state'];
    if ((n.spec || {}).unschedulable || (ready && ready.status !== 'True') || (upgrade && upgrade !== 'upgrade-done')) return [];
    if (labels['nvidia.com/gpu.deploy.device-plugin'] && labels['nvidia.com/gpu.deploy.device-plugin'] !== 'true') return [];
    const prefix = res.slice(0, res.indexOf('/') + 1);
    if (Object.keys(alloc).some(k => k !== res && k.startsWith(prefix) && +alloc[k] > 0)) return [];
    const expected = Math.max(+cap[res] || 0, +labels['nvidia.com/gpu.count'] || 0) || undefined;
    return [{ t, node: n.metadata.name, code: 'gpus_not_offered', class: 'node', severity: 'hard', resource: res, offered: 0, ...(expected ? { expected } : {}),
      msg: `allocatable ${res} is 0${expected ? ` of ${expected}` : ''} on a Ready, schedulable node`, source: 'k8s-node' }];
  });
}
// Rack labels people use; Kubernetes has no standard one.
export const RACK_LABELS = ['topology.kubernetes.io/rack', 'node.kubernetes.io/rack', 'rack', 'topology.aiinfra/rack'];
// Rack and zone of each accelerator node, as topology edges (from the same `kubectl get nodes -o json`).
export function k8sNodeTopology(json, opts = {}) {
  return k8sNodes(json, opts).flatMap(n => [
    ...(n.rack ? [{ t: n.t, kind: 'rack', from: n.node, to: `rack:${n.rack}`, source: 'kubernetes' }] : []),
    ...(n.site ? [{ t: n.t, kind: 'site', from: n.node, to: `site:${n.site}`, source: 'kubernetes' }] : []),
  ]);
}

// `kubectl get events -A -o json` → { changes, logs }.
//   changes: cordon/uncordon, reboots, scaling.   logs: node not ready, node/system OOM, mount failures, evictions.
const EVENT_MAP = {
  NodeNotSchedulable: { change: 'config', summary: 'cordoned' }, NodeSchedulable: { change: 'config', summary: 'uncordoned' },
  Rebooted: { change: 'hardware', summary: 'rebooted' }, ScalingReplicaSet: { change: 'scale' },
  NodeNotReady: { log: { code: 'node_not_ready', class: 'node', severity: 'hard' } },
  OOMKilling: { log: { code: 'host_oom', class: 'host-memory', severity: 'soft' } }, SystemOOM: { log: { code: 'host_oom', class: 'host-memory', severity: 'soft' } },
  FailedMount: { log: { code: 'mount_failed', class: 'storage', severity: 'hard' } }, FailedAttachVolume: { log: { code: 'mount_failed', class: 'storage', severity: 'hard' } },
  Evicted: { log: { code: 'evicted', class: 'node', severity: 'soft' } },
};
export function k8sEvents(json) {
  const j = typeof json === 'string' ? JSON.parse(json) : json, changes = [], logs = [];
  for (const e of j.items || []) {
    const m = EVENT_MAP[e.reason];
    if (!m) continue;
    const t = toEpoch(e.lastTimestamp || e.eventTime || e.firstTimestamp || (e.metadata || {}).creationTimestamp);
    if (t == null) continue;
    const o = e.involvedObject || {}, ns = o.namespace || (e.metadata || {}).namespace;
    const node = o.kind === 'Node' ? o.name : (e.source || {}).host || e.reportingInstance || undefined;
    if (m.change) changes.push({ t, kind: m.change, target: o.kind === 'Node' ? o.name : `${ns}/${o.name}`, summary: m.summary || e.message || e.reason, by: (e.source || {}).component || e.reportingComponent, id: (e.metadata || {}).uid, source: 'kubernetes-events' });
    else if (node) logs.push(Object.assign({ t, node }, m.log, { pod: o.kind === 'Pod' ? `${ns}/${o.name}` : undefined, count: e.count, msg: String(e.message || '').slice(0, 300), source: 'kubernetes-events' }));
  }
  for (const l of logs) for (const k of Object.keys(l)) if (l[k] === undefined) delete l[k];
  return { changes, logs };
}

// `helm history RELEASE -n NS -o json` → deploy changes, one per revision.
export function helmHistory(json, { release, namespace = 'default' } = {}) {
  const j = typeof json === 'string' ? JSON.parse(json) : json;
  const revs = (Array.isArray(j) ? j : []).slice().sort((a, b) => a.revision - b.revision);
  return revs.map((r, i) => ({ t: toEpoch(r.updated), kind: 'deploy', target: `${namespace}/${release}`, summary: `${r.chart}${r.app_version ? ` (app ${r.app_version})` : ''}: ${r.description || r.status}`,
    from: i ? revs[i - 1].chart : undefined, to: r.chart, status: r.status, id: `${namespace}/${release}#${r.revision}`, source: 'helm' })).filter(r => r.t != null)
    .map(r => { if (r.from === undefined) delete r.from; return r; });
}
// What a pod asks of the accelerators: { gpuCount } whole devices, and partitions (MIG's mixed strategy names each
// profile as its own resource, nvidia.com/mig-1g.10gb, so a pod on a MIG slice has no nvidia.com/gpu at all).
const MIG_RE = /^nvidia\.com\/mig-(.+)$/;
export function podAccelerators(p) {
  let gpuCount = 0, partitions = 0;
  const profiles = new Set();
  for (const c of (p.spec || {}).containers || []) {
    const lim = (c.resources || {}).limits || {}, req = (c.resources || {}).requests || {};
    for (const r of Object.keys(GPU_RESOURCES)) gpuCount += +lim[r] || +req[r] || 0;
    for (const r of new Set([...Object.keys(lim), ...Object.keys(req)])) { const m = r.match(MIG_RE), n = m ? +(lim[r] ?? req[r]) || 0 : 0; if (n) { partitions += n; profiles.add(m[1]); } }
  }
  return { gpuCount, partitions, profiles: [...profiles].sort() };
}
// Who a pod belongs to, from its labels and its first owner.
export function podWorkload(p) {
  const labels = p.metadata.labels || {}, owner = ((p.metadata.ownerReferences || [])[0] || {});
  return { job: labels.app || labels['app.kubernetes.io/name'] || owner.name || p.metadata.name, pod: p.metadata.name, namespace: p.metadata.namespace,
    class: labels['gpu-health.aiinfra/class'] || labels['workload-class'] || (owner.kind === 'Job' ? 'batch' : 'inference'), owner: labels.team || labels.owner || '',
    ...(labels['service-type'] || labels['service_type'] ? { serviceType: labels['service-type'] || labels['service_type'] } : {}),
    ...(labels['llm_isvc_name'] || labels.pool ? { pool: labels['llm_isvc_name'] || labels.pool } : {}) };
}
// The running accelerator pods of one `kubectl get pods -A -o json`. A file is one moment: pods that ended or wait are
// left out here; the watcher (src/k8s-pods.mjs) follows them from creation to end.
export function k8sPods(json, { t = Math.floor(Date.now() / 1000) } = {}) {
  const j = typeof json === 'string' ? JSON.parse(json) : json;
  return (j.items || []).flatMap(p => {
    const a = podAccelerators(p);
    if (!(a.gpuCount || a.partitions) || !p.spec.nodeName || ['Succeeded', 'Failed'].includes((p.status || {}).phase)) return [];
    return [podPlacement(p, a, toEpoch((p.status || {}).startTime) ?? t)];
  });
}
export const podPlacement = (p, a, start) => ({ t: start, ...podWorkload(p), node: p.spec.nodeName, gpuCount: a.gpuCount,
  ...(a.partitions ? { partitions: a.partitions, profile: a.profiles.join(',') } : {}), start, source: 'kubernetes' });

// `scontrol show node -o` → inventory.
export function slurmNodes(text, { t = Math.floor(Date.now() / 1000) } = {}) {
  return String(text).split(/\r?\n/).filter(l => /NodeName=/.test(l)).flatMap(l => {
    const f = Object.fromEntries([...l.matchAll(/(\w+)=(\S*)/g)].map(m => [m[1], m[2]]));
    const g = (f.Gres || '').match(/gpu:(?:([\w.-]+):)?(\d+)/);
    if (!g) return [];
    // OS=Linux 5.15.0-91-generic #101-Ubuntu …  (the value runs to the next Key=, so it's re-read from the line)
    const os = (l.match(/\bOS=Linux (\S+)/) || [])[1];
    return [{ t, node: f.NodeName, vendor: /mi\d|amd/i.test(g[1] || '') ? 'amd' : 'nvidia', kind: 'gpu', sku: g[1] || '', devices: +g[2], state: f.State,
      ...(os ? { versions: { kernel: os } } : {}), source: 'slurm' }];
  });
}
// Which automatic check a Slurm Reason comes from, and the numbers in it. LBNL Node Health Check writes "NHC: check_name:
// message"; home-made checks usually write "healthcheck: …". A reason a person typed is no check: null.
//   key: the message without its numbers, so nodes that failed the same way group together
//   value, limit: what was measured and what the check wanted, where the message gives them
export function drainCheck(reason) {
  const s = String(reason || '').trim();
  const m = s.match(/^NHC(?: \(perm\))?:\s*(\w+):\s*(.*)$/) || s.match(/^((?:node[ _-]?)?health[ _-]?check[\w.-]*):?\s+(.*)$/i);
  if (!m) return null;
  const msg = m[2], out = { check: m[1], key: msg.replace(/\d+(?:\.\d+)?/g, '#') };
  const num = '(-?\\d+(?:\\.\\d+)?)', unit = '\\s*[A-Za-z%°/]*\\s*';
  const cmp = msg.match(new RegExp(`${num}${unit}(?:<|>|!=|<=|>=)\\s*${num}`));
  const lbl = msg.match(new RegExp(`\\(${num}[^)]*\\).*?(?:allowed|expected)\\s*\\(${num}`, 'i'));
  // check_hw_ib names only the rate it wanted: "No IB port mlx5_0:1 is ACTIVE (LinkUp 400 Gb/sec)."
  const ib = msg.match(/No IB port.*\(\w+ (\d+(?:\.\d+)?) Gb\/sec\)/);
  if (cmp || lbl) { const x = cmp || lbl; out.value = +x[1]; out.limit = +x[2]; } else if (ib) out.limit = +ib[1];
  return out;
}
// Nodes Slurm took out of service with a reason (`scontrol show node -o`) → log records, severity info: that a node is
// out is not evidence of a fault on it.
export function slurmDrains(text, { t = Math.floor(Date.now() / 1000) } = {}) {
  return String(text).split(/\r?\n/).filter(l => /NodeName=/.test(l) && /\bGres=\S*gpu:/.test(l)).flatMap(l => {
    const state = (l.match(/\bState=(\S+)/) || [])[1] || '', r = l.match(/\bReason=(.*?)\s*\[([^\]@]+)@([^\]]+)\]/) || l.match(/\bReason=(.*?)(?=\s+\w+=|$)/);
    if (!/DRAIN|DOWN|FAIL/.test(state) || !r || !r[1]) return [];
    return [Object.assign({ t: (r[3] && toEpoch(r[3])) ?? t, node: l.match(/NodeName=(\S+)/)[1], code: 'drained', class: 'node', severity: 'info', msg: r[1].slice(0, 300) }, r[2] ? { by: r[2] } : {}, drainCheck(r[1]) || {}, { source: 'slurm' })];
  });
}
// "gpu[01-03,07],cpu5" → ["gpu01","gpu02","gpu03","gpu07","cpu5"]
export function expandNodes(list) {
  const out = [];
  for (const part of String(list || '').match(/[^,[]+(\[[^\]]*\])?/g) || []) {
    const m = part.match(/^(.*)\[(.*)\]$/);
    if (!m) { if (part) out.push(part); continue; }
    for (const r of m[2].split(',')) {
      const [a, b] = r.split('-');
      if (b == null) { out.push(m[1] + a); continue; }
      for (let i = +a; i <= +b; i++) out.push(m[1] + String(i).padStart(a.length, '0'));
    }
  }
  return out;
}
const SLURM_STATE = { COMPLETED: ['ok', 'unknown'], FAILED: ['failed', 'app'], CANCELLED: ['cancelled', 'unknown'], TIMEOUT: ['timeout', 'app'], NODE_FAIL: ['failed', 'infra'], OUT_OF_MEMORY: ['failed', 'app'], PREEMPTED: ['killed', 'unknown'], BOOT_FAIL: ['failed', 'infra'] };
// `sacct -P -X --format=JobID,JobName,State,ExitCode,Start,End,NodeList,AllocTRES` → job outcomes.
export function slurmSacct(text) {
  const lines = String(text).split(/\r?\n/).filter(Boolean), h = lines[0].split('|').map(s => s.toLowerCase());
  const ix = k => h.indexOf(k);
  return lines.slice(1).flatMap(l => {
    const c = l.split('|'), state = (c[ix('state')] || '').split(' ')[0], st = SLURM_STATE[state];
    const end = toEpoch(c[ix('end')]);
    if (!st || end == null) return [];
    const gpus = +((c[ix('alloctres')] || '').match(/gres\/gpu(?::[\w.-]+)?=(\d+)/) || [])[1] || 0;
    return [{ t: end, job: c[ix('jobid')], name: c[ix('jobname')], status: st[0], cause: st[1], start: toEpoch(c[ix('start')]), end, nodes: expandNodes(c[ix('nodelist')]), gpus, exitCode: c[ix('exitcode')], source: 'slurm' }];
  });
}

// Change feed. JSON lines of { t, kind, target, summary, … } as is, or `git log` of a GitOps / infra repo:
//   git log --date=unix --pretty=format:'@@%H|%ad|%an|%s' --name-only
// Each commit becomes a change; its target is the deepest folder it touched (e.g. clusters/prod/pools/h200).
export function changesJsonl(text) { return String(text).split(/\r?\n/).filter(l => l.trim()).map(l => Object.assign({ source: 'change-feed' }, JSON.parse(l))); }
const KIND_HINTS = [[/driver|cuda|nvidia-smi|rocm/i, 'driver'], [/firmware|vbios|bios/i, 'firmware'], [/replica|scale|autoscal|instances/i, 'scale'], [/model|checkpoint|weights/i, 'model'], [/quota|policy|kueue|priority/i, 'policy'], [/deploy|image|release|rollout|version/i, 'deploy']];
export function gitLog(text, { repo = 'infra' } = {}) {
  const out = [];
  for (const block of String(text).split('@@').filter(b => b.trim())) {
    const [head, ...files] = block.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const [id, t, by, ...subj] = head.split('|'), summary = subj.join('|');
    const dirs = files.map(f => f.split('/').slice(0, -1).join('/')).filter(Boolean);
    const target = dirs.sort((a, b) => b.split('/').length - a.split('/').length)[0] || repo;
    const kind = (KIND_HINTS.find(([re]) => re.test(summary + ' ' + files.join(' '))) || [])[1] || 'config';
    out.push({ t: +t, id: id.slice(0, 12), kind, target, summary, by, files, source: `git:${repo}` });
  }
  return out;
}

// gpu-health's state directory: events.jsonl (state changes) → health; results.jsonl job-end and fault events → job.
export function gpuHealthEvents(text) {
  return String(text).split(/\r?\n/).filter(l => l.trim()).map(l => Object.assign({ source: 'gpu-health' }, JSON.parse(l)));
}
export function gpuHealthResults(text) {
  return String(text).split(/\r?\n/).filter(l => l.trim()).map(l => JSON.parse(l)).filter(r => r.kind === 'job-end')
    .map(r => ({ t: r.t, job: r.job, status: r.status === 'failed' ? 'failed' : 'ok', cause: r.cause || 'unknown', devices: r.node != null ? [{ node: r.node, gpu: String(r.gpu) }] : undefined, rank: r.rank, lostGpuHours: r.lostGpuHours, source: 'gpu-health' }));
}
