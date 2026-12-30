import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { UsageError } from '../src/cli.mjs';
import { parseTarget, parseFrom, imageVersion, isRayImage, vcmp, readInputs, preflight, SOURCES } from '../src/ray-preflight.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXAMPLE = path.join(ROOT, 'examples', 'ray-fleet.yaml');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ray-preflight-'));
const write = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f; };
const cli = (args, input) => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'ray-preflight', ...args], { encoding: 'utf8', input });
const run = (texts, target = '2.61', opts = {}) => {
  const ins = [].concat(texts).map(t => (Array.isArray(t) ? readInputs(t[1], t[0]) : readInputs(t, 'f.yaml')));
  const all = k => ins.flatMap(x => x[k]);
  return preflight({ clusters: all('clusters'), serve: all('serve'), python: all('python'), documents: all('documents'), scrapeJobs: all('scrapeJobs') }, { target, ...opts });
};
const ids = r => r.findings.map(f => f.id).sort();
const find = (r, id) => r.findings.filter(f => f.id === id);

// a RayCluster with a head and one worker group
const cluster = (name, { version = '2.58.0', image = 'rayproject/ray:2.58.0-py311', headEnv = [], labels = { app: name }, annotations = null, ports = '' } = {}) => `apiVersion: ray.io/v1
kind: RayCluster
metadata:
  name: ${name}
spec:
${version ? `  rayVersion: '${version}'\n` : ''}  headGroupSpec:
    rayStartParams: {}
    template:
      metadata:
        labels: ${JSON.stringify(labels)}
${annotations ? `        annotations: ${JSON.stringify(annotations)}\n` : ''}      spec:
        containers:
          - name: ray-head
            image: ${image}
${headEnv.length ? '            env:\n' + headEnv.map(([k, v]) => `              - name: ${k}\n                value: "${v}"`).join('\n') + '\n' : ''}${ports}  workerGroupSpecs:
    - groupName: cpu
      template:
        metadata:
          labels: ${JSON.stringify(labels)}
        spec:
          containers:
            - name: ray-worker
              image: ${image}
`;
const podMonitor = (name, labels, auth = '') => `apiVersion: monitoring.coreos.com/v1
kind: PodMonitor
metadata:
  name: ${name}
spec:
  selector:
    matchLabels: ${JSON.stringify(labels)}
  podMetricsEndpoints:
    - port: metrics
${auth}`;
const serveConfig = body => `applications:\n${body}`;

test('versions, targets and images', () => {
  assert.deepEqual(parseTarget('2.61'), { version: '2.61.0', through: '2.61.0', beyond: false });
  assert.deepEqual(parseTarget('2.59.0'), { version: '2.59.0', through: '2.59.0', beyond: false });
  assert.deepEqual(parseTarget('2.60.1'), { version: '2.60.1', through: '2.59.0', beyond: false });
  assert.equal(parseTarget('2.62').beyond, true);
  assert.throws(() => parseTarget('2.58'), UsageError);
  assert.throws(() => parseTarget('latest'), UsageError);
  assert.throws(() => parseTarget(true), UsageError);
  assert.equal(parseFrom(null), null);
  assert.equal(parseFrom('2.58'), '2.58.0');
  assert.throws(() => parseFrom('two'), UsageError);
  assert.equal(vcmp('2.59.0', '2.61.0'), -1);
  assert.equal(imageVersion('rayproject/ray:2.58.0-py311-gpu'), '2.58.0');
  assert.equal(imageVersion('docker.io/rayproject/ray-llm:2.61.0'), '2.61.0');
  assert.equal(imageVersion('rayproject/ray-ml:2.57.1.abc123-py310'), '2.57.1');
  assert.equal(imageVersion('rayproject/ray:nightly'), null);
  assert.equal(imageVersion('rayproject/ray'), null);
  assert.equal(imageVersion('vllm/vllm-openai:v0.34.0'), null);
  assert.equal(isRayImage('anyscale/ray:2.58.0'), true);
  assert.equal(isRayImage('example.com/rayproject/ray@sha256:abc'), true);
  assert.ok(SOURCES['2.59.0'].includes('ray-2.59.0') && SOURCES['2.61.0'].includes('ray-2.61.0'));
});

