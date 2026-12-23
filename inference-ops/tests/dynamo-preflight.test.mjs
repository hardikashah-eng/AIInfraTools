import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { UsageError } from '../src/cli.mjs';
import { parseTarget, parseFrom, imageVersion, vcmp, moduleOf, flagsOf, readInputs, preflight, LEDGER } from '../src/dynamo-preflight.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXAMPLE = path.join(ROOT, 'examples', 'dynamo-upgrade.yaml');
const VALUES = path.join(ROOT, 'examples', 'dynamo-values.yaml');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dynamo-preflight-'));
const write = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f; };
const cli = (args, input) => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'dynamo-preflight', ...args], { encoding: 'utf8', input });
const cmd = (text, target = '1.7', opts = {}) => preflight(readInputs(text, 'c.sh'), { target, ...opts });
const yaml = (text, target = '1.7', opts = {}) => preflight(readInputs(text, 'm.yaml'), { target, ...opts });
const ids = r => r.findings.map(f => f.id).sort();
const find = (r, id) => r.findings.find(f => f.id === id);
const dgd = (svc, { image = 'nvcr.io/nvidia/ai-dynamo/vllm-runtime:1.6.2', type = 'worker', module = 'vllm', args = [], envs = [], extra = '', main = '' } = {}) => `apiVersion: nvidia.com/v1alpha1
kind: DynamoGraphDeployment
metadata:
  name: g
spec:
  services:
    ${svc}:
      componentType: ${type}
${envs.length ? '      envs:\n' + envs.map(([k, v]) => `        - name: ${k}\n          value: "${v}"`).join('\n') + '\n' : ''}${extra}      extraPodSpec:
        mainContainer:
          image: ${image}
          command: ["python3", "-m", "dynamo.${module}"]
          args: [${args.map(a => JSON.stringify(a)).join(', ')}]
${main}`;

test('versions: target, --from, ai-dynamo image tags', () => {
  assert.deepEqual(parseTarget('1.7'), { version: '1.7', through: '1.7.0', upcoming: false, beyond: false });
  assert.deepEqual(parseTarget('v1.6.2'), { version: '1.6.2', through: '1.6.0', upcoming: false, beyond: false });
  assert.deepEqual(parseTarget('1.8'), { version: '1.8', through: '1.8.0', upcoming: false, beyond: false }, 'v1.8.0 is GA (17 December 2026)');
  assert.deepEqual(parseTarget('1.9'), { version: '1.9', through: '1.9.0', upcoming: true, beyond: false });
  assert.equal(parseTarget('2.0').beyond, true);
  for (const t of ['1.5.9', '0.9', 'latest', '', true, undefined]) assert.throws(() => parseTarget(t), UsageError, String(t));
  assert.equal(parseFrom(null), null); assert.equal(parseFrom('v1.6'), '1.6');
  assert.throws(() => parseFrom('x'), UsageError);
  assert.equal(vcmp('1.6', '1.6.0'), 0); assert.equal(vcmp('1.6.2', '1.7.0'), -1);
  assert.equal(imageVersion('nvcr.io/nvidia/ai-dynamo/vllm-runtime:1.6.2'), '1.6.2');
  assert.equal(imageVersion('nvcr.io/nvidia/ai-dynamo/sglang-runtime:v1.7.1-cuda13'), '1.7.1');
  for (const i of ['nvcr.io/nvidia/ai-dynamo/vllm-runtime', 'nvcr.io/nvidia/ai-dynamo/vllm-runtime:latest', 'ghcr.io/acme/dynamo:1.6.0', 'registry:5000/ai-dynamo', null])
    assert.equal(imageVersion(i), null, String(i));
});

