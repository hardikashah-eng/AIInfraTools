import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { audit, auditConfig, dateOf, stateOf, parseDate, readCatalog, readNotices, readUsage } from '../src/retire.mjs';
import { UsageError } from '../src/cli.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EX = f => path.join(ROOT, 'examples', f);
const cli = args => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'retire', ...args], { encoding: 'utf8', cwd: ROOT });
const dep = (name, lp, mi) => ({ model_name: name, litellm_params: lp, ...(mi ? { model_info: mi } : {}) });
const CAT = readCatalog({
  sample_spec: { deprecation_date: 'date when the model becomes deprecated in the format YYYY-MM-DD' },
  'claude-old': { litellm_provider: 'anthropic', deprecation_date: '2026-12-20' },
  'openai/gpt-old': { litellm_provider: 'openai', deprecation_date: '2026-11-01', some_replacement_hint: 'gpt-new' },
  'gpt-new': { litellm_provider: 'openai' },
  'far-future': { litellm_provider: 'openai', deprecation_date: '2028-01-01' },
});
const run = (cfg, opts = {}) => audit([{ site: 'gw', config: cfg }], { catalog: CAT, date: '2026-12-10', days: 30, ...opts });
const group = (r, g, site = 'gw') => r.groups.find(x => x.group === g && x.site === site);

test('dates: YYYY-MM-DD only, real calendar days', () => {
  assert.equal(parseDate('2026-12-10').toISOString(), '2026-12-10T00:00:00.000Z');
  for (const bad of ['2026-13-01', '2026-02-30', '12/10/2026', '', undefined]) assert.throws(() => parseDate(bad), UsageError, String(bad));
});

test('the cost map: deprecation_date per key, sample_spec skipped, a replacement only when the entry names one', () => {
  assert.ok(!CAT.has('sample_spec'));
  assert.deepEqual(CAT.get('claude-old'), { date: '2026-12-20', replacement: null });
  assert.equal(CAT.get('openai/gpt-old').replacement, 'gpt-new');
  assert.equal(CAT.get('gpt-new').date, null);
  assert.throws(() => readCatalog([]), /JSON object/);
});

test('a deployment\'s date: model_info beats notices beats the cost map; provider prefix stripped; globs; unknown', () => {
  const notices = readNotices([{ model: 'bedrock/anthropic.claude-*', date: '2026-12-15', source: 'AWS lifecycle' }, { model: 'anthropic/claude-old', date: '2027-03-01' }], 'n.csv');
  const ctx = { catalog: CAT, notices };
  assert.deepEqual(dateOf(dep('a', { model: 'anthropic/claude-old' }, { deprecation_date: '2026-12-12' }), ctx), { date: '2026-12-12', source: 'model_info.deprecation_date', replacement: null });
  assert.equal(dateOf(dep('a', { model: 'anthropic/claude-old' }), ctx).date, '2027-03-01', 'an exact notice beats the cost map');
  assert.equal(dateOf(dep('a', { model: 'anthropic/claude-old' }), { catalog: CAT }).source, 'cost map claude-old', 'provider prefix stripped');
  assert.equal(dateOf(dep('a', { model: 'openai/gpt-old' }), { catalog: CAT }).source, 'cost map openai/gpt-old', 'the full key first');
  assert.deepEqual(dateOf(dep('a', { model: 'bedrock/anthropic.claude-x-v1:0' }), ctx), { date: '2026-12-15', source: 'AWS lifecycle', replacement: null });
  assert.match(dateOf(dep('a', { model: 'openai/gpt-new' }), ctx).source, /no deprecation_date/);
  assert.equal(dateOf(dep('a', { model: 'hosted_vllm/x' }), ctx).date, null);
  assert.equal(dateOf(dep('a', {}), ctx).source, 'no model');
  const asOf = parseDate('2026-12-10'), hz = parseDate('2027-01-09');
  assert.equal(stateOf(dep('a', { model: 'openai/gpt-old' }), { catalog: CAT }, asOf, hz).state, 'retired');
  assert.equal(stateOf(dep('a', { model: 'claude-old', rpm: '60' }), { catalog: CAT }, asOf, hz).rpm, 60);
  assert.equal(stateOf(dep('a', { model: 'far-future' }), { catalog: CAT }, asOf, hz).state, 'live');
  assert.equal(stateOf(dep('openai/*', { model: 'openai/*' }), { catalog: CAT }, asOf, hz).state, 'unchecked');
  assert.throws(() => stateOf(dep('a', { model: 'x' }, { deprecation_date: 'soon' }), {}, asOf, hz), /YYYY-MM-DD/);
  assert.throws(() => readNotices([{ model: 'x' }], 'n.csv'), /needs model and date/);
  assert.throws(() => readNotices([{ model: 'x', date: '2026-1-1' }], 'n.csv'), /YYYY-MM-DD/);
});