test('the example: a RayService and a hand-run head going from 2.58 to 2.61', () => {
  const r = run([fs.readFileSync(EXAMPLE, 'utf8')]);
  assert.equal(r.verdict, 'blocked');
  assert.equal(r.blocking, 5);
  assert.deepEqual(r.counts, { error: 5, warning: 2, info: 2 });
  assert.deepEqual(ids(r), ['metrics-auth', 'metrics-auth', 'ray-agent-address', 'serve-backpressure', 'serve-llm-vllm', 'serve-name-hash', 'serve-target-ongoing-null', 'token-auth-default', 'token-auth-default']);
  assert.deepEqual(r.components.map(c => [c.name, c.version.current, c.version.source]), [['RayService chat', '2.58.0', 'rayVersion'], ['Deployment batch-ray-head', '2.58.0', 'image']]);
  const metrics = find(r, 'metrics-auth');
  assert.match(metrics.find(f => f.component === 'RayService chat').setting, /PodMonitor ray-pods/);
  assert.match(metrics.find(f => f.component === 'Deployment batch-ray-head').setting, /ServiceMonitor batch-ray, prometheus\.io\/scrape annotation/);
  const heads = find(r, 'token-auth-default');
  assert.equal(heads.find(f => f.component === 'Deployment batch-ray-head').severity, 'error');
  assert.equal(heads.find(f => f.component === 'RayService chat').severity, 'warning');
  assert.match(find(r, 'serve-llm-vllm')[0].message, /vLLM 0\.34\.0/);
  assert.deepEqual(r.releaseCoverage.map(c => c.version), ['2.60.0']);
  // findings are sorted: errors first
  assert.deepEqual([...new Set(r.findings.map(f => f.severity))], ['error', 'warning', 'info']);
});

test('a 2.59 target checks only 2.59', () => {
  const r = run([fs.readFileSync(EXAMPLE, 'utf8')], '2.59');
  assert.deepEqual(ids(r), ['ray-agent-address', 'serve-backpressure', 'serve-llm-vllm', 'serve-name-hash']);
  assert.match(find(r, 'serve-llm-vllm')[0].message, /2\.59 ships vLLM 0\.27\.0/);
  assert.equal(find(r, 'serve-llm-vllm')[0].since, '2.59.0');
  assert.deepEqual(r.releaseCoverage, []);
});

test('versions: --from and a cluster already past a release', () => {
  const at59 = cluster('a', { version: '2.59.0', image: 'rayproject/ray:2.59.0' });
  const r = run([at59, podMonitor('m', { app: 'a' })]);
  assert.ok(!find(r, 'ray-agent-address').length);
  assert.equal(find(r, 'metrics-auth').length, 1);
  const done = run([cluster('b', { version: '2.61.0' })]);
  assert.equal(done.findings.length, 0);
  assert.match(done.scope, /Already at or past 2\.61\.0: RayCluster b/);
  // no rayVersion: the image tag
  const img = run([cluster('c', { version: null, image: 'rayproject/ray:2.61.0' })]);
  assert.equal(img.components[0].version.source, 'image');
  assert.equal(img.findings.length, 0);
  // --from overrides both
  const f = run([cluster('d', { version: '2.61.0' })], '2.61', { from: '2.58.0' });
  assert.equal(f.components[0].version.source, 'flag');
  assert.ok(find(f, 'token-auth-default').length);
  assert.throws(() => run([cluster('e')], '2.61', { from: '2.61' }), /not older than/);
  // unknown version: every release is checked
  const u = run([cluster('g', { version: null, image: 'rayproject/ray:nightly' })]);
  assert.equal(u.components[0].version.current, null);
  assert.ok(find(u, 'token-auth-default').length);
});

