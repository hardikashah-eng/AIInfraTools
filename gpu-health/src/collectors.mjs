// `gpu-health collectors`: what the dcgm-exporter you run collects, checked against what gpu-health's checks read and
// against the exporter's own rules, before a health check goes quietly blind.
//
// dcgm-exporter exports only the fields its collector list names (a three-column CSV: field, Prometheus type, help;
// or the v1 YAML config's `metrics.fields`). A field left out is not exported, and a check that reads it has nothing to
// say: gpu-health reports no ECC problem because it sees no ECC field, not because the ECC counters are clean. This
// reads the collector CSVs, ConfigMaps and exporter manifests you already have and reports:
//   - which gpu-health checks the list leaves blind, derived from the NVIDIA exporter mapping in vendors.mjs and the
//     check → field table (CHECKS), so the answer follows the code rather than a hand-kept list;
//   - lines dcgm-exporter refuses (not three columns, an unknown type) and fields 4.8.4 removed (the exporter fails to
//     start with them);
//   - fields 4.10.0 renamed in its shipped collectors (the CSV keeps exporting the old name);
//   - per exporter manifest: the collector file it loads (flag, env, --config-file, a mounted ConfigMap or a built-in
//     preset), its version from the image tag, and whether Kubernetes mode is on (without it no series names a pod);
//   - with --scrape, fields the list names that the exporter does not export (profiling fields on GPUs without DCP
//     support, a different exporter version's names), so the check is blind in practice.
// Read-only: it never writes the files or talks to the exporter.
import path from 'node:path';
import { parseYamlDocs } from './yaml.mjs';
import { VENDORS, CHECKS } from './vendors.mjs';
import { RENAME_BY_FROM } from './metric-renames.mjs';
import { CANONICAL, LEGACY, SOURCES as DCGM_SOURCES } from './dcgm-canonical.mjs';
import { parseScrape, nearMatch, UsageError } from './metrics-lint.mjs';

export { UsageError };

export const SOURCES = {
  cli: 'https://docs.nvidia.com/datacenter/dcgm/latest/reference/command-line-reference/dcgm-exporter.html',
  notes: 'https://docs.nvidia.com/datacenter/dcgm/latest/release-notes/dcgm-exporter.html',
};

// what dcgm-exporter accepts in the type column (command-line reference, FILES)
export const TYPES = ['counter', 'gauge', 'untyped', 'label'];
// the collector presets shipped in the container (command-line reference, FILES); their contents vary by version
export const PRESETS = ['default-counters.csv', 'dcp-metrics-included.csv', '1.x-compatibility-metrics.csv'];
export const DEFAULT_COLLECTORS = '/etc/dcgm-exporter/default-counters.csv';

// dcgm-exporter 4.8.4 removed the retired PCIe throughput fields; custom collector lists that name them fail
export const RETIRED = {
  DCGM_FI_DEV_PCIE_TX_THROUGHPUT: 'DCGM_FI_PROF_PCIE_TX_BYTES',
  DCGM_FI_DEV_PCIE_RX_THROUGHPUT: 'DCGM_FI_PROF_PCIE_RX_BYTES',
};
const RETIRED_IN = [4, 8, 4];

// gpu-health's checks and the DCGM fields that feed each one: the NVIDIA mapping's sample field → CHECKS. The throttle
// bitmask is decoded in ingest into throttle and powerBrake; XID is the fault signal.
// A config's ingest.mappings.nvidia (fields mapped to other names) counts like the built-in mapping.
export function requirements(vendors = VENDORS, mappings = {}) {
  const over = (mappings && mappings.nvidia) || {};
  const m = Object.assign({}, vendors.nvidia.mapping, over, { fields: Object.assign({}, vendors.nvidia.mapping.fields, over.fields || {}) }), byField = {};
  // a DCGM canonical name the mapping reads the same as its legacy name is not a field of its own: it satisfies the
  // legacy name's place (`canonical`: legacy → canonical), so messages keep naming the fields the default lists use
  const canonical = {};
  for (const [name, [field]] of Object.entries(m.fields)) {
    const legacy = LEGACY[name];
    if (legacy && m.fields[legacy] && m.fields[legacy][0] === field) { canonical[legacy] = name; continue; }
    for (const f of field === 'clockReasons' ? ['throttle', 'powerBrake'] : [field]) (byField[f] = byField[f] || []).push(name);
  }
  const out = Object.entries(CHECKS).map(([check, fields]) => {
    const names = [...new Set(fields.flatMap(f => byField[f] || []))];
    const aliases = Object.fromEntries(names.filter(n => canonical[n]).map(n => [n, canonical[n]]));
    return { check, fields: names, ...(Object.keys(aliases).length ? { canonical: aliases } : {}) };
  }).filter(r => r.fields.length);
  if (m.fault) out.push({ check: 'faults', fields: [m.fault] });
  return out;
}

