import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { UsageError } from '../src/cli.mjs';
import { parseTarget, parseFrom, imageVersion, isLmcacheImage, vcmp, roleOf, readInputs, preflight, SOURCES } from '../src/lmcache-preflight.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXAMPLE = path.join(ROOT, 'examples', 'lmcache-fleet.yaml');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmcache-preflight-'));
const write = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f; };
const cli = (args, input) => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'lmcache-preflight', ...args], { encoding: 'utf8', input });
const run = (texts, target = '0.5.9', opts = {}) => {
  const ins = [].concat(texts).map((t, i) => readInputs(t, `f${i}.yaml`));
  return preflight({ units: ins.flatMap(x => x.units), documents: ins.flatMap(x => x.documents) }, { target, ...opts });
};
const ids = r => r.findings.map(f => f.id).sort();
const find = (r, id) => r.findings.filter(f => f.id === id);

// a Deployment with one container
const dep = (name, { image = 'lmcache/standalone:v0.5.8', command = ['lmcache', 'server'], args = [], env = [], labels = { app: name }, extra = '', pod = '', annotations = null } = {}) => `apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${name}
spec:
  template:
    metadata:
      labels: ${JSON.stringify(labels)}
${annotations ? `      annotations: ${JSON.stringify(annotations)}\n` : ''}    spec:
${pod}      containers:
        - name: c
          image: ${image}
          command: ${JSON.stringify(command)}
          args: ${JSON.stringify(args)}
${env.length ? '          env:\n' + env.map(([k, v]) => `            - name: ${k}\n              value: "${v}"`).join('\n') + '\n' : ''}${extra}`;
const kv = (keys, extra = {}) => JSON.stringify({ kv_connector: 'LMCacheMPConnector', kv_role: 'kv_both', ...extra, kv_connector_extra_config: keys });
const engine = (name, { image = 'lmcache/vllm-openai:v0.5.9', urls = ['grpc://lmcache-server:5555'], model = 'm', tp = null, chunk = null, more = [], extra = '', pod = '' } = {}) =>
  dep(name, { image, command: ['vllm', 'serve', model], args: [...(tp ? ['--tensor-parallel-size', String(tp)] : []), ...more, '--kv-transfer-config', kv({ 'lmcache.mp.server_urls': urls, ...(chunk ? { 'lmcache.mp.chunk_size': chunk } : {}) })], extra, pod });
const service = (name, selector, labels = null) => `apiVersion: v1
kind: Service
metadata:
  name: ${name}
${labels ? `  labels: ${JSON.stringify(labels)}\n` : ''}spec:
  selector: ${JSON.stringify(selector)}
`;

test('versions: target, --from, lmcache image tags, post releases', () => {
  assert.deepEqual(parseTarget('0.5.9'), { version: '0.5.9', through: '0.5.9', beyond: false });
  assert.deepEqual(parseTarget('v0.5.7.post1'), { version: '0.5.7.post1', through: '0.5.7.post1', beyond: false });
  assert.deepEqual(parseTarget('0.5.8'), { version: '0.5.8', through: '0.5.7.post1', beyond: false });
  assert.equal(parseTarget('0.6.0').beyond, true);
  for (const t of ['0.5.7', '0.4.9', 'latest', '', true, undefined, '0.5']) assert.throws(() => parseTarget(t), UsageError, String(t));
  assert.equal(parseFrom(null), null); assert.equal(parseFrom('v0.5.8'), '0.5.8'); assert.equal(parseFrom('0.5.7post1'), '0.5.7.post1');
  assert.throws(() => parseFrom('x'), UsageError);
  assert.equal(vcmp('0.5.7', '0.5.7.post1'), -1); assert.equal(vcmp('0.5.7.post1', '0.5.8'), -1); assert.equal(vcmp('0.5.9', '0.5.9'), 0);
  assert.equal(imageVersion('lmcache/vllm-openai:v0.5.8'), '0.5.8');
  assert.equal(imageVersion('docker.io/lmcache/vllm-openai:v0.5.9-lightweight'), '0.5.9');
  assert.equal(imageVersion('lmcache/standalone:v0.5.7.post1'), '0.5.7.post1');
  for (const i of ['lmcache/standalone', 'lmcache/standalone:latest', 'vllm/vllm-openai:v0.35.0', 'lmcache/standalone@sha256:abc', 'registry:5000/lmcache', null]) assert.equal(imageVersion(i), null, String(i));
  assert.equal(isLmcacheImage('registry.example/mirror/lmcache/sglang:v0.5.9'), true);
  assert.equal(isLmcacheImage('vllm/vllm-openai:v0.35.0'), false);
});

