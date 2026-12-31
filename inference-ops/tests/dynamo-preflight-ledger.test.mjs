// dynamo-preflight: the ledger entries added after v1.8.0 went GA (17 December 2026), from
// https://docs.nvidia.com/dynamo/reference/releases/deprecations as read on 29 December 2026. Fixtures are written from
// the entries' own identifiers; nothing here is a real deployment.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readInputs, preflight } from '../src/dynamo-preflight.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dynamo-ledger-'));
const write = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f; };
const cli = args => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'dynamo-preflight', ...args], { encoding: 'utf8' });
const cmd = (text, target = '1.9', opts = {}) => preflight(readInputs(text, 'c.sh'), { target, ...opts });
const doc = (text, file = 'm.yaml', target = '1.9', opts = {}) => preflight(readInputs(text, file), { target, ...opts });
const find = (r, id) => r.findings.find(f => f.id === id);
const has = (r, id) => r.findings.some(f => f.id === id);

test('DYN_LOG naming the old metric targets: they are not aliased to dynamo_metrics', () => {
  const r = cmd('DYN_LOG=info,dynamo_runtime::metrics=debug python3 -m dynamo.frontend', '1.8');
  const f = find(r, 'dyn-log-metrics-target');
  assert.equal(f.severity, 'warning');
  assert.equal(f.since, '1.8.0');
  assert.match(f.advice, /dynamo_metrics=<level>/);
  assert.ok(has(cmd('DYN_LOG=dynamo_llm::http::service::metrics=trace python3 -m dynamo.frontend', '1.8'), 'dyn-log-metrics-target'));
  assert.ok(!has(cmd('DYN_LOG=dynamo_runtime::metrics=debug,dynamo_metrics=debug python3 -m dynamo.frontend', '1.8'), 'dyn-log-metrics-target'));
  assert.ok(!has(cmd('DYN_LOG=debug python3 -m dynamo.frontend', '1.8'), 'dyn-log-metrics-target'));
  assert.ok(!has(cmd('DYN_LOG=dynamo_runtime::metrics=debug python3 -m dynamo.frontend', '1.7'), 'dyn-log-metrics-target'), 'not before the target reaches 1.8');
});

test('Pool Relay: --routing-pool needs --routing-pool-region', () => {
  const r = cmd('python3 -m dynamo.pool_relay --cluster-id a --routing-pool gpu-east', '1.8');
  const f = find(r, 'routing-pool-region');
  assert.equal(f.severity, 'error');
  assert.equal(f.setting, '--routing-pool gpu-east');
  assert.match(f.source, /pull\/17716 .*pull\/18077/);
  assert.ok(!has(cmd('python3 -m dynamo.pool_relay --routing-pool gpu-east --routing-pool-region us-east', '1.8'), 'routing-pool-region'));
  assert.equal(find(cmd('python3 -m dynamo.pool_relay --routing-pool', '1.8'), 'routing-pool-region').setting, '--routing-pool');
});

test('realtime: chat and realtime on one worker, and the deprecated Omni selectors', () => {
  const r = cmd('python3 -m dynamo.vllm --endpoint-types chat,realtime', '1.8');
  assert.equal(find(r, 'realtime-endpoint-types').severity, 'error');
  assert.ok(has(cmd('DYN_ENDPOINT_TYPES=realtime,chat python3 -m dynamo.vllm', '1.8'), 'realtime-endpoint-types'));
  assert.ok(!has(cmd('python3 -m dynamo.vllm --endpoint-types realtime', '1.8'), 'realtime-endpoint-types'));
  const d = cmd('DYN_OMNI_REALTIME=true python3 -m dynamo.vllm --realtime', '1.8');
  const f = find(d, 'omni-realtime-selector');
  assert.equal(f.severity, 'warning');
  assert.equal(f.kind, 'deprecated');
  assert.equal(f.setting, '--realtime, env DYN_OMNI_REALTIME=true');
  assert.ok(!has(cmd('DYN_OMNI_REALTIME=false python3 -m dynamo.vllm', '1.8'), 'omni-realtime-selector'));
});

