import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { importLiteLLM } from '../src/path-litellm.mjs';
import { pct, ttftValue, readConfig, requestsFromRecords, requestsFromLiteLLM, replayTtft, patchYaml, KIND } from '../src/ttft-timeout.mjs';
import { parseYaml } from '../../inference-ops/src/cli.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const EX = f => path.join(here, '..', 'examples', f);
const CLI = path.join(here, '..', 'tools', 'hybrid.mjs');
const run = (...args) => spawnSync(process.execPath, [CLI, 'ttft-timeout', ...args], { encoding: 'utf8' });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ttft-'));

// n successful attempts on one deployment with first content at the given milliseconds
const ok = (dep, fcs, prefix = dep) => fcs.map((fc, i) => ({ request: `${prefix}-${i}`, deployment: dep, firstContentMs: fc, elapsedMs: fc + 1000, outcome: 'succeeded' }));
const many = (dep, n, fc = 500) => ok(dep, Array.from({ length: n }, () => fc));
const cfg = (extra = {}) => readConfig(Object.assign({ model_list: [
  { model_name: 'chat', litellm_params: { api_base: 'http://onprem.internal:8000/v1', stream_ttft_timeout: 2 } },
  { model_name: 'backup', litellm_params: { api_base: 'https://cloud.example/v1', stream_ttft_timeout: 1 } },
], router_settings: { fallbacks: [{ chat: ['backup'] }], num_retries: 0 } }, extra), { sites: { 'onprem.internal:8000': 'onprem', 'cloud.example': 'cloud' } });

test('percentiles are nearest-rank over finite values', () => {
  assert.equal(pct([], 50), null);
  assert.equal(pct([3, 1, 2, null, NaN], 50), 2);
  assert.equal(pct([1, 2, 3, 4], 99), 4);
  assert.equal(pct([5], 1), 5);
});

test('stream_ttft_timeout values: seconds, disabled, an environment reference, or refused', () => {
  assert.deepEqual(ttftValue(undefined), { state: 'unset', seconds: null });
  assert.deepEqual(ttftValue(''), { state: 'unset', seconds: null });
  assert.equal(ttftValue(2).seconds, 2);
  assert.equal(ttftValue(' 2.5 ').seconds, 2.5);
  for (const v of [0, -1, '0', 'inf', '-Infinity', 'NaN', Infinity]) assert.equal(ttftValue(v).state, 'disabled', String(v));
  assert.equal(ttftValue('os.environ/TTFT').state, 'env');
  for (const v of ['soon', true, {}, [1]]) assert.throws(() => ttftValue(v), /number of seconds/);
});

test('attempt records: validated row by row, grouped per request, ordered by startMs when every attempt has one', () => {
  assert.throws(() => requestsFromRecords({}), /list of attempts/);
  assert.throws(() => requestsFromRecords([1]), /attempt 1: expected an object/);
  assert.throws(() => requestsFromRecords([{ deployment: 'a' }]), /missing request/);
  assert.throws(() => requestsFromRecords([{ request: 'r' }]), /missing deployment/);
  assert.throws(() => requestsFromRecords([{ request: 'r', site: 'a', outcome: 'maybe' }]), /outcome/);
  assert.throws(() => requestsFromRecords([{ request: 'r', site: 'a', firstContentMs: -1 }]), /milliseconds/);
  assert.throws(() => requestsFromRecords([{ request: 'r', site: 'a', elapsedMs: 'x' }]), /milliseconds/);
  assert.throws(() => requestsFromRecords([{ request: 'r', site: 'a', firstContentMs: 9, elapsedMs: 5 }]), /after the attempt ended/);
  const r = requestsFromRecords([
    { request: 1, site: 'b', firstContentMs: '', elapsedMs: 100, outcome: 'ERROR', startMs: 50 },
    { request: 1, deployment: 'a', first_content_ms: 40, elapsed_ms: 90, outcome: 'ok', start_ms: 0 },
    { request_id: 'x', deployment: 'a' },
  ]);
  assert.equal(r.length, 2);
  assert.deepEqual(r[0].attempts.map(a => [a.deployment, a.outcome, a.firstContentMs]), [['a', 'succeeded', 40], ['b', 'failed', null]]);
  assert.equal(r[1].attempts[0].outcome, 'unknown');
  assert.ok(!('startMs' in r[0].attempts[0]));
  const unsorted = requestsFromRecords([{ request: 'r', site: 'b', startMs: 5 }, { request: 'r', site: 'a' }]);
  assert.deepEqual(unsorted[0].attempts.map(a => a.deployment), ['b', 'a'], 'file order when startMs is incomplete');
});

