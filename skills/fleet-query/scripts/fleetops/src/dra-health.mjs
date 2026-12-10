// DRA device health: what Kubernetes itself says about each GPU (the taints DRA drivers publish on devices, the
// DeviceTaintRules people and controllers write, the health the kubelet reports in each pod's
// allocatedResourcesStatus, the conditions in a claim's status.devices) against what the fleet's evidence says
// (gpu-health's states, NVSentinel's open faults, fatal XIDs in the logs, DCGM's fault codes).
//
// Why: since Kubernetes 1.36 the kubelet reports device health in pod status by default (ResourceHealthStatus, Beta),
// and in 1.37 device taints, tolerations and DeviceTaintRule are stable: the scheduler keeps new claims off a tainted
// device and the eviction controller evicts pods from a NoExecute one. That only works when the taints agree with the
// fleet's evidence. The NVIDIA DRA driver taints a GPU on a fatal XID (gpu.nvidia.com/xid, NoSchedule) or when it is
// lost (gpu.nvidia.com/gpu-lost), but never evicts (it never uses NoExecute) and never clears a taint until its
// kubelet plugin restarts. A GPU gpu-health has quarantined, or NVSentinel has an open fault on, has no taint at all
// unless someone writes a DeviceTaintRule. So the two views drift: pods keep running on devices Kubernetes calls
// Unhealthy, GPUs stay tainted after they were fixed, and faulty GPUs stay open to new claims.
//
// This reads `kubectl get resourceslices,resourceclaims,devicetaintrules,pods -A -o json` (and, with a store, the
// fleet's evidence by GPU UUID, PCI address or node/index), reports findings worst first with one action each, and
// writes DeviceTaintRule manifests for the faulty GPUs nothing taints, with effect None (the upstream dry run). It
// applies nothing.
import * as Dra from './adapters/dra.mjs';
import { identityIndex } from './impact.mjs';
import { clears } from './adapters/nvsentinel.mjs';
import { normPci, DEVICE_CLASSES } from './adapters/logs.mjs';
import { toEpoch } from './adapters/time.mjs';

const RANK = { critical: 0, high: 1, warning: 2, note: 3 };
const HARD_STATES = new Set(['quarantined', 'remediate', 'diagnose', 'rma']);
export const NVIDIA_TAINTS = { xid: 'gpu.nvidia.com/xid', lost: 'gpu.nvidia.com/gpu-lost', unmonitored: 'gpu.nvidia.com/unmonitored' };
export const RULE_KEY = 'aiinfra.dev/unhealthy';
const HEALTH_RANK = { Unhealthy: 0, Unknown: 1, Healthy: 2 };
const blocking = t => t.effect === 'NoSchedule' || t.effect === 'NoExecute';
export const taintText = t => `${t.key}${t.value != null ? '=' + t.value : ''}:${t.effect}${t.rule ? ` (rule ${t.rule})` : ''}`;
const safeQuery = (store, kind, opts) => { try { return store.query(kind, opts); } catch { return []; } };
const uniq = a => [...new Set(a)];
const devName = d => `${d.node || d.pool}/${d.name}`;

// ---- what Kubernetes says ----

// The newest time anywhere in the objects: the moment the snapshot describes, when --at is not given.
function newestTime(objs) {
  let t = -Infinity;
  const see = v => { const x = toEpoch(v); if (Number.isFinite(x) && x > t) t = x; };
  const walk = (o, depth = 0) => {
    if (!o || typeof o !== 'object' || depth > 12) return;
    for (const [k, v] of Object.entries(o)) {
      if (typeof v === 'string' && /(Timestamp|Time|timeAdded|startedAt)$/.test(k)) see(v);
      else if (v && typeof v === 'object') walk(v, depth + 1);
    }
  };
  for (const k of ['slices', 'claims', 'pods', 'rules']) for (const o of objs[k] || []) walk(o);
  return Number.isFinite(t) ? t : null;
}

const resultsOf = c => (((c.status || {}).allocation || {}).devices || {}).results || [];

