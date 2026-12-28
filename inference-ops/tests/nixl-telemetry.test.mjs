import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { UsageError } from '../src/cli.mjs';
import { readInputs, check, enableState, fnmatch, nixlUse, telemetryOf, EVENTS, SOURCE } from '../src/nixl-telemetry.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXAMPLE = path.join(ROOT, 'examples', 'nixl-fleet.yaml');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nixl-telemetry-'));
const write = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f; };
const cli = (args, input) => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'nixl-telemetry', ...args], { encoding: 'utf8', input });
const run = texts => {
  const ins = [].concat(texts).map((t, i) => readInputs(t, `f${i}.yaml`));
  return check({ pods: ins.flatMap(x => x.pods), documents: ins.flatMap(x => x.documents) });
};
const ids = r => r.findings.map(f => f.id).sort();
const find = (r, id) => r.findings.filter(f => f.id === id);

const NIXL = (role = 'kv_both') => JSON.stringify({ kv_connector: 'NixlConnector', kv_role: role });
// a Deployment: one vLLM container (more containers through `more`), env as [name, value] pairs or raw YAML
const dep = (name, { env = [], ports = [], labels = { app: name }, annotations = null, args = ['--kv-transfer-config', NIXL()], more = '', envRaw = '', envFrom = false } = {}) => `apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${name}
spec:
  template:
    metadata:
      labels: ${JSON.stringify(labels)}
${annotations ? `      annotations: ${JSON.stringify(annotations)}\n` : ''}    spec:
      containers:
        - name: vllm
          image: vllm/vllm-openai:v0.35.0
          command: ["vllm", "serve", "m"]
          args: ${JSON.stringify(args)}
${env.length || envRaw ? '          env:\n' + env.map(([k, v]) => `            - name: ${k}\n              value: ${JSON.stringify(v)}`).join('\n') + (envRaw ? '\n' + envRaw : '') + '\n' : ''}${envFrom ? '          envFrom:\n            - configMapRef:\n                name: nixl-env\n' : ''}${ports.length ? '          ports:\n' + ports.map(([n, p]) => `            - name: ${n}\n              containerPort: ${p}`).join('\n') + '\n' : ''}${more}`;
const ON = [['NIXL_TELEMETRY_ENABLE', 'true'], ['NIXL_TELEMETRY_EXPORTER', 'prometheus']];
const podMonitor = (app, port) => `apiVersion: monitoring.coreos.com/v1
kind: PodMonitor
metadata:
  name: pm-${app}
spec:
  selector:
    matchLabels: {"app": "${app}"}
  podMetricsEndpoints:
    - port: ${port}`;

test('NIXL_TELEMETRY_ENABLE: the accepted values in any case are on; unset is off; others are invalid; references are unknown', () => {
  for (const v of ['y', 'yes', 'YES', 'On', 'true', 'TRUE', 'enable', '1', ' true ']) assert.equal(enableState(v), 'on', v);
  for (const v of ['false', '0', 'no', 'off', '']) assert.equal(enableState(v), 'off', v);
  for (const v of ['enabled', 'True1', '2', 'tru']) assert.equal(enableState(v), 'invalid', v);
  assert.equal(enableState(undefined), 'off');
  assert.equal(enableState(null), 'unknown');
  assert.equal(enableState(undefined, { envFrom: true }), 'unknown');
});

test('fnmatch: *, ? and classes, anchored', () => {
  assert.ok(fnmatch('agent_*', 'agent_tx_bytes'));
  assert.ok(fnmatch('agent_?x_bytes', 'agent_rx_bytes'));
  assert.ok(fnmatch('agent_[tr]x_bytes', 'agent_tx_bytes'));
  assert.ok(!fnmatch('agent_[!tr]x_bytes', 'agent_tx_bytes'));
  assert.ok(!fnmatch('tx_*', 'agent_tx_bytes'));
  assert.ok(fnmatch('agent_xfer_time', 'agent_xfer_time'));
  assert.ok(!fnmatch('agent.xfer.time', 'agentXxferXtime'), 'dots are literal');
  assert.equal(EVENTS.length, 9);
});

