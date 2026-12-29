import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { UsageError } from '../src/cli.mjs';
import { parseTarget, parseFrom, imageVersion, isAscendImage, vcmp, readEngines, preflight, settingsOf, RULES, SOURCE } from '../src/ascend-preflight.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXAMPLE = path.join(ROOT, 'examples', 'ascend-fleet.yaml');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ascend-preflight-'));
const write = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f; };
const cli = (args, input) => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'ascend-preflight', ...args], { encoding: 'utf8', input });
const run = (texts, target = '0.35', opts = {}) => preflight([].concat(texts).flatMap((t, i) => readEngines(t, `f${i}.yaml`)), { target, ...opts });
const ids = r => r.findings.map(f => f.id).sort();
const find = (r, id) => r.findings.filter(f => f.id === id);

// a Deployment with one vllm-ascend container
const dep = (name, { image = 'quay.io/ascend/vllm-ascend:v0.30.0', model = 'Qwen/Qwen3-8B', args = [], env = [], ns = 'serving', resources = '', command = null } = {}) => `apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${name}
  namespace: ${ns}
spec:
  template:
    spec:
      containers:
        - name: engine
          image: ${image}
          command: ${JSON.stringify(command ?? ['vllm', 'serve', model])}
          args: ${JSON.stringify(args)}
${env.length ? '          env:\n' + env.map(([k, v]) => (v === null ? `            - name: ${k}\n              valueFrom: { secretKeyRef: { name: s, key: k } }` : `            - name: ${k}\n              value: "${v}"`)).join('\n') + '\n' : ''}${resources}`;
const kvArg = (o, eq = false) => (eq ? [`--kv-transfer-config=${JSON.stringify(o)}`] : ['--kv-transfer-config', JSON.stringify(o)]);
const mooncake = (role, extra = {}) => ({ kv_connector: 'MooncakeConnectorV2', kv_role: role, kv_connector_extra_config: extra });

test('versions: rc < release < post; image tags with variants; targets and --from', () => {
  assert.ok(vcmp('0.32.0rc1', '0.32.0') < 0 && vcmp('0.30.0', '0.30.0.post1') < 0 && vcmp('0.30.0.post2', '0.32.0rc1') < 0 && vcmp('0.34.0rc1', '0.34.0rc2') < 0);
  assert.equal(imageVersion('quay.io/ascend/vllm-ascend:v0.32.0rc1'), '0.32.0rc1');
  assert.equal(imageVersion('quay.io/ascend/vllm-ascend:v0.30.0-a3'), '0.30.0');
  assert.equal(imageVersion('registry.local:5000/mirror/vllm-ascend:v0.30.0.post1-openeuler'), '0.30.0.post1');
  assert.equal(imageVersion('quay.io/ascend/vllm-ascend:latest'), null);
  assert.equal(imageVersion('quay.io/ascend/vllm-ascend@sha256:abc'), null);
  assert.equal(imageVersion('vllm/vllm-openai:v0.35.0'), null);
  assert.ok(isAscendImage('quay.io/ascend/vllm-ascend') && !isAscendImage('quay.io/ascend/vllm-ascend-tools:v1') && !isAscendImage(null));
  assert.deepEqual(parseTarget('0.34'), { version: '0.34.0', line: '0.34', through: '0.34.0rc1' });
  assert.deepEqual(parseTarget('v0.35.0rc1'), { version: '0.35.0rc1', line: '0.35', through: '0.35.0rc1' });
  assert.deepEqual(parseTarget('0.30.0.post2'), { version: '0.30.0.post2', line: '0.30', through: '0.30.0.post2' });
  assert.equal(parseTarget('0.32').through, '0.32.0rc1');
  for (const bad of ['0.33', '0.30.0', '0.30.0.post1', '0.36', '1.0', 'x', '']) assert.throws(() => parseTarget(bad), UsageError, bad);
  assert.equal(parseFrom(null), null);
  assert.equal(parseFrom('v0.30.0'), '0.30.0');
  assert.throws(() => parseFrom('soon'), UsageError);
});

