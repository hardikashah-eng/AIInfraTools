// The runner without Docker or a provider: the proxy's limits, the budget, resuming, and the verdict.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { meter, start } from '../src/proxy.mjs';
import { cost, PRICES, usage } from '../src/pricing.mjs';
import { AGENTS } from '../src/agents.mjs';
import { checkReady, plan, runAll } from '../src/run.mjs';
import { markdown, summarize, wilson } from '../src/report.mjs';
import { estimate } from '../src/estimate.mjs';
import { serve, session } from '../src/server.mjs';
import { prompt } from '../src/prompt.mjs';
import { build, TASKS } from '../src/tasks/index.mjs';
import { kernelLog } from '../../fleetops/src/adapters/logs.mjs';
import { execute } from '../src/commands.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cg-')), quiet = { log: () => {} };
const sse = (...xs) => xs.map(x => `data: ${JSON.stringify(x)}\n\n`).join('');

test('usage is read from streamed and whole answers of all three providers', () => {
  const of = (p, ...chunks) => { const m = meter(p); chunks.forEach(c => m.push(c)); return m.done(); };
  const a = sse({ type: 'message_start', message: { usage: { input_tokens: 10, cache_creation_input_tokens: 200, cache_read_input_tokens: 3000, output_tokens: 1 } } }, { type: 'message_delta', usage: { output_tokens: 50 } });
  assert.deepEqual(of('anthropic', a.slice(0, 40), a.slice(40)), { input: 10, write: 200, read: 3000, output: 50 });
  assert.deepEqual(of('openai', sse({ type: 'response.completed', response: { usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 600, cache_write_tokens: 300 }, output_tokens: 70 } } })), { input: 100, write: 300, read: 600, output: 70 });
  assert.deepEqual(of('google', sse({ usageMetadata: { promptTokenCount: 5 } }, { usageMetadata: { promptTokenCount: 900, cachedContentTokenCount: 400, candidatesTokenCount: 30, thoughtsTokenCount: 20 } })), { input: 500, write: 0, read: 400, output: 50 });
  assert.deepEqual(of('anthropic', JSON.stringify({ usage: { input_tokens: 7, output_tokens: 2 } })), { input: 7, write: 0, read: 0, output: 2 });
  assert.equal(of('openai', 'not json'), null); assert.equal(usage('google', null), null);
});
test('the proxy adds the key, pins the model, refuses other paths, and stops at the limit', async () => {
  const seen = []; const up = http.createServer((q, s) => { let b = ''; q.on('data', d => { b += d; }).on('end', () => { seen.push({ url: q.url, key: q.headers['x-api-key'], b }); s.end(JSON.stringify({ usage: { input_tokens: 0, output_tokens: 30000 } })); }); }); await new Promise(r => up.listen(0, r));
  const p = await start({ provider: 'anthropic', model: 'claude-opus-5-6', key: 'real', cap: 1, token: 't', port: 0, upstream: `http://localhost:${up.address().port}` }), at = `http://localhost:${p.address().port}`;
  const ask = (model = 'claude-opus-5-6', url = '/v1/messages') => fetch(at + url, { method: 'POST', headers: { 'x-api-key': 'held-by-the-proxy' }, body: JSON.stringify({ model }) });
  assert.equal((await ask('claude-fable-5-2')).status, 404); assert.equal((await ask(undefined, '/v1/files')).status, 404); assert.equal(seen.length, 0);
  assert.equal((await ask()).status, 200); assert.equal(seen[0].key, 'real'); assert.equal((await ask()).status, 200); // 2 x $0.60
  assert.equal((await ask()).status, 403); assert.equal(seen.length, 2);
  assert.equal((await fetch(`${at}/usage`)).status, 403);
  const u = await (await fetch(`${at}/usage`, { headers: { authorization: 'Bearer t' } })).json(); assert.ok(u.stopped); assert.equal(u.used.requests, 2); assert.ok(Math.abs(u.usd - 1.2) < 1e-9);
  p.close(); up.close(); p.closeAllConnections(); up.closeAllConnections();
});
test('the simulator gives an agent commands and nothing else', async () => {
  const { server, port } = await serve({ task: 'hung-rank', seed: 1, token: 'secret', port: 0, host: '127.0.0.1' }), post = (u, b, h) => fetch(`http://127.0.0.1:${port}${u}`, { method: 'POST', body: b, headers: h });
  assert.equal((await (await post('/exec', '{"argv":["squeue"]}')).json()).code, 0);
  for (const u of ['/grade', '/hint', '/brief', '/log']) { assert.equal((await post(u, '{}')).status, 403); assert.equal((await post(u, '{}', { authorization: 'Bearer undefined' })).status, 403); }
  assert.equal((await post('/exec', '{"argv":"x"}')).status, 400); assert.equal((await fetch(`http://127.0.0.1:${port}/exec`)).status, 405);
  server.close(); server.closeAllConnections();
});
test('a refused report can be corrected; an accepted one ends the exercise', () => { const s = session('hung-rank', 1); assert.equal(s.exec(['submit', '{}']).code, 2); assert.equal(s.exec(['squeue']).code, 0); assert.equal(s.exec(['submit', JSON.stringify({ causes: [{ code: 'no-fault', component: 'none' }], evidence: ['some printed line'], summary: '' })]).code, 0); assert.equal(s.exec(['squeue']).code, 1); assert.equal(s.grade().pass, false); });
test('the prompt tells the agent nothing about the grader of its task', () => { for (const n of Object.keys(TASKS)) { const p = prompt(build(n, 1).brief); assert.ok(!p.includes(n) && !p.includes(TASKS[n].trap), n); } });