const WHY = {
  faults: 'XID errors are how gpu-health sees hard faults: a GPU off the bus, uncorrectable ECC, NVLink and firmware errors. Without them no GPU is ever drained or quarantined for a fault.',
  ecc: 'ECC error counters: rising single-bit errors are the early warning, double-bit errors the hard fault.',
  rowRemap: 'Row remapping: a pending remap needs a GPU reset; a failed remap means the GPU should be replaced.',
  utilization: 'Tensor, SM and HBM activity: idle and oversized jobs, and what a fix would save.',
  memory: 'Memory used: oversized jobs and what a smaller GPU or a MIG slice would save.',
  temperature: 'GPU temperature: thermal trouble before it throttles or trips.',
  hbmTemperature: 'HBM temperature.',
  power: 'Power draw.',
  throttle: 'Clock event reasons: thermal and power-brake slowdowns.',
  pcie: 'PCIe link width and generation: a link that trained down.',
  interconnect: 'NVLink CRC errors: a link going bad.',
};

// ---- inputs -----------------------------------------------------------------------------------------------------------

const looksCsv = t => /^\s*#?\s*DCGM_[A-Z0-9_]+\s*,/m.test(String(t));

// a collector CSV → { fields: [{ name, type, help, line }], issues: [{ rule, severity, line, field?, message, fix }] }
export function parseCollectorCsv(text) {
  const fields = [], issues = [];
  String(text).split(/\r?\n/).forEach((raw, i) => {
    const l = raw.trim();
    if (!l || l.startsWith('#')) return;
    const cols = l.split(',');
    const name = cols[0].trim();
    if (cols.length < 3) {
      issues.push({ rule: 'malformed', severity: 'error', line: i + 1, field: name || null, message: `line ${i + 1} has ${cols.length} column${cols.length === 1 ? '' : 's'}; dcgm-exporter reads exactly three (field, type, help) and does not load this list.`, fix: 'write the line as FIELD, gauge|counter|untyped|label, help text' });
      return;
    }
    // the help text may itself contain commas: everything after the second comma is help
    const type = cols[1].trim().toLowerCase(), help = cols.slice(2).join(',').trim();
    if (!TYPES.includes(type)) issues.push({ rule: 'bad-type', severity: 'error', line: i + 1, field: name, message: `${name} has the type "${cols[1].trim()}"; dcgm-exporter accepts ${TYPES.join(', ')}.`, fix: 'use gauge for levels, counter for cumulative totals, label to attach the value as a label' });
    if (!/^DCGM_(FI|EXP)_[A-Z0-9_]+$/.test(name)) issues.push({ rule: 'unknown-field', severity: 'warning', line: i + 1, field: name, message: `${name} is not a DCGM field name (DCGM_FI_… or the exporter's own DCGM_EXP_…).`, fix: 'check the spelling against the DCGM field list of the version you run' });
    fields.push({ name, type, help, line: i + 1 });
  });
  return { fields, issues };
}