test('reads manifests: vllm-ascend images and vllm serve on Ascend NPUs; other containers ignored', () => {
  const es = readEngines([dep('a'), '---', dep('b', { image: 'my/own-image:1', resources: '          resources:\n            limits: { huawei.com/Ascend910: 8 }\n' }),
    '---', dep('c', { image: 'vllm/vllm-openai:v0.35.0', resources: '          resources:\n            limits: { nvidia.com/gpu: 1 }\n' }),
    '---', dep('d', { image: 'mindie/server:1', command: ['mindieservice_daemon'], resources: '          resources:\n            limits: { huawei.com/Ascend910: 8 }\n' })].join('\n'), 'f.yaml');
  assert.deepEqual(es.map(e => e.name), ['a/engine', 'b/engine']);
  assert.equal(es[0].namespace, 'serving');
  assert.deepEqual(readEngines(dep('x', { image: 'vllm/vllm-openai:v0.35.0' }), 'f.yaml'), []);
});

test('the example fleet: blocked, with the P/D lease mismatch, post1 and the AscendStore key inside a MultiConnector', () => {
  const r = preflight(readEngines(fs.readFileSync(EXAMPLE, 'utf8'), EXAMPLE), { target: '0.35' });
  assert.equal(r.kind, 'aiinfra.inference.ascend-preflight');
  assert.equal(r.verdict, 'blocked');
  assert.equal(r.blocking, 7);
  assert.deepEqual(r.counts, { error: 7, warning: 5, info: 1 });
  assert.equal(r.engines.length, 3);
  assert.equal(r.candidate, true);
  assert.equal(r.checksThrough, '0.35.0rc1');
  assert.equal(find(r, 'kv-lease-mismatch').length, 2);
  assert.match(find(r, 'ascendstore-keys')[0].setting, /connectors\.0\.kv_connector_extra_config\.consumer_is_to_load/);
  assert.ok(r.findings.every(f => f.source === SOURCE && f.since && f.fix && f.message));
  assert.deepEqual(r.pd, [{ namespace: 'serving', model: 'Qwen/Qwen3.8-Flash-Next', prefill: ['qwen-prefill/engine'], decode: ['qwen-decode/engine'], leases: [300, 120] }]);
  // findings run worst first
  assert.deepEqual([...new Set(r.findings.map(f => f.severity))], ['error', 'warning', 'info']);
});

test('v0.30.0.post1 must not be used, whatever the target', () => {
  for (const target of ['0.30.0.post2', '0.32', '0.35']) {
    const r = run(dep('a', { image: 'quay.io/ascend/vllm-ascend:v0.30.0.post1' }), target);
    assert.equal(find(r, 'post1-do-not-use').length, 1, target);
    assert.equal(find(r, 'post1-do-not-use')[0].candidate, /rc|^0\.3[25]/.test(r.target) ? r.findings[0].candidate : false);
  }
  const r = run(dep('a', { image: 'quay.io/ascend/vllm-ascend:v0.30.0.post1' }), '0.30.0.post2');
  assert.equal(r.findings[0].candidate, false);
  // --from names it too
  assert.equal(find(run(dep('a', { image: 'x/other:1', resources: '          resources:\n            limits: { huawei.com/Ascend910B: 1 }\n' }), '0.30.0.post2', { from: '0.30.0.post1' }), 'post1-do-not-use').length, 1);
  assert.equal(find(run(dep('a', { image: 'quay.io/ascend/vllm-ascend:v0.30.0.post2' }), '0.34'), 'post1-do-not-use').length, 0);
});

test('0.30.0.post2: KV transfer QoS opt-in only on the 0.30 line and only for Mooncake without qos_priority', () => {
  assert.deepEqual(ids(run(dep('a', { args: kvArg(mooncake('kv_producer')) }), '0.30.0.post2')), ['kv-qos-opt-in']);
  assert.deepEqual(ids(run(dep('a', { args: kvArg(mooncake('kv_producer', { qos_priority: 1 })) }), '0.30.0.post2')), []);
  assert.equal(find(run(dep('a', { args: kvArg(mooncake('kv_producer')) }), '0.34'), 'kv-qos-opt-in').length, 0);
  // the 0.30.0.post2 target does not cross the 0.32+ releases
  assert.deepEqual(ids(run(dep('a', { env: [['VLLM_USE_V2_MODEL_RUNNER', '0']] }), '0.30.0.post2')), []);
});