test('inputs: DynamoGraphDeployment services, other workloads, Lists, command lines', () => {
  const { components, documents } = readInputs(fs.readFileSync(EXAMPLE, 'utf8'), EXAMPLE);
  assert.deepEqual(components.map(c => [c.name, c.from, c.module, c.componentType, c.subComponentType]), [
    ['llama-disagg/Frontend', 'DynamoGraphDeployment', 'frontend', 'frontend', null],
    ['llama-disagg/VllmDecodeWorker', 'DynamoGraphDeployment', 'vllm', 'worker', 'decode'],
    ['llama-disagg/VllmPrefillWorker', 'DynamoGraphDeployment', 'vllm', 'worker', 'prefill'],
    ['global-planner/planner', 'Deployment', 'global_planner', null, null],
  ]);
  assert.equal(components[0].env.DYN_DISABLE_FRONTEND_ADMIN_API, '0');
  assert.ok(components[2].argv.includes('--default-chat-template-kwargs'), 'sh -c is split');
  assert.deepEqual(Object.keys(components[1].probes), ['readinessProbe']);
  assert.deepEqual(documents.map(d => d.kind), ['DynamoGraphDeployment', 'Deployment', 'DynamoGraphDeploymentRequest']);
  const list = readInputs(JSON.stringify({ kind: 'List', items: [{ kind: 'Pod', metadata: { name: 'p' }, spec: { containers: [{ name: 'f', image: 'nvcr.io/nvidia/ai-dynamo/vllm-runtime:1.7.0', env: [{ name: 'A', valueFrom: { secretKeyRef: {} } }] }, { name: 'side', image: 'envoy' }] } }] }), 'l.json');
  assert.deepEqual(list.components.map(c => [c.name, c.module, c.env.A]), [['p/f', null, null]], 'an ai-dynamo image counts; a sidecar does not; valueFrom is set, value unknown');
  const c = readInputs('DYN_ROUTER_MODE=power-of-two env NATS_SERVER=nats://n python3 -m dynamo.frontend --http-port=8000 --router-mode kv\n', 'f.sh');
  assert.deepEqual(c.components[0].env, { DYN_ROUTER_MODE: 'power-of-two', NATS_SERVER: 'nats://n' });
  assert.equal(c.components[0].module, 'frontend'); assert.equal(c.documents.length, 0);
  assert.deepEqual(flagsOf(['--a', 'b', '--c=d', '--e', '--', 'x']), { a: 'b', c: 'd', e: true });
  assert.equal(moduleOf(['python', 'x.py']), null);
  assert.throws(() => readInputs('  ', 'e.yaml'), /empty/);
  assert.throws(() => readInputs('python3 serve.py --port 1', 'x.sh'), /python -m dynamo/);
  assert.throws(() => readInputs('{"kind": ', 'x.json'), /not valid JSON/);
  assert.throws(() => readInputs('[1, 2]', 'x.json'), /no Dynamo component/);
  const values = readInputs(fs.readFileSync(VALUES, 'utf8'), VALUES);
  assert.equal(values.components.length, 0); assert.deepEqual(values.documents.map(d => [d.kind, d.name]), [['values', 'dynamo-values.yaml']]);
});

test('the example: 1.6.2 to 1.7 is blocked three times; deprecations, ignored settings and values follow', () => {
  const inputs = [EXAMPLE, VALUES].map(f => readInputs(fs.readFileSync(f, 'utf8'), f));
  const r = preflight({ components: inputs.flatMap(i => i.components), documents: inputs.flatMap(i => i.documents) }, { target: '1.7' });
  assert.equal(r.kind, 'aiinfra.inference.dynamo-preflight'); assert.equal(r.verdict, 'blocked');
  assert.equal(r.blocking, 3); assert.equal(r.blockingReleased, 3); assert.equal(r.checksThrough, '1.7.0'); assert.equal(r.upcoming, false);
  assert.deepEqual(ids(r), ['chat-template-kwargs', 'frontend-admin-api', 'global-planner-flags', 'gpu-sku-gb200-sxm', 'grove-crd-installer', 'grove-preflight', 'nats-event-plane', 'nvtx-env', 'parsers-v2-env', 'probe-handler', 'router-scoring-flags']);
  assert.match(find(r, 'probe-handler').message, /this one has none/);
  assert.match(find(r, 'parsers-v2-env').message, /=false maps to auto/);
  assert.deepEqual(r.components.map(c => c.version), [{ current: '1.6.2', source: 'image' }, { current: '1.6.2', source: 'image' }, { current: '1.6.2', source: 'image' }, { current: null, source: null }]);
  assert.ok(r.findings.every(f => f.source.startsWith(LEDGER)));
  assert.deepEqual(r.findings.map(f => f.severity), [...r.findings.map(f => f.severity)].sort((a, b) => ['error', 'warning', 'info'].indexOf(a) - ['error', 'warning', 'info'].indexOf(b)));
  assert.ok(r.findings.every(f => f.upcoming === false));
});

