// Cold starts: how long a new replica takes to serve at each site, by how its weights get there, and the cheapest
// way to keep each site able to add a replica within a target time.
//
// Time to ready = node ready + image pull + weights to the node + weights into HBM + engine start (profiling, CUDA
// graph capture, compilation). The ways of being ready, from cheapest standing cost to fastest:
//   cold        weights from the object store (streamed straight into HBM when the loader streams, else downloaded
//               then loaded), on a node that has to come up;
//   peer        weights from a replica already running at the site, over the site fabric;
//   prestaged   weights on the node's local NVMe (needs the node to persist: on-prem, or a cloud node kept up);
//   warm-node   a node kept up with the image pulled and the weights in host memory; the engine starts on demand;
//   sleeping    an engine kept asleep (vLLM sleep mode, level 1: weights in host memory, GPUs held), woken on demand;
//   hot         a standby replica, serving at once.
// Standing cost per month for `standby` replicas' worth: storage for prestaged weights, node-hours for warm nodes
// (cloud; an on-prem node is paid for already, and a warm node's GPUs stay free for other work), replica-hours for
// sleeping and hot replicas at gpu_hour (for on-prem, the amortized cost of GPUs held idle).

const HOURS_PER_MONTH = 730;
export const OPTIONS = ['cold', 'peer', 'prestaged', 'warm-node', 'sleeping', 'hot'];

export const SITE_DEFAULTS = {
  kind: 'cloud', gpus: 1, gpuHour: 0, nodeReadyS: 180, imageGb: 12, imageCached: false, registryGbps: 1, objectStoreGbps: 2, peerGbps: 0,
  nvmeGbps: 6, pcieGbps: 25, streaming: true, initS: 60, wakeS: 3, storagePerGbMonth: 0.08,
};

// What each site field may hold. A value the plan can't read used to flow straight into the arithmetic: a quoted
// "240" concatenated into the stage sum (ready in "–"), image_cached: "false" or no read as true, kind: on-prem was
// labelled on-prem but planned as a cloud site, and a 0 bandwidth or 0 GPUs made a stage take forever, all exit 0.
// Bounds: bandwidths divide (more than 0); peer_gbps 0 is the documented "no peer path"; gpus is a count of GPUs.
const POSITIVE = ['registryGbps', 'objectStoreGbps', 'nvmeGbps', 'pcieGbps'];
const NON_NEGATIVE = ['gpuHour', 'nodeReadyS', 'imageGb', 'peerGbps', 'initS', 'wakeS', 'storagePerGbMonth'];
const BOOLEAN = ['imageCached', 'streaming'];
const KINDS = ['onprem', 'cloud'];
// YAML 1.1 spells booleans these ways too; the YAML reader here only turns true/false into booleans
const WORDS = { true: true, yes: true, on: true, false: false, no: false, off: false };
const snake = k => k.replace(/[A-Z]/g, c => '_' + c.toLowerCase());

