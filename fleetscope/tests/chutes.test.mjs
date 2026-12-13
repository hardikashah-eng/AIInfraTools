// Chutes ("A Year in LLM Serving", HarvardMadSys/chutes_workload, CC BY 4.0): reading its trace, the per-replica
// balance, the recorded-vs-simulated comparison on a replay, and calibrating a pool with a fixed first-token overhead.
// fixtures/chutes-trace.csv holds 12 rows of the released trace, unchanged (CC BY 4.0, Harvard MadSys).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const require = createRequire(import.meta.url);
const IN = require('../src/ingest.js'), E = require('../src/engine.js'), TP = require('../src/templates.js'), K = require('../src/calibrate.js'), P = require('../src/plan.js');
const fx = f => readFileSync(new URL('./fixtures/' + f, import.meta.url), 'utf8');
const tool = t => new URL('../tools/' + t, import.meta.url).pathname;
const run = (t, a) => spawnSync(process.execPath, [tool(t), ...a], { encoding: 'utf8' });
const near = (a, b, tol) => assert.ok(Math.abs(a - b) <= tol, `${a} vs ${b}`);
const V3 = '154ad01c-a431-5744-83c8-651215124360';

test('Chutes CSV: started_at, it, ot, ct, ttft; end-to-end from completed_at; calls without tokens are named, not "unreadable"', () => {
  const r = IN.parseTrace(fx('chutes-trace.csv'));
  assert.equal(r.format, 'Chutes trace CSV');
  assert.equal(r.trace.length, 9, 'nine chat calls carry prompt and output tokens');
  assert.deepEqual([r.trace[0].isl, r.trace[0].osl], [5048, 276]);
  near(r.trace[0].ttft, 0.895, 1e-9);
  near(r.trace[0].e2e, 7.583818, 1e-3); // completed_at - started_at
  assert.equal(r.trace[2].ttft, undefined, 'non-streamed calls record no TTFT');
  assert.equal(r.trace[0].cached, undefined, 'ct is empty in this window: no cache hits claimed');
  assert.equal(r.trace[0].session, 'u3_0052501');
  assert.ok(r.notes.some(n => /skipped 2 get_models, 1 chat_stream \(no prompt or output tokens\)/.test(n)), r.notes.join('; '));
  assert.ok(!r.notes.some(n => /unreadable/.test(n)));
  assert.equal(r.stats.instances.count, 9);
  // relative timestamps (elapsed since the trace began, stored from 1970) rebase to t = 0 like any other
  assert.equal(r.trace[0].t, 0);
});

test('--where keeps one model of a multi-model trace; a missing column, no match or JSON input are errors', () => {
  const r = IN.parseTrace(fx('chutes-trace.csv'), { where: ['chute_id=' + V3] });
  assert.equal(r.trace.length, 5);
  assert.ok(r.notes.some(n => n.startsWith('kept 5 rows where chute_id=' + V3)));
  const both = IN.parseTrace(fx('chutes-trace.csv'), { where: ['chute_id=de510462-c319-543b-9c67-00bcf807d2a7', 'function_name=chat'] });
  assert.equal(both.trace.length, 4, 'filters are and-ed');
  assert.ok(both.notes[0].includes('chute_id=de510462-c319-543b-9c67-00bcf807d2a7 and function_name=chat'));
});

test('--where errors', () => {
  assert.throws(() => IN.parseTrace(fx('chutes-trace.csv'), { where: ['nope=1'] }), /No column "nope"/);
  assert.throws(() => IN.parseTrace(fx('chutes-trace.csv'), { where: ['chute_id=none'] }), /No rows match chute_id=none/);
  assert.throws(() => IN.parseTrace(fx('chutes-trace.csv'), { where: ['chute_id'] }), /COLUMN=VALUE/);
  assert.throws(() => IN.parseTrace(fx('openai-gateway.jsonl'), { where: ['a=b'] }), /this file is JSON/);
  // a CSV with end times but no function column keeps its end-to-end derivation and skips nothing by name
  const g = IN.parseTrace('timestamp,input_tokens,output_tokens,finished_at\n10,100,10,12.5\n11,100,10,\n12,0,0,13\n');
  near(g.trace[0].e2e, 2.5, 1e-9); assert.equal(g.trace[1].e2e, undefined);
  assert.ok(g.notes.some(n => /1 unreadable record/.test(n)));
});

test('instance balance: max/mean and CV of requests and prompt tokens; none for one or no replica', () => {
  const b = IN.instanceBalance([{ isl: 100, instance: 'a' }, { isl: 100, instance: 'a' }, { isl: 400, instance: 'b' }, { isl: 10 }]);
  assert.equal(b.count, 2); assert.equal(b.busiest, 'b');
  assert.equal(b.requests.maxOverMean, 1.333); assert.equal(b.promptTokens.maxOverMean, 1.333); assert.equal(b.promptTokens.cv, 0.333);
  assert.equal(IN.instanceBalance([{ isl: 1, instance: 'a' }]), null);
  assert.equal(IN.instanceBalance([{ isl: 1 }]), null);
  const even = IN.instanceBalance([{ isl: 5, instance: 'a' }, { isl: 5, instance: 'b' }]);
  assert.equal(even.requests.maxOverMean, 1); assert.equal(even.requests.cv, 0);
});

