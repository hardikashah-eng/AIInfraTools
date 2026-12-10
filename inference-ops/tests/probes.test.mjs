import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { UsageError } from '../src/cli.mjs';
import { engineOf, versionOf, repoOf, readProbe, readEngines, fromManifests, workerOf, checkEngine, audit, K8S_DEFAULTS, DEFAULT_LOAD_SECONDS, SOURCES } from '../src/probes.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EX = p => path.join(ROOT, 'examples', p);
const GUIDE = path.join(ROOT, '..', 'fleetops', 'tests', 'fixtures', 'real', 'llm-d', 'pd-disaggregation.disaggregatedset.yaml');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probes-'));
const write = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, typeof text === 'string' ? text : JSON.stringify(text)); return f; };
const cli = (args, input) => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'probes', ...args], { encoding: 'utf8', input });

// a Deployment with one engine container
const deploy = (container, pod = {}, meta = {}) => ({
  apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'd' },
  spec: { template: { metadata: meta, spec: { ...pod, containers: [{ name: 'engine', ...container }] } } },
});
const vllm = (extra = {}) => ({ image: 'vllm/vllm-openai:v0.34.1', command: ['vllm', 'serve'], args: ['m'], ...extra });
const sglang = (extra = {}) => ({ image: 'lmsysorg/sglang:v1.0.0', command: ['python3', '-m', 'sglang.launch_server'], args: ['--model-path', 'm'], ...extra });
const http = (p, port, t = {}) => ({ httpGet: { path: p, port }, ...t });
const good = { startupProbe: http('/health', 8000, { periodSeconds: 10, failureThreshold: 90 }), readinessProbe: http('/health', 8000), livenessProbe: http('/health', 8000) };
const one = (doc, opts) => {
  const es = fromManifests(doc, 'x.yaml');
  assert.equal(es.length, 1);
  return checkEngine(es[0], opts);
};
const ids = r => r.findings.map(f => f.id).sort();

test('engine detection: vllm serve, the API server module, sglang launch_server and serve, images; others are not engines', () => {
  assert.equal(engineOf(['vllm', 'serve', 'm'], 'my/image'), 'vllm');
  assert.equal(engineOf(['/usr/bin/vllm', 'serve'], null), 'vllm');
  assert.equal(engineOf(['python3', '-m', 'vllm.entrypoints.openai.api_server'], null), 'vllm');
  assert.equal(engineOf(['python3', '-m', 'sglang.launch_server'], 'x'), 'sglang');
  assert.equal(engineOf(['sglang', 'serve'], 'x'), 'sglang');
  assert.equal(engineOf([], 'lmsysorg/sglang:v1.0.0'), 'sglang');
  assert.equal(engineOf([], 'vllm/vllm-openai:latest'), 'vllm');
  assert.equal(engineOf(['--port=8000'], 'ghcr.io/llm-d/llm-d-routing-sidecar:v0.8'), null);
});

test('image versions: tags with v, suffixes, registry ports, digests; none from latest or nightly', () => {
  assert.deepEqual(versionOf('vllm/vllm-openai:v0.35.0'), [0, 35, 0]);
  assert.deepEqual(versionOf('vllm/vllm-openai:0.35'), [0, 35, 0]);
  assert.deepEqual(versionOf('reg:5000/vllm/vllm-openai:v0.35.1-cu130'), [0, 35, 1]);
  assert.equal(versionOf('reg:5000/vllm/vllm-openai'), null);
  assert.equal(versionOf('vllm/vllm-openai:latest'), null);
  assert.equal(versionOf('vllm/vllm-openai@sha256:abc'), null);
  assert.equal(versionOf(null), null);
  assert.equal(repoOf('reg:5000/vllm/vllm-openai:v0.35@sha256:abc'), 'reg:5000/vllm/vllm-openai');
});