test('gating: removals and changes only past the version today; deprecations always; target 1.6 stops at 1.6', () => {
  const text = 'DYN_ENABLE_RUST_NVTX=1 python3 -m dynamo.frontend --router-mode power-of-two --load-aware';
  assert.deepEqual(ids(cmd(text)), ['frontend-admin-api', 'nvtx-env', 'router-power-of-two', 'router-scoring-flags']);
  assert.deepEqual(ids(cmd(text, '1.7', { from: '1.6.2' })), ['frontend-admin-api', 'nvtx-env', 'router-power-of-two', 'router-scoring-flags']);
  assert.deepEqual(ids(cmd(text, '1.7.1', { from: '1.7.0' })), ['router-scoring-flags'], 'already on 1.7: only the deprecation is left');
  assert.deepEqual(ids(cmd(text, '1.6')), ['router-scoring-flags'], 'target 1.6: nothing from 1.7');
  const r = yaml(dgd('Frontend', { type: 'frontend', module: 'frontend', image: 'nvcr.io/nvidia/ai-dynamo/vllm-runtime:1.7.1', args: ['--router-mode', 'power-of-two'] }), '1.7');
  assert.equal(r.findings.length, 0); assert.match(r.scope, /already at or past 1\.7 have nothing to check: g\/Frontend/);
  assert.throws(() => cmd(text, '1.7', { from: '1.7' }), /not older than --target/);
  assert.throws(() => preflight({ components: [], documents: [] }, { target: '1.7' }), /nothing to check/);
});

test('v1.8.0 released, v1.9.0 upcoming and marked; a later removal supersedes the deprecation', () => {
  const text = 'DYN_ENABLE_ANTHROPIC_API=1 python3 -m dynamo.frontend --router-mode round-robin --router-policy-config p.yaml --ais-tp-size 4 --aic-backend vllm';
  const r8 = cmd(text, '1.8');
  assert.equal(r8.upcoming, false);
  assert.deepEqual(ids(r8), ['ais-perf-inputs', 'anthropic-api-option', 'frontend-admin-api', 'frontend-request-encoding', 'policy-with-router-mode', 'response-plane-default']);
  assert.equal(find(r8, 'anthropic-api-option').severity, 'warning'); assert.equal(find(r8, 'anthropic-api-option').upcoming, false);
  assert.equal(find(r8, 'ais-perf-inputs').setting, '--ais-tp-size, --aic-backend');
  assert.equal(r8.blocking, 1); assert.equal(r8.blockingReleased, 1, 'v1.8.0 is released');
  const r9 = cmd(text, '1.9');
  assert.equal(find(r9, 'anthropic-api-option').severity, 'error'); assert.equal(find(r9, 'anthropic-api-option').since, '1.9.0');
  assert.equal(r9.findings.filter(f => f.id === 'anthropic-api-option').length, 1);
  assert.equal(r9.upcoming, true); assert.equal(find(r9, 'anthropic-api-option').upcoming, true);
  assert.equal(find(r9, 'worker-id-labels').since, '1.9.0', 'the ledger lists the hex labels under v1.9.0');
  assert.equal(r9.blockingReleased, 1, 'the 1.8 policy error is released; the 1.9 removal is not');
  const both = cmd('python3 -m dynamo.frontend --ais-backend vllm --ais-perf-model m.json', '1.8');
  assert.equal(find(both, 'ais-perf-inputs').severity, 'error'); assert.match(find(both, 'ais-perf-inputs').message, /old and new together/);
  assert.equal(find(cmd('DYN_AIS_SYSTEM=h100 python3 -m dynamo.frontend', '1.8'), 'ais-perf-inputs').setting, 'env DYN_AIS_SYSTEM');
  assert.equal(find(cmd('python3 -m dynamo.frontend --response-plane tcp', '1.8'), 'response-plane-default'), undefined);
  assert.equal(find(cmd('python3 -m dynamo.frontend --router-mode kv --router-policy-config p.yaml', '1.8'), 'policy-with-router-mode'), undefined);
  assert.equal(find(cmd('python3 -m dynamo.vllm --connector LMCacheConnectorV1', '1.8'), 'lmcache-in-process').severity, 'error');
  assert.equal(find(cmd('python3 -m dynamo.frontend --dgdr-v1beta2-enabled', '1.8'), 'dgdr-v1beta2-gate').severity, 'warning');
  const mock = cmd('python3 -m dynamo.mocker --sglang-page-size 64 --sglang-schedule-policy fcfs', '1.9');
  assert.deepEqual(mock.findings.filter(f => f.id === 'mocker-sglang-aliases').map(f => f.advice), ['Use --block-size 64.', 'Use --sglang-schedule-policy fifo.']);
  assert.equal(find(cmd('python3 -m dynamo.mocker --sglang-schedule-policy lpm', '1.9'), 'mocker-sglang-aliases'), undefined);
  assert.match(cmd('python3 -m dynamo.frontend', '2.0').scope, /after v1\.9\.0 are not checked/);
});