test('what counts as a NIXL agent: a Nixl kv_connector (also nested), a transfer backend flag, NIXL_ variables', () => {
  assert.deepEqual(nixlUse(['--kv-transfer-config', NIXL('kv_producer')], {}).why, ['kv_connector NixlConnector']);
  assert.equal(nixlUse(['--kv-transfer-config', NIXL('kv_producer')], {}).role, 'prefill');
  assert.equal(nixlUse([`--kv-transfer-config=${NIXL('kv_consumer')}`], {}).role, 'decode');
  const multi = JSON.stringify({ kv_connector: 'MultiConnector', kv_connector_extra_config: { connectors: [{ kv_connector: 'NixlConnector' }, { kv_connector: 'LMCacheConnectorV1' }] } });
  assert.deepEqual(nixlUse(['--kv-transfer-config', multi], {}).why, ['kv_connector NixlConnector']);
  assert.deepEqual(nixlUse(['--disaggregation-transfer-backend', 'nixl', '--disaggregation-mode', 'decode'], {}).why, ['--disaggregation-transfer-backend nixl']);
  assert.equal(nixlUse(['--disaggregation-transfer-backend', 'nixl', '--disaggregation-mode', 'decode'], {}).role, 'decode');
  assert.deepEqual(nixlUse(['--connector', 'NIXL'], {}).why, ['--connector NIXL']);
  assert.deepEqual(nixlUse([], { NIXL_PLUGIN_DIR: '/opt/nixl' }).why, ['env NIXL_PLUGIN_DIR']);
  assert.deepEqual(nixlUse(['--kv-transfer-config', JSON.stringify({ kv_connector: 'LMCacheConnectorV1' })], {}).why, []);
  assert.deepEqual(nixlUse(['--disaggregation-transfer-backend', 'mooncake'], {}).why, []);
});

test('telemetry settings: defaults, the exporter chosen, a port given as a string', () => {
  const t = telemetryOf({ NIXL_TELEMETRY_ENABLE: 'yes', NIXL_TELEMETRY_EXPORTER: 'Prometheus', NIXL_TELEMETRY_PROMETHEUS_PORT: '9401' });
  assert.equal(t.enabled, 'on'); assert.equal(t.exporter, 'prometheus'); assert.equal(t.port, 9401); assert.equal(t.bind, '0.0.0.0');
  assert.equal(telemetryOf({ NIXL_TELEMETRY_ENABLE: '1' }).port, 9090, 'default port');
  assert.equal(telemetryOf({ NIXL_TELEMETRY_ENABLE: '1', NIXL_TELEMETRY_DIR: '/dev/shm/nixl' }).exporter, 'shared-memory');
  assert.equal(telemetryOf({ NIXL_TELEMETRY_ENABLE: '1' }).exporter, 'none');
  assert.equal(telemetryOf({ NIXL_TELEMETRY_ENABLE: '1', NIXL_TELEMETRY_EXPORTER: 'otlp' }).exporter, 'unknown:otlp');
  assert.equal(telemetryOf({ NIXL_TELEMETRY_PROMETHEUS_LOCAL: 'TRUE' }).bind, '127.0.0.1');
  assert.equal(telemetryOf({ NIXL_TELEMETRY_PROMETHEUS_PORT: '90x' }).port, null);
  assert.equal(telemetryOf({ NIXL_TELEMETRY_PROMETHEUS_PORT: '70000' }).port, null);
  assert.deepEqual(telemetryOf({ NIXL_TELEMETRY_ENABLED_METRICS: ' agent_tx_*, agent_rx_* ,' }).metrics, ['agent_tx_*', 'agent_rx_*']);
});

