// DRA pool status: what the Kubernetes control plane itself counts per DRA resource pool (ResourcePoolStatusRequest,
// KEP-5677), read across drivers and checked against what the fleet's own inventory sees on each node.
//
// Why: with Dynamic Resource Allocation a GPU is schedulable only if its driver publishes it in a ResourceSlice, and a
// pool is usable only when all of its slices are published. Since Kubernetes 1.36 (alpha, feature gate
// DRAResourcePoolStatus) a ResourcePoolStatusRequest asks kube-controller-manager to count, per pool: total, allocated,
// available and unavailable devices (unavailable from device taints since 1.37), with a validationError when the pool
// is incomplete, and partition and shareable-capacity summaries. The status is written once; to refresh it, the
// request is deleted and created again, and completed requests are deleted after an hour.
//
// The control plane's count says nothing about GPUs the driver never published: a GPU off the bus, a driver that
// started before a GPU came back, a node whose plugin crashed. The fleet's inventory (nvidia-smi, amd-smi, the device
// exporters fleetops imports) does see them. This reads `kubectl get resourcepoolstatusrequests -o json` and, with a
// store, the latest inventory per node; it reports findings worst first with one action each, the capacity per driver
// and node, and writes ResourcePoolStatusRequest manifests for the drivers it was given or found. It applies nothing.
//
// Source: https://www.kubernetes.dev/resources/keps/5677/ (API resource.k8s.io/v1alpha3, fields, conditions, TTLs) and
// https://kubernetes.io/docs/concepts/resource-management/dynamic-resource-allocation/dra-observability/.
export const KEP = 'https://www.kubernetes.dev/resources/keps/5677/';
export const API_VERSION = 'resource.k8s.io/v1alpha3';
export const KIND = 'ResourcePoolStatusRequest';
export const MAX_LIMIT = 1000;
export const DEFAULTS = { maxAgeS: 3600 };

const RANK = { critical: 0, high: 1, warning: 2, note: 3 };
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const int = v => (Number.isFinite(Number(v)) && v !== null && v !== '' && v !== true ? Math.trunc(Number(v)) : null);
const epoch = v => { if (v == null) return null; const t = Date.parse(String(v)); return Number.isFinite(t) ? Math.floor(t / 1000) : null; };
const safeQuery = (store, kind, opts) => { try { return store.query(kind, opts); } catch { return []; } };
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// the vendor whose GPUs a driver publishes, matched to the inventory's vendor
const VENDORS = [[/(^|\.)nvidia\.com$/, 'nvidia'], [/(^|\.)amd\.com$/, 'amd'], [/(^|\.)intel\.com$/, 'intel'], [/(^|\.)google\.com$/, 'google']];
export const vendorOf = driver => { const v = VENDORS.find(([re]) => re.test(String(driver || ''))); return v ? v[1] : null; };

// ---- input ----

// kubectl get … -o json (a List, one object, several, or JSON lines) → the ResourcePoolStatusRequests in it, and the
// drivers of any ResourceSlices given beside them
export function poolObjects(input, file = 'input') {
  const docs = [];
  const add = o => { if (Array.isArray(o)) o.forEach(add); else if (record(o) && Array.isArray(o.items) && !o.spec) o.items.forEach(add); else if (record(o)) docs.push(o); };
  const t = String(input).trim();
  if (!t) throw new Error(`${file}: empty`);
  try { add(JSON.parse(t)); } catch {
    for (const [i, l] of t.split(/\r?\n/).entries()) if (l.trim()) { try { add(JSON.parse(l)); } catch { throw new Error(`${file}: not JSON (line ${i + 1}); give kubectl get … -o json`); } }
  }
  return {
    requests: docs.filter(d => d.kind === KIND),
    sliceDrivers: [...new Set(docs.filter(d => d.kind === 'ResourceSlice' && record(d.spec) && typeof d.spec.driver === 'string').map(d => d.spec.driver))],
  };
}