test('component rules: removals, renames, workers, planes and probes', () => {
  const one = (text, id, target = '1.7') => find(cmd(text, target), id);
  assert.equal(one('python3 -m dynamo.trtllm --backend _autodeploy', 'trtllm-autodeploy', '1.6').severity, 'error');
  assert.equal(one('python3 -m dynamo.mocker._worker', 'mocker-worker-module', '1.6').severity, 'error');
  assert.equal(one('python3 -m dynamo.trtllm --publish-events-and-metrics', 'trtllm-publish-flag').severity, 'warning');
  assert.match(one('DYN_HISTOGRAM_DYN_METRICS_TTFT=1 python3 -m dynamo.frontend', 'histogram-env').advice, /DYN_METRICS_TTFT/);
  assert.equal(one('DYN_ENABLE_EXPERIMENTAL_PARSERS_V2=1 python3 -m dynamo.frontend', 'parsers-v2-env').message.includes('=false'), false);
  assert.match(one('DYN_SHARED_CACHE_MULTIPLIER=0.5 python3 -m dynamo.frontend --router-policy-config p.yaml', 'router-scoring-flags').message, /take precedence/);
  assert.equal(one('python3 -m dynamo.frontend --load-aware', 'router-scoring-flags').message.includes('precedence'), false);
  assert.equal(one('python3 -m dynamo.planner --environment kubernetes', 'global-planner-flags').severity, 'error');
  assert.equal(one('python3 -m dynamo.frontend --environment x', 'global-planner-flags'), undefined, 'only planners');
  assert.equal(one('DYN_ROUTER_MODE=power-of-two python3 -m dynamo.frontend', 'router-power-of-two').setting, 'env DYN_ROUTER_MODE=power-of-two');
  assert.equal(one('python3 -m dynamo.vllm --connector kvbm', 'kvbm').severity, 'error');
  assert.equal(one('python3 -m dynamo.frontend --active-prefill-tokens-threshold 1000', 'prefill-busy-threshold').severity, 'warning');
  assert.equal(one('DYN_ACTIVE_PREFILL_TOKENS_THRESHOLD=9 python3 -m dynamo.frontend', 'prefill-busy-threshold').setting, 'env DYN_ACTIVE_PREFILL_TOKENS_THRESHOLD');
  assert.equal(one('python3 -m dynamo.frontend --active-prefill-tokens-threshold-frac 0.5', 'prefill-busy-threshold'), undefined);
  assert.equal(one('python3 -m dynamo.kv_dc_relay --dc-id a', 'pool-relay').severity, 'error');
  assert.equal(cmd('DYN_DC_ID=a python3 -m dynamo.kv_dc_relay --dc-id a').findings.filter(f => f.id === 'pool-relay').length, 3);
  assert.equal(one('DYN_DC_ID=a python3 -m dynamo.pool_relay', 'pool-relay').severity, 'warning');
  assert.equal(one('python3 -m dynamo.frontend', 'frontend-admin-api').severity, 'info');
  assert.equal(one('DYN_ENABLE_FRONTEND_ADMIN_API=1 python3 -m dynamo.frontend', 'frontend-admin-api'), undefined);
  assert.equal(one('python3 -m dynamo.sglang --default-chat-template-kwargs {}', 'chat-template-kwargs').severity, 'error');
  assert.equal(one('python3 -m dynamo.frontend --default-chat-template-kwargs {}', 'chat-template-kwargs'), undefined, 'the frontend is where it belongs');
  assert.equal(one('NATS_SERVER=nats://n python3 -m dynamo.vllm', 'nats-event-plane').severity, 'warning');
  for (const ok of ['NATS_SERVER=n DYN_EVENT_PLANE=nats python3 -m dynamo.vllm', 'NATS_SERVER=n DYN_REQUEST_PLANE=nats python3 -m dynamo.vllm', 'NATS_SERVER=n python3 -m dynamo.vllm --event-plane zmq', 'NATS_SERVER=n python3 -m dynamo.vllm --request-plane nats'])
    assert.equal(one(ok, 'nats-event-plane'), undefined, ok);
  assert.equal(one('python3 -m dynamo.sglang --kv-events-config {"publisher":"zmq"}', 'sglang-kv-events-format').severity, 'warning');
  assert.equal(one('python3 -m dynamo.sglang --kv-events-config {"format":"sglang"}', 'sglang-kv-events-format'), undefined);
  const probe = (p, extra = '') => yaml(dgd('W', { main: `          livenessProbe:\n${p}\n`, extra }));
  assert.match(find(probe('            httpGet: {path: /live, port: 9090}\n            tcpSocket: {port: 9090}'), 'probe-handler').message, /httpGet and tcpSocket/);
  assert.equal(find(probe('            httpGet: {path: /live, port: 9090}'), 'probe-handler'), undefined);
  const mn = '      multinode:\n        nodeCount: 2\n';
  const init = '        initContainers:\n          - name: runtime\n            image: x\n';
  const withInit = (extra, main = '') => yaml(dgd('W', { extra }).replace('        mainContainer:', `${init}        mainContainer:`) + main);
  assert.match(find(withInit(mn), 'multinode-roles').advice, /backendFramework/);
  assert.equal(find(withInit(mn + '      backendFramework: vllm\n      roles:\n        - name: leader\n        - name: worker\n'), 'multinode-roles'), undefined);
  assert.equal(find(withInit(''), 'multinode-roles'), undefined, 'not multinode');
});

