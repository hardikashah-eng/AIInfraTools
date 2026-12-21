import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { matches, regionOf, fallbackEdges, resolve, reach, audit } from '../src/residency.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = args => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'residency', ...args], { encoding: 'utf8', cwd: ROOT });
const dep = (name, lp, mi) => ({ model_name: name, litellm_params: lp, model_info: mi });

test('region of a deployment: model_info, provider parameters, host patterns, provider defaults', () => {
  const pol = { regions: { hosts: { '*.fra.internal': 'eu-fra' }, providers: { openai: 'us' } } };
  assert.equal(regionOf(dep('a', { model: 'x', aws_region_name: 'us-east-1' }, { region: 'eu-west-1' }), pol).region, 'eu-west-1');
  assert.equal(regionOf(dep('a', { model: 'bedrock/x', aws_region_name: 'eu-central-1' }), pol).source, 'litellm_params.aws_region_name');
  assert.equal(regionOf(dep('a', { model: 'bedrock/x', aws_region_name: 'os.environ/REGION' }), pol).region, null, 'an environment reference is not a region');
  assert.equal(regionOf(dep('a', { model: 'h/x', api_base: 'http://vllm.fra.internal:8000/v1' }), pol).region, 'eu-fra');
  assert.match(regionOf(dep('a', { model: 'h/x', api_base: 'http://elsewhere/v1' }), pol).source, /no host pattern/);
  assert.equal(regionOf(dep('a', { model: 'h/x', api_base: 'not a url' }), pol).region, null);
  assert.equal(regionOf(dep('a', { model: 'openai/gpt' }), pol).region, 'us');
  assert.match(regionOf(dep('a', { model: 'anthropic/claude' }), pol).source, /no region set/);
  assert.equal(regionOf(dep('a', {}), pol).source, 'no model');
  assert.ok(matches(['eu-*'], 'EU-west-1') && !matches(['eu-*'], 'us-eu-1') && matches('*', 'x') && !matches(undefined, 'x'));
});

test('fallbacks of every kind, from router_settings and litellm_settings; aliases and wildcards', () => {
  const cfg = {
    model_list: [dep('a', { model: 'm' }), dep('openai/*', { model: 'openai/*' })],
    router_settings: { fallbacks: [{ a: ['b'] }], content_policy_fallbacks: [{ a: 'c' }], default_fallbacks: ['d'], model_group_alias: { x: 'a', y: { model: 'a', hidden: true } } },
    litellm_settings: { context_window_fallbacks: [{ b: ['e'] }] },
  };
  const e = fallbackEdges(cfg);
  assert.deepEqual(e.edges.map(x => `${x.kind}:${x.from}>${x.to}`), ['fallbacks:a>b', 'context_window_fallbacks:b>e', 'content_policy_fallbacks:a>c']);
  assert.deepEqual(e.dflt, ['d']);
  assert.equal(resolve(cfg, 'x').via, 'alias x → a');
  assert.equal(resolve(cfg, 'y').group, 'a');
  assert.match(resolve(cfg, 'openai/gpt-4o').via, /wildcard openai\/\*/);
  assert.equal(resolve(cfg, 'nope').deployments.length, 0);
  const r = reach(cfg, 'a');
  assert.deepEqual(r.map(x => x.group).sort(), ['a', 'b', 'c', 'd', 'e']);
  // a has fallbacks of its own, so default_fallbacks is not a's; b has none, so d is reached through b
  assert.deepEqual(r.find(x => x.group === 'd').path, ['a', 'fallback → b', 'default_fallbacks → d']);
  assert.ok(r.filter(x => x.group !== 'a').every(x => x.missing));
});

test('the audit: a leaking fallback, an overridden default fallback, a wildcard, a cycle', () => {
  const cfg = {
    model_list: [dep('eu', { model: 'bedrock/m', aws_region_name: 'eu-west-1' }), dep('us', { model: 'bedrock/m', aws_region_name: 'us-east-1' }), dep('anywhere', { model: 'h/m', api_base: 'http://x/v1' }), dep('openai/*', { model: 'openai/*' })],
    router_settings: { fallbacks: [{ eu: ['us'] }, { us: ['eu'] }], default_fallbacks: ['anywhere'] },
  };
  const pol = { classes: { pii: { allowed: ['eu-*'], groups: ['eu', 'openai/gpt-4o'] } }, regions: { providers: { openai: 'us' } } };
  const a = audit(cfg, pol);
  const v = a.rows.map(x => `${x.group}:${x.reachedGroup}:${x.verdict}`);
  assert.ok(v.includes('eu:eu:ok') && v.includes('eu:us:violation'));
  assert.ok(!v.includes('eu:anywhere:unknown'), 'eu and us have fallbacks of their own, which override default_fallbacks');
  assert.ok(v.includes('openai/gpt-4o:openai/gpt-4o:violation'), 'a wildcard deployment serves the group, in the US');
  assert.ok(v.includes('openai/gpt-4o:anywhere:unknown'), 'a group with no fallbacks of its own takes default_fallbacks');
  assert.deepEqual(a.uncovered, ['us', 'anywhere']);
  assert.throws(() => audit({}, pol), /no model_list/);
  assert.throws(() => audit(cfg, {}), /no classes/);
});

