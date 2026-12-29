import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { toYaml } from '../src/cli.mjs';
import { readAgentRouter, flatten, globOfRegex, ruleModels, translate, auditAgentRouter } from '../src/agent-router.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EX = p => path.join(ROOT, 'examples', p);
const cli = args => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'residency', ...args], { encoding: 'utf8', cwd: ROOT });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'res-ar-'));
const write = (name, body) => { const f = path.join(tmp, name); fs.writeFileSync(f, typeof body === 'string' ? body : JSON.stringify(body)); return f; };

// resources, as kubectl returns them
const AG = 'aigateway.envoyproxy.io/v1beta1', EG = 'gateway.envoyproxy.io/v1alpha1';
const meta = (name, namespace = 'gw') => ({ name, namespace });
const route = (name, rules, ns) => ({ apiVersion: AG, kind: 'AIGatewayRoute', metadata: meta(name, ns), spec: { parentRefs: [{ name: 'gw', kind: 'Gateway' }], rules } });
const model = (value, type = 'Exact') => ({ headers: [{ type, name: 'x-ai-eg-model', value }] });
const rule = (models, backendRefs) => ({ matches: models === null ? undefined : [].concat(models).map(m => (typeof m === 'string' ? model(m) : m)), backendRefs });
const asb = (name, schema, backend = name, extra = {}) => ({ apiVersion: AG, kind: 'AIServiceBackend', metadata: meta(name), spec: Object.assign({ schema: { name: schema }, backendRef: backend == null ? undefined : { name: backend, kind: 'Backend', group: 'gateway.envoyproxy.io' } }, extra) });
const bsp = (name, target, creds) => ({ apiVersion: AG, kind: 'BackendSecurityPolicy', metadata: meta(name), spec: Object.assign({ targetRefs: [{ group: 'aigateway.envoyproxy.io', kind: 'AIServiceBackend', name: target }] }, creds) });
const backend = (name, ...hosts) => ({ apiVersion: EG, kind: 'Backend', metadata: meta(name), spec: { endpoints: hosts.map(h => (/^\d/.test(h) ? { ip: { address: h, port: 443 } } : { fqdn: { hostname: h, port: 443 } })) } });
const POLICY = {
  classes: { eu: { allowed: ['eu-*', 'europe-*', 'swedencentral', 'fra-dc1'], groups: ['eu-*'] } },
  regions: { hosts: { 'bedrock-runtime.eu-central-1.amazonaws.com': 'eu-central-1', 'bedrock-runtime.us-east-1.amazonaws.com': 'us-east-1', 'europe-west4-aiplatform.googleapis.com': 'europe-west4', 'eu-swc.openai.azure.com': 'swedencentral', '10.20.*': 'fra-dc1', '10.30.*': 'us-east-1' }, providers: { bedrock: 'us-west-2' }, pools: { 'llm/*-fra': 'fra-dc1' } },
};
const row = (a, backendName, group) => a.rows.find(r => r.deployment === backendName && (!group || r.group === group));

test('reading: multi-document YAML, a kubectl List in JSON or YAML; a LiteLLM config is not Agent Router', () => {
  const docs = readAgentRouter(fs.readFileSync(EX('residency-agent-router.yaml'), 'utf8'), 'x.yaml');
  assert.equal(docs.filter(d => d.kind === 'AIGatewayRoute').length, 2);
  assert.equal(docs.filter(d => d.kind === 'Backend').length, 5);
  const list = { apiVersion: 'v1', kind: 'List', items: docs };
  assert.equal(readAgentRouter(JSON.stringify(list), 'live.json').length, docs.length);
  assert.equal(readAgentRouter(JSON.stringify({ kind: 'AIGatewayRouteList', items: docs.slice(0, 2) })).length, 2, 'kubectl get aigatewayroutes -o json');
  assert.equal(readAgentRouter('apiVersion: v1\nkind: List\nitems:\n  - apiVersion: aigateway.envoyproxy.io/v1beta1\n    kind: AIGatewayRoute\n    metadata: {name: r}\n    spec: {rules: []}\n').length, 1);
  assert.equal(readAgentRouter(fs.readFileSync(EX('residency-litellm.yaml'), 'utf8')), null);
  assert.equal(readAgentRouter('# routed by aigateway.envoyproxy.io/v1beta1 one day\nmodel_list: []\n'), null, 'a mention in a comment is not Agent Router');
  assert.throws(() => readAgentRouter('apiVersion: aigateway.envoyproxy.io/v1beta1\nkind: [oops\n'), /not valid YAML or JSON/);
  assert.deepEqual(flatten([{ kind: 'List', items: [{ a: 1 }, [{ b: 2 }]] }, null, 'x']), [{ a: 1 }, { b: 2 }]);
});