test('inputs: servers, coordinators, engines, Services, monitors, operator resources, command lines', () => {
  assert.equal(roleOf(['lmcache', 'server', '--chunk-size', '256']), 'server');
  assert.equal(roleOf(['/usr/local/bin/lmcache', '--verbose', 'coordinator']), 'coordinator');
  assert.equal(roleOf(['python3', '-m', 'lmcache.cli', 'server']), 'server');
  assert.equal(roleOf(['lmcache', 'bench', 'server']), null);
  assert.equal(roleOf(['vllm', 'serve', 'm']), null);
  const { units, documents } = readInputs(fs.readFileSync(EXAMPLE, 'utf8'), EXAMPLE);
  assert.deepEqual(units.map(u => [u.name, u.role]), [['lmcache-server/server', 'server'], ['lmcache-coordinator/coordinator', 'coordinator'], ['llama-chat/vllm', 'engine'], ['llama-batch/vllm', 'engine']]);
  assert.deepEqual(documents.map(d => d.kind), ['Service', 'Service', 'ServiceMonitor']);
  const chat = units[2];
  assert.deepEqual(chat.urls, ['tcp://lmcache-server:5555']);
  assert.equal(chat.model, 'meta-llama/Llama-3.3-70B-Instruct'); assert.equal(chat.worldSize, 4); assert.equal(chat.connector, 'LMCacheMPConnector');
  assert.equal(units[3].chunkSize, 512); assert.equal(units[3].kvDtype, 'fp8');
  // a command line, with leading environment
  const c = readInputs('LMCACHE_ROCM_HOST_EVENT_WAIT=1 lmcache server --transport zmq', 'server.sh');
  assert.equal(c.units[0].role, 'server'); assert.equal(c.units[0].flags.transport, 'zmq'); assert.equal(c.units[0].env.LMCACHE_ROCM_HOST_EVENT_WAIT, '1');
  const e = readInputs(`vllm serve q --tp 2 --pp 2 --kv-transfer-config '${kv({ 'lmcache.mp.server_urls': ['tcp://x:1'], 'lmcache.mp.chunk_size': 128 })}'`, 'e.sh');
  assert.equal(e.units[0].role, 'engine'); assert.equal(e.units[0].worldSize, 4); assert.equal(e.units[0].chunkSize, 128);
  // the = form of the flag, and a kubectl List in JSON
  const list = JSON.stringify({ kind: 'List', items: [{ kind: 'Pod', metadata: { name: 'p', labels: { a: 'b' } }, spec: { containers: [{ name: 'v', image: 'vllm/vllm-openai:v0.35.0', command: ['vllm', 'serve', 'm', `--kv-transfer-config=${kv({ 'lmcache.mp.server_urls': 'grpc://s:1' })}`] }] } }] });
  const l = readInputs(list, 'l.json');
  assert.deepEqual(l.units[0].urls, ['grpc://s:1']); assert.deepEqual(l.units[0].pod.labels, { a: 'b' });
  // a sidecar server (initContainers) counts; a workload without LMCache does not
  const side = readInputs(dep('w', { image: 'vllm/vllm-openai:v0.35.0', command: ['vllm', 'serve', 'm'] }).replace('      containers:', '      initContainers:\n        - name: lm\n          image: lmcache/standalone:v0.5.9\n          command: ["lmcache", "server"]\n      containers:'), 'w.yaml');
  assert.deepEqual(side.units.map(u => u.role), ['server']);
  for (const [t, re] of [['', /empty/], ['{', /not valid JSON/], ['vllm serve m', /must run lmcache/], [dep('x', { image: 'nginx', command: ['nginx'] }), /no LMCache/]]) assert.throws(() => readInputs(t, 'x'), re);
});

