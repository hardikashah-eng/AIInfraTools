import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { UsageError } from '../src/cli.mjs';
import { parseTarget, parseFrom, imageVersion, vcmp, requirement, readInstall, readInputs, readExport, readRules, preflight, overheadThresholds, keyPath, NOTES, NOTES_116, PRICE_KEYS } from '../src/litellm-preflight.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EX = f => path.join(ROOT, 'examples', f);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'litellm-preflight-'));
const write = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f; };
const cli = (args, input) => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'litellm-preflight', ...args], { encoding: 'utf8', input });
const merge = list => ({ workloads: list.flatMap(i => i.workloads), configs: list.flatMap(i => i.configs), installs: list.flatMap(i => i.installs), exports: list.flatMap(i => i.exports), rules: list.flatMap(i => i.rules) });
const run = (files, opts = {}) => preflight(merge(files.map(([name, text]) => readInputs(text, name))), { target: '1.114', ...opts });
const conf = (yaml, opts) => run([['config.yaml', yaml]], opts);
const ids = r => [...new Set(r.findings.map(f => f.id))].sort();
const find = (r, id) => r.findings.find(f => f.id === id);
const deploy = ({ image = 'ghcr.io/berriai/litellm:v1.113.0', args = '["--config", "/app/config.yaml"]', env = '', replicas = 2, name = 'litellm' } = {}) => `apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${name}
  namespace: gw
spec:
  replicas: ${replicas}
  template:
    spec:
      containers:
        - name: proxy
          image: ${image}
          args: ${args}
${env}`;
const DB = `          env:
            - name: DATABASE_URL
              valueFrom:
                secretKeyRef:
                  name: db
                  key: url
`;

test('versions: target, --from, LiteLLM image tags', () => {
  assert.deepEqual(parseTarget('1.114'), { version: '1.114', through: '1.114.0', candidate: false, beyond: false });
  assert.deepEqual(parseTarget('v1.114.2'), { version: '1.114.2', through: '1.114.0', candidate: false, beyond: false });
  assert.deepEqual(parseTarget('1.115.1'), { version: '1.115.1', through: '1.115.1', candidate: false, beyond: false });
  assert.deepEqual(parseTarget('1.116'), { version: '1.116', through: '1.116.0', candidate: true, beyond: false });
  assert.equal(parseTarget('1.117.0').beyond, true);
  for (const t of ['1.113.9', '0.9', 'latest', '', true, undefined, '1.114.0rc1', '1.115.0-dev.2']) assert.throws(() => parseTarget(t), UsageError, String(t));
  assert.equal(parseFrom(null), null); assert.equal(parseFrom('v1.113.2'), '1.113.2'); assert.equal(parseFrom('1.113.0-stable'), '1.113.0-stable');
  assert.throws(() => parseFrom('x'), UsageError); assert.throws(() => parseFrom(true), UsageError);
  assert.equal(vcmp('1.114', '1.114.0'), 0); assert.equal(vcmp('1.113.2', '1.114.0'), -1); assert.equal(vcmp('v1.114.0-stable', '1.114.0'), 0);
  assert.equal(imageVersion('ghcr.io/berriai/litellm:v1.113.2'), '1.113.2');
  assert.equal(imageVersion('ghcr.io/berriai/litellm-database:main-v1.113.0'), '1.113.0');
  assert.equal(imageVersion('docker.litellm.ai/berriai/litellm:1.114.0'), '1.114.0');
  assert.equal(imageVersion('ghcr.io/berriai/litellm-non_root:v1.113.1-stable'), '1.113.1');
  for (const i of ['ghcr.io/berriai/litellm:main-latest', 'ghcr.io/berriai/litellm:main-stable', 'ghcr.io/berriai/litellm', 'ghcr.io/berriai/litellm@sha256:abc', 'ghcr.io/acme/gateway:1.113.0', 'registry:5000/berriai/litellm', null, 7])
    assert.equal(imageVersion(i), null, String(i));
});