// one request → its spec, state and pools, as plain numbers
export function readRequest(r) {
  const m = record(r.metadata) ? r.metadata : {}, spec = record(r.spec) ? r.spec : {}, st = record(r.status) ? r.status : {};
  const conds = Array.isArray(st.conditions) ? st.conditions.filter(record) : [];
  const cond = type => conds.find(c => c.type === type && String(c.status ?? 'True') === 'True');
  const failed = cond('Failed'), complete = cond('Complete');
  const pools = (Array.isArray(st.pools) ? st.pools : []).filter(record).map(p => readPool(p, spec.driver));
  return {
    name: typeof m.name === 'string' ? m.name : '(unnamed)', created: epoch(m.creationTimestamp),
    driver: typeof spec.driver === 'string' ? spec.driver : null, poolName: typeof spec.poolName === 'string' && spec.poolName ? spec.poolName : null,
    limit: int(spec.limit) ?? 100,
    state: failed ? 'failed' : complete ? 'complete' : 'pending',
    reason: (failed || complete || conds.find(c => c.type === 'WaitingForPools') || {}).reason ?? null,
    message: (failed || {}).message ?? null,
    poolCount: int(st.poolCount), pools,
  };
}

function readPool(p, driver) {
  const shareable = record(p.shareableSummary) ? p.shareableSummary : null;
  return {
    driver: typeof p.driver === 'string' ? p.driver : driver, pool: typeof p.poolName === 'string' ? p.poolName : '(unnamed)',
    node: typeof p.nodeName === 'string' && p.nodeName ? p.nodeName : null, generation: int(p.generation), slices: int(p.resourceSliceCount),
    total: int(p.totalDevices), allocated: int(p.allocatedDevices), available: int(p.availableDevices), unavailable: int(p.unavailableDevices),
    validationError: typeof p.validationError === 'string' && p.validationError ? p.validationError : null,
    partitions: (Array.isArray(p.partitionSummary) ? p.partitionSummary : []).filter(record).map(x => ({ attribute: x.attribute ?? null, type: x.type ?? null, total: int(x.total), allocatable: int(x.allocatable) })),
    shareable: shareable ? {
      fullyAvailable: int(shareable.fullyAvailableDevices), partiallyAvailable: int(shareable.partiallyAvailableDevices),
      capacity: (Array.isArray(shareable.capacity) ? shareable.capacity : []).filter(record).map(c => ({ name: c.name ?? null, total: c.total ?? null, consumed: c.consumed ?? null, available: c.available ?? null })),
    } : null,
  };
}

// ---- the inventory (the store) ----

// node → { vendor, gpus } from the newest inventory record per node
export function inventoryByNode(store) {
  const latest = new Map();
  for (const r of safeQuery(store, 'inventory', {})) {
    if (!r || typeof r.node !== 'string') continue;
    const p = latest.get(r.node);
    if (!p || (r.t ?? 0) >= (p.t ?? 0)) latest.set(r.node, r);
  }
  const out = new Map();
  for (const [node, r] of latest) {
    if (r.kind && r.kind !== 'gpu' && r.kind !== 'accelerator') continue;
    const gpus = Array.isArray(r.gpus) && r.gpus.length ? r.gpus.length : int(r.devices);
    if (gpus > 0) out.set(node, { vendor: r.vendor ? String(r.vendor).toLowerCase() : null, gpus, source: r.source ?? null, t: r.t ?? null });
  }
  return out;
}

// ---- the report ----

