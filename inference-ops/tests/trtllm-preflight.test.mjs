import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { UsageError } from '../src/cli.mjs';
import { parseTarget, parseFrom, imageVersion, vcmp, flagsOf, readInputs, preflight, probeBudget, roleOf, NOTES } from '../src/trtllm-preflight.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXAMPLE = path.join(ROOT, 'examples', 'trtllm-upgrade.yaml');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trtllm-preflight-'));
const write = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f; };
const cli = (args, input) => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'trtllm-preflight', ...args], { encoding: 'utf8', input });
const merge = list => ({ servers: list.flatMap(i => i.servers), configs: list.flatMap(i => i.configs), documents: list.flatMap(i => i.documents) });
const cmd = (text, target = '1.4', opts = {}) => preflight(readInputs(text, 'c.sh'), { target, ...opts });
const yaml = (text, target = '1.4', opts = {}) => preflight(readInputs(text, 'm.yaml'), { target, ...opts });
const conf = (text, target = '1.4', opts = {}) => preflight(readInputs(text, 'extra.yaml'), { target, ...opts });
const ids = r => [...new Set(r.findings.map(f => f.id))].sort();
const find = (r, id) => r.findings.find(f => f.id === id);
const deploy = (name, { image = 'nvcr.io/nvidia/tensorrt-llm/release:1.2.1', command = '["trtllm-serve", "m"]', args = null, env = '', probes = '', ns = 'llm' } = {}) => `apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${name}
  namespace: ${ns}
spec:
  template:
    spec:
      containers:
        - name: s
          image: ${image}
          command: ${command}
${args ? `          args: ${args}\n` : ''}${env}${probes}`;

test('versions: target, --from, tensorrt-llm image tags', () => {
  assert.deepEqual(parseTarget('1.4'), { version: '1.4', through: '1.4.0', candidate: true, beyond: false });
  assert.deepEqual(parseTarget('v1.3.1'), { version: '1.3.1', through: '1.3.0', candidate: false, beyond: false });
  assert.equal(parseTarget('1.5').beyond, true);
  for (const t of ['1.2.9', '0.21', 'latest', '', true, undefined, '1.4.0rc8']) assert.throws(() => parseTarget(t), UsageError, String(t));
  assert.equal(parseFrom(null), null); assert.equal(parseFrom('v1.2'), '1.2'); assert.equal(parseFrom('1.4.0rc3'), '1.4.0rc3');
  assert.throws(() => parseFrom('x'), UsageError);
  assert.equal(vcmp('1.3', '1.3.0'), 0); assert.equal(vcmp('1.2.1', '1.3.0'), -1); assert.equal(vcmp('1.4.0rc3', '1.4.0'), 0);
  assert.equal(imageVersion('nvcr.io/nvidia/tensorrt-llm/release:1.3.0'), '1.3.0');
  assert.equal(imageVersion('nvcr.io/nvidia/tensorrt-llm/release:1.4.0rc5'), '1.4.0', 'a candidate carries its release\'s changes');
  assert.equal(imageVersion('nvcr.io/nvidia/tensorrt-llm/release:v1.2.1-py3'), '1.2.1');
  for (const i of ['nvcr.io/nvidia/tensorrt-llm/release', 'nvcr.io/nvidia/tensorrt-llm/release:latest', 'nvcr.io/nvidia/ai-dynamo/tensorrtllm-runtime:1.7.0', 'ghcr.io/acme/trtllm:1.3.0', 'registry:5000/tensorrt-llm', null, 'nvcr.io/nvidia/tensorrt-llm/release@sha256:abc'])
    assert.equal(imageVersion(i), null, String(i));
});