test('install files: requirements, pip and uv lines, continuations, quotes, extras and the proxy', () => {
  assert.deepEqual(requirement('litellm==1.113.2'), { spec: 'litellm==1.113.2', extras: [], op: '==', pin: '1.113.2' });
  assert.deepEqual(requirement('"litellm[proxy,extra_proxy]>=1.110"'), { spec: 'litellm[proxy,extra_proxy]>=1.110', extras: ['proxy', 'extra_proxy'], op: '>=', pin: null });
  assert.deepEqual(requirement('litellm'), { spec: 'litellm', extras: [], op: null, pin: null });
  for (const w of ['litellm-proxy-extras==0.4', 'litellm_enterprise', 'mylitellm==1', '--config']) assert.equal(requirement(w), null, w);
  const d = readInstall(fs.readFileSync(EX('litellm-Dockerfile'), 'utf8'), 'Dockerfile');
  assert.deepEqual(d.reqs.map(r => [r.spec, r.line]), [['litellm==1.113.2', 3]], 'a backslash continuation is one line, named where it starts');
  assert.equal(d.runsProxy, true, 'CMD ["litellm", "--config", …]');
  const r = readInstall('# pinned\nfastapi==0.115\nlitellm[proxy]==1.113.0  # the gateway\nprisma\n', 'requirements.txt');
  assert.deepEqual(r.reqs.map(x => [x.spec, x.extras, x.line]), [['litellm[proxy]==1.113.0', ['proxy'], 3]]);
  assert.equal(r.runsProxy, false);
  const u = readInstall("uv pip install 'litellm==1.113.0' boto3\nuv add litellm\npython -m litellm.proxy.proxy_cli --port 4000\n", 'install.sh');
  assert.deepEqual(u.reqs.map(x => x.spec), ['litellm==1.113.0', 'litellm']);
  assert.equal(u.runsProxy, true);
});

test('inputs: ConfigMaps, workloads, config files, install files, exports; what is refused', () => {
  const g = readInputs(fs.readFileSync(EX('litellm-gateway.yaml'), 'utf8'), EX('litellm-gateway.yaml'));
  assert.deepEqual(g.configs.map(c => c.file), ['litellm-config/config.yaml']);
  assert.deepEqual(g.workloads.map(w => [w.name, w.from, w.replicas, w.config, 'DATABASE_URL' in w.env, w.env.DATABASE_URL]), [['litellm/proxy', 'Deployment', 3, '/app/config.yaml', true, null]]);
  const cmd = readInputs(deploy({ image: 'python:3.13', args: '["sh", "-c", "pip install litellm[proxy] && litellm --config=/etc/l/config.yaml --port 4000"]' }), 'd.yaml');
  assert.equal(cmd.workloads[0].config, '/etc/l/config.yaml', 'a container on another image that runs litellm, through sh -c');
  assert.equal(readInputs(deploy({ image: 'vllm/vllm-openai:v0.35.0', args: '["serve", "m"]' }) + '\n---\nmodel_list: []\n', 'x.yaml').workloads.length, 0);
  assert.equal(readInputs('{"model_list": [], "general_settings": {"master_key": "os.environ/KEY"}}', 'c.json').configs.length, 1);
  assert.equal(readInputs('apiVersion: v1\nkind: List\nitems:\n  - ' + deploy().split('\n').join('\n    ').trimEnd() + '\n', 'list.yaml').workloads.length, 1);
  assert.equal(readInputs('\uFEFFlitellm==1.113.0\n', 'requirements.txt').installs.length, 1, 'a byte order mark is not text');
  assert.equal(readInputs('litellm --config /app/config.yaml --port 4000\n', 'cmd').installs[0].runsProxy, true, 'a bare command line runs the proxy');
  for (const [text, re] of [['', /empty/], ['{"model_list": [', /not valid JSON/], ['{"hello": 1}', /no LiteLLM proxy config/], ['fastapi==1\nuvicorn\n', /installs no litellm/], ['apiVersion: v1\nkind: Service\nmetadata:\n  name: s\n', /no LiteLLM/]])
    assert.throws(() => readInputs(text, 'f'), re, text);
  assert.equal(readExport([{ token: 'h1', models: [] }, { team_id: 't', team_alias: 't' }, { user_id: 'u', user_role: 'internal_user' }, { user_id: 'c' }, { nothing: 1 }], 'e').rows.map(r => r.kind).join(','), 'key,team,user,customer');
  assert.equal(readExport({ end_users: [{ user_id: 'c' }], data: [{ token: 'h' }] }, 'e').rows.map(r => r.kind).join(','), 'customer,key');
  assert.equal(readExport({ other: [] }, 'e'), null);
});

