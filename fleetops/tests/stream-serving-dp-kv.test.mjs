// A data-parallel vLLM server exposes one KV-cache gauge per engine (an `engine` label) on the same scrape target;
// serving records, streamed by remote_write or imported from a /metrics file, read the target's share of KV in use,
// never a sum over engines past 100%.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seriesToServing } from '../src/stream-serving.mjs';
import { vllmSnapshot } from '../src/adapters/live.mjs';

const T0 = 1764540000;
const at = (name, labels, v, t) => ({ labels: { __name__: name, model_name: 'llama31-8b', instance: 'pod-a:8000', ...labels }, samples: [{ v, t }] });
// Two engines at 70% and 60% of their KV blocks; `done` requests finished per engine so far (a TTFT histogram only when busy).
function scrape(t, done, { kvName = 'vllm:kv_cache_usage_perc', kv = [0.7, 0.6], busy = false } = {}) {
  return kv.flatMap((u, e) => {
    const L = { engine: String(e) }, rows = [at('vllm:request_success_total', L, done, t), at('vllm:num_requests_running', L, 3, t), at('vllm:num_requests_waiting', L, 1, t), at(kvName, L, u, t)];
    if (busy) {
      rows.push(at('vllm:prompt_tokens_total', L, done * 1000, t), at('vllm:generation_tokens_total', L, done * 100, t));
      for (const [le, f] of [['0.1', 0.5], ['0.5', 0.99], ['+Inf', 1]]) rows.push(at('vllm:time_to_first_token_seconds_bucket', { ...L, le }, Math.round(done * f), t));
    }
    return rows;
  });
}
const run = opts => { const state = new Map(); seriesToServing(scrape(T0, 100, opts), { state }); return seriesToServing(scrape(T0 + 60, opts?.busy ? 160 : 100, opts), { state }); };

test('idle window: two data-parallel engines at 70% and 60% KV read 65%, not 130%', () => {
  const [r] = run();
  assert.equal(r.rate, 0);
  assert.ok(Math.abs(r.kvUsage - 0.65) < 1e-9, `kvUsage ${r.kvUsage}`);
  assert.equal(r.running, 6); // requests still add up across engines
  assert.equal(r.queued, 2);
});

test('busy window: the same engines read 65% KV while their requests and rate add up', () => {
  const [r] = run({ busy: true });
  assert.ok(r.rate > 0);
  assert.ok(Math.abs(r.kvUsage - 0.65) < 1e-9, `kvUsage ${r.kvUsage}`);
  assert.equal(r.running, 6);
});

test('vLLM v0 gauge name: engines at 95% and 85% read 90%, never above 100%', () => {
  const [r] = run({ kvName: 'vllm:gpu_cache_usage_perc', kv: [0.95, 0.85] });
  assert.ok(Math.abs(r.kvUsage - 0.9) < 1e-9, `kvUsage ${r.kvUsage}`);
});

test('one engine: KV in use is its own gauge, as before', () => {
  const [r] = run({ kv: [0.4] });
  assert.equal(r.kvUsage, 0.4);
});

test('data import vllm: a /metrics file from the same server reads 65% too, so streamed and imported records match', () => {
  const text = scrape(T0, 160, { busy: true }).map(s => `${s.labels.__name__}{${Object.entries(s.labels).filter(([k]) => k !== '__name__').map(([k, v]) => `${k}="${v}"`).join(',')}} ${s.samples[0].v}`).join('\n');
  const r = vllmSnapshot(text, { windowS: 60, pool: 'p' });
  assert.ok(Math.abs(r.kvUsage - 0.65) < 1e-9, `kvUsage ${r.kvUsage}`);
  assert.equal(r.running, 6);
  // --model keeps one model's engines
  const other = text.replace(/llama31-8b/g, 'qwen3-8b').replace(/kv_cache_usage_perc\{([^}]*)\} [\d.]+/g, 'kv_cache_usage_perc{$1} 0.1');
  assert.ok(Math.abs(vllmSnapshot(`${text}\n${other}`, { windowS: 60, pool: 'p', model: 'llama31-8b' }).kvUsage - 0.65) < 1e-9);
});