// A pod's allocatedResourcesStatus resourceID → the device it names. Kubernetes' DRA form is driver/pool/device; the
// NVIDIA driver writes k8s.gpu.nvidia.com/claim=<claim uid>-<device>. Else, when the status entry names a claim and
// request (claim:<name>/<request>) whose allocation holds one device, that device. Otherwise unresolved.
function resolveResource(id, entryName, ctx) {
  const s = String(id || '');
  const direct = s.match(/^([^/]+)\/([^/]+)\/([^/]+)$/);
  if (direct && ctx.devices.has(s)) return { key: s, claim: ctx.claimOfKey.get(s) };
  const nv = s.match(/claim=([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})-(.+)$/);
  if (nv) {
    const c = ctx.claimByUid.get(nv[1]);
    const r = c && resultsOf(c).find(x => x.device === nv[2]);
    if (r) return { key: `${r.driver}/${r.pool}/${r.device}`, claim: c };
    return { key: null, claim: c };
  }
  const named = String(entryName || '').match(/^claim:([^/]+)\/(.+)$/);
  if (named) {
    const c = ctx.podClaim(named[1]);
    const rs = c ? resultsOf(c).filter(x => x.request === named[2] || String(x.request).startsWith(named[2] + '/')) : [];
    if (rs.length === 1) return { key: `${rs[0].driver}/${rs[0].pool}/${rs[0].device}`, claim: c };
    return { key: null, claim: c };
  }
  return { key: null, claim: null };
}

// Who holds each device: the pods an allocated claim is reserved for, with the claim's tolerations for that request.
function holdersOf(objs) {
  const pods = new Map(objs.pods.map(p => [`${p.metadata.namespace}/${p.metadata.name}`, p]));
  const out = new Map(), add = (k, h) => { if (!out.has(k)) out.set(k, []); out.get(k).push(h); };
  for (const c of objs.claims) {
    const tols = Dra.claimTolerations(c), ns = c.metadata.namespace;
    for (const r of resultsOf(c)) {
      const key = `${r.driver}/${r.pool}/${r.device}`;
      const tolerations = r.tolerations || tols.get(r.request) || tols.get(String(r.request).split('/')[0]) || [];
      const refs = ((c.status || {}).reservedFor || []).filter(x => (x.resource || 'pods') === 'pods');
      for (const ref of refs) {
        const p = pods.get(`${ns}/${ref.name}`), owner = ((((p || {}).metadata || {}).ownerReferences) || [])[0] || {};
        add(key, { pod: ref.name, namespace: ns, claim: c.metadata.name, request: r.request, phase: p ? ((p.status || {}).phase || 'Unknown') : 'NotListed',
          batch: owner.kind === 'Job' || /^(batch|training)$/.test(((((p || {}).metadata || {}).labels) || {})['gpu-health.aiinfra/class'] || ''), tolerations });
      }
      if (!refs.length) add(key, { pod: null, namespace: ns, claim: c.metadata.name, request: r.request, phase: 'Unreserved', tolerations });
    }
  }
  return out;
}

// The health the kubelet reports per device (worst across the pods that hold it), and what it could not place.
function healthOf(objs, devices) {
  const claimByUid = new Map(objs.claims.filter(c => c.metadata.uid).map(c => [c.metadata.uid, c]));
  const claimByName = new Map(objs.claims.map(c => [`${c.metadata.namespace}/${c.metadata.name}`, c]));
  const claimOfKey = new Map();
  for (const c of objs.claims) for (const r of resultsOf(c)) claimOfKey.set(`${r.driver}/${r.pool}/${r.device}`, c);
  const byKey = new Map(), unresolved = [];
  for (const p of objs.pods) {
    const ns = p.metadata.namespace, st = p.status || {};
    const refName = new Map((st.resourceClaimStatuses || []).map(x => [x.name, x.resourceClaimName]));
    const ctx = { devices, claimByUid, claimOfKey, podClaim: n => claimByName.get(`${ns}/${refName.get(n) || n}`) };
    for (const cs of [...(st.initContainerStatuses || []), ...(st.containerStatuses || [])]) for (const a of cs.allocatedResourcesStatus || []) for (const r of a.resources || []) {
      const health = r.health || 'Unknown', where = resolveResource(r.resourceID, a.name, ctx);
      const h = { pod: p.metadata.name, namespace: ns, phase: st.phase || 'Unknown', container: cs.name, health, message: r.message || undefined, resourceID: r.resourceID, claim: where.claim ? where.claim.metadata.name : undefined };
      for (const k of Object.keys(h)) if (h[k] === undefined) delete h[k];
      if (!where.key) { unresolved.push(h); continue; }
      const prev = byKey.get(where.key);
      if (!prev) byKey.set(where.key, { health, reports: [h] });
      else { prev.reports.push(h); if (HEALTH_RANK[health] < HEALTH_RANK[prev.health]) prev.health = health; }
    }
  }
  return { byKey, unresolved };
}

