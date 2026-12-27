import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { RULES, lineOf, checkGateway, parseManifests, podOf, pinnedRegions, checkManifests, report, toSarif } from '../src/policy.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = args => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'policy', ...args], { encoding: 'utf8', cwd: ROOT });
const ex = f => path.join(ROOT, 'examples', f);
const rules = fs => fs.map(f => f.rule).sort();
const DIGEST = '@sha256:' + 'a'.repeat(64);

test('lineOf finds the nth matching line, 1-based, and falls back to 1', () => {
  assert.equal(lineOf('a\nb\na', /a/), 1);
  assert.equal(lineOf('a\nb\na', /a/, 1), 3);
  assert.equal(lineOf('a', /z/), 1);
  assert.equal(lineOf(undefined, /z/), 1);
});

test('gateway: approved models, wildcards, limits, default fallbacks, required fallbacks', () => {
  const text = [
    'model_list:',
    '  - model_name: ok', '    litellm_params: { model: hosted_vllm/meta-llama/x, rpm: 10 }',
    '  - model_name: bad', '    litellm_params: { model: openai/gpt-4.1 }',
    '  - model_name: "openai/*"', '    litellm_params: { model: "openai/*" }',
    '  - model_name: approved-wild', '    litellm_params: { model: "hosted_vllm/meta-llama/*", tpm: 5 }',
    'router_settings:', '  default_fallbacks: [ok]',
  ].join('\n');
  const cfg = { model_list: [
    { model_name: 'ok', litellm_params: { model: 'hosted_vllm/meta-llama/x', rpm: 10 } },
    { model_name: 'bad', litellm_params: { model: 'openai/gpt-4.1' } },
    { model_name: 'openai/*', litellm_params: { model: 'openai/*' } },
    { model_name: 'approved-wild', litellm_params: { model: 'hosted_vllm/meta-llama/*', tpm: 5 } },
  ], router_settings: { default_fallbacks: ['ok'] } };
  const pol = { gateway: { models: ['hosted_vllm/meta-llama/*'], require_limits: true, forbid_default_fallbacks: true, require_fallback: ['ok'] } };
  const f = checkGateway(cfg, pol, { file: 'g.yaml', text });
  assert.deepEqual(rules(f), ['gateway/default-fallbacks', 'gateway/no-limits', 'gateway/unapproved-model', 'gateway/wildcard-deployment']);
  assert.equal(f.find(x => x.rule === 'gateway/unapproved-model').line, 4);
  assert.equal(f.find(x => x.rule === 'gateway/wildcard-deployment').line, 6);
  assert.equal(f.find(x => x.rule === 'gateway/default-fallbacks').line, 11);
  // default_fallbacks counts as a fallback for require_fallback; without it, a group with none is an error
  delete cfg.router_settings;
  const g = checkGateway(cfg, { gateway: { require_fallback: ['ok', 'b*'] } }, { file: 'g.yaml', text });
  assert.deepEqual(g.map(x => x.object).sort(), ['bad', 'ok']);
  assert.equal(g.find(x => x.object === 'ok').line, 2);
  cfg.router_settings = { fallbacks: [{ ok: ['bad'] }] };
  assert.deepEqual(checkGateway(cfg, { gateway: { require_fallback: ['ok'] } }).map(x => x.rule), []);
  assert.throws(() => checkGateway({}, {}, { file: 'x' }), /x: no model_list/);
  assert.match(checkGateway({ model_list: [{ model_name: 'n', litellm_params: {} }] }, { gateway: { models: ['a'] } })[0].message, /\(no model\)/);
});