test('statuses: ok, degraded with rpm and tpm shares, fallback-only, dead, retired-now', () => {
  const r = run({
    model_list: [
      dep('fine', { model: 'far-future' }),
      dep('mixed', { model: 'claude-old', rpm: 300, tpm: 1000 }), dep('mixed', { model: 'far-future', rpm: 100, tpm: 1000 }),
      dep('leans', { model: 'claude-old' }), dep('backup', { model: 'far-future' }),
      dep('doomed', { model: 'claude-old' }),
      dep('gone', { model: 'openai/gpt-old' }),
      dep('half-rpm', { model: 'claude-old', rpm: 10 }), dep('half-rpm', { model: 'far-future' }),
    ],
    router_settings: { fallbacks: [{ leans: ['backup'] }] },
  });
  assert.equal(group(r, 'fine').status, 'ok');
  const m = group(r, 'mixed');
  assert.equal(m.status, 'degraded'); assert.equal(m.rpmLost, 0.75); assert.equal(m.tpmLost, 0.5); assert.equal(m.daysLeft, 10); assert.equal(m.date, '2026-12-20');
  assert.equal(group(r, 'half-rpm').rpmLost, null, 'a share only when every deployment states rpm');
  const l = group(r, 'leans');
  assert.equal(l.status, 'fallback-only'); assert.deepEqual(l.fallbacks.map(f => f.group), ['backup']); assert.deepEqual(l.fallbacks[0].path, ['leans', 'fallback → backup']);
  assert.equal(group(r, 'doomed').status, 'dead');
  const g = group(r, 'gone');
  assert.equal(g.status, 'retired-now'); assert.equal(g.daysLeft, -39); assert.deepEqual(g.retired, ['gone:openai/gpt-old']);
  assert.deepEqual(r.groups.slice(0, 4).map(x => x.status), ['retired-now', 'dead', 'fallback-only', 'degraded'], 'worst first');
  assert.deepEqual(r.counts, { groups: 7, ok: 2, degraded: 2, 'fallback-only': 1, dead: 1, 'retired-now': 1, deadFallbacks: 0, unknown: 0, unchecked: 0 });
  assert.ok(r.failing);
  assert.equal(r.ranking, 'deployments retiring (no --usage)');
  const ids = r.findings.map(f => f.id);
  assert.ok(ids.includes('retired-now') && ids.includes('dead') && ids.includes('fallback-only') && ids.includes('degraded'));
  assert.equal(r.findings.find(f => f.id === 'retired-now').severity, 'error');
});

test('a degraded group with an already retired deployment: remove it now', () => {
  const r = run({ model_list: [dep('g', { model: 'openai/gpt-old' }, { id: 'old-one' }), dep('g', { model: 'far-future' })] });
  const f = r.findings.find(x => x.id === 'degraded');
  assert.match(f.message, /have retired/); assert.match(f.advice, /Remove old-one/);
  assert.ok(!r.failing, 'a degraded group alone does not fail the gate');
});

test('the window: --days 0 counts only what has retired; a later date is live', () => {
  const cfg = { model_list: [dep('a', { model: 'claude-old' })] };
  assert.equal(group(run(cfg, { days: 0 }), 'a').status, 'ok');
  assert.equal(group(run(cfg, { days: 10 }), 'a').status, 'dead', 'the date itself is inside the window');
  assert.equal(group(run(cfg, { date: '2026-12-20', days: 0 }), 'a').status, 'retired-now');
  assert.throws(() => run(cfg, { days: -1 }), /--days/);
  assert.throws(() => run(cfg, { date: 'tomorrow' }), /--date takes YYYY-MM-DD/);
});