test('the LiteLLM import: gateway first content first, the engine\'s as a lower bound, unordered requests left out', () => {
  assert.throws(() => requestsFromLiteLLM(null), /importLiteLLM/);
  const r = requestsFromLiteLLM({ requests: [
    { id: 't1', ordered: true, clientFirstContentMs: 900, attempts: [{ site: 'a', outcome: 'succeeded', elapsedMs: 50, gatewayFirstContentMs: 30, engineFirstContentMs: 10 },
      { site: null, outcome: 'failed', elapsedMs: 5, gatewayFirstContentMs: null, engineFirstContentMs: 4 }, { site: 'c', outcome: 'unknown', elapsedMs: 1 }] },
    { id: 't2', ordered: false, attempts: [{ site: 'a' }] },
  ] });
  assert.equal(r.length, 1);
  assert.deepEqual(r[0].attempts.map(a => [a.deployment, a.firstContentMs, a.basis]), [['a', 30, 'gateway'], ['unmapped', 4, 'engine'], ['c', null, null]]);
  assert.equal(r[0].clientFirstContentMs, 900);
  // the importer now carries the gateway's own first-content marker on each provider call
  const imported = importLiteLLM([JSON.parse(fs.readFileSync(EX('ttft-litellm-trace.json'), 'utf8'))], { sites: JSON.parse(fs.readFileSync(EX('ttft-sites.json'), 'utf8')) });
  assert.deepEqual(imported.requests.map(q => q.attempts.map(a => a.gatewayFirstContentMs)), [[640], [null, 700], [2900]]);
});

test('the proxy config: names, request timeouts, fallbacks, retries', () => {
  assert.throws(() => readConfig({}), /model_list/);
  assert.throws(() => readConfig({ model_list: [{}] }), /model_list\[0\] has no model_name/);
  assert.throws(() => readConfig({ model_list: [{ model_name: 'm', litellm_params: { stream_ttft_timeout: 'soon' } }] }), /\(m\).*number of seconds/);
  const c = readConfig({ model_list: [
    { model_name: 'm', litellm_params: { api_base: 'https://h.example/v1', stream_timeout: 9, timeout: 20 }, model_info: { id: 'dep-1' } },
    { model_name: 'n', litellm_params: { api_base: 'os.environ/BASE', timeout: '12' } },
    { model_name: 'o', litellm_params: { api_base: 'not a url' } },
  ], litellm_settings: { num_retries: 2, request_timeout: 60, default_fallbacks: ['n'], fallbacks: [{ m: 'n' }] } }, { sites: { 'h.example:443': 'cloud', 'not a url': 'raw' } });
  assert.deepEqual(c.deployments.map(d => [d.names, d.requestTimeoutS]), [[['dep-1', 'cloud', 'm'], 9], [['n'], 12], [['raw', 'o'], 60]]);
  assert.deepEqual([...c.fallbacks], [['m', ['n']]]);
  assert.deepEqual(c.defaultFallbacks, ['n']);
  assert.equal(c.numRetries, 2);
  assert.equal(readConfig({ model_list: [] }).numRetries, null);
});

test('arguments are checked', () => {
  const requests = requestsFromRecords(many('a', 3));
  assert.throws(() => replayTtft({ requests: null }), /expected requests/);
  assert.throws(() => replayTtft({ requests }, { maxCutPct: 101 }), /max-cut/);
  assert.throws(() => replayTtft({ requests }, { minSamples: 0 }), /min-samples/);
  assert.throws(() => replayTtft({ requests }, { timeout: 1, sweep: [2] }), /not both/);
  assert.throws(() => replayTtft({ requests }, { sweep: [] }), /seconds > 0/);
  assert.throws(() => replayTtft({ requests }, { timeout: 0 }), /seconds > 0/);
  assert.throws(() => replayTtft({ requests: [] }), /no attempts/);
});

