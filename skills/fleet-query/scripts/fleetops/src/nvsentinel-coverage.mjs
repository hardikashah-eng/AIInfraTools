// NVSentinel coverage: which GPU nodes does NVSentinel actually watch right now?
//
// NVSentinel finds GPU faults through its GPU health monitor, a DaemonSet that talks to DCGM on each node. A node can
// drop out of that watch without anything failing:
//   - the monitor and the metadata collector run only where the node label nvidia.com/gpu.deploy.client is "true" or
//     absent (NVSentinel v1.28.0). A driver upgrade sets it to paused-for-driver-upgrade, a MIG change to
//     paused-for-mig-change, and NVSentinel's janitor sets it to "false" during a GPU reset (v1.31.0). A label left
//     behind after the work finished leaves the node with no GPU fault detection, and nothing reports it;
//   - the GPU health monitor's DCGM 3.x support was deprecated in v1.31.0 for removal on 30 November 2026: on a node
//     still on DCGM 3.x (label nvsentinel.dgxc.nvidia.com/dcgm.version=3.x), a release without that support detects
//     no faults;
//   - DCGM 4.7.0 removed the NVLink BER health and diagnostic checks, and NVSentinel v1.27.0 suppresses their codes by
//     default: on a node with NVLink and DCGM 4.7 or later, NVLink bit-error degradation is no longer raised;
//   - the GPU Operator gates its own operands by node label (nvidia.com/gpu.deploy.dcgm, .dcgm-exporter): a paused or
//     false value means no DCGM or no DCGM metrics on that node, for NVSentinel and for every dashboard;
//   - with the pods: no gpu-health-monitor pod on the node, or one that is not Running and Ready.
//
// This reads `kubectl get nodes -o json` and, optionally, `kubectl get pods -A -o json` (or JSON lines of either), and
// reports per GPU node whether it is watched, with findings worst first and one action each, and the share of the
// fleet's GPUs that are blind. Read-only.

export const LABELS = {
  client: 'nvidia.com/gpu.deploy.client',
  dcgmVersion: 'nvsentinel.dgxc.nvidia.com/dcgm.version',
  dcgm: 'nvidia.com/gpu.deploy.dcgm',
  exporter: 'nvidia.com/gpu.deploy.dcgm-exporter',
  present: 'nvidia.com/gpu.present',
  count: 'nvidia.com/gpu.count',
  product: 'nvidia.com/gpu.product',
};
export const DCGM3_REMOVAL = '2026-11-30';
export const SOURCES = {
  v128: 'https://github.com/NVIDIA/NVSentinel/releases/tag/v1.28.0',
  v131: 'https://github.com/NVIDIA/NVSentinel/releases/tag/v1.31.0',
  v127: 'https://github.com/NVIDIA/NVSentinel/releases/tag/v1.27.0',
};
export const MONITOR = /gpu-health-monitor/;
const RANK = { critical: 0, high: 1, warning: 2, note: 3 };
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);

// ---- inputs --------------------------------------------------------------------------------------------------------
// one or more JSON documents (a List, an object, an array) or JSON lines → Nodes and Pods
export function objects(input) {
  const docs = [];
  const add = o => { if (Array.isArray(o)) o.forEach(add); else if (record(o) && Array.isArray(o.items) && !o.spec) o.items.forEach(add); else if (record(o)) docs.push(o); };
  if (typeof input !== 'string') add(input);
  else {
    const t = input.trim();
    if (!t) return { nodes: [], pods: [] };
    try { add(JSON.parse(t)); } catch {
      for (const [i, l] of t.split(/\r?\n/).entries()) {
        if (!l.trim()) continue;
        try { add(JSON.parse(l)); } catch { throw new Error(`line ${i + 1}: not JSON (give kubectl get nodes,pods -o json, or JSON lines)`); }
      }
    }
  }
  return { nodes: docs.filter(d => d.kind === 'Node'), pods: docs.filter(d => d.kind === 'Pod') };
}

