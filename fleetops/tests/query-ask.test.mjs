// fleetops query ask: plain-English questions become queries in the language, run on the same engine. Every golden
// question checks the queries it became and that each answer's rows are exactly what running that query gives; the
// user's two questions are checked word for word; names are never guessed; the API, the CLI, MCP's command and the
// hosted page's bundled engine answer the same.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DataStore } from '../src/store.mjs';
import { MemStore } from '../src/memstore.mjs';
import { loadExample } from '../src/query/example.mjs';
import { loadRecords } from '../src/query/load.mjs';
import { ask, METRICS, EXAMPLES } from '../src/query/ask.mjs';
import { compose, fmtValue } from '../src/query/answer.mjs';
import { parse } from '../src/query/parse.mjs';
import { run } from '../src/query/engine.mjs';
import { answer } from '../src/query/handle.mjs';
import * as Catalog from '../src/query/catalog.mjs';
import { QUERY_HTML, SCRIPT } from '../src/query/page.mjs';
import { bundle } from '../build-infrascry.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'tools/fleetops.mjs');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fq-ask-'));
const store = new DataStore(dir);
loadExample(store);
const one = q => q.replace(/\n\| /g, ' | ');
// a result without its timing (elapsedMs differs run to run)
const still = x => JSON.parse(JSON.stringify(x, (k, v) => (k === 'elapsedMs' ? 0 : v)));