test('one deployment, one value: false cuts, the recommendation and its sample floor', () => {
  const rows = ok('a', [...Array(97).fill(400), 1500, 2500, 3500]);
  const r = replayTtft({ requests: requestsFromRecords(rows) }, { timeout: 2 });
  assert.equal(r.kind, KIND);
  assert.deepEqual(r.timeoutsS, [2]);
  const d = r.deployments[0];
  assert.deepEqual(d.firstContentMs, { p50: 400, p95: 400, p99: 2500 });
  assert.deepEqual(d.rows, [{ timeoutS: 2, falseCuts: 2, falseCutPct: 2, stalls: 0, savedSeconds: 0 }]);
  assert.equal(d.recommended.timeoutS, null);
  assert.match(d.recommended.reason, /every tried value cuts more than 1%/);
  assert.equal(replayTtft({ requests: requestsFromRecords(rows) }, { timeout: 2, maxCutPct: 2 }).deployments[0].recommended.timeoutS, 2);
  const few = replayTtft({ requests: requestsFromRecords(ok('a', [100])) }, { timeout: 2 });
  assert.match(few.deployments[0].recommended.reason, /1 timed successful stream, fewer than 20/);
  assert.equal(few.verdict, 'ok');
  // no config: a false cut on the last attempt cannot be resolved, so the request is unknown, not counted
  const s = r.scenarios[0];
  assert.equal(s.falseCuts, 2); assert.equal(s.falseCutsUnresolved, 2); assert.equal(s.unknown, 2); assert.equal(s.compared, 98);
  assert.equal(r.scenarios.length, 1, 'no recommendation, no config: one scenario');
});

test('a sweep: stalls end sooner, the smallest safe value is recommended, the scenarios compare like with like', () => {
  const rows = [...many('a', 30, 300), ...ok('a', [1800], 'slow'),
    { request: 's1', deployment: 'a', firstContentMs: null, elapsedMs: 30000, outcome: 'failed' }, { request: 's1', deployment: 'b', firstContentMs: 700, elapsedMs: 5000, outcome: 'succeeded' },
    { request: 's2', deployment: 'a', firstContentMs: 9000, elapsedMs: 9500, outcome: 'failed' }, { request: 's2', deployment: 'b', firstContentMs: 650, elapsedMs: 5000, outcome: 'succeeded' },
    { request: 'u1', deployment: 'a', firstContentMs: null, elapsedMs: 4000, outcome: 'succeeded' },
    { request: 'u2', deployment: 'a', firstContentMs: null, elapsedMs: null, outcome: 'failed' }];
  const r = replayTtft({ requests: requestsFromRecords(rows) }, { sweep: [4, 1, 2, 2] });
  assert.deepEqual(r.timeoutsS, [1, 2, 4]);
  const a = r.deployments.find(d => d.deployment === 'a');
  assert.deepEqual(a.rows.map(x => [x.timeoutS, x.falseCuts, x.stalls, x.savedSeconds]), [[1, 1, 2, 37.5], [2, 0, 2, 35.5], [4, 0, 2, 31.5]]);
  assert.equal(a.recommended.timeoutS, 2);
  assert.match(a.recommended.reason, /ends 2 stalls sooner/);
  assert.equal(a.unknown, 1); assert.equal(a.failedNoContent, 2);
  assert.ok(r.findings.some(f => f.id === 'unknown-timing' && f.deployment === 'a'));
  const at2 = r.scenarios.find(s => s.name === 'every deployment at 2 s');
  assert.equal(at2.unknown, 2, 'the untimed success is unknown; the failed attempt with no elapsed time ends its request as unknown too');
  assert.equal(at2.stalls, 2);
  assert.equal(at2.clientFirstContentMs.before.p99, 30700);
  assert.equal(at2.clientFirstContentMs.after.p99, 2700);
  assert.ok(r.scenarios.some(s => s.name === 'recommended' && s.timeoutsS.a === 2 && !('b' in s.timeoutsS)));
  assert.equal(r.deployments.find(d => d.deployment === 'b').recommended.timeoutS, null);
});