// Conditions a claim's status.devices reports per device (stable in 1.37): the ones that say something is wrong.
function deviceConditions(objs) {
  const out = new Map();
  for (const c of objs.claims) for (const d of ((c.status || {}).devices || [])) {
    const bad = (d.conditions || []).filter(x => (/^(ready|healthy|available)$/i.test(x.type) && x.status === 'False') || (/unhealthy|fail|error|fault|degraded/i.test(x.type) && x.status === 'True'));
    if (bad.length) out.set(`${d.driver}/${d.pool}/${d.device}`, { claim: c.metadata.name, namespace: c.metadata.namespace, conditions: bad.map(x => ({ type: x.type, status: x.status, reason: x.reason, message: x.message })) });
  }
  return out;
}

// ---- what the fleet says (the store) ----

// Evidence that a GPU is faulty, by the GPU's store key (node/index), UUID or node|PCI: gpu-health's latest state when
// it is out of service, NVSentinel faults no later healthy event cleared and NVSentinel has not marked remediated,
// hard device-class logs (fatal XIDs, a GPU off the bus) and DCGM fault codes. A log or fault older than gpu-health's
// latest return to service on that GPU no longer counts.
export function storeEvidence(store, { from }) {
  const idx = identityIndex(store, {});
  const keyOf = l => {
    if (l.gpu != null && l.node) return `${l.node}/${l.gpu}`;
    if (l.gpuUuid) { const u = idx.byUuid.get(l.gpuUuid); if (u) return `${u.node}/${u.gpu}`; }
    if (l.pci && l.node) { const p = normPci(l.pci); for (const [k, g] of idx.byPci) { const [n, pci] = k.split('|'); if (n === l.node && normPci(pci) === p) return `${n}/${g}`; } }
    return null;
  };
  const ev = new Map(), add = (k, e) => { if (!k) return; if (!ev.has(k)) ev.set(k, []); ev.get(k).push(e); };
  const anchors = l => [keyOf(l), l.gpuUuid ? `uuid:${l.gpuUuid}` : null, l.pci && l.node ? `pci:${l.node}|${normPci(l.pci)}` : null].filter(Boolean);
  // gpu-health: the latest state of each GPU
  const health = new Map();
  for (const h of safeQuery(store, 'health', {})) { const k = h.key || `${h.node}/${h.gpu}`; const p = health.get(k); if (!p || p.t <= h.t) health.set(k, h); }
  const released = new Map();
  for (const [k, h] of health) {
    if (HARD_STATES.has(h.to)) add(k, { kind: 'gpu-health', detail: h.to, t: h.t, why: h.why });
    else released.set(k, h.t);
  }
  const fresh = (k, t) => !(released.has(k) && released.get(k) >= t);
  // NVSentinel: open faults only
  const open = new Map();
  for (const l of safeQuery(store, 'log', { where: x => x.source === 'nvsentinel' }).sort((a, b) => a.t - b.t)) {
    const n = l.nvsentinel || { check: String(l.check || l.code), codes: [], ids: [], any: false };
    const faults = open.get(l.node) || new Map(); open.set(l.node, faults);
    if (l.healthy || l.severity === 'info') { for (const [k, x] of faults) if (clears(n, x.f)) faults.delete(k); continue; }
    for (const code of n.codes.length ? n.codes : [null]) faults.set(JSON.stringify([n.check, code, n.ids, l.gpu, l.gpuUuid, l.pci]), { f: { check: n.check, code, ids: n.ids }, l });
  }
  for (const faults of open.values()) for (const { l } of faults.values()) {
    if (l.remediated || l.t < from || l.severity !== 'hard') continue;
    for (const k of anchors(l)) if (fresh(k, l.t)) add(k, { kind: 'nvsentinel', detail: l.code, t: l.t, why: l.msg });
  }
  // other logs: hard, device-class (a fatal XID, a GPU off the bus, ECC)
  for (const l of safeQuery(store, 'log', { from, where: x => x.source !== 'nvsentinel' && x.severity === 'hard' && DEVICE_CLASSES.has(x.class) })) {
    for (const k of anchors(l)) if (fresh(k, l.t)) add(k, { kind: /^xid/.test(l.code) ? 'xid' : 'log', detail: l.code, t: l.t, why: l.msg });
  }
  // DCGM fault codes on the latest sample of each GPU
  const latest = new Map();
  for (const s of safeQuery(store, 'device', { from })) { const k = `${s.node}/${s.gpu}`; const p = latest.get(k); if (!p || p.t <= s.t) latest.set(k, s); }
  for (const [k, s] of latest) if ((s.faults || []).length && fresh(k, s.t)) add(k, { kind: 'device-fault', detail: s.faults.join(','), t: s.t });
  for (const list of ev.values()) list.sort((a, b) => b.t - a.t);
  return { idx, ev };
}

