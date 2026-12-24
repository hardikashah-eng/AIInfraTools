// Engine health probes: are the startup, readiness and liveness probes of each inference engine container right for
// what that engine serves and how long it takes to load? Kubernetes linters check that probes exist; they do not know
// that vLLM listens on 8000 and SGLang on 30000, that a 400 GB model takes minutes to load, that a LeaderWorkerSet
// worker never serves HTTP, or which paths run a generation. A wrong probe fails quietly: the pod is never Ready, or
// the kubelet restarts it while the weights load, or a busy replica is killed because its generation probe timed out.
//
// Reads what a fleet already has: Kubernetes manifests (Deployment, StatefulSet, Pod, LeaderWorkerSet leader and worker
// templates, llm-d's DisaggregatedSet roles, KServe pod specs, a `kubectl get -o yaml|json` List). Read-only.
import path from 'node:path';
import { parseYaml, UsageError } from './cli.mjs';
import { words, fromArgs } from './drift.mjs';

export const SOURCES = {
  probes: 'https://kubernetes.io/docs/tasks/configure-pod-container/configure-liveness-readiness-startup-probes/',
  termination: 'https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle/#pod-termination',
  vllm035: 'https://ai-tldr.dev/releases/vllm-v0-35-0/',
  ngc: 'https://docs.nvidia.com/deeplearning/frameworks/support-matrix/index.html',
  vllmServer: 'https://docs.vllm.ai/en/latest/serving/openai_compatible_server.html',
  sglang: 'https://www.lmsys.org/blog/2026-12-04-sglang-v1',
  lws: 'https://github.com/kubernetes-sigs/lws/tree/main/docs/examples/vllm',
  llmd: 'https://github.com/llm-d/llm-d/releases',
};
export const DEFAULT_LOAD_SECONDS = 600;
export const LOAD_ANNOTATION = 'aiinfra.io/load-seconds';
export const SCOPE = 'Probe settings against the engine\'s serving port, known paths and a load-time budget: not a live check. The paths are the ones these engines are known to serve; a path outside the list may still exist in a custom build.';

// Kubernetes probe defaults (the probes task page)
export const K8S_DEFAULTS = { initialDelaySeconds: 0, periodSeconds: 10, timeoutSeconds: 1, failureThreshold: 3 };
export const DEFAULT_GRACE = 30;
export const ENGINES = {
  vllm: { label: 'vLLM', port: 8000, paths: ['/health', '/health_generate', '/ping', '/v1/models', '/metrics', '/version', '/load', '/v1/completions', '/v1/chat/completions'] },
  sglang: { label: 'SGLang', port: 30000, paths: ['/health', '/health_generate', '/get_model_info', '/v1/models', '/metrics', '/model_info', '/server_info', '/generate', '/v1/completions', '/v1/chat/completions'] },
};
// paths that run (or queue) a generation
export const GENERATION = ['/health_generate', '/v1/completions', '/v1/chat/completions', '/generate'];

const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const int = v => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && /^\s*\d+(\.\d+)?\s*$/.test(v) ? Number(v) : null);

// ---- the engine in a container -----------------------------------------------------------------------------------
// the words of a container's command and args: a whole shell string (sh -c "vllm serve …") or an "--a b" item is split
const argvOf = c => [].concat(c.command || [], c.args || []).map(String).flatMap(w => {
  const t = w.trim();
  if (!/\s/.test(t) || /^--[\w.-]+=/.test(t)) return [w];
  return t.startsWith('--') || /\b(vllm|sglang|ray)\b/.test(t) || /\.sh\b/.test(t) ? words(t) : [w];
});

export function engineOf(argv, image) {
  const img = String(image || '');
  const has = re => argv.some(w => re.test(w));
  if (argv.some((w, i) => w === 'serve' && i > 0 && /(^|\/)vllm$/.test(argv[i - 1])) || has(/^vllm\.entrypoints/)) return 'vllm';
  if (has(/^sglang\.launch_server$/) || argv.some((w, i) => w === 'serve' && i > 0 && /(^|\/)sglang$/.test(argv[i - 1]))) return 'sglang';
  if (/sglang/i.test(img)) return 'sglang';
  if (/vllm/i.test(img)) return 'vllm';
  return null;
}

