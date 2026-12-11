// vLLM and LiteLLM metrics arriving by remote_write become serving and gateway records (src/stream-serving.mjs).
// Snapshots follow the stand-in exporter CI runs (deploy/ci/fake-exporters/serving.py): vLLM v1 metric names under
// 4 requests/s of 2,000 + 200 tokens; LiteLLM at 3 requests/s, split across two users' series.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { seriesToServing, seriesToGateway } from '../src/stream-serving.mjs';
import { DataStore } from '../src/store.mjs';
import * as G from '../src/ingest.mjs';
import * as P from '../src/proto.mjs';

const require = createRequire(import.meta.url);
const Cal = require('../../fleetscope/src/calibrate.js');
const T0 = 1764540000;
const cum = (n, fr) => fr.map(([le, f]) => [le, Math.round(n * f)]);
// Prometheus text at time t → remote_write series, labelled as the collector sends them
const series = (text, t, extra = {}) => Cal.parseProm(text).map(s => ({ labels: Object.assign({ __name__: s.name }, s.labels, extra), samples: [{ v: s.value, t }] }));

function vllmText(n, { running = 12 } = {}) {
  const m = 'model_name="llama31-8b"', out = [`vllm:request_success_total{${m},finished_reason="stop"} ${n}`, `vllm:prompt_tokens_total{${m}} ${n * 2000}`, `vllm:prompt_tokens_cached_total{${m}} ${n * 1200}`,
    `vllm:generation_tokens_total{${m}} ${n * 200}`, `vllm:num_requests_running{${m}} ${running}`, `vllm:num_requests_waiting{${m}} 0`, `vllm:kv_cache_usage_perc{${m}} 0.4`];
  for (const [le, c] of cum(n, [['0.05', 0.1], ['0.1', 0.5], ['0.25', 0.9], ['0.5', 0.97], ['1.0', 0.99], ['+Inf', 1]])) out.push(`vllm:time_to_first_token_seconds_bucket{${m},le="${le}"} ${c}`);
  for (const [le, c] of cum(n, [['0.01', 0.2], ['0.02', 0.8], ['0.05', 0.98], ['0.1', 1], ['+Inf', 1]])) out.push(`vllm:request_time_per_output_token_seconds_bucket{${m},le="${le}"} ${c}`);
  return out.join('\n');
}
function litellmText(n) {
  const rows = [], half = Math.floor(n / 2);
  for (const [user, k] of [['alice', half], ['bob', n - half]]) {
    const lab = `requested_model="gpt-5-mini",user="${user}",status_code="200"`;
    rows.push(`litellm_proxy_total_requests_metric_total{${lab}} ${k}`, `litellm_input_tokens_metric_total{${lab},model="gpt-5-mini"} ${k * 3000}`,
      `litellm_output_tokens_metric_total{${lab},model="gpt-5-mini"} ${k * 150}`, `litellm_input_cached_tokens_metric_total{${lab},model="gpt-5-mini"} ${k * 2400}`,
      `litellm_spend_metric_total{${lab},model="gpt-5-mini"} ${(k * 0.0011).toFixed(4)}`);
    for (const [le, c] of cum(k, [['0.25', 0.3], ['0.5', 0.7], ['1.0', 0.95], ['2.5', 1], ['+Inf', 1]])) rows.push(`litellm_llm_api_time_to_first_token_metric_bucket{${lab},le="${le}"} ${c}`);
    for (const [le, c] of cum(k, [['0.5', 0.2], ['1.0', 0.6], ['2.5', 0.95], ['5.0', 1], ['+Inf', 1]])) rows.push(`litellm_request_total_latency_metric_bucket{${lab},le="${le}"} ${c}`);
  }
  rows.push(`aiinfra_prefix_breaks_total{cause="system-dynamic",model="gpt-5-mini"} ${Math.floor(n / 10)}`);
  return rows.join('\n');
}
const at = { instance: '127.0.0.1:8000', job: 'vllm', Hostname: 'gpu-1' };

test('vLLM (v1 metric names) → one serving record per window, from counter and histogram differences', () => {
  const state = new Map();
  assert.deepEqual(seriesToServing(series(vllmText(400), T0, at), { site: 'lambda-1', state }), [], 'the first snapshot only opens a window');
  assert.deepEqual(seriesToServing(series(vllmText(520), T0 + 30, at), { site: 'lambda-1', state }), [], 'under 60 s: keep waiting');
  const [r] = seriesToServing(series(vllmText(800), T0 + 100, at), { site: 'lambda-1', state });
  assert.equal(r.pool, 'llama31-8b'); assert.equal(r.site, 'lambda-1'); assert.equal(r.node, 'gpu-1'); assert.equal(r.windowS, 100);
  assert.equal(r.rate, 4); assert.equal(r.islMean, 2000); assert.equal(r.oslMean, 200);
  assert.ok(Math.abs(r.ttftP50 - 0.1) < 1e-9, `TTFT p50 at the 50% bucket edge: ${r.ttftP50}`);
  assert.ok(r.tpotP50 > 0.01 && r.tpotP50 < 0.02, `TPOT from vLLM v1's request_time_per_output_token_seconds: ${r.tpotP50}`);
  assert.equal(r.kvUsage, 0.4); assert.equal(r.running, 12); assert.equal(r.source, 'remote-write:vllm');
  assert.equal(r.cachedShare, 0.6, "vLLM's own prefix-cache hits: 1,200 of 2,000 prompt tokens");
  // the server restarted (counters went down): no record, and the next window measures from the restart
  assert.deepEqual(seriesToServing(series(vllmText(40), T0 + 200, at), { site: 'lambda-1', state }), []);
  const [r2] = seriesToServing(series(vllmText(440), T0 + 300, at), { site: 'lambda-1', state });
  assert.equal(r2.rate, 4); assert.equal(r2.windowS, 100);
  // no request finished: an idle record (rate 0) rather than nothing
  const [idle] = seriesToServing(series(vllmText(440, { running: 0 }), T0 + 400, at), { site: 'lambda-1', state });
  assert.equal(idle.rate, 0); assert.equal(idle.running, 0);
});

