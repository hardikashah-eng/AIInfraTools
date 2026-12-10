// fleetops query run: the language, the JSON tree, and the engine's rules (unknown is not zero, exact percentiles,
// no percentile of a percentile, no sum of a counter, budgets, the query clock), on the synthetic two-site fleet.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DataStore } from '../src/store.mjs';
import { duckdbAvailable } from '../src/parquet-store.mjs';
import { parse, checkTree, format, QueryError } from '../src/query/parse.mjs';
import { run, explain, percentile, BudgetError } from '../src/query/engine.mjs';
import { loadExample, EXAMPLE_T0 } from '../src/query/example.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), CLI = path.join(here, '..', 'tools', 'fleetops.mjs');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fq-eng-'));
let shared;
const fleet = () => { if (!shared) { shared = new DataStore(tmp()); loadExample(shared); } return shared; };
const q = (text, opts) => run(fleet(), parse(text), opts);
const T0 = EXAMPLE_T0, H = 3600;

test('parser: the text compiles to the documented tree (golden)', () => {
  const t = parse(`FROM serving AS s
    | SINCE 2h
    | WHERE s.pool IN ("chat-70b", 'embed') AND NOT s.kvUsage IS NULL OR s.rate >= -1.5
    | EXTEND slow = s.ttftP99 > 1, per = safe_ratio(s.queued, s.rate)
    | SUMMARIZE worst = max(s.ttftP99), n = count(), w = count(s.queued) BY s.pool, hour = bin(t, 1h)
    | SORT worst DESC, n
    | LIMIT 10`);
  assert.deepEqual(t, { version: 1, from: 'serving', as: 's', stages: [
    { since: 7200 },
    { where: { op: 'or', args: [
      { op: 'and', args: [{ op: 'in', args: [{ field: 's.pool' }, { lit: 'chat-70b' }, { lit: 'embed' }] }, { op: 'not', args: [{ op: 'isnull', args: [{ field: 's.kvUsage' }] }] }] },
      { op: '>=', args: [{ field: 's.rate' }, { lit: -1.5 }] }] } },
    { extend: [{ name: 'slow', expr: { op: '>', args: [{ field: 's.ttftP99' }, { lit: 1 }] } }, { name: 'per', expr: { fn: 'safe_ratio', args: [{ field: 's.queued' }, { field: 's.rate' }] } }] },
    { summarize: { aggs: [{ name: 'worst', fn: 'max', arg: { field: 's.ttftP99' } }, { name: 'n', fn: 'count' }, { name: 'w', fn: 'count', arg: { field: 's.queued' } }],
      by: [{ name: 's.pool', expr: { field: 's.pool' } }, { name: 'hour', expr: { fn: 'bin', args: [{ field: 't' }, { lit: 3600 }] } }] } },
    { sort: [{ field: 'worst', desc: true }, { field: 'n', desc: false }] },
    { limit: 10 },
  ] });
  // format() gives text that parses back to the same tree
  assert.deepEqual(parse(format(t)), t);
  assert.deepEqual(parse('from log | between "2026-12-01" and 1796090400 | where code is not null and x <> 1'), { version: 1, from: 'log', stages: [
    { between: [T0, T0 + 2 * H] }, { where: { op: 'and', args: [{ op: 'notnull', args: [{ field: 'code' }] }, { op: '!=', args: [{ field: 'x' }, { lit: 1 }] }] } }] });
  // precedence: * before +, comparison before AND
  assert.deepEqual(parse('FROM device | WHERE a + b * 2 > 3 AND c').stages[0].where,
    { op: 'and', args: [{ op: '>', args: [{ op: '+', args: [{ field: 'a' }, { op: '*', args: [{ field: 'b' }, { lit: 2 }] }] }, { lit: 3 }] }, { field: 'c' }] });
  assert.deepEqual(parse('FROM log | WHERE code NOT IN ("XID 13")').stages[0].where, { op: 'not', args: [{ op: 'in', args: [{ field: 'code' }, { lit: 'XID 13' }] }] });
  assert.equal(parse('FROM device -- a comment\n| LIMIT 1 # another').stages[0].limit, 1);
});