test('inputs: workloads, ConfigMaps, config files, command lines, flags', () => {
  const { servers, configs, documents } = readInputs(fs.readFileSync(EXAMPLE, 'utf8'), EXAMPLE);
  assert.deepEqual(servers.map(s => [s.name, s.from, s.sub, s.config]), [
    ['deepseek-ctx/server', 'Deployment', 'serve', '/etc/trtllm/ctx.yaml'],
    ['deepseek-gen/server', 'Deployment', 'serve', '/etc/trtllm/gen.yaml'],
    ['deepseek-router/disagg', 'Deployment', 'disaggregated', '/etc/trtllm/disagg.yaml'],
    ['vision/server', 'Deployment', 'serve', null],
  ]);
  assert.ok(servers[1].argv.includes('--no-telemetry'), 'sh -c is split');
  assert.deepEqual(configs.map(c => c.file), ['trtllm-config/ctx.yaml', 'trtllm-config/gen.yaml', 'trtllm-config/disagg.yaml']);
  assert.deepEqual(documents.map(d => d.kind), ['ConfigMap', 'Deployment', 'Deployment', 'Deployment', 'Deployment', 'ServiceMonitor']);
  const list = readInputs(JSON.stringify({ kind: 'List', items: [{ kind: 'Pod', metadata: { name: 'p' }, spec: { containers: [{ name: 'f', image: 'nvcr.io/nvidia/tensorrt-llm/release:1.3.0', env: [{ name: 'A', valueFrom: { secretKeyRef: {} } }] }, { name: 'side', image: 'envoy' }] } }] }), 'l.json');
  assert.deepEqual(list.servers.map(s => [s.name, s.env.A]), [['p/f', null]], 'a tensorrt-llm image counts; a sidecar does not; valueFrom is set, value unknown');
  const c = readInputs('TRTLLM_NO_USAGE_STATS=1 env DO_NOT_TRACK=1 trtllm-serve m --port=8000 --config extra.yaml\n', 'f.sh');
  assert.deepEqual(c.servers[0].env, { TRTLLM_NO_USAGE_STATS: '1', DO_NOT_TRACK: '1' });
  assert.equal(c.servers[0].config, 'extra.yaml'); assert.equal(c.servers[0].flags.port, '8000');
  assert.equal(readInputs('trtllm-llmapi-launch trtllm-serve m --extra_llm_api_options x.yml', 'g.sh').servers[0].config, 'x.yml');
  assert.deepEqual(flagsOf(['trtllm-serve', 'disaggregated', '-c', 'd.yaml', '--log-level', 'info', '--', 'x']), { flags: { c: 'd.yaml', log_level: 'info' }, sub: 'disaggregated', positional: ['disaggregated', 'x'] });
  assert.equal(flagsOf(['/usr/local/bin/trtllm-serve', 'model', '--tp_size', '8']).sub, 'serve');
  const f = readInputs('kv_cache_config:\n  use_kv_cache_manager_v2: false\n', 'extra.yaml');
  assert.deepEqual([f.servers.length, f.configs.map(x => x.key)], [0, ['extra.yaml']]);
  const cm = readInputs('kind: ConfigMap\nmetadata:\n  name: cm\ndata:\n  run.sh: "echo hi"\n  bad.yaml: "- 1\\n- 2"\n  ok.json: \'{"backend": "pytorch"}\'\n', 'cm.yaml');
  assert.deepEqual(cm.configs.map(x => x.file), ['cm/ok.json'], 'only YAML or JSON values that are objects');
  assert.throws(() => readInputs('  ', 'e.yaml'), /empty/);
  assert.throws(() => readInputs('python3 serve.py --port 1', 'x.sh'), /no trtllm-serve|must run trtllm-serve/);
  assert.throws(() => readInputs('TRTLLM_X=1 trtllm-bench --model m', 'x.sh'), /must run trtllm-serve/);
  assert.throws(() => readInputs('{"kind": ', 'x.json'), /not valid JSON/);
  assert.throws(() => readInputs('[1, 2]', 'x.json'), /no trtllm-serve/);
});