test('the example: v1.113.2 to v1.114 is blocked by the pip extra and /fal_ai routes', () => {
  const r = run([[EX('litellm-gateway.yaml'), fs.readFileSync(EX('litellm-gateway.yaml'), 'utf8')], ['litellm-Dockerfile', fs.readFileSync(EX('litellm-Dockerfile'), 'utf8')], ['litellm-keys.json', fs.readFileSync(EX('litellm-keys.json'), 'utf8')]]);
  assert.equal(r.kind, 'aiinfra.inference.litellm-preflight');
  assert.equal(r.verdict, 'blocked'); assert.equal(r.blocking, 2);
  assert.deepEqual(r.counts, { error: 2, warning: 10, info: 4 });
  assert.deepEqual(r.findings.filter(f => f.severity === 'error').map(f => f.id), ['proxy-extra', 'fal-passthrough-routes']);
  assert.equal(find(r, 'fal-passthrough-routes').setting, 'key compliance-reader', 'keys limited to other models, and keys whose team has the routes, are fine');
  assert.match(find(r, 'proxy-extra').advice, /litellm\[proxy\]==1\.114\.0/);
  assert.equal(find(r, 'alias-repriced').component, 'litellm/proxy (litellm-config/config.yaml)', 'a config is checked at the version of the workload that mounts it');
  assert.ok(r.findings.every(f => f.source.startsWith(NOTES) && /PR \d+/.test(f.source)));
  assert.deepEqual(r.components.map(c => c.kind), ['workload', 'config', 'install', 'export']);
  assert.deepEqual(r.components[3].rows, { key: 3, team: 2, user: 1, customer: 0 });
});

test('config rules: aliases, Claude effort and thinking, Azure, cache, spend, custom auth, pass-through, stdio MCP', () => {
  const r = conf(`model_list:
  - model_name: astra
    litellm_params:
      model: openai/gpt-astra-latest
  - model_name: haiku-latest
    litellm_params:
      model: anthropic/claude-haiku-latest
  - model_name: fable
    litellm_params:
      model: anthropic/claude-fable-5-2
  - model_name: mythos
    litellm_params:
      model: bedrock/anthropic.claude-mythos-5-2-v1
      drop_params: true
litellm_settings:
  cache: true
general_settings:
  use_spend_logs_ledger: true
  pass_through_endpoints:
    - path: /a
      auth: 1
    - path: /b
      auth: true
    - path: /c
      auth: false
    - path: /d
`);
  assert.deepEqual(ids(r), ['alias-repriced', 'claude-code-effort', 'exact-cache-per-caller', 'latest-alias-resolves', 'passthrough-auth-value', 'reasoning-none-thinks', 'spend-ledger-leader']);
  assert.match(find(r, 'alias-repriced').setting, /gpt-astra-latest/);
  assert.equal(find(r, 'latest-alias-resolves').setting, 'haiku-latest: anthropic/claude-haiku-latest', 'the repriced aliases have their own finding');
  assert.equal(find(r, 'reasoning-none-thinks').setting, 'fable: anthropic/claude-fable-5-2', 'a deployment with drop_params is fine');
  assert.equal(find(r, 'claude-code-effort').setting, 'haiku-latest, fable, mythos');
  assert.deepEqual(r.findings.filter(f => f.id === 'passthrough-auth-value').map(f => f.setting), ['general_settings.pass_through_endpoints[0] /a: auth: 1'], 'auth true was always a key; false and unset stay open');
  assert.equal(find(r, 'spend-ledger-leader').setting, 'general_settings.use_spend_logs_ledger: true');
  assert.equal(r.verdict, 'warnings');

  const quiet = conf(`model_list:
  - model_name: opus
    litellm_params:
      model: azure/claude-opus-5-5
  - model_name: plain
    litellm_params:
      model: openai/gpt-chat
litellm_settings:
  drop_params: true
  use_spend_logs_ledger: false
  cache: true
  cache_params:
    type: redis-semantic
general_settings:
  custom_auth: a.b
  custom_auth_run_common_checks: true
  custom_auth_enforce_key_models: false
mcp_servers:
  s:
    transport: stdio
    auth_type: true_passthrough
  h:
    transport: http
    auth_type: true_passthrough
`.replace('general_settings:\n', 'general_settings:\n  mcp_stdio_true_passthrough_key_sign_in: false\n'));
  assert.deepEqual(ids(quiet), ['claude-code-effort', 'spend-queues'], 'drop_params everywhere, a semantic cache, the opt-outs set');
  assert.equal(find(quiet, 'spend-queues').setting, 'litellm_settings.use_spend_logs_ledger: false');
  const exact = conf('litellm_settings:\n  cache: true\n  cache_params:\n    type: redis\n    exact_cache_scope: team\ngeneral_settings:\n  custom_auth: a.b\n  custom_auth_run_common_checks: "true"\nmcp_servers:\n  s:\n    transport: stdio\n    auth_type: true_passthrough\n');
  assert.deepEqual(ids(exact), ['custom-auth-key-models', 'spend-queues', 'stdio-mcp-key'], 'exact_cache_scope set: no cache finding');
  assert.equal(find(exact, 'spend-queues').setting, 'use_spend_logs_ledger: not set');
  assert.equal(conf('litellm_settings:\n  cache: false\n').findings.some(f => f.id === 'exact-cache-per-caller'), false);
});