test('probes: Kubernetes defaults filled in and marked, named ports, tcp, grpc, exec with a URL, exec without one', () => {
  const ports = [{ name: 'http', containerPort: 8000 }];
  const p = readProbe(http('/health?x=1', 'http'), ports);
  assert.equal(p.handler, 'http'); assert.equal(p.path, '/health'); assert.equal(p.port, 8000);
  assert.deepEqual(p.defaulted, Object.keys(K8S_DEFAULTS));
  assert.equal(p.budget, 30);
  assert.equal(readProbe(http('/h', 'nope'), ports).port, null);
  assert.equal(readProbe(http('/h', '8001'), ports).port, 8001);
  assert.equal(readProbe({ httpGet: { port: 8000 } }, ports).path, '/');
  const t = readProbe({ tcpSocket: { port: 8000 }, initialDelaySeconds: 5, periodSeconds: '20', failureThreshold: 4, timeoutSeconds: 3 }, ports);
  assert.equal(t.handler, 'tcp'); assert.equal(t.budget, 85); assert.deepEqual(t.defaulted, []);
  assert.equal(readProbe({ grpc: { port: 9000 } }, ports).handler, 'grpc');
  const e = readProbe({ exec: { command: ['sh', '-c', 'curl -sf http://localhost:30000/health_generate'] } }, ports);
  assert.deepEqual([e.handler, e.port, e.path], ['exec-http', 30000, '/health_generate']);
  const e80 = readProbe({ exec: { command: ['curl', 'http://127.0.0.1'] } }, ports);
  assert.deepEqual([e80.port, e80.path], [80, '/']);
  assert.equal(readProbe({ exec: { command: ['cat', '/tmp/ok'] } }, ports).handler, 'exec');
  assert.equal(readProbe({}, ports).handler, 'unknown');
  assert.equal(readProbe(null, ports), null);
});

test('well-set engines pass, vLLM and SGLang, the port from --port, --port=, a named port', () => {
  assert.deepEqual(ids(one(deploy(vllm(good), { terminationGracePeriodSeconds: 120 }))), []);
  const sg = { startupProbe: http('/health', 'http', { periodSeconds: 10, failureThreshold: 90 }), readinessProbe: http('/health_generate', 'http', { timeoutSeconds: 10 }), livenessProbe: http('/health', 30000) };
  const r = one(deploy(sglang({ ...sg, ports: [{ name: 'http', containerPort: 30000 }] }), { terminationGracePeriodSeconds: 120 }));
  assert.deepEqual(ids(r), []);
  assert.equal(r.engine.port, 30000); assert.equal(r.engine.portFrom, 'default');
  const moved = { startupProbe: http('/health', 9000, { periodSeconds: 10, failureThreshold: 90 }), readinessProbe: http('/health', 9000), livenessProbe: http('/health', 9000) };
  assert.deepEqual(ids(one(deploy(vllm({ ...moved, args: ['m', '--port', '9000'] }), { terminationGracePeriodSeconds: 90 }))), []);
  const r2 = one(deploy(vllm({ ...moved, args: ['m', '--port=9000'] }), { terminationGracePeriodSeconds: 90 }));
  assert.equal(r2.engine.portFrom, '--port'); assert.equal(r2.engine.port, 9000);
});

test('liveness-before-load: no startupProbe, defaults count, a big enough liveness passes; the annotation and --load-seconds move the budget', () => {
  const r = one(deploy(vllm({ readinessProbe: http('/health', 8000), livenessProbe: http('/health', 8000, { initialDelaySeconds: 60 }) }), { terminationGracePeriodSeconds: 90 }));
  assert.deepEqual(ids(r), ['liveness-before-load']);
  const f = r.findings[0];
  assert.equal(f.severity, 'error'); assert.match(f.message, /90 s/); assert.match(f.message, /Kubernetes defaults/); assert.match(f.advice, /failureThreshold 60/);
  assert.equal(f.source, SOURCES.probes);
  assert.equal(r.engine.load.seconds, DEFAULT_LOAD_SECONDS);
  const long = http('/health', 8000, { initialDelaySeconds: 600 });
  assert.deepEqual(ids(one(deploy(vllm({ readinessProbe: http('/health', 8000), livenessProbe: long }), { terminationGracePeriodSeconds: 90 }))), []);
  const ann = one(deploy(vllm({ readinessProbe: http('/health', 8000), livenessProbe: http('/health', 8000, { initialDelaySeconds: 60 }) }), { terminationGracePeriodSeconds: 90 }, { annotations: { 'aiinfra.io/load-seconds': '80' } }));
  assert.deepEqual(ids(ann), []);
  assert.match(ann.engine.load.from, /annotation/);
  const flag = one(deploy(vllm({ readinessProbe: http('/health', 8000), livenessProbe: http('/health', 8000, { initialDelaySeconds: 60 }) }), { terminationGracePeriodSeconds: 90 }), { loadSeconds: 60, loadAssumed: false });
  assert.deepEqual(ids(flag), []);
  assert.equal(flag.engine.load.from, '--load-seconds');
  // no liveness, no startup: nothing to restart the pod while it loads
  assert.deepEqual(ids(one(deploy(vllm({ readinessProbe: http('/health', 8000) }), { terminationGracePeriodSeconds: 90 }))), []);
});