test('the example: 1.2.1 to 1.4 is blocked three times, once in a released version', () => {
  const r = preflight(merge([readInputs(fs.readFileSync(EXAMPLE, 'utf8'), EXAMPLE)]), { target: '1.4' });
  assert.equal(r.kind, 'aiinfra.inference.trtllm-preflight'); assert.equal(r.verdict, 'blocked');
  assert.equal(r.blocking, 3); assert.equal(r.blockingReleased, 1); assert.equal(r.checksThrough, '1.4.0'); assert.equal(r.candidate, true);
  assert.deepEqual(ids(r), ['cli-overrides-yaml', 'cold-cache-warmup', 'config-deprecated-fields', 'cpp-cache-transceiver', 'disagg-auth-key', 'disagg-same-release', 'inflight-cancel-cpp-transceiver', 'kv-cache-manager-v1', 'kv-transfer-timeout',
    'media-env-renamed', 'media-io-kwargs', 'moe-triton-backend', 'perf-metrics-endpoint', 'removed-env', 'serve-deprecated-options', 'transceiver-to-nixl', 'usage-telemetry']);
  assert.deepEqual(r.servers.map(s => [s.role, s.version]), [['context', { current: '1.2.1', source: 'image' }], ['generation', { current: '1.2.1', source: 'image' }], [null, { current: '1.2.1', source: 'image' }], [null, { current: null, source: null }]]);
  assert.deepEqual(r.configs.map(c => [c.linked, c.disaggregated]), [[true, false], [true, false], [true, true]]);
  assert.ok(r.findings.every(f => f.source === NOTES));
  assert.deepEqual(r.findings.map(f => f.severity), [...r.findings.map(f => f.severity)].sort((a, b) => ['error', 'warning', 'info'].indexOf(a) - ['error', 'warning', 'info'].indexOf(b)));
  assert.ok(r.findings.filter(f => f.since === '1.4.0').every(f => f.candidate) && r.findings.filter(f => f.since === '1.3.0').every(f => !f.candidate));
  assert.match(find(r, 'cli-overrides-yaml').message, /--max_batch_size 128 wins over max_batch_size: 64/);
  assert.equal(r.findings.filter(f => f.id === 'usage-telemetry').length, 2, 'the generation server passes --no-telemetry, the router sets TRTLLM_NO_USAGE_STATS=1');
});

test('gating: removals and changes only past the version today; deprecations always; target 1.3 stops at 1.3', () => {
  const text = 'TRTLLM_GEN_FUSED_MOE_USE_FLASHINFER=1 trtllm-serve m --metrics-log-interval 5 --fail_fast_on_attention_window_too_large';
  assert.deepEqual(ids(cmd(text)), ['fail-fast-attention-window', 'removed-env', 'serve-deprecated-options', 'usage-telemetry']);
  assert.deepEqual(ids(cmd(text, '1.4', { from: '1.3.0' })), ['removed-env', 'serve-deprecated-options'], 'already on 1.3: its removals are behind it');
  assert.deepEqual(ids(cmd(text, '1.3')), ['fail-fast-attention-window', 'serve-deprecated-options', 'usage-telemetry'], 'target 1.3: nothing from 1.4');
  assert.equal(cmd(text, '1.3').candidate, false);
  const r = yaml(deploy('x', { image: 'nvcr.io/nvidia/tensorrt-llm/release:1.4.0rc8', env: '          env:\n            - name: TRTLLM_GEN_FUSED_MOE_USE_FLASHINFER\n              value: "1"\n' }));
  assert.equal(r.findings.length, 0); assert.match(r.scope, /already at or past 1\.4 have nothing to check: x\/s/);
  assert.throws(() => cmd(text, '1.4', { from: '1.4' }), /not older than --target/);
  assert.throws(() => cmd(text, '1.3', { from: '1.4.0rc2' }), /not older than --target/);
  assert.throws(() => preflight({ servers: [], configs: [], documents: [] }, { target: '1.4' }), /nothing to check/);
  assert.match(cmd('trtllm-serve m', '1.5').scope, /after 1\.4 are not checked/);
});

test('server rules: TensorRT backend, deprecated options, telemetry, /perf_metrics probes', () => {
  const one = (text, id, target = '1.4') => find(cmd(text, target), id);
  assert.equal(one('trtllm-build --checkpoint_dir c', 'tensorrt-backend').setting, 'trtllm-build');
  assert.equal(cmd('trtllm-build --checkpoint_dir c').findings.some(f => f.id === 'usage-telemetry'), false, 'a build step serves nothing');
  assert.equal(one('trtllm-serve m --backend tensorrt', 'tensorrt-backend').severity, 'error');
  assert.equal(one('trtllm-serve m --backend=pytorch', 'serve-deprecated-options').setting, '--backend pytorch');
  assert.equal(one('trtllm-serve m --moe-cluster-parallel-size 2', 'serve-deprecated-options').setting, '--moe_cluster_parallel_size', 'hyphens and underscores are the same option');
  for (const ok of ['TRTLLM_NO_USAGE_STATS=1 trtllm-serve m', 'DO_NOT_TRACK=true trtllm-serve m', 'trtllm-serve m --no-telemetry']) assert.equal(one(ok, 'usage-telemetry'), undefined, ok);
  assert.equal(one('TRTLLM_NO_USAGE_STATS=0 trtllm-serve m', 'usage-telemetry').severity, 'info');
  const probe = p => deploy('p', { probes: `          readinessProbe:\n            httpGet: { path: ${p}, port: 8000 }\n` });
  assert.match(find(yaml(probe('/perf_metrics')), 'perf-metrics-endpoint').message, /never turns ready/);
  assert.equal(find(yaml(probe('/perf_metrics?x=1')), 'perf-metrics-endpoint').severity, 'error');
  assert.equal(find(yaml(probe('/health')), 'perf-metrics-endpoint'), undefined);
});

