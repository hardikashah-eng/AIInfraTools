import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkProfile } from '../src/commands/sglang-preflight.mjs';

test('known launch changes are only advisory on 0.5 and blocking on 1.0', () => {
  const profile = {args: ['python', '--disable-cuda-graph', '--attention-backend=nsa', '--', '--show-time-cost'],
    config: {tool_call_parser:'qwen25', moe_a2a_backend:'flashinfer', unknown_setting:'ignored'}};
  assert.equal(checkProfile(profile,'0.5.9').verdict, 'warnings');
  assert.equal(checkProfile(profile,'1.0.0').blocking, 4);
  assert.equal(checkProfile({config:{attention_backend:'dsa'}},'1.0').verdict, 'no_known_incompatibilities');
  assert.equal(checkProfile({},'0.5').blocking, 0);
  for (const x of [null, {args:'x'}, {args:[1]}, {config:[]}]) assert.throws(() => checkProfile(x,'1.0'), /profile/);
  assert.throws(() => checkProfile({},'2.0'), /target/);
});

test('CLI reads stdin without running SGLang, and --fail exits only for blockers', () => {
  const cli = fileURLToPath(new URL('../tools/inference.mjs',import.meta.url));
  const run = (...args) => spawnSync(process.execPath,[cli,'sglang-preflight',...args],{
    input:'{"args":["--enable-dp-attention"]}', encoding:'utf8'});
  const upgrade = run('--profile','-','--target','1.0','--json','--fail');
  assert.equal(upgrade.status, 3, upgrade.stderr);
  assert.equal(JSON.parse(upgrade.stdout).findings[0].flag, 'enable-dp-attention');
  const legacy = run('--profile','-','--target','0.5','--fail');
  assert.equal(legacy.status,0,legacy.stderr);
  assert.match(legacy.stdout,/warning args/);
  assert.equal(run('--target','0.5').status,2);
});

// ---- a fleet's manifests (--manifest) ----------------------------------------------------------------------------
import { checkManifests, flagIssues } from '../src/commands/sglang-preflight.mjs';
import { readManifests, imageVersion, ADMIN_ROUTE } from '../src/sglang-fleet.mjs';

const yaml = docs => docs.join('\n---\n');
const server = ({ name = 'srv', ns = 'rl', args = [], env = '', image = 'lmsysorg/sglang:v0.5.9', extra = '', envFrom = '' } = {}) => `apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${name}
  namespace: ${ns}
spec:
  template:
    spec:
      containers:
      - name: sglang
        image: ${image}
        command: ["python3", "-m", "sglang.launch_server"]
        args: ${JSON.stringify(['--model-path', 'm', ...args])}
${env ? `        env:\n${env}` : ''}${envFrom ? `        envFrom:\n        - secretRef: {name: ${envFrom}}\n` : ''}${extra}`;
const job = (ns, cmd, name = 'trainer') => `apiVersion: batch/v1
kind: Job
metadata:
  name: ${name}
  namespace: ${ns}
spec:
  template:
    spec:
      containers:
      - name: t
        image: trainer:1
        command: ["sh", "-c", ${JSON.stringify(cmd)}]`;
const secretEnv = (name, secret, key) => `        - name: ${name}\n          valueFrom:\n            secretKeyRef: {name: ${secret}, key: ${key}}\n`;
const fleet = (text, target = '1.0', profile = null) => checkManifests([readManifests(text, 'f.yaml')], target, profile);
const ids = r => r.findings.map(f => f.id);

test('the example: removed flags, SGL_ env, the gateway and an RL trainer on a server with no admin key', () => {
  const ex = fileURLToPath(new URL('../examples/sglang-fleet.yaml', import.meta.url));
  const r = checkManifests([readManifests(fs.readFileSync(ex, 'utf8'), ex)], '1.0');
  assert.equal(r.kind, 'aiinfra.inference.sglang-preflight');
  assert.equal(r.verdict, 'blocked');
  assert.equal(r.blocking, 5);
  assert.deepEqual(r.servers.map(s => [s.adminKey, s.apiKey, s.version, s.adminCallers.length]), [['absent', 'set', '0.5.9', 2]]);
  assert.deepEqual(ids(r).sort(), ['admin-route-no-key', 'cuda13-driver', 'removed-flag', 'removed-flag', 'sgl-env-prefix', 'sgl-model-gateway-removed']);
  assert.ok(r.findings.find(f => f.id === 'admin-route-no-key').message.includes('even with the --api-key'));
  assert.ok(r.findings.every(f => f.source.startsWith('https://') && f.component && f.setting && f.message && f.advice));
  assert.ok(r.findings.filter(f => f.id === 'removed-flag').every(f => typeof f.flag === 'string'));
  // the same fleet against 0.5 is advisory
  const old = checkManifests([readManifests(fs.readFileSync(ex, 'utf8'), ex)], '0.5');
  assert.equal(old.blocking, 0); assert.equal(old.verdict, 'warnings');
  assert.ok(!ids(old).includes('cuda13-driver'));
});

