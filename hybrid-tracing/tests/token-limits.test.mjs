import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { timeMs, requestsFromRows, limitValue, readLimitsConfig, outputReservation, replay, smallestLimit, replayLimits, patchLimitsYaml, KIND } from '../src/token-limits.mjs';
import { parseYaml } from '../../inference-ops/src/cli.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const EX = f => path.join(here, '..', 'examples', f);
const CLI = path.join(here, '..', 'tools', 'hybrid.mjs');
const run = (...args) => spawnSync(process.execPath, [CLI, 'token-limits', ...args], { encoding: 'utf8' });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-'));
const write = (name, body) => { const f = path.join(tmp, name); fs.writeFileSync(f, body); return f; };

// a request at second s of the capture (relative milliseconds), lasting dur ms
const q = (s, { input = 1000, cached = 0, output = 100, maxTokens = null, outcome = 'succeeded', dur = 1000, deployment = 'd', group = 'chat' } = {}) =>
  ({ row: s, startMs: s * 1000, endMs: dur === null ? null : s * 1000 + dur, deployment, group, apiBase: null, input, cached, output, maxTokens, outcome });

test('times: epoch milliseconds, epoch seconds, ISO with or without a zone', () => {
  assert.equal(timeMs(1765375200000), 1765375200000);
  assert.equal(timeMs(1765375200), 1765375200000);
  assert.equal(timeMs('1765375200'), 1765375200000);
  assert.equal(timeMs('2026-12-10T14:00:00Z'), Date.parse('2026-12-10T14:00:00Z'));
  assert.equal(timeMs('2026-12-10T14:00:00'), Date.parse('2026-12-10T14:00:00Z'), 'spend logs write UTC without a zone');
  assert.equal(timeMs('2026-12-10T15:00:00+01:00'), Date.parse('2026-12-10T14:00:00Z'));
  for (const v of [undefined, null, '', 'soon', NaN, {}]) assert.equal(timeMs(v), null);
});

test('rows: generic rows and LiteLLM spend logs, with cached tokens and max_tokens from the stored request', () => {
  const [a] = requestsFromRows([{ startMs: 5, elapsedMs: 10, deployment: 'x', model: 'chat', input: '100', cached: 40, output: 7, maxTokens: 64, status: 'success' }]);
  assert.deepEqual([a.startMs, a.endMs, a.deployment, a.group, a.input, a.cached, a.output, a.maxTokens, a.outcome], [5, 15, 'x', 'chat', 100, 40, 7, 64, 'succeeded']);
  const spend = { data: [{ request_id: 'r1', startTime: '2026-12-10T14:00:01', endTime: '2026-12-10T14:00:03', model: 'hosted_vllm/llama', model_group: 'chat', model_id: 'dep-1',
    api_base: 'http://a/v1', prompt_tokens: 500, completion_tokens: 50, status: 'failure',
    metadata: { usage_object: { prompt_tokens_details: { cached_tokens: 200 } } }, proxy_server_request: { max_completion_tokens: 256 } }] };
  const [s] = requestsFromRows(spend);
  assert.deepEqual([s.endMs - s.startMs, s.deployment, s.group, s.apiBase, s.input, s.cached, s.output, s.maxTokens, s.outcome], [2000, 'dep-1', 'chat', 'http://a/v1', 500, 200, 50, 256, 'failed']);
  const [m] = requestsFromRows([{ t: 1, model: 'chat', metadata: { model_info: { id: 'dep-2' }, usage_object: { prompt_tokens: 9, completion_tokens: 3, cache_read_input_tokens: 4 } } }]);
  assert.deepEqual([m.deployment, m.input, m.output, m.cached, m.outcome, m.endMs], ['dep-2', 9, 3, 4, 'unknown', null]);
  assert.equal(requestsFromRows([{ t: 1, input: 1, metadata: { model_id: 'dep-3' } }])[0].deployment, 'dep-3');
  assert.equal(requestsFromRows({ logs: [{ t: 1, input: 1 }] }).length, 1);
  assert.equal(requestsFromRows([{ t: 'never', input: 1 }])[0].startMs, null, 'unreadable time: kept, not replayed');
});