test('the example: three errors, three warnings, three info, every finding cites the guide', () => {
  const r = run(fs.readFileSync(EXAMPLE, 'utf8'));
  assert.equal(r.kind, 'aiinfra.inference.nixl-telemetry');
  assert.equal(r.verdict, 'errors');
  assert.deepEqual(r.counts, { error: 3, warning: 3, info: 3 });
  assert.equal(r.blocking, 3);
  assert.deepEqual(ids(r), ['enable-invalid', 'exposed-all-interfaces', 'local-but-scraped', 'metrics-filter-drops', 'not-scraped', 'port-collision', 'port-not-declared', 'telemetry-asymmetric', 'telemetry-off']);
  assert.ok(r.findings.every(f => f.source === SOURCE && f.message && f.advice));
  assert.deepEqual(r.findings.map(f => f.severity), [...r.findings.map(f => f.severity)].sort((a, b) => ['error', 'warning', 'info'].indexOf(a) - ['error', 'warning', 'info'].indexOf(b)), 'worst first');
  assert.equal(r.agents.length, 4);
  const llama = r.agents.find(a => a.name === 'llama-decode/vllm');
  assert.deepEqual(llama.scrapedBy, ['PodMonitor llama-nixl']);
  assert.equal(llama.telemetry.bind, '127.0.0.1');
  assert.equal(r.agents.find(a => a.name === 'qwen-decode/vllm').telemetry.port, null, 'telemetry off: no listener');
  assert.equal(find(r, 'telemetry-asymmetric')[0].component, 'qwen3-32b');
});

test('an unaccepted ENABLE value is an error; an accepted one in odd case is on and clean when scraped', () => {
  let r = run(dep('a', { env: [['NIXL_TELEMETRY_ENABLE', 'True1'], ['NIXL_TELEMETRY_EXPORTER', 'prometheus']] }));
  assert.deepEqual(ids(r), ['enable-invalid']);
  assert.equal(r.agents[0].telemetry.enabled, 'invalid');
  r = run([dep('a', { env: [['NIXL_TELEMETRY_ENABLE', 'YES'], ['NIXL_TELEMETRY_EXPORTER', 'prometheus'], ['NIXL_TELEMETRY_PROMETHEUS_LOCAL', 'false']], ports: [['nixl-metrics', 9090]] }), podMonitor('a', 'nixl-metrics')]);
  assert.equal(r.agents[0].telemetry.enabled, 'on');
  assert.deepEqual(ids(r), ['exposed-all-interfaces']);
  assert.equal(r.verdict, 'ok');
});

test('NIXL in use with telemetry off is info; settings without ENABLE are a warning', () => {
  let r = run(dep('a'));
  assert.deepEqual(ids(r), ['telemetry-off']);
  assert.equal(r.verdict, 'ok');
  r = run(dep('a', { env: [['NIXL_TELEMETRY_EXPORTER', 'prometheus']] }));
  assert.deepEqual(ids(r), ['configured-not-enabled']);
  assert.match(find(r, 'configured-not-enabled')[0].message, /not set \(default false\)/);
  r = run(dep('a', { env: [['NIXL_TELEMETRY_ENABLE', 'false'], ['NIXL_TELEMETRY_DIR', '/dev/shm/nixl']] }));
  assert.deepEqual(ids(r), ['configured-not-enabled']);
});

test('envFrom and valueFrom: unknown, never off', () => {
  let r = run(dep('a', { envFrom: true }));
  assert.equal(r.agents[0].telemetry.enabled, 'unknown');
  assert.deepEqual(ids(r), ['telemetry-unknown']);
  assert.match(r.findings[0].setting, /envFrom/);
  r = run(dep('a', { envRaw: '            - name: NIXL_TELEMETRY_ENABLE\n              valueFrom: {"configMapKeyRef": {"name": "nixl", "key": "enable"}}' }));
  assert.equal(r.agents[0].telemetry.enabled, 'unknown');
  assert.ok(ids(r).includes('telemetry-unknown'));
  assert.ok(!ids(r).includes('telemetry-off'));
});