// the v1 YAML startup config (--config-file): metrics.fields inline, or metrics.file naming a CSV
function fromExporterConfig(d) {
  const m = d.metrics || {};
  if (Array.isArray(m.fields)) {
    const fields = [], issues = [];
    m.fields.forEach((f, i) => {
      const name = String((f && f.name) || ''), type = String((f && f.prometheusType) || '').toLowerCase();
      if (!name) { issues.push({ rule: 'malformed', severity: 'error', line: null, field: null, message: `metrics.fields[${i}] has no name; dcgm-exporter refuses the config.`, fix: 'give every entry name, prometheusType and help' }); return; }
      if (!TYPES.includes(type)) issues.push({ rule: 'bad-type', severity: 'error', line: null, field: name, message: `${name} has prometheusType "${(f && f.prometheusType) ?? ''}"; dcgm-exporter accepts ${TYPES.join(', ')}.`, fix: 'use gauge, counter, untyped or label' });
      fields.push({ name, type, help: String((f && f.help) || ''), line: null });
    });
    return { fields, issues };
  }
  return { file: typeof m.file === 'string' ? m.file : null };
}

const isWorkload = d => d && typeof d === 'object' && typeof d.kind === 'string' && /^(DaemonSet|Deployment|StatefulSet|Pod|Job)$/.test(d.kind);

// every dcgm-exporter container in a workload, with its pod's volumes
function exporterContainers(d) {
  const spec = d.kind === 'Pod' ? d.spec : d.spec && d.spec.template && d.spec.template.spec;
  if (!spec) return [];
  return (spec.containers || []).filter(c => c && (/dcgm-exporter/.test(String(c.image || '')) || [].concat(c.command || []).some(x => /dcgm-exporter/.test(String(x)))))
    .map(c => ({ c, volumes: spec.volumes || [], workload: `${d.kind}/${(d.metadata && d.metadata.namespace) ? d.metadata.namespace + '/' : ''}${(d.metadata && d.metadata.name) || '?'}` }));
}

// "4.5.1-4.8.0-ubuntu22.04" → exporter 4.8.0 (tags are <dcgm-version>-<dcgm-exporter-version>[-variant])
export function exporterVersion(image) {
  const tag = String(image || '').split('@')[0].split('/').pop().split(':')[1];
  const m = tag && /^\d+\.\d+\.\d+-(\d+)\.(\d+)\.(\d+)/.exec(tag);
  return m ? m.slice(1, 4).map(Number) : null;
}
export const parseVersion = v => { const m = /^v?(\d+)\.(\d+)(?:\.(\d+))?$/.exec(String(v || '').trim()); return m ? [Number(m[1]), Number(m[2]), Number(m[3] || 0)] : null; };
const atLeast = (v, w) => { for (let i = 0; i < 3; i++) if (v[i] !== w[i]) return v[i] > w[i]; return true; };
const vstr = v => (v ? v.join('.') : null);

// flags and env of one exporter container: -f/--collectors, -k/--kubernetes, --config-file, --configmap-data
function exporterSettings(c) {
  const argv = [].concat(c.command || [], c.args || []).map(String).flatMap(a => (/\s/.test(a.trim()) ? a.trim().split(/\s+/) : [a]));
  const env = Object.fromEntries((c.env || []).filter(e => e && e.name).map(e => [e.name, 'value' in e ? String(e.value) : null]));
  const flag = names => {
    for (let i = 0; i < argv.length; i++) {
      for (const n of names) {
        if (argv[i] === n) return argv[i + 1] ?? '';
        if (argv[i].startsWith(n + '=')) return argv[i].slice(n.length + 1);
      }
    }
    return undefined;
  };
  const boolFlag = names => argv.some(a => names.includes(a) || names.some(n => a === n + '=true'));
  const kOff = argv.some(a => /^--?(k|kubernetes)=false$/.test(a));
  const truthy = v => v != null && /^(1|true|yes)$/i.test(v);
  return {
    collectors: flag(['-f', '--collectors']) ?? env.DCGM_EXPORTER_COLLECTORS ?? null,
    configFile: flag(['--config-file']) ?? env.DCGM_EXPORTER_CONFIG_FILE ?? null,
    configmapData: flag(['--configmap-data']) ?? env.DCGM_EXPORTER_CONFIGMAP_DATA ?? null,
    kubernetes: !kOff && (boolFlag(['-k', '--kubernetes']) || truthy(env.DCGM_EXPORTER_KUBERNETES)),
    kubernetesFrom: boolFlag(['-k', '--kubernetes']) ? 'flag' : truthy(env.DCGM_EXPORTER_KUBERNETES) ? 'DCGM_EXPORTER_KUBERNETES' : null,
    mounts: (c.volumeMounts || []).filter(m => m && m.mountPath),
  };
}