test('token auth: opt-out, explicit token, invalid values and the skip-metrics switch', () => {
  const off = run([cluster('a', { headEnv: [['RAY_AUTH_MODE', 'disabled']] }), podMonitor('m', { app: 'a' })]);
  assert.deepEqual(ids(off), ['auth-disabled']);
  assert.equal(off.findings[0].severity, 'info');
  const bad = run([cluster('a', { headEnv: [['RAY_AUTH_MODE', 'none']] }), podMonitor('m', { app: 'a' })]);
  assert.deepEqual(ids(bad), ['auth-mode-value']);
  assert.equal(bad.blocking, 1);
  const tok = run([cluster('a', { headEnv: [['RAY_AUTH_MODE', 'token']] }), podMonitor('m', { app: 'a' })]);
  assert.deepEqual(ids(tok), ['metrics-auth']);
  const skip = run([cluster('a', { headEnv: [['RAY_AUTH_SKIP_METRICS', '1']] }), podMonitor('m', { app: 'a' })]);
  assert.deepEqual(ids(skip), ['token-auth-default']);
});

test('scrapes: credentials, KubeRay labels, Services, Prometheus jobs and nothing given', () => {
  const authed = run([cluster('a'), podMonitor('m', { app: 'a' }, '      authorization:\n        credentials:\n          name: ray-token\n          key: token\n')]);
  assert.ok(!find(authed, 'metrics-auth').length);
  const bearer = run([cluster('a'), podMonitor('m', { app: 'a' }, '      bearerTokenSecret:\n        name: ray-token\n        key: token\n')]);
  assert.ok(!find(bearer, 'metrics-auth').length);
  // a monitor on KubeRay's own labels reaches the cluster with no labels of its own
  const kr = run([cluster('a', { labels: {} }), podMonitor('m', { 'ray.io/node-type': 'head' })]);
  assert.equal(find(kr, 'metrics-auth')[0].severity, 'error');
  // a monitor that selects another app does not
  const other = run([cluster('a'), podMonitor('m', { app: 'b' })]);
  assert.equal(find(other, 'metrics-auth')[0].severity, 'warning');
  assert.match(find(other, 'metrics-auth')[0].message, /unchecked/);
  // a ServiceMonitor through a Service
  const svc = `apiVersion: v1\nkind: Service\nmetadata:\n  name: s\n  labels:\n    team: ml\nspec:\n  selector:\n    app: a\n---\napiVersion: monitoring.coreos.com/v1\nkind: ServiceMonitor\nmetadata:\n  name: sm\nspec:\n  selector:\n    matchLabels:\n      team: ml\n  endpoints:\n    - port: metrics\n`;
  const sm = run([cluster('a'), svc]);
  assert.match(find(sm, 'metrics-auth')[0].setting, /ServiceMonitor sm/);
  // a Prometheus config's Ray job
  const prom = 'global:\n  scrape_interval: 15s\nscrape_configs:\n  - job_name: ray\n    static_configs:\n      - targets: ["ray-head:8080"]\n  - job_name: node\n    static_configs:\n      - targets: ["n:9100"]\n';
  const pj = run([cluster('a'), prom]);
  assert.match(find(pj, 'metrics-auth')[0].setting, /scrape job ray/);
  assert.doesNotMatch(find(pj, 'metrics-auth')[0].setting, /node/);
  const pa = run([cluster('a'), prom.replace('job_name: ray\n', 'job_name: ray\n    bearer_token_file: /etc/ray/token\n')]);
  assert.ok(!find(pa, 'metrics-auth').length);
  // a Prometheus config in a ConfigMap
  const cm = `apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: prom\ndata:\n  prometheus.yml: |\n${prom.split('\n').map(l => '    ' + l).join('\n')}\n`;
  assert.match(find(run([cluster('a'), cm]), 'metrics-auth')[0].setting, /scrape job ray \(ConfigMap prom prometheus\.yml\)/);
  // annotation only
  const ann = run([cluster('a', { annotations: { 'prometheus.io/scrape': 'true' } })]);
  assert.match(find(ann, 'metrics-auth')[0].setting, /annotation/);
});