test('muse parsers, DYN_KVBM_* variables, the aisim rename', () => {
  const m = find(cmd('python3 -m dynamo.frontend --dyn-tool-call-parser muse --dyn-reasoning-parser muse', '1.8'), 'muse-parser');
  assert.equal(m.setting, '--dyn-tool-call-parser muse, --dyn-reasoning-parser muse');
  assert.match(m.advice, /muse_glimmer .*muse_spark_open/);
  assert.ok(!has(cmd('python3 -m dynamo.frontend --dyn-tool-call-parser muse_glimmer', '1.8'), 'muse-parser'));
  const k = find(cmd('DYN_KVBM_CPU_CACHE_GB=8 DYN_KVBM_LEADER_WORKER_INIT_TIMEOUT_SECS=60 python3 -m dynamo.vllm', '1.8'), 'kvbm-env');
  assert.equal(k.setting, 'env DYN_KVBM_CPU_CACHE_GB, DYN_KVBM_LEADER_WORKER_INIT_TIMEOUT_SECS');
  assert.equal(k.kind, 'removed');
  const a = find(cmd('python3 -m dynamo.planner --perf-backend aisimulate_core', '1.8'), 'aisim-rename');
  assert.equal(a.severity, 'error');
  assert.ok(!has(cmd('python3 -m dynamo.planner --perf-backend aisim', '1.8'), 'aisim-rename'));
});

test('ais_perf_model: a roles or dataset_profiles mapping, in a flag or a document', () => {
  const f = find(cmd(`python3 -m dynamo.planner --ais-perf-model '{"roles": {"prefill": {"tp": 2}}}'`, '1.8'), 'ais-perf-model-roles');
  assert.equal(f.severity, 'error');
  assert.ok(!has(cmd(`python3 -m dynamo.planner --ais-perf-model '[{"worker_type": "prefill", "tp": 2}]'`, '1.8'), 'ais-perf-model-roles'));
  const d = doc('planner:\n  ais_perf_model:\n    roles:\n      prefill:\n        tp: 2\n      decode:\n        tp: 4\n    dataset_profiles:\n      - a\n', 'planner.yaml', '1.8');
  assert.equal(find(d, 'ais-perf-model-roles').setting, 'planner.ais_perf_model.roles, planner.ais_perf_model.dataset_profiles');
  assert.ok(!has(doc('planner:\n  ais_perf_model:\n    worker_type: prefill\n    tp: 2\n', 'planner.yaml', '1.8'), 'ais-perf-model-roles'));
});

const DGD = (spec, kind = 'DynamoGraphDeployment') => `apiVersion: nvidia.com/v1alpha1\nkind: ${kind}\nmetadata:\n  name: g\nspec:\n${spec}`;

test('DynamoGraphDeployment spec.env: duplicate names are refused by admission', () => {
  const r = doc(DGD('  env:\n    - name: HF_HOME\n      value: /a\n    - name: HF_TOKEN\n      value: x\n    - name: HF_HOME\n      value: /b\n  services: {}\n'), 'm.yaml', '1.8');
  const f = find(r, 'dgd-env-duplicates');
  assert.equal(f.setting, 'spec.env: HF_HOME');
  assert.equal(f.severity, 'error');
  assert.match(f.component, /\(DynamoGraphDeployment g\)/);
  assert.ok(!has(doc(DGD('  env:\n    - name: A\n    - name: B\n  services: {}\n'), 'm.yaml', '1.8'), 'dgd-env-duplicates'));
});