test('rows: malformed input is refused with the row it is on', () => {
  assert.throws(() => requestsFromRows('x'), /list of requests/);
  assert.throws(() => requestsFromRows([1]), /row 1: expected an object/);
  assert.throws(() => requestsFromRows([{ t: 1, input: -1 }]), /row 1 input: expected a token count/);
  assert.throws(() => requestsFromRows([{ t: 1, input: 'lots' }]), /token count/);
  assert.throws(() => requestsFromRows([{ t: 1, input: 1, status: 'maybe' }]), /status must be success or failure/);
  assert.throws(() => requestsFromRows([{ t: 1, input: 5, cached: 6 }]), /more cached tokens than input/);
  assert.throws(() => requestsFromRows([{ startMs: 10, endMs: 5, input: 1 }]), /ends before it starts/);
});

test('limits in the config: numbers, unset, environment references; one mode per deployment', () => {
  assert.deepEqual(limitValue(undefined, 'itpm'), { state: 'unset', value: null });
  assert.equal(limitValue('5000', 'itpm').value, 5000);
  assert.equal(limitValue('os.environ/X', 'itpm').state, 'env');
  for (const v of [0, -1, 'many', true, Infinity]) assert.throws(() => limitValue(v, 'otpm'), /otpm must be a positive number/);
  const c = readLimitsConfig(parseYaml(fs.readFileSync(EX('token-limits-litellm.yaml'), 'utf8')));
  assert.equal(c.deployments.length, 3);
  assert.equal(c.enforce, false);
  assert.deepEqual([c.deployments[1].id, c.deployments[1].itpm.value, c.deployments[1].tpm.value], ['neocloud-vllm', 50000, 100000]);
  assert.equal(c.deployments[2].itpm.state, 'env');
  assert.equal(readLimitsConfig({ model_list: [{ model_name: 'a', litellm_params: { max_tokens: 300 } }], router_settings: { optional_pre_call_checks: ['enforce_model_rate_limits'] } }).enforce, true);
  assert.equal(readLimitsConfig({ model_list: [{ model_name: 'a', litellm_params: { max_tokens: 300 } }] }).deployments[0].maxTokens, 300);
  assert.throws(() => readLimitsConfig({}), /model_list/);
  assert.throws(() => readLimitsConfig({ model_list: [{}] }), /model_list\[0\] has no model_name/);
  assert.throws(() => readLimitsConfig({ model_list: [{ model_name: 'a', litellm_params: { itpm: 'x' } }] }), /\(a\): itpm must be/);
});

test('the output reservation: the request\'s max_tokens, else the deployment\'s when below the default, else the default', () => {
  assert.deepEqual(outputReservation({ maxTokens: 64 }, { otpm: 100000 }), { tokens: 64, basis: 'request' });
  assert.deepEqual(outputReservation({ maxTokens: null }, { otpm: 100000 }), { tokens: 4096, basis: 'default' }, 'min(4096, a quarter of 100000)');
  assert.deepEqual(outputReservation({ maxTokens: null }, { otpm: 8000 }), { tokens: 2000, basis: 'default' }, 'a quarter of otpm');
  assert.deepEqual(outputReservation({ maxTokens: null }, { otpm: 8000, reserveFraction: 0.1 }), { tokens: 800, basis: 'default' });
  assert.deepEqual(outputReservation({ maxTokens: null }, { otpm: 8000, depMax: 500 }), { tokens: 500, basis: 'deployment' });
  assert.deepEqual(outputReservation({ maxTokens: null }, { otpm: 8000, depMax: 5000 }), { tokens: 2000, basis: 'default' }, 'a deployment max above the default is not used');
  assert.deepEqual(outputReservation({ maxTokens: null }, { otpm: Infinity, maxOutput: 1000 }), { tokens: 1000, basis: 'default' });
});