test('parser: errors name the line and column', () => {
  const err = (text, re) => assert.throws(() => parse(text), e => e instanceof QueryError && re.test(e.message), text);
  err('FROM device |\n  WHERE tempC >> 3', /unexpected ">" \(line 2, column 16\)/);
  err('FROM device | WHERE tempC > ', /ends too soon/);
  err('SELECT x', /expected FROM, got "SELECT" \(line 1, column 1\)/);
  err('FROM device | SINCE 5', /SINCE takes a duration .*column 21/);
  err('FROM device | FROB x', /unknown stage "FROB"/);
  err('FROM device | WHERE "open', /unterminated string \(line 1, column 21\)/);
  err('FROM device | WHERE x = "a\\q"', /unknown escape/);
  err('FROM device | WHERE p99(x) > 1', /p99\(\) is an aggregate/);
  err('FROM device | WHERE nope(x)', /unknown function nope/);
  err('FROM device | SUMMARIZE n = median(x)', /expected an aggregate/);
  err('FROM device | SUMMARIZE n = count() BY tempC * 2', /computed BY needs a name/);
  err('FROM device | SINCE 1h | SINCE 2h', /one SINCE or BETWEEN/);
  err('FROM device | LIMIT 0', /LIMIT takes a whole number/);
  err('FROM device | SINCE 500d', /up to 400d/);
  err('FROM device | BETWEEN "2026-12-02" AND "2026-12-01"', /to must be after from/);
  err('FROM device | SUMMARIZE n = count() BY n', /"n" is named twice/);
});

test('hostile input stays data: quotes, backslashes, statement tricks and prototype names', () => {
  // quotes and backslashes inside a string are a literal, nothing more
  const t = parse(`FROM log | WHERE msg = "a \\"quoted\\" \\\\ value'; DROP TABLE log; --"`);
  assert.equal(t.stages[0].where.args[1].lit, `a "quoted" \\ value'; DROP TABLE log; --`);
  assert.equal(q(`FROM log | SINCE 7d | WHERE msg = "x'; DROP TABLE log; --" | SUMMARIZE n = count()`).rows[0].n, 0);
  assert.throws(() => parse('FROM log; DROP TABLE log'), /unexpected character ";"/);
  assert.throws(() => parse('FROM log | WHERE `x` = 1'), /unexpected character "`"/);
  for (const bad of ['__proto__', 'constructor', 'prototype']) {
    assert.throws(() => parse(`FROM log | WHERE ${bad} = 1`), /not allowed as a name/);
    assert.throws(() => parse(`FROM log | WHERE a.${bad}.x = 1`), /not allowed as a name/);
    assert.throws(() => parse(`FROM log | EXTEND ${bad} = 1`), /not allowed as a name/);
    assert.throws(() => checkTree({ from: 'log', stages: [{ where: { field: `${bad}.polluted` } }] }), /not allowed/);
    assert.throws(() => checkTree({ from: 'log', stages: [{ extend: [{ name: bad, expr: { lit: 1 } }] }] }), /not allowed/);
  }
  assert.throws(() => checkTree(JSON.parse('{"from":"log","stages":[{"__proto__":{"x":1}}]}')), /exactly one of|unknown stage/);
  assert.throws(() => checkTree(JSON.parse('{"from":"log","__proto__":{"polluted":true}}')), /unknown key "__proto__"/);
  assert.throws(() => checkTree({ from: '__proto__' }), /not allowed/);
  assert.throws(() => run(fleet(), { from: 'constructor', stages: [] }), /not allowed/);
  assert.throws(() => checkTree({ from: 'log', stages: [{ where: { lit: { $where: 'x' } } }] }), /a literal is text/);
  assert.throws(() => checkTree({ from: 'log', stages: [{ where: { op: 'eval', args: [] } }] }), /unknown operator/);
  assert.throws(() => checkTree({ from: 'log', stages: [{ where: { fn: 'require', args: [{ lit: 'fs' }] } }] }), /unknown function/);
  assert.throws(() => checkTree({ from: 'log', stages: [{ where: { field: 'a', op: '=' } }] }), /unknown key "op"/);
  assert.throws(() => checkTree({ from: 'log', stages: [{ where: { lit: 1 }, limit: 3 }] }), /exactly one/);
  assert.throws(() => parse('x'.repeat(20001)), /longer than 20,000/);
  let deep = { lit: 1 };
  for (let i = 0; i < 80; i++) deep = { op: 'not', args: [deep] };
  assert.throws(() => checkTree({ from: 'log', stages: [{ where: deep }] }), /nests too deeply/);
  assert.equal({}.polluted, undefined);
  assert.equal(Object.prototype.x, undefined);
});

