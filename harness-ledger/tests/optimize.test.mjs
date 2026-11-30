// Workload profile, prefix-cache doctor, engine metrics, the cross-layer optimizer and the one-command assessment.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { call } from '../src/record.mjs';
import { ledger } from '../src/ledger.mjs';
import { sizerSettings } from '../src/economics.mjs';
import { profile, profileText, classify, classMatcher, ratio } from '../src/profile.mjs';
import { doctor, doctorText, segments, parseRequests, diagnoseRequests, hitRates, compression } from '../src/doctor.mjs';
import { parseProm, prefixCacheFromProm } from '../src/engine-metrics.mjs';
import { advise, adviseText, fitLatency, specFactor, atFleet, gate, GOALS, prefilled } from '../src/advise.mjs';
import { assess, assessText, assessMarkdown, adviseMarkdown } from '../src/assess.mjs';
import { mixedWorkload, demoRequests, demoEngineMetrics, DEMO_CLASS_MAP } from '../src/workload-demo.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'harness-ledger.mjs');
const run = (...a) => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8', timeout: 300000 });
const demo = (() => { let r; return () => (r ||= ledger(mixedWorkload(), {})); })();
const reqLines = () => parseRequests(demoRequests().map(x => JSON.stringify(x)).join('\n'));

test('profile: the five classes, their token ratios, what bounds each, and what to change', () => {
  const P = profile(demo().calls, { classMap: DEMO_CLASS_MAP });
  const by = Object.fromEntries(P.classes.map(c => [c.class, c]));
  assert.deepEqual(P.classes.map(c => c.class), ['critical', 'realtime', 'agentic', 'reasoning', 'batch']);
  assert.equal(by.critical.by, 'class map');
  assert.equal(by.agentic.bound, 'kv-cache'); assert.ok(by.agentic.input / by.agentic.output > 50);
  assert.equal(by.reasoning.bound, 'decode'); assert.ok(by.reasoning.output > by.reasoning.input);
  assert.equal(by.realtime.bound, 'prefill');
  assert.ok(by.batch.calls >= 300);
  const ids = P.classes.flatMap(c => c.advice.map(a => a.id));
  for (const id of ['ttft-slo', 'cache-routing', 'tool-output', 'spec-decode', 'batch-api']) assert.ok(ids.includes(id), id);
  const t = profileText(P); assert.match(t, /Workload profile/); assert.match(t, /kv-cache/);
  assert.equal(ratio(10, 0), '–'); assert.equal(ratio(1, 4), '1:4.0'); assert.equal(ratio(30, 2), '15:1'); assert.equal(ratio(3, 2), '1.5:1');
});

test('classMatcher: field:glob patterns, critical first; classify falls back to the traces', () => {
  const m = classMatcher({ batch: ['session:job-*'], critical: ['harness:pay*', 'model:gpt-5'] });
  assert.equal(m([{ harness: 'payments', session: 'job-1' }]), 'critical');
  assert.equal(m([{ harness: 'x', session: 'job-1' }]), 'batch');
  assert.equal(m([{ harness: 'x', session: 's', model: 'other' }, { harness: 'x', session: 's', model: 'gpt-5' }]), 'critical');
  assert.equal(m([{ harness: 'x', session: 's' }]), null);
  assert.equal(classMatcher(null)([{}]), null);
  assert.throws(() => classMatcher({ urgent: ['harness:x'] }), /unknown class/);
  assert.throws(() => classMatcher({ batch: ['x'] }), /field:pattern/);
  const calls = [call({ t: 1, harness: 'h', session: 'a', id: 'a1', model: 'm', input: 100, output: 50 }), call({ t: 2, harness: 'nightly-eval', session: 'n1', id: 'b1', model: 'm', input: 100, output: 50 })];
  const ss = classify(calls, {}); assert.deepEqual(ss.map(s => s.cls).sort(), ['batch', 'realtime']);
});