test('gateway: a fallbacks "*" entry is LiteLLM\'s generic fallback, and a group\'s own entry overrides it', () => {
  // LiteLLM v1.60.0 get_fallback_model_group: the group's own key first (the first entry wins, even an empty one), then
  // "*"; the Router appends default_fallbacks as one more "*" entry
  const star = '*';
  const text = ['model_list:', '  - model_name: a', '  - model_name: b', 'router_settings:', '  fallbacks:', '    - b: []', `    - "${star}": [b]`].join('\n');
  const cfg = { model_list: [{ model_name: 'a', litellm_params: { model: 'x/a' } }, { model_name: 'b', litellm_params: { model: 'x/b' } }],
    router_settings: { fallbacks: [{ b: [] }, { [star]: ['b'] }] } };
  // a is covered by "*" only: it has a fallback; b's empty entry overrides "*": it has none
  const req = checkGateway(cfg, { gateway: { require_fallback: ['a', 'b'] } }, { file: 'g.yaml', text });
  assert.deepEqual(req.map(x => `${x.rule}:${x.object}`), ['gateway/no-fallback:b']);
  assert.match(req[0].message, /empty fallbacks entry, which overrides/);
  assert.equal(req[0].line, 3);
  // forbid_default_fallbacks catches the "*" entry, at its line
  const forbid = checkGateway(cfg, { gateway: { forbid_default_fallbacks: true } }, { file: 'g.yaml', text });
  assert.deepEqual(forbid.map(x => `${x.rule}:${x.object}`), ['gateway/default-fallbacks:fallbacks "*"']);
  assert.equal(forbid[0].line, 7);
  // in litellm_settings too, and an empty own entry also overrides default_fallbacks
  const ls = { model_list: cfg.model_list, litellm_settings: { fallbacks: [{ [star]: ['b'] }] } };
  assert.deepEqual(checkGateway(ls, { gateway: { forbid_default_fallbacks: true } }).map(x => x.rule), ['gateway/default-fallbacks']);
  const dflt = { model_list: cfg.model_list, router_settings: { default_fallbacks: ['b'], fallbacks: [{ a: [] }] } };
  assert.deepEqual(checkGateway(dflt, { gateway: { require_fallback: ['a', 'b'] } }).map(x => x.object), ['a']);
  // an empty "*" entry routes nowhere: nothing to forbid, and no fallback
  const empty = { model_list: cfg.model_list, router_settings: { fallbacks: [{ [star]: [] }] } };
  assert.deepEqual(checkGateway(empty, { gateway: { forbid_default_fallbacks: true, require_fallback: ['a'] } }).map(x => x.rule), ['gateway/no-fallback']);
});

test('gateway residency: leaks point at the fallback, unknown regions and missing groups are reported once', () => {
  const text = fs.readFileSync(ex('residency-litellm.yaml'), 'utf8');
  const cfg = JSON.parse(spawnSync(process.execPath, ['-e', `import('${path.join(ROOT, 'src', 'cli.mjs').replace(/\\/g, '/')}').then(m => console.log(JSON.stringify(m.parseYaml(require('fs').readFileSync(process.argv[1], 'utf8')))))`, ex('residency-litellm.yaml')], { encoding: 'utf8' }).stdout);
  const pol = { classes: { 'eu-personal': { allowed: ['eu-*', 'fra-dc1', 'ams-*'], groups: ['support-agent'] } }, regions: { hosts: { '*.fra-dc1.internal': 'fra-dc1', '*.ams-neocloud.example': 'ams-neocloud' }, providers: { openai: 'us' } } };
  const f = checkGateway(cfg, pol, { file: 'r.yaml', text });
  const leaks = f.filter(x => x.rule === 'residency/leak');
  assert.ok(leaks.length >= 1);
  for (const l of leaks) assert.match(text.split('\n')[l.line - 1], /fallbacks|alias/, 'a leak through a fallback points at the fallback line');
  // unknown region and missing deployment
  const c2 = { model_list: [{ model_name: 'a', litellm_params: { model: 'hosted_vllm/x', api_base: 'http://nowhere/v1' } }], router_settings: { fallbacks: [{ a: ['ghost'] }] } };
  const f2 = checkGateway(c2, { classes: { k: { allowed: ['eu-*'], groups: ['a'] } } }, { text: '- model_name: a\nrouter_settings:\n  fallbacks: [{a: [ghost]}]' });
  assert.deepEqual(rules(f2), ['residency/missing-deployment', 'residency/unknown-region']);
  assert.equal(f2.find(x => x.rule === 'residency/missing-deployment').line, 3);
  // an in-group deployment outside the region: fix is to move it
  const c3 = { model_list: [{ model_name: 'a', litellm_params: { model: 'openai/gpt' } }] };
  const f3 = checkGateway(c3, { classes: { k: { allowed: ['eu-*'], groups: ['a'] } }, regions: { providers: { openai: 'us' } } });
  assert.match(f3[0].fix, /Move the deployment/);
});