test('a hand-run head on a command line, and a worker', () => {
  const head = run([['head.sh', 'RAY_ADDRESS=x ray start --head --port=6379 --block']]);
  assert.equal(find(head, 'token-auth-default')[0].severity, 'error');
  assert.equal(head.components[0].kind, 'command');
  const worker = run([['w.sh', 'ray start --address=head:6379 --block']]);
  assert.ok(!find(worker, 'token-auth-default').length);
  assert.equal(find(worker, 'metrics-auth')[0].severity, 'warning');
  assert.throws(() => readInputs('ray status', 'x.sh'), /must run ray start/);
});

test('Serve configs: files, ConfigMaps, deploy_mode, null targets and names', () => {
  const cfg = serveConfig('  - name: app\n    import_path: app:app\n    deployments:\n      - name: "Model#1"\n        autoscaling_config:\n          target_ongoing_requests: ~\n      - name: Ok\n        autoscaling_config:\n          target_ongoing_requests: 2\n') + 'deploy_mode: MULTI_APP\n';
  const r = run([['serve.yaml', cfg]]);
  assert.deepEqual(ids(r), ['serve-deploy-mode', 'serve-name-hash', 'serve-target-ongoing-null']);
  assert.equal(find(r, 'serve-deploy-mode')[0].severity, 'warning');
  assert.equal(r.components[0].role, 'serve-config');
  assert.equal(r.components[0].deployments, 2);
  // a config already on 2.61 (--from) is not checked: --from must be older than the target, so use 2.60 → 2.61
  const mid = run([['serve.yaml', cfg]], '2.61', { from: '2.60.0' });
  assert.deepEqual(ids(mid), ['serve-target-ongoing-null']);
  const cm = `apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: serve\ndata:\n  config.yaml: |\n${cfg.split('\n').map(l => '    ' + l).join('\n')}\n`;
  assert.deepEqual(ids(run([cm])), ['serve-deploy-mode', 'serve-name-hash', 'serve-target-ongoing-null']);
  assert.match(run([cm]).findings[0].component, /ConfigMap serve config\.yaml/);
  // max_queued_requests -1 (no limit) is not a backpressure note
  const q = run([['s.yaml', serveConfig('  - name: a\n    import_path: a:a\n    deployments:\n      - name: D\n        max_queued_requests: -1\n')]]);
  assert.ok(!find(q, 'serve-backpressure').length);
});

test('Python applications are scanned as text', () => {
  const py = [
    'from ray import serve',
    'from ray.serve.config import ServeDeployMode',
    '# handle.options(use_new_handle_api=True) in a comment is ignored',
    'h = handle.options(use_new_handle_api=True)',
    '@serve.deployment(name="Embed#2", autoscaling_config={"target_ongoing_requests": None})',
    'class Embed: pass',
    'os.environ["RAY_AGENT_ADDRESS"] = "x"',
    'from ray.serve.llm import build_openai_app',
  ].join('\n');
  const r = run([['app.py', py]]);
  assert.deepEqual(ids(r), ['ray-agent-address', 'serve-deploy-mode', 'serve-handle-api', 'serve-llm-vllm', 'serve-name-hash', 'serve-target-ongoing-null']);
  assert.equal(find(r, 'serve-handle-api')[0].component, 'app.py:4');
  assert.equal(r.components[0].role, 'application');
  assert.throws(() => readInputs('import numpy\nprint(1)\n', 'x.py'), /does not use Ray/);
});

test('HAProxy stats port', () => {
  const ports = '            ports:\n              - name: haproxy-stats\n                containerPort: 8404\n';
  const r = run([cluster('a', { ports, headEnv: [['RAY_AUTH_SKIP_METRICS', '1']] })]);
  assert.match(find(r, 'haproxy-stats-port')[0].setting, /containerPort haproxy-stats: 8404/);
  const ok = run([cluster('a', { ports: ports.replace('8404', '9101'), headEnv: [['RAY_AUTH_SKIP_METRICS', '1']] })]);
  assert.ok(!find(ok, 'haproxy-stats-port').length);
  const mon = run([cluster('a', { headEnv: [['RAY_AUTH_SKIP_METRICS', '1']] }), podMonitor('m', { app: 'a' }).replace('port: metrics', 'port: haproxy')]);
  assert.match(find(mon, 'haproxy-stats-port')[0].component, /PodMonitor m/);
  assert.ok(!find(run([cluster('a', { ports })], '2.59'), 'haproxy-stats-port').length);
});