test('removed flags and choice values, including the PD multiplexing and triton_kernel removals', () => {
  assert.deepEqual(flagIssues(['--enable-pdmux', '--pdmux-config-path', 'x.json', '--sm-group-num=4']).map(f => f.flag), ['enable-pdmux', 'pdmux-config-path', 'sm-group-num']);
  assert.ok(!('value' in flagIssues(['--disable-cuda-graph', '--port'])[0]), 'a bare removed flag does not take the next word as its value');
  assert.match(flagIssues(['--moe-runner-backend', 'triton_kernel'])[0].advice, /triton_kernels/);
  assert.equal(flagIssues(['--moe-runner-backend', 'auto']).length, 0);
  assert.equal(checkProfile({ args: ['--moe-runner-backend=triton_kernel'] }, '1.0').blocking, 1);
  const r = fleet(server({ args: ['--attention-backend', 'nsa', '--tool-call-parser=qwen25'] }));
  assert.deepEqual(r.findings.filter(f => f.id === 'removed-flag').map(f => f.setting), ['--attention-backend', '--tool-call-parser']);
});

test('environment: the SGL_ prefix and SGLANG_Q35MF_ renames stop startup', () => {
  const r = fleet(server({ env: '        - name: SGL_CHUNKED_PREFIX_CACHE_THRESHOLD\n          value: "8192"\n        - name: SGLANG_Q35MF_FUSE\n          value: "1"\n        - name: SGLANG_OK\n          value: "1"\n' }));
  const sgl = r.findings.find(f => f.id === 'sgl-env-prefix'), q = r.findings.find(f => f.id === 'renamed-env');
  assert.match(sgl.advice, /SGLANG_CHUNKED_PREFIX_CACHE_THRESHOLD/);
  assert.match(q.advice, /SGLANG_OPT_FUSE/);
  assert.equal(sgl.severity, 'error');
});

test('settings 1.0 rejects at startup, and their allowed neighbours', () => {
  const r = fleet(yaml([
    server({ name: 'a', args: ['--speculative-algorithm', 'dflash', '--speculative-num-steps', '3'] }),
    server({ name: 'b', args: ['--speculative-algorithm', 'DSPARK', '--speculative-num-steps', '1'] }),
    server({ name: 'c', args: ['--speculative-algorithm', 'EAGLE3', '--speculative-num-steps', '3'] }),
    server({ name: 'd', args: ['--pp-size', '2', '--scheduler-recv-interval', '4'] }),
    server({ name: 'e', args: ['--pp-size', '1', '--scheduler-recv-interval', '4'] }),
    server({ name: 'f', args: ['--enable-eplb', '--expert-distribution-recorder-mode', 'per_token'] }),
    server({ name: 'g', args: ['--enable-eplb', '--expert-distribution-recorder-mode', 'stat'] }),
  ]));
  const by = id => r.findings.filter(f => f.id === id).map(f => f.component.split('/')[1]);
  assert.deepEqual(by('speculative-num-steps'), ['a']);
  assert.deepEqual(by('pp-recv-interval'), ['d']);
  assert.deepEqual(by('eplb-recorder-mode'), ['f']);
  assert.equal(r.servers.length, 7);
});