test('convert-trace: --where and the instance summary; canonical CSV keeps e2e', () => {
  const dir = mkdtempSync(join(tmpdir(), 'chutes-')), src = join(dir, 'c.csv'), out = join(dir, 'o.csv');
  writeFileSync(src, fx('chutes-trace.csv'));
  const r = run('convert-trace.mjs', [src, '-o', out, '--where', 'chute_id=' + V3]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /^Chutes trace CSV: 5 requests/);
  assert.match(r.stderr, /5 instances, the busiest at [\d.]+x the mean prompt tokens/);
  const back = IN.parseTrace(readFileSync(out, 'utf8')).trace;
  assert.equal(back.length, 5); assert.ok(back.every(x => x.e2e > 0 && x.ttft > 0));
  const bad = run('convert-trace.mjs', [src, '--where', 'chute_id=none']);
  assert.equal(bad.status, 1); assert.match(bad.stderr, /No rows match/);
  const noval = run('convert-trace.mjs', [src, '--where']);
  assert.equal(noval.status, 1); assert.match(noval.stderr, /--where needs a value/);
});

// a one-pool graph (On-prem H100 from the burst template) fed by a trace
function onePool() {
  const g = TP.TEMPLATES.find(t => t.id === 'burst').build();
  g.nodes = g.nodes.filter(n => n.id !== 'lk' && n.id !== 'neo');
  g.edges = g.edges.filter(e => e.to !== 'lk' && e.to !== 'neo' && e.from !== 'lk');
  const src = g.nodes.find(n => n.type === 'trace'); src.cfg.trace = 'steady';
  return g;
}
const lookup = (k, s) => E.scaleTrace(E.genTrace(k, 7), s || 1, 7);

test('a fixed first-token overhead delays TTFT and the end, not TPOT, and uses no GPU', () => {
  const g = onePool(), base = E.simulate(E.compileGraph(g, lookup).spec).summary;
  g.nodes.find(n => n.id === 'on').cfg.calibOverheadS = 0.5;
  const s = E.compileGraph(g, lookup).spec;
  assert.equal(s.pools[0].overheadS, 0.5);
  const o = E.simulate(s).summary;
  near(o.ttftP50 - base.ttftP50, 0.5, 0.02);
  near(o.tpotP99, base.tpotP99, 1e-6);
  g.nodes.find(n => n.id === 'on').cfg.calibOverheadS = -3;
  assert.equal(E.compileGraph(g, lookup).spec.pools[0].overheadS, 0, 'negative overheads are ignored');
});

test('ttftLine: intercept and slope from binned medians; null when too few or too alike', () => {
  const pairs = Array.from({ length: 200 }, (_, i) => ({ tok: 1000 + i * 100, ttft: 0.8 + 0.0001 * (1000 + i * 100) }));
  const l = K.ttftLine(pairs);
  near(l.intercept, 0.8, 0.01); near(l.slopePerKTok, 0.1, 0.002); assert.equal(l.bins, 8);
  assert.equal(K.ttftLine(pairs.slice(0, 20)), null);
  assert.equal(K.ttftLine(pairs.map(p => ({ tok: 5000, ttft: p.ttft }))), null);
  assert.equal(K.ttftLine([...pairs, { tok: NaN, ttft: 1 }]).bins, 8);
});

test('calibration recovers a hidden fixed overhead from a recorded trace, and leaves none when there is none', () => {
  const g = onePool(), s = E.compileGraph(g, lookup).spec;
  const truth = JSON.parse(JSON.stringify(s)); truth.pools[0].overheadS = 0.8;
  const R = E.simulate(truth);
  s.sources[0].trace = R.reqs.filter(q => isFinite(q.ttft) && isFinite(q.tFinish)).map(q => ({ t: q.t, isl: q.isl, osl: q.osl, cached: q.cached, ttft: q.ttft, e2e: q.tFinish - q.t }));
  s.sources[0].useRecordedCache = true;
  const target = K.recordedTarget(E.simulate(s), 'on');
  assert.ok(target.ttftLine && target.ttftLine.intercept > 0.6, JSON.stringify(target.ttftLine));
  const f = K.fitPool(s, 'on', target, { useSpec: true });
  near(f.calib.overheadS, 0.8, 0.15);
  assert.ok(f.acceptance.pass, JSON.stringify(f.acceptance.rows));
  // a benchmark-style target (no per-request data) never gets an overhead
  const b = K.fitPool(s, 'on', { ttftP50: target.ttftP50, tpotP50: target.tpotP50, rate: 2, windowS: 120 }, { instances: 4, iters: 2 });
  assert.equal(b.calib.overheadS, 0);
});

