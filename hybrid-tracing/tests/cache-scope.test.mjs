import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { timeMs, hitValue, requestsFromRows, readCacheConfig, replay, replayScopes, KIND, BACKPORTS } from '../src/cache-scope.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const EX = f => path.join(here, '..', 'examples', f);
const CLI = path.join(here, '..', 'tools', 'hybrid.mjs');
const run = (...args) => spawnSync(process.execPath, [CLI, 'cache-scope', ...args], { encoding: 'utf8' });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-'));
const write = (name, body) => { const f = path.join(tmp, name); fs.writeFileSync(f, body); return f; };

// a request at second s: caller, team, cache key, hit, cost
let n = 0;
const q = (s, caller, team, cacheKey, hit, { cost = hit ? 0 : 0.01, saved = null, group = 'chat' } = {}) =>
  ({ row: ++n, id: `r${n}`, t: s * 1000, caller, team, cacheKey, hit, cost, saved, group });
const ids = (findings) => findings.map(f => f.id).sort();

test('times: epoch seconds as StandardLoggingPayload writes them, milliseconds, ISO with or without a zone', () => {
  assert.equal(timeMs(1798027200.25), 1798027200250);
  assert.equal(timeMs(1798027200250), 1798027200250);
  assert.equal(timeMs('1798027200'), 1798027200000);
  assert.equal(timeMs('2026-12-23T12:00:00'), Date.parse('2026-12-23T12:00:00Z'), 'spend logs write UTC without a zone');
  assert.equal(timeMs('2026-12-23T13:00:00+01:00'), Date.parse('2026-12-23T12:00:00Z'));
  for (const v of [undefined, null, '', 'soon', NaN, {}]) assert.equal(timeMs(v), null);
});

test('cache_hit: booleans, True/False text, 1/0; anything else is an error naming the row', () => {
  for (const v of [true, 'True', 'true', '1', 1, 'hit']) assert.equal(hitValue(v, 'x'), true);
  for (const v of [false, 'False', 'false', '0', 0, 'miss', 'None']) assert.equal(hitValue(v, 'x'), false);
  for (const v of [undefined, null, '']) assert.equal(hitValue(v, 'x'), null);
  assert.throws(() => hitValue('maybe', 'row 3'), /row 3: cache_hit should be true or false/);
  assert.throws(() => hitValue(2, 'row 1'), /cache_hit/);
});

test('rows: StandardLoggingPayload, spend-log rows and plain rows', () => {
  const [p] = requestsFromRows([{ id: 'a', startTime: 1798027200, cache_hit: true, hidden_params: { cache_key: 'k1' }, response_cost: 0, saved_cache_cost: 0.02,
    model_group: 'chat', metadata: { user_api_key_hash: 'h1', user_api_key_team_id: 'search' } }]);
  assert.deepEqual([p.id, p.t, p.caller, p.team, p.cacheKey, p.hit, p.cost, p.saved, p.group], ['a', 1798027200000, 'h1', 'search', 'k1', true, 0, 0.02, 'chat']);
  const [s] = requestsFromRows({ data: [{ request_id: 'b', startTime: '2026-12-23T12:00:00', api_key: 'h2', team_id: 't', cache_hit: 'False', cache_key: 'k2', spend: '0.5', model_group: 'embed' }] });
  assert.deepEqual([s.id, s.caller, s.team, s.cacheKey, s.hit, s.cost, s.group], ['b', 'h2', 't', 'k2', false, 0.5, 'embed']);
  const [r] = requestsFromRows([{ t: 5, key: 'k', cacheKey: 'c', cacheHit: 'true', cost: 1 }]);
  assert.deepEqual([r.caller, r.team, r.cacheKey, r.hit, r.group], ['k', null, 'c', true, '(none)']);
  assert.throws(() => requestsFromRows('x'), /expected a list/);
  assert.throws(() => requestsFromRows([3]), /row 1: expected an object/);
  assert.throws(() => requestsFromRows([{ t: 1, cost: -1 }]), /row 1: cost should be a cost ≥ 0/);
  assert.throws(() => requestsFromRows([{ t: 1, saved_cache_cost: 'lots' }]), /saved_cache_cost/);
});

test('config: cache type and kind, exact_cache_scope, per-model cache, mode', () => {
  const c = readCacheConfig({ litellm_settings: { cache: true, cache_params: { type: 'redis', exact_cache_scope: 'team', mode: 'default_off' } } });
  assert.deepEqual([c.cache, c.type, c.kind, c.scope, c.mode], [true, 'redis', 'exact', 'team', 'default_off']);
  assert.equal(readCacheConfig({ litellm_settings: { cache: true, cache_params: { type: 'qdrant-semantic' } } }).kind, 'semantic');
  const d = readCacheConfig({ model_list: [{ model_name: 'chat', litellm_params: { cache: { ttl: 60 } } }, { model_name: 'x', litellm_params: { cache: false } }, 'junk'] });
  assert.deepEqual([d.cache, d.type, d.kind, d.scope, d.perModel], [false, null, 'exact', null, ['chat']]);
  assert.throws(() => readCacheConfig({ litellm_settings: { cache_params: { exact_cache_scope: 'org' } } }), /expected key or team/);
  assert.throws(() => readCacheConfig([]), /LiteLLM proxy config/);
});