test('server rules: 1.4 environment, media kwargs, in-flight cancel', () => {
  const one = (text, id) => find(cmd(text), id);
  const old = one('TRTLLM_MEDIA_ALLOWED_LOCAL_PATH=/d trtllm-serve m', 'media-env-renamed');
  assert.equal(old.severity, 'error'); assert.match(old.advice, /TRTLLM_MEDIA_ALLOWED_INPUT_DIR/);
  assert.equal(one('TRTLLM_MEDIA_ALLOWED_LOCAL_PATH=/d TRTLLM_MEDIA_ALLOWED_INPUT_DIR=/d trtllm-serve m', 'media-env-renamed').severity, 'warning');
  assert.equal(one('TRTLLM_DISALLOW_LOCAL_MEDIA_PATH=1 trtllm-serve m', 'media-env-renamed').severity, 'error');
  assert.equal(one('TRTLLM_DISALLOW_LOCAL_MEDIA_PATH=0 trtllm-serve m', 'media-env-renamed').severity, 'warning');
  assert.equal(one('TRTLLM_DISALLOW_LOCAL_MEDIA_PATH= trtllm-serve m', 'media-env-renamed').severity, 'warning');
  const ref = yaml(deploy('r', { env: '          env:\n            - name: TRTLLM_DISALLOW_LOCAL_MEDIA_PATH\n              valueFrom: { configMapKeyRef: { name: c, key: k } }\n' }));
  assert.match(find(ref, 'media-env-renamed').message, /not checked here/);
  assert.equal(one('TRTLLM_MEDIA_DISABLE_PATH_RESPONSE=true trtllm-serve m', 'media-env-value').severity, 'error');
  assert.equal(one('TRTLLM_MEDIA_DISABLE_PATH_RESPONSE=1 trtllm-serve m', 'media-env-value'), undefined);
  const gone = one('TLLM_VISUALGEN_MODELING2_H3=1 TLLM_EXECUTOR_PERIODICAL_RESP_IN_AWAIT=1 trtllm-serve m', 'removed-env');
  assert.equal(gone.setting, 'env TLLM_VISUALGEN_MODELING2_H3, TLLM_EXECUTOR_PERIODICAL_RESP_IN_AWAIT'); assert.match(gone.message, /Modeling V2/); assert.match(gone.advice, /them/);
  assert.doesNotMatch(one('TRTLLM_PRIMS_TS_SCOPED_WORKTILE=1 trtllm-serve m', 'removed-env').message, /one-time warning/, 'the notes say only that it is ignored');
  assert.equal(one(`trtllm-serve m --media_io_kwargs '{"device": "cuda", "format": "pt"}'`, 'media-io-kwargs').setting, '--media_io_kwargs format, device');
  assert.equal(one(`trtllm-serve m --media_io_kwargs='{format: pt}'`, 'media-io-kwargs').setting, '--media_io_kwargs format or device', 'not JSON: matched on the key');
  assert.equal(one(`trtllm-serve m --media_io_kwargs '{"video": {"num_frames": 8}}'`, 'media-io-kwargs'), undefined);
  assert.equal(one('TRTLLM_DISAGG_ENABLE_INFLIGHT_CANCEL=1 trtllm-serve m', 'inflight-cancel-cpp-transceiver').kind, 'deprecated');
  assert.equal(one('TRTLLM_DISAGG_ENABLE_INFLIGHT_CANCEL=0 trtllm-serve m', 'inflight-cancel-cpp-transceiver'), undefined);
});