// [question, intent, [the queries it becomes, in order]]
const GOLDEN = [
  ["WHAT is the TTFT is EU region", "value", [
    "FROM serving | SINCE 1d | WHERE region = \"eu-west\" | SUMMARIZE windows = count(ttftP99), best_window = min(ttftP99), worst_window = max(ttftP99), window_s = max(windowS), last = max(t) BY pool | SORT worst_window DESC",
    "FROM request | SINCE 1d | WHERE pool = \"chat-eu\" | SUMMARIZE requests = count(ttft), p50 = p50(ttft), p95 = p95(ttft), p99 = p99(ttft)"
  ]],
  ["identify time where TTFT degrades and help me understand if its related to concurrent sessions or large context window", "degradation", [
    "FROM serving | SINCE 1d | DEGRADATIONS ttftP99 BY pool | SORT start",
    "FROM serving | SINCE 1d | DRIVERS ttftP99 FROM running, islMean BY pool",
    "FROM serving | SINCE 1d | WHERE pool = \"chat-eu\" | SELECT t, pool, ttftP99, running | SORT t"
  ]],
  ["What is the TTFT in EU?", "value", [
    "FROM serving | SINCE 1d | WHERE region = \"eu-west\" | SUMMARIZE windows = count(ttftP99), best_window = min(ttftP99), worst_window = max(ttftP99), window_s = max(windowS), last = max(t) BY pool | SORT worst_window DESC",
    "FROM request | SINCE 1d | WHERE pool = \"chat-eu\" | SUMMARIZE requests = count(ttft), p50 = p50(ttft), p95 = p95(ttft), p99 = p99(ttft)"
  ]],
  ["what is TTFT in europe", "value", [
    "FROM serving | SINCE 1d | WHERE region = \"eu-west\" | SUMMARIZE windows = count(ttftP99), best_window = min(ttftP99), worst_window = max(ttftP99), window_s = max(windowS), last = max(t) BY pool | SORT worst_window DESC",
    "FROM request | SINCE 1d | WHERE pool = \"chat-eu\" | SUMMARIZE requests = count(ttft), p50 = p50(ttft), p95 = p95(ttft), p99 = p99(ttft)"
  ]],
  ["TTFT in eu-west", "value", [
    "FROM serving | SINCE 1d | WHERE region = \"eu-west\" | SUMMARIZE windows = count(ttftP99), best_window = min(ttftP99), worst_window = max(ttftP99), window_s = max(windowS), last = max(t) BY pool | SORT worst_window DESC",
    "FROM request | SINCE 1d | WHERE pool = \"chat-eu\" | SUMMARIZE requests = count(ttft), p50 = p50(ttft), p95 = p95(ttft), p99 = p99(ttft)"
  ]],
  ["TTFT for pool chat-eu", "value", [
    "FROM serving | SINCE 1d | WHERE pool = \"chat-eu\" | SUMMARIZE windows = count(ttftP99), best_window = min(ttftP99), worst_window = max(ttftP99), window_s = max(windowS), last = max(t) BY pool | SORT worst_window DESC",
    "FROM request | SINCE 1d | WHERE pool = \"chat-eu\" | SUMMARIZE requests = count(ttft), p50 = p50(ttft), p95 = p95(ttft), p99 = p99(ttft)"
  ]],
  ["p50 TTFT in EU", "value", [
    "FROM serving | SINCE 1d | WHERE region = \"eu-west\" | SUMMARIZE windows = count(ttftP50), best_window = min(ttftP50), worst_window = max(ttftP50), window_s = max(windowS), last = max(t) BY pool | SORT worst_window DESC",
    "FROM request | SINCE 1d | WHERE pool = \"chat-eu\" | SUMMARIZE requests = count(ttft), p50 = p50(ttft), p95 = p95(ttft), p99 = p99(ttft)"
  ]],
  ["median time to first token in the US", "value", [
    "FROM serving | SINCE 1d | WHERE region = \"us-west\" | SUMMARIZE windows = count(ttftP50), best_window = min(ttftP50), worst_window = max(ttftP50), window_s = max(windowS), last = max(t) BY pool | SORT worst_window DESC",
    "FROM request | SINCE 1d | WHERE pool IN (\"chat-70b\", \"embed\", \"docs-us\") | SUMMARIZE requests = count(ttft), p50 = p50(ttft), p95 = p95(ttft), p99 = p99(ttft)"
  ]],
  ["average TTFT in EU", "value", [
    "FROM serving | SINCE 1d | WHERE region = \"eu-west\" | SUMMARIZE windows = count(ttftP99), best_window = min(ttftP99), worst_window = max(ttftP99), window_s = max(windowS), last = max(t) BY pool | SORT worst_window DESC",
    "FROM request | SINCE 1d | WHERE pool = \"chat-eu\" | SUMMARIZE requests = count(ttft), p50 = p50(ttft), p95 = p95(ttft), p99 = p99(ttft)"
  ]],
  ["Compare TTFT in EU vs US", "compare", [
    "FROM serving | SINCE 1d | WHERE region IN (\"eu-west\", \"us-west\") | SUMMARIZE windows = count(ttftP99), best_window = min(ttftP99), worst_window = max(ttftP99), window_s = max(windowS), last = max(t) BY region | SORT worst_window DESC"
  ]],
  ["TTFT by region", "value", [
    "FROM serving | SINCE 1d | SUMMARIZE windows = count(ttftP99), best_window = min(ttftP99), worst_window = max(ttftP99), window_s = max(windowS), last = max(t) BY region | SORT worst_window DESC"
  ]],
  ["Which pools have the worst TTFT?", "top", [
    "FROM serving | SINCE 1d | SUMMARIZE value = max(ttftP99) BY pool | SORT value DESC | LIMIT 10"
  ]],
  ["top 2 pools by TTFT", "top", [
    "FROM serving | SINCE 1d | SUMMARIZE value = max(ttftP99) BY pool | SORT value DESC | LIMIT 2"
  ]],
  ["best TTFT by pool", "top", [
    "FROM serving | SINCE 1d | SUMMARIZE value = min(ttftP99) BY pool | SORT value | LIMIT 10"
  ]],
  ["TTFT over time by pool", "trend", [
    "FROM serving | SINCE 1d | SUMMARIZE value = max(ttftP99) BY time = bin(t, 3600), pool | SORT pool, time"
  ]],
  ["TTFT over time in EU", "trend", [
    "FROM serving | SINCE 1d | WHERE region = \"eu-west\" | SUMMARIZE value = max(ttftP99) BY time = bin(t, 3600) | SORT time"
  ]],
  ["hourly TTFT for docs-us", "trend", [
    "FROM serving | SINCE 1d | WHERE pool = \"docs-us\" | SUMMARIZE value = max(ttftP99) BY time = bin(t, 3600) | SORT time"
  ]],
  ["When did TTFT degrade?", "degradation", [
    "FROM serving | SINCE 1d | DEGRADATIONS ttftP99 BY pool | SORT start",
    "FROM serving | SINCE 1d | DRIVERS ttftP99 FROM running, queued, islMean, kvUsage, rate, oslMean BY pool",
    "FROM serving | SINCE 1d | WHERE pool = \"chat-eu\" | SELECT t, pool, ttftP99, kvUsage | SORT t"
  ]],
  ["When did TTFT degrade, and was it concurrency or context length?", "degradation", [
    "FROM serving | SINCE 1d | DEGRADATIONS ttftP99 BY pool | SORT start",
    "FROM serving | SINCE 1d | DRIVERS ttftP99 FROM running, islMean BY pool",
    "FROM serving | SINCE 1d | WHERE pool = \"chat-eu\" | SELECT t, pool, ttftP99, running | SORT t"
  ]],
  ["why is TTFT high in eu-west", "degradation", [
    "FROM serving | SINCE 1d | WHERE region = \"eu-west\" | DEGRADATIONS ttftP99 BY pool | SORT start",
    "FROM serving | SINCE 1d | WHERE region = \"eu-west\" | DRIVERS ttftP99 FROM running, queued, islMean, kvUsage, rate, oslMean BY pool",
    "FROM serving | SINCE 1d | WHERE region = \"eu-west\" AND pool = \"chat-eu\" | SELECT t, pool, ttftP99, kvUsage | SORT t"
  ]],
  ["did TTFT spike in docs-us because of long prompts", "degradation", [
    "FROM serving | SINCE 1d | WHERE pool = \"docs-us\" | DEGRADATIONS ttftP99 BY pool | SORT start",
    "FROM serving | SINCE 1d | WHERE pool = \"docs-us\" | DRIVERS ttftP99 FROM islMean BY pool",
    "FROM serving | SINCE 1d | WHERE pool = \"docs-us\" | SELECT t, pool, ttftP99, islMean | SORT t"
  ]],
  ["is TPOT related to KV cache usage", "degradation", [
    "FROM serving | SINCE 1d | DEGRADATIONS tpotP99 BY pool | SORT start",
    "FROM serving | SINCE 1d | DRIVERS tpotP99 FROM kvUsage BY pool",
    "FROM serving | SINCE 1d | WHERE pool = \"chat-70b\" | SELECT t, pool, tpotP99 | SORT t"
  ]],
  ["TTFT degradation related to GPU temperature", "degradation", [
    "FROM serving | SINCE 1d | DEGRADATIONS ttftP99 BY pool | SORT start",
    "FROM serving | SINCE 1d | DRIVERS ttftP99 FROM running, queued, islMean, kvUsage, rate, oslMean BY pool",
    "FROM serving | SINCE 1d | WHERE pool = \"chat-eu\" | SELECT t, pool, ttftP99, kvUsage | SORT t"
  ]],
  ["queue depth in chat-eu", "value", [
    "FROM serving | SINCE 1d | WHERE pool = \"chat-eu\" | SUMMARIZE windows = count(queued), avg = avg(queued), peak = max(queued), low = min(queued) BY pool | SORT peak DESC"
  ]],
  ["KV cache usage in chat-eu over the last 2 hours", "value", [
    "FROM serving | SINCE 2h | WHERE pool = \"chat-eu\" | SUMMARIZE windows = count(kvUsage), avg = avg(kvUsage), peak = max(kvUsage), low = min(kvUsage) BY pool | SORT peak DESC"
  ]],
  ["concurrency in EU in the last 3 hours", "value", [
    "FROM serving | SINCE 3h | WHERE region = \"eu-west\" | SUMMARIZE windows = count(running), avg = avg(running), peak = max(running), low = min(running) BY pool | SORT peak DESC"
  ]],
  ["end to end latency", "value", [
    "FROM request | SINCE 1d | SUMMARIZE requests = count(e2e), p50 = p50(e2e), p95 = p95(e2e), p99 = p99(e2e) BY pool | SORT p99 DESC"
  ]],
  ["How many GPU faults in the last 24 hours?", "value", [
    "FROM log | SINCE 1d | WHERE severity IN (\"hard\", \"soft\") | SUMMARIZE faults = count(), last = max(t) BY node | SORT faults DESC"
  ]],
  ["xid errors by node", "value", [
    "FROM log | SINCE 1d | WHERE contains(code, \"XID\") | SUMMARIZE faults = count(), last = max(t) BY node | SORT faults DESC"
  ]],
  ["Hottest GPUs", "top", [
    "FROM device | SINCE 1d | SUMMARIZE value = max(tempC) BY node, gpu | SORT value DESC | LIMIT 10"
  ]],
  ["GPU power by node", "value", [
    "FROM device | SINCE 1d | SUMMARIZE windows = count(powerW), avg = avg(powerW), peak = max(powerW), low = min(powerW) BY node | SORT peak DESC"
  ]],
  ["Gateway spend by model", "value", [
    "FROM gateway | SINCE 1d | SUMMARIZE total = sum(spend), windows = count(spend) BY model | SORT total DESC"
  ]],
  ["how much did we spend yesterday", "value", [
    "FROM gateway | BETWEEN \"2026-11-30T00:00:00Z\" AND \"2026-12-01T00:00:00Z\" | SUMMARIZE total = sum(spend), windows = count(spend) BY model | SORT total DESC"
  ]],
  ["requests shed by pool", "value", [
    "FROM flow | SINCE 1d | SUMMARIZE total = sum(shed), windows = count(shed) BY pool | SORT total DESC"
  ]],
  ["what is the TTFT in APAC", "value", []],
  ["TTFT in production", "value", []],
  ["TTFT in chat", "value", [
    "FROM serving | SINCE 1d | WHERE pool IN (\"chat-70b\", \"chat-eu\") | SUMMARIZE windows = count(ttftP99), best_window = min(ttftP99), worst_window = max(ttftP99), window_s = max(windowS), last = max(t) BY pool | SORT worst_window DESC",
    "FROM request | SINCE 1d | WHERE pool IN (\"chat-70b\", \"chat-eu\") | SUMMARIZE requests = count(ttft), p50 = p50(ttft), p95 = p95(ttft), p99 = p99(ttft)"
  ]],
  ["tell me a joke", "none", []],
  ["TTFT in EU please frobnicate", "value", [
    "FROM serving | SINCE 1d | WHERE region = \"eu-west\" | SUMMARIZE windows = count(ttftP99), best_window = min(ttftP99), worst_window = max(ttftP99), window_s = max(windowS), last = max(t) BY pool | SORT worst_window DESC",
    "FROM request | SINCE 1d | WHERE pool = \"chat-eu\" | SUMMARIZE requests = count(ttft), p50 = p50(ttft), p95 = p95(ttft), p99 = p99(ttft)"
  ]],
  ["TTFT since 2026-12-01T02:00", "value", [
    "FROM serving | BETWEEN \"2026-12-01T02:00:00Z\" AND \"2026-12-01T03:00:01Z\" | SUMMARIZE windows = count(ttftP99), best_window = min(ttftP99), worst_window = max(ttftP99), window_s = max(windowS), last = max(t) BY pool | SORT worst_window DESC",
    "FROM request | BETWEEN \"2026-12-01T02:00:00Z\" AND \"2026-12-01T02:55:01Z\" | SUMMARIZE requests = count(ttft), p50 = p50(ttft), p95 = p95(ttft), p99 = p99(ttft)"
  ]],
];