test('vLLM v0 metric names (a real /metrics snapshot) still stream', () => {
  const text = fs.readFileSync(new URL('../../fleetscope/tests/fixtures/vllm-metrics.prom', import.meta.url), 'utf8');
  // the same server 10 minutes earlier: every counter and bucket at 60% of now
  const before = text.split('\n').map(l => (/^vllm:\S+(_total|_bucket|_count|_sum)[{ ]/.test(l) ? l.replace(/ ([0-9.e+]+)$/, (_, v) => ` ${+v * 0.6}`) : l)).join('\n');
  const state = new Map();
  seriesToServing(series(before, T0, at), { state });
  const [r] = seriesToServing(series(text, T0 + 600, at), { state });
  assert.ok(r && r.rate > 0 && r.ttftP50 > 0 && r.tpotP50 > 0, JSON.stringify(r));
});

test('LiteLLM → one gateway record per model per window: users summed, cache share, TTFT, prefix breaks', () => {
  const state = new Map(), lab = { instance: '127.0.0.1:4000', job: 'litellm' };
  seriesToGateway(series(litellmText(300), T0, lab), { site: 'lambda-1', state });
  const [g] = seriesToGateway(series(litellmText(600), T0 + 100, lab), { site: 'lambda-1', state });
  assert.equal(g.gateway, 'litellm@127.0.0.1:4000'); assert.equal(g.model, 'gpt-5-mini'); assert.equal(g.site, 'lambda-1');
  assert.equal(g.rate, 3); assert.equal(g.islMean, 3000); assert.equal(g.oslMean, 150); assert.equal(g.cachedShare, 0.8);
  assert.ok(Math.abs(g.spend - 0.33) < 1e-6, `spend over the window: ${g.spend}`);
  assert.ok(g.ttftP50 > 0.25 && g.ttftP50 < 0.5, `TTFT p50: ${g.ttftP50}`); assert.ok(g.latencyP99 > 2.5 && g.latencyP99 <= 5);
  assert.equal(g.prefixBreaks, 30, "our plugin's prefix breaks over the window");
  assert.equal(g.failRate, 0);
  assert.ok(!('user' in g) && !Object.keys(g).some(k => /user|key/.test(k)), 'nothing about who asked');
});

test('remote_write end to end: a fleetops server streams vLLM and LiteLLM into serving and gateway records', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stream-')), store = new DataStore(dir), pipe = new G.Pipeline(store, { batch: 1000 });
  const srv = G.server(pipe, { site: 'hub', streamWindowS: 30 });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${srv.address().port}`, post = s => fetch(`${url}/api/v1/write`, { method: 'POST', body: P.snappyCompressLiteral(P.encodeWriteRequest(s)), headers: { 'x-fleetops-site': 'lambda-1' } });
  try {
    for (const [n, t] of [[100, T0], [220, T0 + 30]]) {
      const res = await post([...series(vllmText(n * 4 / 3 | 0), t, at), ...series(litellmText(n), t, { instance: '127.0.0.1:4000' }), ...series('DCGM_FI_DEV_GPU_TEMP{gpu="0",Hostname="gpu-1"} 51', t)]);
      assert.equal(res.status, 204);
    }
    await pipe.flush();
    const serving = store.query('serving', {}), gateway = store.query('gateway', {}), device = store.query('device', {});
    assert.equal(serving.length, 1); assert.equal(serving[0].site, 'lambda-1'); assert.equal(serving[0].pool, 'llama31-8b');
    assert.equal(gateway.length, 1); assert.equal(gateway[0].model, 'gpt-5-mini'); assert.equal(gateway[0].rate, 4);
    assert.equal(device.length, 2, 'GPU series still map to device records, and serving series are not counted as unmapped');
    assert.equal(pipe.m.unmapped, 0);
  } finally { srv.close(); }
});

test('vLLM scope labels remain separate across regions and service types in live ingestion', () => {
  const state = new Map(), eu = {...at, pool:'chat', site:'neo', serving_region:'eu-west', infrastructure_region:'eu-central', service_type:'chat'}, us = {...at, pool:'chat', site:'sd', serving_region:'us-west', infrastructure_region:'us-west', service_type:'report-generation'};
  const samples = (n,t) => [...series(vllmText(n),t,eu),...series(vllmText(n),t,us)];
  assert.deepEqual(seriesToServing(samples(400,T0),{state}),[]);
  const rows=seriesToServing(samples(800,T0+100),{state});
  assert.equal(rows.length,2);
  assert.deepEqual(rows.map(r=>[r.site,r.region,r.infrastructureRegion,r.serviceType]).sort(),[['neo','eu-west','eu-central','chat'],['sd','us-west','us-west','report-generation']]);
});