test('a record\'s own odd keys are data; prototype properties never resolve as fields', () => {
  const s = new DataStore(tmp());
  s.append('log', [JSON.parse(`{"t": ${T0}, "node": "n", "code": "X", "class": "info", "toString": "own"}`)]);
  const r = run(s, parse('FROM log | SINCE 1h | EXTEND own = toString, h = hasOwnProperty | SELECT own, h, valueOf'));
  assert.deepEqual(r.rows, [{ own: 'own', h: null, valueOf: null }]);
});

test('the query clock: --at, or the dataset\'s latest record; SINCE counts back from it', () => {
  const r = q('FROM log | SINCE 1h | SUMMARIZE n = count()');
  assert.deepEqual(r.clock, { at: T0 + 5400, iso: '2026-12-01T01:30:00.000Z', from: 'latest log record' });
  assert.equal(r.rows[0].n, 6, '(clock-1h, clock] = (T0+1800, T0+5400]: the two XIDs at exactly T0+1800 are out');
  assert.equal(q('FROM log | SINCE 1h | SUMMARIZE n = count()', { at: T0 + 2000 }).rows[0].n, 3);
  assert.equal(q('FROM log | SINCE 1h | SUMMARIZE n = count()', { at: T0 + 2000 }).clock.from, '--at');
  // BETWEEN is [from, to)
  assert.equal(q(`FROM log | BETWEEN ${T0 + 1800} AND ${T0 + 3600} | SUMMARIZE n = count()`).rows[0].n, 6, '[T0+1800, T0+3600): both at 1800 in, the one at 3600 out');
  const empty = run(new DataStore(tmp()), parse('FROM log | SINCE 1h'));
  assert.equal(empty.clock, null);
  assert.deepEqual(empty.rows, []);
  assert.match(empty.warnings.join(' '), /empty in this store/);
  assert.match(q('FROM log | LIMIT 1').warnings.join(' '), /no SINCE or BETWEEN: the last 24 h/);
});

test('unknown is not zero: missing values fail comparisons (also under NOT) and are counted when skipped', () => {
  const where = w => q(`FROM device | SINCE 1d | WHERE node = "neo-gpu-01" AND gpu = "3" AND ${w} | SUMMARIZE n = count()`).rows[0].n;
  assert.equal(where('tempC > 0'), 0);
  assert.equal(where('NOT (tempC > 1000)'), 0, 'NOT of unknown is unknown');
  assert.equal(where('tempC IS NULL'), 13);
  assert.equal(where('(tempC > 0 OR powerW > 0)'), 13, 'unknown OR true is true');
  const r = q('FROM device | SINCE 1d | SUMMARIZE t = avg(tempC), n = count(tempC), all = count()');
  assert.equal(r.rows[0].n, 91);
  assert.equal(r.rows[0].all, 104);
  assert.match(r.warnings.join(' '), /t = avg\(…\): 13 row\(s\) had no value/);
  assert.match(q('FROM device | SINCE 1d | WHERE nothing > 1').warnings.join(' '), /no scanned device record has "nothing": it is missing here, not zero/);
  // a string GPU index compares with a number
  assert.equal(q('FROM device | SINCE 1d | WHERE gpu = 3 | SUMMARIZE n = count()').rows[0].n, 26);
  // division by zero gives no value and a note
  const z = q('FROM device | SINCE 1d | WHERE node = "sd-gpu-01" AND gpu = "0" | EXTEND r = powerW / eccDbeTotal | SUMMARIZE m = max(r)');
  assert.match(z.warnings.join(' '), /division\(s\) by zero/);
});

test('percentiles are exact over raw values (checked against an independent oracle)', () => {
  const oracle = (xs, p) => { const s = [...xs].sort((a, b) => a - b), h = (s.length - 1) * p, l = Math.floor(h); return s[l] + (s[Math.min(l + 1, s.length - 1)] - s[l]) * (h - l); };
  const ttft = JSON.parse(fs.readFileSync(path.join(here, '..', 'examples', 'query', 'fleet.json'), 'utf8')).records.request.map(r => r.ttft);
  const r = q('FROM request | SINCE 1d | SUMMARIZE p50 = p50(ttft), p95 = p95(ttft), p99 = p99(ttft), mx = max(ttft)');
  for (const [k, p] of [['p50', 0.5], ['p95', 0.95], ['p99', 0.99]]) assert.ok(Math.abs(r.rows[0][k] - oracle(ttft, p)) < 1e-12, k);
  assert.equal(r.rows[0].mx, 3.4);
  assert.equal(percentile([1, 2, 3, 4], 0.5), 2.5);
  assert.equal(percentile([7], 0.99), 7);
  assert.equal(percentile([], 0.5), null);
  assert.equal(r.columns.find(c => c.name === 'p99').unit, 's');
});

