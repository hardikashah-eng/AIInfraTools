// `gpu-health fabric`: NVLink fabric health of rack-scale (GB200/GB300 NVL72-class) NVLink domains, per GPU and per
// domain. This is the NVLink fabric inside a rack, not the InfiniBand/RoCE/EFA "fabric" fleetops diagnoses.
//
// In an NVL72 rack every GPU's usable bandwidth depends on the NVLink fabric. A GPU whose fabric registration is not
// Completed/Success cannot join the NVLink domain (IMEX, Kubernetes ComputeDomains), and a GPU with degraded bandwidth or
// an unhealthy route slows every tensor-parallel group it is in. This reads what the GPUs report:
//   - `nvidia-smi -q` text: each GPU's Fabric section (State, Status, CliqueId, ClusterUUID, Health);
//   - dcgm-exporter /metrics text: DCGM_FI_DEV_FABRIC_HEALTH_MASK (decoded by decodeHealthMask), and, when exported,
//     the clique ID, cluster UUID, fabric manager status and health summary (the last two reported raw);
// and reports a verdict per GPU (healthy, degraded, not-registered, unknown, not-applicable), each NVLink domain
// (ClusterUUID + CliqueId) with its healthy count, domains split into several cliques, hosts whose GPUs disagree, and
// with --expect domains short of GPUs. Read-only: it suggests gpu-health's action kinds as text and never runs them.
import fs from 'node:fs';
import path from 'node:path';
import { UsageError } from './metrics-lint.mjs';
import { DEFAULTS } from './config.mjs';

export { UsageError };

export const SOURCES = {
  nvml: 'https://docs.nvidia.com/deploy/nvml-api/',
  exporter: 'https://docs.nvidia.com/datacenter/dcgm/latest/release-notes/dcgm-exporter.html',
};

// ---- the health mask ----------------------------------------------------------------------------------------------------
// NVML nvmlGpuFabricInfo_v2_t / _v3_t .healthMask (NVML_GPU_FABRIC_HEALTH_MASK_* in nvml.h): 2-bit fields, each
// 0 = not supported, 1 = TRUE, 2 = FALSE (3 is not defined). Bits above 7 are not decoded here.
export const MASK_FIELDS = [
  ['degradedBandwidth', 0, 'degraded bandwidth'],
  ['routeRecoveryInProgress', 2, 'route recovery in progress'],
  ['routeUnhealthy', 4, 'route unhealthy'],
  ['accessTimeoutRecovery', 6, 'access timeout recovery'],
];

// value → { value, degradedBandwidth: true|false|null, …, unknownBits: number|null, problems: [] }
// null = not supported (0) or not a defined value (3, reported in problems)
export function decodeHealthMask(value) {
  const v = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  const out = { value: v, problems: [], unknownBits: null };
  for (const [k] of MASK_FIELDS) out[k] = null;
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) { out.problems.push(`not a mask: ${value}`); return out; }
  for (const [k, shift, label] of MASK_FIELDS) {
    const f = Math.floor(v / 2 ** shift) % 4;
    if (f === 1) out[k] = true;
    else if (f === 2) out[k] = false;
    else if (f === 3) out.problems.push(`${label}: undefined value 3`);
  }
  const high = v - (v % 256);
  if (high) { out.unknownBits = high; out.problems.push(`unknown bits set (${v}: ${high} above bit 7)`); }
  return out;
}

// ---- nvidia-smi -q ------------------------------------------------------------------------------------------------------

const ZERO_UUID = /^0{8}-0{4}-0{4}-0{4}-0{12}$/;
const na = v => v == null || /^(n\/a|not supported|none|)$/i.test(String(v).trim());
const norm = k => k.toLowerCase().replace(/\s+/g, ' ').trim();
const FABRIC_KEYS = { state: 'state', status: 'status', cliqueid: 'cliqueId', 'clique id': 'cliqueId', clusteruuid: 'clusterUuid', 'cluster uuid': 'clusterUuid' };
const HEALTH_KEYS = { bandwidth: 'degradedBandwidth', 'route recovery in progress': 'routeRecoveryInProgress', 'route unhealthy': 'routeUnhealthy', 'access timeout recovery': 'accessTimeoutRecovery' };
const STATES = { 'not supported': 'Not Supported', 'not started': 'Not Started', 'in progress': 'In Progress', completed: 'Completed', 'n/a': 'N/A' };

const bool = v => (/^true$/i.test(v) ? true : /^false$/i.test(v) ? false : null);
function healthValue(key, v) {
  if (key === 'degradedBandwidth') return /^full$/i.test(v) ? false : /^degraded$/i.test(v) ? true : na(v) ? null : undefined;
  const b = bool(v);
  return b != null ? b : na(v) ? null : undefined;
}