test('exporters: none, an undocumented name, two at once', () => {
  assert.deepEqual(ids(run(dep('a', { env: [['NIXL_TELEMETRY_ENABLE', 'on']] }))), ['no-exporter']);
  assert.deepEqual(ids(run(dep('a', { env: [['NIXL_TELEMETRY_ENABLE', 'on'], ['NIXL_TELEMETRY_EXPORTER', 'otlp']] }))), ['unknown-exporter']);
  const r = run([dep('a', { env: [...ON, ['NIXL_TELEMETRY_DIR', '/dev/shm/nixl']], ports: [['nixl-metrics', 9090]] }), podMonitor('a', 'nixl-metrics')]);
  assert.deepEqual(ids(r), ['exposed-all-interfaces', 'two-exporters']);
  assert.deepEqual(ids(run(dep('a', { env: [['NIXL_TELEMETRY_ENABLE', 'on'], ['NIXL_TELEMETRY_DIR', '/dev/shm/nixl']] }))), [], 'shared memory alone is clean');
  assert.equal(run(dep('a', { env: [['NIXL_TELEMETRY_ENABLE', 'on'], ['NIXL_TELEMETRY_DIR', '/dev/shm/nixl']] })).agents[0].telemetry.dir, '/dev/shm/nixl');
});

test('numbers: buffer size, run interval and port must be positive integers (a port up to 65535)', () => {
  const r = run(dep('a', { env: [['NIXL_TELEMETRY_ENABLE', 'on'], ['NIXL_TELEMETRY_DIR', '/d'], ['NIXL_TELEMETRY_BUFFER_SIZE', '4k'], ['NIXL_TELEMETRY_RUN_INTERVAL', '0']] }));
  assert.deepEqual(find(r, 'bad-number').map(f => f.setting).sort(), ['NIXL_TELEMETRY_BUFFER_SIZE=4k', 'NIXL_TELEMETRY_RUN_INTERVAL=0']);
  assert.equal(r.verdict, 'errors');
  const p = run(dep('a', { env: [...ON, ['NIXL_TELEMETRY_PROMETHEUS_PORT', '99999']] }));
  assert.deepEqual(ids(p), ['bad-number']);
  assert.deepEqual(ids(run(dep('a', { env: [['NIXL_TELEMETRY_ENABLE', 'on'], ['NIXL_TELEMETRY_DIR', '/d'], ['NIXL_TELEMETRY_BUFFER_SIZE', '8192'], ['NIXL_TELEMETRY_RUN_INTERVAL', '250']] }))), []);
});

test('port collisions: another container port, an engine --port, two NIXL exporters in one pod', () => {
  const side = '        - name: side\n          image: x\n          ports:\n            - containerPort: 9090\n';
  let r = run(dep('a', { env: ON, ports: [['nixl-metrics', 9090]], more: side }));
  assert.ok(ids(r).includes('port-collision'));
  assert.match(find(r, 'port-collision')[0].message, /side containerPort/);
  r = run(dep('a', { env: ON, ports: [['nixl-metrics', 9090]], args: ['--port', '9090', '--kv-transfer-config', NIXL()] }));
  assert.match(find(r, 'port-collision')[0].message, /vllm --port/);
  const twin = `        - name: vllm2\n          image: vllm/vllm-openai:v0.35.0\n          args: ["--kv-transfer-config", ${JSON.stringify(NIXL())}]\n          env:\n            - name: NIXL_TELEMETRY_ENABLE\n              value: "1"\n            - name: NIXL_TELEMETRY_EXPORTER\n              value: prometheus\n`;
  r = run(dep('a', { env: ON, more: twin }));
  assert.equal(find(r, 'port-collision').length, 2, 'each side of the clash');
  assert.ok(find(r, 'port-collision').some(f => /NIXL exporter/.test(f.message)));
  r = run(dep('a', { env: [...ON, ['NIXL_TELEMETRY_PROMETHEUS_PORT', '9401']], ports: [['nixl-metrics', 9401]], more: side }));
  assert.ok(!ids(r).includes('port-collision'), 'a different port does not clash');
});

