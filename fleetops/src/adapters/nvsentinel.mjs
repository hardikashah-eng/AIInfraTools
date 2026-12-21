// NVSentinel (NVIDIA's GPU fault detection and remediation for Kubernetes) health events → `log` records.
//
// NVSentinel already detects GPU faults (DCGM health watches, XIDs from syslog, NVLink, NICs, CSP maintenance) and can
// cordon, drain and remediate nodes on its own. fleetops takes its events as evidence for root-cause analysis, and
// gpu-health defers to it: a node NVSentinel is remediating gets no second repair ladder from gpu-health.
//
// Reads, in any mix (JSON, JSON lines, or a Kubernetes List):
//   - CloudEvents from the event exporter: { specversion, type: "com.nvidia.nvsentinel.health.v1", data: { healthEvent } }
//   - datastore documents: { createdAt, healthEvent, healthEventStatus } (nodeQuarantined, faultRemediated, …)
//   - HealthEventResource objects (healthevents.dgxc.nvidia.com): { spec: HealthEvent, status: HealthEventStatus }
//   - bare HealthEvent objects (protobuf JSON: camelCase; enums as names or numbers; timestamps RFC 3339 or {seconds})
// Fields as in NVSentinel v1.35.0's data-models/protobufs/health_event.proto and event-exporter (v1.33.0, v1.34.0 and v1.36.0 have
// the same fields; v1.37.0 adds the USE_ESCALATION_LADDER action with its escalationActions list). HealthEvent.id is not read: it is set by producers and is not unique (the proto says so). Which
// healthy event clears which fault follows the rules v1.35.0's proto writes down for the platform connector.
import { xidClass, DEVICE_CLASSES } from './logs.mjs';

const ACTIONS = { 0: 'NONE', 2: 'COMPONENT_RESET', 5: 'CONTACT_SUPPORT', 6: 'RUN_FIELDDIAG', 15: 'RESTART_VM', 24: 'RESTART_BM', 25: 'REPLACE_VM', 26: 'RUN_DCGMEUD', 27: 'CUSTOM', 28: 'USE_ESCALATION_LADDER', 99: 'UNKNOWN' };
const STRATEGIES = { 0: 'UNSPECIFIED', 1: 'EXECUTE_REMEDIATION', 2: 'STORE_ONLY', 3: 'STORE_AND_ANALYSE' };
const enumName = (v, table) => (v == null || v === '' ? null : typeof v === 'number' || /^\d+$/.test(String(v)) ? table[+v] || String(v) : String(v));
const ts = v => { if (v == null) return null; if (typeof v === 'object') { if (v.$date) return ts(v.$date); if (v.seconds != null) return +v.seconds + (+v.nanos || 0) / 1e9; } const t = Date.parse(v); return Number.isFinite(t) ? t / 1000 : typeof v === 'number' ? (v > 1e12 ? v / 1000 : v) : null; };

// a check → the log class it belongs to (XIDs by their number, through gpu-health's fault table)
function classify(e) {
  const check = String(e.checkName || ''), comp = String(e.componentClass || ''), codes = (e.errorCode || []).map(String);
  const xid = codes.map(c => (c.match(/^(?:XID[_ ]?)?(\d+)$/i) || [])[1]).find(Boolean);
  if (xid && /xid|syslog/i.test(check + ' ' + e.agent)) { const [cls, sev] = xidClass(+xid); return { code: `xid${xid}`, class: cls, severity: sev }; }
  if (/fallen ?off|gpufallenoff/i.test(check)) return { code: 'xid79', class: 'bus', severity: 'hard' };
  const code = `nvsentinel:${check || comp || 'event'}`;
  if (/sxid|nvswitch|nvlink|link/i.test(check)) return { code, class: 'link', severity: 'hard' };
  if (/mem|ecc|row ?remap|sram|dbe|sbe/i.test(check)) return { code, class: 'ecc', severity: 'hard' };
  if (/pci/i.test(check)) return { code, class: 'pcie', severity: 'hard' };
  if (/ethernet|nic|infiniband|\bib\b|network/i.test(check + ' ' + comp)) return { code, class: 'network', severity: 'soft' };
  if (/thermal|power|clock/i.test(check)) return { code, class: 'firmware', severity: 'soft' };
  if (/dcgm|driver|firmware|inforom/i.test(check)) return { code, class: 'firmware', severity: 'soft' };
  if (/^gpu$/i.test(comp)) return { code, class: 'firmware', severity: 'soft' };
  return { code, class: 'node', severity: 'soft' };
}