export function poolStatus({ requests }, { inventory = null, at, maxAgeS = DEFAULTS.maxAgeS } = {}) {
  const read = requests.map(readRequest);
  if (!read.length) throw new Error(`no ${KIND} in the input: give kubectl get resourcepoolstatusrequests -o json`);
  const ref = Number.isFinite(at) ? at : Math.max(...read.map(r => r.created ?? -Infinity), 0) || Math.floor(Date.now() / 1000);
  const findings = [];
  const add = (severity, id, subject, message, action, extra = {}) => findings.push({ severity, id, subject, message, action, ...extra });

  // the newest request per (driver, poolName) answers for it; older ones are superseded
  const newest = new Map(), superseded = [];
  for (const r of read) {
    const k = `${r.driver}|${r.poolName ?? ''}`, p = newest.get(k);
    if (!p || (r.created ?? -Infinity) > (p.created ?? -Infinity)) { if (p) superseded.push(p.name); newest.set(k, r); } else superseded.push(r.name);
  }
  const used = [...newest.values()].sort((a, b) => String(a.driver).localeCompare(String(b.driver)) || a.name.localeCompare(b.name));

  for (const r of used) {
    const what = `${r.name} (${r.driver ?? 'no driver'}${r.poolName ? `, pool ${r.poolName}` : ''})`;
    if (!r.driver) add('warning', 'request-invalid', r.name, `${r.name} has no spec.driver: the controller cannot answer it.`, 'Delete it and create one per driver (see --emit).');
    if (r.state === 'failed') add('high', 'request-failed', r.name, `${what}: the controller could not count the pools (${r.reason ?? 'Failed'}${r.message ? `: ${r.message}` : ''}). Nothing here covers this driver.`, 'Check the driver name and kube-controller-manager\'s log, then delete and recreate the request.');
    else if (r.state === 'pending') add('note', 'request-pending', r.name, `${what}: no status yet${r.reason ? ` (${r.reason})` : ''}. The controller writes it once, after every pool is complete or its retries run out.`, `Wait for it: kubectl wait --for=condition=Complete resourcepoolstatusrequest/${r.name} --timeout=30s, then read it again.`);
    if (r.created !== null && ref - r.created > maxAgeS) add('note', 'stale-snapshot', r.name, `${what} was created ${Math.round((ref - r.created) / 60)} min before the report time: its counts are a snapshot from then, written once and never updated.`, 'Delete and recreate it for current counts (completed requests are deleted after an hour anyway).', { ageS: ref - r.created });
    if (r.state === 'complete' && r.poolCount !== null && r.poolCount > r.pools.length) add('warning', 'truncated', r.name, `${what} lists ${r.pools.length} of ${r.poolCount} pools: spec.limit ${r.limit} cut the rest, so the totals undercount this driver.`, `Recreate it with spec.limit ${Math.min(MAX_LIMIT, r.poolCount)}${r.poolCount > MAX_LIMIT ? ` (the maximum; split by spec.poolName beyond ${MAX_LIMIT} pools)` : ''}.`);
  }

  const complete = used.filter(r => r.state === 'complete');
  const pools = complete.flatMap(r => r.pools.map(p => ({ ...p, request: r.name })));
  for (const p of pools) {
    const where = `${p.driver}/${p.pool}${p.node && p.node !== p.pool ? ` (node ${p.node})` : ''}`;
    if (p.validationError) add('high', 'pool-incomplete', where, `${where}: ${p.validationError}. The scheduler sees only the slices published so far${p.slices !== null ? ` (${p.slices})` : ''}: devices in the rest cannot be allocated, and its counts here are partial.`, 'Check the driver\'s kubelet plugin on this node (restarts, errors publishing ResourceSlices); recreate the request once it settles.', { driver: p.driver, pool: p.pool, node: p.node });
    if (p.unavailable > 0) {
      const all = p.total !== null && p.unavailable >= p.total;
      add(all ? 'high' : 'warning', 'devices-unavailable', where, `${where}: ${all ? 'every device' : `${plural(p.unavailable, 'device')} of ${p.total ?? '?'}`} unavailable (tainted, so the scheduler keeps new claims off ${all ? 'them' : p.unavailable === 1 ? 'it' : 'them'}).`, 'Run fleetops dra-health on the same cluster for which taint and why; clear taints a repaired GPU still carries.', { driver: p.driver, pool: p.pool, node: p.node, unavailable: p.unavailable, total: p.total });
    }
  }

  // the inventory: GPUs a node has that its driver's pools do not publish
  const inv = inventory ? inventoryByNode(inventory) : null;
  const missing = [], unpooled = [];
  if (inv) {
    const coveredDrivers = complete.filter(r => !r.poolName && !(r.poolCount !== null && r.poolCount > r.pools.length)).map(r => r.driver);
    for (const [node, n] of [...inv].sort(([a], [b]) => a.localeCompare(b))) {
      const vdrivers = [...new Set(pools.map(p => p.driver))].filter(d => vendorOf(d) === n.vendor);
      const mine = pools.filter(p => p.node === node && vendorOf(p.driver) === n.vendor);
      if (!mine.length) {
        if (coveredDrivers.some(d => vendorOf(d) === n.vendor)) unpooled.push({ node, vendor: n.vendor, gpus: n.gpus });
        continue;
      }
      const published = mine.reduce((s, p) => s + (p.total ?? 0), 0);
      if (published < n.gpus && !mine.some(p => p.validationError)) {
        missing.push({ node, vendor: n.vendor, gpus: n.gpus, published, drivers: vdrivers });
        add('high', 'devices-missing', node, `${node}: the inventory (${n.source ?? 'store'}) sees ${n.gpus} ${n.vendor} GPU(s), its DRA pools publish ${published} device(s). ${n.gpus - published} GPU(s) cannot be claimed through DRA: a GPU the driver dropped (off the bus, failed to initialise) or a plugin that started before it came back.`, 'Look for the GPU in the node\'s kernel log and gpu-health; once it is healthy, restart the DRA driver\'s kubelet plugin on the node so it publishes it again.', { node, gpus: n.gpus, published });
      }
    }
    if (unpooled.length) add('note', 'node-without-pool', unpooled.map(u => u.node).join(', '), `${plural(unpooled.length, 'node')} with GPUs in the inventory ${unpooled.length === 1 ? 'is' : 'are'} in no pool of their vendor's DRA driver: ${unpooled.map(u => `${u.node} (${u.gpus} ${u.vendor})`).join(', ')}. Fine if ${unpooled.length === 1 ? 'it uses' : 'they use'} the device plugin, or ${unpooled.length === 1 ? 'is' : 'are'} not in this cluster.`, 'If these nodes should serve DRA claims, check that the driver\'s kubelet plugin runs there.', { nodes: unpooled });
  }

  // capacity per driver, and per node
  const drivers = [...new Set(pools.map(p => p.driver))].sort().map(driver => {
    const ps = pools.filter(p => p.driver === driver);
    const sum = k => ps.reduce((s, p) => s + (p[k] ?? 0), 0);
    const parts = new Map();
    for (const p of ps) for (const x of p.partitions) {
      const k = `${x.attribute}|${x.type}`, c = parts.get(k) || { attribute: x.attribute, type: x.type, total: 0, allocatable: 0 };
      c.total += x.total ?? 0; c.allocatable += x.allocatable ?? 0; parts.set(k, c);
    }
    const sh = ps.filter(p => p.shareable);
    return { driver, vendor: vendorOf(driver), pools: ps.length, nodes: new Set(ps.map(p => p.node).filter(Boolean)).size, total: sum('total'), allocated: sum('allocated'), available: sum('available'), unavailable: sum('unavailable'),
      incomplete: ps.filter(p => p.validationError).length, partitions: [...parts.values()],
      shareable: sh.length ? { fullyAvailable: sh.reduce((s, p) => s + (p.shareable.fullyAvailable ?? 0), 0), partiallyAvailable: sh.reduce((s, p) => s + (p.shareable.partiallyAvailable ?? 0), 0) } : null };
  });

  findings.sort((a, b) => RANK[a.severity] - RANK[b.severity] || a.id.localeCompare(b.id) || a.subject.localeCompare(b.subject));
  const counts = { critical: 0, high: 0, warning: 0, note: 0 };
  for (const f of findings) counts[f.severity]++;
  return {
    kind: 'fleetops.dra-pools', version: 1, at: ref, verdict: counts.critical || counts.high ? 'action-needed' : counts.warning ? 'warnings' : 'ok', counts,
    requests: used.map(({ pools: ps, ...r }) => ({ ...r, pools: ps.length })), superseded,
    drivers, pools, findings,
    checks: { inventory: inv ? 'checked' : 'not checked', nodesInInventory: inv ? inv.size : null, missing, unpooled },
    scope: `What the control plane counted when each request was answered (${KEP}); alpha API, feature gate DRAResourcePoolStatus. It does not say which device is tainted or why (fleetops dra-health does) and is only as fresh as the newest request.`,
  };
}