test('rules: the model header, a catch-all without one, regexes read as patterns', () => {
  assert.deepEqual(ruleModels(rule(['a', 'b', 'a'], [])).map(m => m.name), ['a', 'b']);
  assert.deepEqual(ruleModels(rule(null, [])), [{ name: '*', how: 'catch-all' }]);
  assert.deepEqual(ruleModels({ matches: [{ headers: [{ name: 'x-tenant', value: 't1' }] }] }), [{ name: '*', how: 'catch-all' }], 'a rule matching other headers only serves any model');
  assert.equal(ruleModels({ matches: [{ headers: [{ name: 'X-AI-EG-Model', value: 'm' }] }] })[0].name, 'm', 'header names are case-insensitive, the type defaults to Exact');
  assert.equal(globOfRegex('^eu-.*$'), 'eu-*');
  assert.equal(globOfRegex('gpt-4\\.1'), 'gpt-4.1');
  assert.equal(globOfRegex('(llama|qwen)-.+'), '*', 'alternation is a catch-all');
  assert.equal(ruleModels(rule([model('eu-.*', 'RegularExpression')], []))[0].how, 'regex');
});

test('priority fallback that leaves the region, weights, overrides; region by credentials before host', () => {
  const a = auditAgentRouter([
    route('r', [rule('eu-chat', [{ name: 'bedrock-fra', weight: 3, modelNameOverride: 'eu.llama' }, { name: 'vertex', weight: 1 }, { name: 'bedrock-us', priority: 1, modelNameOverride: 'us.llama' }])]),
    asb('bedrock-fra', 'AWSBedrock'), asb('vertex', 'GCPVertexAI'), asb('bedrock-us', 'AWSBedrock'),
    bsp('aws-fra', 'bedrock-fra', { type: 'AWSCredentials', awsCredentials: { region: 'eu-central-1' } }),
    bsp('gcp', 'vertex', { type: 'GCPCredentials', gcpCredentials: { projectName: 'p1', region: 'europe-west4' } }),
    bsp('aws-us', 'bedrock-us', { type: 'AWSCredentials', awsCredentials: { region: 'us-east-1' } }),
    backend('bedrock-fra', 'bedrock-runtime.eu-central-1.amazonaws.com'), backend('vertex', 'europe-west4-aiplatform.googleapis.com'), backend('bedrock-us', 'bedrock-runtime.us-east-1.amazonaws.com'),
  ], POLICY);
  assert.equal(a.gateway, 'agent-router');
  assert.deepEqual(a.counts, { ok: 2, violation: 1, unknown: 0, missing: 0 });
  const fra = row(a, 'bedrock-fra'), us = row(a, 'bedrock-us'), v = row(a, 'vertex');
  assert.deepEqual([fra.share, v.share, us.share], [0.75, 0.25, 1], 'weights share within a priority');
  assert.equal(fra.weight, 3);
  assert.equal(fra.model, 'eu.llama'); assert.equal(fra.modelNameOverride, 'eu.llama');
  assert.equal(v.model, 'eu-chat', 'no override: the requested model goes upstream');
  assert.equal(fra.regionSource, 'BackendSecurityPolicy aws-fra awsCredentials.region');
  assert.equal(v.regionSource, 'BackendSecurityPolicy gcp gcpCredentials.region (project p1)');
  assert.deepEqual(us.path, ['eu-chat', 'priority 1 fallback']);
  assert.equal(us.verdict, 'violation'); assert.equal(us.priority, 1);
  assert.match(us.fix, /Remove the priority 1 backendRef bedrock-us from AIGatewayRoute gw\/r rule 1/);
  assert.deepEqual(a.findings, []);
});

