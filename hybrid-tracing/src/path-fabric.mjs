// Read-only incident correlation. Accepts FleetOps port and NCCL Inspector records directly.
import { CONGESTION_COUNTERS, ERROR_COUNTERS } from '../../fleetops/src/adapters/fabric.mjs';

const PATH_COUNTERS = [...new Set([...ERROR_COUNTERS, ...CONGESTION_COUNTERS,
  'cnpHandled', 'ackTimeouts', 'outOfSequence', 'packetSeqErrors'])];
const DEVICE_KINDS = new Set(['xid', 'uncorrectable-ecc', 'diagnostic-failed', 'pcie-error', 'nvlink-error']);
const INCIDENT_KINDS = new Set(['timeout', 'failed', 'slow']);
const minPeers = 2;
const str = v => typeof v === 'string' && v.trim() !== '';
const rankOk = n => Number.isSafeInteger(n) && n >= 0;
const portOk = p => str(p) || (Number.isSafeInteger(p) && p >= 0);
const goodTime = t => Number.isFinite(t) && t >= 0;
const matching = (a, b) => a == null || b == null || a === b;
const key = (...p) => JSON.stringify(p);
const push = (index, k, value) => {
  if (!index.has(k)) index.set(k, []);
  index.get(k).push(value);
};
const pick = (row, fields) => Object.fromEntries(fields.filter(f => row[f] != null).map(f => [f, row[f]]));

function rows(input, name) {
  const value = input[name] ?? [];
  if (!Array.isArray(value)) throw new TypeError(`fabric.${name} must be an array`);
  return value;
}

// Without an incident-time bracket, a counter was not observed changing *around* the incident.
// Keep physical counter streams separate; don't treat overlaps, resets, or missing values as zero.
function endpointEvidence(candidates, site, t, windowS, maxGapS) {
  const eligible = candidates.filter(r => goodTime(r.t) && Math.abs(r.t - t) <= windowS);
  const scoped = eligible.filter(r => site != null && r.site === site);
  const scopes = new Set(eligible.map(r => r.site ?? null));
  const relevant = scoped.length ? scoped : scopes.size > 1 ? [] :
    eligible.filter(r => matching(site, r.site));
  const sources = new Map();
  for (const r of relevant) push(sources, r.source ?? 'unspecified', r);
  const deltas = [], measured = new Set(), resets = [];
  for (const [source, records] of sources) {
    for (const field of PATH_COUNTERS) {
      const series = new Map();
      let conflict = false;
      for (const r of records) {
        const v = r[field];
        if (!Number.isFinite(v) || v < 0) continue;
        if (series.has(r.t) && series.get(r.t) !== v) conflict = true;
        series.set(r.t, v);
      }
      if (conflict) continue;
      const ts = [...series.keys()].sort((a, b) => a - b);
      const from = ts.findLast(x => x < t), to = ts.find(x => x >= t);
      if (from == null || to == null || to - from > maxGapS) continue;
      const delta = series.get(to) - series.get(from);
      if (delta < 0) {
        resets.push({ source, field, from, to });
        continue;
      }
      measured.add(field);
      if (delta > 0) deltas.push({ source, field, delta, from, to });
    }
  }
  return { coverage: measured.size ? 'observed' : 'unknown',
    fields: [...measured], deltas, resets };
}