// one file → collector sources (CSV, ConfigMap keys, v1 configs) and exporter instances (workload containers)
export function loadFile(text, file) {
  const name = path.basename(file);
  const t = String(text);
  if (!t.trim()) throw new UsageError(`${file}: empty`);
  if (/^#\s*(HELP|TYPE)\s/m.test(t) && !looksCsv(t)) throw new UsageError(`${file}: looks like Prometheus /metrics text; give it with --scrape`);
  if (looksCsv(t) && !/^\s*(apiVersion|kind|version|metrics|data|items):/m.test(t)) {
    return { sources: [{ id: name, file, kind: 'csv', key: name, ...parseCollectorCsv(t) }], exporters: [] };
  }
  let docs;
  if (/^\s*[{[]/.test(t)) {
    try { const v = JSON.parse(t); docs = Array.isArray(v) ? v : [v]; } catch { /* YAML flow: below */ }
  }
  if (!docs) {
    try { docs = parseYamlDocs(t); } catch (e) { throw new UsageError(`${file}: not a collector CSV, JSON or YAML (${e.message})`); }
  }
  docs = docs.flatMap(d => (d && d.kind === 'List' && Array.isArray(d.items) ? d.items : [d])).filter(d => d && typeof d === 'object');
  const sources = [], exporters = [];
  for (const d of docs) {
    if (d.kind === 'ConfigMap') {
      const cm = `${(d.metadata && d.metadata.namespace) ? d.metadata.namespace + '/' : ''}${(d.metadata && d.metadata.name) || '?'}`;
      for (const [k, v] of Object.entries(d.data || {})) {
        if (typeof v !== 'string') continue;
        if (looksCsv(v)) sources.push({ id: `ConfigMap ${cm} ${k}`, file, kind: 'configmap', configMap: (d.metadata && d.metadata.name) || null, key: k, ...parseCollectorCsv(v) });
        else if (/^\s*version:\s*\d/m.test(v) && /^\s*metrics:/m.test(v)) {
          try { const y = parseYamlDocs(v)[0]; if (y) sources.push(configSource(y, `ConfigMap ${cm} ${k}`, file, { configMap: (d.metadata && d.metadata.name) || null, key: k })); } catch { /* not a config */ }
        }
      }
    } else if (d.version != null && d.metrics && typeof d.metrics === 'object') {
      sources.push(configSource(d, name, file, { key: name }));
    } else if (isWorkload(d)) {
      for (const x of exporterContainers(d)) exporters.push({ file, workload: x.workload, container: x.c.name || '?', image: x.c.image || null, volumes: x.volumes, ...exporterSettings(x.c) });
    }
  }
  if (!sources.length && !exporters.length) throw new UsageError(`${file}: no collector list (a dcgm-exporter CSV, a ConfigMap holding one, a v1 YAML config) and no dcgm-exporter container`);
  return { sources, exporters };
}

function configSource(d, id, file, extra) {
  if (Number(d.version) !== 1) return { id, file, kind: 'config', ...extra, fields: [], issues: [{ rule: 'unsupported-config', severity: 'info', line: null, field: null, message: `config schema version ${d.version} is not read here (only version 1 is documented); its fields are not checked.`, fix: 'give the collector CSV it loads instead' }], unread: true };
  const r = fromExporterConfig(d);
  if (r.fields) return { id, file, kind: 'config', ...extra, ...r };
  return { id, file, kind: 'config', ...extra, fields: [], issues: [], points: r.file };
}

// ---- resolution: which collector list each exporter loads ----------------------------------------------------------------

function resolveExporter(x, sources) {
  // a v1 config names the source, unless an explicit --collectors or --configmap-data replaces it
  let file = x.collectors, via = x.collectors != null ? 'collectors flag or DCGM_EXPORTER_COLLECTORS' : null;
  if (x.configmapData) {
    const cmName = String(x.configmapData).split(':').pop();
    const s = sources.find(z => z.kind === 'configmap' && z.configMap === cmName);
    return s ? { source: s, via: `--configmap-data ${x.configmapData}` } : { source: null, via: `--configmap-data ${x.configmapData}`, missing: `ConfigMap ${cmName} was not given` };
  }
  if (file == null && x.configFile) {
    const cfg = byPath(x, sources, x.configFile);
    if (cfg && cfg.fields && cfg.fields.length) return { source: cfg, via: `--config-file ${x.configFile}` };
    if (cfg && cfg.points) { file = cfg.points; via = `--config-file ${x.configFile} → metrics.file`; }
    else if (!cfg) return { source: null, via: `--config-file ${x.configFile}`, missing: `the config file ${x.configFile} was not given` };
  }
  if (file == null) { file = DEFAULT_COLLECTORS; via = 'default'; }
  const s = byPath(x, sources, file);
  if (s) return { source: s, via, path: file };
  const base = path.posix.basename(file);
  if (PRESETS.includes(base) && path.posix.dirname(file) === '/etc/dcgm-exporter') return { source: null, via, path: file, preset: base };
  return { source: null, via, path: file, missing: `the collector file ${file} was not given` };
}

// a path inside the container → a mounted ConfigMap key given, else a given file with the same name
function byPath(x, sources, p) {
  for (const m of x.mounts) {
    const vol = x.volumes.find(v => v && v.name === m.name && v.configMap);
    if (!vol) continue;
    const cm = vol.configMap.name;
    const key = m.subPath ? (m.mountPath === p ? m.subPath : null) : (path.posix.dirname(p) === m.mountPath.replace(/\/+$/, '') ? path.posix.basename(p) : null);
    if (!key) continue;
    // items: may remap a key to another path
    const item = (vol.configMap.items || []).find(i => i && i.path === key);
    const s = sources.find(z => z.configMap === cm && z.key === (item ? item.key : key));
    if (s) return s;
  }
  const base = path.posix.basename(p);
  return sources.find(z => (z.kind === 'csv' || z.kind === 'config') && z.key === base) || null;
}

// ---- checks -----------------------------------------------------------------------------------------------------------

const SEVERITIES = ['error', 'warning', 'info'];

export function collectors({ files = [], scrapes = [], exporterVersion: given = null, vendors = VENDORS, mappings = {} } = {}) {
  if (!files.length) throw new UsageError('give one or more collector CSVs, ConfigMaps, exporter configs or dcgm-exporter manifests');
  const loaded = files.map(f => loadFile(f.text, f.file));
  const sources = loaded.flatMap(l => l.sources), exporters = loaded.flatMap(l => l.exporters);
  const sc = scrapes.map(s => parseScrape(s.text, s.file));
  const exported = new Set(sc.flatMap(s => [...s.names]));
  const forced = given != null ? parseVersion(given) : null;
  if (given != null && !forced) throw new UsageError(`--exporter-version takes a version such as 4.8.4 (got ${given})`);
  const reqs = requirements(vendors, mappings);
  const findings = [];
  const add = f => findings.push({ source: null, exporter: null, field: null, url: null, ...f });

  // which exporters load which source, and at which version
  const users = new Map();
  const exporterRows = exporters.map(x => {
    const r = resolveExporter(x, sources);
    const version = forced || exporterVersion(x.image);
    const id = `${x.workload} ${x.container}`;
    if (r.source) { if (!users.has(r.source)) users.set(r.source, []); users.get(r.source).push({ id, version }); }
    if (r.preset) add({ severity: 'info', rule: 'preset', exporter: id, message: `${id} loads the built-in preset ${r.path}; its contents depend on the exporter version${version ? ` (${vstr(version)})` : ''}, so nothing here says which checks it covers.`, fix: `give the ${r.preset} of that exporter release (etc/${r.preset} in the dcgm-exporter repository at the matching tag), or mount your own list with -f`, url: SOURCES.cli });
    if (r.missing) add({ severity: 'warning', rule: 'source-missing', exporter: id, message: `${id} loads ${r.path || r.via}, but ${r.missing}; its coverage is unknown, not complete.`, fix: 'give the ConfigMap or CSV it loads', url: SOURCES.cli });
    if (!x.kubernetes) add({ severity: 'warning', rule: 'no-pod-attribution', exporter: id, message: `${id} runs without Kubernetes mode (-k / DCGM_EXPORTER_KUBERNETES; off by default), so no series names the pod on a GPU: gpu-health's per-job receipts and savings, and fleetops impact and logs, cannot tie a GPU's samples to the job on it.`, fix: 'add -k (or DCGM_EXPORTER_KUBERNETES=true) and mount the kubelet pod-resources socket', url: SOURCES.cli });
    return { id, file: x.file, image: x.image, version: vstr(version), versionFrom: forced ? '--exporter-version' : version ? 'image tag' : null, collectors: r.path || null, via: r.via, source: r.source ? r.source.id : null, preset: r.preset || null, kubernetes: x.kubernetes, kubernetesFrom: x.kubernetesFrom };
  });

  const checks = [];
  for (const s of sources) {
    for (const i of s.issues) add({ ...i, source: s.id, url: SOURCES.cli });
    if (s.unread) continue;
    const seen = new Map();
    for (const f of s.fields) {
      if (seen.has(f.name)) add({ severity: 'warning', rule: 'duplicate', source: s.id, field: f.name, message: `${f.name} is listed twice (lines ${seen.get(f.name) ?? '?'} and ${f.line ?? '?'}).`, fix: 'keep one line', url: SOURCES.cli });
      else seen.set(f.name, f.line);
    }
    const collected = new Set(s.fields.filter(f => f.type !== 'label').map(f => f.name));
    const versions = (users.get(s) || []).map(u => u.version);
    if (forced) versions.push(forced);
    const known = versions.filter(Boolean);
    // retired fields: 4.8.4 and later fail with them
    for (const f of s.fields) {
      const to = RETIRED[f.name];
      if (!to) continue;
      const failing = known.some(v => atLeast(v, RETIRED_IN)), before = known.length && known.every(v => !atLeast(v, RETIRED_IN));
      add({ severity: failing ? 'error' : 'warning', rule: 'retired', source: s.id, field: f.name,
        message: failing ? `dcgm-exporter 4.8.4 removed the retired PCIe throughput fields and fails with a collector list that names them; ${s.id} names ${f.name} and runs on ${known.filter(v => atLeast(v, RETIRED_IN)).map(vstr).join(', ')}.`
          : before ? `${f.name} is a retired PCIe throughput field. It works on ${known.map(vstr).join(', ')}; dcgm-exporter 4.8.4 removed these fields, and this list stops the exporter from starting once it is upgraded.`
            : `${f.name} is a retired PCIe throughput field; dcgm-exporter 4.8.4 removed these fields and fails with a list that names them (the exporter version is unknown here: give the manifest or --exporter-version).`,
        fix: `replace it with ${to} (bytes per second from the profiling module; 4.10.0 ships it as ${to}_PER_SECOND)`, url: SOURCES.notes });
    }
    // 4.10.0 renamed fields in its shipped collectors; a custom list keeps the old name
    for (const f of s.fields) {
      const r = RENAME_BY_FROM[f.name];
      if (r && /^dcgm-exporter/.test(r.release)) add({ severity: 'info', rule: 'old-name', source: s.id, field: f.name, message: `${r.release} ships ${f.name} as ${r.to}; this list keeps exporting ${f.name}, so dashboards and alerts written for the new collectors find nothing here (and the reverse).`, fix: `pick one name across the fleet; run gpu-health metrics-lint on the dashboards against a scrape`, url: r.source });
    }
    // DCGM 4.6/4.7 canonical names: one field listed under both names, and a canonical name gpu-health doesn't read
    // where it reads the legacy one
    const read = new Set(reqs.flatMap(q => [...q.fields, ...Object.values(q.canonical || {})]));
    // listed under a name DCGM 4.6/4.7 deprecated: reported per source (not a finding: DCGM keeps them working, and
    // NVIDIA's default collector list still uses them)
    s.deprecated = [...collected].filter(n => CANONICAL[n]).map(n => ({ name: n, canonical: CANONICAL[n].name, release: CANONICAL[n].release, same: CANONICAL[n].same, ...(CANONICAL[n].note ? { note: CANONICAL[n].note } : {}) }));
    for (const n of collected) {
      const legacy = LEGACY[n];
      if (legacy && collected.has(legacy)) add({ severity: 'warning', rule: 'both-names', source: s.id, field: `${legacy}, ${n}`,
        message: `${s.id} collects ${legacy} and its canonical name ${n} (${CANONICAL[legacy].release}): ${CANONICAL[legacy].same ? 'one DCGM field exported twice, so a query that sums across metric names counts it twice' : `not the same value: ${CANONICAL[legacy].note}`}.`,
        fix: CANONICAL[legacy].same ? 'keep one of the two lines' : `keep both only if you mean to; read ${n} in its own unit`, url: DCGM_SOURCES.notes });
      if (legacy && read.has(legacy) && !read.has(n) && !collected.has(legacy)) add({ severity: reqs.some(q => q.check === 'faults' && q.fields.includes(legacy)) ? 'error' : 'warning', rule: 'canonical-unread', source: s.id, field: n,
        message: `${n} is the ${CANONICAL[legacy].release} canonical name of ${legacy}, which gpu-health reads; gpu-health does not read ${n}${CANONICAL[legacy].same ? '' : ` (${CANONICAL[legacy].note})`}.`,
        fix: `collect ${legacy} (NVIDIA's default list does), or map ${n} in the config's ingest.mappings.nvidia`, url: DCGM_SOURCES.notes });
    }
    // coverage of gpu-health's checks
    for (const q of reqs) {
      const alias = q.canonical || {};
      const pick = f => (collected.has(f) ? f : alias[f] && collected.has(alias[f]) ? alias[f] : null);
      const have = q.fields.map(pick).filter(Boolean);
      const notExported = sc.length ? have.filter(f => !exported.has(f)) : [];
      const live = have.filter(f => !notExported.includes(f));
      const status = !have.length ? 'blind' : sc.length && !live.length ? 'not-exported' : 'covered';
      checks.push({ source: s.id, check: q.check, status, fields: have, missing: q.fields.filter(f => !pick(f)), notExported });
      if (status === 'blind') add({ severity: q.check === 'faults' ? 'error' : 'warning', rule: 'blind-check', source: s.id, field: null, check: q.check,
        message: `gpu-health's ${q.check} check is blind with this list: it reads ${q.fields.join(' or ')}, and none is collected. ${WHY[q.check] || ''} No finding from it means no data, not healthy.`.trim(),
        fix: `add ${q.fields[0]}${q.fields.length > 1 ? ` (or ${q.fields.slice(1).join(', ')})` : ''} to the collector list${q.canonical ? `; the DCGM 4.6/4.7 canonical names (${Object.values(q.canonical).join(', ')}) count too` : ''}`, url: null });
      if (notExported.length) {
        const near = notExported.map(f => [f, nearMatch(f, exported) || [...exported].find(n => n.startsWith(f + '_'))]).filter(([, n]) => n);
        add({ severity: status === 'not-exported' ? 'error' : 'warning', rule: 'not-exported', source: s.id, field: notExported.join(', '), check: q.check,
          message: `${notExported.join(', ')} ${notExported.length === 1 ? 'is' : 'are'} in the list, but no scrape (${sc.map(x => x.file).join(', ')}) exports ${notExported.length === 1 ? 'it' : 'them'}${near.length ? ` (the scrape has ${near.map(([, n]) => n).join(', ')})` : ''}${status === 'not-exported' ? `, so gpu-health's ${q.check} check is blind in practice` : ''}. Profiling fields (DCGM_FI_PROF_*) need a GPU and driver with DCP support; other names can differ by exporter version.`,
          fix: near.length ? `gpu-health reads ${near.map(([f]) => f).join(', ')}: collect ${near.length === 1 ? 'it' : 'them'} under that name, or map ${near.map(([, n]) => n).join(', ')} in the config's ingest.mappings.nvidia.fields` : 'check the exporter log for fields it skipped, and whether the profiling module runs on these GPUs', url: null });
      }
    }
  }
  const order = s => SEVERITIES.indexOf(s);
  findings.sort((a, b) => order(a.severity) - order(b.severity));
  const count = s => findings.filter(x => x.severity === s).length;
  return {
    kind: 'gpu-health.collectors',
    summary: { sources: sources.length, exporters: exporters.length, scrapes: sc.length, checks: reqs.length, blind: checks.filter(c => c.status !== 'covered').length, errors: count('error'), warnings: count('warning'), infos: count('info') },
    sources: sources.map(s => ({ id: s.id, file: s.file, kind: s.kind, fields: s.fields.length, collected: s.fields.filter(f => f.type !== 'label').map(f => f.name), usedBy: (users.get(s) || []).map(u => u.id), ...(s.deprecated && s.deprecated.length ? { deprecated: s.deprecated } : {}) })),
    exporters: exporterRows,
    checks,
    findings,
    requirements: reqs,
  };
}

export function collectorsText(r) {
  const L = [];
  const s = r.summary;
  L.push(`collectors: ${s.sources} collector list${s.sources === 1 ? '' : 's'}, ${s.exporters} exporter${s.exporters === 1 ? '' : 's'}; ${s.scrapes ? `checked against ${s.scrapes} scrape${s.scrapes === 1 ? '' : 's'}` : 'no --scrape given, so a listed field counts as exported'}`);
  for (const x of r.exporters) L.push(`  exporter ${x.id}: ${x.version ? `dcgm-exporter ${x.version} (${x.versionFrom})` : 'version unknown'}, loads ${x.collectors || x.via}${x.source ? ` → ${x.source}` : x.preset ? ' (built-in preset)' : ' (not given)'}, Kubernetes mode ${x.kubernetes ? 'on' : 'off'}`);
  for (const src of r.sources) {
    const cs = r.checks.filter(c => c.source === src.id);
    if (!cs.length) continue;
    L.push('', `${src.id}: ${src.fields} field${src.fields === 1 ? '' : 's'}${src.usedBy.length ? `, loaded by ${src.usedBy.join(', ')}` : ''}`);
    const w = Math.max(...cs.map(c => c.check.length));
    for (const c of cs) L.push(`  ${c.check.padEnd(w)}  ${c.status.padEnd(12)}  ${c.status === 'covered' ? c.fields.join(', ') : c.status === 'blind' ? `needs ${c.missing.join(' or ')}` : `listed, not exported: ${c.notExported.join(', ')}`}`);
    if (src.deprecated) L.push(`  ${src.deprecated.length} name${src.deprecated.length === 1 ? '' : 's'} DCGM 4.6/4.7 deprecated (still working; canonical name after →): ${src.deprecated.slice(0, 4).map(d => `${d.name} → ${d.canonical}`).join(', ')}${src.deprecated.length > 4 ? `, +${src.deprecated.length - 4} more (--json)` : ''}`);
  }
  if (r.findings.length) L.push('');
  for (const f of r.findings) {
    L.push(`${f.severity.toUpperCase().padEnd(7)} ${f.rule.padEnd(18)} ${f.source || f.exporter}${f.field ? ` · ${f.field}` : ''}`);
    L.push(`        ${f.message}`);
    L.push(`        fix: ${f.fix}`);
    if (f.url) L.push(`        source: ${f.url}`);
  }
  L.push('', `${s.errors} error${s.errors === 1 ? '' : 's'}, ${s.warnings} warning${s.warnings === 1 ? '' : 's'}, ${s.infos} info; ${s.blind} check${s.blind === 1 ? '' : 's'} blind across the lists`);
  return L.join('\n') + '\n';
}
