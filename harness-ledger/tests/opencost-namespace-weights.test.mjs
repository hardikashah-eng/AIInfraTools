// --opencost FILE|URL --opencost-model NAME with the model in several namespaces: the prices are pooled weighted by the
// tokens each one prices. OpenCost's input price is per prompt token and its output price per generation token: in the
// /inferenceCost/total example in its docs (tests/fixtures/opencost-inference-total.json) inputCost 28.40 ≈ 2.37 × 12M
// prompt tokens and outputCost 14.10 = 4.70 × 3M generation tokens. Model names, namespaces and prices here are made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fromRest, fromPrometheus, toSelfHostPrice } from '../src/opencost.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'harness-ledger.mjs');
const row = (input, output, promptTokens, generationTokens, cacheSavingsFraction) => ({ inputCostPerMillionTokens: input, outputCostPerMillionTokens: output,
  promptTokens, generationTokens, cacheSavingsFraction, costBasis: 'allocation', allocationMethod: 'compute_time' });
// a chat namespace that generates a lot, and a RAG namespace that reads a lot
const two = { data: { inferenceCosts: { 'org/m:chat': row(1, 10, 1e6, 9e6, 0.5), 'org/m:rag': row(3, 20, 9e6, 1e6, 0) } } };
const close = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, `${msg}: ${a} vs ${b}`);

test('input is weighted by prompt tokens, output by generation tokens', () => {
  const r = fromRest(two, { model: 'org/m' });
  close(r.input, (1 * 1e6 + 3 * 9e6) / 10e6, 'input $/M prompt tokens');  // $28 over 10M prompt tokens = 2.8, not 2.0
  close(r.output, (10 * 9e6 + 20 * 1e6) / 10e6, 'output $/M generation tokens'); // $110 over 10M = 11, not 15
  close(r.cacheSavings, (0.5 * 1e6 + 0 * 9e6) / 10e6, 'cache share of prompt tokens'); // 0.5M cached of 10M = 0.05, not 0.25
});

test('the price per prefilled token is the pooled input cost over the pooled prefilled tokens', () => {
  // $28 of input cost; prefilled = 1M × (1 − 0.5) + 9M × (1 − 0) = 9.5M tokens
  close(toSelfHostPrice(fromRest(two, { model: 'org/m' })).input, 28 / 9.5, '$/M prefilled');
});

test('a namespace with no prompt tokens adds nothing to the input price; no token counts at all weigh namespaces the same', async () => {
  const genOnly = { data: { inferenceCosts: { 'org/m:a': row(1, 4, 2e6, 1e6, 0.2), 'org/m:b': row(9, 8, 0, 1e6, 0.9) } } };
  const r = fromRest(genOnly, { model: 'org/m' });
  close(r.input, 1, 'input'); close(r.cacheSavings, 0.2, 'cache'); close(r.output, 6, 'output');
  // Prometheus gauges carry no token counts: a plain mean, as before
  const fetcher = async u => { const q = decodeURIComponent(new URL(u).searchParams.get('query'));
    const res = q.includes('llm_cache_savings_fraction') ? [] : ['a', 'b'].flatMap((ns, i) => [
      { metric: { model_name: 'org/m', namespace: ns, phase: 'prompt' }, value: [0, String(1 + 2 * i)] },
      { metric: { model_name: 'org/m', namespace: ns, phase: 'generation' }, value: [0, String(4 + 4 * i)] }]);
    return { ok: true, json: async () => ({ status: 'success', data: { result: res } }) }; };
  const p = await fromPrometheus('http://prom', { model: 'org/m', fetcher });
  assert.deepEqual([p.input, p.output, p.cacheSavings], [2, 6, 0]);
});

test('CLI: economics --opencost prices self-hosting from the token-weighted cache share', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-weights-')), file = path.join(dir, 'oc.json');
  fs.writeFileSync(file, JSON.stringify(two));
  const r = spawnSync(process.execPath, [CLI, 'economics', '--demo', '--days', '30', '--opencost', file, '--opencost-model', 'org/m'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /OpenCost allocation cost for org\/m in chat,rag \(compute_time; its own cache hit 5%\)/);
});