test('unknown dates are not safe, and keep a group serving only as unknown; wildcards are unchecked', () => {
  const r = run({ model_list: [dep('a', { model: 'claude-old' }), dep('a', { model: 'hosted_vllm/llama' }, { id: 'onprem' }), dep('openai/*', { model: 'openai/*' })] });
  assert.equal(group(r, 'a').status, 'degraded'); assert.equal(group(r, 'a').unknown, 1);
  assert.match(r.findings[0].message, /no known retirement date/);
  assert.deepEqual(r.unknown, [{ site: 'gw', deployment: 'onprem', model: 'hosted_vllm/llama', why: 'not in the cost map or notices' }]);
  assert.deepEqual(r.unchecked.map(u => u.model), ['openai/*']);
  assert.equal(r.counts.unknown, 1); assert.equal(r.counts.unchecked, 1);
  assert.ok(!r.groups.some(g => g.group === 'openai/*'), 'a wildcard is not a group');
});

test('dead fallbacks: fallbacks, context-window fallbacks and default_fallbacks; aliases; cycles', () => {
  const r = run({
    model_list: [dep('main', { model: 'far-future' }), dep('spare', { model: 'claude-old' }), dep('wide', { model: 'claude-old' }), dep('last', { model: 'claude-old' }), dep('loop-a', { model: 'claude-old' }), dep('loop-b', { model: 'claude-old' })],
    router_settings: { fallbacks: [{ main: ['spare'] }, { 'loop-a': ['loop-b'] }, { 'loop-b': ['loop-a'] }], context_window_fallbacks: [{ main: ['wide'] }], default_fallbacks: ['last'], model_group_alias: { primary: 'main' } },
  });
  const dead = r.findings.filter(f => f.id === 'dead-fallback');
  assert.deepEqual(dead.map(f => f.group).sort(), ['last', 'loop-a', 'loop-b', 'spare', 'wide']);
  assert.match(dead.find(f => f.group === 'last').message, /every group \(default_fallbacks\)/);
  assert.match(dead.find(f => f.group === 'wide').message, /main \(context_window_fallbacks\)/);
  assert.equal(group(r, 'main').status, 'ok', 'the primary looks healthy');
  assert.equal(group(r, 'loop-a').status, 'dead', 'a fallback cycle between two retiring groups ends');
  assert.equal(r.counts.deadFallbacks, 5);
  // an alias resolves to the group it names
  const a = run({ model_list: [dep('real', { model: 'claude-old' }), dep('other', { model: 'far-future' })], router_settings: { model_group_alias: { nick: 'real' }, fallbacks: [{ other: ['nick'] }] } });
  assert.equal(a.findings.find(f => f.id === 'dead-fallback').group, 'nick');
  // a fallback to a group with no deployment is the residency check's concern, not a retirement
  assert.equal(run({ model_list: [dep('x', { model: 'far-future' })], router_settings: { fallbacks: [{ x: ['nowhere'] }] } }).findings.length, 0);
});

test('a replacement named by the cost map or a notice: served here or not', () => {
  const r = run({ model_list: [dep('a', { model: 'openai/gpt-old' }), dep('b', { model: 'openai/gpt-new' })] });
  const f = r.findings.find(x => x.id === 'replacement');
  assert.equal(f.severity, 'info'); assert.match(f.message, /already serves it/);
  const n = audit([{ site: 'gw', config: { model_list: [dep('a', { model: 'hosted_vllm/llama-3.1' })] } }], { notices: readNotices([{ model: 'hosted_vllm/llama-3.1', date: '2026-12-11', replacement: 'llama-3.3' }]), date: '2026-12-10' });
  assert.match(n.findings.find(x => x.id === 'replacement').message, /does not serve it yet/);
});

test('usage: ranked by traffic, nobody calling is low priority, a site column scopes a row', () => {
  const usage = readUsage([{ model_group: 'quiet', requests: 0 }, { model_name: 'busy', count: '50', spend: 2.5 }, { model: 'busy', requests: 25, site: 'gw' }, { model_group: 'busy', requests: 999, site: 'elsewhere' }]);
  const r = run({ model_list: [dep('quiet', { model: 'claude-old' }), dep('busy', { model: 'claude-old' })] }, { usage });
  assert.deepEqual(r.groups.map(g => [g.group, g.requests, g.priority]), [['busy', 75, 'high'], ['quiet', 0, 'low']]);
  assert.equal(r.groups[0].spend, 2.5);
  assert.equal(r.ranking, 'traffic (--usage)');
  assert.throws(() => readUsage([{ requests: 1 }], 'u.csv'), /needs model_group/);
  assert.throws(() => readUsage([{ model_group: 'a', requests: 'many' }], 'u.csv'), /must be a number/);
});