// a site as read from --sites (camelCased keys) → the same site with every known field checked and typed. A field left
// out, blank or null takes its default (as a left-out field always did); one it can't read is a UsageError naming it.
export function readSite(site, fail = msg => { throw new Error(msg); }) {
  const out = Object.assign({}, site), where = `site ${site.name}`;
  const blank = v => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
  for (const k of Object.keys(out)) if (blank(out[k]) && k !== 'name') delete out[k];
  const number = k => {
    const v = out[k];
    const n = typeof v === 'number' ? v : typeof v === 'string' && /^\s*[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?\s*$/i.test(v) ? Number(v) : NaN;
    if (!Number.isFinite(n)) fail(`${where}: ${snake(k)} takes a number (got ${JSON.stringify(v)})`);
    return n;
  };
  for (const k of [...POSITIVE, ...NON_NEGATIVE]) {
    if (!(k in out)) continue;
    const n = number(k);
    if (POSITIVE.includes(k) ? !(n > 0) : !(n >= 0)) fail(`${where}: ${snake(k)} must be ${POSITIVE.includes(k) ? 'more than 0' : '0 or more'} (got ${n})`);
    out[k] = n;
  }
  if ('gpus' in out) {
    const n = number('gpus');
    if (!Number.isInteger(n) || n < 1) fail(`${where}: gpus is the GPUs per replica, a whole number of 1 or more (got ${n})`);
    out.gpus = n;
  }
  for (const k of BOOLEAN) {
    if (!(k in out)) continue;
    const v = out[k], w = typeof v === 'string' ? WORDS[v.trim().toLowerCase()] : undefined;
    if (typeof v !== 'boolean' && w === undefined) fail(`${where}: ${snake(k)} takes true or false (got ${JSON.stringify(v)})`);
    out[k] = typeof v === 'boolean' ? v : w;
  }
  if ('kind' in out) {
    if (!KINDS.includes(out.kind)) fail(`${where}: kind takes ${KINDS.join(' or ')} (got ${JSON.stringify(out.kind)})`);
  }
  return out;
}

// seconds for each stage of one option at one site (GB/s and GB; weights in bytes)
export function stages(site, option, weightBytes) {
  const s = Object.assign({}, SITE_DEFAULTS, site), W = weightBytes / 1e9;
  const pcie = s.pcieGbps * s.gpus, onprem = s.kind === 'onprem';
  const node = onprem ? 0 : s.nodeReadyS, image = s.imageCached || onprem ? 0 : s.imageGb / s.registryGbps;
  const fromHost = W / pcie, fromNvme = W / Math.min(s.nvmeGbps, pcie);
  switch (option) {
    case 'cold': {
      const fetch = s.streaming ? Math.max(W / s.objectStoreGbps, fromHost) : W / s.objectStoreGbps;
      return { node, image, weights: fetch, load: s.streaming ? 0 : fromNvme, init: s.initS };
    }
    case 'peer':
      if (!(s.peerGbps > 0)) return null;
      return { node, image, weights: Math.max(W / s.peerGbps, fromHost), load: 0, init: s.initS };
    case 'prestaged': return { node: 0, image: 0, weights: 0, load: fromNvme, init: s.initS };
    case 'warm-node': return { node: 0, image: 0, weights: 0, load: fromHost, init: s.initS };
    case 'sleeping': return { node: 0, image: 0, weights: 0, load: fromHost, init: s.wakeS };
    case 'hot': return { node: 0, image: 0, weights: 0, load: 0, init: 0 };
    default: throw new Error(`unknown option ${option}`);
  }
}

// standing cost per month of keeping `standby` replicas' worth ready this way
export function standingCost(site, option, weightBytes, standby = 1) {
  const s = Object.assign({}, SITE_DEFAULTS, site), replicaHour = s.gpuHour * s.gpus, onprem = s.kind === 'onprem';
  switch (option) {
    case 'cold': case 'peer': return 0;
    // the weights on each standby node's NVMe; a cloud node must stay up to keep its local disk
    case 'prestaged': return standby * (weightBytes / 1e9 * s.storagePerGbMonth + (onprem ? 0 : replicaHour * HOURS_PER_MONTH));
    case 'warm-node': return onprem ? 0 : standby * replicaHour * HOURS_PER_MONTH;
    case 'sleeping': case 'hot': return standby * replicaHour * HOURS_PER_MONTH;
    default: throw new Error(`unknown option ${option}`);
  }
}

export function plan({ sites, weightBytes, readyWithinS, standby = 1 }) {
  return sites.map(site => {
    const rows = OPTIONS.map(opt => {
      const st = stages(site, opt, weightBytes);
      if (!st) return null;
      const ready = Object.values(st).reduce((a, b) => a + b, 0);
      return { option: opt, stages: st, readyS: ready, costPerMonth: standingCost(site, opt, weightBytes, standby), meets: ready <= readyWithinS };
    }).filter(Boolean);
    const ok = rows.filter(r => r.meets).sort((a, b) => a.costPerMonth - b.costPerMonth || a.readyS - b.readyS);
    const pick = ok[0] || null;
    const slowest = rows.find(r => r.option === 'cold');
    const big = slowest ? Object.entries(slowest.stages).sort((a, b) => b[1] - a[1])[0] : null;
    return { site: site.name, kind: site.kind || SITE_DEFAULTS.kind, rows, pick, coldBottleneck: big ? { stage: big[0], s: big[1] } : null };
  });
}