test('compilation cache mount: required unless the resolved backend is vLLM', () => {
  const sglang = doc(DGD('  backendFramework: sglang\n  services:\n    worker:\n      componentType: worker\n      compilationCache:\n        pvcName: cache\n'), 'm.yaml', '1.8');
  const f = find(sglang, 'compilation-cache-mount');
  assert.equal(f.severity, 'error');
  assert.equal(f.setting, 'spec.services.worker.compilationCache.mountPath');
  assert.match(f.message, /this one is sglang/);
  const vllm = doc(DGD('  services:\n    worker:\n      backendFramework: vllm\n      compilationCache:\n        pvcName: cache\n'), 'm.yaml', '1.8');
  assert.ok(!has(vllm, 'compilation-cache-mount'));
  const unknown = doc(DGD('  services:\n    worker:\n      volumeMounts:\n        - name: cache\n          useAsCompilationCache: true\n        - name: other\n'), 'm.yaml', '1.8');
  const u = find(unknown, 'compilation-cache-mount');
  assert.equal(u.severity, 'warning', 'no backendFramework: it depends on how it resolves');
  assert.equal(u.setting, 'spec.services.worker.volumeMounts[0].mountPoint');
  assert.ok(!has(doc(DGD('  backendFramework: trtllm\n  services:\n    w:\n      compilationCache:\n        mountPath: /cache\n'), 'm.yaml', '1.8'), 'compilation-cache-mount'));
  assert.ok(has(doc(DGD('  backendFramework: trtllm\n  compilationCache: {}\n', 'DynamoComponentDeployment'), 'm.yaml', '1.8'), 'compilation-cache-mount'));
  assert.ok(!has(doc('compilationCache: {}\n', 'values.yaml', '1.8'), 'compilation-cache-mount'), 'only on Dynamo deployments');
});

test('durable_kv_events: an unknown field from v1.9.0, in a Router config or a flag', () => {
  const d = doc('router:\n  durable_kv_events: false\n  router_temperature: 0.5\n', 'router.yaml');
  const f = find(d, 'durable-kv-events');
  assert.equal(f.severity, 'error');
  assert.equal(f.setting, 'router.durable_kv_events');
  assert.equal(f.upcoming, true);
  assert.match(f.source, /pull\/20574/);
  assert.ok(has(cmd(`python3 -m dynamo.frontend --router-config '{"durable_kv_events": true}'`), 'durable-kv-events'));
  assert.ok(!has(doc('router:\n  durable_kv_events: false\n', 'router.yaml', '1.8'), 'durable-kv-events'), 'not before 1.9');
});

test('model cards: a top-level context_length is no longer read from v1.9.0', () => {
  const zero = doc(JSON.stringify({ display_name: 'm', context_length: 131072, runtime_config: { total_kv_blocks: 10 } }), 'card.json');
  const f = find(zero, 'model-card-context-length');
  assert.equal(f.severity, 'error');
  assert.match(f.message, /becomes 0/);
  const both = doc(JSON.stringify({ context_length: 8192, runtime_config: { context_length: 8192 } }), 'x.json');
  assert.equal(find(both, 'model-card-context-length').severity, 'warning');
  assert.ok(has(doc(JSON.stringify({ context_length: 8192 }), 'model-card.json'), 'model-card-context-length'), 'named as a card');
  assert.ok(!has(doc(JSON.stringify({ context_length: 8192 }), 'values.json'), 'model-card-context-length'), 'not every file with a context_length');
  assert.ok(!has(doc('kind: ConfigMap\nmetadata:\n  name: c\ncontext_length: 1\nruntime_config: {}\n'), 'model-card-context-length'), 'not a Kubernetes object');
});