test('startup-budget: a startupProbe that gives up before the load is a warning', () => {
  const r = one(deploy(vllm({ ...good, startupProbe: http('/health', 8000, { periodSeconds: 10, failureThreshold: 30 }) }), { terminationGracePeriodSeconds: 90 }));
  assert.deepEqual(ids(r), ['startup-budget']);
  assert.equal(r.findings[0].severity, 'warning'); assert.match(r.findings[0].advice, /failureThreshold to at least 60/);
});

test('port-mismatch on each probe kind; an unresolved name is unknown, not a pass; tcp counts; grpc is not compared', () => {
  const r = one(deploy(vllm({ startupProbe: http('/health', 8001, { periodSeconds: 10, failureThreshold: 90 }), readinessProbe: { tcpSocket: { port: 30000 } }, livenessProbe: http('/health', 'svc') }), { terminationGracePeriodSeconds: 90 }));
  assert.deepEqual(ids(r), ['port-mismatch', 'port-mismatch', 'port-unknown']);
  assert.ok(r.findings.filter(f => f.id === 'port-mismatch').every(f => f.severity === 'error'));
  assert.match(r.findings.find(f => f.probe === 'readiness').message, /never becomes Ready/);
  assert.match(r.findings.find(f => f.probe === 'startup').message, /restarts the engine/);
  assert.equal(r.findings.find(f => f.id === 'port-unknown').severity, 'info');
  assert.deepEqual(ids(one(deploy(vllm({ ...good, readinessProbe: { grpc: { port: 9000 } } }), { terminationGracePeriodSeconds: 90 }))), []);
  const live = one(deploy(vllm({ ...good, livenessProbe: http('/health', 8080) }), { terminationGracePeriodSeconds: 90 }));
  assert.match(live.findings[0].message, /restarts a healthy engine/);
});

test('unknown-path, liveness-on-generation, generation-timeout; /health_generate before vLLM 0.35', () => {
  const r = one(deploy(vllm({ ...good, readinessProbe: http('/healthz', 8000), livenessProbe: http('/v1/chat/completions', 8000) }), { terminationGracePeriodSeconds: 90 }));
  assert.deepEqual(ids(r), ['generation-timeout', 'liveness-on-generation', 'unknown-path']);
  assert.match(r.findings.find(f => f.id === 'unknown-path').message, /not in the list/);
  const old = one(deploy(vllm({ ...good, readinessProbe: http('/health_generate', 8000, { timeoutSeconds: 10 }) }), { terminationGracePeriodSeconds: 90 }));
  assert.deepEqual(ids(old), ['unknown-path']);
  assert.match(old.findings[0].message, /from 0\.35; this image is 0\.34\.1/);
  assert.equal(old.findings[0].source, SOURCES.vllm035);
  const now = one(deploy(vllm({ ...good, image: 'vllm/vllm-openai:v0.35.0', readinessProbe: http('/health_generate', 8000, { timeoutSeconds: 10 }) }), { terminationGracePeriodSeconds: 90 }));
  assert.deepEqual(ids(now), []);
  // unknown version: no claim either way
  assert.deepEqual(ids(one(deploy(vllm({ ...good, image: 'vllm/vllm-openai:nightly', readinessProbe: http('/health_generate', 8000, { timeoutSeconds: 10 }) }), { terminationGracePeriodSeconds: 90 }))), []);
  const sg = one(deploy(sglang({ startupProbe: http('/health', 30000, { periodSeconds: 10, failureThreshold: 90 }), readinessProbe: http('/generate', 30000), livenessProbe: http('/health', 30000) }), { terminationGracePeriodSeconds: 90 }));
  assert.deepEqual(ids(sg), ['generation-timeout']);
  assert.equal(sg.findings[0].probe, 'readiness');
  // an exec probe with a URL is checked as HTTP for port, generation and version, not for the path list
  const ex = one(deploy(vllm({ ...good, image: 'vllm/vllm-openai:v0.35.0', livenessProbe: { exec: { command: ['curl', '-f', 'http://localhost:8000/health_generate'] }, timeoutSeconds: 10 } }), { terminationGracePeriodSeconds: 90 }));
  assert.deepEqual(ids(ex), ['health-generate-available', 'liveness-on-generation']);
  const exOld = one(deploy(vllm({ ...good, livenessProbe: { exec: { command: ['curl', 'http://localhost:8000/whatever'] } } }), { terminationGracePeriodSeconds: 90 }));
  assert.deepEqual(ids(exOld), []);
});