test('goldens: each question becomes these queries, and its results are exactly what running them gives', () => {
  assert.ok(GOLDEN.length >= 30);
  for (const [q, intent, queries] of GOLDEN) {
    const a = ask(store, q);
    assert.equal(a.intent, intent, q);
    assert.deepEqual(a.runs.map(r => one(r.query)), queries, q);
    assert.ok(a.answer.length, `${q}: an answer`);
    for (const r of a.runs) {
      assert.equal(r.error, undefined, `${q}: ${r.error}`);
      assert.deepEqual(r.result.rows, run(store, parse(r.query)).rows, `${q}: ${r.purpose} = running its query`);
      assert.deepEqual(parse(r.query), r.tree, `${q}: the text and the tree are the same query`);
    }
    if (queries.length) { assert.equal(a.query, a.runs[0].query); assert.deepEqual(a.tree, a.runs[0].tree); }
  }
});

test('the user\'s questions, word for word', () => {
  const v = ask(store, 'WHAT is the TTFT is EU region');
  assert.deepEqual(v.answer, [
    'In eu-west, pool chat-eu, over the 24 h to 2026-12-01 03:00 UTC, TTFT p99 per 5-minute window ranged from 0.43 s to 2.73 s across 36 windows.',
    'These are p99s of each window from the serving engine, not a p99 over requests.',
    'Over 12 requests in pool chat-eu, TTFT was p50 0.43 s, p95 2.08 s and p99 2.26 s (exact, from request records).']);
  assert.ok(v.interpretation.some(x => x === 'Where: region eu-west (from "EU").'), v.interpretation.join('\n'));
  // the same numbers as the two queries it shows
  assert.deepEqual(v.runs[0].result.rows[0], { pool: 'chat-eu', windows: 36, best_window: 0.43, worst_window: 2.73, window_s: 300, last: Catalog.latestT(store, 'serving') });
  assert.equal(v.runs[1].result.rows[0].requests, 12);
  const d = ask(store, 'identify time where TTFT degrades and help me understand if its related to concurrent sessions or large context window');
  assert.deepEqual(d.answer, [
    'TTFT p99 in pool chat-eu degraded 01:25–01:50 UTC (5 windows, peak 2.73 s at 01:50, 5.8× its 0.47 s baseline).',
    'TTFT p99 in pool chat-70b degraded 00:45–01:05 UTC (4 windows, peak 3.8 s at 01:05, 5.4× its 0.7 s baseline).',
    'TTFT p99 in pool docs-us degraded 02:05–02:30 UTC (5 windows, peak 2.85 s at 02:30, 4.4× its 0.66 s baseline).',
    'In pool chat-eu, concurrent requests (running) rose with it (ρ 0.82, 2.7× higher in degraded windows) and mean prompt length (islMean) showed no relation (ρ 0.11, about the same in degraded windows).',
    'In pool chat-70b, these records carry no concurrent requests (running) or mean prompt length (islMean), so they cannot be compared.',
    'In pool docs-us, mean prompt length (islMean) rose with it (ρ 0.86, 7.7× higher in degraded windows) and concurrent requests (running) showed no relation (ρ −0.03, about the same in degraded windows).',
    'This is correlation over one window, not proof of cause; check queued and kvUsage next.']);
  // the two demo pools give the two different verdicts
  const v2 = (pool, f) => d.runs[1].result.rows.find(r => r.pool === pool && r.driver === f).verdict;
  assert.equal(v2('chat-eu', 'running'), 'moves with it'); assert.equal(v2('chat-eu', 'islMean'), 'no relation');
  assert.equal(v2('docs-us', 'islMean'), 'moves with it'); assert.equal(v2('docs-us', 'running'), 'no relation');
  assert.deepEqual(d.chart, { kind: 'degradation', series: 2, episodes: 0, group: 'chat-eu', groupField: 'pool', metric: 'ttftP99', driver: 'running', metricLabel: 'TTFT p99', driverLabel: 'concurrent requests (running)', unit: 's' });
  assert.ok(d.runs[0].result.notes.some(n => /median/.test(n)) && d.runs[1].result.notes.some(n => /correlation/i.test(n)));
});

