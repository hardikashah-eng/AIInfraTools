import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readInputs, preflight, mapValues, METRIC_RENAMES } from '../src/router-preflight.mjs';
import { parseYaml } from '../src/cli.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EX = f => path.join(HERE, '..', 'examples', f);
const CLI = path.join(HERE, '..', 'tools', 'inference.mjs');
const docs = (text, file = 'x.yaml') => readInputs(text, file);
const check = (text, file) => preflight(docs(text, file));
const ids = r => r.findings.map(f => f.id);

test('the examples: every change, its severity and its source', () => {
  const all = ['router-values.yaml', 'router-manifests.yaml', 'router-alerts.yaml'].flatMap(f => readInputs(fs.readFileSync(EX(f), 'utf8'), f));
  const r = preflight(all);
  assert.equal(r.kind, 'aiinfra.inference.router-preflight');
  assert.equal(r.verdict, 'blocked');
  assert.deepEqual(r.counts, { error: 10, warning: 4, info: 0 });
  assert.equal(r.documents.length, 8);
  assert.deepEqual(r.legacyValues, ['router-values.yaml']);
  for (const id of ['epp-config-apiversion', 'legacy-values-keys', 'epp-image-renamed', 'sidecar-image-renamed', 'objective-api-group', 'rbac-api-group', 'epp-metrics-renamed', 'epp-metrics-flags', 'sidecar-tls-flags', 'inferencepool-alpha', 'tracing-values-key'])
    assert.ok(ids(r).includes(id), id);
  assert.ok(r.findings.every(f => /^https:\/\//.test(f.source) && f.message && f.advice && f.file && f.document));
  // errors first
  assert.equal(r.findings.findIndex(f => f.severity === 'warning'), r.counts.error);
  // the GA InferencePool and the flow-control alert are fine
  assert.ok(!r.findings.some(f => f.document === 'InferencePool qwen'));
  assert.ok(!r.findings.some(f => /FlowControlBacklog/.test(f.setting)));
});

test('EndpointPickerConfig: llm-d.ai passes, the old groups and a missing apiVersion do not, embedded or whole', () => {
  assert.equal(check('apiVersion: llm-d.ai/v1\nkind: EndpointPickerConfig\nplugins: []\n').verdict, 'no_known_incompatibilities');
  assert.equal(check('apiVersion: llm-d.ai/v1alpha1\nkind: EndpointPickerConfig\n').findings.length, 0);
  const whole = check('apiVersion: config.inference.networking.x-k8s.io/v1alpha1\nkind: EndpointPickerConfig\n');
  assert.deepEqual(ids(whole), ['epp-config-apiversion']);
  assert.equal(whole.findings[0].severity, 'error');
  // embedded in a Helm value, two documents in one string, one of them already moved
  const values = { router: { epp: { pluginsCustomConfig: { 'a.yaml': 'apiVersion: inference.networking.x-k8s.io/v1alpha1\nkind: EndpointPickerConfig\n---\napiVersion: llm-d.ai/v1\nkind: EndpointPickerConfig\n' } } } };
  const r = preflight(docs(JSON.stringify(values), 'v.json'));
  assert.equal(r.findings.length, 1);
  assert.match(r.findings[0].setting, /^router\.epp\.pluginsCustomConfig\.a\.yaml: apiVersion inference/);
  // no apiVersion: a warning; a string that only mentions the kind elsewhere is not a config
  const none = preflight(docs(JSON.stringify({ x: 'kind: EndpointPickerConfig\nplugins: []\n' }), 'n.json'));
  assert.deepEqual(none.findings.map(f => f.severity), ['warning']);
  assert.equal(preflight(docs(JSON.stringify({ x: 'see kind: EndpointPickerConfig in the docs' }), 'd.json')).findings.length, 0);
});

test('values: the old chart keys map to router.*, the source is never changed, new-chart values pass', () => {
  const old = parseYaml(fs.readFileSync(EX('router-values.yaml'), 'utf8'));
  const before = JSON.stringify(old);
  const { values, moves } = mapValues(old);
  assert.equal(JSON.stringify(old), before, 'mapValues must not change its input');
  assert.equal(values.router.epp.replicas, 2);
  assert.equal(values.router.epp.image.name, 'llm-d-router-endpoint-picker');
  assert.equal(values.router.tracing.enabled, true);
  assert.equal(values.router.monitoring.prometheus.enabled, true);
  assert.equal(values.router.inferencePool.modelServerType, 'vllm');
  assert.deepEqual(values.router.modelServers, { matchLabels: { 'llm-d.ai/inferenceServing': 'true' } });
  assert.deepEqual(values.httpRoute, { enabled: true });
  assert.deepEqual(values.provider, { name: 'istio' });
  for (const k of ['inferenceExtension', 'inferencePool', 'experimentalHttpRoute']) assert.ok(!(k in values), k);
  assert.ok(moves.some(m => m.from === 'experimentalHttpRoute' && /gateway chart only/.test(m.note)));
  // objectives, a repository-style image, scalar legacy values, and merging into router.* that already exists
  const m2 = mapValues({ inferenceObjectives: [{ name: 'a' }], inferenceExtension: { image: { repository: 'ghcr.io/llm-d/llm-d-inference-scheduler', tag: 'v0.7.0' } }, router: { epp: { replicas: 3 } } });
  assert.deepEqual(m2.values.router.inferenceObjectives, [{ name: 'a' }]);
  assert.equal(m2.values.router.epp.image.repository, 'ghcr.io/llm-d/llm-d-router-endpoint-picker');
  assert.equal(m2.values.router.epp.replicas, 3);
  assert.deepEqual(mapValues({ inferencePool: null }).values, { router: { inferencePool: null } });
  // new chart values: nothing to report
  assert.equal(check('router:\n  epp:\n    image:\n      repository: ghcr.io/llm-d/llm-d-router-endpoint-picker\n      tag: v1.0.0\n').verdict, 'no_known_incompatibilities');
  // only inferencePool (no inferenceExtension): a warning, not a render failure
  const pool = check('inferencePool:\n  modelServerType: vllm\n');
  assert.deepEqual(pool.findings.map(f => [f.id, f.severity]), [['legacy-values-keys', 'warning']]);
});

test('images, flags and APIs: each rule fires only where it applies', () => {
  const dep = (image, args) => `apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: d\nspec:\n  template:\n    spec:\n      containers:\n      - name: c\n        image: ${image}\n        args: ${JSON.stringify(args)}\n`;
  assert.deepEqual(ids(check(dep('registry.k8s.io/gateway-api-inference-extension/epp:v1.5.0', ['--pool-name', 'p']))), ['gie-epp-image']);
  assert.equal(check(dep('registry.k8s.io/gateway-api-inference-extension/lwepp:v1.6.2', [])).findings.length, 0);
  assert.equal(check(dep('ghcr.io/llm-d/llm-d-router-endpoint-picker:v1.0.0', ['--pool-name', 'p'])).findings.length, 0);
  assert.equal(check(dep('ghcr.io/llm-d/llm-d-router-endpoint-picker@sha256:abc', ['--model-server-metrics-scheme=https'])).findings[0].id, 'epp-metrics-flags');
  // the metrics flag on a container that is not an EPP is someone else's flag
  assert.equal(check(dep('vllm/vllm-openai:v0.35.0', ['--model-server-metrics-port', '8000'])).findings.length, 0);
  // a shell string is split; --prefiller-use-tls=false suggests dropping it
  const tls = check(dep('ghcr.io/llm-d/llm-d-router-disagg-sidecar:v0.8.0', ['--port 8000 --prefiller-use-tls=false']));
  assert.deepEqual(ids(tls), ['sidecar-tls-flags']);
  assert.match(tls.findings[0].advice, /--enable-tls=prefiller \(or drop it/);
  // the API group moves
  assert.equal(check('apiVersion: inference.networking.x-k8s.io/v1alpha2\nkind: InferenceModelRewrite\nmetadata:\n  name: r\n').findings[0].id, 'objective-api-group');
  assert.equal(check('apiVersion: llm-d.ai/v1alpha1\nkind: InferenceObjective\nmetadata:\n  name: o\n').findings.length, 0);
  const alpha = check('apiVersion: inference.networking.x-k8s.io/v1alpha2\nkind: InferencePool\nmetadata:\n  name: p\nspec:\n  targetPortNumber: 8000\n');
  assert.equal(alpha.findings[0].id, 'inferencepool-alpha');
  assert.doesNotMatch(alpha.findings[0].setting, /extensionRef/);
  // RBAC: wildcard resources count; a role that also grants llm-d.ai passes; unrelated roles pass
  const role = (groups, resources) => `apiVersion: rbac.authorization.k8s.io/v1\nkind: ClusterRole\nmetadata:\n  name: r\nrules:\n${groups.map(g => `- apiGroups: ["${g}"]\n  resources: ${JSON.stringify(resources)}\n  verbs: ["list"]\n`).join('')}`;
  assert.equal(check(role(['inference.networking.x-k8s.io'], ['*'])).findings[0].id, 'rbac-api-group');
  assert.equal(check(role(['inference.networking.x-k8s.io', 'llm-d.ai'], ['inferenceobjectives'])).findings.length, 0);
  assert.equal(check(role(['apps'], ['deployments'])).findings.length, 0);
});

test('dashboards and rules: renamed series with their replacement, histogram suffixes kept, others flagged unknown', () => {
  const dash = { title: 'EPP', panels: [
    { title: 'Attempts', targets: [{ expr: 'sum(rate(inference_extension_scheduler_attempts_total[5m]))' }] },
    { title: 'Row', panels: [{ title: 'Latency', targets: [{ expr: 'histogram_quantile(0.9, sum by (le) (rate(inference_objective_request_total_bucket[5m])))' }] }] },
    { title: 'New', targets: [{ expr: 'llm_d_epp_request_total' }, { refId: 'B' }] },
  ], templating: { list: [{ name: 'pool', query: { query: 'label_values(inference_pool_ready_pods, name)' } }, { name: 'x', query: 'label_values(up, job)' }] } };
  const r = preflight(docs(JSON.stringify({ dashboard: dash }), 'epp.json'));
  assert.equal(r.documents[0].kind, 'GrafanaDashboard');
  assert.deepEqual(r.findings.map(f => f.severity), ['warning', 'warning', 'warning']);
  assert.match(r.findings.find(f => /Attempts/.test(f.setting)).advice, /llm_d_epp_scheduler_attempts_total/);
  assert.match(r.findings.find(f => /Latency/.test(f.setting)).advice, /llm_d_epp_request_total_bucket/);
  assert.match(r.findings.find(f => /variable pool/.test(f.setting)).advice, /No one-to-one replacement/);
  // a row-style dashboard, and a plain rule file (not a PrometheusRule)
  const rows = preflight(docs(JSON.stringify({ rows: [{ panels: [{ id: 7, targets: [{ expr: 'inference_pool_average_queue_size' }] }] }] }), 'rows.json'));
  assert.match(rows.findings[0].setting, /^panel "7"/);
  const plain = check('groups:\n- name: g\n  rules:\n  - alert: A\n    expr: inference_pool_average_queue_size > 5\n  - record: r\n  - alert: B\n    expr: up == 0\n', 'rules.yaml');
  assert.equal(plain.documents[0].kind, 'PrometheusRules');
  assert.deepEqual(plain.findings.map(f => [f.severity, f.setting]), [['error', 'alert A (group g): inference_pool_average_queue_size']]);
  assert.equal(Object.keys(METRIC_RENAMES).length, 2);
});

test('inputs: JSON lists, kubectl Lists, empty and broken files', () => {
  assert.equal(docs(JSON.stringify({ kind: 'List', apiVersion: 'v1', items: [{ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'a' }, data: {} }] }), 'l.json').length, 1);
  assert.equal(docs(JSON.stringify([{ a: 1 }, { b: 2 }]), 'arr.json').length, 2);
  assert.throws(() => docs('   ', 'e.yaml'), /empty/);
  assert.throws(() => docs('{bad', 'b.json'), /not valid JSON/);
  assert.throws(() => docs('[1, 2]', 'n.json'), /no manifest/);
  assert.throws(() => preflight([]), /nothing to check/);
  assert.equal(docs('a: 1\n', '-')[0].file, 'stdin');
});

test('CLI: text and JSON, --fail, --values-out, usage errors', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'router-preflight-'));
  const run = (args, input) => spawnSync(process.execPath, [CLI, 'router-preflight', ...args], { encoding: 'utf8', input });
  const text = run(['--profile', EX('router-manifests.yaml')]);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /llm-d-router v1\.0 preflight: blocked/);
  assert.equal(run(['--profile', EX('router-manifests.yaml'), '--fail']).status, 3);
  assert.equal(run(['--profile', '-', '--fail'], 'router:\n  epp:\n    replicas: 1\n').status, 0);
  const out = path.join(dir, 'new-values.yaml');
  const j = run(['--profile', EX('router-values.yaml'), '--profile', EX('router-alerts.yaml'), '--values-out', out, '--json']);
  assert.equal(j.status, 0, j.stderr);
  const r = JSON.parse(j.stdout);
  assert.equal(r.valuesOut.from, 'router-values.yaml');
  const written = parseYaml(fs.readFileSync(out, 'utf8'));
  assert.equal(written.router.epp.image.name, 'llm-d-router-endpoint-picker');
  assert.ok(!('inferenceExtension' in written));
  // and the rewrite itself passes the values checks except the tag note
  assert.ok(!ids(check(fs.readFileSync(out, 'utf8'))).includes('legacy-values-keys'));
  assert.equal(run(['--profile', EX('router-alerts.yaml'), '--values-out', out]).status, 2);
  assert.equal(run(['--profile', EX('router-values.yaml'), '--values-out']).status, 2);
  assert.equal(run([]).status, 2);
  assert.equal(run(['--profile', '-', '--profile', '-'], '').status, 2);
  assert.match(run(['--help']).stdout, /--values-out/);
  fs.rmSync(dir, { recursive: true, force: true });
});