test('replay: a hit from another key is lost once, then the key has its own entry', () => {
  const rs = [q(1, 'a', 'T', 'k', false), q(2, 'b', 'T', 'k', true), q(3, 'b', 'T', 'k', true), q(4, 'a', 'T', 'k', true)];
  const key = replay(rs, 'key');
  assert.equal(key.kept, 2);
  assert.deepEqual(key.lost.map(x => x.t), [2000], 'b loses its first hit, then hits its own entry');
  assert.equal(replay(rs, 'team').lost.length, 0, 'same team shares the entry');
  assert.throws(() => replay(rs, 'org'), /expected key or team/);
});

test('replay: no team falls back to per key; no identity shares nothing', () => {
  const rs = [q(1, 'a', null, 'k', false), q(2, 'b', null, 'k', true), q(3, null, null, 'k', true), q(4, null, null, 'k', true)];
  assert.equal(replay(rs, 'team').lost.length, 3);
  assert.equal(replay(rs, 'key').lost.length, 3);
  // a team named like a key never collides with that key's entries
  const c = [q(1, 'x', null, 'k', false), q(2, 'y', 'x', 'k', true)];
  assert.equal(replay(c, 'team').lost.length, 1);
});

test('report: lost hits priced from saved_cache_cost, else the request that wrote the entry; team keeps same-team hits', () => {
  const rs = [q(1, 'a', 'T', 'k1', false, { cost: 0.2 }), q(2, 'b', 'T', 'k1', true), q(3, 'c', 'U', 'k1', true, { saved: 0.3 }),
    q(4, 'a', 'T', 'k2', false, { cost: 0 }), q(5, 'b', 'T', 'k2', true, { group: 'embed' }), q(6, 'a', 'T', 'k1', true)];
  const r = replayScopes({ requests: rs });
  assert.equal(r.kind, KIND);
  const [key, team] = r.scopes;
  assert.deepEqual([key.scope, key.hits, key.kept, key.lost, key.extraCost, key.unpriced, key.pricedFromSaved], ['key', 4, 1, 3, 0.5, 1, 1]);
  assert.deepEqual([team.scope, team.kept, team.lost, team.extraCost], ['team', 3, 1, 0.3]);
  assert.equal(key.lostPctOfHits, 75);
  assert.equal(key.lostPctOfRequests, 50);
  assert.deepEqual(r.recommendation.scope, 'team');
  assert.deepEqual(ids(r.findings), ['lost-hits', 'team-keeps', 'unpriced']);
  assert.equal(r.findings.find(f => f.id === 'lost-hits').severity, 'error', '50% of the requests become provider calls, over the 5% default');
  assert.match(r.findings.find(f => f.id === 'lost-hits').message, new RegExp(`the default from v1.114.0, and v${BACKPORTS.join(', v')}`));
  assert.deepEqual(r.groups.map(g => [g.group, g.requests, g.hits, g.key.lost, g.team.lost]), [['chat', 5, 3, 2, 1], ['embed', 1, 1, 1, 0]]);
  assert.deepEqual(r.callers.map(c => [c.caller, c.team, c.hits, c.lostKey, c.lostTeam]), [['b', 'T', 2, 2, 0], ['c', 'U', 1, 1, 1], ['a', 'T', 1, 0, 0]]);
  assert.equal(r.input.from, new Date(1000).toISOString());
  assert.equal(replayScopes({ requests: rs }, { top: 1 }).callers.length, 1);
  assert.equal(replayScopes({ requests: rs }, { top: 1 }).callersWithHits, 3);
});

test('report: under the threshold it is a warning; a configured team scope is evaluated as configured', () => {
  const rs = [q(1, 'a', 'T', 'k', false), q(2, 'b', 'U', 'k', true), ...Array.from({ length: 30 }, (_, i) => q(10 + i, 'a', 'T', `m${i}`, false))];
  const w = replayScopes({ requests: rs });
  assert.equal(w.findings.find(f => f.id === 'lost-hits').severity, 'warning');
  assert.equal(w.recommendation.scope, 'key', 'team scope keeps nothing here');
  assert.match(w.findings.find(f => f.id === 'lost-hits').advice, /Budget for the extra calls/);
  const config = readCacheConfig({ litellm_settings: { cache: true, cache_params: { type: 'redis', exact_cache_scope: 'team' } } });
  const t = replayScopes({ requests: rs, config }, { maxLostPct: 0 });
  assert.equal(t.settings.evaluated, 'team');
  const f = t.findings.find(x => x.id === 'lost-hits');
  assert.equal(f.severity, 'error');
  assert.match(f.message, /exact_cache_scope: team \(configured\)/);
  assert.equal(replayScopes({ requests: rs, config }, { scope: 'key' }).settings.evaluated, 'key', '--scope overrides the config');
});