test('scrapes: annotations, a PodMonitor by name or number, a ServiceMonitor through a Service; a wrong port is not a scrape', () => {
  const base = { env: [...ON, ['NIXL_TELEMETRY_PROMETHEUS_LOCAL', 'yes']], ports: [['nixl-metrics', 9090]] };
  // annotation on the right port
  let r = run(dep('a', { ...base, annotations: { 'prometheus.io/scrape': 'true', 'prometheus.io/port': '9090' } }));
  assert.deepEqual(r.agents[0].scrapedBy, ['prometheus.io annotations']);
  assert.ok(ids(r).includes('local-but-scraped'));
  // annotation on another port: not a scrape of NIXL
  r = run(dep('a', { ...base, annotations: { 'prometheus.io/scrape': 'true', 'prometheus.io/port': '8000' } }));
  assert.deepEqual(r.agents[0].scrapedBy, []);
  assert.deepEqual(ids(r), ['local-only']);
  // PodMonitor by targetPort number
  r = run([dep('a', base), 'apiVersion: monitoring.coreos.com/v1\nkind: PodMonitor\nmetadata:\n  name: pm\nspec:\n  selector:\n    matchLabels: {"app": "a"}\n  podMetricsEndpoints:\n    - targetPort: 9090']);
  assert.deepEqual(r.agents[0].scrapedBy, ['PodMonitor pm']);
  // PodMonitor whose selector does not match
  r = run([dep('a', base), podMonitor('b', 'nixl-metrics')]);
  assert.deepEqual(r.agents[0].scrapedBy, []);
  // ServiceMonitor through a Service
  const svc = 'apiVersion: v1\nkind: Service\nmetadata:\n  name: a-metrics\n  labels: {"monitor": "nixl"}\nspec:\n  selector: {"app": "a"}\n  ports:\n    - name: nixl\n      port: 9090\n      targetPort: nixl-metrics';
  const sm = 'apiVersion: monitoring.coreos.com/v1\nkind: ServiceMonitor\nmetadata:\n  name: sm\nspec:\n  selector:\n    matchLabels: {"monitor": "nixl"}\n  endpoints:\n    - port: nixl';
  r = run([dep('a', { ...base, env: ON }), svc, sm]);
  assert.deepEqual(r.agents[0].scrapedBy, ['ServiceMonitor sm (Service a-metrics)']);
  assert.deepEqual(ids(r), ['exposed-all-interfaces']);
  assert.equal(r.documents.length, 2);
});

test('the ENABLED_METRICS allowlist: matching nothing documented is a warning; leaving out dropped events is info', () => {
  const env = m => [['NIXL_TELEMETRY_ENABLE', '1'], ['NIXL_TELEMETRY_DIR', '/d'], ['NIXL_TELEMETRY_ENABLED_METRICS', m]];
  assert.deepEqual(ids(run(dep('a', { env: env('xfer_*,tx_bytes') }))), ['metrics-filter-empty']);
  assert.deepEqual(ids(run(dep('a', { env: env('agent_tx_bytes') }))), ['metrics-filter-drops']);
  assert.deepEqual(ids(run(dep('a', { env: env('agent_*') }))), []);
  assert.deepEqual(ids(run(dep('a', { env: env('agent_tx_bytes,agent_telemetry_events_dropped') }))), []);
});