test('names are never guessed: no match runs nothing and lists what there is; several matches are all used and listed', () => {
  const a = ask(store, 'what is the TTFT in APAC');
  assert.equal(a.unsupported, true); assert.deepEqual(a.runs, []);
  assert.match(a.answer[0], /no region or site .* matching 'APAC'.*regions: us-west, eu-west/);
  assert.match(ask(store, 'TTFT in production').answer[0], /matching 'production'.*Nothing was run/);
  const b = ask(store, 'TTFT in chat');
  assert.match(one(b.runs[0].query), /WHERE pool IN \("chat-70b", "chat-eu"\)/);
  assert.ok(b.interpretation.some(x => /"chat" matched 2 pools: chat-70b, chat-eu \(all included\)/.test(x)));
  // "us" is a region only when it is written US or follows "in"; "show us" is not a place
  assert.match(one(ask(store, 'median time to first token in the US').runs[0].query), /region = "us-west"/);
  assert.doesNotMatch(one(ask(store, 'show us the TTFT').runs[0].query), /us-west/);
});

test('what it does not understand is listed, not dropped; a question with nothing to measure gets suggestions', () => {
  const a = ask(store, 'TTFT in EU please frobnicate');
  assert.deepEqual(a.unknown, ['frobnicate']);
  assert.ok(a.interpretation.some(x => x === "I didn't understand: 'frobnicate' (left out)."));
  const n = ask(store, 'tell me a joke');
  assert.equal(n.unsupported, true); assert.equal(n.intent, 'none'); assert.deepEqual(n.runs, []);
  assert.equal(n.suggestions.saved.length, 3); assert.deepEqual(n.suggestions.questions, EXAMPLES.slice(0, 3));
  assert.deepEqual(n.unknown, ['joke']);
  assert.throws(() => ask(store, '  '), /needs a question/);
  assert.throws(() => ask(store, 'x'.repeat(501)), /at most 500/);
});