test('report: semantic cache, cache off, opt-in mode, no hits', () => {
  const rs = [q(1, 'a', 'T', 'k', false), q(2, 'b', 'U', 'k', true)];
  const sem = replayScopes({ requests: rs, config: readCacheConfig({ litellm_settings: { cache: true, cache_params: { type: 'redis-semantic' } } }) });
  assert.deepEqual(ids(sem.findings), ['semantic-cache']);
  assert.equal(sem.settings.applies, false);
  assert.equal(sem.counts.error, 0);
  const off = replayScopes({ requests: rs, config: readCacheConfig({ litellm_settings: { cache_params: { mode: 'default_off' } } }) });
  assert.ok(ids(off.findings).includes('cache-off'));
  assert.ok(ids(off.findings).includes('opt-in-cache'));
  const none = replayScopes({ requests: [q(1, 'a', 'T', 'k', false)] });
  assert.deepEqual(ids(none.findings), ['no-hits']);
  assert.equal(none.recommendation.scope, 'key');
  const empty = replayScopes({ requests: [] });
  assert.equal(empty.input.from, null);
});

test('report: rows it cannot replay are counted and said', () => {
  const rs = [q(1, 'a', 'T', 'k', false), q(2, null, null, 'k', true), { ...q(3, 'b', 'T', null, true) }, { ...q(0, 'b', 'T', 'k', true), t: null }];
  const r = replayScopes({ requests: rs });
  assert.deepEqual([r.input.rows, r.input.replayed, r.input.noTime, r.input.noCacheKey, r.input.hitsNoKey], [4, 2, 1, 1, 1]);
  assert.ok(['no-identity', 'no-cache-key', 'no-time'].every(id => ids(r.findings).includes(id)));
  assert.ok(r.callers.some(c => c.caller === '(no identity)'));
});

test('options are checked', () => {
  const requests = [q(1, 'a', 'T', 'k', false)];
  assert.throws(() => replayScopes({ requests }, { maxLostPct: 101 }), /--max-lost must be a percentage/);
  assert.throws(() => replayScopes({ requests }, { maxLostPct: NaN }), /--max-lost/);
  assert.throws(() => replayScopes({ requests }, { top: 0 }), /--top must be a whole number/);
  assert.throws(() => replayScopes({ requests }, { top: 1.5 }), /--top/);
  assert.throws(() => replayScopes({ requests }, { scope: 'org' }), /--scope takes key or team/);
});

test('CLI: the example, as text and JSON, --fail, --help and errors', () => {
  const text = run('--input', EX('cache-scope-logs.jsonl'), '--config', EX('cache-scope-litellm.yaml'));
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /Exact cache scope replay: 28 of 28 requests with a cache key, 23 cache hits, 4 callers in 2 teams/);
  assert.match(text.stdout, /scope key\s+hits kept 8\/23\s+lost 15/);
  assert.match(text.stdout, /recommended: exact_cache_scope team/);
  assert.match(text.stdout, /error\s+lost-hits/);
  const r = JSON.parse(run('--input', EX('cache-scope-logs.jsonl'), '--config', EX('cache-scope-litellm.yaml'), '--json').stdout);
  assert.equal(r.kind, KIND);
  assert.deepEqual(r.scopes.map(s => s.lost), [15, 10]);
  assert.equal(r.config.type, 'redis');
  assert.equal(run('--input', EX('cache-scope-logs.jsonl'), '--fail').status, 3);
  assert.equal(run('--input', EX('cache-scope-logs.jsonl'), '--fail', '--max-lost', '60').status, 0);
  const jcfg = write('c.json', JSON.stringify({ litellm_settings: { cache: true, cache_params: { type: 'local', exact_cache_scope: 'team' } } }));
  const csv = write('rows.csv', 't,key,team,cacheKey,cacheHit,cost\n1,a,T,k,False,0.1\n2,b,T,k,True,0\n');
  const c = run('--input', csv, '--config', jcfg, '--top', '1');
  assert.equal(c.status, 0, c.stderr);
  assert.match(c.stdout, /exact_cache_scope team/);
  assert.match(c.stdout, /scope team\s+hits kept 1\/1/);
  assert.match(run('--help').stdout, /aiinfra hybrid cache-scope --input FILE/);
  const err = (args, re) => { const x = run(...args); assert.equal(x.status, 1); assert.match(x.stderr, re); assert.match(x.stderr, /^hybrid cache-scope: /); };
  err([], /--input is required/);
  err(['--input', csv, '--max-lost', 'x'], /--max-lost takes a number/);
  err(['--input', csv, '--max-lost', ' '], /--max-lost takes a number/);
  err(['--input', csv, '--top', '0'], /--top must be/);
  err(['--input', csv, '--scope', 'org'], /--scope takes key or team/);
  err(['--input', write('bad.csv', 't,cacheHit\n1,perhaps\n')], /row 1: cache_hit/);
});
