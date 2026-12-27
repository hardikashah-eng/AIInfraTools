// A scope or group name is TYPE:NAME, and NAME can hold a colon of its own: a serving pool is named after
// gen_ai.request.model by default (src/traces.mjs), and model ids such as Ollama's llama3:70b or Bedrock's
// meta.llama3-70b-instruct-v1:0 carry one; so can a rack or PDU name (sjc1:r12). `fleetops whatif` and
// `fleetops power plan` split at the first colon only, so the name stays whole.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MemStore } from '../src/memstore.mjs';
import { whatif, measure, verify, predictionRecord } from '../src/whatif.mjs';
import * as PW from '../src/power.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), CLI = path.join(here, '..', 'tools', 'fleetops.mjs');
const T = Date.parse('2026-12-08T12:00:00Z') / 1000, H = 3600;
const run = a => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8' });
const reqs = (t0, n, pool, decode = 0.8) => Array.from({ length: n }, (_, i) => ({ t: t0 + i * 30, pool, isl: 1000, osl: 200, stages: { queue: 0.05, prefill: 0.2, decode }, source: 'traces' }));

// OTLP/JSON spans as vLLM's tracing writes them: the model id and the stage latencies are attributes of the request span
function otlp(model, n) {
  const attr = (key, v) => ({ key, value: typeof v === 'string' ? { stringValue: v } : { doubleValue: v } });
  const spans = Array.from({ length: n }, (_, i) => {
    const s = BigInt(T - 2 * H + i * 60) * 1000000000n;
    return { traceId: (i + 1).toString(16).padStart(32, '0'), spanId: (i + 1).toString(16).padStart(16, '0'), name: 'llm_request',
      startTimeUnixNano: String(s), endTimeUnixNano: String(s + 1200000000n),
      attributes: [attr('gen_ai.request.model', model), attr('gen_ai.latency.time_in_model_prefill', 0.2), attr('gen_ai.latency.time_in_model_decode', 0.8)] };
  });
  return { resourceSpans: [{ resource: { attributes: [attr('service.name', 'vllm')] }, scopeSpans: [{ spans }] }] };
}

test('whatif: a pool named after a model id with a colon is measured under its whole name', () => {
  const s = new MemStore();
  s.append('request', [...reqs(T - 2 * H, 40, 'llama3:70b'), ...reqs(T - 2 * H, 40, 'llama3', 2)]);
  const m = measure(s, 'pool:llama3:70b', { from: T - 6 * H, to: T });
  assert.deepEqual([m.type, m.name, m.samples, m.parts.decode], ['pool', 'llama3:70b', 40, 0.8], 'not the pool named llama3');
  s.append('request', reqs(T - 2 * H, 10, 'meta.llama3-70b-instruct-v1:0'));
  assert.equal(measure(s, 'pool:meta.llama3-70b-instruct-v1:0', { from: T - 6 * H, to: T }).samples, 10);
  assert.throws(() => measure(s, 'pool:', { from: T - 6 * H, to: T }), /job:NAME or pool:NAME/);
  assert.throws(() => measure(s, 'pool', { from: T - 6 * H, to: T }), /job:NAME or pool:NAME/);
});

test('whatif verify: a change record for the whole pool name ships the prediction', () => {
  const s = new MemStore(), ship = T + H;
  s.append('request', reqs(T - 2 * H, 40, 'llama3:70b'));
  s.append('prediction', [predictionRecord(whatif(s, 'pool:llama3:70b', { decode: 1.25 }, { to: T }), { id: 'wf-c', t: T })]);
  s.append('change', [{ t: ship, kind: 'deploy', target: 'llama3:70b', summary: 'speculative decoding' }]);
  s.append('request', reqs(ship + 60, 40, 'llama3:70b', 0.64));
  const v = verify(s, { now: ship + 7 * H, id: 'wf-c' })[0];
  assert.deepEqual([v.status, v.at], ['verified', ship], v.why);
  assert.ok(Math.abs(v.observedRatio - 0.84) < 1e-9);
});

test('CLI: whatif on a pool whose model id has a colon, from an OTLP trace export', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fo-colon-')), store = path.join(dir, 's'), f = path.join(dir, 'traces.json');
  fs.writeFileSync(f, JSON.stringify(otlp('llama3:70b', 20)));
  const imp = run(['data', 'import', 'otlp-traces', f, '--derive', '--store', store]);
  assert.equal(imp.status, 0, imp.stderr);
  const r = run(['whatif', 'pool:llama3:70b', '--speedup', 'decode=1.25', '--to', '2026-12-08T12:00:00Z', '--store', store]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /per request \(prefill \+ decode\): 1\.000 s → 840\.0 ms: 16\.0% faster/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('power plan: a rack named with a colon gets caps on the jobs that run in it', () => {
  const d = PW.synth(), s = new MemStore(), rename = x => String(x).replace(/^rack:(r\d)$/, 'rack:sjc1:$1');
  for (const [k, v] of Object.entries(d.records)) s.append(k, k === 'topology' ? v.map(e => Object.assign({}, e, { to: rename(e.to) })) : v);
  const budgets = Object.fromEntries(Object.entries(d.budgets).map(([k, kw]) => [rename(k), kw]));
  const p = PW.plan(s, { from: d.from, to: d.to, budgets }), g = p.groups.find(x => x.group === 'rack:sjc1:r1');
  assert.ok(g && g.met, 'the over-budget rack is brought under its budget');
  assert.ok(p.caps.length > 0 && p.caps.every(c => c.group === 'rack:sjc1:r1'));
  // the same as with plain rack names
  const plain = new MemStore(); for (const [k, v] of Object.entries(d.records)) plain.append(k, v);
  assert.deepEqual(p.caps.map(c => [c.job, c.capW]), PW.plan(plain, { from: d.from, to: d.to, budgets: d.budgets }).caps.map(c => [c.job, c.capW]));
  // a budget key with no colon names no group a job can be in
  assert.equal(PW.plan(s, { from: d.from, to: d.to, budgets: { r1: 1 } }).caps.length, 0);
});