test('no BackendSecurityPolicy: the Backend host against the policy; a credentials region that disagrees with the host', () => {
  const a = auditAgentRouter([
    route('r', [rule('eu-a', [{ name: 'azure' }]), rule('eu-b', [{ name: 'vllm' }]), rule('eu-c', [{ name: 'odd' }]), rule('eu-d', [{ name: 'nowhere' }])]),
    asb('azure', 'AzureOpenAI'), asb('vllm', 'OpenAI'), asb('odd', 'AWSBedrock'), asb('nowhere', 'OpenAI'),
    bsp('az', 'azure', { type: 'AzureCredentials', azureCredentials: { clientID: 'c', tenantID: 't' } }),
    bsp('aws-odd', 'odd', { type: 'AWSCredentials', awsCredentials: { region: 'eu-central-1' } }),
    backend('azure', 'eu-swc.openai.azure.com'), backend('vllm', '10.20.0.7'), backend('odd', 'bedrock-runtime.us-east-1.amazonaws.com'), backend('nowhere', 'vllm.example.net'),
  ], POLICY);
  assert.equal(row(a, 'azure').region, 'swedencentral');
  assert.equal(row(a, 'azure').regionSource, 'Backend azure fqdn eu-swc.openai.azure.com', 'Azure credentials carry no region: the host decides');
  assert.equal(row(a, 'vllm').regionSource, 'Backend vllm ip 10.20.0.7');
  assert.equal(row(a, 'odd').region, 'eu-central-1', 'the credentials region wins, as a LiteLLM region parameter does');
  assert.ok(a.findings.some(f => f.kind === 'region-mismatch' && /eu-central-1 but Backend odd fqdn bedrock-runtime.us-east-1.amazonaws.com is in us-east-1/.test(f.message)));
  const u = row(a, 'nowhere');
  assert.equal(u.verdict, 'unknown');
  assert.match(u.why, /region unknown \(Backend nowhere fqdn vllm.example.net \(no host pattern matches\)\)/);
  assert.match(u.fix, /regions.hosts/);
  assert.equal(row(a, 'vllm').model, 'eu-b');
});

test('a Backend with endpoints in two regions is two places; no Backends in the input falls back to provider defaults', () => {
  const a = auditAgentRouter([route('r', [rule('eu-x', [{ name: 'split' }])]), asb('split', 'OpenAI'), backend('split', '10.20.0.1', '10.30.0.1')], POLICY);
  assert.deepEqual(a.rows.map(r => `${r.deployment}:${r.verdict}`), ['split [10.20.0.1]:ok', 'split [10.30.0.1]:violation']);
  const b = auditAgentRouter([route('r', [rule('eu-x', [{ name: 'bed' }, { name: 'oa' }])]), asb('bed', 'AWSBedrock'), asb('oa', 'OpenAI')], POLICY);
  assert.equal(row(b, 'bed').region, 'us-west-2');
  assert.equal(row(b, 'bed').regionSource, 'schema AWSBedrock: regions.providers.bedrock');
  assert.equal(row(b, 'oa').verdict, 'unknown');
  assert.ok(b.findings.some(f => f.kind === 'no-backends'), 'said once that endpoints were not checked');
  assert.equal(b.counts.missing, 0, 'Backends left out of the input are not dangling');
});

test('the catch-all rule serves models no rule names; an exact rule wins over it', () => {
  const a = auditAgentRouter([
    route('named', [rule('eu-chat', [{ name: 'fra' }])]),
    route('default', [rule(null, [{ name: 'us' }, { name: 'fra', priority: 1 }])]),
    asb('fra', 'OpenAI'), asb('us', 'OpenAI'), backend('fra', '10.20.0.1'), backend('us', '10.30.0.1'),
  ], { classes: { eu: { allowed: ['fra-dc1'], groups: ['eu-chat', 'eu-other'] } }, regions: POLICY.regions });
  assert.deepEqual(a.rows.filter(r => r.group === 'eu-chat').map(r => r.deployment), ['fra'], 'the catch-all does not reach a named model');
  const other = a.rows.filter(r => r.group === 'eu-other');
  assert.deepEqual(other.map(r => [r.deployment, r.verdict, r.path.join(' | ')]), [
    ['us', 'violation', 'eu-other | catch-all rule (gw/default rule 1)'],
    ['fra', 'ok', 'eu-other | catch-all rule (gw/default rule 1) | priority 1 fallback'],
  ]);
  assert.match(row(a, 'us', 'eu-other').fix, /catch-all rule/);
  assert.equal(row(a, 'us', 'eu-other').model, null, 'the catch-all sends the requested name, whatever it is');
});