test('no percentile or mean of a percentile; no sum of a cumulative counter', () => {
  assert.throws(() => q('FROM serving | SUMMARIZE x = p99(ttftP99)'), /already a percentile over a window/);
  assert.throws(() => q('FROM serving AS s | SUMMARIZE x = avg(s.ttftP99)'), /already a percentile/);
  assert.throws(() => q('FROM device | SUMMARIZE x = sum(eccDbeTotal)'), /cumulative counter/);
  assert.throws(() => q('FROM memtier | SUMMARIZE x = avg(hitTokens)'), /cumulative counter/);
  // what the messages suggest works
  assert.equal(q('FROM serving | SINCE 1d | SUMMARIZE worst = max(ttftP99) BY pool | SORT worst DESC').rows[0].worst, 3.8);
  const grew = q('FROM device | SINCE 1d | WHERE eccDbeTotal IS NOT NULL | SUMMARIZE hi = max(eccDbeTotal), lo = min(eccDbeTotal) BY node, gpu | EXTEND grew = hi - lo | WHERE grew > 0');
  assert.deepEqual(grew.rows, [{ node: 'sd-gpu-01', gpu: '0', hi: 3, lo: 0, grew: 3 }]);
});

test('budgets: scan and rows can only be lowered; running out is an error, never a partial aggregate', () => {
  assert.throws(() => q('FROM device | SINCE 1d | SUMMARIZE n = count()', { maxScan: 50 }), e => e instanceof BudgetError && /scanned more than 50 records/.test(e.message));
  const t = q('FROM device | SINCE 1d', { maxRows: 5 });
  assert.equal(t.status, 'truncated');
  assert.equal(t.rows.length, 5);
  assert.match(t.warnings.join(' '), /104 rows; returned the first 5/);
  assert.equal(q('FROM device | SINCE 1d | LIMIT 5').status, 'complete', 'a LIMIT asked for is not a truncation');
  const big = explain(parse('FROM device'), { maxRows: 1e9, maxScan: 1e12, deadlineMs: 1e9 });
  assert.deepEqual(big.budgets, { maxScan: 2_000_000, maxRows: 10_000, deadlineMs: 10_000 });
  assert.throws(() => q('FROM device', { maxRows: -1 }), /positive number/);
  // the deadline is checked while scanning
  const slow = { dir: 'slow', days: () => [], summary: () => ({ device: { to: T0, records: 1 } }),
    *scan() { for (let i = 0; i < 200000; i++) { const e = Date.now() + 0.02; while (Date.now() < e) { /* busy */ } yield { t: T0, node: 'n', gpu: String(i) }; } } };
  assert.throws(() => run(slow, parse('FROM device | SINCE 1h | SUMMARIZE n = count()'), { deadlineMs: 5 }), e => e instanceof BudgetError && /deadline/.test(e.message));
});

test('rows, select, sort and columns: nested fields, nulls last, stable ties, units', () => {
  const r = q('FROM request | SINCE 1d | SELECT traceId, stages.queue, ttft | SORT stages.queue DESC | LIMIT 2');
  assert.deepEqual(r.rows, [{ traceId: 'tr-3', 'stages.queue': 2.8, ttft: 3.4 }, { traceId: 'tr-2', 'stages.queue': 2.4, ttft: 2.9 }]);
  assert.deepEqual(r.columns, [{ name: 'traceId', type: 'string' }, { name: 'stages.queue', type: 'number' }, { name: 'ttft', type: 'number', unit: 's' }]);
  assert.equal(r.grain, 'one inference request');
  const s = q('FROM device | SINCE 1d | WHERE node = "neo-gpu-01" AND t = 1796083200 | SORT tempC DESC | SELECT gpu, tempC');
  assert.deepEqual(s.rows.map(x => x.gpu), ['2', '1', '0', '3'], 'the GPU without a temperature sorts last');
  const raw = q('FROM job | SINCE 1d | WHERE status = "failed" | EXTEND mins = (end - start) / 60 | SORT mins');
  assert.deepEqual(raw.rows.map(x => [x.job, x.mins]), [['train-n', 35], ['etl-7', 50], ['etl-8', 50]]);
  assert.equal(raw.rows[0].source, 'sacct', 'raw rows keep the record');
  const g = q('FROM job | SINCE 1d | SUMMARIZE n = count() BY status, cause | SORT n DESC, status');
  assert.deepEqual(g.rows[0], { status: 'failed', cause: 'app', n: 2 });
  assert.equal(g.grain, 'one row per status, cause');
  assert.deepEqual(q('FROM job | SINCE 1d | WHERE status = "nope" | SUMMARIZE n = count()').rows, [{ n: 0 }], 'an aggregate over nothing is one row');
  assert.deepEqual(q('FROM job | SINCE 1d | WHERE status = "nope" | SUMMARIZE n = count() BY status').rows, []);
  assert.equal(q('FROM device | SINCE 1d | SUMMARIZE h = count_distinct(node), g = count_distinct(gpu)').rows[0].h, 2);
  assert.equal(q('FROM log | SINCE 7d | WHERE contains(msg, "fallen off") | SUMMARIZE n = count()').rows[0].n, 1);
});