test('document rules: Helm values, Router policies, deployment requests', () => {
  const doc = (text, target = '1.7') => yaml(text, target);
  assert.equal(find(doc('planner:\n  powerAwareness:\n    enabled: true\n'), 'planner-power-awareness').setting, 'planner.powerAwareness.enabled');
  assert.equal(find(doc('dynamo-operator:\n  grovePreflight:\n    enabled: false\n'), 'grove-preflight').setting, 'dynamo-operator.grovePreflight.enabled');
  const pol = doc('default_policy_family: kv\ncache_bucket:\n  - 1\npolicies:\n  - policy_family: x\n', '1.8');
  assert.equal(find(pol, 'router-policy-family').severity, 'error', 'removed in 1.8 supersedes the 1.7 deprecation');
  assert.equal(find(pol, 'router-policy-family').setting, 'default_policy_family, cache_bucket, policy_family');
  assert.equal(find(doc('default_policy_family: kv\n'), 'router-policy-family').severity, 'warning');
  assert.equal(find(doc('worker_selection:\n  prefill_busy_threshold: 4096\n'), 'prefill-busy-threshold').severity, 'warning');
  assert.equal(find(doc('worker_selection:\n  prefill_busy_threshold_frac: 0.5\n'), 'prefill-busy-threshold'), undefined);
  const dgdr = s => doc(`apiVersion: nvidia.com/v1beta1\nkind: DynamoGraphDeploymentRequest\nmetadata:\n  name: r\nspec:\n${s}`);
  assert.equal(find(dgdr('  hardware:\n    gpuSku: gb200\n'), 'gpu-sku-gb200-sxm'), undefined);
  assert.equal(find(dgdr('  hardware:\n    totalGpus: 8\n'), 'gpu-sku-default').severity, 'info');
  assert.equal(find(dgdr('  hardware:\n    gpuSku: h100_sxm\n'), 'gpu-sku-default'), undefined);
  assert.equal(find(doc('dynamo-operator:\n  dgdrV1Beta2:\n    enabled: true\n    plannerLiveRetune: true\n', '1.8'), 'dgdr-v1beta2-gate').setting, 'dynamo-operator.dgdrV1Beta2.enabled');
  assert.equal(doc('dynamo-operator:\n  dgdrV1Beta2:\n    enabled: true\n', '1.7').findings.length, 0, 'not before 1.8');
});