test('install rules: an error when the proxy runs, a warning when only the SDK may use it, nothing with the extra', () => {
  const alone = run([['requirements.txt', 'litellm==1.113.0\n']]);
  assert.equal(find(alone, 'proxy-extra').severity, 'warning');
  assert.match(find(alone, 'proxy-extra').message, /runs no proxy/);
  assert.equal(run([['requirements.txt', 'litellm==1.113.0\n'], ['config.yaml', 'model_list: []\n']]).findings.find(f => f.id === 'proxy-extra').severity, 'error', 'a proxy config is in the same preflight');
  assert.equal(run([['requirements.txt', 'litellm[proxy]==1.113.0\n']]).findings.length, 0);
  assert.equal(find(run([['requirements.txt', 'litellm\n']]), 'proxy-extra').advice, 'Install litellm[proxy] (the Docker images already include it).', 'unpinned: no version in the advice');
  const done = run([['requirements.txt', 'litellm==1.114.0\n']]);
  assert.equal(done.findings.length, 0, 'already pinned at the target');
  assert.match(done.scope, /Already at or past 1\.114, nothing to check: requirements\.txt/);
});

test('export rules: alias limits, /fal_ai routes, per-user budgets and the license, /audit roles', () => {
  const cfg = ['config.yaml', 'model_list:\n  - model_name: img\n    litellm_params:\n      model: fal_ai/fal-ai/flux/dev\n'];
  const keys = JSON.stringify({
    keys: [
      { token: 'h1', key_alias: 'all-models' },
      { token: 'h2', key_alias: 'img-own', models: ['img'], allowed_passthrough_routes: ['/fal_ai'] },
      { token: 'h3', key_alias: 'img-team', team_id: 't1', models: ['img'] },
      { token: 'h4', key_alias: 'chat', models: ['chat'], model_rpm_limit: { 'chat-latest': 10 } },
      { token: 'h5', key_alias: 'auditor', user_role: 'proxy_admin_viewer', allowed_routes: ['/audit'], models: ['chat'] },
      { token: 'h6', key_alias: 'meta-routes', models: ['img'], metadata: { allowed_passthrough_routes: '/fal_ai' } },
    ],
    teams: [{ team_id: 't1', team_alias: 'imaging', models: ['img'], allowed_passthrough_routes: ['/fal_ai'] }],
    customers: [{ user_id: 'cust-9', model_max_budget: { img: { budget_limit: 5 } } }],
  });
  const r = run([cfg, ['keys.json', keys]]);
  assert.equal(find(r, 'fal-passthrough-routes').setting, 'key all-models');
  assert.equal(find(r, 'latest-alias-limits').setting, 'key chat: chat-latest');
  assert.equal(find(r, 'model-max-budget-license').setting, 'customer cust-9');
  assert.equal(r.findings.some(f => f.id === 'audit-admin-only'), false, 'a proxy_admin_viewer may read /audit');
  const licensed = run([cfg, ['keys.json', keys], ['d.yaml', deploy({ env: '          env:\n            - name: LITELLM_LICENSE\n              valueFrom:\n                secretKeyRef:\n                  name: l\n                  key: k\n' })]]);
  assert.equal(licensed.findings.some(f => f.id === 'model-max-budget-license'), false, 'a licensed proxy');
  const noFal = run([['keys.json', keys]]);
  assert.equal(noFal.findings.some(f => f.id === 'fal-passthrough-routes'), false, 'no config that serves fal');
  const pt = run([['config.yaml', 'general_settings:\n  pass_through_endpoints:\n    - path: /fal_ai/flux\n      target: https://fal.example\n'], ['keys.json', keys]]);
  assert.equal(find(pt, 'fal-passthrough-routes').setting, 'key all-models, key chat, key auditor', 'with a /fal_ai pass-through any key without routes (its own or its team\'s) can reach it');
  assert.match(run([['k.json', '[{"token": "h", "key_alias": "x", "allowed_routes": ["/audit/logs"], "user_role": "internal_user"}]']]).findings[0].id, /audit-admin-only/);
});

