import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { bedrockModel, profileOf, readProfiles, destinationsOf } from '../src/bedrock-profiles.mjs';
import { placeOf, regionOf, audit } from '../src/residency.mjs';
import { readAgentRouter, auditAgentRouter } from '../src/agent-router.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EX = f => path.join(ROOT, 'examples', f);
const cli = args => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'residency', ...args], { encoding: 'utf8', cwd: ROOT });
const dep = (name, lp, mi) => ({ model_name: name, litellm_params: lp, model_info: mi });
const prof = (src, id, dests, extra = {}) => Object.assign({ inferenceProfileArn: `arn:aws:bedrock:${src}:111122223333:inference-profile/${id}`, inferenceProfileId: id, type: 'SYSTEM_DEFINED',
  models: dests.map(r => ({ modelArn: `arn:aws:bedrock:${r}::foundation-model/${id.split('.').slice(1).join('.')}` })) }, extra);
const profiles = readProfiles([{ doc: JSON.parse(fs.readFileSync(EX('residency-bedrock-profiles.json'), 'utf8')), file: 'p.json' }]).profiles;

test('the model Bedrock gets: route prefixes stripped, an ARN in model or model_id wins, environment references skipped', () => {
  assert.equal(bedrockModel('bedrock/eu.anthropic.claude-fable-5-2'), 'eu.anthropic.claude-fable-5-2');
  assert.equal(bedrockModel('bedrock/converse/global.anthropic.claude-sonnet-4-5-20250929-v1:0'), 'global.anthropic.claude-sonnet-4-5-20250929-v1:0');
  assert.equal(bedrockModel('bedrock/invoke/arn:aws:bedrock:eu-west-1:1:inference-profile/eu.meta.llama3-3-70b-instruct-v1:0'), 'arn:aws:bedrock:eu-west-1:1:inference-profile/eu.meta.llama3-3-70b-instruct-v1:0');
  assert.equal(bedrockModel('bedrock/anthropic.claude-x', 'arn:aws:bedrock:us-east-1:1:application-inference-profile/abc'), 'arn:aws:bedrock:us-east-1:1:application-inference-profile/abc');
  assert.equal(bedrockModel('bedrock/us.amazon.ergo-1.0', 'os.environ/MODEL_ID'), 'us.amazon.ergo-1.0');
  assert.equal(bedrockModel(null), null);
  assert.equal(bedrockModel('bedrock/'), null);
});

test('what a model string names: global, geographic, application profiles; foundation models are none', () => {
  assert.deepEqual(profileOf('global.anthropic.claude-sonnet-4-5-20250929-v1:0'), { kind: 'global', id: 'global.anthropic.claude-sonnet-4-5-20250929-v1:0', prefix: 'global', arn: null, region: null });
  for (const id of ['us.amazon.ergo-1.0', 'eu.anthropic.claude-mythos-5-2', 'jp.anthropic.claude-sonnet-5-5', 'in.moonshotai.kimi-k3', 'apac.anthropic.claude-sonnet-4-20250514-v1:0', 'au.anthropic.claude-x', 'us-gov.anthropic.claude-x', 'ca.anthropic.claude-x'])
    assert.equal(profileOf(id).kind, 'geographic', id);
  for (const id of ['anthropic.claude-sonnet-4-5-20250929-v1:0', 'meta.llama3-3-70b-instruct-v1:0', 'zai.glm-4.7', 'qwen.qwen3-235b-a22b-2507-v1:0', 'mistral.mistral-large-2407-v1:0', ''])
    assert.equal(profileOf(id), null, id);
  const a = profileOf('arn:aws:bedrock:eu-central-1:111122223333:inference-profile/eu.anthropic.claude-fable-5-2');
  assert.deepEqual([a.kind, a.id, a.region, a.prefix], ['geographic', 'eu.anthropic.claude-fable-5-2', 'eu-central-1', 'eu']);
  assert.equal(profileOf('arn:aws-us-gov:bedrock:us-gov-west-1:1:inference-profile/us-gov.anthropic.claude-x').region, 'us-gov-west-1');
  const app = profileOf('arn:aws:bedrock:us-east-1:111122223333:application-inference-profile/a1b2c3');
  assert.deepEqual([app.kind, app.region], ['application', 'us-east-1']);
  assert.equal(profileOf('arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-x'), null, 'a foundation-model ARN is not a profile');
});