test('CLI: text, --json, repeated --profile, stdin, --fail exit codes and usage errors', () => {
  const t = cli(['--profile', EXAMPLE, '--profile', VALUES, '--target', '1.7']);
  assert.equal(t.status, 0, t.stderr);
  assert.match(t.stdout, /Dynamo 1\.7 preflight: blocked \(3 blocking, 8 warnings, 0 info\) across 4 components and 4 documents/);
  assert.match(t.stdout, /removed in 1\.7\.0/); assert.match(t.stdout, /1\.6\.2 \(image\)/);
  const j = JSON.parse(cli(['--profile', EXAMPLE, '--target', '1.9', '--from', '1.6', '--json']).stdout);
  assert.equal(j.from, '1.6'); assert.ok(j.findings.some(f => f.upcoming));
  assert.ok(JSON.parse(cli(['--profile', EXAMPLE, '--target', '1.8', '--json']).stdout).findings.every(f => !f.upcoming));
  assert.equal(cli(['--profile', EXAMPLE, '--target', '1.7', '--fail']).status, 3);
  const s = cli(['--profile', '-', '--target', '1.9', '--fail'], 'python3 -m dynamo.frontend --router-mode kv\n');
  assert.equal(s.status, 0, s.stderr); assert.match(s.stdout, /upcoming/); assert.match(s.stdout, /across 1 component and 0 documents/);
  assert.equal(cli(['--profile', EXAMPLE]).status, 2);
  assert.equal(cli(['--profile', EXAMPLE, '--target', '1.5']).status, 2);
  assert.equal(cli(['--profile', EXAMPLE, '--target', '1.7', '--from']).status, 2);
  assert.equal(cli(['--profile', '-', '--profile', '-', '--target', '1.7'], '').status, 2);
  assert.equal(cli(['--profile', write('bad.sh', 'python3 other.py\n'), '--target', '1.7']).status, 2);
  assert.equal(cli(['--profile', path.join(dir, 'missing.yaml'), '--target', '1.7']).status, 1);
});

