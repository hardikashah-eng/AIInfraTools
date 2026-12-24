// A replica with more than about 125,000 engine requests in the trace (one replica's day at about 1.5 requests a
// second): joinGpu took the replica's window with Math.min(...)/Math.max(...) over every request, which passes each one
// as an argument, and Node 22 throws "Maximum call stack size exceeded". `harness-ledger report --engine FILE` then
// stopped with that message and no report. 150,000 matches the other large-input tests (tests/large-inputs.test.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engineRequests, joinGpu } from '../src/gpu.mjs';
import { ledger } from '../src/ledger.mjs';

const N = 150000, B = 1_800_000_000;
// one llm_request span every 0.5 s, each 1 s long, all on pod vllm-0; the first one is the child of harness call c0
const spans = () => Array.from({ length: N }, (_, i) => ({ traceId: i ? `x${i}` : 'T', spanId: `e${i}`, parentSpanId: i ? undefined : 'c0', name: 'llm_request',
  startTimeUnixNano: String((B + i / 2) * 1e9), endTimeUnixNano: String((B + i / 2 + 1) * 1e9), attributes: { 'gen_ai.latency.e2e': 1, 'k8s.pod.name': 'vllm-0' } }));

test('joinGpu takes 150,000 requests on one replica: window and busy time from the first start to the last end', () => {
  const reqs = engineRequests(spans());
  assert.equal(reqs.length, N);
  const j = joinGpu([], reqs, new Map([['vllm-0', { gpus: 8, rate: 2.5 }]]));
  const r = j.replicas[0], span = (N - 1) / 2 + 1; // overlapping requests: busy without a gap from B to the last end
  assert.equal(r.requests, N);
  assert.ok(Math.abs(r.windowS - span) < 1e-6 && Math.abs(r.busyS - span) < 1e-6, `${r.windowS} / ${r.busyS} s, expected ${span}`);
  assert.ok(Math.abs(r.busyCost - 8 * 2.5 * span / 3600) < 1e-6);
});

test('ledger with 150,000 engine spans prices the matched harness call from GPU time', () => {
  const calls = [{ id: 'c0', session: 's', traceId: 'T', spanId: 'c0', t: B, model: 'llama33-70b', input: 1000, cacheRead: 0, cacheWrite: 0, output: 100, toolCalls: [] }];
  const { report: r } = ledger(calls, { engineSpans: spans(), replicas: { 'vllm-0': { gpus: 8, rate: 2.5 } } });
  assert.equal(r.gpu.requests, N);
  assert.equal(r.gpu.matched, 1);
  assert.equal(r.gpu.priced, 1);
});
