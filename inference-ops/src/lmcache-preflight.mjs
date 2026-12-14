// LMCache upgrade preflight. LMCache's multiprocess (MP) mode runs the KV cache as its own server (`lmcache server`,
// often with a coordinator) and the engines connect to it: vLLM through LMCacheMPConnector and
// kv_connector_extra_config, SGLang through its extra_config. Two November and December 2026 releases change what
// that split needs:
//
// - v0.5.7.post1 (November 12, 2026): the official images run as the non-root user lmcache (UID 1000), and the
//   Hugging Face cache inside the container moves from /root/.cache/huggingface to /home/lmcache/.cache/huggingface.
// - v0.5.9 (December 2, 2026): the server's MP transport default moves from ZMQ to gRPC, so an upgraded server stops
//   answering clients that still dial tcp:// or run 0.5.8 and earlier (0.5.7 clients wait out lmcache.mp.mq_timeout,
//   300 s by default, then report the server is not running; 0.5.8 clients fail at the first request); every
//   lmcache.mp.server_urls entry needs a scheme; --rocm-host-event-wait is removed; chunk-size negotiation is gone, so
//   deployments of one (model, world size) on one server must agree; with API keys on, the coordinator's /metrics
//   needs the key; L2 entries an fp8 KV cache wrote with the old serde must be invalidated; and the deprecated
//   Kubernetes operator (v0.5.5) starts a server that no longer speaks to its own engines.
//
// This reads what a fleet already has (Kubernetes workloads, ServiceMonitors and PodMonitors, Services, operator
// custom resources and plain command lines) and reports the changes each server, coordinator and engine will hit
// between the version it runs today and the target. Read-only: nothing is started or contacted.
import path from 'node:path';
import { parseYaml, UsageError } from './cli.mjs';
import { words } from './drift.mjs';
import { flagsOf } from './dynamo-preflight.mjs';

export const SOURCES = {
  '0.5.7.post1': 'https://blog.lmcache.ai/en/2026/11/18/lmcache-v0-5-7-post1-release/',
  '0.5.9': 'https://blog.lmcache.ai/en/2026/12/11/lmcache-v0-5-9-release/',
};
export const RELEASES = ['0.5.7.post1', '0.5.9'];
export const SCOPE = 'Known LMCache changes from the v0.5.7.post1 and v0.5.9 release posts: not a startup, engine or cluster check. Which engine reaches which server is read from the server URLs and the Services and workloads given; anything not given is assumed to be shared. Stage the upgrade before rollout.';
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const DEFAULT_CHUNK = 256; // `lmcache server --chunk-size`, the server-wide minimum

// ---- versions ----------------------------------------------------------------------------------------------------
// 0.5.7 < 0.5.7.post1 < 0.5.8 < 0.5.9
const VERSION = /^v?(\d+)\.(\d+)\.(\d+)(?:\.?post(\d+))?$/;
export const vparse = t => { const m = typeof t === 'string' ? VERSION.exec(t.trim()) : null; return m ? [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4] ?? 0)] : null; };
export const vcmp = (a, b) => { const x = vparse(a), y = vparse(b); for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1; return 0; };
const clean = t => String(t).trim().replace(/^v/, '').replace(/\.?post/, '.post');

export function parseTarget(t) {
  if (!vparse(t)) throw new UsageError(`--target takes an LMCache version such as 0.5.9 or 0.5.7.post1 (got ${t})`);
  const version = clean(t);
  if (vcmp(version, '0.5.7.post1') < 0) throw new UsageError(`--target must be 0.5.7.post1 or later (got ${t}): the changes checked start there`);
  return { version, through: RELEASES.filter(r => vcmp(r, version) <= 0).pop(), beyond: vcmp(version, '0.5.9') > 0 };
}
export function parseFrom(f) {
  if (f === null || f === undefined) return null;
  if (!vparse(f)) throw new UsageError(`--from takes the LMCache version the fleet runs today, such as 0.5.8 (got ${f})`);
  return clean(f);
}
// lmcache/vllm-openai:v0.5.8, lmcache/standalone:v0.5.9-lightweight → the version; other images, latest, digests → null
export const isLmcacheImage = image => typeof image === 'string' && /(^|\/)lmcache\/[\w.-]+/i.test(image.split('@')[0].replace(/:[^/]*$/, ''));
export function imageVersion(image) {
  if (!isLmcacheImage(image)) return null;
  const at = image.split('@')[0], slash = at.lastIndexOf('/'), colon = at.lastIndexOf(':');
  if (colon <= slash) return null;
  const m = /^v?(\d+\.\d+\.\d+(?:\.?post\d+)?)(?:$|[-+])/.exec(at.slice(colon + 1));
  return m ? clean(m[1]) : null;
}