function inferredIncidents(collectives, windowS, slowRatio, minSlowMs) {
  const groups = new Map();
  for (const c of collectives) {
    if (!c || !goodTime(c.t) || !str(c.job) || !rankOk(c.rank) || c.comm == null || c.peer != null ||
      c.sn == null || !str(c.op) || /^(send|recv|sendrecv|p2p)$/i.test(c.op) || !Number.isFinite(c.bytes) || c.bytes < 0 ||
      !Number.isFinite(c.execS) || c.execS <= 0) continue;
    push(groups, key(c.job, c.comm, c.op, c.sn, c.bytes), c);
  }
  const out = [];
  for (const group of groups.values()) {
    if (group.length < minPeers + 1 || new Set(group.map(c => c.rank)).size !== group.length) continue;
    // Duplicate ranks or skewed completion clocks make this communicator/sequence ambiguous.
    const sortedByTime = [...group].sort((a, b) => a.t - b.t);
    if (sortedByTime.at(-1).t - sortedByTime[0].t > windowS) continue;
    const byDuration = [...group].sort((a, b) => a.execS - b.execS);
    const peers = group.length - 1, mid = Math.floor(peers / 2);
    for (const [index, target] of byDuration.entries()) {
      const other = i => byDuration[i < index ? i : i + 1].execS;
      const median = peers % 2 ? other(mid) : (other(mid - 1) + other(mid)) / 2;
      if (target.execS / median < slowRatio || (target.execS - median) * 1000 < minSlowMs) continue;
      out.push({ ...pick(target, ['t', 'job', 'comm', 'rank', 'node', 'site']),
        kind: 'slow', collective: { op: target.op, sn: target.sn, bytes: target.bytes,
          execS: target.execS, peerMedianS: median, peers } });
    }
  }
  return out;
}

function locate(mappings, incident) {
  const eligible = mappings.filter(m => matching(m.comm, incident.comm) &&
    matching(m.site, incident.site) && matching(m.node, incident.node));
  if (!eligible.length) return { mapping: null, coverage: 'missing' };
  // Prefer maps for the exact communicator/site, but never guess between multiple candidate rails.
  const specificity = m => Number(m.comm != null && m.comm === incident.comm) +
    Number(m.site != null && m.site === incident.site);
  const best = Math.max(...eligible.map(specificity));
  const unique = new Map();
  for (const m of eligible.filter(m => specificity(m) === best)) {
    const path = pick(m, ['node', 'site', 'gpuUuid', 'nic', 'rail', 'switch', 'port']);
    unique.set(key(...['node', 'site', 'gpuUuid', 'nic', 'rail', 'switch', 'port'].map(f => path[f])), path);
  }
  return unique.size === 1 ? { mapping: unique.values().next().value, coverage: 'observed' } :
    { mapping: null, coverage: 'ambiguous' };
}

function recurrence(incidents, windowS) {
  const pathGroups = new Map(), deviceGroups = new Map();
  for (const i of incidents) {
    const m = i.mapping;
    if (!m) continue;
    const paths = [];
    // An explicitly named site scopes rail names. Don't conflate arbitrary rails from unrelated sites.
    if (m.rail && i.site) paths.push({ site: i.site, rail: m.rail });
    if (i.site && m.switch && m.port != null) paths.push({ site: i.site, switch: m.switch, port: String(m.port) });
    if (i.pathSignals && m.gpuUuid) for (const path of paths) {
      // Only switch evidence can support switch-port recurrence; NIC counters alone
      // support the explicitly mapped rail, not a specific switch port.
      if (path.switch && !i.switchPort.deltas.length) continue;
      push(pathGroups, JSON.stringify(path), i);
    }
    if (i.deviceSignals.length && m.gpuUuid && paths.length) {
      // Compare one canonical identity type per row, not the rail and port of the same path.
      push(deviceGroups, m.gpuUuid, { incident: i, path: paths[0] });
    }
  }
  return {
    paths: [...pathGroups].flatMap(([id, group]) => {
      const gpuUuids = [...new Set(group.map(i => i.mapping.gpuUuid))].sort();
      return gpuUuids.length >= 2 ? [{ ...JSON.parse(id), gpuUuids, incidents: group.length }] : [];
    }),
    devices: [...deviceGroups].flatMap(([gpuUuid, group]) => {
      // Require distinct incident windows as well as distinct paths; a single device event
      // cannot be reused as two independent observations. Don't compare a switch port to a rail.
      const supported = group.filter(a => group.some(b => Math.abs(a.incident.t - b.incident.t) > 2 * windowS &&
        Boolean(a.path.rail) === Boolean(b.path.rail) && JSON.stringify(a.path) !== JSON.stringify(b.path)));
      const paths = [...new Map(supported.map(x => [JSON.stringify(x.path), x.path])).values()];
      return paths.length >= 2 ? [{ gpuUuid, paths, incidents: supported.length }] : [];
    }),
  };
}