test('admin callers: matched by namespace, a cross-namespace caller with no server of its own reaches every server', () => {
  const r = fleet(yaml([server({ name: 'a', ns: 'rl' }), server({ name: 'b', ns: 'serve' }),
    job('rl', 'curl -X POST http://a.rl:30000/load_lora_adapter -d {}'),
    job('ops', 'curl -X POST http://x:30000/start_profile', 'profiler')]));
  const errs = r.findings.filter(f => f.id === 'admin-route-no-key');
  assert.equal(errs.length, 2);
  assert.match(errs.find(f => f.component.includes('/a/')).setting, /Job\/trainer \(\/load_lora_adapter\).*Job\/profiler/);
  assert.match(errs.find(f => f.component.includes('/b/')).setting, /^f.yaml: Job\/profiler \(\/start_profile\)$/);
  assert.ok(!errs[0].message.includes('--api-key'));
  // no callers at all: nothing about admin routes
  assert.ok(!ids(fleet(server())).some(i => i.startsWith('admin')));
  for (const route of ['/update_weights_from_tensor', '/begin_weight_update', '/release_memory_occupation', '/dump_expert_distribution_record', '/pd_role_switch', '/set_internal_state', '/configure_logging', '/update_weight_version'])
    assert.ok(ADMIN_ROUTE.test(`http://x${route}`), route);
  for (const route of ['/generate', '/v1/chat/completions', '/flush_cache', '/health_generate']) assert.ok(!ADMIN_ROUTE.test(`http://x${route}`), route);
});

test('the admin key: set, literal, from a ConfigMap, through $(VAR), the same Secret as the API key, or unknown through envFrom', () => {
  const call = job('rl', 'curl -X POST http://s:30000/update_weights_from_disk -H "Authorization: Bearer $K"');
  const ok = fleet(yaml([server({ env: secretEnv('SGLANG_ADMIN_API_KEY', 'admin', 'key') }), call]));
  assert.ok(!ids(ok).some(i => i.startsWith('admin')), ids(ok).join());
  assert.equal(ok.servers[0].adminKey, 'set');
  const literal = fleet(server({ args: ['--admin-api-key', 'hunter2'] }));
  assert.deepEqual(ids(literal).filter(i => i.startsWith('admin')), ['admin-key-literal']);
  const literalEnv = fleet(server({ env: '        - name: SGLANG_ADMIN_API_KEY\n          value: hunter2\n' }));
  assert.ok(ids(literalEnv).includes('admin-key-literal'));
  const cm = fleet(server({ env: '        - name: SGLANG_ADMIN_API_KEY\n          valueFrom:\n            configMapKeyRef: {name: c, key: k}\n' }));
  assert.match(cm.findings.find(f => f.id === 'admin-key-literal').message, /ConfigMap/);
  const viaVar = fleet(server({ args: ['--admin-api-key', '$(ADMIN)', '--api-key', '$(API)'], env: secretEnv('ADMIN', 'keys', 'k') + secretEnv('API', 'keys', 'k') }));
  assert.deepEqual(ids(viaVar).filter(i => i.startsWith('admin')), ['admin-key-same-as-api-key']);
  const separate = fleet(server({ args: ['--admin-api-key', '$(ADMIN)', '--api-key', '$(API)'], env: secretEnv('ADMIN', 'keys', 'admin') + secretEnv('API', 'keys', 'api') }));
  assert.ok(!ids(separate).some(i => i.startsWith('admin')));
  const unknown = fleet(yaml([server({ envFrom: 'all-keys' }), call]));
  assert.deepEqual(ids(unknown).filter(i => i.startsWith('admin')), ['admin-route-key-unknown']);
  assert.equal(unknown.blocking, 0);
  const unresolved = fleet(server({ args: ['--admin-api-key', '$(MISSING)'], envFrom: 'x' }));
  assert.equal(unresolved.servers[0].adminKey, 'unknown');
  const unresolvedNoEnvFrom = fleet(server({ args: ['--admin-api-key', '$(MISSING)'] }));
  assert.equal(unresolvedNoEnvFrom.servers[0].adminKey, 'set');
});

test('an API key and no admin key warns only where no caller already makes it an error', () => {
  const r = fleet(server({ args: ['--api-key', 'x'] }));
  assert.deepEqual(ids(r).filter(i => i !== 'cuda13-driver'), ['api-key-no-admin-key']);
  assert.equal(r.findings[0].severity, 'warning');
  const withCaller = fleet(yaml([server({ args: ['--api-key', 'x'] }), job('rl', 'curl http://s/pause_generation')]));
  assert.ok(!ids(withCaller).includes('api-key-no-admin-key'));
});