test('P/D groups: asymmetry by llm-d labels and by DisaggregatedSet roles; one role only is not asymmetric', () => {
  const pre = dep('p', { env: [['NIXL_TELEMETRY_ENABLE', '1'], ['NIXL_TELEMETRY_DIR', '/d']], labels: { app: 'p', 'llm-d.ai/model': 'm1', 'llm-d.ai/role': 'prefill' } });
  const dec = dep('d', { labels: { app: 'd', 'llm-d.ai/model': 'm1', 'llm-d.ai/role': 'decode' } });
  let r = run([pre, dec]);
  assert.deepEqual(ids(r), ['telemetry-asymmetric', 'telemetry-off']);
  assert.equal(find(r, 'telemetry-asymmetric')[0].severity, 'warning');
  // both on: nothing
  r = run([pre, dep('d', { env: [['NIXL_TELEMETRY_ENABLE', '1'], ['NIXL_TELEMETRY_DIR', '/d']], labels: { app: 'd', 'llm-d.ai/model': 'm1', 'llm-d.ai/role': 'decode' } })]);
  assert.deepEqual(ids(r), []);
  // same role only
  r = run([pre, dep('p2', { labels: { app: 'p2', 'llm-d.ai/model': 'm1', 'llm-d.ai/role': 'prefill' } })]);
  assert.ok(!ids(r).includes('telemetry-asymmetric'));
  // DisaggregatedSet roles
  const ds = `apiVersion: leaderworkerset.x-k8s.io/v1
kind: DisaggregatedSet
metadata:
  name: ds1
spec:
  roles:
    - name: prefill
      template:
        metadata:
          labels: {"app": "ds1-p"}
        spec:
          containers:
            - name: vllm
              image: vllm/vllm-openai:v0.35.0
              args: ["--kv-transfer-config", ${JSON.stringify(NIXL())}]
              env:
                - name: NIXL_TELEMETRY_ENABLE
                  value: "1"
                - name: NIXL_TELEMETRY_DIR
                  value: /d
    - name: decode
      template:
        metadata:
          labels: {"app": "ds1-d"}
        spec:
          containers:
            - name: vllm
              image: vllm/vllm-openai:v0.35.0
              args: ["--kv-transfer-config", ${JSON.stringify(NIXL())}]`;
  r = run(ds);
  assert.deepEqual(r.agents.map(a => [a.name, a.role, a.group]), [['ds1/prefill/vllm', 'prefill', 'ds1'], ['ds1/decode/vllm', 'decode', 'ds1']]);
  assert.deepEqual(ids(r), ['telemetry-asymmetric', 'telemetry-off']);
});

test('LeaderWorkerSet leader and worker templates, a kubectl List, a JSON document, a bare Pod', () => {
  const lws = `apiVersion: leaderworkerset.x-k8s.io/v1
kind: LeaderWorkerSet
metadata:
  name: big
spec:
  leaderWorkerTemplate:
    leaderTemplate:
      spec:
        containers:
          - name: vllm
            args: ["--kv-transfer-config", ${JSON.stringify(NIXL())}]
    workerTemplate:
      spec:
        containers:
          - name: vllm
            args: ["--kv-transfer-config", ${JSON.stringify(NIXL())}]`;
  assert.deepEqual(run(lws).agents.map(a => a.name), ['big/leader/vllm', 'big/worker/vllm']);
  const list = JSON.stringify({ apiVersion: 'v1', kind: 'List', items: [
    { apiVersion: 'v1', kind: 'Pod', metadata: { name: 'p1' }, spec: { containers: [{ name: 'e', args: ['--disaggregation-transfer-backend', 'nixl'] }] } },
    { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'cm' }, data: { a: 'b' } }] });
  const r = run(list);
  assert.deepEqual(r.agents.map(a => a.name), ['p1/e']);
  assert.equal(r.agents[0].kind, 'Pod');
});

test('no NIXL workloads: no agents, verdict no_nixl_workloads, exit 0 with a message', () => {
  const r = run('apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\nspec:\n  template:\n    spec:\n      containers:\n        - name: nginx\n          image: nginx');
  assert.equal(r.verdict, 'no_nixl_workloads');
  assert.deepEqual(r.agents, []);
  const f = write('web.yaml', 'apiVersion: v1\nkind: Pod\nmetadata:\n  name: web\nspec:\n  containers:\n    - name: nginx\n      image: nginx\n');
  const c = cli(['--profile', f]);
  assert.equal(c.status, 0, c.stderr);
  assert.match(c.stdout, /nothing to check/);
});

test('inputs: empty, malformed YAML or JSON, and a scalar are usage errors', () => {
  assert.throws(() => readInputs('', 'x.yaml'), UsageError);
  assert.throws(() => readInputs('kind: Deployment\nspec: [unclosed', 'x.yaml'), UsageError);
  assert.throws(() => readInputs('{bad json', 'x.json'), UsageError);
  assert.throws(() => readInputs('just some words', 'x.yaml'), UsageError);
});