// "gb-a01.nvidia-smi-q.txt" → "gb-a01"
export function hostFromName(name) {
  return path.basename(String(name).trim()).replace(/\.(txt|log|out|q|prom|metrics)$/i, '').replace(/[._-]?nvidia[._-]?smi([._-]?q)?$/i, '').replace(/[._-]?dcgm[._-]?exporter$/i, '') || null;
}

// one nvidia-smi -q text → [{ host, index, pci, sku, uuid, minor, fabric: {…} | null }]
export function parseNvidiaSmiQ(text, host) {
  const gpus = [];
  let cur = null, sec = null, secIndent = 0, sub = null, subIndent = 0;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.replace(/\t/g, '    ');
    if (!line.trim()) continue;
    const g = line.match(/^GPU\s+([0-9A-Fa-f]{4,8}:[0-9A-Fa-f]{2}:[0-9A-Fa-f]{2}\.\d)\s*$/);
    if (g) { cur = { host, index: gpus.length, pci: g[1].toLowerCase(), sku: null, uuid: null, minor: null, fabric: null }; gpus.push(cur); sec = sub = null; continue; }
    if (!cur) continue;
    const indent = line.match(/^ */)[0].length;
    const kv = line.match(/^\s*([^:]+?)\s*:\s*(.*)$/);
    if (sec && indent <= secIndent) sec = sub = null;
    if (sub && indent <= subIndent) sub = null;
    if (!kv) {
      const name = line.trim();
      if (!sec && /^fabric$/i.test(name)) { sec = 'fabric'; secIndent = indent; cur.fabric = { state: null, status: null, cliqueId: null, clusterUuid: null, health: null, extra: {} }; }
      else if (sec === 'fabric' && /^health$/i.test(name)) { sub = 'health'; subIndent = indent; cur.fabric.health = {}; }
      else if (sec === 'fabric') { sub = name; subIndent = indent; }
      continue;
    }
    const [, k, v] = kv, key = norm(k), val = v.trim();
    if (!sec) {
      if (indent <= 4) {
        if (key === 'product name') cur.sku = val;
        else if (key === 'gpu uuid') cur.uuid = val;
        else if (key === 'minor number') cur.minor = val;
      }
      continue;
    }
    const f = cur.fabric;
    if (sub === 'health') {
      const hk = HEALTH_KEYS[key];
      const hv = hk ? healthValue(hk, val) : undefined;
      if (hk && hv !== undefined) f.health[hk] = hv;
      else f.extra[`Health/${k.trim()}`] = val;
    } else if (sub) f.extra[`${sub}/${k.trim()}`] = val;
    else if (FABRIC_KEYS[key]) f[FABRIC_KEYS[key]] = val;
    else f.extra[k.trim()] = val;
  }
  return gpus;
}

// split text on `==> NAME <==` headers (tail/head of several files); text before the first header has host null
export function splitHeaders(text) {
  const parts = [];
  let cur = { host: null, text: [] };
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.match(/^==>\s*(.+?)\s*<==\s*$/);
    if (m) { parts.push(cur); cur = { host: hostFromName(m[1]), text: [] }; continue; }
    cur.text.push(line);
  }
  parts.push(cur);
  return parts.map(p => ({ host: p.host, text: p.text.join('\n') })).filter(p => p.text.trim());
}

// ---- dcgm-exporter /metrics ---------------------------------------------------------------------------------------------

function labels(s) {
  const out = {};
  for (const m of String(s || '').matchAll(/([A-Za-z_][\w]*)\s*=\s*"((?:[^"\\]|\\.)*)"/g)) out[m[1]] = m[2].replace(/\\(.)/g, (x, c) => (c === 'n' ? '\n' : c));
  return out;
}

const F = {
  mask: 'DCGM_FI_DEV_FABRIC_HEALTH_MASK', summary: 'DCGM_FI_DEV_FABRIC_HEALTH_SUMMARY', clique: 'DCGM_FI_DEV_FABRIC_CLIQUE_ID',
  cluster: 'DCGM_FI_DEV_FABRIC_CLUSTER_UUID', manager: 'DCGM_FI_DEV_FABRIC_MANAGER_STATUS',
};
const CLUSTER_LABEL = /^(DCGM_FI_DEV_FABRIC_CLUSTER_UUID|cluster_?uuid)$/i;