test('doctor: request bodies — each way a prefix breaks is named, and the template lint', () => {
  const base = { model: 'm', tools: [{ name: 'a', input_schema: { x: 1, y: 2 } }, { name: 'b' }], messages: [{ role: 'system', content: 'You are helpful. Today is 2026-11-29T10:00Z.' }, { role: 'user', content: 'hi' }] };
  const grow = (r, extra) => ({ ...r, messages: [...r.messages, { role: 'assistant', content: 'ok' }, { role: 'user', content: extra }] });
  const lines = [];
  const add = (session, req, t) => lines.push({ t, session, request: req });
  add('s', base, 1); add('s', grow(base, 'next'), 2);                                                           // a full hit
  add('k', base, 1); add('k', grow({ ...base, tools: [{ name: 'a', input_schema: { y: 2, x: 1 } }, { name: 'b' }] }, 'n'), 2); // json-key-order
  add('r', base, 1); add('r', grow({ ...base, tools: [base.tools[1], base.tools[0]] }, 'n'), 2);              // tools-reordered
  add('c', base, 1); add('c', grow({ ...base, tools: [base.tools[0]] }, 'n'), 2);                              // tools-changed
  add('d', base, 1); add('d', grow({ ...base, messages: [{ role: 'system', content: 'You are helpful. Today is 2026-11-29T10:05Z.' }, base.messages[1]] }, 'n'), 2); // system-dynamic
  add('e', base, 1); add('e', grow({ ...base, messages: [{ role: 'system', content: 'You are terse.' }, base.messages[1]] }, 'n'), 2); // system-edited
  add('w', base, 1); add('w', grow({ ...base, messages: [{ role: 'system', content: 'You are  helpful.   Today is 2026-11-29T10:00Z.' }, base.messages[1]] }, 'n'), 2); // whitespace
  add('h', grow(base, 'one'), 1); add('h', grow({ ...base, messages: [base.messages[0], { role: 'user', content: 'HI' }] }, 'one'), 2); // history-edited
  add('t', grow(base, 'one'), 1); add('t', base, 2);                                                           // history-truncated
  add('m', base, 1); add('m', { ...grow(base, 'n'), model: 'other' }, 2);                                     // model-switch
  add('n', base, 1); add('n', grow({ model: 'm', messages: base.messages }, 'n'), 2);                         // tools-changed (tools dropped)
  const R = diagnoseRequests(parseRequests(lines.map(x => JSON.stringify(x)).join('\n') + '\nnot json\n{"x":1}\n'));
  const causes = Object.fromEntries(R.byCause.map(c => [c.cause, c.count]));
  for (const c of ['json-key-order', 'tools-reordered', 'tools-changed', 'system-dynamic', 'system-edited', 'whitespace', 'history-edited', 'history-truncated', 'model-switch']) assert.ok(causes[c] >= 1, c);
  assert.equal(R.pairs, 11); assert.equal(R.broken, 10);
  assert.deepEqual(R.byCause.find(c => c.cause === 'system-dynamic').patterns, ['timestamp']);
  assert.ok(R.templates.some(t => t.issues.some(i => i.issue === 'dynamic-in-prefix')));
  // anthropic-style system field, a raw request line, and segments' order
  const seg = segments({ system: [{ type: 'text', text: 'sys' }], messages: [{ role: 'user', content: 'x' }], tools: [{ name: 't' }] });
  assert.deepEqual(seg.map(s => s.kind), ['tools', 'system', 'message']);
  assert.equal(parseRequests(JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'x' }] })).length, 1);
});