test('cold-cache warmup: probe budgets against the notes\' 195 s example', () => {
  assert.deepEqual(probeBudget({}), null);
  assert.deepEqual(probeBudget({ livenessProbe: {} }), { probe: 'livenessProbe', seconds: 30 }, 'Kubernetes defaults: 10 s × 3');
  assert.deepEqual(probeBudget({ livenessProbe: { periodSeconds: 5 }, startupProbe: { periodSeconds: 10, failureThreshold: 30, initialDelaySeconds: 20 } }), { probe: 'startupProbe', seconds: 320 });
  const p = probes => yaml(deploy('w', { probes }));
  assert.match(find(p('          livenessProbe:\n            httpGet: { path: /health, port: 8000 }\n'), 'cold-cache-warmup').message, /195 s .* after 30 s/s);
  assert.equal(find(p('          startupProbe:\n            httpGet: { path: /health, port: 8000 }\n            failureThreshold: 30\n          livenessProbe:\n            httpGet: { path: /health, port: 8000 }\n'), 'cold-cache-warmup'), undefined, 'a startup probe of 300 s guards the liveness probe');
  assert.equal(find(p('          readinessProbe:\n            httpGet: { path: /health, port: 8000 }\n'), 'cold-cache-warmup'), undefined, 'readiness does not restart');
  assert.equal(find(yaml(deploy('w', { image: 'nvcr.io/nvidia/tensorrt-llm/release:1.4.0', probes: '          livenessProbe:\n            httpGet: { path: /health, port: 8000 }\n' }), '1.4.1'), 'cold-cache-warmup'), undefined, 'already on 1.4');
});

test('config rules: 1.3 removals and deprecations, 1.4 KV manager and transceiver, DoRA', () => {
  const one = (text, id, target = '1.4') => find(conf(text, target), id);
  assert.equal(one('speculative_config:\n  decoding_type: Eagle\n  eagle_choices: [[0]]\n', 'eagle-choices').setting, 'speculative_config.eagle_choices');
  assert.equal(one('speculative_config:\n  choices: [[0]]\n', 'eagle-choices').severity, 'error');
  assert.equal(one('speculative_config:\n  eagle3_one_model: false\n', 'two-model-spec-decoding').severity, 'error');
  assert.match(one('speculative_config:\n  acceptance_rate_threshold: 60\n', 'acceptance-rate-threshold').advice, /0\.6/);
  assert.equal(one('speculative_config:\n  acceptance_rate_threshold: 0.6\n', 'acceptance-rate-threshold'), undefined);
  assert.equal(one('disable_flashinfer_sampling: true\n', 'trtllm-sampler').severity, 'error');
  assert.equal(one('sampler_type: TRTLLMSampler\n', 'trtllm-sampler').severity, 'warning');
  assert.equal(one('moe_config:\n  backend: triton\n', 'moe-triton-backend').kind, 'deprecated');
  assert.equal(one('moe_config:\n  backend: CUTLASS\n', 'moe-triton-backend'), undefined);
  assert.deepEqual(conf('torch_compile_config:\n  enable_piecewise_cuda_graph: true\n  capture_num_tokens: [1]\nperf_metrics_max_requests: 10\n').findings.map(f => f.setting).sort(),
    ['perf_metrics_max_requests', 'torch_compile_config.capture_num_tokens', 'torch_compile_config.enable_piecewise_cuda_graph']);
  assert.equal(one('backend: tensorrt\n', 'tensorrt-backend').severity, 'error');
  assert.equal(one('cache_transceiver_config:\n  backend: NIXL\n', 'kv-transfer-timeout').severity, 'info');
  assert.equal(one('cache_transceiver_config:\n  backend: NIXL\n  kv_transfer_timeout_ms: 60000\n', 'kv-transfer-timeout'), undefined);
  assert.equal(one('kv_cache_config:\n  use_kv_cache_manager_v2: false\n', 'kv-cache-manager-v1').kind, 'deprecated');
  assert.equal(one('kv_cache_config:\n  use_kv_cache_manager_v2: true\n', 'kv-cache-manager-v1'), undefined);
  assert.equal(one('kv_cache_config:\n  use_kv_cache_manager_v2: false\n', 'kv-cache-manager-v1', '1.3'), undefined, 'a 1.4 deprecation is not reached by 1.3');
  assert.equal(one('cache_transceiver_config:\n  transceiver_runtime: null\n', 'cpp-cache-transceiver').setting, 'cache_transceiver_config.transceiver_runtime: null');
  assert.equal(one('cache_transceiver_config:\n  transceiver_runtime: PYTHON\n  backend: NIXL\n', 'cpp-cache-transceiver'), undefined);
  assert.deepEqual(conf('cache_transceiver_config:\n  backend: mooncake\n  kv_transfer_timeout_ms: 1\n').findings.map(f => [f.id, f.setting]), [['transceiver-to-nixl', 'cache_transceiver_config.backend: mooncake']]);
  assert.equal(find(preflight(readInputs('{"r": 16, "use_dora": true}', 'adapter_config.json'), { target: '1.4' }), 'dora-adapter').severity, 'error');
  assert.equal(find(preflight(readInputs('{"r": 16, "use_dora": false}', 'adapter_config.json'), { target: '1.4' }), 'dora-adapter'), undefined);
  const disagg = 'context_servers:\n  num_instances: 1\ngeneration_servers:\n  num_instances: 1\n';
  assert.equal(one(disagg, 'disagg-auth-key').kind, 'deprecated');
  assert.equal(one(disagg + 'internal_request_auth_key: abc\n', 'disagg-auth-key'), undefined);
  assert.deepEqual(conf('kv_cache_config:\n  use_kv_cache_manager_v2: false\n', '1.4', { from: '1.3.0' }).findings.map(f => f.id), ['kv-cache-manager-v1'], 'an unlinked config uses --from');
});