// an image reference without its tag and digest (a registry port is not a tag)
export function repoOf(image) {
  const s = String(image || '').replace(/@sha256:.*$/, '');
  const slash = s.lastIndexOf('/'), colon = s.lastIndexOf(':');
  return colon > slash ? s.slice(0, colon) : s;
}

// NVIDIA's NGC containers are tagged by their monthly release, YY.MM, then a variant: nvcr.io/nvidia/vllm:25.09-py3,
// tritonserver:24.05-vllm-python-py3. That is the container's release, not the vLLM version inside it (NGC's support
// matrix maps one to the other), so it is never read as one. Known from the registry (nvcr.io), the name
// (tritonserver, for mirrors) or NGC's -py3 suffix; the same rule as the inference BOM's.
export function ngcReleaseOf(image) {
  const s = String(image || '').replace(/@sha256:.*$/, '');
  const tag = s.split('/').pop().split(':')[1];
  const m = tag && /^(\d{2}\.(?:0[1-9]|1[0-2]))(?![\d.])/.exec(tag);
  return m && (/^nvcr\.io\//i.test(s) || /(^|\/)tritonserver(:|$)/i.test(s) || /-py3$/i.test(tag)) ? m[1] : null;
}

// "v0.35.0", "0.35", "v0.35.0-cu130" → [0, 35, 0]; nightly, latest, a digest or an NGC release (25.09-py3) → null
export function versionOf(image) {
  const s = String(image || '').replace(/@sha256:.*$/, '');
  const slash = s.lastIndexOf('/'), colon = s.lastIndexOf(':');
  if (colon <= slash || ngcReleaseOf(s)) return null;
  const m = /^v?(\d+)\.(\d+)(?:\.(\d+))?/.exec(s.slice(colon + 1));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] || 0)] : null;
}
const atLeast = (v, min) => { for (let i = 0; i < min.length; i++) { if ((v[i] || 0) !== min[i]) return (v[i] || 0) > min[i]; } return true; };