test('0.32: Model Runner V2 default when the variable is unset (not repeated when the target reaches 0.34)', () => {
  assert.deepEqual(ids(run(dep('a'), '0.32')), ['model-runner-v2-default']);
  assert.equal(find(run(dep('a'), '0.32'), 'model-runner-v2-default')[0].severity, 'info');
  assert.deepEqual(ids(run(dep('a', { env: [['VLLM_USE_V2_MODEL_RUNNER', '1']] }), '0.32')), []);
  assert.deepEqual(ids(run(dep('a'), '0.34')), []);
});

test('0.34: Model Runner V1 removal, including a value from a secret', () => {
  for (const v of ['0', 'false', 'off']) assert.equal(find(run(dep('a', { env: [['VLLM_USE_V2_MODEL_RUNNER', v]] }), '0.34'), 'v1-runner-removed')[0].severity, 'error', v);
  assert.equal(find(run(dep('a', { env: [['VLLM_USE_V2_MODEL_RUNNER', '1']] }), '0.34'), 'v1-runner-removed').length, 0);
  const s = find(run(dep('a', { env: [['VLLM_USE_V2_MODEL_RUNNER', null]] }), '0.34'), 'v1-runner-removed');
  assert.equal(s[0].severity, 'warning');
  assert.match(s[0].message, /not in the manifest/);
});

test('0.34: V1-only settings in additional_config, speculative_config and other JSON flags', () => {
  const add = o => ['--additional-config', JSON.stringify(o)];
  assert.deepEqual(ids(run(dep('a', { args: add({ rejection_sampler_config: { enable_block_verify: true } }) }), '0.34')), ['block-verify-removed']);
  assert.deepEqual(ids(run(dep('a', { args: ['--rejection-sampler-config', '{"enable_block_verify":true}'] }), '0.34')), ['block-verify-removed']);
  assert.deepEqual(ids(run(dep('a', { args: add({ draft_window_size: 4 }) }), '0.34')), ['draft-window-size-removed']);
  assert.deepEqual(ids(run(dep('a', { args: ['--scheduler-config', '{"profiling_chunk_config":{"enabled":true}}'] }), '0.34')), ['profiling-chunk-removed']);
  assert.deepEqual(ids(run(dep('a', { args: [`--additional-config=${JSON.stringify({ profiling_chunk_config: {} })}`] }), '0.34')), ['profiling-chunk-removed']);
  assert.deepEqual(ids(run(dep('a', { args: ['--speculative-config', '{"method":"eagle","num_speculative_tokens":2,"disable_padded_drafter_batch":false}'] }), '0.34')), ['padded-drafter-removed']);
  assert.deepEqual(ids(run(dep('a', { args: ['--speculative-config', '{"method":"custom_class"}'] }), '0.34')), ['v1-spec-method']);
  assert.deepEqual(ids(run(dep('a', { args: ['--speculative-config', '{"method":"eagle","parallel_drafting":true}'] }), '0.34')), ['v1-spec-method']);
  assert.deepEqual(ids(run(dep('a', { args: ['--speculative-config', '{"method":"mtp","parallel_drafting":true}'] }), '0.34')), []);
});

test('suffix decoding: an error on 0.34 only; on 0.35 (which lists suffix again) an info', () => {
  const a = dep('a', { args: ['--speculative-config', '{"method":"suffix"}'] });
  const on34 = find(run(a, '0.34'), 'v1-spec-method');
  assert.equal(on34[0].severity, 'error');
  assert.match(on34[0].fix, /0\.35/);
  const on35 = find(run(a, '0.35'), 'v1-spec-method');
  assert.equal(on35[0].severity, 'info');
  assert.equal(on35[0].since, '0.35.0rc1');
  assert.equal(find(run(a, '0.32'), 'v1-spec-method').length, 0);
});