test('workloads: the database pool, the daily team spend migration, and versions that gate the checks', () => {
  const r = run([['d.yaml', deploy({ env: DB, replicas: 4 }) + '---\n' + deploy({ name: 'edge', image: 'ghcr.io/berriai/litellm:main-stable', args: '["--port", "4000"]', replicas: 1 })]]);
  assert.deepEqual(r.findings.map(f => [f.id, f.component]), [['db-pool-fail-fast', 'litellm/proxy'], ['daily-team-spend-migration', 'litellm/proxy']]);
  assert.equal(find(r, 'daily-team-spend-migration').setting, '1 proxy workload with a database, 4 replicas');
  assert.equal(r.verdict, 'no_known_incompatibilities');
  assert.deepEqual(r.components.map(c => c.version), [{ current: '1.113.0', source: 'image' }, { current: null, source: null }]);
  const upgraded = run([['d.yaml', deploy({ env: DB, image: 'ghcr.io/berriai/litellm-database:v1.114.0' })], ['config.yaml', 'model_list:\n  - model_name: s\n    litellm_params:\n      model: openai/gpt-sol-latest\n']]);
  assert.equal(upgraded.findings.length, 0, 'a workload already on 1.114, and the config it mounts, have nothing to check');
  assert.match(upgraded.scope, /Already at or past 1\.114, nothing to check: litellm\/proxy/);
  const flag = run([['d.yaml', deploy({ env: DB })], ['config.yaml', 'model_list: []\n']], { from: '1.113.2' });
  assert.deepEqual(flag.components[0].version, { current: '1.113.2', source: 'flag' });
  assert.match(run([['d.yaml', deploy({ args: '["--config", "/etc/other.yaml"]' })]]).scope, /not given as a --profile \(not checked\): litellm\/proxy \(\/etc\/other\.yaml\)/);
  assert.match(run([['requirements.txt', 'litellm\n']], { target: '1.115' }).scope, /v1\.115 stable release coverage is partial/);
  assert.doesNotMatch(run([['requirements.txt', 'litellm\n']], { target: '1.114' }).scope, /1\.115/);
  assert.match(run([['requirements.txt', 'litellm\n']], { target: '1.117' }).scope, /Changes after 1\.116 are not checked/);
  const two = run([['a.yaml', deploy()], ['b.yaml', deploy()]]);
  assert.deepEqual(two.components.map(c => c.name), ['litellm/proxy', 'litellm/proxy#2']);
  assert.throws(() => run([['r.txt', 'litellm\n']], { from: '1.114.0' }), /not older than/);
  assert.throws(() => preflight({}, { target: '1.114' }), /nothing to check/);
  assert.throws(() => run([['r.txt', 'litellm\n']], { target: '1.113' }), /1\.114 or later/);
});

test('CLI: text, --json, --fail, stdin, usage errors', () => {
  const ex = [EX('litellm-gateway.yaml'), EX('litellm-Dockerfile'), EX('litellm-keys.json')].flatMap(f => ['--profile', f]);
  const text = cli([...ex, '--target', '1.114']);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /^LiteLLM 1\.114 preflight: blocked \(2 blocking, 10 warnings, 4 info\) across 4 components/);
  assert.match(text.stdout, /error {3}proxy-extra {2}litellm-Dockerfile {2}line 3: litellm==1\.113\.2/);
  assert.match(text.stdout, /3 keys, 2 teams, 1 user/);
  const json = JSON.parse(cli([...ex, '--target', '1.114', '--json']).stdout);
  assert.equal(json.blocking, 2);
  assert.equal(cli([...ex, '--target', '1.114', '--fail']).status, 3);
  assert.equal(cli(['--profile', write('ok.txt', 'litellm[proxy]==1.113.0\n'), '--target', '1.114', '--fail']).status, 0);
  const stdin = cli(['--profile', '-', '--target', '1.114', '--json'], 'model_list:\n  - model_name: s\n    litellm_params:\n      model: openai/gpt-sol-latest\n');
  assert.equal(JSON.parse(stdin.stdout).findings[0].id, 'alias-repriced');
  for (const [args, re] of [[['--target', '1.114'], /profile/], [['--profile', EX('litellm-Dockerfile')], /target/], [['--profile', '-', '--profile', '-', '--target', '1.114'], /stdin/],
    [['--profile', EX('litellm-Dockerfile'), '--target', '1.114', '--from'], /--from takes/], [['--profile', EX('litellm-Dockerfile'), '--target', '1.12'], /1\.114 or later/],
    [['--profile', write('bad.json', '{"x": 1}'), '--target', '1.114'], /no LiteLLM/]]) {
    const r = cli(args);
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, re);
  }
});