test('readiness-missing and health-generate-available', () => {
  const r = one(deploy(vllm({ startupProbe: good.startupProbe, livenessProbe: good.livenessProbe }), { terminationGracePeriodSeconds: 90 }));
  assert.deepEqual(ids(r), ['readiness-missing']);
  assert.doesNotMatch(r.findings[0].advice, /health_generate/);
  const n = one(deploy(vllm({ ...good, image: 'vllm/vllm-openai:v0.35.0' }), { terminationGracePeriodSeconds: 90 }));
  assert.deepEqual(ids(n), ['health-generate-available']);
  assert.equal(n.findings[0].severity, 'info');
  const m = one(deploy(vllm({ startupProbe: good.startupProbe, image: 'vllm/vllm-openai:v0.35.0' }), { terminationGracePeriodSeconds: 90 }));
  assert.match(m.findings[0].advice, /health_generate/);
  // llm-d's image carries llm-d's version, not vLLM's
  assert.equal(one(deploy(vllm({ ...good, image: 'ghcr.io/llm-d/llm-d-cuda:v0.8.0' }), { terminationGracePeriodSeconds: 90 })).engine.version, null);
});

test('grace-period: default 30 s with no preStop; a preStop or 60 s passes; --shutdown-timeout above the grace period', () => {
  const r = one(deploy(vllm(good)));
  assert.deepEqual(ids(r), ['grace-period']);
  assert.match(r.findings[0].message, /Kubernetes default/); assert.equal(r.findings[0].source, SOURCES.llmd);
  assert.equal(r.engine.graceFrom, 'default');
  assert.deepEqual(ids(one(deploy(vllm({ ...good, lifecycle: { preStop: { sleep: { seconds: 10 } } } })))), []);
  assert.deepEqual(ids(one(deploy(vllm(good), { terminationGracePeriodSeconds: 60 }))), []);
  const s = one(deploy(vllm({ ...good, args: ['m', '--shutdown-timeout=45'], lifecycle: { preStop: { sleep: { seconds: 5 } } } }), { terminationGracePeriodSeconds: 40 }));
  assert.deepEqual(ids(s), ['grace-period']);
  assert.match(s.findings[0].message, /--shutdown-timeout 45/); assert.match(s.findings[0].advice, /at least 55/);
  assert.deepEqual(ids(one(deploy(vllm({ ...good, args: ['m', '--shutdown-timeout', '45'] }), { terminationGracePeriodSeconds: 60 }))), []);
});