test('configured values: below p99, a fallback that misses its own deadline, no fallback, the chain and the request timeout', () => {
  const rows = [...many('onprem', 40, 500), ...ok('onprem', [3000, 3200], 'slow'), ...ok('cloud', [1500, 1600, 1700], 'fb')];
  const r = replayTtft({ requests: requestsFromRecords(rows), config: cfg() }, { sweep: [2, 4] });
  const ids = r.findings.map(f => `${f.severity}:${f.id}:${f.deployment}`);
  assert.ok(ids.includes('error:below-p99:onprem'), ids.join(' '));
  assert.ok(ids.includes('error:fallback-cut-too:cloud'));
  assert.ok(ids.includes('warning:no-fallback:cloud'));
  assert.equal(r.verdict, 'errors');
  // the configured scenario: onprem's false cuts fall back to cloud, whose median is past its 1 s deadline: errors
  const conf = r.scenarios.find(s => s.name === 'configured');
  assert.deepEqual(conf.timeoutsS, { cloud: 1, onprem: 2 });
  assert.equal(conf.erroredAfter, 5, 'two onprem false cuts reach no answer, three cloud cuts end with no fallback');
  assert.equal(conf.duplicatedPrompts, 7);
  // under 4 s everywhere the fallback hop answers: the onprem cut costs its deadline plus cloud's median
  const at2 = r.scenarios.find(s => s.name === 'every deployment at 2 s');
  assert.equal(at2.erroredAfter, 0); assert.equal(at2.falseCuts, 2);
  // a warning, not an error, when the share cut is within --max-cut
  const lenient = replayTtft({ requests: requestsFromRecords(rows), config: cfg() }, { sweep: [2], maxCutPct: 10 });
  assert.ok(lenient.findings.some(f => f.severity === 'warning' && f.id === 'below-p99' && f.deployment === 'onprem'));
  // the worst case through the chain against the request timeout
  const tight = readConfig({ model_list: [
    { model_name: 'chat', litellm_params: { api_base: 'http://onprem.internal:8000/v1', stream_ttft_timeout: 5, stream_timeout: 6 } },
    { model_name: 'backup', litellm_params: { api_base: 'https://cloud.example/v1', stream_ttft_timeout: 3 } },
    { model_name: 'nolimit', litellm_params: { stream_ttft_timeout: 3, timeout: 4 } },
    { model_name: 'nolimit-fb', litellm_params: {} },
  ], router_settings: { fallbacks: [{ chat: ['backup'] }, { nolimit: ['nolimit-fb'] }], num_retries: 1 } }, { sites: { 'onprem.internal:8000': 'onprem', 'cloud.example': 'cloud' } });
  const t = replayTtft({ requests: requestsFromRecords(rows), config: tight }, { sweep: [4] });
  assert.ok(t.findings.some(f => f.id === 'chain-exceeds-timeout' && f.deployment === 'onprem' && /8 s of deadlines, past the 6 s/.test(f.message)));
  assert.ok(!t.findings.some(f => f.id === 'no-fallback'), 'retries allowed');
  assert.ok(t.findings.some(f => f.id === 'no-traffic' && f.deployment === 'nolimit (model_list[2])'));
  assert.ok(!t.findings.some(f => f.id === 'chain-exceeds-timeout' && /nolimit/.test(f.deployment)), 'an unbounded hop has no worst case');
});