test('a regex rule; a model in two rules; no rule and no catch-all for a class model', () => {
  const a = auditAgentRouter([
    route('r', [rule([model('eu-.*', 'RegularExpression')], [{ name: 'fra' }]), rule('eu-dup', [{ name: 'fra' }])]),
    route('s', [rule('eu-dup', [{ name: 'us' }])]),
    asb('fra', 'OpenAI'), asb('us', 'OpenAI'), backend('fra', '10.20.0.1'), backend('us', '10.30.0.1'),
  ], { classes: { eu: { allowed: ['fra-dc1'], groups: ['eu-dup', 'eu-thing', 'other'] } }, regions: POLICY.regions });
  assert.deepEqual(row(a, 'fra', 'eu-thing').path, ['eu-thing', 'model regex eu-.* (gw/r rule 1)']);
  assert.ok(a.findings.some(f => f.kind === 'regex-approximated' && /read as the pattern eu-\*/.test(f.message)));
  assert.deepEqual(a.rows.filter(r => r.group === 'eu-dup').map(r => `${r.deployment}:${r.verdict}`).sort(), ['fra:ok', 'us:violation'], 'both rules are counted');
  assert.ok(a.findings.some(f => f.kind === 'duplicate-model'));
  const none = a.rows.find(r => r.group === 'other');
  assert.equal(none.verdict, 'missing');
  assert.match(none.why, /no rule matches x-ai-eg-model: other/);
});

test('dangling refs are findings and missing rows, not crashes', () => {
  const a = auditAgentRouter([
    route('r', [rule('eu-x', [{ name: 'gone' }, { name: 'nobackend', priority: 1 }, { name: 'ok' }, { name: 'svc' }, {}])]),
    asb('nobackend', 'AWSBedrock', 'deleted'), asb('ok', 'OpenAI'), asb('svc', 'OpenAI', null, { backendRef: { name: 'vllm', kind: 'Service', group: '' } }),
    bsp('aws', 'nobackend', { type: 'AWSCredentials', awsCredentials: { region: 'eu-central-1' } }),
    bsp('stray', 'never-made', { type: 'APIKey' }),
    backend('ok', '10.20.0.1'),
  ], POLICY);
  assert.equal(row(a, 'gone').verdict, 'missing');
  assert.equal(row(a, 'gone').why, 'AIServiceBackend gw/gone not found');
  const nb = row(a, 'nobackend');
  assert.equal(nb.verdict, 'missing');
  assert.match(nb.why, /Backend gw\/deleted not found \(AIServiceBackend nobackend\)/);
  assert.equal(nb.region, 'eu-central-1', 'what is known is still shown');
  assert.equal(row(a, 'ok').verdict, 'ok');
  assert.equal(row(a, 'svc').regionSource, 'Service vllm vllm.gw.svc.cluster.local (no host pattern matches)', 'an in-cluster Service');
  const k = auditAgentRouter([route('r', [rule('eu-x', [{ name: 'plain' }])]), asb('plain', 'OpenAI', null, { backendRef: { name: 'vllm-fra' } })], { classes: POLICY.classes, regions: { pools: { 'vllm-*': 'fra-dc1' } } });
  assert.equal(row(k, 'plain').regionSource, 'Service vllm-fra: regions.pools "vllm-*"', 'a backendRef without kind is a Service, as in the Gateway API');
  assert.equal(a.counts.missing, 3, 'gone, nobackend and the ref with no name');
  assert.ok(a.findings.some(f => f.kind === 'dangling-policy' && /never-made/.test(f.message)));
  assert.throws(() => auditAgentRouter([asb('x', 'OpenAI')], POLICY), /no AIGatewayRoute/);
});

test('InferencePool backends: the region from regions.pools, else unknown; cross-namespace refs', () => {
  const a = auditAgentRouter([
    route('r', [rule('eu-x', [{ group: 'inference.networking.k8s.io', kind: 'InferencePool', name: 'llama-fra', namespace: 'llm', modelNameOverride: 'ignored' }, { group: 'inference.networking.x-k8s.io', kind: 'InferencePool', name: 'llama-lab' }, { name: 'far', namespace: 'other' }])]),
    Object.assign(asb('far', 'OpenAI'), { metadata: meta('far', 'other') }), Object.assign(backend('far', '10.20.0.9'), { metadata: meta('far', 'other') }),
  ], POLICY);
  const pool = row(a, 'llm/llama-fra');
  assert.equal(pool.modelNameOverride, null, 'Agent Router ignores modelNameOverride on an InferencePool');
  assert.equal(pool.model, 'eu-x');
  assert.equal(pool.region, 'fra-dc1'); assert.equal(pool.backendKind, 'InferencePool');
  assert.equal(pool.regionSource, 'InferencePool llama-fra: regions.pools "llm/*-fra"');
  const lab = row(a, 'llama-lab');
  assert.equal(lab.verdict, 'unknown'); assert.match(lab.fix, /regions.pools/);
  assert.equal(row(a, 'other/far').verdict, 'ok');
});

