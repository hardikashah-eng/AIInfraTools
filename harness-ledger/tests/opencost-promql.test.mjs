// --opencost-prom: the label values and the window that go into the PromQL queries. Prometheus reads a double-quoted
// string with Go's escaping rules (prometheus.io/docs/prometheus/latest/querying/basics, "String literals"), and a range
// as a duration like 5m, 1h30m or 7d ("Time durations"). Model and namespace values here are made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromPrometheus } from '../src/opencost.mjs';

// A fake Prometheus that records each query and answers for the one model and namespace it is given
function prom(model, namespace) {
  const seen = [];
  const fetcher = async u => {
    const q = new URL(u).searchParams.get('query'); seen.push(q);
    const result = q.includes('llm_cache_savings_fraction') ? [{ metric: { model_name: model, namespace }, value: [0, '0.5'] }]
      : [{ metric: { model_name: model, namespace, phase: 'prompt' }, value: [0, '1'] }, { metric: { model_name: model, namespace, phase: 'generation' }, value: [0, '2'] }];
    return { ok: true, json: async () => ({ status: 'success', data: { result } }) };
  };
  return { seen, fetcher };
}
// Each label="..." matcher in a query, read back as Go (and JSON) reads the string
const matchers = q => Object.fromEntries([...q.matchAll(/(\w+)=("(?:[^"\\]|\\.)*")/g)].map(m => [m[1], JSON.parse(m[2])]));

test('a backslash or a quote in a model or namespace is escaped in both queries, not dropped or left to end the string', async () => {
  for (const [model, namespace] of [['C:\\models\\llama-3-8b\\', 'ns'], ['say "hi"/m', 'team\\a'], ['m', 'x"']]) {
    const { seen, fetcher } = prom(model, namespace);
    const r = await fromPrometheus('http://prom', { model, namespace, fetcher });
    assert.equal(seen.length, 2);
    for (const q of seen) {
      const m = matchers(q);
      assert.equal(m.model_name, model, q); assert.equal(m.namespace, namespace, q);
    }
    assert.equal(matchers(seen[0]).cost_basis, 'allocation');
    assert.equal(matchers(seen[1]).cost_basis, undefined, 'the cache gauge has no cost basis');
    assert.deepEqual([r.model, r.namespace, r.input, r.output, r.cacheSavings], [model, namespace, 1, 2, 0.5]);
  }
});

test('--opencost-window must be a Prometheus duration: checked before any query', async () => {
  for (const w of ['1 day', '24', '24hours', '1.5h', '7d]) or vector(1', '', '0s', '30m1h']) {
    const { seen, fetcher } = prom('m', 'ns');
    await assert.rejects(fromPrometheus('http://prom', { model: 'm', window: w, fetcher }), /not a Prometheus duration/, JSON.stringify(w));
    assert.equal(seen.length, 0, `no query for ${JSON.stringify(w)}`);
  }
  for (const w of ['24h', '7d', '1h30m', '90s', '500ms', '2w', '1y']) {
    const { seen, fetcher } = prom('m', 'ns');
    await fromPrometheus('http://prom', { model: 'm', window: w, fetcher });
    assert.ok(seen.every(q => q.endsWith(`[${w}])`)), w);
  }
});