test('Planner Sweeper: flat presets are removed in v1.9.0; nested ones pass', () => {
  const r = doc('sweeper:\n  scaling_policy: [throughput, load]\n  load_predictor_candidates: [arima, constant]\n  fpm_sampling: {preset: [fast]}\n', 'sweep.yaml');
  const f = find(r, 'sweeper-flat-presets');
  assert.equal(f.setting, 'sweeper.scaling_policy, sweeper.load_predictor_candidates');
  assert.match(f.advice, /load_predictor: \{preset/);
  assert.match(f.source, /pull\/20558/);
  assert.ok(!has(doc('sweeper:\n  scaling_policy: {preset: [throughput]}\n  load_predictor: {preset: [arima]}\n', 'sweep.yaml'), 'sweeper-flat-presets'));
  assert.ok(has(doc('scaling_policy: throughput\n', 'planner-sweep.yaml'), 'sweeper-flat-presets'), 'one flat key in a file named for the planner');
  assert.ok(!has(doc('autoscaler:\n  scaling_policy: fast\n', 'values.yaml'), 'sweeper-flat-presets'), 'a lone scaling_policy elsewhere is not a Sweeper preset');
});

test('--grpc-metrics-port: a probe on /v1/models there fails from v1.9.0', () => {
  const yaml = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: fe
spec:
  template:
    spec:
      containers:
        - name: frontend
          image: nvcr.io/nvidia/ai-dynamo/vllm-runtime:1.8.0
          command: [python3, -m, dynamo.frontend, --grpc-metrics-port, "8788"]
          readinessProbe:
            httpGet: {path: /v1/models, port: 8788}
          livenessProbe:
            httpGet: {path: /v1/models, port: 8000}
`;
  const r = doc(yaml);
  const f = find(r, 'grpc-metrics-port-routes');
  assert.equal(f.severity, 'error');
  assert.equal(f.setting, 'readinessProbe /v1/models on 8788', 'the probe on the HTTP port is fine');
  assert.ok(!has(doc(yaml.replace('/v1/models, port: 8788', '/health, port: 8788')), 'grpc-metrics-port-routes'));
  assert.ok(!has(doc(yaml, 'm.yaml', '1.8'), 'grpc-metrics-port-routes'));
});

test('the ais prefill load model with frontends older than v1.6', () => {
  const yaml = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: fleet
spec:
  template:
    spec:
      containers:
        - name: frontend
          image: nvcr.io/nvidia/ai-dynamo/vllm-runtime:1.5.1
          command: [python3, -m, dynamo.frontend]
        - name: worker
          image: nvcr.io/nvidia/ai-dynamo/vllm-runtime:1.8.0
          command: [python3, -m, dynamo.vllm, --router-prefill-load-model, aic]
`;
  const r = doc(yaml);
  const f = find(r, 'prefill-load-model-cards');
  assert.equal(f.severity, 'warning');
  assert.equal(f.component, 'fleet/frontend');
  assert.match(f.message, /fleet\/worker sets the prefill load model, and fleet\/frontend runs 1\.5\.1/);
  assert.ok(!has(doc(yaml.replace('1.5.1', '1.6.0')), 'prefill-load-model-cards'));
  assert.ok(!has(doc(yaml, 'm.yaml', '1.8'), 'prefill-load-model-cards'));
  assert.ok(!has(doc(yaml.replace(', --router-prefill-load-model, aic', '')), 'prefill-load-model-cards'));
  assert.ok(has(doc(yaml.replace(', --router-prefill-load-model, aic', '').replace('image: nvcr.io/nvidia/ai-dynamo/vllm-runtime:1.8.0', 'image: nvcr.io/nvidia/ai-dynamo/vllm-runtime:1.8.0\n          env: [{name: DYN_ROUTER_PREFILL_LOAD_MODEL, value: ais}]')), 'prefill-load-model-cards'));
});

test('CLI: the new findings in JSON, and --fail', () => {
  const f = write('router.yaml', 'router:\n  durable_kv_events: true\n');
  const r = cli(['--profile', f, '--target', '1.9', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.verdict, 'blocked');
  assert.equal(j.findings[0].id, 'durable-kv-events');
  assert.equal(cli(['--profile', f, '--target', '1.9', '--fail']).status, 3);
  assert.equal(cli(['--profile', f, '--target', '1.8', '--fail']).status, 0);
});