test('inputs: Lists, JSON, RayJob, workloads, errors', () => {
  const list = JSON.stringify({ kind: 'List', items: [{ apiVersion: 'ray.io/v1', kind: 'RayJob', metadata: { name: 'j' }, spec: { rayClusterSpec: { rayVersion: '2.58.0', headGroupSpec: { template: { spec: { containers: [{ name: 'h', image: 'rayproject/ray:2.58.0' }] } } } } } }] });
  const r = run([['l.json', list]]);
  assert.equal(r.components[0].name, 'RayJob j');
  assert.ok(find(r, 'token-auth-default').length);
  const sts = 'apiVersion: apps/v1\nkind: StatefulSet\nmetadata:\n  name: w\nspec:\n  template:\n    spec:\n      containers:\n        - name: c\n          image: rayproject/ray:2.58.0\n';
  assert.equal(run([sts]).components[0].name, 'StatefulSet w');
  const pod = 'apiVersion: v1\nkind: Pod\nmetadata:\n  name: p\nspec:\n  containers:\n    - name: c\n      image: busybox\n      command: ["ray", "start", "--head"]\n';
  assert.equal(find(run([pod]), 'token-auth-default')[0].severity, 'error');
  assert.throws(() => readInputs('', 'e.yaml'), /empty/);
  assert.throws(() => readInputs('{bad', 'e.json'), /not valid JSON/);
  assert.throws(() => readInputs('apiVersion: v1\nkind: Secret\nmetadata:\n  name: s\n', 'e.yaml'), /no RayCluster/);
  const bad = 'apiVersion: ray.io/v1\nkind: RayService\nmetadata:\n  name: x\nspec:\n  serveConfigV2: "applications: [unclosed"\n';
  assert.throws(() => readInputs(bad, 'b.yaml'), /serveConfigV2/);
  assert.throws(() => preflight({}, { target: '2.61' }), /nothing to check/);
});

test('CLI: text, JSON, --fail and usage errors', () => {
  const t = cli(['--profile', EXAMPLE, '--target', '2.61']);
  assert.equal(t.status, 0);
  assert.match(t.stdout, /Ray 2\.61\.0 preflight: blocked \(5 blocking, 2 warnings, 2 info\)/);
  assert.match(t.stdout, /Coverage 2\.60\.0: not read/);
  const j = cli(['--profile', EXAMPLE, '--target', '2.61', '--json']);
  const r = JSON.parse(j.stdout);
  assert.equal(r.kind, 'aiinfra.inference.ray-preflight');
  assert.equal(r.blocking, 5);
  assert.equal(cli(['--profile', EXAMPLE, '--target', '2.61', '--fail']).status, 3);
  const ok = write('ok.yaml', cluster('a', { version: '2.61.0' }));
  assert.equal(cli(['--profile', ok, '--target', '2.61', '--fail']).status, 0);
  assert.equal(cli(['--profile', '-', '--target', '2.61', '--json'], fs.readFileSync(EXAMPLE, 'utf8')).status, 0);
  assert.equal(cli(['--target', '2.61']).status, 2);
  assert.equal(cli(['--profile', EXAMPLE]).status, 2);
  assert.equal(cli(['--profile', EXAMPLE, '--target', '2.61', '--from']).status, 2);
  assert.equal(cli(['--profile', '-', '--profile', '-', '--target', '2.61']).status, 2);
  assert.equal(cli(['--profile', EXAMPLE, '--target', '2.50']).status, 2);
  const help = cli(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /ray-preflight --profile FILE/);
});