test('profile files: get-inference-profile objects, list output, arrays; destinations from model ARNs, region-less is any', () => {
  const r = readProfiles([
    { doc: prof('eu-central-1', 'eu.x.m', ['eu-west-3', 'eu-central-1', 'eu-central-1']), file: 'a' },
    { doc: { inferenceProfileSummaries: [prof('us-east-1', 'us.x.m', ['us-east-1', 'us-west-2'])] }, file: 'b' },
    { doc: [{ inferenceProfileId: 'global.x.m', inferenceProfileArn: 'arn:aws:bedrock:us-east-1:1:inference-profile/global.x.m', models: [{ modelArn: 'arn:aws:bedrock:us-east-1::foundation-model/x.m' }, { modelArn: 'arn:aws:bedrock:::foundation-model/x.m' }] }], file: 'c' },
    { doc: { hello: 1 }, file: 'd' },
    { doc: { inferenceProfileSummaries: [] }, file: 'e' },
  ]);
  assert.deepEqual(r.profiles.map(p => [p.id, p.source, p.destinations.join(' ')]), [['eu.x.m', 'eu-central-1', 'eu-central-1 eu-west-3'], ['us.x.m', 'us-east-1', 'us-east-1 us-west-2'], ['global.x.m', 'us-east-1', '*']]);
  assert.deepEqual(r.bad, ['d', 'e']);
});

test('destinations: the files for the calling Region, then the policy map, then global is any; else unknown', () => {
  const ps = readProfiles([{ doc: [prof('ap-south-1', 'in.a.b', ['ap-south-1', 'ap-south-2']), prof('us-east-2', 'us.a.b', ['us-east-1', 'us-east-2', 'us-west-2']), prof('us-west-2', 'us.a.b', ['us-east-1', 'us-west-2'])], file: 'f' }]).profiles;
  assert.deepEqual(destinationsOf(profileOf('in.a.b'), 'ap-south-1', { profiles: ps }).destinations, ['ap-south-1', 'ap-south-2']);
  assert.deepEqual(destinationsOf(profileOf('us.a.b'), 'us-west-2', { profiles: ps }).destinations, ['us-east-1', 'us-west-2'], 'destinations depend on the source Region');
  const all = destinationsOf(profileOf('us.a.b'), null, { profiles: ps });
  assert.deepEqual(all.destinations, ['us-east-1', 'us-east-2', 'us-west-2']);
  assert.match(all.source, /every one counted/);
  const other = destinationsOf(profileOf('in.a.b'), 'eu-central-1', { profiles: ps });
  assert.equal(other.destinations, null);
  assert.match(other.source, /files have it from ap-south-1, not eu-central-1/);
  const pol = { regions: { bedrockProfiles: { 'eu.*': ['eu-central-1', 'eu-west-1'] } } };
  assert.deepEqual(destinationsOf(profileOf('eu.a.b'), 'eu-central-1', { policy: pol }), { destinations: ['eu-central-1', 'eu-west-1'], source: 'regions.bedrockProfiles "eu.*"' });
  assert.deepEqual(destinationsOf(profileOf('global.a.b'), 'eu-central-1', {}).destinations, ['*']);
  assert.match(destinationsOf(profileOf('jp.a.b'), 'ap-northeast-1', {}).source, /prefix alone/);
  const arn = 'arn:aws:bedrock:us-east-1:1:application-inference-profile/zz';
  assert.equal(destinationsOf(profileOf(arn), null, {}).destinations, null);
  const app = readProfiles([{ doc: { inferenceProfileArn: arn, inferenceProfileId: 'zz', type: 'APPLICATION', models: [{ modelArn: 'arn:aws:bedrock:us-east-1::foundation-model/a.b' }, { modelArn: 'arn:aws:bedrock:us-west-2::foundation-model/a.b' }] }, file: 'g' }]).profiles;
  assert.deepEqual(destinationsOf(profileOf(arn), 'us-east-1', { profiles: app }).destinations, ['us-east-1', 'us-west-2']);
});