test('the example fleet: blocked by the transport default, the URL scheme, the removed flag, chunk sizes, the keyed /metrics and /root', () => {
  const r = run(fs.readFileSync(EXAMPLE, 'utf8'));
  assert.equal(r.kind, 'aiinfra.inference.lmcache-preflight'); assert.equal(r.verdict, 'blocked');
  assert.deepEqual(r.counts, { error: 7, warning: 1, info: 0 });
  assert.deepEqual(ids(r), ['chunk-size-agreement', 'coordinator-metrics-auth', 'coordinator-metrics-auth', 'fp8-l2-serde', 'nonroot-root-paths', 'rocm-host-event-wait', 'server-url-scheme', 'transport-default']);
  const t = find(r, 'transport-default')[0];
  assert.equal(t.severity, 'error'); assert.match(t.message, /llama-chat\/vllm dials tcp:\/\//); assert.match(t.message, /300 s/);
  assert.match(find(r, 'chunk-size-agreement')[0].setting, /llama-chat\/vllm=256, llama-batch\/vllm=512/);
  assert.ok(r.findings.every(f => f.source === SOURCES[f.since]));
  assert.ok(r.findings.findIndex(f => f.severity === 'warning') > r.findings.findIndex(f => f.severity === 'error'), 'errors first');
});

test('transport: explicit zmq keeps old clients, mismatches either way, a clean gRPC fleet is info, unknown clients warn', () => {
  const srv = (args = []) => dep('lmcache-server', { args });
  // explicit --transport zmq: tcp:// engines keep working; grpc:// engines do not
  let r = run([srv(['--transport', 'zmq']), engine('a', { urls: ['tcp://lmcache-server:5555'], image: 'lmcache/vllm-openai:v0.5.8' })]);
  assert.deepEqual(ids(r), []);
  assert.equal(r.verdict, 'no_known_incompatibilities');
  r = run([srv(['--transport', 'zmq']), engine('a', { urls: ['grpc://lmcache-server:5555'] })]);
  assert.deepEqual(ids(r), ['transport-mismatch']);
  r = run([srv(['--transport=grpc']), engine('a', { urls: ['tcp://lmcache-server:5555'] })]);
  assert.deepEqual(ids(r), ['transport-mismatch']); assert.match(r.findings[0].message, /speaks gRPC/);
  // every engine on 0.5.9 with grpc://: info only
  r = run([srv(), engine('a')]);
  assert.deepEqual(r.findings.map(f => [f.id, f.severity]), [['transport-default', 'info']]);
  assert.match(r.findings[0].message, /No engine in the input/);
  // an engine whose LMCache version can't be told from its image
  r = run([srv(), engine('a', { image: 'vllm/vllm-openai:v0.35.0' })]);
  assert.equal(find(r, 'transport-default')[0].severity, 'warning');
  assert.match(find(r, 'transport-default')[0].message, /version of a\/c is unknown/);
  // an older client on grpc:// still fails
  r = run([srv(), engine('a', { image: 'lmcache/vllm-openai:v0.5.8' })]);
  assert.equal(find(r, 'transport-default')[0].severity, 'error'); assert.match(find(r, 'transport-default')[0].message, /0\.5\.8 fails at the first request/);
  // a server already on 0.5.9 has crossed the default: no transport-default
  r = run([dep('lmcache-server', { image: 'lmcache/standalone:v0.5.9' }), engine('a')]);
  assert.deepEqual(ids(r), []);
  // --from overrides the image tags
  r = run([dep('lmcache-server', { image: 'lmcache/standalone:v0.5.9' }), engine('a')], '0.5.9', { from: '0.5.8' });
  assert.deepEqual(ids(r), ['transport-default']);
  assert.equal(r.components[0].version.source, 'flag');
});

test('which engine reaches which server: by Service selector or workload name, else assumed', () => {
  const s1 = dep('cache-a', { labels: { app: 'cache-a' } }), s2 = dep('cache-b', { labels: { app: 'cache-b' } });
  // reaches cache-a through a Service named kv-a; cache-b has no engines
  let r = run([s1, s2, service('kv-a', { app: 'cache-a' }), engine('e', { urls: ['tcp://kv-a.inference.svc:5555'] })]);
  const t = find(r, 'transport-default');
  assert.deepEqual(t.map(f => [f.component, f.severity]).sort(), [['cache-a/c', 'error'], ['cache-b/c', 'info']]);
  assert.doesNotMatch(t[0].message + t[1].message, /assumed/);
  // a host that names nothing in the input: every server is assumed
  r = run([s1, s2, engine('e', { urls: ['tcp://elsewhere:5555'] })]);
  assert.deepEqual(find(r, 'transport-default').map(f => f.severity), ['error', 'error']);
  assert.match(find(r, 'transport-default')[0].message, /assumed/);
});

test('URLs: a scheme is required; ipc and inproc are deprecated', () => {
  let r = run([engine('a', { urls: ['grpc://x:1', 'x:2', 'ipc:///tmp/s', 'inproc://y'] })]);
  assert.deepEqual(ids(r), ['ipc-inproc-urls', 'server-url-scheme']);
  assert.match(find(r, 'server-url-scheme')[0].advice, /grpc:\/\/x:2/);
  assert.equal(find(r, 'ipc-inproc-urls')[0].severity, 'warning');
  // a target before 0.5.9 has none of these
  r = run([engine('a', { urls: ['x:2'], image: 'lmcache/vllm-openai:v0.5.8' })], '0.5.8');
  assert.deepEqual(ids(r), []);
});

test('--rocm-host-event-wait: the flag stops startup, the variable is ignored; not on images already past 0.5.9', () => {
  let r = run([dep('s', { args: ['--rocm-host-event-wait', '--transport', 'zmq'], env: [['LMCACHE_ROCM_HOST_EVENT_WAIT', '1']] })]);
  assert.deepEqual(r.findings.map(f => [f.id, f.severity, f.kind]), [['rocm-host-event-wait', 'error', 'removed'], ['rocm-host-event-wait', 'warning', 'removed']]);
  r = run([dep('s', { image: 'lmcache/standalone:v0.5.9', args: ['--rocm-host-event-wait'] })]);
  assert.deepEqual(ids(r), []);
});

test('chunk sizes: same model and world size on one server must agree; other models and world sizes are separate', () => {
  const s = dep('lmcache-server', { args: ['--chunk-size', '512', '--transport', 'zmq'] });
  const e = (n, o) => engine(n, { urls: ['tcp://lmcache-server:5555'], image: 'lmcache/vllm-openai:v0.5.9', ...o });
  // the server's floor is 512: a client asking 256 gets 512, so these agree
  let r = run([s, e('a', { chunk: 256 }), e('b', {})]);
  assert.deepEqual(ids(r), []);
  r = run([s, e('a', { chunk: 1024 }), e('b', {})]);
  assert.deepEqual(ids(r), ['chunk-size-agreement']);
  assert.match(r.findings[0].setting, /m × 1: a\/c=1024, b\/c=512/);
  // different world sizes or models: no conflict
  r = run([s, e('a', { chunk: 1024, tp: 2 }), e('b', {}), e('c', { model: 'other', chunk: 2048 })]);
  assert.deepEqual(ids(r), []);
});

test('fp8 KV caches: warned when a server crosses 0.5.9, not otherwise', () => {
  const fp8 = engine('a', { more: ['--kv-cache-dtype', 'fp8_e4m3'] });
  assert.deepEqual(ids(run([dep('lmcache-server', { args: ['--transport', 'grpc'] }), fp8])), ['fp8-l2-serde']);
  assert.deepEqual(ids(run([dep('lmcache-server', { image: 'lmcache/standalone:v0.5.9' }), fp8])), []);
  assert.deepEqual(ids(run([engine('a', { more: ['--kv-cache-dtype', 'auto'] }), dep('lmcache-server', { args: ['--transport', 'grpc'] })])), []);
});

test('coordinator: keyed /metrics against probes, ServiceMonitors, PodMonitors and annotations', () => {
  const probe = (k, p, headers = '') => `          ${k}:\n            httpGet:\n              path: ${p}\n              port: 8080\n${headers}`;
  const coord = (args, extra = '', o = {}) => dep('coord', { command: ['lmcache', 'coordinator'], args, extra, ...o });
  // no key: nothing changes
  assert.deepEqual(ids(run([coord([], probe('livenessProbe', '/metrics'))])), []);
  // key from the environment, a probe on /metrics: error; on /healthz: fine
  let r = run([dep('coord', { command: ['lmcache', 'coordinator'], env: [['LMCACHE_API_KEY_FILE', '/k']], extra: probe('livenessProbe', '/metrics') + probe('readinessProbe', '/healthz') })]);
  assert.deepEqual(r.findings.map(f => [f.id, f.setting]), [['coordinator-metrics-auth', 'livenessProbe httpGet /metrics'], ['coordinator-metrics-auth', 'API keys on']]);
  assert.equal(r.findings[1].severity, 'warning');
  // a probe that sends the key is fine
  r = run([coord(['--api-key-file', '/k'], probe('livenessProbe', '/metrics', '              httpHeaders:\n                - name: Authorization\n                  value: Bearer x\n'))]);
  assert.deepEqual(r.findings.map(f => f.severity), ['warning']);
  // --public-endpoint replaces the default list: /healthz now needs the key, unless listed; /metrics listed makes it public
  r = run([coord(['--api-key-file', '/k', '--public-endpoint', '/livez'], probe('readinessProbe', '/healthz'))]);
  assert.deepEqual(r.findings.map(f => f.id), ['coordinator-public-endpoints', 'coordinator-metrics-auth']);
  assert.match(r.findings[0].advice, /--public-endpoint \/healthz/);
  r = run([coord(['--api-key-file', '/k', '--public-endpoint=/healthz', '--public-endpoint', '/metrics'], probe('readinessProbe', '/healthz') + probe('livenessProbe', '/metrics'))]);
  assert.deepEqual(ids(r), []);
  // --no-public-endpoints: even /healthz needs the key
  r = run([coord(['--api-key-file', '/k', '--no-public-endpoints'], probe('readinessProbe', '/healthz'))]);
  assert.match(r.findings[0].message, /--no-public-endpoints/);
  // a ServiceMonitor through a Service, without credentials: error; with authorization: no error
  const sm = auth => `apiVersion: monitoring.coreos.com/v1\nkind: ServiceMonitor\nmetadata:\n  name: sm\nspec:\n  selector:\n    matchLabels: { team: kv }\n  endpoints:\n    - port: http\n${auth}`;
  const svc = service('coord-svc', { app: 'coord' }, { team: 'kv' });
  r = run([coord(['--api-key-file', '/k']), svc, sm('')]);
  assert.deepEqual(r.findings.map(f => [f.id, f.severity, f.setting]), [['coordinator-metrics-auth', 'error', 'ServiceMonitor sm']]);
  r = run([coord(['--api-key-file', '/k']), svc, sm('      authorization:\n        credentials: { name: lmcache-key, key: key }\n')]);
  assert.deepEqual(ids(r), []);
  // a PodMonitor selecting the pod; a monitor for another pod leaves this one unchecked (warning)
  const pm = sel => `apiVersion: monitoring.coreos.com/v1\nkind: PodMonitor\nmetadata:\n  name: pm\nspec:\n  selector:\n    matchLabels: ${JSON.stringify(sel)}\n  podMetricsEndpoints:\n    - port: http\n      path: /metrics\n`;
  assert.deepEqual(run([coord(['--api-key-file', '/k']), pm({ app: 'coord' })]).findings.map(f => f.severity), ['error']);
  assert.deepEqual(run([coord(['--api-key-file', '/k']), pm({ app: 'other' })]).findings.map(f => f.severity), ['warning']);
  // the prometheus.io/scrape annotation
  r = run([dep('coord', { command: ['lmcache', 'coordinator'], args: ['--api-key-file', '/k'], annotations: { 'prometheus.io/scrape': 'true' } })]);
  assert.match(r.findings[0].setting, /prometheus\.io\/scrape/);
  // a coordinator already on 0.5.9
  assert.deepEqual(ids(run([dep('coord', { image: 'lmcache/standalone:v0.5.9', command: ['lmcache', 'coordinator'], args: ['--api-key-file', '/k'] })])), []);
});

test('non-root images (0.5.7.post1): /root mounts and HF_HOME, fsGroup, runAsUser 0', () => {
  const vol = '          volumeMounts:\n            - { name: v, mountPath: /data }\n';
  let r = run([dep('s', { image: 'lmcache/standalone:v0.5.7', args: ['--transport', 'zmq'], env: [['HF_HOME', '/root/.cache/huggingface']] })], '0.5.7.post1');
  assert.deepEqual(r.findings.map(f => [f.id, f.severity, f.setting]), [['nonroot-root-paths', 'error', 'env HF_HOME=/root/.cache/huggingface']]);
  r = run([dep('s', { image: 'lmcache/standalone:v0.5.7', args: ['--transport', 'zmq'], extra: vol })], '0.5.7.post1');
  assert.deepEqual(r.findings.map(f => [f.id, f.severity]), [['nonroot-volume-owner', 'warning']]);
  r = run([dep('s', { image: 'lmcache/standalone:v0.5.7', args: ['--transport', 'zmq'], extra: vol, pod: '      securityContext: { fsGroup: 1000 }\n' })], '0.5.7.post1');
  assert.deepEqual(ids(r), []);
  r = run([dep('s', { image: 'lmcache/standalone:v0.5.7', args: ['--transport', 'zmq'], env: [['HF_HOME', '/root/hf']], pod: '      securityContext: { runAsUser: 0 }\n' })], '0.5.7.post1');
  assert.deepEqual(ids(r), []);
  // only lmcache images; and not once they are past 0.5.7.post1
  assert.deepEqual(ids(run([engine('e', { image: 'vllm/vllm-openai:v0.35.0', extra: '          volumeMounts:\n            - { name: v, mountPath: /root/.cache/huggingface }\n' })], '0.5.7.post1')), []);
  assert.deepEqual(ids(run([dep('s', { image: 'lmcache/standalone:v0.5.8', args: ['--transport', 'zmq'], env: [['HF_HOME', '/root/x']] })])), []);
});

test('the deprecated operator: latest or 0.5.9 without --transport zmq is blocked; pinned 0.5.8 is only deprecated', () => {
  const cr = (spec) => `apiVersion: lmcache.ai/v1alpha1\nkind: LMCacheEngine\nmetadata:\n  name: op\nspec:\n${spec}`;
  let r = run([cr('  replicas: 1\n')]);
  assert.deepEqual(r.findings.map(f => [f.id, f.severity]), [['operator-transport', 'error'], ['operator-deprecated', 'warning']]);
  assert.match(r.findings[0].setting, /unset: latest/);
  r = run([cr('  image: { tag: v0.5.9 }\n')]);
  assert.equal(find(r, 'operator-transport').length, 1);
  r = run([cr('  image: { tag: v0.5.9 }\n  extraArgs: ["--transport", "zmq"]\n')]);
  assert.deepEqual(ids(r), ['operator-deprecated']);
  r = run([cr('  image: { tag: v0.5.8 }\n')]);
  assert.deepEqual(ids(r), ['operator-deprecated']);
});

test('preflight: errors for nothing to check, --from not older than the target, a target past 0.5.9', () => {
  assert.throws(() => preflight({}, { target: '0.5.9' }), /nothing to check/);
  assert.throws(() => run([engine('a')], '0.5.9', { from: '0.5.9' }), /not older/);
  const r = run([engine('a', { image: 'lmcache/vllm-openai:v0.6.0' })], '0.6.0');
  assert.match(r.scope, /after v0\.5\.9 are not checked/); assert.match(r.scope, /Already at or past 0\.6\.0: a\/c/);
});

test('CLI: text, --json, --fail, stdin and usage errors', () => {
  let p = cli(['--profile', EXAMPLE, '--target', '0.5.9']);
  assert.equal(p.status, 0, p.stderr);
  assert.match(p.stdout, /LMCache 0\.5\.9 preflight: blocked \(7 blocking, 1 warnings, 0 info\) across 4 containers and 3 documents/);
  assert.match(p.stdout, /transport-default {2}lmcache-server\/server/);
  p = cli(['--profile', EXAMPLE, '--target', '0.5.9', '--json', '--fail']);
  assert.equal(p.status, 3);
  assert.equal(JSON.parse(p.stdout).blocking, 7);
  p = cli(['--profile', '-', '--target', '0.5.9', '--fail'], 'lmcache server --transport zmq');
  assert.equal(p.status, 0, p.stderr); assert.match(p.stdout, /no_known_incompatibilities/);
  p = cli(['--profile', '-', '--profile', '-', '--target', '0.5.9']);
  assert.equal(p.status, 2); assert.match(p.stderr, /stdin/);
  p = cli(['--target', '0.5.9']);
  assert.equal(p.status, 2);
  p = cli(['--profile', EXAMPLE, '--target', '0.5.9', '--from']);
  assert.equal(p.status, 2); assert.match(p.stderr, /--from takes/);
  p = cli(['--profile', write('bad.yaml', 'apiVersion: v1\nkind: ConfigMap\ndata: {}\n'), '--target', '0.5.9']);
  assert.equal(p.status, 2); assert.match(p.stderr, /no LMCache/);
  p = cli(['--profile', EXAMPLE, '--target', '0.5']);
  assert.equal(p.status, 2);
});