// ---- inputs ------------------------------------------------------------------------------------------------------
const argvOf = c => [].concat(c.command || [], c.args || []).map(String).flatMap(w => {
  const t = w.trim();
  if (!/\s/.test(t) || /^--[\w.-]+=/.test(t) || /^[[{]/.test(t)) return [w];
  return t.startsWith('--') || /\b(lmcache|vllm|sglang)\b/.test(t) ? words(t) : [w];
});
const envOf = e => {
  if (Array.isArray(e)) return Object.fromEntries(e.filter(x => record(x) && typeof x.name === 'string').map(x => [x.name, 'value' in x && !record(x.value) ? String(x.value) : record(x.valueFrom) ? '(from a secret or config)' : null]));
  if (record(e)) return Object.fromEntries(Object.entries(e).map(([k, v]) => [k, record(v) || v === null || v === undefined ? null : String(v)]));
  return {};
};
// `lmcache server …` and `lmcache coordinator …` (also python -m lmcache… server)
export function roleOf(argv) {
  let i = argv.findIndex(w => /(^|\/)lmcache$/.test(w));
  if (i < 0) { const m = argv.findIndex((w, k) => w === '-m' && /^lmcache(\.|$)/.test(argv[k + 1] || '')); i = m < 0 ? -1 : m + 1; }
  if (i < 0) return null;
  const next = argv.slice(i + 1).find(w => !w.startsWith('-'));
  return next === 'server' || next === 'coordinator' ? next : null;
}
// every lmcache.mp.* key in a JSON argument (vLLM --kv-transfer-config, SGLang extra config), wherever it sits
function mpConfig(argv) {
  const out = { connector: null, keys: {} };
  const visit = x => {
    if (Array.isArray(x)) { x.forEach(visit); return; }
    if (!record(x)) return;
    for (const [k, v] of Object.entries(x)) {
      if (k === 'kv_connector' && typeof v === 'string') out.connector = v;
      if (k.startsWith('lmcache.mp.')) out.keys[k] = v;
      visit(v);
    }
  };
  for (const w of argv) {
    const s = w.includes('=') && w.startsWith('--') ? w.slice(w.indexOf('=') + 1) : w;
    if (!/^\s*\{/.test(s)) continue;
    try { visit(JSON.parse(s)); } catch { /* not JSON */ }
  }
  return out;
}
const PROBES = ['livenessProbe', 'readinessProbe', 'startupProbe'];

// a workload's containers, with its pod labels, pod security context and annotations
function containersOf(doc, file) {
  const owner = record(doc.metadata) && typeof doc.metadata.name === 'string' ? doc.metadata.name : path.basename(file);
  const out = [];
  const visit = (x, pod) => {
    if (Array.isArray(x)) { for (const v of x) visit(v, pod); return; }
    if (!record(x)) return;
    let here = pod;
    if (record(x.template) && record(x.template.spec)) {
      const md = record(x.template.metadata) ? x.template.metadata : {};
      here = { labels: record(md.labels) ? md.labels : {}, annotations: record(md.annotations) ? md.annotations : {}, security: record(x.template.spec.securityContext) ? x.template.spec.securityContext : {} };
    }
    for (const key of ['containers', 'initContainers']) {
      if (!Array.isArray(x[key])) continue;
      const p = here || { labels: record(doc.metadata) && record(doc.metadata.labels) ? doc.metadata.labels : {}, annotations: record(doc.metadata) && record(doc.metadata.annotations) ? doc.metadata.annotations : {}, security: record(x.securityContext) ? x.securityContext : {} };
      for (const c of x[key].filter(record)) out.push({ name: `${owner}/${c.name || 'container'}`, owner, kind: doc.kind, c, pod: p });
    }
    for (const [k, v] of Object.entries(x)) if (!['containers', 'initContainers', 'metadata'].includes(k)) visit(v, here);
  };
  visit(doc.spec, null);
  return out;
}

// one container or command line → a server, a coordinator, an engine that uses LMCache's MP mode, or nothing
function unit(name, from, { argv = [], env = {}, image = null, probes = {}, mounts = [], pod = { labels: {}, annotations: {}, security: {} }, security = {}, owner = name } = {}) {
  const role = roleOf(argv);
  const mp = mpConfig(argv);
  const engine = !role && (Object.keys(mp.keys).length > 0 || /LMCache/i.test(mp.connector || ''));
  if (!role && !engine && !isLmcacheImage(image)) return null;
  const f = flagsOf(argv);
  const urls = [].concat(mp.keys['lmcache.mp.server_urls'] ?? mp.keys['lmcache.mp.server_url'] ?? []).map(String);
  const vllm = argv.indexOf('serve');
  const model = typeof f.model === 'string' ? f.model : vllm >= 0 && argv[vllm + 1] && !argv[vllm + 1].startsWith('-') ? argv[vllm + 1] : typeof f['model-path'] === 'string' ? f['model-path'] : null;
  const n = k => { const v = Number(f[k]); return Number.isFinite(v) && v > 0 ? v : null; };
  const world = (n('tensor-parallel-size') ?? n('tp') ?? n('tp-size') ?? 1) * (n('pipeline-parallel-size') ?? n('pp') ?? n('pp-size') ?? 1);
  const chunk = Number(mp.keys['lmcache.mp.chunk_size']);
  return {
    name, from, owner, role: role || (engine ? 'engine' : 'image'), argv, flags: f, env, image, probes, mounts, pod, security,
    connector: mp.connector, mpKeys: mp.keys, urls, model, worldSize: world, chunkSize: Number.isFinite(chunk) && chunk > 0 ? chunk : null,
    kvDtype: typeof f['kv-cache-dtype'] === 'string' ? f['kv-cache-dtype'] : null,
  };
}

export function readInputs(text, file) {
  const name = file === '-' ? 'stdin' : path.basename(file);
  const t = text.trim();
  if (!t) throw new UsageError(`${file}: empty`);
  let docs;
  if (t[0] === '{' || t[0] === '[') { try { docs = [JSON.parse(t)]; } catch (e) { throw new UsageError(`${file}: not valid JSON (${e.message})`); } }
  else if (/^\s*(lmcache|vllm|python3?|sglang|env|[A-Z_][A-Z0-9_]*=)\b/.test(t) && !/^\s*[\w.-]+:\s/m.test(t)) docs = null;
  else docs = text.split(/^---\s*$/m).filter(d => d.trim()).map(parseYaml);
  if (!docs) {
    const all = words(t), env = {};
    let i = 0;
    for (; i < all.length; i++) { const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(all[i]); if (all[i] === 'env' || all[i] === 'export') continue; if (!m) break; env[m[1]] = m[2]; }
    const u = unit(name, 'command', { argv: all.slice(i), env });
    if (!u) throw new UsageError(`${file}: a command line must run lmcache server, lmcache coordinator, or an engine with an LMCache MP connector`);
    return { units: [u], documents: [] };
  }
  const items = docs.flatMap(d => (record(d) && d.kind === 'List' && Array.isArray(d.items) ? d.items : Array.isArray(d) ? d : [d])).filter(record);
  const units = [], documents = [];
  for (const d of items) {
    const kind = typeof d.kind === 'string' ? d.kind : null;
    const dname = record(d.metadata) && typeof d.metadata.name === 'string' ? d.metadata.name : name;
    if (kind && record(d.spec)) {
      for (const x of containersOf(d, file)) {
        const c = x.c;
        const u = unit(x.name, kind, { argv: argvOf(c), env: envOf(c.env), image: typeof c.image === 'string' ? c.image : null,
          probes: Object.fromEntries(PROBES.filter(k => record(c[k])).map(k => [k, c[k]])),
          mounts: (Array.isArray(c.volumeMounts) ? c.volumeMounts : []).filter(record).map(m => String(m.mountPath || '')),
          pod: x.pod, security: record(c.securityContext) ? c.securityContext : {}, owner: x.owner });
        if (u) units.push(u);
      }
    }
    if (kind && /^(ServiceMonitor|PodMonitor|Service)$/.test(kind) || (typeof d.apiVersion === 'string' && /lmcache/i.test(d.apiVersion)))
      documents.push({ file: name, kind, name: dname, doc: d });
  }
  if (!units.length && !documents.length) throw new UsageError(`${file}: no LMCache server, coordinator, engine, operator resource, Service or monitor`);
  return { units, documents };
}

// ---- matching ----------------------------------------------------------------------------------------------------
const subset = (sel, labels) => record(sel) && Object.keys(sel).length > 0 && Object.entries(sel).every(([k, v]) => labels && labels[k] === v);
const urlScheme = u => { const m = /^([a-z][a-z0-9+.-]*):\/\//i.exec(u); return m ? m[1].toLowerCase() : null; };
const urlHost = u => { const m = /^(?:[a-z][a-z0-9+.-]*:\/\/)?([^/:]+)/i.exec(u); return m ? m[1].split('.')[0].toLowerCase() : null; };
// which servers an engine's URLs reach: a Service whose selector picks a server pod, or a server workload of that name
function serversFor(engine, servers, services) {
  const hosts = engine.urls.map(urlHost).filter(Boolean);
  const hit = servers.filter(s => hosts.some(h => h === s.owner.toLowerCase() || services.some(v => v.name.toLowerCase() === h && subset(v.selector, s.pod.labels))));
  return hit.length ? { servers: hit, assumed: false } : { servers, assumed: true };
}

// ---- the preflight -----------------------------------------------------------------------------------------------
const RANK = { error: 0, warning: 1, info: 2 };
const AUTH = ep => record(ep) && (record(ep.authorization) || record(ep.bearerTokenSecret) || typeof ep.bearerTokenFile === 'string' || record(ep.basicAuth));
const hasKey = u => '--api-key-file' in u.flags || 'api-key-file' in u.flags || 'LMCACHE_API_KEY' in u.env || 'LMCACHE_API_KEY_FILE' in u.env;
const probePath = p => (record(p.httpGet) && typeof p.httpGet.path === 'string' ? p.httpGet.path : null);
const probeAuth = p => record(p.httpGet) && Array.isArray(p.httpGet.httpHeaders) && p.httpGet.httpHeaders.some(h => record(h) && /^(authorization|x-lmcache-api-key)$/i.test(String(h.name)));
const runsAsRoot = u => [u.security.runAsUser, u.pod.security.runAsUser].some(x => Number(x) === 0);

export function preflight({ units = [], documents = [] }, { target, from = null } = {}) {
  const t = parseTarget(target);
  const f = parseFrom(from);
  if (f !== null && vcmp(f, t.version) >= 0) throw new UsageError(`--from ${f} is not older than --target ${t.version}`);
  if (!units.length && !documents.length) throw new UsageError('nothing to check');
  const seen = new Map();
  const all = units.map(u => {
    const n = (seen.get(u.name) || 0) + 1; seen.set(u.name, n);
    const image = imageVersion(u.image);
    return { ...u, name: n > 1 ? `${u.name}#${n}` : u.name, version: { current: f ?? image, source: f !== null ? 'flag' : image !== null ? 'image' : null } };
  });
  // a change applies when the target reaches its release and the unit runs an older or unknown version
  const crosses = (u, release) => vcmp(t.version, release) >= 0 && (u.version.current === null || vcmp(u.version.current, release) < 0);
  const reaches = release => vcmp(t.version, release) >= 0;
  const findings = [];
  const add = (since, kind, severity, id, where, setting, message, advice) => findings.push({ id, component: where, severity, setting, message, advice, source: SOURCES[since], since, kind });

  const servers = all.filter(u => u.role === 'server'), coordinators = all.filter(u => u.role === 'coordinator'), engines = all.filter(u => u.role === 'engine');
  const services = documents.filter(d => d.kind === 'Service' && record(d.doc.spec)).map(d => ({ name: d.name, selector: d.doc.spec.selector }));
  const monitors = documents.filter(d => d.kind === 'ServiceMonitor' || d.kind === 'PodMonitor');

  // v0.5.7.post1: non-root images and the Hugging Face cache path
  for (const u of all.filter(x => isLmcacheImage(x.image) && crosses(x, '0.5.7.post1'))) {
    if (runsAsRoot(u)) continue;
    const root = u.mounts.filter(m => m === '/root' || m.startsWith('/root/'));
    const hf = Object.entries(u.env).filter(([k, v]) => /^(HF_HOME|HF_HUB_CACHE|HUGGINGFACE_HUB_CACHE|TRANSFORMERS_CACHE)$/.test(k) && typeof v === 'string' && v.startsWith('/root'));
    if (root.length || hf.length) {
      add('0.5.7.post1', 'changed', 'error', 'nonroot-root-paths', u.name, [...root.map(m => `mount ${m}`), ...hf.map(([k, v]) => `env ${k}=${v}`)].join(', '),
        `From v0.5.7.post1 the official LMCache images run as the non-root user lmcache (UID 1000) and the Hugging Face cache moves to /home/lmcache/.cache/huggingface. A cache mounted or pointed under /root is no longer where the image looks, and UID 1000 cannot write it: every pod downloads the weights again, or fails where it cannot.`,
        'Mount the cache at /home/lmcache/.cache/huggingface (and point HF_HOME there), make the volume writable by UID 1000 (fsGroup: 1000), or run as root on purpose (runAsUser: 0).');
    } else if (u.from !== 'command' && u.mounts.length && u.pod.security.fsGroup === undefined && u.security.runAsUser === undefined && u.pod.security.runAsUser === undefined) {
      add('0.5.7.post1', 'changed', 'warning', 'nonroot-volume-owner', u.name, `mounts ${u.mounts.join(', ')}`,
        'From v0.5.7.post1 the official LMCache images run as UID 1000; writable paths and mounted volumes must be accessible to that user, and this pod sets no fsGroup.',
        'Set securityContext.fsGroup: 1000 on the pod (or chown the volumes), or run as root on purpose (runAsUser: 0).');
    }
  }

  // v0.5.9: transport default, scheme, version skew
  const tcpEngines = engines.filter(e => e.urls.some(u => urlScheme(u) === 'tcp'));
  const grpcEngines = engines.filter(e => e.urls.some(u => urlScheme(u) === 'grpc' || urlScheme(u) === 'grpc+unix' || urlScheme(u) === null));
  for (const s of servers.filter(() => reaches('0.5.9'))) {
    const transport = typeof s.flags.transport === 'string' ? s.flags.transport.toLowerCase() : null;
    const mine = engines.filter(e => serversFor(e, servers, services).servers.includes(s));
    const assumed = mine.some(e => serversFor(e, servers, services).assumed);
    if (!transport && crosses(s, '0.5.9')) {
      const tcp = mine.filter(e => tcpEngines.includes(e));
      const old = mine.filter(e => e.version.current !== null && vcmp(e.version.current, '0.5.9') < 0);
      const unknown = mine.filter(e => e.version.current === null && !tcp.includes(e));
      const sev = tcp.length || old.length ? 'error' : unknown.length ? 'warning' : 'info';
      const who = [...new Set([...tcp, ...old, ...unknown].map(e => e.name))];
      add('0.5.9', 'changed', sev, 'transport-default', s.name, 'lmcache server (no --transport)',
        `v0.5.9 changes the server's MP transport default from zmq to grpc. ${tcp.length ? `${tcp.map(e => e.name).join(', ')} dial${tcp.length === 1 ? 's' : ''} tcp://, which selects ZMQ, so ${tcp.length === 1 ? 'it' : 'they'} can no longer reach this server. ` : ''}${old.length ? `${old.map(e => `${e.name} (${e.version.current})`).join(', ')} run${old.length === 1 ? 's' : ''} an older LMCache client: 0.5.7 and earlier wait lmcache.mp.mq_timeout (300 s by default) and then report the server is not running; 0.5.8 fails at the first request. ` : ''}${unknown.length && !tcp.length && !old.length ? `The LMCache version of ${unknown.map(e => e.name).join(', ')} is unknown (not an lmcache image tag); a client older than 0.5.9 cannot reach a gRPC server. ` : ''}${!who.length ? 'No engine in the input reaches this server over ZMQ or on an older client. ' : ''}${assumed ? 'No Service or workload name ties these engines to a server, so every engine is assumed to reach every server.' : ''}`.trim(),
        sev === 'info' ? 'Nothing to do if every client moves to 0.5.9 with grpc:// URLs; pass --transport zmq to keep the old behavior explicitly.' : 'Start the upgraded server with --transport zmq until every engine runs a 0.5.9 client, then move the engines to grpc:// URLs and drop the flag.');
    }
    if (transport === 'zmq' && reaches('0.5.9')) {
      const g = mine.filter(e => grpcEngines.includes(e) && !e.urls.some(u => urlScheme(u) === 'tcp'));
      if (g.length) add('0.5.9', 'changed', 'error', 'transport-mismatch', s.name, '--transport zmq',
        `This server speaks ZMQ, but ${g.map(e => e.name).join(', ')} dial${g.length === 1 ? 's' : ''} grpc:// or a URL without a scheme, which v0.5.9 clients read as grpc://.`,
        'Keep tcp:// URLs on the engines while the server runs --transport zmq, or switch both to gRPC.');
    }
    if (transport === 'grpc' && reaches('0.5.9')) {
      const z = mine.filter(e => tcpEngines.includes(e));
      if (z.length) add('0.5.9', 'changed', 'error', 'transport-mismatch', s.name, '--transport grpc',
        `This server speaks gRPC, but ${z.map(e => e.name).join(', ')} dial${z.length === 1 ? 's' : ''} tcp://, which selects ZMQ.`, 'Change the engines\' URLs to grpc://, or run the server with --transport zmq.');
    }
  }
  if (reaches('0.5.9')) {
    for (const e of engines) {
      const bare = e.urls.filter(u => urlScheme(u) === null);
      if (bare.length) add('0.5.9', 'changed', 'error', 'server-url-scheme', e.name, `lmcache.mp.server_urls ${bare.join(', ')}`,
        'From v0.5.9 every lmcache.mp.server_urls entry needs a scheme; a URL without one is read as grpc://, which a server still on ZMQ does not answer.',
        `Write the scheme: ${bare.map(u => `grpc://${u}`).join(', ')} for a gRPC server, tcp://… for one started with --transport zmq.`);
      const dep = e.urls.filter(u => ['ipc', 'inproc'].includes(urlScheme(u)));
      if (dep.length) add('0.5.9', 'deprecated', 'warning', 'ipc-inproc-urls', e.name, `lmcache.mp.server_urls ${dep.join(', ')}`,
        'v0.5.9 deprecates ipc:// and inproc:// server URLs, and gRPC has no equivalent.', 'Plan a move to grpc:// (grpc+unix:// for a local socket) before they are removed.');
    }
    // the ROCm host event wait, removed
    for (const u of all) {
      if ('rocm-host-event-wait' in u.flags && crosses(u, '0.5.9')) add('0.5.9', 'removed', 'error', 'rocm-host-event-wait', u.name, '--rocm-host-event-wait',
        'v0.5.9 removes --rocm-host-event-wait, its config field and its module: a launch command that still passes it stops with "unrecognized arguments".', 'Drop the flag.');
      if ('LMCACHE_ROCM_HOST_EVENT_WAIT' in u.env && crosses(u, '0.5.9')) add('0.5.9', 'removed', 'warning', 'rocm-host-event-wait', u.name, 'env LMCACHE_ROCM_HOST_EVENT_WAIT',
        'v0.5.9 no longer reads LMCACHE_ROCM_HOST_EVENT_WAIT; it is silently ignored.', 'Drop the variable.');
    }
    // chunk sizes: one (model, world size) on one server must agree now that negotiation is gone
    for (const s of servers) {
      const floor = Number(s.flags['chunk-size']) > 0 ? Number(s.flags['chunk-size']) : DEFAULT_CHUNK;
      const groups = new Map();
      for (const e of engines.filter(x => x.model && serversFor(x, servers, services).servers.includes(s))) {
        const k = `${e.model} × ${e.worldSize}`;
        (groups.get(k) || groups.set(k, []).get(k)).push({ e, size: Math.max(floor, e.chunkSize ?? floor) });
      }
      for (const [k, g] of groups) {
        const sizes = [...new Set(g.map(x => x.size))];
        if (sizes.length > 1) add('0.5.9', 'changed', 'error', 'chunk-size-agreement', s.name, `${k}: ${g.map(x => `${x.e.name}=${x.size}`).join(', ')}`,
          `v0.5.9 removes chunk-size negotiation: every deployment of one model and world size on one server must agree on the effective chunk size (the larger of the server's --chunk-size, ${floor}, and the client's lmcache.mp.chunk_size). These disagree, so they no longer share cached KV.`,
          `Set the same lmcache.mp.chunk_size on every engine of ${k} (or none, to take the server's ${floor}).`);
      }
    }
    // fp8 KV caches and the L2 serde
    const fp8 = engines.filter(e => e.kvDtype && /^fp8/i.test(e.kvDtype));
    if (fp8.length && servers.some(s => crosses(s, '0.5.9'))) add('0.5.9', 'changed', 'warning', 'fp8-l2-serde', fp8.map(e => e.name).join(', '), `--kv-cache-dtype ${[...new Set(fp8.map(e => e.kvDtype))].join(', ')}`,
      'v0.5.9 changes the serde for 1-byte KV caches such as vLLM\'s fp8: L2 entries written by the earlier serde must be invalidated, and old and new servers must not share one L2 store.',
      'Point the upgraded servers at a new, empty L2 location (for fs, a new base_path), and do not let servers on both versions share it during the rollout.');
  }

  // v0.5.9: the coordinator's /metrics needs the key when API keys are on; probes and public endpoints
  for (const c of coordinators.filter(x => crosses(x, '0.5.9'))) {
    const keyed = hasKey(c);
    const publics = c.argv.flatMap((w, i) => (w === '--public-endpoint' && c.argv[i + 1] ? [c.argv[i + 1]] : w.startsWith('--public-endpoint=') ? [w.slice('--public-endpoint='.length)] : []));
    const none = 'no-public-endpoints' in c.flags;
    // public without the key: /healthz by default, the --public-endpoint list when given, nothing with --no-public-endpoints
    const isPublic = p => !none && (publics.length ? publics.includes(p) : p === '/healthz');
    for (const [k, p] of Object.entries(c.probes)) {
      const pp = probePath(p);
      if (!keyed || !pp || probeAuth(p) || isPublic(pp)) continue;
      if (pp === '/metrics') add('0.5.9', 'changed', 'error', 'coordinator-metrics-auth', c.name, `${k} httpGet /metrics`,
        'With API keys enabled, v0.5.9 puts the coordinator\'s /metrics behind the key (it was public in 0.5.8); this probe sends none and fails.', `Probe /healthz${none ? ' (and drop --no-public-endpoints)' : ''}, which stays public by default.`);
      else add('0.5.9', 'changed', 'error', 'coordinator-public-endpoints', c.name, `${k} httpGet ${pp}${none ? ' with --no-public-endpoints' : publics.length ? ` with --public-endpoint ${publics.join(' ')}` : ''}`,
        none ? '--no-public-endpoints makes every coordinator route need the key, and this probe sends none.'
          : publics.length ? `--public-endpoint replaces the default public list (/healthz), so ${pp} now needs the key and this probe sends none.` : `With API keys enabled only /healthz stays public, so ${pp} needs the key and this probe sends none.`,
        none ? 'Drop --no-public-endpoints, or probe with the key in an Authorization header.' : publics.length ? `Add --public-endpoint ${pp}.` : 'Probe /healthz.');
    }
    if (!keyed || isPublic('/metrics')) continue;
    const pm = monitors.filter(m => m.kind === 'PodMonitor' ? subset(record(m.doc.spec.selector) ? m.doc.spec.selector.matchLabels : null, c.pod.labels)
      : services.some(v => subset(v.selector, c.pod.labels) && subset(record(m.doc.spec.selector) ? m.doc.spec.selector.matchLabels : null, (documents.find(d => d.kind === 'Service' && d.name === v.name).doc.metadata || {}).labels)));
    const eps = pm.flatMap(m => [].concat(m.doc.spec.endpoints || m.doc.spec.podMetricsEndpoints || []).filter(record).map(ep => ({ m, ep })));
    const open = eps.filter(({ ep }) => !AUTH(ep) && (ep.path === undefined || ep.path === '/metrics'));
    const annotated = /^true$/i.test(String(c.pod.annotations['prometheus.io/scrape'] ?? ''));
    if (open.length || annotated) add('0.5.9', 'changed', 'error', 'coordinator-metrics-auth', c.name, [...new Set(open.map(({ m }) => `${m.kind} ${m.name}`)), ...(annotated ? ['prometheus.io/scrape annotation'] : [])].join(', '),
      'With API keys enabled, v0.5.9 puts the coordinator\'s /metrics behind the key (it was public in 0.5.8). This scrape sends no credentials, so it gets 401 and every LMCache coordinator panel and alert goes blank.',
      'Give the endpoint authorization (credentials from a Secret holding the key, sent as a Bearer token) or bearerTokenSecret; or list /metrics with --public-endpoint (and /healthz with it).');
    else if (!eps.length) add('0.5.9', 'changed', 'warning', 'coordinator-metrics-auth', c.name, 'API keys on',
      'With API keys enabled, v0.5.9 puts the coordinator\'s /metrics behind the key (it was public in 0.5.8). No ServiceMonitor or PodMonitor for it was given, so whatever scrapes it is unchecked.',
      'Make sure the Prometheus job sends the key as a Bearer token, or list /metrics with --public-endpoint.');
  }

  // the deprecated Kubernetes operator
  for (const d of documents.filter(x => typeof x.doc.apiVersion === 'string' && /lmcache/i.test(x.doc.apiVersion))) {
    const spec = record(d.doc.spec) ? d.doc.spec : {};
    const tag = record(spec.image) && spec.image.tag !== undefined ? String(spec.image.tag) : null;
    const extra = [].concat(spec.extraArgs || []).map(String);
    const zmq = extra.join(' ').match(/--transport[= ]zmq\b/);
    const where = `${d.file} (${d.kind || 'resource'} ${d.name})`;
    add('0.5.9', 'deprecated', 'warning', 'operator-deprecated', where, d.doc.apiVersion, 'The LMCache Kubernetes operator is deprecated and unmaintained.', 'Plan a move to plain manifests or the Helm chart you already run for the engines.');
    const pulls59 = tag === null || /^latest$/i.test(tag) || (vparse(tag) && vcmp(clean(tag), '0.5.9') >= 0);
    if (reaches('0.5.9') && pulls59 && !zmq) add('0.5.9', 'changed', 'error', 'operator-transport', where, `spec.image.tag ${tag ?? '(unset: latest)'}`,
      'operator-v0.5.5 starts the server without --transport and points vLLM at tcp://. With the image at 0.5.9 (latest now pulls it) the server defaults to gRPC, so the engines it configures cannot reach it.',
      'Set spec.image.tag to v0.5.9 and add --transport zmq to spec.extraArgs, or pin v0.5.8.');
  }

  findings.sort((a, b) => RANK[a.severity] - RANK[b.severity] || vcmp(a.since, b.since));
  const counts = { error: 0, warning: 0, info: 0 };
  for (const x of findings) counts[x.severity]++;
  const done = all.filter(u => u.version.current !== null && vcmp(u.version.current, t.version) >= 0).map(u => u.name);
  return {
    kind: 'aiinfra.inference.lmcache-preflight', version: 1, target: t.version, from: f, checksThrough: t.through,
    verdict: counts.error ? 'blocked' : counts.warning ? 'warnings' : 'no_known_incompatibilities', blocking: counts.error, counts,
    components: all.map(u => ({ name: u.name, from: u.from, role: u.role, image: u.image, version: u.version, urls: u.urls, model: u.model, worldSize: u.role === 'engine' ? u.worldSize : null, chunkSize: u.chunkSize })),
    documents: documents.map(d => ({ file: d.file, kind: d.kind, name: d.name })),
    findings,
    scope: SCOPE + (t.beyond ? ` Changes after v0.5.9 are not checked (target ${t.version}).` : '') + (done.length ? ` Already at or past ${t.version}: ${done.join(', ')}.` : ''),
  };
}