test('workers: an LWS worker next to a leader, --headless, --node-rank, a Ray worker; an LWS of size 1 serves from its worker template', () => {
  const lws = {
    apiVersion: 'leaderworkerset.x-k8s.io/v1', kind: 'LeaderWorkerSet', metadata: { name: 'big' },
    spec: { leaderWorkerTemplate: {
      leaderTemplate: { spec: { terminationGracePeriodSeconds: 90, containers: [{ name: 'leader', ...vllm(good) }] } },
      workerTemplate: { spec: { containers: [{ name: 'worker', image: 'vllm/vllm-openai:v0.34.1', command: ['sh', '-c', 'bash /x/multi-node-serving.sh worker --ray_address=$(LWS_LEADER_ADDRESS)'], readinessProbe: http('/health', 8080), livenessProbe: { tcpSocket: { port: 6379 } } }] } },
    } },
  };
  const es = fromManifests(lws, 'lws.yaml');
  assert.deepEqual(es.map(e => e.name), ['big/leader/leader', 'big/worker/worker']);
  const r = audit(es);
  assert.deepEqual(r.findings.map(f => `${f.id}:${f.engine}:${f.probe}`), ['worker-probe:big/worker/worker:readiness']);
  assert.match(r.engines[1].worker, /LeaderWorkerSet worker/);
  // no readiness-missing or grace-period on a worker
  const bare = fromManifests({ ...lws, spec: { leaderWorkerTemplate: { ...lws.spec.leaderWorkerTemplate, workerTemplate: { spec: { containers: [{ name: 'w', image: 'vllm/vllm-openai:v0.34.1', command: ['ray', 'start', '--block'] }] } } } } }, 'x');
  assert.deepEqual(audit(bare).findings, []);
  const ray = one(deploy({ image: 'vllm/vllm-openai:v0.34.1', command: ['ray', 'start', '--block', '--address=head:6379'], readinessProbe: http('/health', 8000) }));
  assert.deepEqual(ids(ray), ['worker-probe']);
  assert.match(ray.engine.worker, /Ray worker/);
  const head = { name: 'h', part: null, argv: ['vllm', 'serve', 'm', '--headless'] };
  assert.match(workerOf(head, { headless: true }), /headless/);
  assert.match(workerOf({ part: null, argv: [] }, { node_rank: 1 }), /node-rank 1/);
  assert.equal(workerOf({ part: null, argv: [] }, { node_rank: 0 }), null);
  assert.equal(workerOf({ part: null, argv: ['bash', 'x.sh', 'leader', ';', 'vllm', 'serve', 'm'] }, {}), null);
  const sgw = one(deploy(sglang({ args: ['--model-path', 'm', '--node-rank', '1'], readinessProbe: { tcpSocket: { port: 30000 } } })));
  assert.deepEqual(ids(sgw), ['worker-probe']);
  // a size-1 LWS (no leaderTemplate): the worker template is the serving pod
  const single = { ...lws, spec: { leaderWorkerTemplate: { size: 1, workerTemplate: lws.spec.leaderWorkerTemplate.leaderTemplate } } };
  const s = fromManifests(single, 'x');
  assert.equal(s[0].part, null); assert.deepEqual(audit(s).findings, []);
});

test('llm-d\'s P/D guide (DisaggregatedSet): named ports and its own startup budget pass; --shutdown-timeout 45 outlasts the default grace period', () => {
  const es = readEngines(fs.readFileSync(GUIDE, 'utf8'), GUIDE);
  assert.deepEqual(es.map(e => e.name), ['pd-disagg-vllm/prefill/modelserver', 'pd-disagg-vllm/decode/modelserver']);
  assert.deepEqual(es.map(e => e.role), ['prefill', 'decode']);
  const r = audit(es);
  assert.deepEqual(r.engines.map(e => e.port), [8000, 8200]);
  assert.deepEqual(r.engines.map(e => e.probes.startup.budgetSeconds), [3615, 3615]);
  assert.deepEqual(r.findings.map(f => f.id), ['grace-period', 'grace-period']);
  assert.ok(r.findings.every(f => /--shutdown-timeout 45/.test(f.message)));
});