// /metrics text → [{ host, index, uuid, sku, mask, summary, managerStatus, cliqueId, clusterUuid, extra }]
export function parseExporter(text, fallbackHost) {
  const byGpu = new Map();
  for (const raw of String(text).split(/\r?\n/)) {
    const l = raw.trim();
    if (!l || l[0] === '#') continue;
    const m = l.match(/^([A-Za-z_:][\w:]*)\s*(?:\{(.*)\})?\s+(\S+)/);
    if (!m) continue;
    const [, name, lab, value] = m, L = labels(lab);
    if (L.gpu == null && L.UUID == null) continue;
    const host = L.Hostname || L.hostname || fallbackHost || null;
    const key = L.UUID ? `uuid:${L.UUID}` : `${host}/${L.gpu}`;
    if (!byGpu.has(key)) byGpu.set(key, { host, index: L.gpu != null && /^\d+$/.test(L.gpu) ? Number(L.gpu) : null, uuid: L.UUID || null, pci: L.pci_bus_id ? L.pci_bus_id.toLowerCase() : null, sku: L.modelName || null, mask: null, summary: null, managerStatus: null, cliqueId: null, clusterUuid: null, extra: {}, fields: new Set() });
    const g = byGpu.get(key);
    for (const [k, v] of Object.entries(L)) if (CLUSTER_LABEL.test(k) && !na(v)) g.clusterUuid = v;
    if (!name.startsWith('DCGM_FI_DEV_FABRIC_')) continue;
    g.fields.add(name);
    if (name === F.mask) g.mask = value;
    else if (name === F.summary) g.summary = value;
    else if (name === F.manager) g.managerStatus = value;
    else if (name === F.clique) g.cliqueId = Number.isSafeInteger(Number(value)) ? String(Number(value)) : value; // 3.2766e+04 is 32766
    else if (name === F.cluster) { const v = L.value || L.uuid || L.cluster_uuid; if (v && !na(v)) g.clusterUuid = v; }
    else g.extra[name] = value;
  }
  return [...byGpu.values()].filter(g => g.fields.size).map(({ fields, ...g }) => ({ ...g, fields: [...fields].sort() }));
}

// ---- inputs -------------------------------------------------------------------------------------------------------------