test('fleetscope run --trace reports the recorded comparison; calibrate fits, writes the graph, and refuses bad input', () => {
  const dir = mkdtempSync(join(tmpdir(), 'chutes-cal-'));
  const g = onePool(), s = E.compileGraph(g, lookup).spec;
  s.pools[0].overheadS = 0.6;
  const R = E.simulate(s);
  const rows = ['timestamp,input_tokens,output_tokens,ttft_s,e2e_s'].concat(R.reqs.filter(q => isFinite(q.ttft) && isFinite(q.tFinish)).map(q => [q.t.toFixed(3), q.isl, q.osl, q.ttft.toFixed(4), (q.tFinish - q.t).toFixed(4)].join(',')));
  const trace = join(dir, 'rec.csv'), graph = join(dir, 'g.json'), out = join(dir, 'cal.json');
  writeFileSync(trace, rows.join('\n') + '\n'); writeFileSync(graph, JSON.stringify(g));
  const before = run('fleetscope.mjs', ['run', '--graph', graph, '--trace', trace]);
  assert.equal(before.status, 0, before.stderr);
  assert.match(before.stdout, /Against the trace \(\d+ requests with a recorded TTFT, as drawn\): TTFT p50/);
  const j = JSON.parse(run('fleetscope.mjs', ['run', '--graph', graph, '--trace', trace, '--json']).stdout);
  assert.ok(j.fleet[0].recorded.compared > 50 && j.fleet[0].recorded.errP50 < -0.3, JSON.stringify(j.fleet[0].recorded));
  const c = run('fleetscope.mjs', ['calibrate', '--graph', graph, '--trace', trace, '-o', out, '--json']);
  assert.equal(c.status, 0, c.stderr);
  const cj = JSON.parse(c.stdout);
  assert.equal(cj.pool.id, 'on'); near(cj.calib.overheadS, 0.6, 0.15); assert.equal(cj.pass, true); assert.equal(cj.diagnosis, 'fit');
  assert.ok(cj.before.some(x => !x.pass) && cj.after.every(x => x.pass));
  const written = JSON.parse(readFileSync(out, 'utf8')).nodes.find(n => n.id === 'on').cfg;
  assert.equal(written.calibOverheadS, cj.calib.overheadS);
  const after = run('fleetscope.mjs', ['run', '--graph', out, '--trace', trace, '--json']);
  assert.ok(Math.abs(JSON.parse(after.stdout).fleet[0].recorded.errP50) < 0.1);
  const text = run('fleetscope.mjs', ['calibrate', '--graph', graph, '--trace', trace]);
  assert.match(text.stdout, /fixed first-token overhead [\d.]+ s \(recorded TTFT ≈/);
  assert.match(text.stdout, /Write the calibrated graph with -o FILE/);
  // errors: no trace, two pools without --pool, an unknown pool, a trace with no recorded TTFT, a source with no graph
  const two = join(dir, 'two.json'); writeFileSync(two, JSON.stringify(TP.TEMPLATES.find(t => t.id === 'burst').build()));
  const noTtft = join(dir, 'nottft.csv'); writeFileSync(noTtft, 'timestamp,input_tokens,output_tokens\n0,100,10\n1,100,10\n');
  for (const [a, re] of [[['calibrate', '--graph', graph], /needs --trace/], [['calibrate', '--graph', two, '--trace', trace], /2 pools; name one with --pool/],
    [['calibrate', '--graph', two, '--trace', trace, '--pool', 'zz'], /No pool "zz"/], [['calibrate', '--graph', graph, '--trace', noTtft], /has a recorded TTFT/],
    [['calibrate', '--trace', trace], /Give a source/]]) {
    const r = run('fleetscope.mjs', a); assert.equal(r.status, 2, a.join(' ')); assert.match(r.stderr, re);
  }
  const named = run('fleetscope.mjs', ['calibrate', '--graph', two, '--trace', trace, '--pool', 'On-prem H100', '--json']);
  assert.equal(named.status, 0, named.stderr); assert.equal(JSON.parse(named.stdout).pool.id, 'on');
});

test('runScenario keeps the recorded comparison only when the trace recorded latency', () => {
  const g = onePool();
  const withRec = P.runScenario({ name: 'x', graph: g }, { traceLookup: () => [{ t: 0, isl: 500, osl: 20, ttft: 0.4 }, { t: 1, isl: 800, osl: 30, ttft: 0.5 }] });
  assert.equal(withRec.fleet[0].recorded.requests, 2);
  const none = P.runScenario({ name: 'x', graph: g }, { traceLookup: () => [{ t: 0, isl: 500, osl: 20 }] });
  assert.equal(none.fleet[0].recorded, undefined);
});