test('inputs: multi-document YAML, a kubectl List, JSON, a shell command; names deduplicated; no engine or a bad file is a usage error', () => {
  const y = `apiVersion: v1
kind: Pod
metadata: { name: p }
spec:
  containers:
    - name: e
      image: vllm/vllm-openai:v0.34.1
---
apiVersion: v1
kind: Pod
metadata: { name: p }
spec:
  containers:
    - name: e
      image: vllm/vllm-openai:v0.34.1
`;
  const es = readEngines(y, 'pods.yaml');
  assert.equal(es.length, 2);
  assert.deepEqual(audit(es).engines.map(e => e.name), ['p/e', 'p/e#2']);
  const list = { apiVersion: 'v1', kind: 'List', items: [deploy(vllm(good)), deploy({ name: 'sidecar', image: 'envoy' })] };
  assert.equal(readEngines(JSON.stringify(list), 'list.json').length, 1);
  const sh = fromManifests(deploy({ image: 'my/engine:1', command: ['sh', '-c', 'exec vllm serve m --port 9000'] }), 'x');
  assert.equal(sh[0].engine, 'vllm');
  assert.equal(checkEngine(sh[0]).engine.port, 9000);
  assert.throws(() => readEngines(JSON.stringify(deploy({ name: 'x', image: 'nginx' })), 'n.json'), UsageError);
  assert.throws(() => readEngines('', 'e.yaml'), /empty/);
  assert.throws(() => readEngines('{bad', 'b.json'), UsageError);
  assert.throws(() => readEngines('just words', 'w.txt'), /not a Kubernetes manifest/);
  assert.throws(() => audit([]), /no engines/);
  assert.throws(() => audit(es, { loadSeconds: -1 }), /positive/);
});

test('the example fleet: three errors, the report shape, text and JSON, --fail, --load-seconds, stdin', () => {
  const j = cli(['--profile', EX('probes-engines.yaml'), '--json']);
  assert.equal(j.status, 0, j.stderr);
  const r = JSON.parse(j.stdout);
  assert.equal(r.kind, 'aiinfra.inference.probes');
  assert.equal(r.verdict, 'failing'); assert.equal(r.blocking, 3);
  assert.deepEqual(r.counts, { error: 3, warning: 4, info: 1 });
  assert.deepEqual(r.findings.filter(f => f.severity === 'error').map(f => f.id).sort(), ['liveness-before-load', 'port-mismatch', 'worker-probe']);
  assert.deepEqual(r.load, { seconds: 600, assumed: true, annotation: 'aiinfra.io/load-seconds' });
  for (const e of r.engines) for (const k of ['name', 'kind', 'engine', 'image', 'version', 'role', 'worker', 'port', 'portFrom', 'probes', 'load', 'terminationGracePeriodSeconds', 'graceFrom', 'preStop', 'shutdownTimeout']) assert.ok(k in e, k);
  for (const f of r.findings) for (const k of ['id', 'engine', 'severity', 'probe', 'message', 'advice', 'source']) assert.ok(f[k] !== undefined, k);
  const t = cli(['--profile', EX('probes-engines.yaml')]);
  assert.equal(t.status, 0);
  assert.match(t.stdout, /Engine probes: failing \(3 errors/);
  assert.match(t.stdout, /assumed: set --load-seconds/);
  assert.match(t.stdout, /deepseek-v4\/worker\/vllm-worker .* worker/);
  assert.equal(cli(['--profile', EX('probes-engines.yaml'), '--fail']).status, 3);
  const quick = JSON.parse(cli(['--profile', EX('probes-engines.yaml'), '--load-seconds', '60', '--json']).stdout);
  assert.equal(quick.load.assumed, false);
  assert.ok(!quick.findings.some(f => f.id === 'liveness-before-load'));
  const ok = write('ok.json', deploy(vllm(good), { terminationGracePeriodSeconds: 90 }));
  assert.equal(cli(['--profile', ok, '--fail']).status, 0);
  const stdin = cli(['--profile', '-', '--json'], fs.readFileSync(ok, 'utf8'));
  assert.equal(JSON.parse(stdin.stdout).verdict, 'ok');
});

test('usage errors exit 2', () => {
  assert.equal(cli([]).status, 2);
  assert.equal(cli(['--profile', '-', '--profile', '-']).status, 2);
  assert.equal(cli(['--profile', EX('probes-engines.yaml'), '--load-seconds', 'soon']).status, 2);
  assert.equal(cli(['--profile', EX('probes-engines.yaml'), '--load-seconds', '0']).status, 2);
  const none = write('none.yaml', 'apiVersion: v1\nkind: Pod\nmetadata: { name: p }\nspec:\n  containers:\n    - name: web\n      image: nginx\n');
  const r = cli(['--profile', none]);
  assert.equal(r.status, 2); assert.match(r.stderr, /no vLLM or SGLang container/);
});