test('doctor: hit rates, compression and the engine gap from the demo; text output', () => {
  const r = demo(), H = hitRates(r.calls, r.findings);
  assert.ok(H.all.hit > 0.7 && H.all.achievable > H.all.hit);
  assert.ok(H.byHarness.find(h => h.key === 'coding-agent').achievable > 0.9);
  const C = compression(r.calls, r.findings, {});
  assert.ok(C.toolCaps.some(t => t.tool === 'Read'));
  assert.ok(C.coldCompaction.sessions > 0 && C.coldCompaction.cost > 0);
  assert.ok(C.warmBreakEven.some(w => w.model === 'claude-sonnet-4-5' && w.laterCalls > 1));
  const engine = prefixCacheFromProm(demoEngineMetrics());
  const D = doctor(r.calls, r.findings, { requests: reqLines(), engine, potential: H.all.hit });
  const ids = D.advice.map(a => a.id);
  for (const id of ['prefix-stable', 'cache-lifetime', 'compact-cold', 'cap-Read', 'server-routing']) assert.ok(ids.includes(id), id);
  assert.ok(ids.some(i => i.startsWith('prefix-system-dynamic')) && ids.some(i => i.startsWith('lint-')));
  const t = doctorText(D); assert.match(t, /Prefix-cache doctor/); assert.match(t, /Engine \(vllm\)/); assert.match(t, /break/);
  const none = doctor([call({ t: 1, harness: 'h', session: 's', id: 'x', model: 'm', input: 10, output: 5 })], []);
  assert.equal(none.advice.length, 0); assert.match(doctorText(none), /doctor/);
});

test('engine metrics: vLLM counters across replicas, the older names, SGLang gauges, and nothing', () => {
  const v = prefixCacheFromProm(demoEngineMetrics());
  assert.equal(v.engine, 'vllm'); assert.ok(v.hitRate > 0.4 && v.hitRate < 0.6); assert.equal(v.replicas, 2);
  const old = prefixCacheFromProm('# HELP x\nvllm:gpu_prefix_cache_hits_total{pod="a"} 30\nvllm:gpu_prefix_cache_queries_total{pod="a"} 100\n');
  assert.equal(old.hitRate, 0.3);
  const sg = prefixCacheFromProm('sglang:cache_hit_rate{instance="a"} 0.5\nsglang:cache_hit_rate{instance="b"} 0.7\n');
  assert.equal(sg.engine, 'sglang'); assert.ok(Math.abs(sg.hitRate - 0.6) < 1e-9);
  assert.equal(prefixCacheFromProm('foo 1\n'), null);
  const byModel = prefixCacheFromProm('vllm:prefix_cache_hits_total{model_name="a"} 10\nvllm:prefix_cache_queries_total{model_name="a"} 20\nvllm:prefix_cache_hits_total{model_name="b"} 0\nvllm:prefix_cache_queries_total{model_name="b"} 20\n', { model: 'a' });
  assert.equal(byModel.hitRate, 0.5);
  assert.deepEqual(parseProm('x{a="1",b="q\\"x"} 2 1700000000\nbad line\ny NaN'), [{ name: 'x', labels: { a: '1', b: 'q\\"x' }, value: 2 }]);
});

test('latency fit: recorded TTFT, durations alone, too few calls, and a fit that cannot separate cached from fresh', () => {
  const r = demo();
  const direct = fitLatency(r.calls);
  assert.equal(direct.source, 'ttft'); assert.ok(direct.ok && direct.r2 > 0.8);
  assert.ok(Math.abs(direct.coef.fresh - 4e-5) < 1e-5, `fresh ${direct.coef.fresh}`); assert.ok(direct.coef.output > 0.01);
  const dur = fitLatency(r.calls.map(c => ({ ...c, ttftS: undefined })));
  assert.equal(dur.source, 'duration'); assert.ok(dur.ok); assert.ok(dur.coef.output > 0.011 && dur.coef.output < 0.013);
  assert.equal(fitLatency(r.calls.slice(0, 5)).ok, false);
  // long cached sessions are also slow: the fit would give a cached token more time than a fresh one
  const tied = []; for (let i = 0; i < 60; i++) { const cached = i * 1000, fr = 500 + (i % 7) * 100; const out = 50 + (i % 5) * 40; tied.push({ input: cached + fr, cacheRead: cached, output: out, durS: 0.1 + 2e-5 * fr + 5e-5 * cached + 0.01 * out }); }
  const T = fitLatency(tied); assert.ok(T.tied); assert.ok(Math.abs(T.coef.cached - 0.1 * T.coef.fresh) < 1e-12);
  assert.equal(prefilled({ input: 100, cacheRead: 30, cacheWrite: 50 }), 70);
  const flat = fitLatency(Array.from({ length: 40 }, () => ({ input: 10, cacheRead: 0, output: 10, durS: 1 })));
  assert.equal(flat.ok, false);
});