test('the older AIServiceBackend.spec.backendSecurityPolicyRef still names its credentials', () => {
  const pol = bsp('aws', 'x', { type: 'AWSCredentials', awsCredentials: { region: 'eu-west-1' } });
  delete pol.spec.targetRefs;
  const a = auditAgentRouter([route('r', [rule('eu-x', [{ name: 'b' }])]), asb('b', 'AWSBedrock', 'b', { backendSecurityPolicyRef: { name: 'aws' } }), pol, backend('b', 'bedrock.example')], POLICY);
  assert.equal(row(a, 'b').regionSource, 'BackendSecurityPolicy aws awsCredentials.region');
  assert.equal(row(a, 'b').verdict, 'ok');
});

test('translate: a LiteLLM-shaped model_list the residency audit evaluates', () => {
  const { cfg, deps } = translate([route('r', [rule('m', [{ name: 'a' }])]), asb('a', 'OpenAI'), backend('a', '10.20.0.1')], POLICY);
  assert.deepEqual(cfg.model_list, [{ model_name: 'm', litellm_params: {}, model_info: { id: 'ar0', region: 'fra-dc1' } }]);
  assert.equal(deps.get('ar0').backend, 'a');
});

test('the CLI on the example: auto-detected, the same policy as LiteLLM, a CI gate; a kubectl List; --json', () => {
  const args = ['--config', 'examples/residency-agent-router.yaml', '--policy', 'examples/residency-policy.yaml'];
  const r = cli(args);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Residency \(Agent Router\): 6 paths allowed, 2 leave their region, 0 unverifiable, 2 to a backend or model nothing serves/);
  assert.match(r.stdout, /support-agent ⇢ priority 1 fallback\s+bedrock-use1\s+100%\s+us\.meta\.llama3-3-70b-instruct-v1:0\s+us-east-1\s+us\. inference profile us\.meta\.llama3-3-70b-instruct-v1:0 called from us-east-1: destination Regions not in --bedrock-profiles.*violation/); // a profile: its calling Region
  assert.match(r.stdout, /embed-eu\s+bge-m3-fra\s+75%/);
  assert.match(r.stdout, /embeddings ⇢ catch-all rule \(ai-gateway\/default-route rule 1\)\s+openai/);
  assert.match(r.stdout, /Backend embed-ams fqdn embed\.ams-neocloud\.example/);
  assert.match(r.stdout, /✗ eu-personal: support-agent via priority 1 fallback: bedrock-use1: us-east-1 is not in/);
  assert.match(r.stdout, /AIServiceBackend ai-gateway\/mistral-global not found/);
  assert.doesNotMatch(r.stdout, /Notes:/, 'dangling refs are rows already');
  assert.equal(cli([...args, '--fail']).status, 3);
  const j = JSON.parse(cli([...args, '--json']).stdout);
  assert.equal(j.gateway, 'agent-router');
  assert.deepEqual(j.counts, { ok: 6, violation: 2, unknown: 0, missing: 2 });
  assert.deepEqual(j.uncovered, []);
  assert.equal(j.findings.filter(f => f.kind === 'dangling-ref').length, 2);
  // the same resources as kubectl get … -o json returns them: one List
  const list = write('live.json', { apiVersion: 'v1', kind: 'List', items: readAgentRouter(fs.readFileSync(EX('residency-agent-router.yaml'), 'utf8')) });
  assert.deepEqual(JSON.parse(cli(['--config', list, '--policy', 'examples/residency-policy.yaml', '--json']).stdout).counts, j.counts);
  // unknown fails only with --strict
  const cfg = write('unknown.yaml', [route('r', [rule('eu-x', [{ name: 'a' }])]), asb('a', 'OpenAI'), backend('a', 'somewhere.example')].map(d => toYaml(d)).join('\n---\n'));
  const pol = write('p.json', { classes: { c: { allowed: ['*'], groups: ['eu-x'] } } });
  assert.equal(cli(['--config', cfg, '--policy', pol, '--fail']).status, 0);
  assert.equal(cli(['--config', cfg, '--policy', pol, '--fail', '--strict']).status, 3);
  const bad = write('bad.yaml', 'apiVersion: aigateway.envoyproxy.io/v1beta1\nkind: AIServiceBackend\nmetadata: {name: x}\n');
  const e = cli(['--config', bad, '--policy', pol]);
  assert.equal(e.status, 1); assert.match(e.stderr, /no AIGatewayRoute/);
});

test('examples/residency.sh runs both gateways', () => {
  const sh = spawnSync('bash', [EX('residency.sh')], { encoding: 'utf8' });
  assert.equal(sh.status, 0, sh.stderr);
  assert.match(sh.stdout, /Residency: 7 paths allowed[\s\S]*Residency \(Agent Router\): 6 paths allowed/);
});