export function analyzeFabric(input = {}, { windowS = 60, maxCounterGapS = 60,
  slowRatio = 2, minSlowMs = 1 } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('fabric must be an object');
  if (!Number.isFinite(windowS) || windowS <= 0 || !Number.isFinite(maxCounterGapS) || maxCounterGapS <= 0 ||
    !Number.isFinite(slowRatio) || slowRatio <= 1 || !Number.isFinite(minSlowMs) || minSlowMs < 0) {
    throw new RangeError('fabric options require positive windows, slowRatio > 1, and minSlowMs >= 0');
  }
  const topology = new Map(), ports = new Map(), devices = new Map();
  const excluded = { topology: 0, ports: 0, deviceEvents: 0, incidents: 0 };
  for (const m of rows(input, 'topology')) {
    if (!m || !str(m.job) || !rankOk(m.rank) || !str(m.node)) { excluded.topology++; continue; }
    push(topology, key(m.job, m.rank), m);
  }
  for (const p of rows(input, 'ports')) {
    if (!p || !goodTime(p.t) || !str(p.switch) || !portOk(p.port)) { excluded.ports++; continue; }
    push(ports, key(p.switch, String(p.port)), p);
  }
  for (const e of rows(input, 'deviceEvents')) {
    if (!e || !goodTime(e.t) || !str(e.gpuUuid) || !DEVICE_KINDS.has(e.kind)) { excluded.deviceEvents++; continue; }
    push(devices, e.gpuUuid, e);
  }
  const explicit = rows(input, 'incidents').filter(i => {
    const valid = i && goodTime(i.t) && str(i.job) && rankOk(i.rank) && INCIDENT_KINDS.has(i.kind);
    if (!valid) excluded.incidents++;
    return valid;
  }).map(i => pick(i, ['t', 'job', 'rank', 'comm', 'node', 'site', 'kind']));
  const inferred = inferredIncidents(rows(input, 'collectives'), windowS, slowRatio, minSlowMs)
    .filter(i => !explicit.some(e => e.job === i.job && e.rank === i.rank && matching(e.comm, i.comm) &&
      matching(e.node, i.node) && matching(e.site, i.site) && Math.abs(e.t - i.t) <= windowS));
  const all = [...new Map([...explicit, ...inferred].map(i => [
    key(i.t, i.job, i.rank, i.comm, i.site, i.node, i.kind, i.collective?.sn), i])).values()];
  const incidents = all.sort((a, b) => a.t - b.t).map(i => {
    const { mapping, coverage } = locate(topology.get(key(i.job, i.rank)) ?? [], i);
    const site = i.site ?? mapping?.site;
    const inspect = (endpoint, port, expectedNic) => {
      if (!endpoint || port == null) return { coverage: 'unmapped', fields: [], deltas: [], resets: [] };
      const candidates = (ports.get(key(endpoint, String(port))) ?? [])
        .filter(p => p.nic == null || p.nic === expectedNic);
      return endpointEvidence(candidates, site, i.t, windowS, maxCounterGapS);
    };
    const nic = inspect(mapping?.node, mapping?.nic, true);
    const switchPort = inspect(mapping?.switch, mapping?.port, false);
    const pathSignals = nic.deltas.length + switchPort.deltas.length > 0;
    const deviceSignals = [...new Map((devices.get(mapping?.gpuUuid) ?? [])
      .filter(e => matching(site, e.site) && matching(mapping?.node, e.node) && Math.abs(e.t - i.t) <= windowS)
      .map(e => [key(e.t, e.kind), { t: e.t, kind: e.kind }])).values()];
    return { ...i, ...(site == null ? {} : { site }), mapping, topologyCoverage: coverage,
      nic, switchPort, pathSignals, deviceSignals,
      attribution: pathSignals && deviceSignals.length ? 'mixed-evidence' :
        pathSignals ? 'path-correlated' : deviceSignals.length ? 'device-correlated' : 'unknown' };
  });
  return { incidents, recurrence: recurrence(incidents, windowS), excluded,
    limits: ['Correlation is not root cause or a device quarantine recommendation.',
      'Missing, stale, ambiguous, and reset counters are not zero or evidence of a healthy path.',
      'A rank can be waiting on a slow peer; slow collective duration alone does not locate the fault.'] };
}