// ---- v1.116.0-rc.1 ---------------------------------------------------------------------------------------------------
const t116 = { target: '1.116' };
const priced = (params, extra = '') => `model_list:\n  - model_name: m\n    litellm_params:\n      model: hosted_vllm/q\n${params}${extra}`;

test('1.116 custom price: provider cost billed unless the override is on', () => {
  const r = conf(priced('      input_cost_per_token: 0.000001\n      output_cost_per_token: 0.000002\n'), t116);
  const f = find(r, 'custom-price-provider-cost');
  assert.equal(f.severity, 'warning'); assert.equal(f.setting, 'm'); assert.equal(f.since, '1.116.0'); assert.equal(f.candidate, true); assert.equal(f.kind, 'changed');
  assert.equal(f.source, `${NOTES_116} (PR 59332)`);
  assert.equal(r.candidate, true);
  for (const on of ['true', '"true"', '1']) {
    const ok = conf(priced('      input_cost_per_token: 0.000001\n      output_cost_per_token: 0.000002\n', `litellm_settings:\n  custom_pricing_overrides_provider_returned_cost: ${on}\n`), t116);
    assert.equal(ok.findings.some(x => x.id === 'custom-price-provider-cost'), false, on);
  }
  const off = conf(priced('      input_cost_per_token: 0.000001\n', 'litellm_settings:\n  custom_pricing_overrides_provider_returned_cost: false\n'), t116);
  assert.match(find(off, 'custom-price-provider-cost').setting, /custom_pricing_overrides_provider_returned_cost: false/);
  // prices in model_info count; a deployment with no price is not custom-priced
  const mi = conf('model_list:\n  - model_name: a\n    litellm_params:\n      model: openai/x\n    model_info:\n      output_cost_per_token: 0.00001\n  - model_name: b\n    litellm_params:\n      model: openai/y\n', t116);
  assert.equal(find(mi, 'custom-price-provider-cost').setting, 'a');
  assert.equal(conf('model_list:\n  - model_name: b\n    litellm_params:\n      model: openai/y\n', t116).findings.filter(x => x.since === '1.116.0').length, 0);
});

test('1.116 partial custom price: unset rates (not 0) bill at cost-map rates', () => {
  const core = conf(priced('      input_cost_per_token: 0.000001\n'), t116);
  const f = core.findings.filter(x => x.id === 'partial-custom-price');
  assert.deepEqual(f.map(x => [x.severity, x.setting]), [['warning', 'm: unset output_cost_per_token, cache_read_input_token_cost, cache_creation_input_token_cost']]);
  const cache = conf(priced('      input_cost_per_token: 0.000001\n      output_cost_per_token: 0\n'), t116);
  assert.deepEqual(cache.findings.filter(x => x.id === 'partial-custom-price').map(x => x.severity), ['info'], 'an explicit 0 is a rate, not unset');
  const all = conf(priced(PRICE_KEYS.map(k => `      ${k}: 0\n`).join('')), t116);
  assert.equal(all.findings.some(x => x.id === 'partial-custom-price'), false, 'every rate set');
  const nulls = conf(priced('      input_cost_per_token: 0.000001\n      output_cost_per_token: null\n'), t116);
  assert.equal(find(nulls, 'partial-custom-price').severity, 'warning', 'null is unset');
});