export function toLog(e, status = null, { cluster = null } = {}) {
  if (!e || !e.nodeName) return null;
  const t = ts(e.generatedTimestamp); if (t == null) return null;
  const c = classify(e), ents = e.entitiesImpacted || [], ent = k => (ents.find(x => x.entityType === k) || {}).entityValue;
  // v1.37.0: an escalation ladder names its actions in escalationActions, first tier first, and readers act on the first
  const ladder = Array.isArray(e.escalationActions) ? e.escalationActions.map(String).filter(Boolean) : [];
  let action = enumName(e.recommendedAction, ACTIONS); const strategy = enumName(e.processingStrategy, STRATEGIES);
  if (action === 'USE_ESCALATION_LADDER' && ladder.length) action = ladder[0];
  const r = { t, node: e.nodeName, code: c.code, class: c.class, severity: e.isHealthy ? 'info' : e.isFatal ? 'hard' : c.severity, msg: String(e.message || '').slice(0, 300), source: 'nvsentinel',
    check: e.checkName || undefined, agent: e.agent || undefined, recommendedAction: action || undefined, healthy: !!e.isHealthy, strategy: strategy || undefined,
    escalationActions: ladder.length ? ladder : undefined };
  const gpu = ent('GPU'); if (gpu != null && /^\d+$/.test(gpu)) r.gpu = gpu; else if (gpu) r.gpuUuid = gpu;
  if (ent('GPU_UUID')) r.gpuUuid = ent('GPU_UUID'); if (ent('PCI')) r.pci = ent('PCI');
  if (cluster) r.cluster = cluster;
  // NVSentinel acts on this event itself: it remediates unless told only to store, and only for unhealthy events that recommend something
  r.remediating = !e.isHealthy && strategy !== 'STORE_ONLY' && strategy !== 'STORE_AND_ANALYSE' && !!action && !['NONE', 'UNKNOWN'].includes(action);
  if (status) {
    if (status.nodeQuarantined) r.quarantine = status.nodeQuarantined;
    const fr = status.faultRemediated; if (fr != null) r.remediated = typeof fr === 'object' ? !!fr.value : !!fr;
    const rd = status.remediationDecision || {};
    if (rd.action) r.remediationAction = rd.action;
    // a stopped decision has no action: NVSentinel will not remediate this event, so nothing waits on it
    if (rd.stopped) { r.remediating = false; r.remediationStopped = true; }
  }
  r.nvsentinel = faultOf(e, ents);
  if (!DEVICE_CLASSES.has(r.class)) delete r.gpu;
  for (const k of Object.keys(r)) if (r[k] === undefined) delete r[k];
  return r;
}

// What the platform connector identifies an event's faults by (v1.35.0's health_event.proto): the check entry (agent,
// checkName, componentClass, version), each error code, and the identity entities: entitiesImpacted except the types the
// detailEntities metadata key lists, the first 8 kept, in any order. `any`: the event named entities at all.
function faultOf(e, ents) {
  const detail = new Set(String((e.metadata || {}).detailEntities || '').split(',').map(x => x.trim()).filter(Boolean));
  return { check: [e.agent, e.checkName, e.componentClass, e.version].map(x => (x == null ? '' : String(x))).join('|'), codes: (e.errorCode || []).map(String),
    ids: ents.filter(x => x && !detail.has(x.entityType)).slice(0, 8).map(x => `${x.entityType}=${x.entityValue}`).sort(), any: ents.length > 0 };
}

function* objects(text) {
  const s = String(text).trim(); if (!s) return;
  let docs;
  try { const j = JSON.parse(s); docs = Array.isArray(j) ? j : j && Array.isArray(j.items) ? j.items : [j]; }
  catch { docs = s.split(/\r?\n/).filter(l => l.trim()).map(l => { try { return JSON.parse(l); } catch { return null; } }); }
  for (const d of docs) if (d && typeof d === 'object') yield d;
}

export function nvsentinelEvents(text) {
  const logs = []; let unmatched = 0;
  for (const d of objects(text)) {
    let e = null, status = null, cluster = null;
    if (d.specversion && d.data && d.data.healthEvent) { e = d.data.healthEvent; cluster = d.data.metadata && d.data.metadata.cluster; }
    else if (d.healthEvent) { e = d.healthEvent; status = d.healthEventStatus || null; }
    else if (d.kind === 'HealthEventResource' || (d.spec && d.spec.nodeName)) { e = d.spec; status = d.status || null; }
    else if (d.nodeName && (d.checkName || d.componentClass)) e = d;
    const r = e && toLog(e, status, { cluster });
    if (r) logs.push(r); else unmatched++;
  }
  return { logs: logs.sort((a, b) => a.t - b.t), unmatched };
}

// A healthy event clears an open fault when it has the fault's check entry, the fault's error code or no error code, and
// no entities or every identity entity of the fault (so only an event with no entities clears a fault with none).
export const clears = (ev, f) => ev.check === f.check && (!ev.codes.length || ev.codes.includes(f.code)) && (!ev.any || (f.ids.length > 0 && f.ids.every(i => ev.ids.includes(i))));

// Nodes NVSentinel is remediating now: the open faults (latest unhealthy event per fault) that no later healthy event has
// cleared and NVSentinel hasn't marked remediated, from a remediating event. Records imported before the fault identity
// was kept fall back to the check name, which a healthy event of the same check clears.
export function remediating(logs, { now = Infinity, withinS = 24 * 3600 } = {}) {
  const open = new Map(); // node → fault key → { f, l }
  for (const l of logs.filter(x => x.source === 'nvsentinel' && x.t <= now).sort((a, b) => a.t - b.t)) {
    const n = l.nvsentinel || { check: String(l.check || l.code), codes: [], ids: [], any: false };
    const faults = open.get(l.node) || new Map(); open.set(l.node, faults);
    if (l.healthy) { for (const [k, x] of faults) if (clears(n, x.f)) faults.delete(k); continue; }
    for (const code of n.codes.length ? n.codes : [null]) faults.set(JSON.stringify([n.check, code, n.ids]), { f: { check: n.check, code, ids: n.ids }, l });
  }
  const out = new Map();
  for (const faults of open.values()) for (const { l } of faults.values()) if (l.remediating && !l.remediated && now - l.t <= withinS) {
    const k = l.gpu != null ? `${l.node}/${l.gpu}` : l.node;
    out.set(k, { by: 'nvsentinel', action: l.remediationAction || l.recommendedAction, check: l.check || l.code, t: l.t, quarantine: l.quarantine || null });
  }
  return out;
}