test('CLI: text, --json, --fail exit codes, stdin, usage errors', () => {
  let c = cli(['--profile', EXAMPLE]);
  assert.equal(c.status, 0, c.stderr);
  assert.match(c.stdout, /NIXL telemetry: errors \(3 errors, 3 warnings, 3 info\) across 4 containers/);
  assert.match(c.stdout, /prometheus \(beta\)/);
  assert.match(c.stdout, /docs\.nvidia\.com\/nixl/);
  c = cli(['--profile', EXAMPLE, '--json']);
  assert.equal(JSON.parse(c.stdout).kind, 'aiinfra.inference.nixl-telemetry');
  assert.equal(cli(['--profile', EXAMPLE, '--fail']).status, 3);
  const clean = write('clean.yaml', dep('a'));
  assert.equal(cli(['--profile', clean, '--fail']).status, 0, 'info only does not fail');
  c = cli(['--profile', '-', '--json'], fs.readFileSync(EXAMPLE, 'utf8'));
  assert.equal(c.status, 0, c.stderr);
  assert.equal(JSON.parse(c.stdout).agents.length, 4);
  assert.equal(cli([]).status, 2);
  assert.equal(cli(['--profile', '-', '--profile', '-'], '').status, 2);
  const bad = write('bad.yaml', 'kind: Deployment\nspec: [unclosed\n');
  c = cli(['--profile', bad]);
  assert.equal(c.status, 2);
  assert.match(c.stderr, /not valid YAML or JSON/);
});

test('monitor candidates respect namespaces and actual scrape remains unknown', () => {
  const base = { env: ON, ports: [['nixl-metrics', 9090]], labels: { app: 'same' } };
  const ns = (s, n) => s.replace('metadata:\n', `metadata:\n  namespace: ${n}\n`);
  const a = ns(dep('a', base), 'alpha'), b = ns(dep('b', base), 'beta');
  const pm = ns(podMonitor('same', 'nixl-metrics'), 'alpha');
  const report = run([a, b, pm]);
  assert.deepEqual(report.agents.map(x => x.scrapedBy.length), [1, 0]);
  assert.ok(report.agents.every(x => x.actualScrape === 'unknown'));
  const cross = pm.replace('spec:\n', 'spec:\n  namespaceSelector: {"matchNames":["beta"]}\n');
  assert.deepEqual(run([a, b, cross]).agents.map(x => x.scrapedBy.length), [0, 1]);
  const unknown = run([dep('a', base), pm]).agents[0];
  assert.deepEqual(unknown.scrapedBy, []);
  assert.equal(unknown.uncertainScrapers.length, 1);
});

test('service monitor targets only services in its selected namespace, and services cannot span namespaces', () => {
  const base = { env: ON, ports: [['nixl-metrics', 9090]], labels: { app: 'same' } };
  const ns = (s, n) => s.replace('metadata:\n', `metadata:\n  namespace: ${n}\n`);
  const a = ns(dep('a', base), 'alpha'), b = ns(dep('b', base), 'beta');
  const svc = ns('apiVersion: v1\nkind: Service\nmetadata:\n  name: svc\n  labels: {"monitor":"yes"}\nspec:\n  selector: {"app":"same"}\n  ports:\n    - name: metrics\n      port: 9090', 'beta');
  const sm = ns('apiVersion: monitoring.coreos.com/v1\nkind: ServiceMonitor\nmetadata:\n  name: sm\nspec:\n  selector:\n    matchLabels: {"monitor":"yes"}\n  endpoints:\n    - port: metrics', 'alpha');
  assert.deepEqual(run([a, b, svc, sm]).agents.map(x => x.scrapedBy.length), [0, 0]);
  const cross = sm.replace('spec:\n', 'spec:\n  namespaceSelector: {"any":true}\n');
  assert.deepEqual(run([a, b, svc, cross]).agents.map(x => x.scrapedBy.length), [0, 1]);
});