test('replay: reservations reject before real usage would, and become real usage when a request ends', () => {
  // three requests without max_tokens in one window; otpm 4000 reserves 1000 each (a quarter)
  const reqs = [q(1, { dur: 100000 }), q(2, { dur: 100000 }), q(3, { dur: 100000 }), q(4, { dur: 100000 }), q(5, { dur: 100000 })];
  const r = replay(reqs, { otpm: 4000 });
  assert.deepEqual([r.rejected, r.otpm, r.itpm, r.reservationOnly, r.windowsHit], [1, 1, 0, 1, 1], 'the fifth reserves past 4000; real usage (100 each) fits');
  // the same requests ending quickly: reservations settle to 100 each before the next arrives
  assert.equal(replay(reqs.map(x => ({ ...x, endMs: x.startMs + 10 })), { otpm: 4000 }).rejected, 0);
  // no end time: settled at once
  assert.equal(replay(reqs.map(x => ({ ...x, endMs: null })), { otpm: 4000 }).rejected, 0);
});

test('replay: a failed request is refunded; cached tokens do not count after the call', () => {
  const fail = [q(1, { outcome: 'failed', input: 900, dur: 500 }), q(2, { input: 900 })];
  assert.equal(replay(fail, { itpm: 1000 }).rejected, 0, 'the failure was refunded before the second arrived');
  assert.equal(replay([q(1, { input: 900, dur: 500 }), q(2, { input: 900 })], { itpm: 1000 }).rejected, 1);
  assert.equal(replay([q(1, { input: 900, cached: 800, dur: 500 }), q(2, { input: 900 })], { itpm: 1000 }).rejected, 0, '100 real input after cache');
  const both = replay([q(1, { input: 900, dur: 99000 }), q(2, { input: 900, maxTokens: 5000 })], { itpm: 1000, otpm: 1000 });
  assert.deepEqual([both.rejected, both.both, both.reservationOnly], [1, 1, 0], 'over both, and real input does not fit either');
});

test('replay: windows are fixed; a reservation stays in its own window', () => {
  const reqs = [q(59, { input: 900, dur: 60000 }), q(61, { input: 900 })];
  assert.equal(replay(reqs, { itpm: 1000 }).rejected, 0, 'a new window starts at 60 s');
  assert.equal(replay(reqs, { itpm: 1000, windowS: 120 }).rejected, 1, 'one 120 s window');
  const r = replay([], { itpm: 1 });
  assert.deepEqual([r.requests, r.rejected, r.rejectedPct], [0, 0, 0]);
});

test('the smallest limit is found by bisection on the replay and holds', () => {
  const reqs = Array.from({ length: 50 }, (_, i) => q(i, { input: 100 + i, dur: 120000 }));
  const total = reqs.reduce((s, x) => s + x.input, 0);
  const v = smallestLimit(reqs, 'itpm', {}, 0, 1);
  assert.equal(v, total, 'every request in one window, none settled: the sum of the inputs');
  assert.equal(replay(reqs, { itpm: v }).rejected, 0);
  assert.equal(replay(reqs, { itpm: v - 1 }).rejected, 1);
  const loose = smallestLimit(reqs, 'itpm', {}, 10, total);
  assert.ok(loose < total && replay(reqs, { itpm: loose }).rejected <= 5 && replay(reqs, { itpm: loose - 1 }).rejected > 5);
  const o = smallestLimit(reqs, 'otpm', {}, 0, 10);
  assert.equal(replay(reqs, { otpm: o }).rejected, 0, 'the upper bound grows until the replay passes');
  assert.ok(smallestLimit(reqs, 'otpm', { exact: true }, 0, 10) <= 50 * 100, 'with exact reservations only real output counts');
});