test('the JSON tree and the text are the same query', () => {
  const text = 'FROM gateway AS g | SINCE 1d | WHERE g.spend > 0 | SUMMARIZE spend = sum(g.spend) BY g.model | SORT spend DESC';
  const tree = { from: 'gateway', as: 'g', stages: [{ since: '1d' }, { where: { op: '>', args: [{ field: 'g.spend' }, { lit: 0 }] } },
    { summarize: { aggs: [{ name: 'spend', fn: 'sum', arg: { field: 'g.spend' } }], by: [{ name: 'g.model', expr: { field: 'g.model' } }] } }, { sort: [{ field: 'spend', desc: true }] }] };
  const a = q(text), b = run(fleet(), tree);
  assert.deepEqual(a.rows, b.rows);
  assert.deepEqual(a.rows, [{ 'g.model': 'gpt-5', spend: 170 }, { 'g.model': 'claude-sonnet', spend: 120 }]);
  assert.equal(a.text, b.text);
  assert.equal(tree.stages[0].since, '1d', 'run() does not change the caller\'s tree');
});

test('CLI: query run --query / --json-query / --explain; errors exit non-zero with the position', () => {
  const dir = tmp();
  loadExample(new DataStore(dir));
  const cli = (...a) => spawnSync(process.execPath, [CLI, 'query', 'run', '--store', dir, ...a], { encoding: 'utf8' });
  const r = cli('--query', 'FROM job | SINCE 1d | SUMMARIZE n = count() BY status', '--json');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).query.rows.find(x => x.status === 'failed'), { status: 'failed', n: 3 });
  const f = path.join(dir, 'q.json');
  fs.writeFileSync(f, JSON.stringify({ from: 'job', stages: [{ since: '1d' }, { summarize: { aggs: [{ name: 'n', fn: 'count' }] } }] }));
  assert.equal(JSON.parse(cli('--json-query', f, '--json').stdout).query.rows[0].n, 5);
  const x = cli('--query', 'FROM job | LIMIT 2', '--explain', '--json');
  assert.deepEqual(JSON.parse(x.stdout).explain.stages, ['limit']);
  const text = cli('--query', 'FROM job | SINCE 1d | SUMMARIZE n = count() BY status');
  assert.match(text.stdout, /status\s+n\n/);
  const bad = cli('--query', 'FROM job | WHERE ;');
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /unexpected character ";" \(line 1, column 18\)/);
  assert.match(cli('--query', 'x', '--file', f).stderr, /exactly one of/);
  assert.match(cli('--query', 'FROM job', '--at', 'yesterday').stderr, /--at takes a time/);
});

test('parquet backend answers the same', { skip: !duckdbAvailable() && 'npm install --no-save @duckdb/node-api@2.0.1-r.1 to run' }, async () => {
  const { ParquetStore } = await import('../src/parquet-store.mjs');
  const s = new ParquetStore(tmp());
  loadExample(s);
  for (const text of ['FROM device | SINCE 1d | SUMMARIZE t = max(tempC), n = count(tempC) BY node | SORT node', 'FROM log | BETWEEN "2026-12-01T00:30:00Z" AND "2026-12-01T01:00:00Z" | SELECT code, node | SORT code']) {
    assert.deepEqual(run(s, parse(text)).rows, q(text).rows, text);
  }
  s.close();
});