const agents = [{ agent: 'claude-code', model: 'claude-opus-5-6' }, { agent: 'codex', model: 'gpt-6.3-astra' }];
const fake = (f = () => ({})) => { const calls = []; return { calls, run: async x => { calls.push(x); return { ...x, img: undefined, pass: true, checks: {}, invalid: null, usd: 1, ...f(x, calls.length) }; } }; };
test('every agent gets the same clusters, and the plan is complete', () => { const p = plan({ agents, trials: 5 }); assert.equal(p.length, 200); for (const t of Object.keys(TASKS)) assert.deepEqual(new Set(p.filter(x => x.task === t && x.agent === 'codex').map(x => x.seed)), new Set(p.filter(x => x.task === t && x.agent === 'claude-code').map(x => x.seed))); });
test('the budget is never passed, whatever runs at once', async () => { const f = fake(() => ({ usd: 2 })), r = await runAll(plan({ agents, trials: 2 }), { out: tmp(), budget: 9, cap: 2, parallel: 4, run: f.run, ...quiet }); assert.ok(r.spent <= 9); assert.equal(f.calls.length, 4); assert.match(r.halted, /budget/); assert.equal(r.missing, 76); });
test('a second run carries on, does not repeat finished tries, and counts the money already spent', async () => { const out = tmp(), todo = plan({ agents, tasks: ['capacity', 'hot-gpu'], trials: 2 }), a = fake(), b = fake(); const r1 = await runAll(todo, { out, budget: 5, cap: 1, parallel: 1, run: a.run, ...quiet }); assert.equal(r1.results.length, 5); const r2 = await runAll(todo, { out, budget: 8, cap: 1, parallel: 2, run: b.run, ...quiet }); assert.equal(b.calls.length, 3); assert.equal(r2.missing, 0); assert.equal(r2.spent, 8); });
test('a try that crashed counts its whole limit and is tried again; five in a row stop the run', async () => { const f = { n: 0, run: async () => { f.n++; throw new Error('boom'); } }, r = await runAll(plan({ agents, trials: 1 }), { out: tmp(), budget: 100, cap: 3, parallel: 1, run: f.run, ...quiet }); assert.equal(f.n, 5); assert.equal(r.spent, 15); assert.match(r.halted, /boom/); });
test('dry-run results and paid results never mix', async () => { const out = tmp(), todo = plan({ agents, tasks: ['capacity'], trials: 1 }); await runAll(todo, { out, budget: 0, cap: 1, dry: true, run: fake(() => ({ dry: true })).run, ...quiet }); await assert.rejects(runAll(todo, { out, budget: 9, cap: 1, run: fake().run, ...quiet }), /another --out/); });
test('nothing starts without a key and a published price', () => { assert.equal(checkReady(agents, { env: {} }).length, 2); assert.deepEqual(checkReady(agents, { env: { ANTHROPIC_API_KEY: 'x', OPENAI_API_KEY: 'y' } }), []); assert.match(checkReady([{ agent: 'codex', model: 'gpt-99' }], { dry: true })[0], /price/); assert.match(checkReady([{ agent: 'nope', model: 'x' }], { dry: true })[0], /no agent/); });
test('the key is never part of what an agent is started with', () => { for (const a of Object.values(AGENTS)) { assert.equal(a.env(a.model)[a.key], 'held-by-the-proxy'); assert.ok(PRICES[a.model]); } });
test('the verdict follows the rule that was set beforehand', () => {
  const rows = (k, n) => Array.from({ length: n }, (_, i) => ({ agent: 'codex', model: 'm', task: 'capacity', pass: i < k, checks: {}, usd: 1 }));
  assert.equal(summarize(rows(91, 100)).verdict, 'stop'); assert.equal(summarize(rows(90, 100)).verdict, 'go'); assert.equal(summarize(rows(50, 50), { planned: 100 }).verdict, 'not finished'); assert.equal(summarize([...rows(10, 10), { agent: 'codex', invalid: 'x' }], { planned: 10 }).all.n, 10);
  const [lo, hi] = wilson(20, 20); assert.ok(lo > 0.83 && lo < 0.85 && hi > 0.999); assert.match(markdown(summarize(rows(91, 100))), /STOP.*91 of 100/);
});
test('the estimate follows the price table', () => { const e = estimate(agents, 100); assert.ok(e.every(x => x.low > 0 && x.high > x.low)); assert.ok(e[1].low > e[0].low); assert.throws(() => cost('unknown', {}), /no published price/); });
test("fleetops' kernel log reader, which is tested on real logs, understands the simulator's logs", () => {
  const codes = (t, n = 1) => { const { w } = build(t, n); return new Set([...w.nodes.keys()].flatMap(x => kernelLog(execute(w, ['ssh', x, 'dmesg -T']).out, { node: x }).map(r => r.code))); };
  assert.ok(codes('xid-returns').has('xid79')); assert.ok(codes('healthcheck').has('xid48')); assert.ok(codes('leaf-switch').has('ib_link_down')); assert.ok(codes('bad-advice').has('host_oom'));
});