test('the example: reservation-only 429s, real ITPM 429s, tpm ignored, unattributed rows, an environment reference', () => {
  const r = JSON.parse(run('--input', EX('token-limits-requests.csv'), '--config', EX('token-limits-litellm.yaml'), '--json').stdout);
  assert.equal(r.kind, KIND);
  assert.deepEqual([r.input.rows, r.input.replayed, r.input.unattributed, r.input.deployments], [427, 426, 1, 3]);
  const on = r.deployments.find(d => d.deployment === 'onprem-vllm'), neo = r.deployments.find(d => d.deployment === 'neocloud-vllm'), api = r.deployments.find(d => d.deployment === 'api-provider');
  assert.ok(on.replay.otpm > 0 && on.replay.itpm === 0 && on.replay.reservationOnly === on.replay.rejected, 'onprem: OTPM rejections, all reservations only');
  assert.ok(on.peak.outputTokens < 20000, 'real output never reaches the otpm');
  assert.ok(on.reservation.ratio > 5 && on.reservation.default > on.reservation.request);
  assert.ok(on.needed.otpmIfExact < on.needed.otpm);
  assert.ok(neo.replay.itpm > 0 && neo.replay.reservationOnly === 0, 'neocloud: real input over the itpm');
  assert.equal(api.replay, null, 'an environment reference is not replayed');
  for (const d of [on, neo, api]) assert.ok(d.after.rejectedPct <= 0.5, `${d.deployment}: the recommendation holds on the replay`);
  const ids = r.findings.map(f => `${f.severity}:${f.id}:${f.deployment}`);
  for (const id of ['error:rejects-traffic:onprem-vllm', 'error:rejects-traffic:neocloud-vllm', 'warning:reservation-only:onprem-vllm', 'warning:combined-ignored:neocloud-vllm',
    'warning:env-reference:api-provider', 'warning:unattributed:(input)', 'info:pre-call-check:onprem-vllm, neocloud-vllm, api-provider']) assert.ok(ids.includes(id), id);
  assert.equal(r.verdict, 'errors');
  assert.match(r.findings.find(f => f.id === 'rejects-traffic' && f.deployment === 'onprem-vllm').advice, /Raise otpm 20000 → \d+/);
  assert.doesNotMatch(r.findings.find(f => f.id === 'rejects-traffic' && f.deployment === 'onprem-vllm').advice, /itpm 200000/, 'the side that does not reject is not touched');
});

test('the CLI: text, --fail, flags for every deployment, a patch, and usage errors', () => {
  const text = run('--input', EX('token-limits-requests.csv'), '--config', EX('token-limits-litellm.yaml'));
  assert.equal(text.status, 0);
  assert.match(text.stdout, /ITPM\/OTPM replay: 426 of 427 requests on 3 deployments/);
  assert.match(text.stdout, /reservation-only {2}onprem-vllm/);
  assert.equal(run('--input', EX('token-limits-requests.csv'), '--config', EX('token-limits-litellm.yaml'), '--fail').status, 3);
  const patch = path.join(tmp, 'patch.yaml');
  const flagged = JSON.parse(run('--input', EX('token-limits-requests.csv'), '--itpm', '1000000', '--otpm', '1000000', '--patch-out', patch, '--fail', '--json').stdout);
  assert.equal(flagged.counts.error, 0);
  assert.ok(flagged.deployments.every(d => d.configured.source === 'flag' && d.replay.rejected === 0));
  assert.ok(flagged.deployments.some(d => d.deployment === 'old-replica'), 'without a config, the row\'s deployment is the key');
  const y = parseYaml(fs.readFileSync(patch, 'utf8'));
  assert.ok(y.model_list.length >= 3 && y.model_list.every(e => e.litellm_params.itpm > 0 && e.litellm_params.otpm > 0));
  assert.deepEqual(y.router_settings.optional_pre_call_checks, ['enforce_model_rate_limits']);
  // a configured value above the recommendation is kept in the patch
  const p2 = path.join(tmp, 'patch2.yaml');
  run('--input', EX('token-limits-requests.csv'), '--config', EX('token-limits-litellm.yaml'), '--patch-out', p2);
  const on = parseYaml(fs.readFileSync(p2, 'utf8')).model_list.find(e => e.model_info && e.model_info.id === 'onprem-vllm');
  assert.equal(on.litellm_params.itpm, 200000);
  assert.match(run('--help').stdout, /aiinfra hybrid token-limits --input FILE/);
  const err = (args, re) => { const x = run(...args); assert.equal(x.status, 1, args.join(' ')); assert.match(x.stderr, re); };
  err([], /--input is required/);
  err(['--input', EX('token-limits-requests.csv'), '--itpm', 'x'], /--itpm takes a number/);
  err(['--input', EX('token-limits-requests.csv'), '--itpm', '0'], /--itpm must be a positive/);
  err(['--input', EX('token-limits-requests.csv'), '--reserve-fraction', '2'], /--reserve-fraction must be between/);
  err(['--input', EX('token-limits-requests.csv'), '--window', '0'], /--window must be/);
  err(['--input', EX('token-limits-requests.csv'), '--max-reject', '100'], /--max-reject/);
  err(['--input', EX('token-limits-requests.csv'), '--headroom', '-1'], /--headroom/);
  err(['--input', EX('token-limits-requests.csv'), '--max-output', '0'], /--max-output/);
  err(['--input', EX('token-limits-requests.csv'), '--min-samples', '0'], /--min-samples/);
  err(['--input', write('empty.csv', 't,input\n')], /no requests/);
  err(['--input', EX('token-limits-requests.csv'), '--config', write('bad.json', '{"model_list": 1}')], /model_list/);
});