test('1.116 nested model_info, base_model, mode: evaluation, supabase, MCP hub whitelist, prometheus', () => {
  const nested = conf('model_list:\n  - model_name: n\n    litellm_params:\n      model: openai/x\n      model_info:\n        input_cost_per_token: 0\n  - model_name: k\n    litellm_params:\n      model: openai/y\n      model_info:\n        id: k1\n', t116);
  const n = find(nested, 'model-info-nested');
  assert.equal(n.severity, 'warning'); assert.equal(n.setting, 'n: litellm_params.model_info, k: litellm_params.model_info'); assert.match(n.message, /custom pricing in it is lost \(n\)/);
  assert.equal(nested.findings.some(x => x.id === 'custom-price-provider-cost'), false, 'nested prices are ignored, so not a custom price');
  assert.equal(find(conf('model_list:\n  - model_name: k\n    litellm_params:\n      model: openai/y\n      model_info:\n        id: k1\n', t116), 'model-info-nested').severity, 'info');
  const base = conf('model_list:\n  - model_name: az\n    litellm_params:\n      model: azure/d\n    model_info:\n      base_model: azure/gpt-chat\n  - model_name: lp\n    litellm_params:\n      model: azure/e\n      base_model: azure/gpt-mini\n', t116);
  assert.equal(find(base, 'base-model-usage-total').setting, 'az: base_model azure/gpt-chat, lp: base_model azure/gpt-mini');
  const ev = conf('model_list:\n  - model_name: d\n    litellm_params:\n      model: openai/x\n    model_info:\n      mode: Evaluation\n  - model_name: c\n    litellm_params:\n      model: openai/y\n    model_info:\n      mode: decisions\n', t116);
  assert.equal(find(ev, 'mode-evaluation-removed').setting, 'd: model_info.mode: evaluation'); assert.equal(find(ev, 'mode-evaluation-removed').kind, 'removed');
  const cb = conf('litellm_settings:\n  callbacks: prometheus\n  success_callback: ["langsmith", "Supabase"]\n  failure_callback: ["supabase"]\n', t116);
  assert.equal(find(cb, 'supabase-logging-removed').setting, 'litellm_settings.success_callback: supabase, litellm_settings.failure_callback: supabase');
  assert.equal(find(cb, 'prometheus-fixes').severity, 'info'); assert.equal(find(cb, 'prometheus-fixes').setting, 'litellm_settings.callbacks: prometheus');
  const hub = conf('general_settings:\n  mcp_hub:\n    public_mcp_hub_strict_whitelist: true\n', t116);
  assert.equal(find(hub, 'mcp-hub-strict-whitelist-removed').setting, 'general_settings.mcp_hub.public_mcp_hub_strict_whitelist');
  assert.equal(keyPath({ a: [{ b: 1 }, { x: 2 }] }, 'x'), 'a[1].x'); assert.equal(keyPath({ a: 1 }, 'x'), null);
});

test('1.116 LangSmith sampling and overhead-latency alert thresholds', () => {
  const env = v => `          env:\n            - name: LANGSMITH_SAMPLING_RATE\n              value: "${v}"\n`;
  const r = run([['d.yaml', deploy({ image: 'ghcr.io/berriai/litellm:v1.115.1', env: env('0.25') })]], t116);
  assert.equal(find(r, 'langsmith-sampling').setting, 'env LANGSMITH_SAMPLING_RATE=0.25'); assert.match(find(r, 'langsmith-sampling').message, /about 25% /);
  for (const v of ['1', '0', 'x', '']) assert.equal(run([['d.yaml', deploy({ image: 'ghcr.io/berriai/litellm:v1.115.1', env: env(v) })]], t116).findings.some(x => x.id === 'langsmith-sampling'), false, v);
  assert.deepEqual(overheadThresholds('histogram_quantile(0.99, sum by (le) (rate(litellm_overhead_latency_metric_bucket[5m]))) > 50'), [50]);
  assert.deepEqual(overheadThresholds('histogram_quantile(0.99, rate(litellm_overhead_latency_metric_bucket[5m])) > 0.05'), []);
  assert.deepEqual(overheadThresholds('sum(rate(litellm_overhead_latency_metric_count[5m])) > 10'), [], 'a request rate, not a latency');
  assert.deepEqual(overheadThresholds('histogram_quantile(0.99, rate(litellm_overhead_latency_metric_bucket[5m])) * 1000 > 50'), [], 'converted to ms in the query');
  assert.deepEqual(overheadThresholds('rate(litellm_overhead_latency_metric_sum[5m]) / rate(litellm_overhead_latency_metric_count[5m]) >= 2'), [2]);
  assert.deepEqual(overheadThresholds('litellm_request_total_latency_metric > 50'), [], 'another metric');
  const file = 'groups:\n  - name: gw\n    rules:\n      - alert: Slow\n        expr: litellm_overhead_latency_metric_sum > 100\n      - record: x\n        expr: litellm_overhead_latency_metric_sum\n';
  const rf = run([['rules.yaml', file]], t116);
  assert.equal(find(rf, 'overhead-latency-units').setting, 'Slow: 100'); assert.equal(find(rf, 'overhead-latency-units').component, 'rules.yaml');
  assert.deepEqual(rf.components, [{ name: 'rules.yaml', kind: 'rules', rules: 2 }]);
  assert.deepEqual(readRules([{ name: 'g', rules: [{ alert: 'A', expr: 'up == 0' }, { record: 'r' }, 'x'] }], 'f').rules, [{ group: 'g', name: 'A', alert: true, expr: 'up == 0' }]);
  assert.equal(run([['rules.yaml', file]], { target: '1.114' }).findings.length, 0, 'rules are checked from 1.116');
});