test('speculative decoding and the fleet operating point', () => {
  const memBound = specFactor({ tm: 0.01, tc: 0.001, comm: 0, ovh: 0 });
  assert.ok(memBound.factor < 0.5 && memBound.E > 2.5);
  const compBound = specFactor({ tm: 0.001, tc: 0.01, comm: 0, ovh: 0 });
  assert.ok(compBound.factor > memBound.factor);
  // a fleet far too small for the arrival rate is saturated: utilisation over 1, and the most it can serve
  const s = sizerSettings({ model: 'llama33-70b', gpu: 'H100', ttft: 2000, tpot: 50, spare: false });
  const op = atFleet(Object.assign({}, s, { avgIn: 4000, peakIn: 8000, avgOut: 400, peakOut: 800, prefixHit: 50 }), 8, 1e4);
  assert.ok(op.saturated && op.util > 1 && op.maxRps > 0);
  const ok = atFleet(Object.assign({}, s, { avgIn: 4000, peakIn: 8000, avgOut: 400, peakOut: 800, prefixHit: 50 }), 8, 0.5);
  assert.ok(!ok.saturated && ok.ttft > 0 && ok.tpot > 0 && ok.util < 1);
  const hot = atFleet(Object.assign({}, s, { avgIn: 4000, peakIn: 8000, avgOut: 400, peakOut: 800, prefixHit: 90 }), 8, 0.5);
  assert.ok(hot.ttft < ok.ttft, 'cache hits shorten prefill');
});

test('advise (hosted API): every lever, priced on the changed calls; bundles; dry run and gate', () => {
  const r = demo();
  const C = advise(r.calls, r.report, r.findings, { goal: 'cost', classMap: DEMO_CLASS_MAP });
  assert.equal(C.mode, 'api');
  const ids = C.levers.map(l => l.id);
  for (const id of ['prompt-layout', 'cache-lifetime', 'tool-output-cap', 'unused-tools']) assert.ok(ids.includes(id), id);
  assert.ok(C.levers.find(l => l.id === 'prompt-layout').effect.cost.change < -0.1);
  assert.ok(C.levers.find(l => l.id === 'prompt-layout').effect.cacheHit.change > 0);
  assert.ok(C.bundles.best.gain > C.bundles.safe.gain && C.bundles.safe.gain > 0);
  assert.ok(C.bundles.safe.levers.every(id => C.levers.find(l => l.id === id).risk === 'none'));
  assert.ok(C.notApplicable.some(x => x.id === 'step-cap'));
  const T = advise(r.calls, r.report, r.findings, { goal: 'ttft', classMap: DEMO_CLASS_MAP, apply: ['prompt-layout', 'cache-lifetime'], failIf: 'ttft>+0%,cost>+50%' });
  assert.ok(T.baseline.ttft > 0 && T.dryRun.after.ttft < T.dryRun.before.ttft);
  assert.equal(T.gate.pass, true);
  assert.ok(T.dryRun.changes.every(c => c.how && c.verify));
  assert.match(adviseText(T), /Dry run of prompt-layout \+ cache-lifetime/); assert.match(adviseText(T), /Gate: pass/);
  assert.match(adviseMarkdown(T), /\| ttft \|/);
  assert.match(adviseMarkdown(C), /No changes applied/);
  assert.throws(() => advise(r.calls, r.report, r.findings, { goal: 'speed' }), /goal/);
  assert.throws(() => advise(r.calls, r.report, r.findings, { goal: 'ttft', apply: ['nope'] }), /unknown change nope/);
  const disc = advise(r.calls, r.report, r.findings, { goal: 'cost', classMap: DEMO_CLASS_MAP, batchDiscount: 0.5 });
  assert.ok(disc.levers.find(l => l.id === 'batch-offpeak').effect.cost.change < 0); // batch is on a cheap model here: small
});

