// NIXL transfer telemetry, checked across a fleet's disaggregated and KV-transfer workloads. NIXL moves the KV cache
// between prefill and decode (vLLM's NixlConnector, SGLang's and Dynamo's NIXL transfer backends, TensorRT-LLM's
// transceiver from 1.4). Its agents can report what they move (bytes and requests each way, transfer and post time,
// memory registered, events dropped), but only when telemetry is turned on with environment variables, and only to
// whatever exporter those select: a shared-memory ring buffer, or an experimental (beta) Prometheus endpoint.
//
// None of that fails loudly. An unaccepted NIXL_TELEMETRY_ENABLE value leaves telemetry off; an exporter set without
// NIXL_TELEMETRY_ENABLE exports nothing; a Prometheus endpoint on its default port can collide with another
// container's port in the same pod, bind 127.0.0.1 where Prometheus cannot reach it, or bind every interface with
// nothing scraping it. This reads what a fleet already has (Kubernetes workloads, Services, ServiceMonitors and
// PodMonitors) and says, per container, whether NIXL telemetry is on, where it goes, whether anything scrapes it, and
// who else can reach it. Read-only: nothing is started or contacted.
//
// Facts from NVIDIA's NIXL Telemetry Guide (SOURCE). The guide names the telemetry events but not the Prometheus series
// the exporter writes, so nothing here claims a series name.
import path from 'node:path';
import { parseYaml, UsageError } from './cli.mjs';
import { words } from './drift.mjs';
import { flagsOf } from './dynamo-preflight.mjs';

export const SOURCE = 'https://docs.nvidia.com/nixl/user-guide/telemetry-guide';
export const SCOPE = 'NIXL telemetry settings from NVIDIA\'s NIXL Telemetry Guide, as the manifests show them: not what the agents export at run time. The Prometheus exporter is experimental (beta) upstream. Values from Secrets, ConfigMaps or envFrom are reported as unknown, never as off. Monitors are candidate targets matched by namespace, labels and ports; omitted namespaces assume one deployment context. Prometheus monitor selection and actual scrapes remain unknown.';
// the telemetry events the guide documents (category in brackets there); backend-specific names are not listed
export const EVENTS = ['agent_memory_registered', 'agent_memory_deregistered', 'agent_tx_bytes', 'agent_rx_bytes', 'agent_tx_requests_num',
  'agent_rx_requests_num', 'agent_xfer_time', 'agent_xfer_post_time', 'agent_telemetry_events_dropped'];
export const DEFAULTS = { port: 9090, bufferSize: 4096, runIntervalMs: 100 };
// NIXL_TELEMETRY_ENABLE: the values the guide lists as on, case-insensitive. Anything else leaves it off (default false).
export const ON = ['y', 'yes', 'on', 'true', 'enable', '1'];
// values that plainly mean off; any other value is read as a typo of an on value
const OFF = ['n', 'no', 'off', 'false', 'disable', 'disabled', '0', 'none', ''];
const V = n => `NIXL_TELEMETRY_${n}`;
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const RANK = { error: 0, warning: 1, info: 2 };