// ---- manifests ----

const dns = s => String(s).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50) || 'driver';
export function requestManifests(drivers, { limit = MAX_LIMIT, prefix = 'aiinfra-pools' } = {}) {
  const list = [...new Set(drivers.filter(Boolean))].sort();
  if (!list.length) throw new Error('no driver to write a request for: give --driver NAME[,NAME…] or ResourceSlices in the input');
  const head = [
    `# ${KIND}s, one per DRA driver (${KEP}). Needs Kubernetes 1.36+ with the DRAResourcePoolStatus feature gate on`,
    '# kube-apiserver and kube-controller-manager, and RBAC to create and get resourcepoolstatusrequests.',
    '# The status is written once: delete and recreate a request for fresh counts. Completed requests are deleted after an hour.',
    '#   kubectl apply -f THIS_FILE',
    ...list.map(d => `#   kubectl wait --for=condition=Complete resourcepoolstatusrequest/${prefix}-${dns(d)} --timeout=30s`),
    '#   kubectl get resourcepoolstatusrequests -o json > pools.json && fleetops dra-pools pools.json',
  ];
  const docs = list.map(d => [
    `apiVersion: ${API_VERSION}`, `kind: ${KIND}`, 'metadata:', `  name: ${prefix}-${dns(d)}`, '  labels:', '    app.kubernetes.io/managed-by: aiinfra-fleetops',
    'spec:', `  driver: ${JSON.stringify(d)}`, `  limit: ${limit}`,
  ].join('\n'));
  return `${head.join('\n')}\n${docs.map(d => `---\n${d}`).join('\n')}\n`;
}