test('generic fallbacks: a "*" key reaches every group without fallbacks of its own (LiteLLM get_fallback_model_group)', () => {
  const pol = { classes: { pii: { allowed: ['eu-*'], groups: ['eu', 'eu-pinned'] } } };
  const cfg = {
    model_list: [dep('eu', { model: 'bedrock/m', aws_region_name: 'eu-west-1' }), dep('eu-pinned', { model: 'bedrock/m', aws_region_name: 'eu-central-1' }),
      dep('eu-backup', { model: 'bedrock/m', aws_region_name: 'eu-north-1' }), dep('global', { model: 'bedrock/m', aws_region_name: 'us-east-1' })],
    router_settings: { fallbacks: [{ 'eu-pinned': ['eu-backup'] }, { '*': ['global'] }] },
  };
  const a = audit(cfg, pol);
  const v = a.rows.map(x => `${x.group}:${x.reachedGroup}:${x.verdict}`);
  assert.ok(v.includes('eu:global:violation'), 'eu has no entry of its own, so the "*" entry sends it to us-east-1');
  assert.deepEqual(a.rows.find(x => x.group === 'eu' && x.reachedGroup === 'global').path, ['eu', '"*" fallback → global']);
  assert.ok(v.includes('eu-pinned:eu-backup:ok'));
  // eu-backup has no entry of its own either, so a failed fallback to it goes on to the "*" targets
  assert.ok(v.includes('eu-pinned:global:violation'));
  assert.equal(a.counts.violation, 2);
  // an empty entry of its own still overrides the generic ones, as an exact match does in LiteLLM
  cfg.router_settings.fallbacks.push({ eu: [] }, { 'eu-backup': [] });
  assert.equal(audit(cfg, pol).counts.violation, 0);
  // default_fallbacks is one more "*" entry, overridden the same way
  const cfg2 = { model_list: cfg.model_list, litellm_settings: { default_fallbacks: ['global'] }, router_settings: { fallbacks: [{ 'eu-pinned': ['eu-backup'] }, { 'eu-backup': [] }] } };
  const v2 = audit(cfg2, pol).rows.map(x => `${x.group}:${x.reachedGroup}:${x.verdict}`);
  assert.ok(v2.includes('eu:global:violation') && !v2.includes('eu-pinned:global:violation'));
  // a "*" key in context_window_fallbacks applies to context-window errors of groups with no such entry of their own
  const cfg3 = { model_list: cfg.model_list, router_settings: { context_window_fallbacks: [{ '*': ['global'] }] } };
  assert.deepEqual(reach(cfg3, 'eu').find(x => x.group === 'global').path, ['eu', '"*" context_window fallback → global']);
});

test('the CLI on the example, as a CI gate', () => {
  const r = cli(['--config', 'examples/residency-litellm.yaml', '--policy', 'examples/residency-policy.yaml']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /7 paths allowed, 2 leave their region/);
  assert.match(r.stdout, /support-agent via fallback → chat-global: us-east-1 is not in/);
  assert.match(r.stdout, /not checked\): support-agent-long/);
  assert.equal(cli(['--config', 'examples/residency-litellm.yaml', '--policy', 'examples/residency-policy.yaml', '--fail']).status, 3);
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'res-')), cfg = path.join(d, 'c.json'), pol = path.join(d, 'p.json');
  fs.writeFileSync(cfg, JSON.stringify({ model_list: [dep('g', { model: 'h/m', api_base: 'http://unknown/v1' })] }));
  fs.writeFileSync(pol, JSON.stringify({ classes: { c: { allowed: ['*'], groups: ['g'] } } }));
  assert.equal(cli(['--config', cfg, '--policy', pol, '--fail']).status, 0, 'unknown passes without --strict');
  assert.equal(cli(['--config', cfg, '--policy', pol, '--fail', '--strict']).status, 3);
  const j = JSON.parse(cli(['--config', cfg, '--policy', pol, '--json']).stdout);
  assert.equal(j.counts.unknown, 1);
  assert.equal(cli(['--config', cfg]).status, 2);
});