// a probe → { handler, path, port, portRaw, timing } with Kubernetes' defaults filled in and marked
export function readProbe(p, ports) {
  if (!record(p)) return null;
  const timing = {}, defaulted = [];
  for (const [k, d] of Object.entries(K8S_DEFAULTS)) {
    const v = int(p[k]);
    if (v === null) { timing[k] = d; defaulted.push(k); } else timing[k] = v;
  }
  let handler = 'unknown', pathName = null, portRaw = null;
  if (record(p.httpGet)) { handler = 'http'; pathName = typeof p.httpGet.path === 'string' ? p.httpGet.path : '/'; portRaw = p.httpGet.port ?? null; }
  else if (record(p.tcpSocket)) { handler = 'tcp'; portRaw = p.tcpSocket.port ?? null; }
  else if (record(p.grpc)) { handler = 'grpc'; portRaw = p.grpc.port ?? null; }
  else if (record(p.exec)) {
    handler = 'exec';
    // curl/wget http://localhost:8000/health in an exec probe reads as that HTTP check
    const cmd = [].concat(p.exec.command || []).join(' ');
    const m = /https?:\/\/[^\s/'":]+(?::(\d+))?(\/[^\s'"]*)?/.exec(cmd);
    if (m) { handler = 'exec-http'; portRaw = m[1] ? Number(m[1]) : 80; pathName = m[2] || '/'; }
  }
  let port = null;
  if (portRaw !== null) {
    const n = int(portRaw);
    if (n !== null) port = n;
    else { const named = ports.find(x => x.name === portRaw); port = named ? named.containerPort : null; }
  }
  return { handler, path: pathName ? pathName.split('?')[0] : null, port, portRaw, ...timing, defaulted,
    budget: timing.initialDelaySeconds + timing.periodSeconds * timing.failureThreshold };
}

// ---- inputs ------------------------------------------------------------------------------------------------------
// Kubernetes manifests → engine containers with their pod's context. LeaderWorkerSet leader and worker templates are
// told apart (a workerTemplate is the serving pod when there is no leaderTemplate); DisaggregatedSet roles by name.
export function fromManifests(doc, file) {
  const found = [];
  const visit = (x, ctx) => {
    if (!x || typeof x !== 'object') return;
    if (Array.isArray(x)) { for (const v of x) visit(v, ctx); return; }
    let c = ctx;
    if (typeof x.kind === 'string' && x.kind !== 'List' && (record(x.metadata) || record(x.spec))) {
      c = { kind: x.kind, resource: record(x.metadata) && typeof x.metadata.name === 'string' ? x.metadata.name : null, dsRole: null, part: null, labels: {}, annotations: {} };
    }
    if (record(x.metadata)) {
      c = { ...c, labels: { ...c.labels, ...(record(x.metadata.labels) ? x.metadata.labels : {}) }, annotations: { ...c.annotations, ...(record(x.metadata.annotations) ? x.metadata.annotations : {}) } };
    }
    if (Array.isArray(x.containers)) for (const k of x.containers) if (record(k)) found.push({ k, pod: x, ctx: c });
    for (const [key, v] of Object.entries(x)) {
      if (key === 'containers' || key === 'metadata') continue;
      if (key === 'roles' && Array.isArray(v) && c.kind === 'DisaggregatedSet') {
        for (const r of v) visit(r, { ...c, dsRole: record(r) && typeof r.name === 'string' ? r.name : null });
        continue;
      }
      visit(v, key === 'leaderTemplate' ? { ...c, part: 'leader' } : key === 'workerTemplate' && x.leaderTemplate ? { ...c, part: 'worker' } : c);
    }
  };
  visit(doc, { kind: null, resource: null, dsRole: null, part: null, labels: {}, annotations: {} });
  const engines = [];
  for (const { k, pod, ctx } of found) {
    const argv = argvOf(k);
    const engine = engineOf(argv, k.image);
    if (!engine) continue;
    engines.push({ k, pod, ctx, argv, engine });
  }
  if (!engines.length) throw new UsageError(`${file}: no vLLM or SGLang container (a container running vllm serve or sglang.launch_server, or a vLLM or SGLang image)`);
  return engines.map(({ k, pod, ctx, argv, engine }) => ({
    name: [ctx.resource, ctx.dsRole, ctx.part, k.name].filter(Boolean).join('/') || path.basename(file),
    kind: ctx.kind || 'manifest', engine, image: typeof k.image === 'string' ? k.image : null, argv, part: ctx.part, role: ctx.dsRole,
    annotations: ctx.annotations,
    ports: [].concat(k.ports || []).filter(record).map(p => ({ name: p.name ?? null, containerPort: int(p.containerPort) })),
    probes: { startup: k.startupProbe ?? null, readiness: k.readinessProbe ?? null, liveness: k.livenessProbe ?? null },
    grace: int(pod.terminationGracePeriodSeconds),
    preStop: record(k.lifecycle) && record(k.lifecycle.preStop),
  }));
}

export function readEngines(text, file) {
  const t = text.trim();
  if (!t) throw new UsageError(`${file}: empty`);
  let docs;
  if (/\.json$/i.test(file) || t[0] === '{' || t[0] === '[') {
    try { docs = [JSON.parse(t)]; } catch (e) { throw new UsageError(`${file}: ${e.message}`); }
  } else {
    try { docs = text.split(/^---\s*$/m).filter(d => d.trim()).map(parseYaml); } catch (e) { throw new UsageError(`${file}: ${e.message}`); }
  }
  if (!docs.some(d => record(d) || Array.isArray(d))) throw new UsageError(`${file}: not a Kubernetes manifest`);
  return fromManifests(docs.length === 1 ? docs[0] : docs, file);
}

// ---- checks ------------------------------------------------------------------------------------------------------
// is this container a worker that serves no HTTP: an LWS worker next to a leader, vLLM --headless, a node rank above
// 0, or a Ray worker start with no engine server
export function workerOf(e, s) {
  if (e.part === 'worker') return 'a LeaderWorkerSet worker (its leader runs the engine API)';
  if (s.headless === true) return '--headless (no API server)';
  const rank = int(s.node_rank);
  if (rank !== null && rank >= 1) return `--node-rank ${rank} (only rank 0 serves the API)`;
  const ray = e.argv.some((w, i) => w === 'start' && /(^|\/)ray$/.test(e.argv[i - 1] || ''));
  const script = e.argv.some((w, i) => w === 'worker' && /\.sh$/.test(e.argv[i - 1] || ''));
  const serves = e.argv.some((w, i) => (w === 'serve' && /(vllm|sglang)$/.test(e.argv[i - 1] || '')) || /^vllm\.entrypoints|^sglang\.launch_server$/.test(w));
  if ((ray || script) && !serves) return ray ? 'a Ray worker (ray start, no engine server)' : 'a multi-node worker script';
  return null;
}

export function checkEngine(e, { loadSeconds = DEFAULT_LOAD_SECONDS, loadAssumed = true } = {}) {
  const spec = ENGINES[e.engine];
  const s = fromArgs(e.argv);
  const portArg = int(s.port);
  const port = portArg ?? spec.port;
  const portFrom = portArg !== null ? '--port' : 'default';
  const ann = int(e.annotations[LOAD_ANNOTATION]);
  const load = ann !== null ? { seconds: ann, from: `annotation ${LOAD_ANNOTATION}` } : { seconds: loadSeconds, from: loadAssumed ? 'the assumed default; set --load-seconds' : '--load-seconds' };
  // a version only from vLLM's own images: other images (llm-d, Dynamo) carry their own release numbers
  const version = e.engine === 'vllm' && /vllm/i.test(repoOf(e.image).split('/').pop()) ? versionOf(e.image) : null;
  const worker = workerOf(e, s);
  const pr = Object.fromEntries(Object.entries(e.probes).map(([k, v]) => [k, readProbe(v, e.ports)]));
  const shutdown = e.engine === 'vllm' ? int(s.shutdown_timeout) : null;
  const grace = e.grace ?? DEFAULT_GRACE;
  const findings = [];
  const add = (severity, id, probe, message, advice, source) => findings.push({ id, engine: e.name, severity, probe, message, advice, source });

  // load budget: the kubelet restarts a container whose liveness fails failureThreshold times in a row (a worker's
  // probes do not reach the engine server, so they are judged by the worker rule instead)
  const live = pr.liveness, start = pr.startup;
  if (!worker && live && !start && live.budget < load.seconds) {
    add('error', 'liveness-before-load', 'liveness',
      `A livenessProbe with no startupProbe fails after about ${live.budget} s (initialDelaySeconds ${live.initialDelaySeconds} + periodSeconds ${live.periodSeconds} × failureThreshold ${live.failureThreshold}${live.defaulted.length ? `; ${live.defaulted.join(', ')} from Kubernetes defaults` : ''}), before the ${load.seconds} s it takes to load the model (${load.from}). The kubelet restarts the container while the weights load: a restart loop.`,
      `Add a startupProbe on the engine port whose periodSeconds × failureThreshold covers the load (e.g. periodSeconds 10, failureThreshold ${Math.ceil(load.seconds / 10)}); liveness starts only after it succeeds.`, SOURCES.probes);
  }
  if (!worker && start && start.budget < load.seconds) {
    add('warning', 'startup-budget', 'startup',
      `The startupProbe gives up after about ${start.budget} s (initialDelaySeconds ${start.initialDelaySeconds} + periodSeconds ${start.periodSeconds} × failureThreshold ${start.failureThreshold}), before the ${load.seconds} s it takes to load the model (${load.from}); the kubelet then restarts the container.`,
      `Raise failureThreshold to at least ${Math.ceil((load.seconds - start.initialDelaySeconds) / start.periodSeconds)} at periodSeconds ${start.periodSeconds}, or set ${LOAD_ANNOTATION} if the load is faster than assumed.`, SOURCES.probes);
  }

  for (const [k, p] of Object.entries(pr)) {
    if (!p) continue;
    const net = ['http', 'tcp', 'grpc', 'exec-http'].includes(p.handler);
    if (worker) {
      // a worker serves no HTTP at all; a TCP or gRPC check fails only on the engine's port
      if (p.handler === 'http' || p.handler === 'exec-http' || (net && (p.port === port || p.port === null))) {
        add('error', 'worker-probe', k, `This container is ${worker}: it serves no HTTP, so this ${k} probe on port ${p.port ?? p.portRaw} ${k === 'readiness' ? 'never succeeds and the pod is never Ready' : 'fails and the kubelet restarts it'}${p.port === null ? ` (the probe port ${p.portRaw} does not resolve: unknown, reported as a risk)` : ''}.`,
          'Drop the HTTP probe from the worker, or probe something the worker does have (an exec check of the Ray node, or the leader\'s readiness through the group).', SOURCES.lws);
      }
      continue;
    }
    if (net && p.port === null) {
      add('info', 'port-unknown', k, `The ${k} probe's port ${p.portRaw === null ? '(none given)' : `"${p.portRaw}"`} does not resolve to a number (no containerPort of that name): unknown, not checked against the engine's port ${port}.`,
        `Name the port in the container's ports, or give the number (${port}).`, SOURCES.probes);
    } else if (net && p.handler !== 'grpc' && p.port !== port) {
      add('error', 'port-mismatch', k, `The ${k} probe checks port ${p.port}${typeof p.portRaw === 'string' ? ` ("${p.portRaw}")` : ''}, but ${spec.label} serves on ${port} (${portFrom}). ${k === 'liveness' ? 'The probe fails and the kubelet restarts a healthy engine.' : k === 'startup' ? 'The probe fails and the kubelet restarts the engine after the startup budget.' : 'The pod never becomes Ready.'}`,
        `Point the probe at port ${port}, or name the containerPort and use the name.`, SOURCES.probes);
    }
    if (p.path) {
      const gen = GENERATION.includes(p.path);
      if (!spec.paths.includes(p.path) && !(p.handler === 'exec-http')) {
        add('warning', 'unknown-path', k, `${p.path} is not in the list of paths ${spec.label} is known to serve (${spec.paths.join(', ')}). If the engine does not serve it, the probe gets 404 and ${k === 'readiness' ? 'the pod is never Ready' : 'the kubelet restarts the engine'}.`,
          `Use /health${e.engine === 'vllm' ? ' (or /health_generate on 0.35+ for readiness)' : ' or /health_generate'}.`, e.engine === 'vllm' ? SOURCES.vllmServer : SOURCES.sglang);
      } else if (e.engine === 'vllm' && p.path === '/health_generate' && version && !atLeast(version, [0, 35, 0])) {
        add('warning', 'unknown-path', k, `/health_generate is served by vLLM from 0.35; this image is ${version.join('.')}. The probe gets 404 until the upgrade.`,
          'Use /health until the engine runs 0.35 or later.', SOURCES.vllm035);
      }
      if (gen && k === 'liveness') {
        add('warning', 'liveness-on-generation', k, `The livenessProbe calls ${p.path}, which runs a generation. Under load it waits behind the queue, times out, and the kubelet restarts a busy but healthy replica, moving its load to the others: a cascade.`,
          'Use /health for liveness; keep generation checks for readiness, with a timeout that fits the queue.', SOURCES.probes);
      }
      if (gen && p.timeoutSeconds < 5) {
        add('warning', 'generation-timeout', k, `The ${k} probe calls ${p.path}, which runs a generation, with timeoutSeconds ${p.timeoutSeconds}${p.defaulted.includes('timeoutSeconds') ? ' (the Kubernetes default)' : ''}. A generation behind a queue takes longer than that.`,
          'Set timeoutSeconds to 5 or more for a generation probe.', SOURCES.probes);
      }
    }
  }
  if (!worker && !pr.readiness) {
    add('warning', 'readiness-missing', 'readiness', `No readinessProbe: the pod counts as Ready once the container starts, and the Service sends requests while the model is still loading.`,
      `Add a readinessProbe on port ${port}, path /health${e.engine === 'vllm' && version && atLeast(version, [0, 35, 0]) ? ' or /health_generate' : ''}.`, SOURCES.probes);
  }
  const release = e.engine === 'vllm' && /vllm/i.test(repoOf(e.image).split('/').pop()) ? ngcReleaseOf(e.image) : null;
  if (!worker && release) {
    add('info', 'version-unknown', 'image', `The tag ${release} is the NGC container's release (year.month), not the version of the vLLM inside it: the vLLM version is unknown, so whether it serves /health_generate (vLLM 0.35 and later) is not judged either way.`,
      `Look up the vLLM version NGC ships in the ${release} container (NGC's support matrix and release notes list it) before probing /health_generate.`, SOURCES.ngc);
  }
  if (!worker && e.engine === 'vllm' && version && atLeast(version, [0, 35, 0]) && pr.readiness && pr.readiness.path === '/health') {
    add('info', 'health-generate-available', 'readiness', `This image is vLLM ${version.join('.')}: /health_generate (new in 0.35) checks that the engine can generate, where /health checks that it is up.`,
      'Consider /health_generate for readiness, with timeoutSeconds 5 or more; keep /health for liveness.', SOURCES.vllm035);
  }
  if (!worker) {
    if (shutdown !== null && grace < shutdown) {
      add('warning', 'grace-period', 'termination', `--shutdown-timeout ${shutdown} gives in-flight requests ${shutdown} s to finish, but terminationGracePeriodSeconds is ${grace}${e.grace === null ? ' (the Kubernetes default)' : ''}: the kubelet kills the engine at ${grace} s, cutting the drain short.`,
        `Set terminationGracePeriodSeconds to at least ${shutdown + 10} (the shutdown timeout plus margin).`, SOURCES.termination);
    } else if (shutdown === null && !e.preStop && grace < 60) {
      add('warning', 'grace-period', 'termination', `No preStop hook and terminationGracePeriodSeconds ${grace}${e.grace === null ? ' (the Kubernetes default)' : ''}: at a rollout, long generations still running after ${grace} s are cut off, and requests that reach the pod while it drains fail (llm-d maps shutdown-drained requests to 503).`,
        'Give the engine time to drain: a preStop sleep that outlasts endpoint removal, and terminationGracePeriodSeconds above your longest generation.', SOURCES.llmd);
    }
  }

  const show = p => (p ? { handler: p.handler, path: p.path, port: p.port, portRaw: p.portRaw, initialDelaySeconds: p.initialDelaySeconds, periodSeconds: p.periodSeconds,
    timeoutSeconds: p.timeoutSeconds, failureThreshold: p.failureThreshold, defaulted: p.defaulted, budgetSeconds: p.budget } : null);
  return {
    engine: { name: e.name, kind: e.kind, engine: e.engine, image: e.image, version: version ? version.join('.') : null, role: e.role, worker, port, portFrom,
      probes: { startup: show(pr.startup), readiness: show(pr.readiness), liveness: show(pr.liveness) },
      load: { seconds: load.seconds, from: load.from }, terminationGracePeriodSeconds: grace, graceFrom: e.grace === null ? 'default' : 'manifest', preStop: e.preStop, shutdownTimeout: shutdown },
    findings,
  };
}

const RANK = { error: 0, warning: 1, info: 2 };
export function audit(engines, { loadSeconds = null } = {}) {
  if (!engines.length) throw new UsageError('no engines to check');
  if (loadSeconds !== null && (!Number.isFinite(loadSeconds) || loadSeconds <= 0)) throw new UsageError(`--load-seconds takes a positive number (got ${loadSeconds})`);
  const seen = new Map();
  const checked = engines.map(e => {
    const n = (seen.get(e.name) || 0) + 1; seen.set(e.name, n);
    return checkEngine(n > 1 ? { ...e, name: `${e.name}#${n}` } : e, { loadSeconds: loadSeconds ?? DEFAULT_LOAD_SECONDS, loadAssumed: loadSeconds === null });
  });
  const findings = checked.flatMap(c => c.findings).sort((a, b) => RANK[a.severity] - RANK[b.severity]);
  const counts = { error: 0, warning: 0, info: 0 };
  for (const f of findings) counts[f.severity]++;
  return {
    kind: 'aiinfra.inference.probes', version: 1,
    load: { seconds: loadSeconds ?? DEFAULT_LOAD_SECONDS, assumed: loadSeconds === null, annotation: LOAD_ANNOTATION },
    verdict: counts.error ? 'failing' : counts.warning ? 'warnings' : 'ok', blocking: counts.error, counts,
    engines: checked.map(c => c.engine), findings, scope: SCOPE,
  };
}