test('probes and lifecycle hooks on admin routes, with and without Authorization, and /flush_cache as info', () => {
  const extra = `        readinessProbe:
          httpGet: {path: /continue_generation, port: 30000}
        livenessProbe:
          httpGet:
            path: /start_profile
            port: 30000
            httpHeaders:
            - {name: Authorization, value: Bearer x}
        startupProbe:
          exec:
            command: ["sh", "-c", "curl -fsS -X POST localhost:30000/flush_cache"]
        lifecycle:
          preStop:
            exec:
              command: ["sh", "-c", "curl -X POST localhost:30000/pause_generation"]
          postStart:
            exec:
              command: ["sh", "-c", "curl -H 'Authorization: Bearer $SGLANG_ADMIN_API_KEY' -X POST localhost:30000/release_memory_occupation"]
`;
  const r = fleet(server({ extra, env: secretEnv('SGLANG_ADMIN_API_KEY', 'a', 'k') }));
  const hooks = r.findings.filter(f => f.id === 'hook-admin-route');
  assert.deepEqual(hooks.map(f => f.setting).sort(), ['lifecycle.preStop /pause_generation', 'readinessProbe /continue_generation']);
  assert.match(hooks.find(f => f.setting.startsWith('readiness')).advice, /exec probe/);
  assert.match(hooks.find(f => f.setting.startsWith('readiness')).message, /probe fails/);
  assert.match(hooks.find(f => f.setting.startsWith('lifecycle')).message, /hook does nothing/);
  assert.deepEqual(r.findings.filter(f => f.id === 'flush-cache-auth').map(f => f.severity), ['info']);
  assert.ok(!ids(r).includes('admin-route-no-key'), 'probes are not counted again as callers');
  // a sidecar's hook calling an admin route is a caller of the server
  const sidecar = `      - name: sidecar
        image: curl:1
        lifecycle:
          preStop:
            exec:
              command: ["curl", "-X", "POST", "localhost:30000/pause_generation"]
`;
  const s = fleet(server({ extra: sidecar }));
  assert.match(s.findings.find(f => f.id === 'admin-route-no-key').setting, /sidecar lifecycle.preStop/);
});

test('the gateway, sgl-router, data_parallel_rank, detection and versions', () => {
  const r = fleet(yaml([
    `kind: Deployment\nmetadata: {name: gw, namespace: rl}\nspec:\n  template:\n    spec:\n      containers:\n      - name: g\n        image: example/router:1\n        command: ["sgl-model-gateway", "--port", "8000"]`,
    `kind: Deployment\nmetadata: {name: rt, namespace: rl}\nspec:\n  template:\n    spec:\n      containers:\n      - name: r\n        image: lmsysorg/sgl-router:v0.1.0`,
    `kind: Deployment\nmetadata: {name: rt2, namespace: rl}\nspec:\n  template:\n    spec:\n      containers:\n      - name: r\n        image: lmsysorg/sglang:v1.0.0\n        command: ["python3", "-m", "sglang_router.launch_router"]`,
    `kind: ConfigMap\nmetadata: {name: client, namespace: rl}\ndata:\n  body.json: '{"data_parallel_rank": 1}'`,
    `kind: Pod\nmetadata: {name: cli}\nspec:\n  containers:\n  - name: s\n    image: python:3.12\n    command: ["sh", "-c", "pip install sglang && sglang serve --model-path m"]`,
  ]));
  assert.deepEqual(ids(r).filter(i => i !== 'cuda13-driver'), ['sgl-model-gateway-removed', 'data-parallel-rank']);
  assert.deepEqual(r.servers.map(s => s.component), ['f.yaml: Pod/cli/s']);
  assert.equal(r.servers[0].namespace, 'default');
  assert.equal(imageVersion('lmsysorg/sglang:v1.0.1-cu130'), '1.0.1');
  assert.equal(imageVersion('lmsysorg/sglang:latest'), null);
  assert.equal(imageVersion(''), null);
  const none = fleet('kind: ConfigMap\nmetadata: {name: x}\ndata: {a: b}');
  assert.equal(none.verdict, 'no_known_incompatibilities');
  assert.match(none.scope, /No SGLang server/);
});