test('honest semantics: no percentile of window percentiles, no request percentile across regions, cross-dataset drivers named', () => {
  const a = ask(store, 'average TTFT in EU');
  assert.ok(a.notes.some(x => /average of per-window percentiles is not a percentile of requests/.test(x)));
  assert.doesNotMatch(a.runs.map(r => r.query).join('\n'), /avg\(ttftP99\)|p\d\d\(ttftP99\)/);
  const c = ask(store, 'Compare TTFT in EU vs US');
  assert.equal(c.runs.length, 1); assert.ok(c.notes.some(x => /request records carry their pool, not their region/.test(x)));
  const g = ask(store, 'TTFT degradation related to GPU temperature');
  assert.ok(g.answer.some(x => x === 'GPU temperature is in device records, not in these serving windows, so it is not compared here.'));
  assert.doesNotMatch(g.runs[1].query, /tempC/);
  const t = ask(store, 'is TPOT related to KV cache usage');
  assert.ok(t.answer.includes('In pool chat-eu, TPOT p99 did not change, so nothing moved with it.'), t.answer.join('\n'));
  assert.ok(t.chart && t.chart.group === 'chat-70b', 'one series per chart, never all pools in one line');
  const y = ask(store, 'how much did we spend yesterday');
  assert.match(y.answer[0], /no gateway records with spend .* missing data, not zero/);
});