// ---- versions --------------------------------------------------------------------------------------------------------
const VERSION = /^(\d+)\.(\d+)(?:\.(\d+))?/;
const vcmp = (a, b) => { const x = VERSION.exec(a).slice(1).map(v => +(v || 0)), y = VERSION.exec(b).slice(1).map(v => +(v || 0)); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1; return 0; };
// the DCGM version an image carries: nvcr.io/nvidia/cloud-native/dcgm:4.7.0-1-ubuntu22.04 → 4.7.0;
// nvcr.io/nvidia/k8s/dcgm-exporter:4.7.0-4.8.1-ubuntu22.04 → 4.7.0 (dcgm-exporter tags lead with DCGM's version)
export function dcgmOfImage(image) {
  if (typeof image !== 'string') return null;
  const at = image.split('@')[0], slash = at.lastIndexOf('/'), colon = at.lastIndexOf(':');
  if (colon <= slash || !/(^|\/)dcgm(-exporter)?$/i.test(at.slice(0, colon))) return null;
  const m = /^v?(\d+\.\d+\.\d+)/.exec(at.slice(colon + 1));
  return m ? m[1] : null;
}

// ---- nodes ----------------------------------------------------------------------------------------------------------
const intOf = v => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : null; };
// GPUs on a node: the device plugin's capacity, else GPU Feature Discovery's nvidia.com/gpu.count. A capacity of 0 is
// not "no GPUs": while the device plugin is paused (the GPU Operator pauses it with the rest of its operands for a
// driver upgrade) the kubelet keeps nvidia.com/gpu in capacity at 0, and a node whose GPUs are all MIG-partitioned
// under the mixed strategy advertises them as nvidia.com/mig-* instead. GFD's count is NVML's, so it still counts them.
function gpuCount(cap, labels) {
  const fromCapacity = intOf(cap['nvidia.com/gpu']), fromLabel = intOf(labels[LABELS.count]);
  return fromCapacity > 0 ? fromCapacity : fromLabel > 0 ? fromLabel : fromCapacity ?? fromLabel;
}
function gpuNode(n) {
  const labels = (n.metadata || {}).labels || {}, cap = (n.status || {}).capacity || {};
  const gpus = gpuCount(cap, labels);
  if (!(labels[LABELS.present] === 'true' || gpus > 0)) return null;
  return { name: (n.metadata || {}).name, labels, gpus, product: labels[LABELS.product] || null, unschedulable: !!(n.spec || {}).unschedulable };
}
// a GPU with NVLink, from the product name GPU Feature Discovery publishes: SXM and NVL parts, HGX boards, the Grace
// superchips, and the SXM-only names GFD gives without "SXM" (H100 80GB HBM3, H200, H800, B200, B300); PCIe parts are not
export const nvlinked = product => {
  const p = String(product || '');
  if (/PCIe/i.test(p)) return false;
  return /(SXM|NVL|HGX|\bG[BH]\d{3}\b|H100-80GB-HBM3|\bH200\b|\bH800\b|\bB[23]00\b)/i.test(p);
};

const ready = p => ((p.status || {}).conditions || []).some(c => c.type === 'Ready' && c.status === 'True');
const restarts = p => ((p.status || {}).containerStatuses || []).reduce((a, c) => a + (c.restartCount || 0), 0);
const isMonitor = (p, re) => re.test((p.metadata || {}).name || '') || ((p.spec || {}).containers || []).some(c => re.test(c.name || ''));

