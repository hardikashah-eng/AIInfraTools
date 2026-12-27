// --opencost FILE|URL: which OpenCost rows a --opencost-model picks. OpenCost keys /inferenceCost/total rows
// "<model_name>:<namespace>" (harness-ledger/src/opencost.mjs header). Model names, namespaces and prices here are made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRest } from '../src/opencost.mjs';

const row = (input, output, tokens = 1e6) => ({ inputCostPerMillionTokens: input, outputCostPerMillionTokens: output, promptTokens: tokens, generationTokens: tokens });
// Two different deployments whose names share the last path part: an upstream model and an org's own copy of it
const twoOrgs = { data: { inferenceCosts: {
  'meta-llama/Llama-3.1-8B-Instruct:prod': row(0.1, 0.4),
  'acme/Llama-3.1-8B-Instruct:prod': row(0.9, 3.6),
} } };

test('the full model name picks that model alone, not another org\'s model with the same last path part', () => {
  const r = fromRest(twoOrgs, { model: 'meta-llama/Llama-3.1-8B-Instruct' });
  assert.equal(r.key, 'meta-llama/Llama-3.1-8B-Instruct:prod');
  assert.deepEqual([r.input, r.output], [0.1, 0.4]);
  const a = fromRest(twoOrgs, { model: 'acme/Llama-3.1-8B-Instruct', namespace: 'prod' });
  assert.deepEqual([a.key, a.input, a.output], ['acme/Llama-3.1-8B-Instruct:prod', 0.9, 3.6]);
});

test('a short name that fits two models is an error naming both, not their average', () => {
  assert.throws(() => fromRest(twoOrgs, { model: 'Llama-3.1-8B-Instruct' }), /several models named like Llama-3\.1-8B-Instruct \(meta-llama\/Llama-3\.1-8B-Instruct, acme\/Llama-3\.1-8B-Instruct\): pass the full name/);
});

test('a short name that fits one model still finds it, across its namespaces (token-weighted)', () => {
  const j = { data: { inferenceCosts: { 'meta-llama/Llama-3.1-8B-Instruct:a': row(1, 2, 3e6), 'meta-llama/Llama-3.1-8B-Instruct:b': row(2, 4, 1e6), 'Qwen/Qwen3-8B:a': row(5, 5) } } };
  const r = fromRest(j, { model: 'Llama-3.1-8B-Instruct' });
  assert.equal(r.model, 'meta-llama/Llama-3.1-8B-Instruct');
  assert.deepEqual([r.input, r.output], [1.25, 2.5]);
});

test('an exact name with no cost is reported, not filled in from a same-named model that has one', () => {
  const j = { data: { inferenceCosts: { 'meta-llama/Llama-3.1-8B-Instruct:prod': { ...row(0, 0), allocationMethod: 'none' }, 'acme/Llama-3.1-8B-Instruct:prod': row(0.9, 3.6) } } };
  assert.throws(() => fromRest(j, { model: 'meta-llama/Llama-3.1-8B-Instruct' }), /has meta-llama\/Llama-3\.1-8B-Instruct:prod but no cost/);
});