test('every metric maps to a field the catalog has', () => {
  for (const m of METRICS) {
    assert.ok(Catalog.fieldMeta(m.dataset, m.field), `${m.key}: ${m.dataset}.${m.field}`);
    if (m.p50) assert.ok(Catalog.fieldMeta(m.dataset, m.p50));
    if (m.exact) assert.ok(Catalog.fieldMeta(m.exact.dataset, m.exact.field));
  }
  assert.equal(fmtValue(0.05, 's'), '50 ms'); assert.equal(fmtValue(2.734, 's'), '2.73 s'); assert.equal(fmtValue(0.56, 'ratio'), '56%');
  assert.equal(fmtValue(1902.3, 'tokens'), '1,902 tokens'); assert.equal(fmtValue(null, 's'), 'unknown');
  assert.deepEqual(compose({ intent: 'value', metric: METRICS[0] }, [{ purpose: 'value', error: 'boom' }]), ['The value query failed: boom']);
});

test('the API, the CLI and the hosted page answer the same; a scoped token asks only about its own records', () => {
  const direct = still(ask(store, 'When did TTFT degrade, and was it concurrency or context length?'));
  const api = answer(store, 'POST', '/api/fleet-query/ask', JSON.stringify({ question: 'When did TTFT degrade, and was it concurrency or context length?' }));
  assert.equal(api.status, 200); assert.deepEqual(still(JSON.parse(api.body)), direct);
  assert.equal(answer(store, 'POST', '/api/fleet-query/ask', '{}').status, 400);
  assert.deepEqual(JSON.parse(answer(store, 'GET', '/api/fleet-query/ask', '').body).examples, EXAMPLES);
  const cli = spawnSync(process.execPath, [CLI, 'query', 'ask', 'When did TTFT degrade, and was it concurrency or context length?', '--store', dir, '--json'], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr); assert.deepEqual(still(JSON.parse(cli.stdout).ask), direct);
  const q = spawnSync(process.execPath, [CLI, 'query', 'ask', '--question', 'What is the TTFT in EU?', '--store', dir], { encoding: 'utf8' });
  assert.equal(q.status, 0, q.stderr);
  assert.match(q.stdout, /^In eu-west, pool chat-eu, over the 24 h/); assert.match(q.stdout, /What I understood:/); assert.match(q.stdout, /== value/);
  assert.notEqual(spawnSync(process.execPath, [CLI, 'query', 'ask', '--store', dir], { encoding: 'utf8' }).status, 0);
  // the page's bundled engine, in a fresh context, on the demo fleet in memory
  const win = {};
  vm.runInNewContext(bundle(), { window: win, URL, structuredClone, Date, Math, JSON, Object, Array, Number, String, Set, Map, RegExp });
  const mem = new MemStore(); loadRecords(mem, JSON.parse(fs.readFileSync(path.join(ROOT, 'examples/query/fleet.json'), 'utf8')).records);
  for (const question of ['WHAT is the TTFT is EU region', 'identify time where TTFT degrades and help me understand if its related to concurrent sessions or large context window', 'TTFT over time by pool']) {
    const r = win.InfrascryEngine.call('POST', '/api/fleet-query/ask', JSON.stringify({ question }));
    assert.equal(r.status, 200, r.body);
    assert.deepEqual(still(JSON.parse(r.body)), still(ask(mem, question)), question);
    assert.deepEqual(still(ask(mem, question)).answer, ask(store, question).answer, `${question}: memory store = JSONL store`);
  }
  // a store a pool-scoped token sees: only chat-eu's records
  const view = { summary: () => store.summary(), days: k => store.days(k), scan: (k, o) => (function* () { for (const r of store.scan(k, o)) if (!r.pool || r.pool === 'chat-eu') yield r; })(), query(k, o) { return [...this.scan(k, o)]; }, dir: store.dir };
  const s = ask(view, 'Which pools have the worst TTFT?');
  assert.deepEqual(s.runs[0].result.rows.map(r => r.pool), ['chat-eu']);
});

test('the page: an Ask box with example questions, and answers put on the page as text, never as HTML', () => {
  assert.match(QUERY_HTML, /<input id="askq"/);
  for (const x of EXAMPLES.slice(0, 5)) assert.ok(QUERY_HTML.includes(`<button type="button">${x.replace(/&/g, '&amp;').replace(/'/g, '&#39;').replace(/"/g, '&quot;')}</button>`), x);
  assert.doesNotMatch(SCRIPT, /innerHTML|insertAdjacentHTML|outerHTML|document\.write/);
  assert.match(SCRIPT, /createElementNS\(SVGNS/);
  assert.match(SCRIPT, /'\/api\/fleet-query\/ask'/);
});