test('v1.8.0 GA: SGLang 1.0 dp-attention, KVBM gone, mistral parsers, frontend defaults, the indexer and the graph state', () => {
  const dp = find(cmd('python3 -m dynamo.sglang --enable-dp-attention --data-parallel-size 8', '1.8'), 'sglang-dp-attention');
  assert.equal(dp.severity, 'error'); assert.equal(dp.kind, 'removed'); assert.match(dp.advice, /--attention-data-parallel-size \(or --attn-dp-size\) 8\./);
  assert.doesNotMatch(find(cmd('python3 -m dynamo.sglang --enable-dp-attention', '1.8'), 'sglang-dp-attention').advice, / true/);
  assert.equal(find(cmd('python3 -m dynamo.sglang --enable-dp-attention', '1.7'), 'sglang-dp-attention'), undefined, 'not before 1.8');
  assert.equal(find(cmd('python3 -m dynamo.vllm --enable-dp-attention', '1.8'), 'sglang-dp-attention'), undefined, 'SGLang workers only');
  const kv8 = cmd('python3 -m dynamo.trtllm --connector kvbm', '1.8');
  assert.equal(kv8.findings.filter(f => f.id === 'kvbm').length, 1); assert.equal(find(kv8, 'kvbm').since, '1.8.0', 'the 1.8 removal supersedes 1.7');
  assert.match(find(kv8, 'kvbm').advice, /--publish-kv-events/);
  assert.equal(find(cmd('python3 -m dynamo.trtllm --connector kvbm', '1.7'), 'kvbm').since, '1.7.0');
  const dc = cmd(`python3 -m dynamo.vllm --kv-transfer-config '{"kv_connector":"DynamoConnector","kv_connector_module_path":"kvbm.vllm_integration.connector"}'`, '1.8');
  assert.equal(find(dc, 'kvbm-vllm-connector').severity, 'error');
  const mi = find(cmd('python3 -m dynamo.frontend --dyn-tool-call-parser mistral --dyn-reasoning-parser mistral', '1.8'), 'mistral-parser');
  assert.equal(mi.setting, '--dyn-tool-call-parser mistral, --dyn-reasoning-parser mistral'); assert.match(mi.advice, /DYN_PARSER_VERSION=1/);
  assert.equal(find(cmd('DYN_PARSER_VERSION=1 python3 -m dynamo.frontend --dyn-tool-call-parser mistral', '1.8'), 'mistral-parser'), undefined, 'pinned to V1 already');
  assert.equal(find(cmd('python3 -m dynamo.frontend --dyn-tool-call-parser mistral_4', '1.8'), 'mistral-parser'), undefined);
  assert.match(find(cmd(`python3 -m dynamo.frontend --default-chat-template-kwargs '{"enable_thinking": false}'`, '1.8'), 'chat-template-kwargs-scope').message, /every chat, Responses and Anthropic request for all backends/);
  assert.equal(find(cmd('python3 -m dynamo.frontend --router-mode kv', '1.8'), 'host-cache-hit-weight').severity, 'info');
  assert.ok(find(cmd('python3 -m dynamo.frontend --router-policy-config p.yaml', '1.8'), 'host-cache-hit-weight'), 'a policy file means kv');
  assert.ok(find(cmd('DYN_ROUTER_MODE=kv python3 -m dynamo.frontend', '1.8'), 'host-cache-hit-weight'));
  assert.equal(find(cmd('python3 -m dynamo.frontend --router-mode kv --router-host-cache-hit-weight 0.0', '1.8'), 'host-cache-hit-weight'), undefined);
  assert.equal(find(cmd('python3 -m dynamo.frontend --router-mode round-robin', '1.8'), 'host-cache-hit-weight'), undefined);
  const enc = find(cmd('python3 -m dynamo.frontend', '1.8'), 'frontend-request-encoding');
  assert.match(enc.message, /control-token text/); assert.match(enc.advice, /DYN_REQUEST_CONTROL_TOKENS_AS_TEXT=0/); assert.match(enc.advice, /DYN_RESPONSES_LEGACY_REASONING_REPLAY=1/);
  const one = find(cmd('DYN_REQUEST_CONTROL_TOKENS_AS_TEXT=0 python3 -m dynamo.frontend', '1.8'), 'frontend-request-encoding');
  assert.doesNotMatch(one.message, /control-token text/); assert.doesNotMatch(one.advice, /TOKENS_AS_TEXT=0/); assert.match(one.setting, /DYN_REQUEST_CONTROL_TOKENS_AS_TEXT set/);
  const two = find(cmd('DYN_REQUEST_CONTROL_TOKENS_AS_TEXT=0 DYN_RESPONSES_LEGACY_REASONING_REPLAY=1 python3 -m dynamo.frontend', '1.8'), 'frontend-request-encoding');
  assert.equal(two, undefined, 'both switches set: nothing left to say');
  assert.equal(find(cmd('python3 -m dynamo.frontend', '1.7'), 'frontend-request-encoding'), undefined);
  // the indexer: only with SGLang event sources, and not when it already runs --idempotent-stores
  const fleet = (indexer, worker) => preflight({ components: [...readInputs(indexer, 'i.sh').components, ...readInputs(worker, 'w.sh').components] }, { target: '1.8' });
  const ix = find(fleet('python3 -m dynamo.indexer --port 9000', 'python3 -m dynamo.sglang --publish-kv-events'), 'indexer-idempotent-stores');
  assert.equal(ix.severity, 'warning'); assert.match(ix.message, /w\.sh/); assert.match(ix.advice, /--idempotent-stores/);
  assert.equal(find(fleet('python3 -m dynamo.indexer --idempotent-stores', 'python3 -m dynamo.sglang --publish-kv-events'), 'indexer-idempotent-stores'), undefined);
  assert.equal(find(fleet('python3 -m dynamo.indexer', 'python3 -m dynamo.vllm --publish-kv-events'), 'indexer-idempotent-stores'), undefined, 'vLLM stays false');
  assert.equal(find(preflight(readInputs('python3 -m dynamo.indexer', 'i.sh'), { target: '1.7' }), 'indexer-idempotent-stores'), undefined);
  // the graph state
  const g = yaml(dgd('VllmWorker', { args: ['--model', 'm'] }), '1.8');
  const gs = find(g, 'graph-failed-state');
  assert.equal(gs.component, 'g'); assert.match(gs.message, /component_crash_looping/); assert.match(gs.advice, /Argo CD/);
  assert.equal(find(yaml(dgd('VllmWorker', { image: 'nvcr.io/nvidia/ai-dynamo/vllm-runtime:1.8.0', args: ['--model', 'm'] }), '1.8'), 'graph-failed-state'), undefined, 'already on 1.8');
  assert.equal(find(yaml(dgd('VllmWorker', { args: ['--model', 'm'] }), '1.7'), 'graph-failed-state'), undefined);
  assert.equal(find(cmd('python3 -m dynamo.frontend', '1.8'), 'worker-id-labels'), undefined, 'the hex labels are v1.9.0');
});