test('configs: linked by --config basename at the server\'s version, with its flags; missing ones are named', () => {
  const server = readInputs('trtllm-serve m --config /etc/x/extra.yaml --max_num_tokens 8192 --tp_size 8', 's.sh');
  const config = readInputs('max_num_tokens: 4096\ntp_size: 8\nspeculative_config:\n  eagle_choices: [[0]]\n', 'extra.yaml');
  const r = preflight(merge([server, config]), { target: '1.4', from: '1.2' });
  assert.equal(find(r, 'eagle-choices').component, 's.sh (extra.yaml)');
  assert.equal(find(r, 'cli-overrides-yaml').setting, '--max_num_tokens', 'only settings that differ');
  assert.deepEqual(r.configs, [{ file: 'extra.yaml', linked: true, disaggregated: false }]);
  const lone = preflight(merge([readInputs('trtllm-serve m --config /etc/x/other.yaml', 's.sh')]), { target: '1.4' });
  assert.match(lone.scope, /not given as a --profile \(not checked\): s\.sh \(\/etc\/x\/other\.yaml\)/);
  const at13 = preflight(merge([readInputs(deploy('n', { image: 'nvcr.io/nvidia/tensorrt-llm/release:1.3.0', command: '["trtllm-serve", "m", "--config", "extra.yaml", "--max_num_tokens", "1"]' }), 'd.yaml'), config]), { target: '1.4' });
  assert.equal(find(at13, 'eagle-choices'), undefined, 'the linked config is judged at its server\'s 1.3.0');
});

test('fleet: context and generation servers on both sides of 1.4, or a rolling upgrade ahead', () => {
  assert.equal(roleOf({ name: 'llama-ctx/s' }), 'context'); assert.equal(roleOf({ name: 'llama-decode-0/s' }), 'generation'); assert.equal(roleOf({ name: 'genai/s' }), null);
  const two = (a, b, ns2 = 'llm') => merge([readInputs(deploy('m-ctx', { image: a }), 'a.yaml'), readInputs(deploy('m-gen', { image: b, ns: ns2 }), 'b.yaml')]);
  const skew = preflight(two('nvcr.io/nvidia/tensorrt-llm/release:1.4.0', 'nvcr.io/nvidia/tensorrt-llm/release:1.3.0'), { target: '1.4.1' });
  assert.equal(find(skew, 'disagg-protocol-skew').severity, 'error'); assert.match(find(skew, 'disagg-protocol-skew').setting, /m-ctx\/s: 1\.4\.0, m-gen\/s: 1\.3\.0/);
  assert.equal(find(skew, 'disagg-same-release'), undefined);
  assert.equal(find(preflight(two('nvcr.io/nvidia/tensorrt-llm/release:1.3.0', 'nvcr.io/nvidia/tensorrt-llm/release:1.3.0'), { target: '1.4' }), 'disagg-same-release').severity, 'warning');
  assert.equal(find(preflight(two('nvcr.io/nvidia/tensorrt-llm/release:1.3.0', 'nvcr.io/nvidia/tensorrt-llm/release:1.3.0', 'other'), { target: '1.4' }), 'disagg-same-release'), undefined, 'different namespaces are different deployments');
  assert.equal(find(preflight(two('nvcr.io/nvidia/tensorrt-llm/release:1.2.1', 'nvcr.io/nvidia/tensorrt-llm/release:1.2.1'), { target: '1.3' }), 'disagg-same-release'), undefined, 'target 1.3: the protocol change is not reached');
  assert.equal(find(preflight(two('nvcr.io/nvidia/tensorrt-llm/release:1.4.0', 'nvcr.io/nvidia/tensorrt-llm/release:1.4.0'), { target: '1.4.1' }), 'disagg-same-release'), undefined);
});