test('manifests: YAML documents with their start lines, JSON lists, arrays and single objects', () => {
  const y = 'kind: A\n---\n# only a comment\n---\nkind: B\nspec: {}\n';
  const d = parseManifests(y, 'x.yaml');
  assert.deepEqual(d.map(x => [x.doc.kind, x.start]), [['A', 1], ['B', 5]]);
  assert.equal(parseManifests('{"kind":"List","items":[{"kind":"Pod"},{"kind":"Pod"}]}', 'x.json').length, 2);
  assert.equal(parseManifests('[{"kind":"Pod"}]', 'x').length, 1);
  assert.equal(parseManifests('{"kind":"Pod"}', 'x').length, 1);
  assert.equal(parseManifests('just a string\n', 'x.yaml').length, 0);
});

test('pod specs of every workload kind, and region pins from node selectors and required affinity', () => {
  const t = { metadata: { labels: { b: '2' } }, spec: { containers: [] } };
  assert.equal(podOf({ kind: 'Pod', metadata: { labels: { a: 1 } }, spec: { containers: [] } }).labels.a, 1);
  assert.deepEqual(podOf({ kind: 'Deployment', metadata: { labels: { a: '1' } }, spec: { template: t } }).labels, { a: '1', b: '2' });
  assert.ok(podOf({ kind: 'CronJob', spec: { jobTemplate: { spec: { template: t } } } }));
  assert.ok(podOf({ kind: 'CronJob', spec: { jobTemplate: { spec: { template: { spec: {} } } } } }));
  assert.ok(podOf({ kind: 'LeaderWorkerSet', spec: { leaderWorkerTemplate: { workerTemplate: t } } }));
  assert.ok(podOf({ kind: 'InferenceService', metadata: { labels: { c: 'x' } }, spec: { predictor: { containers: [{ image: 'i' }] } } }).spec.containers);
  assert.equal(podOf({ kind: 'Service', spec: { ports: [] } }), null);
  assert.equal(podOf({ kind: 'ConfigMap' }), null);
  assert.deepEqual(pinnedRegions({ nodeSelector: { r: 'eu-1' } }, 'r'), ['eu-1']);
  const aff = { affinity: { nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: [{ matchExpressions: [{ key: 'r', operator: 'In', values: ['eu-1', 'us-1'] }, { key: 'z', operator: 'In', values: ['q'] }] }, { matchExpressions: [{ key: 'r', operator: 'NotIn', values: ['x'] }] }] } } } };
  // the second term (NotIn only) is an alternative that admits any other region: not pinned
  assert.equal(pinnedRegions(aff, 'r'), null);
  aff.affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms[1].matchExpressions.push({ key: 'r', operator: 'In', values: ['eu-2'] });
  assert.deepEqual(pinnedRegions(aff, 'r'), ['eu-1', 'us-1', 'eu-2']);
  assert.equal(pinnedRegions({}, 'r'), null);
});

test('manifests: registries, digests, forbidden args, labels, data-class region pinning', () => {
  const pol = { classes: { eu: { allowed: ['eu-*'] } }, workloads: { registries: ['registry.internal/*'], require_digest: true, forbid_args: ['--trust-remote-code'], require_labels: ['owner'] } };
  const pod = (labels, spec) => ({ doc: { kind: 'Deployment', metadata: { name: 'm', labels }, spec: { template: { spec } } }, start: 1, text: '' });
  const good = pod({ owner: 'x', 'data-class': 'eu' }, { nodeSelector: { 'topology.kubernetes.io/region': 'eu-west-1' }, containers: [{ name: 'c', image: 'registry.internal/vllm' + DIGEST, args: ['--model', 'm'] }] });
  assert.deepEqual(checkManifests([good], pol), []);
  const bad = pod({ 'data-class': 'eu' }, { nodeSelector: { 'topology.kubernetes.io/region': 'us-east-1' }, initContainers: [{ image: 'busybox' }], containers: [{ name: 'c', image: 'vllm/vllm-openai:latest', command: ['vllm serve m --trust-remote-code'], args: ['--trust-remote-code=true'] }] });
  assert.deepEqual(rules(checkManifests([bad], pol)), ['workload/forbidden-arg', 'workload/forbidden-arg', 'workload/missing-label', 'workload/region', 'workload/registry', 'workload/registry', 'workload/unpinned-image', 'workload/unpinned-image']);
  assert.deepEqual(rules(checkManifests([pod({ owner: 'o', 'data-class': 'eu' }, { containers: [] })], pol)), ['workload/region-unpinned']);
  assert.deepEqual(rules(checkManifests([pod({ owner: 'o', 'data-class': 'secret' }, { containers: [] })], pol)), ['workload/unknown-class']);
  // docker hub short names and registries with ports are resolved before matching
  assert.equal(checkManifests([pod({}, { containers: [{ image: 'localhost:5000/x' }] })], { workloads: { registries: ['localhost:5000/*'] } }).length, 0);
  assert.equal(checkManifests([pod({}, { containers: [{ image: 'nginx' }] })], { workloads: { registries: ['docker.io/library/*'] } }).length, 0);
  assert.equal(checkManifests([{ doc: { kind: 'Service' }, start: 1 }], pol).length, 0);
  // a custom class label, and a workload without one is not region-checked
  assert.deepEqual(checkManifests([pod({ tier: 'eu' }, { containers: [] })], { classes: pol.classes, workloads: { class_label: 'tier' } }).map(f => f.rule), ['workload/region-unpinned']);
  assert.deepEqual(checkManifests([pod({}, { containers: [] })], { classes: pol.classes }), []);
});