test('0.34: DCP above 1, simple CPU offload, AscendStore keys, Mooncake V1 kv_both and the abort timeout', () => {
  assert.equal(find(run(dep('a', { args: ['--decode-context-parallel-size', '2'] }), '0.34'), 'dcp-gqa-removed')[0].severity, 'warning');
  assert.equal(find(run(dep('a', { args: ['--decode-context-parallel-size', '1'] }), '0.34'), 'dcp-gqa-removed').length, 0);
  const off = run(dep('a', { args: kvArg({ kv_connector: 'SimpleCPUOffloadConnector', kv_role: 'kv_both' }), env: [['VLLM_USE_SIMPLE_KV_OFFLOAD', '1']] }), '0.34');
  assert.deepEqual(find(off, 'simple-cpu-offload-removed').map(f => f.severity), ['error', 'warning']);
  const store = run(dep('a', { args: kvArg({ kv_connector: 'AscendStoreConnector', kv_role: 'kv_consumer', kv_connector_extra_config: { consumer_is_to_load: true, consumer_is_to_put: false } }) }), '0.34');
  assert.deepEqual(find(store, 'ascendstore-keys').map(f => f.fix), ['Rename consumer_is_to_load to enable_lookup.', 'Rename consumer_is_to_put to save_decode_cache.']);
  assert.equal(find(run(dep('a', { args: kvArg({ kv_connector: 'MooncakeConnectorV1', kv_role: 'kv_both' }) }), '0.34'), 'mooncake-v1-kv-both').length, 1);
  assert.equal(find(run(dep('a', { args: kvArg({ kv_connector: 'MooncakeConnectorV1', kv_role: 'kv_producer' }) }), '0.34'), 'mooncake-v1-kv-both').length, 0);
  assert.equal(find(run(dep('a', { env: [['VLLM_MOONCAKE_ABORT_REQUEST_TIMEOUT', '480']] }), '0.34'), 'mooncake-abort-timeout').length, 1);
});

test('0.34: new defaults, MiniMax-M2 and prefix retention are reported only where they apply', () => {
  assert.equal(find(run(dep('a', { args: kvArg(mooncake('kv_producer')) }), '0.34'), 'pull-transfer-mode').length, 1);
  assert.equal(find(run(dep('a', { args: kvArg(mooncake('kv_producer', { pull_transfer_mode: 'batch' })) }), '0.34'), 'pull-transfer-mode').length, 0);
  assert.equal(find(run(dep('a', { args: ['--additional-config', '{"quantized_all_reduce_config":{"enabled":true}}'] }), '0.34'), 'min-numel-default').length, 1);
  assert.equal(find(run(dep('a', { args: ['--additional-config', '{"quantized_all_reduce_config":{"min_numel":16777216}}'] }), '0.34'), 'min-numel-default').length, 0);
  assert.equal(find(run(dep('a', { model: 'MiniMaxAI/MiniMax-M2' }), '0.34'), 'minimax-hccl-aiv').length, 1);
  assert.equal(find(run(dep('a', { model: 'MiniMaxAI/MiniMax-M2', env: [['HCCL_OP_EXPANSION_MODE', 'AIV']] }), '0.34'), 'minimax-hccl-aiv').length, 0);
  assert.equal(find(run(dep('a', { args: ['--prefix-cache-retention-interval', '30'] }), '0.34'), 'prefix-retention-scope').length, 1);
  assert.equal(find(run(dep('a', { args: ['--prefix-cache-retention-interval', 'None'] }), '0.34'), 'prefix-retention-scope').length, 0);
});