test('inputs: kubectl Lists, JSON, a profile alongside, and errors', () => {
  const list = JSON.stringify({ kind: 'List', items: [{ kind: 'Deployment', metadata: { name: 'x' }, spec: { template: { spec: { containers: [{ name: 's', image: 'lmsysorg/sglang:v0.5.9', args: ['--show-time-cost'] }] } } } }] });
  const r = checkManifests([readManifests(list, 'l.json')], '1.0', { args: ['--disable-cuda-graph'] });
  assert.deepEqual(r.findings.filter(f => f.id === 'removed-flag').map(f => [f.component, f.flag]).sort(), [['l.json: Deployment/x/s', 'show-time-cost'], ['profile', 'disable-cuda-graph']]);
  assert.equal(r.findings.find(f => f.component === 'profile').from, 'args');
  assert.throws(() => readManifests('  ', 'e.yaml'), /empty/);
  assert.throws(() => readManifests('{bad', 'b.json'), /not valid JSON/);
  assert.throws(() => readManifests('a: [1,', 'b.yaml'), /not valid YAML/);
  assert.throws(() => readManifests('a: 1', 'n.yaml'), /no Kubernetes object/);
  assert.throws(() => checkManifests([], '1.0'), /nothing/);
  assert.throws(() => checkManifests([readManifests(list, 'l.json')], '2.0'), /target/);
});

test('CLI: --manifest, stdin once, --fail, and one of --profile or --manifest', () => {
  const cli = fileURLToPath(new URL('../tools/inference.mjs', import.meta.url));
  const ex = fileURLToPath(new URL('../examples/sglang-fleet.yaml', import.meta.url));
  const run = (args, input = '') => spawnSync(process.execPath, [cli, 'sglang-preflight', ...args], { input, encoding: 'utf8' });
  const j = run(['--manifest', ex, '--target', '1.0', '--json', '--fail']);
  assert.equal(j.status, 3, j.stderr);
  assert.equal(JSON.parse(j.stdout).blocking, 5);
  const t = run(['--manifest', '-', '--target', '1.0'], fs.readFileSync(ex, 'utf8'));
  assert.equal(t.status, 0, t.stderr);
  assert.match(t.stdout, /admin key: absent, 2 admin caller/);
  assert.match(t.stdout, /admin-route-no-key/);
  assert.equal(run(['--target', '1.0']).status, 2);
  assert.match(run(['--target', '1.0']).stderr, /--profile or --manifest/);
  assert.equal(run(['--manifest', ex]).status, 2);
  assert.equal(run(['--manifest', '-', '--profile', '-', '--target', '1.0']).status, 2);
  assert.equal(run(['--manifest', ex, '--target', '3']).status, 2);
});

test('the session radix cache: who closes sessions, and replicas without session-affine routing', () => {
  const withReplicas = (text, n) => text.replace('\nspec:\n', `\nspec:\n  replicas: ${n}\n`);
  const sess = ['--enable-session-radix-cache'];
  // one replica, nothing calls /close_session: only the close note
  let r = fleet(server({ args: sess }), '0.5');
  assert.deepEqual(ids(r).filter(x => x.startsWith('session-')), ['session-cache-close']);
  assert.equal(r.findings.find(f => f.id === 'session-cache-close').severity, 'info');
  // three replicas, a client Job in the namespace closes sessions, no router: only the routing note
  r = fleet(yaml([withReplicas(server({ args: sess }), 3), job('rl', 'curl -X POST http://srv:30000/close_session -d @s.json')]), '0.5');
  assert.deepEqual(ids(r).filter(x => x.startsWith('session-')), ['session-cache-replicas']);
  assert.match(r.findings.find(f => f.id === 'session-cache-replicas').message, /3 replicas/);
  // an sgl-router in the namespace and a closer in it: nothing to say
  const router = job('rl', 'python -m sglang_router.launch_router --worker-urls http://srv:30000', 'router');
  r = fleet(yaml([withReplicas(server({ args: sess }), 3), router, job('rl', 'curl http://srv:30000/close_session')]), '0.5');
  assert.deepEqual(ids(r).filter(x => x.startsWith('session-')), []);
  // a closer in another namespace that has its own server does not count; the flag off says nothing
  r = fleet(yaml([server({ args: sess }), server({ name: 'other', ns: 'b' }), job('b', 'curl http://other:30000/close_session')]), '0.5');
  assert.deepEqual(ids(r).filter(x => x.startsWith('session-')), ['session-cache-close']);
  assert.deepEqual(ids(fleet(withReplicas(server(), 4), '0.5')).filter(x => x.startsWith('session-')), []);
});