// ---- the report -----------------------------------------------------------------------------------------------------
// at: epoch seconds (for the DCGM 3.x removal date); monitor: what names NVSentinel's GPU health monitor pods
export function coverage({ nodes = [], pods = [] }, { at = Math.floor(Date.now() / 1000), monitor = MONITOR } = {}) {
  const removal = Date.parse(DCGM3_REMOVAL + 'T00:00:00Z') / 1000;
  const removed = at >= removal;
  const gpuNodes = nodes.map(gpuNode).filter(Boolean);
  const monitors = pods.filter(p => isMonitor(p, monitor));
  const podsGiven = pods.length > 0, monitorsSeen = monitors.length > 0;
  const labelled = gpuNodes.some(n => LABELS.dcgmVersion in n.labels);
  const findings = [], rows = [];
  for (const n of gpuNodes) {
    const add = (severity, id, message, action, source, evidence = {}) => findings.push({ severity, id, node: n.name, gpus: n.gpus, message, action, source, ...evidence });
    const before = findings.length;
    // the monitor's own gate
    const client = n.labels[LABELS.client];
    if (client !== undefined && client !== 'true') {
      const why = client === 'paused-for-driver-upgrade' ? 'a driver upgrade paused it' : client === 'paused-for-mig-change' ? 'a MIG change paused it' : client === 'false' ? 'it is set to false (NVSentinel\'s janitor does this during a GPU reset)' : `it is "${client}"`;
      add('critical', 'monitor-paused', `${LABELS.client}=${client}: NVSentinel's GPU health monitor and metadata collector do not run on this node because ${why}. Its ${n.gpus ?? '?'} GPU(s) have no NVSentinel fault detection.`,
        `If the upgrade, MIG change or reset has finished, set ${LABELS.client}=true (or remove the label) so the DaemonSet pods come back; if it is still in progress, expect it to clear on its own and check again.`, SOURCES.v128, { label: client });
    }
    // the monitor pods
    const mine = monitors.filter(p => (p.spec || {}).nodeName === n.name);
    if (podsGiven && monitorsSeen && (client === undefined || client === 'true')) {
      if (!mine.length) add('high', 'monitor-missing', `No NVSentinel GPU health monitor pod is scheduled on this node, so its ${n.gpus ?? '?'} GPU(s) have no NVSentinel fault detection.`,
        'Check the gpu-health-monitor DaemonSet\'s nodeSelector, tolerations and the node\'s taints (a quarantine taint the DaemonSet does not tolerate keeps it off).', SOURCES.v128);
      else if (!mine.some(p => (p.status || {}).phase === 'Running' && ready(p))) {
        const p = mine[0];
        add('high', 'monitor-not-ready', `NVSentinel's GPU health monitor on this node is ${(p.status || {}).phase || 'in an unknown phase'} and not Ready${restarts(p) ? ` (${restarts(p)} restart(s))` : ''}: it is not watching the GPUs.`,
          `Read the pod's logs (kubectl logs -n ${(p.metadata || {}).namespace || 'nvsentinel'} ${(p.metadata || {}).name}); a monitor that cannot reach DCGM stays unready.`, SOURCES.v128, { pod: `${(p.metadata || {}).namespace}/${(p.metadata || {}).name}` });
      }
    }
    // DCGM: the label NVSentinel writes, else the DCGM or dcgm-exporter image on the node
    const images = pods.filter(p => (p.spec || {}).nodeName === n.name).flatMap(p => ((p.spec || {}).containers || []).map(c => dcgmOfImage(c.image))).filter(Boolean);
    const fromImage = images.length ? images.sort(vcmp)[0] : null;
    const label = n.labels[LABELS.dcgmVersion];
    const major3 = label !== undefined ? /^3(\.|$)/.test(label) : fromImage !== null && fromImage.startsWith('3.');
    if (major3) {
      add(removed ? 'high' : 'warning', 'dcgm3', `This node runs DCGM 3.x (${label !== undefined ? `${LABELS.dcgmVersion}=${label}` : `image DCGM ${fromImage}`}). NVSentinel v1.31.0 deprecated the GPU health monitor's DCGM 3.x support for removal on ${DCGM3_REMOVAL}${removed ? ', which has passed' : ''}: an NVSentinel release without it detects no faults on this node.`,
        'Upgrade DCGM on this node to 4.x before upgrading NVSentinel to a release that drops DCGM 3.x (global.dcgm.mode in the NVSentinel chart).', SOURCES.v131, { dcgm: label ?? fromImage });
    }
    const dcgm = fromImage;
    if (dcgm && vcmp(dcgm, '4.7.0') >= 0 && nvlinked(n.product)) {
      add('warning', 'nvlink-ber-unwatched', `This node has NVLink GPUs (${n.product}) and DCGM ${dcgm}. DCGM 4.7.0 removed the NVLink BER health and diagnostic checks, and NVSentinel (v1.27.0 on) suppresses their codes by default, so NVLink bit-error degradation here is not raised as a fault.`,
        'Watch the NVLink error counters dcgm-exporter exports instead (gpu-health\'s link error-rate check reads DCGM_FI_DEV_NVLINK_CRC_FLIT_ERROR_COUNT_TOTAL), and make sure that field is in the exporter\'s collector list.', SOURCES.v127, { dcgm });
    }
    // the GPU Operator's own gates for DCGM and its exporter
    for (const k of [LABELS.dcgm, LABELS.exporter]) {
      const v = n.labels[k];
      if (v !== undefined && v !== 'true') add('warning', 'operand-paused', `${k}=${v}: the GPU Operator does not run ${k.endsWith('exporter') ? 'dcgm-exporter (no DCGM metrics for gpu-health or dashboards)' : 'its DCGM host engine (NVSentinel\'s monitor may have no DCGM to talk to)'} on this node.`,
        `If the driver upgrade or change that set it has finished, set ${k}=true.`, 'https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/index.html', { label: `${k}=${v}` });
    }
    if (labelled && label === undefined && !major3) add('note', 'no-dcgm-label', `This GPU node has no ${LABELS.dcgmVersion} label while others do: NVSentinel's metadata collector has not labelled it (not running here, or not finished).`,
      'Check that the metadata collector runs on this node; until it labels the node, a DCGM 3.x there is not visible.', SOURCES.v131);
    const mineF = findings.slice(before);
    const status = mineF.some(f => ['monitor-paused', 'monitor-missing', 'monitor-not-ready'].includes(f.id)) ? 'blind'
      : mineF.some(f => f.id === 'dcgm3') ? 'at-risk'
        : mineF.some(f => ['nvlink-ber-unwatched', 'operand-paused'].includes(f.id)) ? 'partial'
          : podsGiven && monitorsSeen ? 'watched' : 'unverified';
    rows.push({ node: n.name, gpus: n.gpus, product: n.product, status, client: client ?? null, dcgm: label ?? fromImage ?? null, monitor: mine.length ? mine.map(p => `${(p.metadata || {}).namespace}/${(p.metadata || {}).name}`) : null, cordoned: n.unschedulable });
  }
  if (podsGiven && !monitorsSeen && gpuNodes.length) findings.push({ severity: 'note', id: 'no-monitor-pods', node: null, gpus: null, message: `No pod matching ${monitor} among the ${pods.length} pod(s) given: per-node monitor checks were skipped.`,
    action: 'Give the NVSentinel namespace\'s pods too (kubectl get pods -A -o json), or name the monitor with --monitor REGEX.', source: SOURCES.v128 });
  findings.sort((a, b) => RANK[a.severity] - RANK[b.severity] || String(a.node).localeCompare(String(b.node)));
  const sum = st => rows.filter(r => st.includes(r.status)).reduce((a, r) => a + (r.gpus || 0), 0);
  const totalGpus = rows.reduce((a, r) => a + (r.gpus || 0), 0);
  const count = st => rows.filter(r => r.status === st).length;
  return {
    at, checks: { pods: podsGiven ? (monitorsSeen ? 'checked' : 'no-monitor-pods') : 'not-given', dcgmLabels: labelled, dcgm3Removal: DCGM3_REMOVAL, dcgm3Removed: removed },
    totals: { gpuNodes: rows.length, gpus: totalGpus, blind: count('blind'), atRisk: count('at-risk'), partial: count('partial'), watched: count('watched'), unverified: count('unverified'),
      blindGpus: sum(['blind']), blindShare: totalGpus ? Math.round(sum(['blind']) / totalGpus * 1000) / 1000 : null },
    nodes: rows.sort((a, b) => ['blind', 'at-risk', 'partial', 'unverified', 'watched'].indexOf(a.status) - ['blind', 'at-risk', 'partial', 'unverified', 'watched'].indexOf(b.status) || a.node.localeCompare(b.node)),
    findings,
  };
}