test('P/D: prefill and decode must agree on kv_lease_duration; unset is the default 120', () => {
  const pre = (lease, extra = {}) => dep('p', { model: 'm', args: kvArg(mooncake('kv_producer', { pull_transfer_mode: 'batch', ...(lease === undefined ? {} : { kv_lease_duration: lease }), ...extra })) });
  const dec = (lease, o = {}) => dep('d', { model: 'm', args: kvArg(mooncake('kv_consumer', { pull_transfer_mode: 'batch', ...(lease === undefined ? {} : { kv_lease_duration: lease }) }), true), ...o });
  assert.equal(find(run([pre(300), dec(undefined)], '0.34'), 'kv-lease-mismatch').length, 2);
  assert.equal(find(run([pre(120), dec(undefined)], '0.34'), 'kv-lease-mismatch').length, 0);
  assert.equal(find(run([pre(undefined), dec(undefined)], '0.34'), 'kv-lease-mismatch').length, 0);
  assert.equal(find(run([pre(90), dec(90)], '0.34'), 'kv-lease-mismatch').length, 0);
  // another namespace or model is another pair
  assert.equal(find(run([pre(300), dec(undefined, { ns: 'other' })], '0.34'), 'kv-lease-mismatch').length, 0);
  // not before 0.34
  assert.equal(find(run([pre(300), dec(undefined)], '0.32'), 'kv-lease-mismatch').length, 0);
  // both already on 0.34: nothing left to check
  const at34 = o => o.replace('v0.30.0', 'v0.34.0rc1');
  assert.equal(run([at34(pre(300)), at34(dec(undefined))], '0.34').findings.length, 0);
  assert.deepEqual(run([at34(pre(300)), at34(dec(undefined))], '0.34').engines.map(e => e.status), ['checked', 'checked']); // rc1 is below 0.34.0
  assert.deepEqual(run([at34(pre(300)), at34(dec(undefined))], '0.34.0rc1').engines.map(e => e.status), ['at-or-past-target', 'at-or-past-target']);
  const r = run([pre(300), dec(undefined)], '0.34');
  assert.match(find(r, 'kv-lease-mismatch').find(f => f.engine === 'd/engine').setting, /=120 \(default\)$/);
});

test('0.35: deprecated connectors, LW defer variable, mix_placement and token repeat semantics', () => {
  assert.equal(find(run(dep('a', { env: [['VLLM_ASCEND_LW_DEFER_LAST_SAVE', '1']] }), '0.35'), 'lw-defer-env').length, 1);
  assert.equal(find(run(dep('a', { env: [['VLLM_ASCEND_LW_DEFER_LAST_SAVE', '1']] }), '0.34'), 'lw-defer-env').length, 0);
  assert.equal(find(run(dep('a', { args: kvArg({ kv_connector: 'MooncakeHybridConnector', kv_role: 'kv_producer' }) }), '0.35'), 'mooncake-layerwise-deprecated').length, 1);
  const t = find(run(dep('a', { args: ['--additional-config', '{"mix_placement":true}'] }), '0.35'), 'mix-placement')[0];
  assert.match(t.message, /reject mix_placement=true/);
  assert.doesNotMatch(find(run(dep('a', { args: ['--additional-config', '{"mix_placement":false}'] }), '0.35'), 'mix-placement')[0].message, /reject/);
  const tr = find(run(dep('a', { args: ['--additional-config', '{"detector":{"token_repeat":{"consecutive_hits":3}}}'] }), '0.35'), 'token-repeat-semantics')[0];
  assert.equal(tr.severity, 'info');
  assert.equal(tr.setting, 'additional_config.detector.token_repeat.consecutive_hits=3');
});

test('versions per engine: unknown is assumed, --from applies to all, the target at or below today is not checked', () => {
  const unknown = run(dep('a', { image: 'quay.io/ascend/vllm-ascend:latest', env: [['VLLM_USE_V2_MODEL_RUNNER', '0']] }), '0.34');
  assert.equal(find(unknown, 'v1-runner-removed')[0].assumed, true);
  assert.equal(unknown.engines[0].version.current, null);
  const known = run(dep('a', { env: [['VLLM_USE_V2_MODEL_RUNNER', '0']] }), '0.34');
  assert.equal(find(known, 'v1-runner-removed')[0].assumed, undefined);
  // --from 0.34.0rc1 against 0.35: only 0.35 checks
  const r = run(dep('a', { image: 'x/y:1', resources: '          resources:\n            limits: { huawei.com/Ascend910: 1 }\n', env: [['VLLM_USE_V2_MODEL_RUNNER', '0'], ['VLLM_ASCEND_LW_DEFER_LAST_SAVE', '1']] }), '0.35', { from: '0.34.0rc1' });
  assert.deepEqual(ids(r), ['lw-defer-env']);
  assert.equal(r.engines[0].version.source, 'flag');
  assert.throws(() => run(dep('a'), '0.34', { from: '0.35.0rc1' }), /must be below/);
  // an engine on 0.35.0rc1 is past a 0.34 target
  assert.equal(run(dep('a', { image: 'quay.io/ascend/vllm-ascend:v0.35.0rc1', env: [['VLLM_USE_V2_MODEL_RUNNER', '0']] }), '0.34').findings.length, 0);
});