test('documents: scrapes of /perf_metrics, not probes or command lines', () => {
  const sm = 'apiVersion: monitoring.coreos.com/v1\nkind: PodMonitor\nmetadata:\n  name: pm\nspec:\n  podMetricsEndpoints:\n    - path: /perf_metrics\n';
  assert.equal(find(yaml(sm), 'perf-metrics-endpoint').setting, 'spec.podMetricsEndpoints[0].path: /perf_metrics');
  assert.equal(find(yaml(sm, '1.4', { from: '1.3' }), 'perf-metrics-endpoint'), undefined, 'documents use --from');
  assert.equal(yaml('scrape_configs:\n  - job_name: t\n    metrics_path: /perf_metrics\n').findings[0].id, 'perf-metrics-endpoint');
  assert.equal(yaml('kind: Service\nmetadata:\n  name: s\nspec:\n  ports: [{port: 80}]\n').findings.length, 0);
});

test('CLI: text, --json, --fail, stdin, usage errors', () => {
  const t = cli(['--profile', EXAMPLE, '--target', '1.4']);
  assert.equal(t.status, 0, t.stderr); assert.match(t.stdout, /TensorRT-LLM 1\.4 preflight: blocked \(3 blocking, 1 in released versions/); assert.match(t.stdout, /release candidate/);
  const j = cli(['--profile', EXAMPLE, '--target=1.4', '--json']);
  const r = JSON.parse(j.stdout);
  assert.equal(r.kind, 'aiinfra.inference.trtllm-preflight'); assert.equal(r.servers.length, 4);
  assert.deepEqual(Object.keys(r.findings[0]).sort(), ['advice', 'candidate', 'component', 'id', 'kind', 'message', 'setting', 'severity', 'since', 'source']);
  assert.equal(cli(['--profile', EXAMPLE, '--target', '1.4', '--fail']).status, 3);
  assert.equal(cli(['--profile', EXAMPLE, '--target', '1.3', '--from', '1.2', '--fail', '--json']).status, 3, 'the /perf_metrics readiness probe blocks 1.3 as well');
  const ok = write('ok.sh', 'TRTLLM_NO_USAGE_STATS=1 trtllm-serve m --port 8000\n');
  assert.equal(cli(['--profile', ok, '--target', '1.4', '--fail']).status, 0);
  const s = cli(['--profile', '-', '--target', '1.4', '--json'], 'trtllm-serve m --backend tensorrt\n');
  assert.equal(JSON.parse(s.stdout).blocking, 1);
  assert.equal(cli(['--profile', '-', '--profile', '-', '--target', '1.4'], '').status, 2);
  assert.equal(cli(['--target', '1.4']).status, 2);
  assert.equal(cli(['--profile', ok]).status, 2);
  assert.equal(cli(['--profile', ok, '--target', '1.2']).status, 2);
  assert.equal(cli(['--profile', ok, '--target', '1.4', '--from']).status, 2);
  assert.equal(cli(['--profile', ok, '--target', '1.4', '--from', '1.4']).status, 2);
  assert.equal(cli(['--profile', write('empty.yaml', '\n'), '--target', '1.4']).status, 2);
  assert.equal(cli(['--profile', path.join(dir, 'missing.yaml'), '--target', '1.4']).status, 1);
  assert.match(cli(['--help']).stdout, /--target {4}the TensorRT-LLM version/);
});