test('1.116 findings fire only when the upgrade crosses 1.116; 1.114 findings only when it crosses 1.114', () => {
  const cfg = priced('      input_cost_per_token: 0.000001\n      model: openai/gpt-sol-latest\n'.replace('      model: openai/gpt-sol-latest\n', ''));
  const old = run([['config.yaml', cfg]], { target: '1.114' });
  assert.equal(old.findings.some(x => x.since === '1.116.0'), false, 'target 1.114');
  assert.equal(old.candidate, false);
  const from115 = run([['config.yaml', 'model_list:\n  - model_name: s\n    litellm_params:\n      model: openai/gpt-sol-latest\n      input_cost_per_token: 0.000001\n']], { target: '1.116', from: '1.115.1' });
  assert.deepEqual(ids(from115), ['custom-price-provider-cost', 'partial-custom-price'], 'no 1.114 findings from 1.115.1');
  assert.ok(from115.findings.every(x => x.candidate === true));
  const from113 = run([['config.yaml', 'model_list:\n  - model_name: s\n    litellm_params:\n      model: openai/gpt-sol-latest\n      input_cost_per_token: 0.000001\n']], { target: '1.116', from: '1.113.0' });
  assert.ok(ids(from113).includes('alias-repriced') && ids(from113).includes('custom-price-provider-cost'));
  assert.equal(find(from113, 'alias-repriced').candidate, false);
  const on116 = run([['d.yaml', deploy({ image: 'ghcr.io/berriai/litellm:v1.116.0-rc.1', env: '          env:\n            - name: LANGSMITH_SAMPLING_RATE\n              value: "0.5"\n' })]], t116);
  assert.equal(on116.findings.length, 0, 'already on the release candidate');
  assert.equal(on116.verdict, 'no_known_incompatibilities');
});

test('1.116 CLI: the example, text marks release-candidate findings, --fail ignores warnings', () => {
  const r = cli(['--profile', EX('litellm-116-pricing.yaml'), '--target', '1.116', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.deepEqual(j.counts, { error: 0, warning: 7, info: 3 });
  assert.deepEqual(ids(j), ['base-model-usage-total', 'custom-price-provider-cost', 'langsmith-sampling', 'mode-evaluation-removed', 'model-info-nested', 'overhead-latency-units', 'partial-custom-price', 'prometheus-fixes', 'supabase-logging-removed']);
  assert.equal(find(j, 'overhead-latency-units').setting, 'LiteLLMOverheadHigh: 50');
  const t = cli(['--profile', EX('litellm-116-pricing.yaml'), '--target', '1.116', '--fail']);
  assert.equal(t.status, 0);
  assert.match(t.stdout, /custom-price-provider-cost .*\(changed in 1\.116\.0, release candidate\)/);
  assert.match(t.stdout, /3 rules/);
  assert.match(t.stdout, /v1\.115 stable release coverage is partial/);
});

test('stable release coverage is distinct from candidate-only coverage', () => {
  const input = 'general_settings:\n  prompt_cache_alerts: true\n';
  const stable = conf(input, { from: '1.114.0', target: '1.115.1' });
  assert.deepEqual(stable.releaseCoverage.map(x => [x.version, x.status, x.candidate]), [
    ['1.115.0', 'partial', false], ['1.115.1', 'uncovered', false],
  ]);
  assert.equal(find(stable, 'prompt-cache-alert-opt-in').candidate, false);
  const rc = conf(input, { from: '1.115.1', target: '1.116.0' });
  assert.deepEqual(rc.releaseCoverage.map(x => [x.version, x.candidate]), [['1.116.0', true]]);
  assert.equal(find(rc, 'prompt-cache-alert-opt-in'), undefined);
});