test('profiles and command lines', () => {
  const p = readEngines(JSON.stringify({ name: 'p', image: 'quay.io/ascend/vllm-ascend:v0.30.0', model: 'm', args: ['vllm', 'serve', 'm'], env: { VLLM_USE_V2_MODEL_RUNNER: '0' }, config: { additional_config: { draft_window_size: 2 } } }), 'p.json');
  assert.deepEqual(ids(preflight(p, { target: '0.34' })), ['draft-window-size-removed', 'v1-runner-removed']);
  assert.equal(settingsOf(p[0]).model, 'm');
  const c = readEngines('VLLM_USE_V2_MODEL_RUNNER=0 vllm serve m --additional-config \'{"draft_window_size":2}\'\n', 'serve.sh');
  assert.equal(c[0].kind, 'command');
  assert.deepEqual(ids(preflight(c, { target: '0.34', from: '0.30.0' })), ['draft-window-size-removed', 'v1-runner-removed']);
  assert.throws(() => readEngines('echo hello', 'x.sh'), UsageError);
  assert.throws(() => readEngines(JSON.stringify({ args: 'nope' }), 'p.json'), UsageError);
  assert.throws(() => readEngines(JSON.stringify({ args: [], color: 'red' }), 'p.json'), /unknown profile field/);
  assert.throws(() => readEngines('{nope', 'p.json'), UsageError);
  assert.throws(() => readEngines('  ', 'p.yaml'), /empty/);
  // duplicate names are numbered
  assert.deepEqual(preflight([...readEngines(dep('a'), 'a.yaml'), ...readEngines(dep('a'), 'b.yaml')], { target: '0.32' }).engines.map(e => e.name), ['a/engine', 'a/engine#2']);
});

test('every rule has an id, a release and a severity; the rc ones are candidates', () => {
  assert.ok(RULES.length >= 20);
  for (const r of RULES) assert.ok(r.id && r.since && ['error', 'warning', 'info'].includes(r.severity), r.id);
  const r = run(dep('a', { env: [['VLLM_USE_V2_MODEL_RUNNER', '0']] }), '0.34');
  assert.ok(r.findings.every(f => f.candidate === true));
});

test('CLI: text, --json, --fail exit 3, usage errors exit 2', () => {
  const t = cli(['--manifest', EXAMPLE, '--target', '0.35']);
  assert.equal(t.status, 0, t.stderr);
  assert.match(t.stdout, /blocked \(7 blocking, 5 warnings, 1 info\) across 3 engines/);
  assert.match(t.stdout, /kv-lease-mismatch/);
  const j = cli(['--manifest', EXAMPLE, '--target', '0.34', '--json']);
  assert.equal(JSON.parse(j.stdout).kind, 'aiinfra.inference.ascend-preflight');
  assert.equal(cli(['--manifest', EXAMPLE, '--target', '0.35', '--fail']).status, 3);
  const clean = write('clean.yaml', dep('a', { image: 'quay.io/ascend/vllm-ascend:v0.32.0rc1', env: [['VLLM_USE_V2_MODEL_RUNNER', '1']] }));
  const ok = cli(['--manifest', clean, '--target', '0.34', '--fail', '--json']);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).verdict, 'no_known_incompatibilities');
  assert.equal(cli(['--profile', '-', '--target', '0.34'], 'VLLM_USE_V2_MODEL_RUNNER=0 vllm serve m\n').status, 0);
  for (const args of [['--manifest', EXAMPLE], ['--target', '0.34'], ['--manifest', EXAMPLE, '--target', '0.33'], ['--manifest', '-', '--profile', '-', '--target', '0.34'],
    ['--manifest', EXAMPLE, '--target', '0.34', '--from', 'soon'], ['--manifest', EXAMPLE, '--target', '0.34', '--from'], ['--manifest', write('none.yaml', dep('x', { image: 'vllm/vllm-openai:v0.35.0' })), '--target', '0.34']]) {
    assert.equal(cli(args, '').status, 2, args.join(' '));
  }
  assert.equal(cli(['--manifest', path.join(dir, 'missing.yaml'), '--target', '0.34']).status, 1);
});