test('placeOf: only Bedrock profiles change; regionOf (used by bom) is unchanged', () => {
  const d = dep('a', { model: 'bedrock/global.anthropic.claude-x', aws_region_name: 'eu-central-1' }, { region: 'eu-central-1' });
  assert.equal(regionOf(d).region, 'eu-central-1');
  const p = placeOf(d);
  assert.deepEqual([p.region, p.destinations, p.sourceRegion, p.profile.kind], ['*', ['*'], 'eu-central-1', 'global']);
  assert.equal(placeOf(dep('a', { model: 'bedrock/meta.llama3-3-70b-instruct-v1:0', aws_region_name: 'eu-central-1' })).region, 'eu-central-1');
  assert.equal(placeOf(dep('a', { model: 'openai/global.x.y' }), { regions: { providers: { openai: 'us' } } }).region, 'us', 'not Bedrock: not a profile');
  assert.equal(placeOf(dep('a', { model: 'eu.anthropic.claude-x', custom_llm_provider: 'bedrock', aws_region_name: 'eu-west-1' })).profile.kind, 'geographic', 'custom_llm_provider names Bedrock');
});

test('audit: every destination must be allowed; a global fallback leaks even with model_info.region set', () => {
  const cfg = { model_list: [
    dep('eu', { model: 'bedrock/eu.anthropic.claude-fable-5-2', aws_region_name: 'eu-central-1' }, { id: 'eu1' }),
    dep('burst', { model: 'bedrock/global.anthropic.claude-sonnet-4-5-20250929-v1:0', aws_region_name: 'eu-central-1' }, { id: 'g1', region: 'eu-central-1' }),
  ], router_settings: { fallbacks: [{ eu: ['burst'] }] } };
  const pol = { classes: { 'eu-personal': { allowed: ['eu-*'], groups: ['eu'] } } };
  const r = audit(cfg, pol, { profiles });
  assert.deepEqual(r.counts, { ok: 1, violation: 1, unknown: 0, missing: 0 });
  const bad = r.rows.find(x => x.verdict === 'violation');
  assert.equal(bad.deployment, 'g1');
  assert.match(bad.why, /any commercial AWS Region is not in eu-\*.*global inference profile/);
  assert.deepEqual([bad.sourceRegion, bad.destinations], ['eu-central-1', ['*']]);
  assert.equal(audit(cfg, { classes: { open: { allowed: ['*'], groups: ['eu'] } } }, { profiles }).counts.ok, 2, 'a class allowed anywhere accepts a global profile');
  const before = audit(cfg, pol);
  assert.deepEqual(before.counts, { ok: 0, violation: 1, unknown: 1, missing: 0 }, 'without the files a geographic profile is unknown, never ok');
  assert.ok(!('profile' in audit({ model_list: [dep('eu', { model: 'hosted_vllm/x', api_base: 'http://a' }, { region: 'eu-west-1' })] }, pol).rows[0]), 'rows without a profile keep their shape');
});