test('advise: step caps with outcomes', () => {
  const calls = [];
  for (let s = 0; s < 20; s++) for (let i = 0; i < (s < 5 ? 40 : 6); i++) calls.push(call({ t: 1_800_000_000 + s * 1000 + i * 10, harness: 'h', session: `s${s}`, id: `s${s}-${i}`, model: 'claude-sonnet-4-5', input: 5000 + i * 500, cacheRead: i ? 4000 + i * 450 : 0, cacheWrite: i ? 500 : 5000, output: 200, outcome: s < 5 ? 'failure' : 'success' }));
  const r = ledger(calls, {});
  const R = advise(r.calls, r.report, r.findings, { goal: 'cost' });
  const cap = R.levers.find(l => l.id === 'step-cap');
  assert.ok(cap, JSON.stringify(R.notApplicable)); assert.ok(cap.effect.cost.change < -0.3);
});

test('gate: percentage and absolute bounds; malformed conditions', () => {
  const D = { change: { ttft: 0.08, cost: -0.1 }, after: { gpus: 20, ttft: 500 } };
  assert.deepEqual(gate('ttft>+5%', D).fails.map(f => f.condition), ['ttft>+5%']);
  assert.equal(gate('cost>+0%,gpus<=24,ttft>=600', D).pass, false);
  assert.equal(gate('cost>=+0%,gpus>24,ttft<100,missing>1', D).pass, true);
  assert.throws(() => gate('ttft is bad', D), /--fail-if/);
});

test('advise (self-hosted): serving, model options, GPU and scheduling levers on the sizer', () => {
  const r = demo(), server = prefixCacheFromProm(demoEngineMetrics());
  const R = advise(r.calls, r.report, r.findings, { goal: 'ttft', classMap: DEMO_CLASS_MAP, model: 'deepseek-v3', gpu: 'H200', server, gpuRate: 2.5 });
  assert.equal(R.mode, 'self-host'); assert.ok(R.fleet.gpus > 0 && R.fleet.fromSizer);
  const L = Object.fromEntries(R.levers.map(l => [l.id, l]));
  assert.ok(L['prefix-routing'].effect.ttft.change < -0.2);
  assert.ok(L['spec-decode'].effect.tpot.change < -0.3);
  assert.ok(L['gpu-B200'] && L['gpu-B200'].effect.tpot.change < 0);
  assert.ok(L['add-replica'].effect.cost.change > 0);
  assert.ok(R.baseline.cacheHit > 0.45 && R.baseline.cacheHit < 0.55, 'the engine\'s hit rate is the baseline');
  assert.ok(R.bundles.noExtraCost.levers.length && R.bundles.noExtraCost.after.cost <= R.baseline.cost + 1e-6);
  assert.match(adviseText(R), /self-hosted deepseek-v3/); assert.match(adviseText(R), /At no extra cost/);
  const capped = advise(r.calls, r.report, r.findings, { goal: 'ttft', classMap: DEMO_CLASS_MAP, model: 'deepseek-v3', gpu: 'H200', server, gpuRate: 2.5, maxCostIncrease: 0.6, altGpus: ['B200'] });
  assert.ok((capped.bundles.best.after.cost - capped.baseline.cost) / capped.baseline.cost <= 0.6 + 1e-9);
  assert.match(adviseText(capped), /cost up at most/);
  // a fixed fleet too small for the peak: saturated, and capacity levers are what help
  const tiny = advise(r.calls.map(c => ({ ...c })), r.report, r.findings, { goal: 'throughput', model: 'llama33-70b', gpu: 'H100', fleetGpus: 1, gpuRate: 2, wprec: 'bf16', kvprec: 'bf16', altGpus: [] });
  assert.ok(tiny.levers.some(l => l.id === 'fp8-weights') && tiny.levers.some(l => l.id === 'fp8-kv'));
});