// A DRA device → its evidence: by UUID through the store's inventory, by PCI address, else node and index.
function evidenceFor(dev, { idx, ev }) {
  const keys = [];
  if (dev.uuid) { const u = idx.byUuid.get(dev.uuid); if (u) keys.push(`${u.node}/${u.gpu}`); keys.push(`uuid:${dev.uuid}`); }
  if (dev.pci && dev.node) {
    const p = normPci(dev.pci);
    keys.push(`pci:${dev.node}|${p}`);
    for (const [k, g] of idx.byPci) { const [n, pci] = k.split('|'); if (n === dev.node && normPci(pci) === p) keys.push(`${n}/${g}`); }
  }
  if (dev.node && dev.gpu != null) keys.push(`${dev.node}/${dev.gpu}`);
  const seen = new Set(), out = [];
  for (const k of uniq(keys)) for (const e of ev.get(k) || []) { const id = `${e.kind}|${e.detail}|${e.t}`; if (!seen.has(id)) { seen.add(id); out.push(e); } }
  return out.sort((a, b) => b.t - a.t);
}

// ---- the manifest for a faulty GPU nothing taints ----

const dns = s => String(s).toLowerCase().replace(/[^a-z0-9.-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 253);
export function taintRule(dev, evidence) {
  const top = evidence[0];
  return {
    apiVersion: 'resource.k8s.io/v1', kind: 'DeviceTaintRule',
    metadata: { name: dns(`aiinfra-unhealthy-${dev.pool}-${dev.name}`), labels: { 'app.kubernetes.io/managed-by': 'aiinfra' },
      annotations: { 'aiinfra.dev/evidence': evidence.slice(0, 3).map(e => `${e.kind} ${e.detail}`).join('; ') } },
    spec: { deviceSelector: { driver: dev.driver, pool: dev.pool, device: dev.name }, taint: { key: RULE_KEY, value: top.kind, effect: 'None' } },
  };
}

const yq = s => (/^[\w./-]+$/.test(s) && !/^(true|false|null|yes|no|on|off|[-+]?[\d.]+)$/i.test(s) ? s : JSON.stringify(s));
function yaml(o, ind = 0) {
  const pad = ' '.repeat(ind);
  return Object.entries(o).map(([k, v]) => (v && typeof v === 'object' ? `${pad}${yq(k)}:\n${yaml(v, ind + 2)}` : `${pad}${yq(k)}: ${yq(String(v))}\n`)).join('');
}
// The rules as one YAML stream, each with a comment saying why and what to change once the dry run reads right.
export function rulesYaml(rules) {
  return rules.map(r => `# ${r.why}\n# Effect None is a dry run: the rule's status (EvictionInProgress) says which pods NoExecute would evict.\n` +
    `# Then set effect: NoSchedule to keep new claims off the device, or NoExecute to also evict what runs there.\n${yaml(r.manifest)}`).join('---\n');
}

// ---- the report ----

export function draHealth(objs, { store = null, at, lookbackS = 24 * 3600, stuckS = 600 } = {}) {
  objs = Object.assign({ slices: [], claims: [], classes: [], pods: [], rules: [] }, objs);
  const devices = Dra.devicesOf(objs), sTaints = Dra.sliceTaints(objs), rules = objs.rules.map(Dra.ruleOf);
  const ref = at ?? newestTime(objs) ?? Math.floor(Date.now() / 1000);
  const taintsOf = new Map();
  for (const d of devices.values()) {
    const ts = [...(sTaints.get(d.key) || []), ...objs.rules.filter(r => Dra.ruleSelects(r, d)).map(Dra.ruleOf).map(r => r.taint)];
    if (ts.length) taintsOf.set(d.key, ts);
  }
  const holders = holdersOf(objs), { byKey: health, unresolved } = healthOf(objs, devices), conds = deviceConditions(objs);
  const evidence = store ? storeEvidence(store, { from: ref - lookbackS }) : null;
  const F = [], add = (severity, id, message, action, extra = {}) => F.push(Object.assign({ severity, id }, extra, { message, action }));
  const running = hs => (hs || []).filter(h => h.phase === 'Running');
  const podsOf = hs => hs.map(h => `${h.namespace}/${h.pod}`);
  // a GPU and its partitions: a claim on either holds it
  const familyHeld = d => (holders.get(d.key) || []).length > 0 || [...devices.values()].some(x => x !== d && ((d.uuid && x.parentUUID === d.uuid) || (x.uuid && d.parentUUID === x.uuid)) && (holders.get(x.key) || []).length > 0);
  const drainAction = (hs, where) => hs.some(h => h.batch)
    ? `checkpoint and requeue ${podsOf(hs.filter(h => h.batch)).join(', ')} off ${where}, then drain it through gpu-health's approvals (gpu-health analyze, gpu-health actions approve)`
    : `drain ${where} through gpu-health's approvals (gpu-health analyze, gpu-health actions approve): ${podsOf(hs).join(', ')} move${hs.length === 1 ? 's' : ''}`;

  // 1. a running pod on a device the kubelet reports Unhealthy
  for (const [key, h] of health) {
    if (h.health !== 'Unhealthy') continue;
    const d = devices.get(key), bad = h.reports.filter(x => x.health === 'Unhealthy' && x.phase === 'Running');
    if (!bad.length) continue;
    const hs = running(holders.get(key)).length ? running(holders.get(key)) : bad.map(x => ({ pod: x.pod, namespace: x.namespace, batch: false }));
    add('critical', 'unhealthy-in-use', `${devName(d)}${d.uuid ? ` (${d.uuid})` : ''} is Unhealthy in pod status (${uniq(bad.map(x => x.message).filter(Boolean)).join('; ') || 'no message'}) and ${podsOf(hs).join(', ')} still run${hs.length === 1 ? 's' : ''} on it`,
      drainAction(hs, devName(d)), { device: key, node: d.node, pods: podsOf(hs) });
  }
  for (const u of unresolved.filter(x => x.health === 'Unhealthy' && x.phase === 'Running')) {
    add('critical', 'unhealthy-in-use', `${u.namespace}/${u.pod} reports an Unhealthy device it holds (resourceID ${u.resourceID}${u.message ? `: ${u.message}` : ''}), and the device could not be matched to a published one`,
      `find the device behind ${u.resourceID} (kubectl describe pod ${u.pod} -n ${u.namespace}) and drain it through gpu-health's approvals`, { device: null, resourceID: u.resourceID, pods: [`${u.namespace}/${u.pod}`] });
  }
  // 2. NoExecute: tolerated by a running pod, or an eviction that does not finish
  for (const [key, ts] of taintsOf) {
    const d = devices.get(key);
    for (const t of ts.filter(x => x.effect === 'NoExecute')) {
      const hs = running(holders.get(key)), tol = hs.filter(h => h.tolerations.some(x => Dra.tolerates(x, t))), not = hs.filter(h => !tol.includes(h));
      if (tol.length) add('critical', 'noexecute-tolerated', `${devName(d)} carries ${taintText(t)}, but ${podsOf(tol).join(', ')} tolerate${tol.length === 1 ? 's' : ''} it and still run${tol.length === 1 ? 's' : ''} there: the eviction controller leaves ${tol.length === 1 ? 'it' : 'them'} alone`,
        drainAction(tol, devName(d)), { device: key, node: d.node, taint: t, pods: podsOf(tol) });
      const since = t.timeAdded;
      if (not.length && t.source === 'slice' && since != null && ref - since > stuckS) add('critical', 'eviction-stuck', `${devName(d)} has carried ${taintText(t)} for ${Math.round((ref - since) / 60)} min and ${podsOf(not).join(', ')} still run${not.length === 1 ? 's' : ''} there`,
        `check the device taint eviction controller in kube-controller-manager (it evicts pods from NoExecute devices), then drain ${devName(d)} through gpu-health's approvals`, { device: key, node: d.node, taint: t, pods: podsOf(not) });
    }
  }
  for (const [i, r] of rules.entries()) {
    if (!r.eviction || !r.eviction.inProgress) continue;
    const age = r.eviction.since != null ? ref - r.eviction.since : null;
    // the pods it waits on: running on a device it selects, not tolerating its taint
    const waits = [...devices.values()].filter(d => Dra.ruleSelects(objs.rules[i], d)).flatMap(d => running(holders.get(d.key)).filter(h => !h.tolerations.some(x => Dra.tolerates(x, r.taint))));
    if (age != null && age > stuckS) add('critical', 'eviction-stuck', `DeviceTaintRule ${r.name} has been evicting for ${Math.round(age / 60)} min: ${r.eviction.message || 'no message'}${waits.length ? `; ${podsOf(waits).join(', ')} still run${waits.length === 1 ? 's' : ''} on its devices` : ''}`,
      `look at what holds ${waits.length ? podsOf(waits).join(', ') : 'the pods'} (kubectl describe devicetaintrule ${r.name}; a PodDisruptionBudget or a finalizer), then move them through gpu-health's approvals`, { rule: r.name, taint: r.taint, pods: podsOf(waits) });
    else add('note', 'eviction-in-progress', `DeviceTaintRule ${r.name} is evicting: ${r.eviction.message || 'no message'}`, `wait for it (kubectl wait --for=condition=EvictionInProgress=false devicetaintrule/${r.name})`, { rule: r.name, taint: r.taint });
  }
  // 3. the fleet says faulty, Kubernetes has no taint that keeps claims off it
  const emitted = [];
  const checked = { storeEvidence: store ? 'checked' : 'not checked', lookbackS: store ? lookbackS : undefined };
  if (evidence) {
    for (const d of devices.values()) {
      if (d.partition) continue;
      const ev = evidenceFor(d, evidence);
      if (!ev.length) continue;
      d.evidence = ev;
      const family = [d, ...[...devices.values()].filter(x => x.partition && d.uuid && x.parentUUID === d.uuid)];
      const open = family.filter(x => !(taintsOf.get(x.key) || []).some(blocking));
      if (!open.length) continue;
      const hs = family.flatMap(x => running(holders.get(x.key)));
      const why = `${devName(d)}${d.uuid ? ` (${d.uuid})` : ''}: ${ev.slice(0, 3).map(e => `${e.kind} ${e.detail}`).join(', ')}; no NoSchedule or NoExecute taint, so new claims can land on it`;
      for (const x of open) emitted.push({ device: x.key, node: d.node, why: x === d ? why : `${devName(x)}, a partition of ${why}`, manifest: taintRule(x, ev) });
      add('high', 'evidence-untainted', `${why}${hs.length ? `; ${podsOf(hs).join(', ')} run${hs.length === 1 ? 's' : ''} there now` : ''}`,
        `review and apply the DeviceTaintRule${open.length > 1 ? 's' : ''} written for it (--emit FILE; effect None, a dry run), then set NoSchedule${hs.length ? ` and drain it through gpu-health's approvals` : ''}`,
        { device: d.key, node: d.node, evidence: ev.slice(0, 5), pods: podsOf(hs), rules: open.map(x => taintRule(x, ev).metadata.name) });
    }
  }
  // 4. a taint that keeps capacity idle: blocking, nothing holds the device, no evidence against it
  const stranded = [];
  for (const [key, ts] of taintsOf) {
    const d = devices.get(key), b = ts.filter(blocking);
    if (!b.length || familyHeld(d)) continue;
    const parent = d.partition ? [...devices.values()].find(x => x.uuid && x.uuid === d.parentUUID) : d;
    if (evidence && parent && (parent.evidence || evidenceFor(parent, evidence)).length) continue;
    stranded.push({ d, t: b[0] });
  }
  const groups = new Map();
  for (const s of stranded) { const k = s.t.rule ? `rule:${s.t.rule}` : s.t.key; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(s); }
  for (const [k, list] of groups) {
    const t = list[0].t, gpus = list.filter(s => !s.d.partition).length, parts = list.length - gpus;
    const nv = Object.values(NVIDIA_TAINTS).includes(t.key);
    const what = `${gpus ? `${gpus} GPU(s)` : ''}${gpus && parts ? ' and ' : ''}${parts ? `${parts} partition(s)` : ''}`;
    const action = t.rule ? `verify the GPUs (fleetops qualify, gpu-health), then delete DeviceTaintRule ${t.rule}`
      : nv ? `verify the GPUs (fleetops qualify, gpu-health), then restart the NVIDIA DRA kubelet plugin on ${uniq(list.map(s => s.d.node)).join(', ')} (kubectl rollout restart daemonset/dra-driver-nvidia-gpu-kubelet-plugin -n dra-driver-nvidia-gpu): the driver never clears its own taints`
        : `verify the GPUs (fleetops qualify, gpu-health), then have the driver that published ${t.key} clear it`;
    add('warning', 'stranded', `${what} carry ${taintText(t)}, nothing holds them${evidence ? ' and the store has no fault evidence against them' : ' (the store was not checked for evidence)'}: ${list.map(s => devName(s.d)).join(', ')}`,
      action, { key: k, devices: list.map(s => s.d.key), gpus, partitions: parts });
  }
  // 5. health Unknown: nothing is watching
  const unknown = new Set();
  for (const [key, h] of health) if (h.health === 'Unknown') unknown.add(key);
  for (const [key, ts] of taintsOf) if (ts.some(t => t.key === NVIDIA_TAINTS.unmonitored)) unknown.add(key);
  if (unknown.size) {
    const list = [...unknown].map(k => devices.get(k)).filter(Boolean);
    const hs = list.flatMap(d => running(holders.get(d.key)));
    add('warning', 'health-unknown', `${list.length} device(s) report health Unknown${hs.length ? `, ${podsOf(hs).length} running pod(s) on them` : ''}: ${list.map(devName).join(', ')}`,
      `check the DRA driver's kubelet plugin on ${uniq(list.map(d => d.node)).join(', ')} and its health monitoring (the NVIDIA driver's NVMLDeviceHealthCheck gate); the kubelet reports Unknown after 30 s without an update`,
      { devices: list.map(d => d.key), pods: podsOf(hs) });
  }
  for (const u of unresolved.filter(x => x.health === 'Unknown')) {
    add('warning', 'health-unknown', `${u.namespace}/${u.pod} reports health Unknown for ${u.resourceID}, which matches no published device`, `check the DRA driver's kubelet plugin on the pod's node`, { device: null, resourceID: u.resourceID, pods: [`${u.namespace}/${u.pod}`] });
  }
  // a claim's own device conditions
  for (const [key, c] of conds) {
    const d = devices.get(key);
    add('warning', 'device-condition', `${d ? devName(d) : key} in claim ${c.namespace}/${c.claim}: ${c.conditions.map(x => `${x.type}=${x.status}${x.reason ? ` (${x.reason})` : ''}`).join(', ')}`,
      `read the driver's message (kubectl get resourceclaim ${c.claim} -n ${c.namespace} -o yaml) and fix the device or move the claim`, { device: key, claim: `${c.namespace}/${c.claim}` });
  }
  // 6. notes: advisory taints, dry-run rules, claims that tolerate everything
  const advisory = new Map();
  for (const [key, ts] of taintsOf) for (const t of ts.filter(x => x.effect === 'None' && x.key !== NVIDIA_TAINTS.unmonitored && x.source === 'slice')) {
    if (!advisory.has(t.key)) advisory.set(t.key, []); advisory.get(t.key).push({ key, t });
  }
  for (const [k, list] of advisory) {
    const xids = k === NVIDIA_TAINTS.xid ? ` (XID ${uniq(list.map(x => x.t.value)).join(', ')}, non-fatal)` : '';
    add('note', 'advisory-taint', `${list.length} device(s) carry ${k}:None${xids}: ${list.map(x => devName(devices.get(x.key))).join(', ')}`, 'nothing blocks scheduling; watch for a repeat with fleetops impact on the GPU', { key: k, devices: list.map(x => x.key) });
  }
  for (const r of rules.filter(x => x.taint.effect === 'None')) {
    add('note', 'dry-run-rule', `DeviceTaintRule ${r.name} (${taintText(Object.assign({}, r.taint, { rule: undefined }))}) is a dry run${r.eviction && r.eviction.message ? `: ${r.eviction.message}` : ''}`, `set its effect to NoSchedule or NoExecute when that reads right, or delete it`, { rule: r.name });
  }
  for (const c of objs.claims) {
    const all = [...Dra.claimTolerations(c)].filter(([, ts]) => ts.some(x => !x.key && (x.operator || 'Exists') === 'Exists' && !x.effect));
    if (all.length) add('note', 'tolerates-all', `claim ${c.metadata.namespace}/${c.metadata.name} tolerates every device taint (request ${all.map(([n]) => n).join(', ')}): it can be placed on, and is never evicted from, a device marked bad`,
      'narrow the toleration to the keys it needs', { claim: `${c.metadata.namespace}/${c.metadata.name}` });
  }
  F.sort((a, b) => RANK[a.severity] - RANK[b.severity]);

  const whole = [...devices.values()].filter(d => !d.partition), effects = { NoSchedule: 0, NoExecute: 0, None: 0 };
  for (const ts of taintsOf.values()) for (const e of uniq(ts.map(t => t.effect))) if (e in effects) effects[e]++;
  const deviceRows = [...devices.values()].filter(d => taintsOf.has(d.key) || health.has(d.key) || d.evidence).map(d => {
    const h = health.get(d.key), hs = holders.get(d.key) || [];
    const row = { device: d.key, node: d.node, gpu: d.gpu, uuid: d.uuid, partition: d.partition || undefined, taints: taintsOf.get(d.key) || [], health: h ? h.health : undefined,
      pods: hs.filter(x => x.pod).map(x => `${x.namespace}/${x.pod}`), evidence: d.evidence ? d.evidence.slice(0, 3) : undefined };
    for (const k of Object.keys(row)) if (row[k] === undefined) delete row[k];
    return row;
  }).sort((a, b) => a.device.localeCompare(b.device));
  const pods = uniq(F.filter(f => f.severity !== 'note').flatMap(f => f.pods || []));
  return {
    at: ref, checks: checked,
    totals: { devices: whole.length, partitions: devices.size - whole.length, tainted: effects, unhealthy: [...health.values()].filter(h => h.health === 'Unhealthy').length + unresolved.filter(u => u.health === 'Unhealthy').length,
      unknown: unknown.size + unresolved.filter(u => u.health === 'Unknown').length, podsAffected: pods.length, gpusStranded: stranded.filter(s => !s.d.partition).length, rules: rules.length,
      untaintedFaulty: F.filter(f => f.id === 'evidence-untainted').length },
    devices: deviceRows, findings: F, unresolved, taintRules: rules, rules: emitted,
  };
}