test('Agent Router: an AWSBedrock backend whose model is a profile is processed where the profile sends it', () => {
  const yaml = `apiVersion: aigateway.envoyproxy.io/v1alpha1
kind: AIGatewayRoute
metadata: { name: r, namespace: ai }
spec:
  rules:
    - matches: [{ headers: [{ type: Exact, name: x-ai-eg-model, value: support }] }]
      backendRefs:
        - { name: bedrock-eu, modelNameOverride: eu.anthropic.claude-fable-5-2 }
        - { name: bedrock-eu, priority: 1, modelNameOverride: global.anthropic.claude-sonnet-4-5-20250929-v1:0 }
    - matches: [{ headers: [{ type: Exact, name: x-ai-eg-model, value: jp.anthropic.claude-sonnet-5-5 }] }]
      backendRefs: [{ name: bedrock-jp }]
---
apiVersion: aigateway.envoyproxy.io/v1alpha1
kind: AIServiceBackend
metadata: { name: bedrock-eu, namespace: ai }
spec: { schema: { name: AWSBedrock }, backendRef: { name: bedrock-eu, kind: Backend, group: gateway.envoyproxy.io } }
---
apiVersion: aigateway.envoyproxy.io/v1alpha1
kind: AIServiceBackend
metadata: { name: bedrock-jp, namespace: ai }
spec: { schema: { name: AWSBedrock }, backendRef: { name: bedrock-jp, kind: Backend, group: gateway.envoyproxy.io } }
---
apiVersion: aigateway.envoyproxy.io/v1alpha1
kind: BackendSecurityPolicy
metadata: { name: eu-creds, namespace: ai }
spec: { targetRefs: [{ name: bedrock-eu, kind: AIServiceBackend }], awsCredentials: { region: eu-central-1 } }
---
apiVersion: aigateway.envoyproxy.io/v1alpha1
kind: BackendSecurityPolicy
metadata: { name: jp-creds, namespace: ai }
spec: { targetRefs: [{ name: bedrock-jp, kind: AIServiceBackend }], awsCredentials: { region: ap-northeast-1 } }
`;
  const items = readAgentRouter(yaml, 'ar.yaml');
  const pol = { classes: { eu: { allowed: ['eu-*'], groups: ['support'] }, jp: { allowed: ['ap-northeast-*'], groups: ['jp.anthropic.claude-sonnet-5-5'] } } };
  const r = auditAgentRouter(items, pol, { profiles });
  const by = id => r.rows.find(x => x.modelNameOverride === id || x.model === id);
  assert.equal(by('eu.anthropic.claude-fable-5-2').verdict, 'ok');
  const g = by('global.anthropic.claude-sonnet-4-5-20250929-v1:0');
  assert.deepEqual([g.verdict, g.region, g.sourceRegion], ['violation', '*', 'eu-central-1']);
  assert.match(g.fix, /modelNameOverride .*priority 1 backendRef/);
  assert.equal(by('jp.anthropic.claude-sonnet-5-5').verdict, 'ok', 'an exact model match is the model Bedrock gets');
  const u = auditAgentRouter(items, pol).rows.find(x => x.model === 'jp.anthropic.claude-sonnet-5-5');
  assert.equal(u.verdict, 'unknown');
  assert.match(u.fix, /get-inference-profile --inference-profile-identifier jp\.anthropic\.claude-sonnet-5-5 --region ap-northeast-1/);
});

test('CLI: --bedrock-profiles, repeated or comma-separated; a file that is not profile output is exit 2', () => {
  const args = ['--config', EX('residency-bedrock-litellm.yaml'), '--policy', EX('residency-bedrock-policy.yaml')];
  const r = cli([...args, '--bedrock-profiles', EX('residency-bedrock-profiles.json'), '--json']);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.deepEqual(j.counts, { ok: 2, violation: 2, unknown: 1, missing: 0 });
  const t = cli([...args, '--bedrock-profiles', EX('residency-bedrock-profiles.json'), '--fail']);
  assert.equal(t.status, 3);
  assert.match(t.stdout, /any \(global\)/);
  assert.match(t.stdout, /ap-south-2 is not in ap-south-1/);
  const none = JSON.parse(cli([...args, '--json']).stdout);
  assert.deepEqual(none.counts, { ok: 0, violation: 1, unknown: 4, missing: 0 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-'));
  const a = path.join(dir, 'a.json'), b = path.join(dir, 'b.json');
  fs.writeFileSync(a, JSON.stringify(prof('ap-south-1', 'in.anthropic.claude-haiku-5-5', ['ap-south-1'])));
  fs.writeFileSync(b, JSON.stringify(prof('ap-northeast-1', 'jp.anthropic.claude-sonnet-5-5', ['ap-northeast-1'])));
  assert.equal(JSON.parse(cli([...args, '--bedrock-profiles', `${a},${b}`, '--json']).stdout).counts.unknown, 2);
  assert.equal(JSON.parse(cli([...args, '--bedrock-profiles', a, '--bedrock-profiles', b, '--json']).stdout).counts.unknown, 2);
  fs.writeFileSync(b, '{"nope": true}');
  const bad = cli([...args, '--bedrock-profiles', b]);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /no inference profile in it/);
  assert.match(cli([...args, '--bedrock-profiles', path.join(dir, 'missing.json')]).stderr, /no such file/);
  fs.writeFileSync(b, 'not json');
  assert.match(cli([...args, '--bedrock-profiles', b]).stderr, /not JSON/);
  assert.equal(cli([...args, '--bedrock-profiles']).status, 2);
});