test('configured values that are off, unresolved or untimed; default fallbacks; retries in the group', () => {
  const config = readConfig({ model_list: [
    { model_name: 'a', litellm_params: { stream_ttft_timeout: 0 }, model_info: { id: 'a1' } },
    { model_name: 'b', litellm_params: { stream_ttft_timeout: 'os.environ/B_TTFT' }, model_info: { id: 'b1' } },
    { model_name: 'c', litellm_params: { stream_ttft_timeout: 2 }, model_info: { id: 'c1' } },
    { model_name: 'd', litellm_params: { stream_ttft_timeout: 0.2 }, model_info: { id: 'd1' } },
  ], router_settings: { default_fallbacks: ['d'], num_retries: 0 } });
  const rows = [...ok('a1', [100]), ...ok('b1', [100]), { request: 'c-x', deployment: 'c1', elapsedMs: 50, outcome: 'succeeded' }, ...ok('d1', [500, 600])];
  const r = replayTtft({ requests: requestsFromRecords(rows), config }, { timeout: 1, minSamples: 1 });
  const ids = r.findings.map(f => `${f.severity}:${f.id}:${f.deployment}`);
  for (const x of ['info:disabled:a1', 'info:env-reference:b1', 'warning:no-timing:c1', 'error:fallback-cut-too:d1', 'warning:unknown-timing:c1']) assert.ok(ids.includes(x), `${x} in ${ids.join(' ')}`);
  assert.ok(!ids.some(x => x.includes('no-fallback')), 'default_fallbacks count as a fallback');
  // retries: a cut on the last attempt is re-sent within its own group
  const retry = readConfig({ model_list: [{ model_name: 'g', litellm_params: {}, model_info: { id: 'g1' } }], router_settings: { num_retries: 1 } });
  const rr = replayTtft({ requests: requestsFromRecords(ok('g1', [100, 100, 3000])), config: retry }, { timeout: 1 });
  assert.equal(rr.scenarios[0].erroredAfter, 0); assert.equal(rr.scenarios[0].duplicatedPrompts, 1);
  assert.equal(rr.scenarios[0].clientFirstContentMs.after.p99, 1100);
  // a deployment the config does not name: a cut is unresolved
  const other = replayTtft({ requests: requestsFromRecords(ok('zz', [3000])), config: retry }, { timeout: 1 });
  assert.equal(other.scenarios[0].falseCutsUnresolved, 1);
  // a fallback group with no timed traffic: unknown
  const blind = readConfig({ model_list: [{ model_name: 'p', model_info: { id: 'p1' } }, { model_name: 'q', model_info: { id: 'q1' } }], router_settings: { fallbacks: [{ p: ['q'] }] } });
  assert.equal(replayTtft({ requests: requestsFromRecords(ok('p1', [3000])), config: blind }, { timeout: 1 }).scenarios[0].unknown, 1);
  // num_retries unknown and no fallback: unknown, not an error
  const silent = readConfig({ model_list: [{ model_name: 'p', model_info: { id: 'p1' } }] });
  assert.equal(replayTtft({ requests: requestsFromRecords(ok('p1', [3000])), config: silent }, { timeout: 1 }).scenarios[0].unknown, 1);
});

test('a fallbacks "*" entry is the generic fallback: taken by groups with no entry of their own, after default_fallbacks', () => {
  // LiteLLM v1.60.0 get_fallback_model_group: a group's own entry first, then the last "*" entry; the Router appends
  // default_fallbacks as one more "*", so it wins over a "*" the config writes
  const star = '*';
  const model_list = [
    { model_name: 'chat', litellm_params: { stream_ttft_timeout: 1 }, model_info: { id: 'c1' } },
    { model_name: 'own', litellm_params: { stream_ttft_timeout: 1 }, model_info: { id: 'o1' } },
    { model_name: 'backup', litellm_params: {}, model_info: { id: 'b1' } },
    { model_name: 'other', litellm_params: {}, model_info: { id: 'x1' } },
  ];
  const c = readConfig({ model_list, router_settings: { fallbacks: [{ own: [] }, { [star]: ['backup'] }], num_retries: 0 } });
  assert.deepEqual([...c.fallbacks], [['own', []]], '"*" is not a group');
  assert.deepEqual(c.defaultFallbacks, ['backup']);
  assert.equal(c.defaultFrom, '"*"');
  // chat's cut falls back through "*" to backup's median; own's empty entry overrides "*": its cut ends in an error
  const rows = [...ok('c1', [3000]), ...ok('o1', [3000], 'own'), ...ok('b1', [400, 400, 400])];
  const r = replayTtft({ requests: requestsFromRecords(rows), config: c }, { timeout: 1 });
  assert.equal(r.scenarios[0].erroredAfter, 1);
  assert.equal(r.scenarios[0].falseCutsUnresolved, 0);
  const ids = r.findings.map(f => `${f.id}:${f.deployment}`);
  assert.ok(ids.includes('no-fallback:o1') && !ids.includes('no-fallback:c1'), ids.join(' '));
  // default_fallbacks, when set, is the last "*" and wins
  const both = readConfig({ model_list, router_settings: { default_fallbacks: ['other'], fallbacks: [{ [star]: ['backup'] }] } });
  assert.deepEqual([both.defaultFallbacks, both.defaultFrom], [['other'], 'default_fallbacks']);
  // a "*" target that misses its own deadline is named as the "*" fallback
  const slow = readConfig({ model_list: [model_list[0], { model_name: 'backup', litellm_params: { stream_ttft_timeout: 0.2 }, model_info: { id: 'b1' } }], litellm_settings: { fallbacks: [{ [star]: ['backup'] }] } });
  const s = replayTtft({ requests: requestsFromRecords([...ok('c1', [100]), ...ok('b1', [500, 600])]), config: slow }, { timeout: 1, minSamples: 1 });
  assert.match(s.findings.find(f => f.id === 'fallback-cut-too').message, /^Fallback target of \("\*"\)/);
});