test('the report sorts errors first; SARIF carries the used rules, levels and locations', () => {
  const r = report([
    { rule: 'gateway/no-limits', level: 'warning', file: 'b', line: 2, message: 'm' },
    { rule: 'workload/registry', level: 'error', file: 'b', line: 9, message: 'm', fix: 'f' },
    { rule: 'residency/leak', level: 'error', file: 'a\\x', line: 0, message: 'm' },
  ], {});
  assert.deepEqual(r.counts, { error: 2, warning: 1, note: 0 });
  assert.deepEqual(r.findings.map(f => f.rule), ['residency/leak', 'workload/registry', 'gateway/no-limits']);
  const s = toSarif(r);
  assert.equal(s.version, '2.1.0');
  assert.deepEqual(s.runs[0].tool.driver.rules.map(x => x.id), ['gateway/no-limits', 'residency/leak', 'workload/registry']);
  assert.equal(s.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri, 'a/x');
  assert.equal(s.runs[0].results[0].locations[0].physicalLocation.region.startLine, 1);
  assert.equal(s.runs[0].results[1].message.text, 'm. f');
  assert.equal(s.runs[0].results[1].ruleIndex, 2);
  for (const id of Object.keys(RULES)) assert.ok(['error', 'warning', 'note'].includes(RULES[id][0]));
});

test('CLI: the example finds its errors, writes SARIF, exits 3 with --fail', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'policy-'));
  const sarif = path.join(dir, 'sub', 'p.sarif');
  const base = ['--policy', ex('policy.yaml'), '--config', ex('residency-litellm.yaml'), '--manifests', ex('policy-serving.yaml')];
  const r = cli([...base, '--sarif', sarif, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.kind, 'aiinfra.inference.policy');
  assert.equal(j.counts.error, 7);
  assert.equal(JSON.parse(fs.readFileSync(sarif, 'utf8')).runs[0].results.length, j.findings.length);
  assert.equal(cli([...base, '--fail']).status, 3);
  const text = cli(base);
  assert.match(text.stdout, /To fix:/);
  // only warnings: --fail passes, --strict fails
  const warnOnly = ['--policy', ex('policy.yaml'), '--manifests', path.join(dir, 'w.yaml')];
  fs.writeFileSync(path.join(dir, 'w.yaml'), `kind: Deployment\nmetadata: { name: w, labels: { data-class: public } }\nspec:\n  template:\n    spec:\n      containers:\n        - name: c\n          image: registry.internal.example/vllm${DIGEST}\n`);
  assert.equal(cli([...warnOnly, '--fail']).status, 0);
  assert.equal(cli([...warnOnly, '--fail', '--strict']).status, 3);
  fs.writeFileSync(path.join(dir, 'clean.yaml'), `kind: Deployment\nmetadata: { name: w, labels: { data-class: public, owner: me } }\nspec:\n  template:\n    spec:\n      containers:\n        - name: c\n          image: registry.internal.example/vllm${DIGEST}\n`);
  assert.match(cli(['--policy', ex('policy.yaml'), '--manifests', path.join(dir, 'clean.yaml')]).stdout, /0 errors, 0 warnings/);
  const u = cli(['--policy', ex('policy.yaml')]);
  assert.equal(u.status, 2);
  assert.match(u.stderr, /--config, --manifests or both/);
});