test('few requests: no recommendation; rows without time or tokens are counted, not replayed', () => {
  const r = replayLimits({ requests: [q(1), q(2), { ...q(3), startMs: null }, { ...q(4), input: null }, { ...q(5), deployment: null, group: null }] }, { itpm: 10 });
  assert.deepEqual([r.input.noTime, r.input.noTokens, r.input.unattributed, r.input.replayed], [1, 1, 1, 2]);
  const d = r.deployments[0];
  assert.equal(d.recommended.itpm, null);
  assert.match(d.recommended.reason, /2 requests, fewer than 20/);
  assert.equal(d.after, null);
  assert.ok(r.findings.some(f => f.id === 'rejects-traffic' && /Record more traffic/.test(f.advice)));
  for (const id of ['no-time', 'no-tokens', 'unattributed']) assert.ok(r.findings.some(f => f.id === id), id);
  assert.throws(() => replayLimits({ requests: [] }), /no requests/);
  const cfg = readLimitsConfig({ model_list: [{ model_name: 'idle', litellm_params: { otpm: 100 } }] });
  const idle = replayLimits({ requests: [q(1, { group: 'other', deployment: null })], config: cfg });
  assert.equal(idle.deployments.find(x => x.deployment === 'idle').recommended.reason, 'no traffic');
  assert.match(idle.unattributed[0].reason, /no model_list entry for other/);
  assert.equal(patchLimitsYaml(idle, cfg).includes('model_list: []'), true);
});

test('attribution with a config: by id, by api_base inside a group, by the only deployment of a group', () => {
  const cfg = readLimitsConfig({ model_list: [
    { model_name: 'chat', litellm_params: { api_base: 'http://a/v1', itpm: 100 } },
    { model_name: 'chat', litellm_params: { api_base: 'http://b/v1' }, model_info: { id: 'b' } },
    { model_name: 'solo', litellm_params: { otpm: 1000, max_tokens: 50 } },
  ] });
  const reqs = [
    { ...q(1, { deployment: 'b' }) },
    { ...q(2, { deployment: null }), apiBase: 'http://a/v1' },
    { ...q(3, { deployment: 'unknown-id', group: 'solo' }) },
    { ...q(4, { deployment: null, group: 'chat' }) },
  ];
  const r = replayLimits({ requests: reqs, config: cfg }, { minSamples: 1 });
  const by = Object.fromEntries(r.deployments.map(d => [d.deployment, d.requests]));
  assert.deepEqual(by, { b: 1, 'chat@http://a/v1': 1, solo: 1 });
  assert.equal(r.input.unattributed, 1);
  assert.equal(r.deployments.find(d => d.deployment === 'solo').reservation.deployment, 1, 'the deployment max_tokens is below the default');
  assert.ok(r.findings.some(f => f.id === 'pre-call-check'));
  assert.ok(!r.findings.some(f => f.id === 'combined-ignored'));
});

test('over-reservation is reported even when nothing is rejected', () => {
  const reqs = Array.from({ length: 30 }, (_, i) => q(i, { output: 50, dur: 120000 }));
  const r = replayLimits({ requests: reqs }, {});
  const d = r.deployments[0];
  assert.equal(d.replay, null);
  assert.ok(d.needed.otpm > d.needed.otpmIfExact);
  assert.ok(r.findings.some(f => f.id === 'over-reservation'));
  assert.equal(r.verdict, 'ok', 'info only');
});