test('the patch: recommended values as a model_list fragment that parses', () => {
  const config = readConfig({ model_list: [{ model_name: 'chat model', model_info: { id: 'dep 1' } }] });
  const r = replayTtft({ requests: requestsFromRecords([...many('dep 1', 25), ...many('x', 2)]), config }, { sweep: [1, 2] });
  const y = patchYaml(r, config);
  assert.match(y, /^# stream_ttft_timeout per deployment/);
  assert.deepEqual(parseYaml(y), { model_list: [{ model_name: 'chat model', litellm_params: { stream_ttft_timeout: 1 }, model_info: { id: 'dep 1' } }] });
  const none = replayTtft({ requests: requestsFromRecords(many('x', 2)) }, { timeout: 1 });
  assert.deepEqual(parseYaml(patchYaml(none)), { model_list: [] });
  const bare = replayTtft({ requests: requestsFromRecords(many('site-a', 20)) }, { timeout: 1 });
  assert.deepEqual(parseYaml(patchYaml(bare)), { model_list: [{ model_name: 'site-a', litellm_params: { stream_ttft_timeout: 1 } }] });
});

test('CLI: the example records and config, text and JSON, --fail, --patch-out', () => {
  const base = ['--input', EX('ttft-attempts.csv'), '--config', EX('ttft-litellm.yaml'), '--sites', EX('ttft-sites.json')];
  const t = run(...base);
  assert.equal(t.status, 0, t.stderr);
  assert.match(t.stdout, /onprem-vllm\s+60\s+\d+\s+3300\s+1\s+4 s/);
  assert.match(t.stdout, /error\s+below-p99\s+onprem-vllm/);
  const patch = path.join(tmp, 'patch.yaml');
  const j = run(...base, '--json', '--fail', '--patch-out', patch);
  assert.equal(j.status, 3, j.stderr);
  const r = JSON.parse(j.stdout);
  assert.equal(r.kind, 'aiinfra.hybrid.ttft-timeout'); assert.equal(r.source, 'records'); assert.equal(r.patch, patch);
  assert.deepEqual(r.counts, { error: 3, warning: 3, info: 1 });
  assert.deepEqual(parseYaml(fs.readFileSync(patch, 'utf8')).model_list.map(m => [m.model_name, m.litellm_params.stream_ttft_timeout]), [['summarize', 2], ['chat', 4]]);
  assert.match(run(...base, '--patch-out', patch).stdout, /Wrote the recommended values/);
  // JSON lines and an {attempts} object read the same
  const rows = fs.readFileSync(EX('ttft-attempts.csv'), 'utf8').trim().split('\n').slice(1).map(l => { const [request, deployment, fc, el, outcome] = l.split(','); return { request, deployment, firstContentMs: fc === '' ? null : Number(fc), elapsedMs: Number(el), outcome }; });
  fs.writeFileSync(path.join(tmp, 'a.jsonl'), rows.map(x => JSON.stringify(x)).join('\n'));
  fs.writeFileSync(path.join(tmp, 'a.json'), JSON.stringify({ attempts: rows }));
  const viaJsonl = JSON.parse(run('--input', path.join(tmp, 'a.jsonl'), '--json').stdout), viaObj = JSON.parse(run('--input', path.join(tmp, 'a.json'), '--json').stdout);
  assert.deepEqual(viaJsonl.deployments, viaObj.deployments);
  assert.equal(viaJsonl.deployments.find(d => d.deployment === 'onprem-vllm').recommended.timeoutS, 4);
  // a JSON config reads the same as YAML
  fs.writeFileSync(path.join(tmp, 'c.json'), JSON.stringify(parseYaml(fs.readFileSync(EX('ttft-litellm.yaml'), 'utf8'))));
  assert.deepEqual(JSON.parse(run('--input', EX('ttft-attempts.csv'), '--config', path.join(tmp, 'c.json'), '--sites', EX('ttft-sites.json'), '--json').stdout).counts, r.counts);
});

test('CLI: a LiteLLM OTLP export with --sites', () => {
  const r = run('--input', EX('ttft-litellm-trace.json'), '--sites', EX('ttft-sites.json'), '--sweep', '2,4', '--min-samples', '1', '--json');
  assert.equal(r.status, 0, r.stderr);
  const x = JSON.parse(r.stdout);
  assert.equal(x.source, 'litellm-otlp');
  assert.deepEqual(x.deployments.map(d => [d.deployment, d.attempts, d.recommended.timeoutS]), [['neocloud-vllm', 1, 2], ['onprem-vllm', 3, 4]]);
  assert.equal(x.input.engineBasisAttempts, 0);
  assert.doesNotMatch(r.stdout, /internal|\.example/, 'site names only, no hostnames');
  const wrapped = path.join(tmp, 'wrapped.json');
  fs.writeFileSync(wrapped, JSON.stringify({ otlp: [JSON.parse(fs.readFileSync(EX('ttft-litellm-trace.json'), 'utf8'))] }));
  assert.equal(JSON.parse(run('--input', wrapped, '--sites', EX('ttft-sites.json'), '--json').stdout).input.attempts, 4);
  const arr = path.join(tmp, 'arr.json');
  fs.writeFileSync(arr, JSON.stringify([JSON.parse(fs.readFileSync(EX('ttft-litellm-trace.json'), 'utf8'))]));
  assert.equal(JSON.parse(run('--input', arr, '--json').stdout).deployments[0].deployment, 'unmapped');
  assert.equal(run('--input', arr, '--service', 'other').status, 1, 'no gateway spans for that service: nothing to replay');
});

test('CLI: usage errors exit 1 with a message; --help prints the usage', () => {
  const cases = [[[], /--input is required/], [['--input', EX('ttft-attempts.csv'), '--service', 'x'], /--service applies/],
    [['--input', EX('ttft-attempts.csv'), '--sweep', '1,,2'], /--sweep takes seconds/], [['--input', EX('ttft-attempts.csv'), '--timeout', 'x'], /--timeout takes a number/],
    [['--input', EX('ttft-attempts.csv'), '--timeout', '1', '--sweep', '2'], /not both/], [['--input', EX('ttft-attempts.csv'), '--max-cut', '-1'], /max-cut/],
    [['--input', EX('ttft-attempts.csv'), '--min-samples', '1.5'], /min-samples/], [['--input', EX('ttft-litellm.yaml')], /expected a list of attempts/]];
  for (const [args, re] of cases) { const r = run(...args); assert.equal(r.status, 1, args.join(' ')); assert.match(r.stderr, /^hybrid ttft-timeout: /); assert.match(r.stderr, re); }
  const h = run('--help');
  assert.equal(h.status, 0); assert.match(h.stdout, /aiinfra hybrid ttft-timeout/); assert.match(h.stdout, /TTFT-TIMEOUT\.md/);
});