test('several gateways: per site, and a group fine on one site and dead on another', () => {
  const r = audit([
    { site: 'dc1', config: { model_list: [dep('chat', { model: 'claude-old' })] } },
    { site: 'cloud', config: { model_list: [dep('chat', { model: 'far-future' })] } },
  ], { catalog: CAT, date: '2026-12-10' });
  assert.deepEqual(r.sites, ['dc1', 'cloud']);
  assert.equal(group(r, 'chat', 'dc1').status, 'dead'); assert.equal(group(r, 'chat', 'cloud').status, 'ok');
  const x = r.findings.find(f => f.id === 'cross-site');
  assert.match(x.message, /keeps serving on cloud but is dead on dc1/); assert.match(x.advice, /from cloud/);
  assert.throws(() => audit([], {}), /--config/);
  assert.throws(() => auditConfig({}, 'gw', {}, parseDate('2026-12-10'), parseDate('2026-12-10')), /no model_list/);
});

test('the example: one gateway, every status, traffic ranking', () => {
  const r = cli(['--config', EX('retire-litellm.yaml'), '--catalog', EX('retire-costmap.json'), '--retire', EX('retire-notices.csv'), '--usage', EX('retire-usage.csv'), '--date', '2026-12-10', '--days', '45', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.deepEqual(j.groups.filter(g => g.status !== 'ok').map(g => `${g.group}:${g.status}`), ['build-agent:retired-now', 'long-context:dead', 'nano-batch:fallback-only', 'coding-agent:degraded']);
  assert.equal(group(j, 'coding-agent', 'retire-litellm').rpmLost, 0.4);
  assert.equal(j.counts.deadFallbacks, 1); assert.equal(j.counts.unknown, 3); assert.equal(j.counts.unchecked, 1);
  assert.ok(j.findings.some(f => f.id === 'replacement' && /already serves it/.test(f.message)));
  for (const k of ['asOf', 'days', 'groups', 'findings', 'counts', 'unknown', 'unchecked', 'scope']) assert.ok(k in j, k);
  const sh = spawnSync('bash', [EX('retire.sh')], { encoding: 'utf8' });
  assert.equal(sh.status, 0, sh.stderr); assert.match(sh.stdout, /1 fail today, 1 will stop answering/);
});

test('the command: SITE=FILE, --fail exits 3, usage errors exit 2, notices without a cost map', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'retire-'));
  const ok = path.join(dir, 'ok.yaml');
  fs.writeFileSync(ok, 'model_list:\n  - model_name: chat\n    litellm_params: { model: openai/gpt-4.1 }\n');
  const base = ['--catalog', EX('retire-costmap.json'), '--date', '2026-12-10'];
  assert.equal(cli(['--config', EX('retire-litellm.yaml'), ...base, '--fail']).status, 3);
  const pass = cli(['--config', `edge=${ok}`, ...base, '--fail', '--json']);
  assert.equal(pass.status, 0, pass.stderr); assert.deepEqual(JSON.parse(pass.stdout).sites, ['edge']);
  assert.match(cli(['--config', ok, ...base]).stdout, /No group loses a deployment/);
  for (const bad of [[...base], ['--config', ok, '--date', '2026-12-10'], ['--config', ok, ...base.slice(0, 2), '--date', '10-12-2026'], ['--config', ok, ...base, '--days', 'x'], ['--config', ok, '--catalog']]) {
    assert.equal(cli(bad).status, 2, bad.join(' '));
  }
  const notices = cli(['--config', EX('retire-litellm.yaml'), '--retire', EX('retire-notices.csv'), '--date', '2026-12-10', '--json']);
  assert.equal(notices.status, 0, notices.stderr); assert.equal(JSON.parse(notices.stdout).counts.dead, 1);
  const missing = cli(['--config', path.join(dir, 'nope.yaml'), ...base, '--json']);
  assert.equal(missing.status, 1); assert.match(JSON.parse(missing.stdout).error, /ENOENT/);
});