// ---- one container -----------------------------------------------------------------------------------------------
const argvOf = c => [].concat(c.command || [], c.args || []).map(String).flatMap(w => {
  const t = w.trim();
  if (!/\s/.test(t) || /^--[\w.-]+=/.test(t) || /^[[{]/.test(t)) return [w];
  return words(t);
});
// env: a value, null when it comes from a Secret or ConfigMap (set, value unknown)
const envOf = e => (Array.isArray(e) ? Object.fromEntries(e.filter(x => record(x) && typeof x.name === 'string')
  .map(x => [x.name, 'value' in x && !record(x.value) && x.value !== null ? String(x.value) : null])) : {});
const roleName = v => { const s = String(v ?? '').toLowerCase(); return /prefill|producer/.test(s) ? 'prefill' : /decode|consumer/.test(s) ? 'decode' : null; };
// every JSON argument (vLLM --kv-transfer-config and friends): the KV connector names and the KV role
function kvOf(argv) {
  const out = { connectors: [], role: null };
  const visit = x => {
    if (Array.isArray(x)) { x.forEach(visit); return; }
    if (!record(x)) return;
    for (const [k, v] of Object.entries(x)) {
      if (k === 'kv_connector' && typeof v === 'string') out.connectors.push(v);
      if (k === 'kv_role' && typeof v === 'string' && !out.role) out.role = roleName(v);
      visit(v);
    }
  };
  for (const w of argv) {
    const s = w.startsWith('--') && w.includes('=') ? w.slice(w.indexOf('=') + 1) : w;
    if (!/^\s*\{/.test(s)) continue;
    try { visit(JSON.parse(s)); } catch { /* not JSON */ }
  }
  return out;
}
// why a container counts as a NIXL agent: a NIXL KV connector, a transfer backend or connector flag set to nixl, or
// NIXL_* variables of its own
export function nixlUse(argv, env) {
  const flags = flagsOf(argv), kv = kvOf(argv), why = [];
  for (const c of kv.connectors) if (/nixl/i.test(c)) why.push(`kv_connector ${c}`);
  for (const [k, v] of Object.entries(flags)) if (/transfer-backend|connector/.test(k) && typeof v === 'string' && /^nixl$/i.test(v.trim())) why.push(`--${k} ${v}`);
  const own = Object.keys(env).filter(k => /^NIXL_/.test(k) && !k.startsWith('NIXL_TELEMETRY_'));
  if (own.length) why.push(`env ${own.join(', ')}`);
  return { why, flags, role: kv.role ?? roleName(flags['disaggregation-mode']) };
}

// NIXL_TELEMETRY_ENABLE as the agent reads it: on, off, invalid (not an accepted value: off), unknown (from a reference)
export function enableState(v, { envFrom = false } = {}) {
  if (v === undefined) return envFrom ? 'unknown' : 'off';
  if (v === null) return 'unknown';
  const s = String(v).trim().toLowerCase();
  return ON.includes(s) ? 'on' : OFF.includes(s) ? 'off' : 'invalid';
}
const positiveInt = v => /^\s*\d+\s*$/.test(String(v)) && Number(v) > 0;

// fnmatch: * any run, ? one character, [...] a class ([!...] negated)
export function fnmatch(pattern, name) {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*') re += '.*';
    else if (c === '?') re += '.';
    else if (c === '[') {
      const j = pattern.indexOf(']', i + 2);
      if (j < 0) { re += '\\['; continue; }
      let body = pattern.slice(i + 1, j);
      if (body[0] === '!') body = '^' + body.slice(1);
      re += `[${body.replace(/\\/g, '\\\\')}]`;
      i = j;
    } else re += c.replace(/[.+^${}()|\\/]/g, '\\$&');
  }
  try { return new RegExp(`^${re}$`).test(name); } catch { return false; }
}

// the telemetry settings of one container, as the agent would read them
export function telemetryOf(env, { envFrom = false } = {}) {
  const set = k => V(k) in env;
  const val = k => (env[V(k)] === null || env[V(k)] === undefined ? null : String(env[V(k)]).trim());
  const enabled = enableState(env[V('ENABLE')], { envFrom });
  const exporterRaw = val('EXPORTER'), dir = val('DIR');
  const exporter = exporterRaw ? (exporterRaw.toLowerCase() === 'prometheus' ? 'prometheus' : `unknown:${exporterRaw}`)
    : set('EXPORTER') ? 'unknown' : dir ? 'shared-memory' : set('DIR') ? 'unknown' : envFrom ? 'unknown' : 'none';
  const portRaw = set('PROMETHEUS_PORT') ? env[V('PROMETHEUS_PORT')] : undefined;
  const port = portRaw === undefined ? DEFAULTS.port : portRaw !== null && positiveInt(portRaw) && Number(portRaw) <= 65535 ? Number(portRaw) : null;
  const local = enableState(env[V('PROMETHEUS_LOCAL')]); // the guide gives a boolean (default false); read like ENABLE
  const metrics = val('ENABLED_METRICS');
  return {
    enabled, enableValue: env[V('ENABLE')] ?? null, exporter, dir, port, portRaw: portRaw ?? null,
    bind: local === 'on' ? '127.0.0.1' : local === 'unknown' ? 'unknown' : '0.0.0.0',
    metrics: metrics === null || metrics === '' ? null : metrics.split(',').map(s => s.trim()).filter(Boolean),
    bufferSize: set('BUFFER_SIZE') ? env[V('BUFFER_SIZE')] : null, runInterval: set('RUN_INTERVAL') ? env[V('RUN_INTERVAL')] : null,
    configured: Object.keys(env).filter(k => k.startsWith('NIXL_TELEMETRY_') && k !== V('ENABLE')),
  };
}

// ---- inputs ------------------------------------------------------------------------------------------------------
// every pod template (or pod) in a document, with its labels, annotations, the workload it belongs to and, for an
// llm-d DisaggregatedSet, the role; LeaderWorkerSet leader and worker templates are told apart
function podsOf(doc, file) {
  const pods = [];
  const meta = record(doc.metadata) ? doc.metadata : {};
  const base = { kind: doc.kind, owner: typeof meta.name === 'string' ? meta.name : path.basename(file), namespace: typeof meta.namespace === 'string' ? meta.namespace : '',
    labels: record(meta.labels) ? meta.labels : {}, annotations: record(meta.annotations) ? meta.annotations : {}, dsRole: null, part: null };
  const visit = (x, ctx) => {
    if (Array.isArray(x)) { for (const v of x) visit(v, ctx); return; }
    if (!record(x)) return;
    let c = ctx;
    if (record(x.metadata) && record(x.spec) && x !== doc) {
      c = { ...c, labels: { ...c.labels, ...(record(x.metadata.labels) ? x.metadata.labels : {}) }, annotations: record(x.metadata.annotations) ? x.metadata.annotations : {} };
    }
    if (Array.isArray(x.containers)) pods.push({ ...c, spec: x });
    for (const [k, v] of Object.entries(x)) {
      if (k === 'containers' || k === 'initContainers' || k === 'metadata') continue;
      if (k === 'roles' && Array.isArray(v) && doc.kind === 'DisaggregatedSet') { for (const r of v) visit(r, { ...c, dsRole: record(r) && typeof r.name === 'string' ? r.name : null }); continue; }
      visit(v, k === 'leaderTemplate' ? { ...c, part: 'leader' } : k === 'workerTemplate' && x.leaderTemplate ? { ...c, part: 'worker' } : c);
    }
  };
  if (Array.isArray(doc.containers)) pods.push({ ...base, spec: doc });
  else visit(doc.spec, base);
  return pods.map(p => {
    const containers = [...[].concat(p.spec.initContainers || []).filter(record).filter(k => k.restartPolicy === 'Always'), ...p.spec.containers.filter(record)].map(k => {
      const argv = argvOf(k), env = envOf(k.env);
      const ports = (Array.isArray(k.ports) ? k.ports : []).filter(record).filter(x => Number.isFinite(Number(x.containerPort)))
        .map(x => ({ name: typeof x.name === 'string' ? x.name : null, containerPort: Number(x.containerPort) }));
      return { name: k.name || 'container', image: typeof k.image === 'string' ? k.image : null, argv, env, envFrom: Array.isArray(k.envFrom) && k.envFrom.length > 0, ports };
    });
    return { ...p, id: [p.owner, p.dsRole, p.part].filter(Boolean).join('/'), containers };
  });
}

export function readInputs(text, file) {
  const name = file === '-' ? 'stdin' : path.basename(file);
  const t = text.trim();
  if (!t) throw new UsageError(`${file}: empty`);
  let docs;
  try { docs = t[0] === '{' || t[0] === '[' ? [JSON.parse(t)] : text.split(/^---\s*$/m).filter(d => d.trim()).map(parseYaml); } catch (e) { throw new UsageError(`${file}: not valid YAML or JSON (${e.message})`); }
  const items = docs.flatMap(d => (record(d) && d.kind === 'List' && Array.isArray(d.items) ? d.items : Array.isArray(d) ? d : [d]));
  if (items.some(d => d !== null && !record(d))) throw new UsageError(`${file}: not a Kubernetes manifest (a mapping with kind, or a List)`);
  const pods = [], documents = [];
  for (const d of items.filter(record)) {
    const kind = typeof d.kind === 'string' ? d.kind : null;
    const dname = record(d.metadata) && typeof d.metadata.name === 'string' ? d.metadata.name : name;
    if (kind && /^(ServiceMonitor|PodMonitor|Service)$/.test(kind)) { documents.push({ file: name, kind, name: dname, doc: d }); continue; }
    if (kind && (record(d.spec) || Array.isArray(d.containers))) pods.push(...podsOf(d, file));
  }
  return { pods, documents };
}

// ---- matching ----------------------------------------------------------------------------------------------------
const subset = (sel, labels) => record(sel) && Object.keys(sel).length > 0 && Object.entries(sel).every(([k, v]) => labels && String(labels[k]) === String(v));
const matchLabels = spec => (record(spec) && record(spec.selector) ? spec.selector.matchLabels : null);
// A monitor selects its own namespace by default, or any / explicit matchNames.
const namespaceOf = d => typeof d.metadata?.namespace === 'string' ? d.metadata.namespace : '';
function namespaceMatch(from, to, selector = {}) {
  if (!record(selector)) return null;
  if (selector.any === true) return true;
  if (Array.isArray(selector.matchNames) && selector.matchNames.length) return to ? selector.matchNames.includes(to) : null;
  if (!!from !== !!to) return null;
  return from === to;
}
// who might scrape port P of this pod: an annotation, a PodMonitor endpoint, or a ServiceMonitor through a Service
function scrapersOf(pod, port, documents) {
  const names = new Set(pod.containers.flatMap(c => c.ports).filter(x => x.containerPort === port && x.name).map(x => x.name));
  const hits = [], uncertain = [];
  const add = (match, label) => { if (match === true) hits.push(label); else if (match === null) uncertain.push(label); };
  const a = pod.annotations;
  if (/^true$/i.test(String(a['prometheus.io/scrape'] ?? '')) && String(a['prometheus.io/port'] ?? '') === String(port)) hits.push('prometheus.io annotations');
  for (const m of documents.filter(d => d.kind === 'PodMonitor' && record(d.doc.spec) && subset(matchLabels(d.doc.spec), pod.labels))) {
    const eps = [].concat(m.doc.spec.podMetricsEndpoints || []).filter(record);
    if (eps.some(ep => names.has(ep.port) || String(ep.targetPort ?? '') === String(port) || Number(ep.portNumber) === port)) add(namespaceMatch(namespaceOf(m.doc), pod.namespace, m.doc.spec.namespaceSelector), `PodMonitor ${m.name}`);
  }
  for (const s of documents.filter(d => d.kind === 'Service' && record(d.doc.spec) && subset(d.doc.spec.selector, pod.labels))) {
    const sp = [].concat(s.doc.spec.ports || []).filter(record).filter(x => (x.targetPort === undefined ? Number(x.port) === port : String(x.targetPort) === String(port) || names.has(x.targetPort)));
    if (!sp.length) continue;
    const svcLabels = record(s.doc.metadata) && record(s.doc.metadata.labels) ? s.doc.metadata.labels : {};
    for (const m of documents.filter(d => d.kind === 'ServiceMonitor' && record(d.doc.spec) && subset(matchLabels(d.doc.spec), svcLabels))) {
      const eps = [].concat(m.doc.spec.endpoints || []).filter(record);
      if (eps.some(ep => sp.some(x => (x.name && ep.port === x.name) || String(ep.targetPort ?? '') === String(x.targetPort ?? x.port)))) {
        const serviceMatch = namespaceMatch(namespaceOf(s.doc), pod.namespace);
        const monitorMatch = namespaceMatch(namespaceOf(m.doc), namespaceOf(s.doc), m.doc.spec.namespaceSelector);
        add(serviceMatch === false || monitorMatch === false ? false : serviceMatch === null || monitorMatch === null ? null : true, `ServiceMonitor ${m.name} (Service ${s.name})`);
      }
    }
  }
  return { hits, uncertain };
}
// ports other things in the pod listen on: declared container ports, and --port / --metrics-port flags
function portsInPod(pod, except) {
  const out = [];
  for (const c of pod.containers) {
    for (const p of c.ports) if (c !== except) out.push({ port: p.containerPort, by: `${c.name} containerPort${p.name ? ` ${p.name}` : ''}` });
    const f = flagsOf(c.argv);
    for (const k of ['port', 'metrics-port', 'prometheus-port']) if (positiveInt(f[k])) out.push({ port: Number(f[k]), by: `${c.name} --${k}` });
  }
  return out;
}

// ---- the check ---------------------------------------------------------------------------------------------------
export function check({ pods = [], documents = [] } = {}) {
  const agents = [], findings = [];
  const seen = new Map();
  for (const pod of pods) {
    for (const c of pod.containers) {
      const use = nixlUse(c.argv, c.env);
      const tel = telemetryOf(c.env, { envFrom: c.envFrom });
      if (!use.why.length && !tel.configured.length && !(V('ENABLE') in c.env)) continue;
      const base = `${pod.id}/${c.name}`, n = (seen.get(base) || 0) + 1; seen.set(base, n);
      const vModel = c.argv.findIndex((w, i) => w === 'serve' && /(^|\/)vllm$/.test(c.argv[i - 1] || ''));
      const model = typeof use.flags.model === 'string' ? use.flags.model : typeof use.flags['model-path'] === 'string' ? use.flags['model-path'] : vModel >= 0 && c.argv[vModel + 1] && !c.argv[vModel + 1].startsWith('-') ? c.argv[vModel + 1] : null;
      const role = roleName(pod.dsRole) ?? roleName(pod.labels['llm-d.ai/role']) ?? use.role;
      const group = pod.dsRole ? pod.owner : pod.labels['llm-d.ai/model'] ?? model;
      agents.push({ name: n > 1 ? `${base}#${n}` : base, pod, c, use, tel, role, group: group ?? null, scrapedBy: [] });
    }
  }
  const add = (severity, id, where, setting, message, advice) => findings.push({ id, component: where, severity, setting, message, advice, source: SOURCE });

  for (const a of agents) {
    const { tel, c, pod } = a, where = a.name;
    if (tel.enabled === 'invalid') add('error', 'enable-invalid', where, `${V('ENABLE')}=${tel.enableValue}`,
      `NIXL turns telemetry on only for y, yes, on, true, enable or 1 (any case); "${tel.enableValue}" is none of them, so telemetry stays off (the default) and nothing is exported.`,
      `Set ${V('ENABLE')}=true.`);
    if (tel.enabled === 'unknown') add('info', 'telemetry-unknown', where, c.envFrom && !(V('ENABLE') in c.env) ? 'envFrom' : `${V('ENABLE')} from a reference`,
      `Whether NIXL telemetry is on depends on a value the manifest does not show (${c.envFrom && !(V('ENABLE') in c.env) ? 'an envFrom ConfigMap or Secret' : 'a Secret or ConfigMap reference'}); it is reported as unknown, not off.`,
      `Check the referenced value of ${V('ENABLE')}, or give the ConfigMap with the manifests.`);
    if (a.use.why.length && tel.enabled === 'off' && !tel.configured.length) add('info', 'telemetry-off', where, a.use.why.join('; '),
      `This container moves KV over NIXL (${a.use.why.join('; ')}) with telemetry off, the default: bytes and requests each way, transfer and post time, and dropped events are not reported, so a slow or stalled KV transfer looks like slow prefill or decode.`,
      `Set ${V('ENABLE')}=true with an exporter (${V('EXPORTER')}=prometheus, or ${V('DIR')} for the shared-memory buffer).`);
    if (tel.enabled === 'off' && tel.configured.length) add('warning', 'configured-not-enabled', where, tel.configured.join(', '),
      `Telemetry settings are present (${tel.configured.join(', ')}) but ${V('ENABLE')} is ${tel.enableValue === null || tel.enableValue === undefined ? 'not set (default false)' : `"${tel.enableValue}"`}, so NIXL exports nothing.`,
      `Add ${V('ENABLE')}=true, or drop the other NIXL_TELEMETRY_* variables.`);
    for (const [k, v, what] of [['BUFFER_SIZE', tel.bufferSize, 'events'], ['RUN_INTERVAL', tel.runInterval, 'milliseconds']]) {
      if (v !== null && v !== undefined && !positiveInt(v)) add('error', 'bad-number', where, `${V(k)}=${v}`,
        `${V(k)} takes a whole number of ${what} above 0 (default ${k === 'BUFFER_SIZE' ? DEFAULTS.bufferSize : DEFAULTS.runIntervalMs}); "${v}" is not one.`, `Set a positive integer, or drop it for the default.`);
    }
    if (tel.portRaw !== null && tel.port === null) add('error', 'bad-number', where, `${V('PROMETHEUS_PORT')}=${tel.portRaw}`,
      `${V('PROMETHEUS_PORT')} must be a TCP port (1–65535); "${tel.portRaw}" is not one, so the Prometheus exporter cannot listen where it is told to.`, `Set a port number (the default is ${DEFAULTS.port}).`);
    if (tel.metrics) {
      const hit = tel.metrics.filter(p => EVENTS.some(e => fnmatch(p, e)));
      if (!hit.length) add('warning', 'metrics-filter-empty', where, `${V('ENABLED_METRICS')}=${tel.metrics.join(',')}`,
        `None of these patterns matches an event the NIXL Telemetry Guide documents (${EVENTS.join(', ')}). Backend-specific event names are not documented, so a pattern may still match one; otherwise nothing is exported.`,
        `Use the documented names or fnmatch patterns over them (agent_* exports all agent events), or unset it to export everything.`);
      else if (!EVENTS.filter(e => e === 'agent_telemetry_events_dropped').some(e => tel.metrics.some(p => fnmatch(p, e)))) add('info', 'metrics-filter-drops', where, `${V('ENABLED_METRICS')}=${tel.metrics.join(',')}`,
        'The allowlist leaves out agent_telemetry_events_dropped, so when the telemetry buffer overflows nothing says the other numbers are incomplete.',
        `Add agent_telemetry_events_dropped to ${V('ENABLED_METRICS')}.`);
    }
    if (tel.enabled !== 'on' && tel.enabled !== 'unknown') continue;
    if (tel.exporter === 'none' && tel.enabled === 'on') add('info', 'no-exporter', where, `${V('ENABLE')}=${tel.enableValue}`,
      `Telemetry is on but neither ${V('EXPORTER')} nor ${V('DIR')} is set. The guide does not say what the agent exports then; the in-process API (get_xfer_telemetry) still works with capture_telemetry, but nothing outside the process sees the numbers.`,
      `Set ${V('EXPORTER')}=prometheus (scraped over HTTP) or ${V('DIR')} (a shared-memory ring buffer a reader on the node consumes).`);
    if (tel.exporter.startsWith('unknown:')) add('warning', 'unknown-exporter', where, `${V('EXPORTER')}=${tel.exporter.slice(8)}`,
      `The NIXL Telemetry Guide documents prometheus as the ${V('EXPORTER')} value (and ${V('DIR')} for the shared-memory exporter); "${tel.exporter.slice(8)}" is not documented, so whether an exporter loads depends on a plugin this check cannot see.`,
      `Use prometheus, or confirm the custom exporter plugin is installed in the image.`);
    if (tel.dir && tel.exporter !== 'shared-memory' && tel.exporter !== 'unknown') add('info', 'two-exporters', where, `${V('EXPORTER')} and ${V('DIR')}`,
      `Only one exporter plugin runs per agent. ${V('DIR')} selects the shared-memory exporter only by default, so with ${V('EXPORTER')} set the agent is assumed to use ${tel.exporter.startsWith('unknown:') ? tel.exporter.slice(8) : tel.exporter} and the ring buffer under ${tel.dir} stays empty.`,
      `Drop ${V('DIR')}, or drop ${V('EXPORTER')} to use the shared-memory buffer.`);
    if (tel.exporter !== 'prometheus' || tel.port === null) continue;
    // the Prometheus exporter (beta): port, collisions, scrapes, bind address
    const port = tel.port;
    const others = [...portsInPod(pod, c).filter(x => x.port === port).map(x => x.by),
      ...agents.filter(b => b !== a && b.pod === pod && b.tel.exporter === 'prometheus' && b.tel.port === port && (b.tel.enabled === 'on' || b.tel.enabled === 'unknown')).map(b => `${b.c.name} (NIXL exporter)`)];
    if (others.length) add('error', 'port-collision', where, `${V('PROMETHEUS_PORT')} ${port}${tel.portRaw === null ? ' (default)' : ''}`,
      `Containers in a pod share one network namespace, and ${others.join(', ')} already use${others.length === 1 ? 's' : ''} port ${port}. Whichever binds second fails: the NIXL exporter or the other listener.`,
      `Set ${V('PROMETHEUS_PORT')} to a free port and declare it in the container's ports.`);
    if (!c.ports.some(x => x.containerPort === port)) add('warning', 'port-not-declared', where, `${V('PROMETHEUS_PORT')} ${port}${tel.portRaw === null ? ' (default)' : ''}`,
      `The NIXL exporter listens on ${port}, which this container does not declare. A PodMonitor or Service that targets the port by name cannot find it, and nothing in the manifest says the port is taken.`,
      `Add ports: [{name: nixl-metrics, containerPort: ${port}}] and target that name.`);
    const scrapers = scrapersOf(pod, port, documents);
    a.scrapedBy = scrapers.hits;
    a.uncertainScrapers = scrapers.uncertain;
    if (tel.bind === '127.0.0.1' && a.scrapedBy.length) add('error', 'local-but-scraped', where, `${V('PROMETHEUS_LOCAL')} (127.0.0.1:${port})`,
      `${a.scrapedBy.join(', ')} scrape${a.scrapedBy.length === 1 ? 's' : ''} port ${port}, but ${V('PROMETHEUS_LOCAL')} binds the exporter to 127.0.0.1, which Prometheus cannot reach from outside the pod: the scrape fails and every NIXL panel stays empty.`,
      `Unset ${V('PROMETHEUS_LOCAL')} (and limit access with a NetworkPolicy), or scrape through a sidecar in the pod.`);
    else if (tel.bind === '127.0.0.1') add('info', 'local-only', where, `${V('PROMETHEUS_LOCAL')} (127.0.0.1:${port})`,
      'The exporter binds 127.0.0.1: only something inside the pod can read it, and nothing given scrapes it.', 'Nothing to do if a sidecar reads it; otherwise unset the variable and add a scrape.');
    else {
      if (!a.scrapedBy.length && !a.uncertainScrapers.length) add('warning', 'not-scraped', where, `${V('EXPORTER')}=prometheus :${port}`,
        `The NIXL exporter (beta upstream) serves /metrics on port ${port}, but no ServiceMonitor, PodMonitor or prometheus.io annotation given targets that port, so the numbers are produced and never collected.`,
        `Add a PodMonitor endpoint for port ${port} (by its declared name), or give the monitors with the manifests.`);
      if (tel.bind === '0.0.0.0') add('info', 'exposed-all-interfaces', where, `${V('PROMETHEUS_LOCAL')} unset or false`,
        `The exporter binds 0.0.0.0:${port} (the default), so anything on the pod network can read this agent's transfer volumes and timings.`,
        'Restrict ingress to the port with a NetworkPolicy that admits only Prometheus.');
    }
  }

  // P/D groups where one role reports and the other does not
  const groups = new Map();
  for (const a of agents.filter(x => x.group && x.role)) (groups.get(a.group) || groups.set(a.group, []).get(a.group)).push(a);
  for (const [g, list] of groups) {
    const on = list.filter(a => a.tel.enabled === 'on'), off = list.filter(a => a.tel.enabled === 'off' || a.tel.enabled === 'invalid');
    if (on.length && off.length && new Set(list.map(a => a.role)).size > 1 && new Set(on.map(a => a.role)).size < 2) add('warning', 'telemetry-asymmetric', g,
      `on: ${on.map(a => `${a.name} (${a.role})`).join(', ')}; off: ${off.map(a => `${a.name} (${a.role})`).join(', ')}`,
      `In ${g}, NIXL telemetry is on for ${[...new Set(on.map(a => a.role))].join(' and ')} but off for ${[...new Set(off.map(a => a.role))].join(' and ')}. A transfer has two ends; with one side dark, a stall on the dark side shows only as waiting on the other.`,
      'Turn telemetry on with the same exporter on every role of the group.');
  }

  // a Prometheus exporter that would listen: telemetry on (or unknown) with the prometheus exporter
  const live = a => a.tel.exporter === 'prometheus' && (a.tel.enabled === 'on' || a.tel.enabled === 'unknown');
  findings.sort((x, y) => RANK[x.severity] - RANK[y.severity] || x.component.localeCompare(y.component));
  const counts = { error: 0, warning: 0, info: 0 };
  for (const f of findings) counts[f.severity]++;
  return {
    kind: 'aiinfra.inference.nixl-telemetry', version: 1,
    verdict: counts.error ? 'errors' : counts.warning ? 'warnings' : agents.length ? 'ok' : 'no_nixl_workloads', blocking: counts.error, counts,
    agents: agents.map(a => ({ name: a.name, kind: a.pod.kind, namespace: a.pod.namespace, role: a.role, group: a.group, image: a.c.image, nixl: a.use.why,
      telemetry: { enabled: a.tel.enabled, exporter: a.tel.exporter, port: live(a) ? a.tel.port : null, bind: live(a) ? a.tel.bind : null,
        dir: a.tel.dir, metrics: a.tel.metrics }, scrapedBy: a.scrapedBy, uncertainScrapers: a.uncertainScrapers ?? [], actualScrape: 'unknown' })),
    documents: documents.map(d => ({ file: d.file, kind: d.kind, name: d.name })),
    findings,
    scope: SCOPE,
  };
}