const isSmi = t => /^==============NVSMI LOG==============/m.test(t) || /^GPU\s+[0-9A-Fa-f]{4,8}:[0-9A-Fa-f]{2}:[0-9A-Fa-f]{2}\.\d\s*$/m.test(t);
const isProm = t => /^\s*(#\s*(HELP|TYPE)\s+)?DCGM_FI_[A-Z0-9_]+/m.test(t);
export function kindOf(text) { const t = String(text); return isSmi(t) ? 'nvidia-smi' : isProm(t) ? 'dcgm-exporter' : null; }

// paths (files or directories, read recursively) → [{ file, text }]; unreadable or unknown files in a directory are
// skipped and named in `skipped`, a named file that is neither is a usage error
export function readInputs(paths) {
  const files = [], skipped = [];
  const walk = (p, named) => {
    let st;
    try { st = fs.statSync(p); } catch (e) { throw new UsageError(`cannot read ${p}: ${e.code || e.message}`); }
    if (st.isDirectory()) { for (const n of fs.readdirSync(p).sort()) if (!n.startsWith('.')) walk(path.join(p, n), false); return; }
    let text;
    try { text = fs.readFileSync(p, 'utf8'); } catch (e) { throw new UsageError(`cannot read ${p}: ${e.code || e.message}`); }
    if (kindOf(text)) files.push({ file: p, text });
    else if (named) throw new UsageError(`${p}: neither nvidia-smi -q text nor dcgm-exporter /metrics text`);
    else skipped.push(p);
  };
  for (const p of paths) walk(p, true);
  return { files, skipped };
}

// ---- verdicts -----------------------------------------------------------------------------------------------------------

const VERDICTS = ['not-registered', 'degraded', 'unknown', 'healthy', 'not-applicable'];
const HEALTH_LABEL = Object.fromEntries(MASK_FIELDS.map(([k, , l]) => [k, l]));
const HARD = ['degradedBandwidth', 'routeUnhealthy'], SOFT = ['routeRecoveryInProgress', 'accessTimeoutRecovery'];
const validUuid = v => (v && !na(v) && !ZERO_UUID.test(String(v).trim()) ? String(v).trim() : null);
const validClique = v => (v != null && /^\d+$/.test(String(v).trim()) ? String(Number(v)) : null);

function verdictOf(g) {
  const reasons = [];
  const h = g.health;
  const trueOf = ks => ks.filter(k => h[k] === true);
  if (g.noFabric && g.mask == null) return { verdict: 'not-applicable', reasons: ['no Fabric section in nvidia-smi -q: not an NVLink-fabric GPU, or a driver too old to report it'] };
  if (g.state) {
    const s = STATES[norm(g.state)];
    if (s === 'Not Supported' || s === 'N/A') return { verdict: 'not-applicable', reasons: [`fabric state ${g.state}: not an NVLink-fabric GPU`] };
    if (s === 'Not Started' || s === 'In Progress') return { verdict: 'not-registered', reasons: [`fabric registration ${s}${g.status && !na(g.status) ? ` (${g.status})` : ''}`] };
    if (s !== 'Completed') return { verdict: 'unknown', reasons: [`fabric state "${g.state}" is not one this reads (Not Supported, Not Started, In Progress, Completed)`] };
    if (!/^success$/i.test(String(g.status || '').trim())) return { verdict: 'not-registered', reasons: [`fabric registration completed with status ${g.status || '(none)'}`] };
  }
  const hard = trueOf(HARD), soft = trueOf(SOFT);
  if (hard.length || soft.length) return { verdict: 'degraded', severity: hard.length ? 'error' : 'warning', reasons: [...hard, ...soft].map(k => HEALTH_LABEL[k]) };
  if (g.maskUnknownBits) reasons.push(`health mask has unknown bits set (${g.mask})`);
  for (const p of g.maskProblems || []) if (!/unknown bits/.test(p)) reasons.push(`health mask: ${p}`);
  if (reasons.length) return { verdict: 'unknown', reasons };
  const reported = MASK_FIELDS.some(([k]) => h[k] != null);
  if (g.state) return { verdict: 'healthy', reasons: reported ? [] : ['registered; the driver reports no health fields'] };
  // dcgm-exporter only: no registration state (the manager status is raw), so the mask decides
  if (reported) return { verdict: 'healthy', reasons: ['from the health mask; registration state not reported'] };
  if (g.mask != null) return g.clusterUuid || g.cliqueId != null ? { verdict: 'unknown', reasons: ['health mask 0: fabric health not supported or not reported on a GPU with a clique'] } : { verdict: 'not-applicable', reasons: ['health mask 0: fabric health not supported'] };
  return { verdict: 'unknown', reasons: [`no health mask; only ${(g.fields || []).join(', ') || 'raw fabric fields'} (reported raw)`] };
}

function mergeHealth(a, b, notes) {
  const out = {};
  for (const [k, , l] of MASK_FIELDS) {
    const x = a[k] ?? null, y = b[k] ?? null;
    out[k] = x === true || y === true ? true : x === false || y === false ? false : null;
    if (x != null && y != null && x !== y) notes.push(`${l}: nvidia-smi says ${x}, the health mask says ${y}; the worse is kept`);
  }
  return out;
}

// ---- the check ----------------------------------------------------------------------------------------------------------

const SEV = ['error', 'warning', 'info'];

// files: [{ file, text }]; host: --host for nvidia-smi text without a header; expect: GPUs per domain; cfg: gpu-health config
export function fabric({ files = [], host = null, expect = null, cfg = DEFAULTS, skipped = [] } = {}) {
  if (!files.length) throw new UsageError('give nvidia-smi -q text or dcgm-exporter /metrics text (files or directories)');
  if (expect != null) {
    const n = /^\d+$/.test(String(expect).trim()) ? Number(expect) : NaN;
    if (!(n > 0)) throw new UsageError(`--expect takes a number of GPUs per NVLink domain, such as 72 (got ${expect})`);
    expect = n;
  }
  const ladder = (cfg.ladder && cfg.ladder.link) || DEFAULTS.ladder.link;
  const modes = (cfg.policy && cfg.policy.actions) || DEFAULTS.policy.actions;
  const act = kinds => kinds.map(kind => ({ kind, mode: modes[kind] || 'approve' }));

  // nvidia-smi sections and exporter GPUs
  const smi = [], dcgm = [], inputs = [];
  const smiNoHeader = files.filter(f => kindOf(f.text) === 'nvidia-smi' && splitHeaders(f.text).some(p => !p.host));
  if (host && smiNoHeader.length > 1) throw new UsageError(`--host names one host, but ${smiNoHeader.length} nvidia-smi files have no "==> host <==" header: name the files after their hosts instead`);
  for (const f of files) {
    const kind = kindOf(f.text);
    if (kind === 'nvidia-smi') {
      const parts = splitHeaders(f.text);
      for (const p of parts) {
        const h = p.host || host || hostFromName(f.file);
        const gs = parseNvidiaSmiQ(p.text, h);
        smi.push(...gs);
        inputs.push({ file: f.file, kind, host: h, hostFrom: p.host ? 'header' : host ? '--host' : 'file name', gpus: gs.length });
      }
    } else if (kind === 'dcgm-exporter') {
      const gs = parseExporter(f.text, host || hostFromName(f.file));
      dcgm.push(...gs);
      inputs.push({ file: f.file, kind, host: [...new Set(gs.map(g => g.host))].join(', ') || null, hostFrom: 'Hostname label, else --host, else file name', gpus: gs.length });
    } else throw new UsageError(`${f.file}: neither nvidia-smi -q text nor dcgm-exporter /metrics text`);
  }

  // one row per GPU, joined on UUID (else host + index)
  const rows = new Map();
  const keyOf = g => (g.uuid ? `uuid:${g.uuid}` : `${g.host}/${g.index}`);
  for (const g of smi) {
    const f = g.fabric || {};
    rows.set(keyOf(g), { host: g.host, index: g.index, uuid: g.uuid, pci: g.pci, sku: g.sku, sources: ['nvidia-smi'],
      state: g.fabric ? f.state : null, noFabric: !g.fabric, status: f.status ?? null, cliqueId: f.cliqueId ?? null, clusterUuid: f.clusterUuid ?? null,
      health: Object.fromEntries(MASK_FIELDS.map(([k]) => [k, (f.health || {})[k] ?? null])),
      mask: null, maskProblems: [], maskUnknownBits: null, summary: null, managerStatus: null, extra: { ...(f.extra || {}) }, notes: [] });
  }
  for (const g of dcgm) {
    const d = g.mask != null ? decodeHealthMask(g.mask) : null;
    const dh = d ? Object.fromEntries(MASK_FIELDS.map(([k]) => [k, d[k]])) : {};
    let r = rows.get(keyOf(g)) || (g.uuid ? null : rows.get(`${g.host}/${g.index}`));
    if (!r) {
      r = { host: g.host, index: g.index, uuid: g.uuid, pci: g.pci, sku: g.sku, sources: [], state: null, status: null, cliqueId: null, clusterUuid: null,
        health: Object.fromEntries(MASK_FIELDS.map(([k]) => [k, null])), mask: null, maskProblems: [], maskUnknownBits: null, summary: null, managerStatus: null, extra: {}, notes: [], fields: g.fields };
      rows.set(keyOf(g), r);
    }
    r.sources.push('dcgm-exporter');
    if (d) { r.health = r.sources.includes('nvidia-smi') ? mergeHealth(r.health, dh, r.notes) : dh; r.mask = d.value; r.maskProblems = d.problems; r.maskUnknownBits = d.unknownBits; }
    r.summary = g.summary; r.managerStatus = g.managerStatus;
    if (r.cliqueId == null && g.cliqueId != null) r.cliqueId = g.cliqueId;
    else if (g.cliqueId != null && validClique(g.cliqueId) !== validClique(r.cliqueId)) r.notes.push(`clique: nvidia-smi ${r.cliqueId}, dcgm-exporter ${g.cliqueId}`);
    if (!validUuid(r.clusterUuid) && g.clusterUuid) r.clusterUuid = g.clusterUuid;
    Object.assign(r.extra, g.extra);
    r.fields = g.fields;
  }

  const gpus = [...rows.values()].map(r => {
    const v = verdictOf(r);
    const cl = validUuid(r.clusterUuid), cq = validClique(r.cliqueId);
    return { host: r.host, index: r.index, uuid: r.uuid, pci: r.pci, sku: r.sku, sources: r.sources, state: r.state, status: r.status,
      cliqueId: r.cliqueId, clusterUuid: r.clusterUuid, health: r.health,
      healthMask: r.mask != null ? { value: r.mask, unknownBits: r.maskUnknownBits, problems: r.maskProblems } : null,
      healthSummaryRaw: r.summary, fabricManagerStatusRaw: r.managerStatus, unrecognized: r.extra,
      verdict: v.verdict, severity: v.verdict === 'degraded' ? v.severity : v.verdict === 'not-registered' ? 'error' : v.verdict === 'unknown' ? 'warning' : null,
      reasons: v.reasons, notes: r.notes, domain: null, domainFrom: null,
      _own: !['not-registered', 'not-applicable'].includes(v.verdict) && cl ? `${cl}/${cq ?? '?'}` : null };
  }).sort((a, b) => String(a.host).localeCompare(String(b.host)) || (a.index ?? 0) - (b.index ?? 0));

  // domains: registered GPUs by their own ClusterUUID + CliqueId; an unregistered GPU joins its host's one domain
  const hostDomains = new Map();
  for (const g of gpus) if (g._own) { if (!hostDomains.has(g.host)) hostDomains.set(g.host, new Set()); hostDomains.get(g.host).add(g._own); }
  for (const g of gpus) {
    if (g.verdict === 'not-applicable') continue;
    if (g._own) { g.domain = g._own; g.domainFrom = 'reported'; continue; }
    const hd = hostDomains.get(g.host);
    if (hd && hd.size === 1) { g.domain = [...hd][0]; g.domainFrom = 'host'; }
  }

  const findings = [];
  const add = f => findings.push({ host: null, gpu: null, uuid: null, domain: null, actions: [], url: null, ...f });
  const where = g => `${g.host} GPU ${g.index}${g.uuid ? ` (${g.uuid})` : ''}`;
  const ladderText = `${ladder.join(' → ')}`;

  for (const g of gpus) {
    const base = { host: g.host, gpu: g.index, uuid: g.uuid, domain: g.domain };
    if (g.verdict === 'not-registered') {
      const pending = /In Progress/i.test(String(g.state));
      add({ ...base, severity: 'error', rule: 'not-registered', message: `${where(g)}: ${g.reasons.join('; ')}. It cannot join the NVLink domain (IMEX / ComputeDomain), so jobs that need the whole domain cannot use it.`,
        fix: pending ? `re-check in a few minutes; if it stays In Progress, the link ladder: ${ladderText} (each behind the approval policy)` : `check the fabric manager / NVLink subnet manager and IMEX on ${g.host}, then the link ladder: ${ladderText} (each behind the approval policy)`,
        actions: act(ladder), url: SOURCES.nvml });
    } else if (g.verdict === 'degraded') {
      const hard = g.severity === 'error';
      add({ ...base, severity: g.severity, rule: g.health.degradedBandwidth ? 'bandwidth-degraded' : g.health.routeUnhealthy ? 'route-unhealthy' : g.health.routeRecoveryInProgress ? 'route-recovery' : 'access-timeout-recovery',
        message: `${where(g)}: ${g.reasons.join(', ')}. ${hard ? 'Every tensor-parallel group it is in runs at its pace.' : 'The fabric is recovering; collectives on it may stall until it does.'}`,
        fix: hard ? `keep large synchronous jobs off it (avoid-large-jobs), then the link ladder: ${ladderText} (each behind the approval policy)` : `re-check; if it persists, the link ladder: ${ladderText}`,
        actions: hard ? act(['avoid-large-jobs', ...ladder]) : act(ladder), url: SOURCES.nvml });
    } else if (g.verdict === 'unknown') {
      add({ ...base, severity: 'warning', rule: g.healthMask && g.healthMask.unknownBits ? 'unknown-mask-bits' : 'unknown', message: `${where(g)}: ${g.reasons.join('; ')}. Its fabric health is not known, not healthy.`,
        fix: g.healthMask && g.healthMask.unknownBits ? 'compare with nvidia-smi -q on the host (newer drivers report more health fields than this decodes)' : 'give nvidia-smi -q from the host, or export DCGM_FI_DEV_FABRIC_HEALTH_MASK (opt-in since dcgm-exporter 4.8.4)', url: g.healthMask && g.healthMask.unknownBits ? SOURCES.nvml : SOURCES.exporter });
    }
    const unrec = Object.entries(g.unrecognized).filter(([k]) => !k.startsWith('DCGM_'));
    if (unrec.length) add({ ...base, severity: 'info', rule: 'unrecognized-field', message: `${where(g)}: fabric fields this does not read: ${unrec.map(([k, v]) => `${k} = ${v}`).join(', ')}. They do not change the verdict.`, fix: 'read them on the host; a newer driver may report more than this decodes' });
    for (const n of g.notes.filter(n => /says|clique:/.test(n))) add({ ...base, severity: 'warning', rule: 'source-conflict', message: `${where(g)}: ${n}.`, fix: 'the two readings were taken at different times or disagree; re-collect both' });
  }

  // a host whose GPUs report different domains: a partition inside the host
  for (const [h, ds] of hostDomains) {
    if (ds.size < 2) continue;
    const per = [...ds].map(d => `${d}: GPU ${gpus.filter(g => g.host === h && g._own === d).map(g => g.index).join(', ')}`);
    add({ severity: 'error', rule: 'host-split', host: h, message: `${h}'s GPUs report ${ds.size} NVLink domains (${per.join('; ')}). A host's GPUs normally share one domain; a job placed on the whole host cannot use NVLink across them.`,
      fix: `check the NVLink partition configuration and the fabric manager on ${h}, then ${ladder[0]} (behind the approval policy)`, actions: act([ladder[0]]) });
  }

  // domains
  const dm = new Map();
  for (const g of gpus) if (g.domain) { if (!dm.has(g.domain)) dm.set(g.domain, []); dm.get(g.domain).push(g); }
  const clusters = new Map();
  for (const id of dm.keys()) { const [cl, cq] = id.split('/'); if (!clusters.has(cl)) clusters.set(cl, new Set()); clusters.get(cl).add(cq); }
  const domains = [...dm.entries()].map(([id, gs]) => {
    const [cl, cq] = id.split('/');
    const healthy = gs.filter(g => g.verdict === 'healthy').length;
    const d = { id, clusterUuid: cl, cliqueId: cq === '?' ? null : cq, gpus: gs.length, healthy, hosts: [...new Set(gs.map(g => g.host))].sort(),
      notHealthy: gs.filter(g => g.verdict !== 'healthy').map(g => ({ host: g.host, gpu: g.index, uuid: g.uuid, verdict: g.verdict, why: g.reasons.join('; ') })),
      split: clusters.get(cl).size > 1, expect, short: expect != null && gs.length < expect, missing: expect != null ? Math.max(0, expect - gs.length) : null };
    if (expect != null && gs.length < expect) add({ severity: 'error', rule: 'domain-short', domain: id, message: `NVLink domain ${id} has ${gs.length} of the ${expect} GPUs expected (${healthy} healthy) on ${d.hosts.length} host${d.hosts.length === 1 ? '' : 's'}: ${expect - gs.length} missing.`, fix: 'find the missing GPUs: hosts not given here, trays out of the rack, or GPUs the driver no longer sees' });
    if (expect != null && gs.length > expect) add({ severity: 'warning', rule: 'domain-over', domain: id, message: `NVLink domain ${id} has ${gs.length} GPUs, more than the ${expect} expected.`, fix: 'check --expect, and whether two racks report the same ClusterUUID and CliqueId' });
    return d;
  }).sort((a, b) => a.id.localeCompare(b.id));

  // a ClusterUUID whose GPUs report several CliqueIds: the domain is split into partitions
  for (const [cl, cqs] of clusters) {
    if (cqs.size < 2) continue;
    const parts = [...cqs].sort().map(cq => { const d = domains.find(x => x.id === `${cl}/${cq}`); return `clique ${cq}: ${d.gpus} GPU${d.gpus === 1 ? '' : 's'} on ${d.hosts.join(', ')}`; });
    add({ severity: 'warning', rule: 'cluster-split', domain: cl, message: `NVLink cluster ${cl} is split into ${cqs.size} cliques (${parts.join('; ')}). A job cannot use NVLink across cliques. Deliberate NVLink partitions look the same: compare with the partition plan.`,
      fix: `if the partitions are not deliberate, check the fabric manager / NVLink subnet manager of the rack, then ${ladder[0]} on the hosts of the smaller clique (behind the approval policy)`, actions: act([ladder[0]]) });
  }
  if (skipped.length) add({ severity: 'info', rule: 'skipped-file', message: `skipped ${skipped.length} file${skipped.length === 1 ? '' : 's'} that are neither nvidia-smi -q nor dcgm-exporter text: ${skipped.slice(0, 5).join(', ')}${skipped.length > 5 ? ', …' : ''}`, fix: 'nothing, unless one of them should have been read' });

  findings.sort((a, b) => SEV.indexOf(a.severity) - SEV.indexOf(b.severity));
  const count = v => gpus.filter(g => g.verdict === v).length;
  const applicable = gpus.length - count('not-applicable');
  const sev = s => findings.filter(f => f.severity === s).length;
  const summary = { hosts: new Set(gpus.map(g => g.host)).size, gpus: gpus.length, applicable, healthy: count('healthy'), degraded: count('degraded'), notRegistered: count('not-registered'),
    unknown: count('unknown'), notApplicable: count('not-applicable'), usableShare: applicable ? +(count('healthy') / applicable).toFixed(4) : null,
    domains: domains.length, unassigned: gpus.filter(g => !g.domain && g.verdict !== 'not-applicable').length, splitClusters: [...clusters.values()].filter(s => s.size > 1).length,
    splitHosts: [...hostDomains.values()].filter(s => s.size > 1).length, shortDomains: domains.filter(d => d.short).length, expect,
    errors: sev('error'), warnings: sev('warning'), infos: sev('info') };
  summary.ok = !summary.degraded && !summary.notRegistered && !summary.errors;
  return { kind: 'gpu-health.fabric', summary, inputs, gpus: gpus.map(({ _own, ...g }) => g), domains, findings };
}

// ---- text ---------------------------------------------------------------------------------------------------------------

const tri = v => (v === true ? 'TRUE' : v === false ? 'false' : '-');
const pctTxt = v => (v == null ? 'n/a' : `${(v * 100).toFixed(1)}%`);
const short = id => (id && id.length > 22 ? `${id.slice(0, id.startsWith('GPU-') ? 12 : 8)}…` : id || '-');

export function fabricText(r) {
  const s = r.summary, L = [];
  const nSmi = r.inputs.filter(i => i.kind === 'nvidia-smi').length, nProm = r.inputs.filter(i => i.kind === 'dcgm-exporter').length;
  L.push(`fabric: NVLink fabric of ${s.gpus} GPU${s.gpus === 1 ? '' : 's'} on ${s.hosts} host${s.hosts === 1 ? '' : 's'} (${nSmi} nvidia-smi -q section${nSmi === 1 ? '' : 's'}, ${nProm} dcgm-exporter scrape${nProm === 1 ? '' : 's'}); ${s.domains} NVLink domain${s.domains === 1 ? '' : 's'}`);
  L.push('');
  const head = ['host', 'gpu', 'uuid', 'state', 'status', 'clique', 'cluster', 'bw-degr', 'route-recov', 'route-unhl', 'atimeout', 'verdict'];
  const rows = r.gpus.map(g => [g.host || '-', String(g.index ?? '-'), short(g.uuid), g.state || '-', g.status || '-', g.cliqueId ?? '-', short(g.clusterUuid), tri(g.health.degradedBandwidth), tri(g.health.routeRecoveryInProgress), tri(g.health.routeUnhealthy), tri(g.health.accessTimeoutRecovery), g.verdict + (g.healthMask ? ` (mask ${g.healthMask.value})` : '')]);
  const w = head.map((h, i) => Math.max(h.length, ...rows.map(x => String(x[i]).length)));
  const line = x => '  ' + x.map((c, i) => (i === x.length - 1 ? c : String(c).padEnd(w[i]))).join('  ');
  L.push(line(head));
  for (const x of rows) L.push(line(x));
  if (r.domains.length) L.push('');
  for (const d of r.domains) {
    L.push(`NVLink domain ${short(d.clusterUuid)} / clique ${d.cliqueId ?? '?'}: ${d.gpus} GPU${d.gpus === 1 ? '' : 's'} on ${d.hosts.length} host${d.hosts.length === 1 ? '' : 's'}, ${d.healthy} healthy${d.split ? '; cluster split into several cliques' : ''}${d.expect != null ? `; expect ${d.expect}${d.short ? `: ${d.missing} short` : d.gpus > d.expect ? ': more than expected' : ': complete'}` : ''}`);
    for (const n of d.notHealthy) L.push(`    ${n.host} GPU ${n.gpu}: ${n.verdict}${n.why ? ` (${n.why})` : ''}`);
  }
  if (s.unassigned) L.push(`${s.unassigned} GPU${s.unassigned === 1 ? '' : 's'} in no domain (no ClusterUUID / CliqueId reported, and the host gives none)`);
  if (r.findings.length) L.push('');
  for (const f of r.findings) {
    L.push(`${f.severity.toUpperCase().padEnd(7)} ${f.rule.padEnd(18)} ${f.host != null ? `${f.host}${f.gpu != null ? ` GPU ${f.gpu}` : ''}` : f.domain || ''}`);
    L.push(`        ${f.message}`);
    L.push(`        fix: ${f.fix}`);
    if (f.actions.length) L.push(`        suggested actions (text only, nothing is run): ${f.actions.map(a => `${a.kind} [${a.mode}]`).join(' → ')}`);
  }
  L.push('', `fleet: ${s.healthy} of ${s.applicable} NVLink-fabric GPUs (${pctTxt(s.usableShare)}) fully usable on the fabric; ${s.degraded} degraded, ${s.notRegistered} not registered, ${s.unknown} unknown; ${s.notApplicable} not applicable (no NVLink fabric)`);
  L.push(`${s.errors} error${s.errors === 1 ? '' : 's'}, ${s.warnings} warning${s.warnings === 1 ? '' : 's'}, ${s.infos} info${s.ok ? '' : '; --fail exits 3'}`);
  return L.join('\n') + '\n';
}

export { VERDICTS };