test('assess: one report with every part, in text, Markdown and JSON', () => {
  const r = demo();
  const A = assess(r, { classMap: DEMO_CLASS_MAP, requests: reqLines(), goals: ['ttft', 'cost', 'bogus'] });
  assert.equal(A.kind, 'aiinfra.assess'); assert.deepEqual(Object.keys(A.optimize), ['ttft', 'cost']);
  assert.ok(A.summary.inOut > 50 && A.summary.reachable > A.summary.cachedShare);
  assert.ok(A.summary.goals.cost.change < -0.2 && A.summary.goals.cost.levers.length);
  assert.ok(A.doctor.requests.broken > 0);
  const t = assessText(A); for (const s of ['Assessment:', 'Workload profile', 'Prefix-cache doctor', 'Optimize TTFT', 'Optimize cost']) assert.ok(t.includes(s), s);
  const md = assessMarkdown(A); for (const s of ['## AIInfraTools assessment', '| Goal |', '### Workload classes', '### Prefix cache', '### Every change that moves TTFT']) assert.ok(md.includes(s), s);
  const S = assess(r, { classMap: DEMO_CLASS_MAP, server: prefixCacheFromProm(demoEngineMetrics()), model: 'deepseek-v3', gpu: 'H200', goals: ['tpot'] });
  assert.ok(S.summary.engineHit > 0.4 && S.doctor.server.gap > 0.1); assert.equal(S.mode, 'self-host');
  assert.match(assessMarkdown(S), /engine prefix cache/);
  assert.ok(GOALS.throughput.lower === false);
});

test('CLI: assess, profile, doctor and advise (dry run, gate exit code, change set, Markdown)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hl-opt-'));
  const calls = path.join(dir, 'calls.jsonl'), req = path.join(dir, 'req.jsonl'), prom = path.join(dir, 'metrics.txt'), cmap = path.join(dir, 'classes.json'), changes = path.join(dir, 'changes.json');
  fs.writeFileSync(calls, mixedWorkload().map(c => JSON.stringify(c)).join('\n') + '\n');
  fs.writeFileSync(req, demoRequests().map(x => JSON.stringify(x)).join('\n') + '\n');
  fs.writeFileSync(prom, demoEngineMetrics());
  fs.writeFileSync(cmap, JSON.stringify({ batch: ['harness:nightly-*'] }));
  let p = run('profile', calls, '--class-map', cmap, '--critical', 'harness:payments-agent');
  assert.equal(p.status, 0, p.stderr); assert.match(p.stdout, /critical .*class map/);
  p = run('doctor', calls, '--requests', req, '--engine-metrics', prom, '--json');
  assert.equal(p.status, 0, p.stderr); const D = JSON.parse(p.stdout); assert.ok(D.requests.broken > 0 && D.server.gap > 0.1);
  p = run('advise', calls, '--goal', 'cost', '--apply', 'safe', '--out', changes, '--md');
  assert.equal(p.status, 0, p.stderr); assert.match(p.stdout, /dry run/); assert.equal(JSON.parse(fs.readFileSync(changes, 'utf8')).kind, 'harness-ledger.changes');
  p = run('advise', calls, '--goal', 'ttft', '--apply', 'prompt-layout', '--fail-if', 'cost>-90%');
  assert.equal(p.status, 3, p.stderr); assert.match(p.stdout, /Gate: FAIL/);
  p = run('advise', calls, '--goal', 'ttft', '--fail-if', 'ttft>+5%'); assert.equal(p.status, 2);
  p = run('advise', calls, '--goal', 'speed'); assert.equal(p.status, 2);
  p = run('assess', '--demo', '--md', '--out', path.join(dir, 'a.json'));
  assert.equal(p.status, 0, p.stderr); assert.match(p.stdout, /## AIInfraTools assessment/); assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'a.json'), 'utf8')).kind, 'aiinfra.assess');
  p = run('assess', '--demo', '--goals', 'nope'); assert.equal(p.status, 2);
  p = run('assess'); assert.equal(p.status, 2);
  p = run('advise', '--demo', '--self-host', '--goal', 'tpot', '--apply', '--json');
  assert.equal(p.status, 0, p.stderr); assert.ok(JSON.parse(p.stdout).dryRun.applied.includes('spec-decode'));
  p = run('doctor', calls, '--engine-metrics', cmap); assert.equal(p.status, 1); assert.match(p.stderr, /no prefix-cache metrics/);
});
